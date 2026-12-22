// VL53L1X time-of-flight distance sensor (the TOF400C board: up to ~4 m) on I2C (SDA GPIO4,
// SCL GPIO5, address 0x29), ranging continuously in long-distance mode, ~10 readings a second.
//
// A port of the few calls we need from ST's VL53L1X Ultra Lite Driver (BSD-3-Clause, STMicro-
// electronics): the default configuration block written at 0x2D..0x87 by VL53L1X_SensorInit,
// start/stop, data-ready, clear interrupt, distance, range status and signal rate.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/i2c_master.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sensor.h"

static const char *TAG = "tof";
#define ADDR 0x29

// Registers (ST ULD names)
#define SOFT_RESET                     0x0000
#define VHV_CONFIG__TIMEOUT_MACROP_LOOP_BOUND 0x0008
#define GPIO_HV_MUX__CTRL              0x0030
#define GPIO__TIO_HV_STATUS            0x0031
#define SYSTEM__INTERRUPT_CLEAR        0x0086
#define SYSTEM__MODE_START             0x0087
#define RESULT__RANGE_STATUS           0x0089
#define RESULT__FINAL_RANGE_MM_SD0     0x0096
#define RESULT__PEAK_SIGNAL_RATE_SD0   0x0098
#define FIRMWARE__SYSTEM_STATUS        0x00E5
#define IDENTIFICATION__MODEL_ID       0x010F

// VL51L1X_DEFAULT_CONFIGURATION, 0x2D..0x87 (long distance mode, 100 ms timing budget).
static const uint8_t DEFAULT_CONFIG[] = {
    0x00, 0x01, 0x01, 0x01, 0x02, 0x00, 0x02, 0x08, 0x00, 0x08, 0x10, 0x01, 0x01, 0x00, 0x00, 0x00,
    0x00, 0xff, 0x00, 0x0F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20, 0x0b, 0x00, 0x00, 0x02, 0x0a, 0x21,
    0x00, 0x00, 0x05, 0x00, 0x00, 0x00, 0x00, 0xc8, 0x00, 0x00, 0x38, 0xff, 0x01, 0x00, 0x08, 0x00,
    0x00, 0x01, 0xdb, 0x0f, 0x01, 0xf1, 0x0d, 0x01, 0x68, 0x00, 0x80, 0x08, 0xb8, 0x00, 0x00, 0x00,
    0x00, 0x0f, 0x89, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x0f, 0x0d, 0x0e, 0x0e, 0x00,
    0x00, 0x02, 0xc7, 0xff, 0x9B, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00,
};
_Static_assert(sizeof(DEFAULT_CONFIG) == 0x87 - 0x2D + 1, "config block covers 0x2D..0x87");

// What the range status means (raw RESULT__RANGE_STATUS & 0x1F; 9 = a good reading).
static const char *status_text(uint8_t raw)
{
    switch (raw) {
    case 9: return "ok";
    case 6: return "weak signal";        // sigma fail
    case 4: return "too little light back";   // signal fail
    case 8: return "out of range";       // below the minimum range
    case 5: return "out of range";       // phase out of valid limits
    case 3: return "hardware fault";
    case 19: return "wrapped";           // target too far (wraparound)
    case 7: return "wrapped";
    default: return "no target";
    }
}

static i2c_master_dev_handle_t s_dev;
static bool s_found;
static uint16_t s_mm;                 // last good distance
static uint16_t s_signal;             // its signal rate (kcps)
static int64_t s_at;                  // when it came
static const char *s_status = "starting";
static uint32_t s_readings;
static const char *s_err = "";

static esp_err_t wr(uint16_t reg, const uint8_t *data, size_t n)
{
    uint8_t buf[2 + 16];
    if (n > 16) return ESP_ERR_INVALID_SIZE;
    buf[0] = reg >> 8; buf[1] = reg & 0xff;
    memcpy(buf + 2, data, n);
    return i2c_master_transmit(s_dev, buf, 2 + n, 50);
}
static esp_err_t wr8(uint16_t reg, uint8_t v) { return wr(reg, &v, 1); }

static esp_err_t rd(uint16_t reg, uint8_t *out, size_t n)
{
    uint8_t a[2] = { reg >> 8, reg & 0xff };
    return i2c_master_transmit_receive(s_dev, a, 2, out, n, 50);
}
static esp_err_t rd8(uint16_t reg, uint8_t *v) { return rd(reg, v, 1); }
static esp_err_t rd16(uint16_t reg, uint16_t *v)
{
    uint8_t b[2];
    esp_err_t e = rd(reg, b, 2);
    *v = (b[0] << 8) | b[1];
    return e;
}

static bool data_ready(void)
{
    uint8_t mux, st;
    if (rd8(GPIO_HV_MUX__CTRL, &mux) != ESP_OK || rd8(GPIO__TIO_HV_STATUS, &st) != ESP_OK) return false;
    uint8_t pol = !((mux & 0x10) >> 4);
    return (st & 1) == pol;
}

static bool sensor_init(void)
{
    uint16_t id = 0;
    if (rd16(IDENTIFICATION__MODEL_ID, &id) != ESP_OK) { s_err = "not found on I2C (SDA GPIO4, SCL GPIO5)"; return false; }
    if (id != 0xEACC) { s_err = "something else at 0x29"; ESP_LOGW(TAG, "model id %04x", id); return false; }
    uint8_t booted = 0;
    for (int i = 0; i < 100 && !(booted & 1); i++) { rd8(FIRMWARE__SYSTEM_STATUS, &booted); vTaskDelay(pdMS_TO_TICKS(5)); }
    if (!(booted & 1)) { s_err = "didn't boot"; return false; }
    for (size_t i = 0; i < sizeof(DEFAULT_CONFIG); i += 16) {
        size_t n = sizeof(DEFAULT_CONFIG) - i < 16 ? sizeof(DEFAULT_CONFIG) - i : 16;
        if (wr(0x2D + i, DEFAULT_CONFIG + i, n) != ESP_OK) { s_err = "I2C write failed"; return false; }
    }
    wr8(SYSTEM__INTERRUPT_CLEAR, 0x01);
    wr8(SYSTEM__MODE_START, 0x40);
    bool ready = false;
    for (int i = 0; i < 100 && !ready; i++) { ready = data_ready(); vTaskDelay(pdMS_TO_TICKS(10)); }   // up to 1 s
    wr8(SYSTEM__INTERRUPT_CLEAR, 0x01);
    wr8(SYSTEM__MODE_START, 0x00);
    if (!ready) { s_err = "no first reading"; return false; }
    wr8(VHV_CONFIG__TIMEOUT_MACROP_LOOP_BOUND, 0x09);   // two bounds VHV
    wr8(0x0B, 0);                                       // start VHV from the previous temperature
    wr8(SYSTEM__INTERRUPT_CLEAR, 0x01);
    wr8(SYSTEM__MODE_START, 0x40);                      // range continuously from here on
    return true;
}

static void tof_task(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(100));
    for (;;) {
        if (!s_found) {
            s_found = sensor_init();
            if (s_found) { ESP_LOGI(TAG, "VL53L1X ranging"); s_err = ""; sense_changed(); }
            else { ESP_LOGW(TAG, "%s", s_err); vTaskDelay(pdMS_TO_TICKS(30000)); }
            continue;
        }
        if (!data_ready()) {
            vTaskDelay(pdMS_TO_TICKS(15));
            if (s_at && esp_timer_get_time() - s_at > 5000000 && s_readings) {
                // Five seconds with nothing: start over (it may have been unplugged).
                uint16_t id;
                if (rd16(IDENTIFICATION__MODEL_ID, &id) != ESP_OK || id != 0xEACC) {
                    s_found = false; s_err = "stopped answering"; sense_changed();
                }
                s_at = esp_timer_get_time();
            }
            continue;
        }
        uint8_t raw = 0;
        uint16_t mm = 0, sig = 0;
        rd8(RESULT__RANGE_STATUS, &raw);
        rd16(RESULT__FINAL_RANGE_MM_SD0, &mm);
        rd16(RESULT__PEAK_SIGNAL_RATE_SD0, &sig);
        wr8(SYSTEM__INTERRUPT_CLEAR, 0x01);
        raw &= 0x1f;
        s_status = status_text(raw);
        s_readings++;
        s_at = esp_timer_get_time();
        if (raw == 9) { s_mm = mm; s_signal = sig * 8; }
        else s_mm = 0;
    }
}

void tof_start(void)
{
    i2c_master_bus_config_t bus = {
        .i2c_port = 0, .sda_io_num = PIN_I2C_SDA, .scl_io_num = PIN_I2C_SCL, .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7, .flags.enable_internal_pullup = true,
    };
    i2c_master_bus_handle_t h;
    if (i2c_new_master_bus(&bus, &h) != ESP_OK) { s_err = "no I2C bus"; return; }
    i2c_device_config_t dev = { .dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = ADDR, .scl_speed_hz = 400000 };
    if (i2c_master_bus_add_device(h, &dev, &s_dev) != ESP_OK) { s_err = "no I2C device"; return; }
    xTaskCreate(tof_task, "tof", 3072, NULL, 5, NULL);
}

bool tof_ok(void) { return s_found; }

cJSON *tof_json(void)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "ok", s_found);
    bool fresh = s_found && s_at && esp_timer_get_time() - s_at < 2000000;
    if (fresh && s_mm) {
        cJSON_AddNumberToObject(o, "mm", s_mm);
        cJSON_AddNumberToObject(o, "signal", s_signal);
    }
    cJSON_AddStringToObject(o, "status", s_found ? (fresh ? s_status : "quiet") : "missing");
    cJSON_AddNumberToObject(o, "readings", s_readings);
    cJSON_AddStringToObject(o, "error", s_err);
    return o;
}
