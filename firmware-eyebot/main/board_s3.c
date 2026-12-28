// Waveshare ESP32-S3-CAM-OVxxxx: the I2C bus everything shares (sound chips, camera), and its small
// input/output chip (a CH32V003 at 0x24: direction register 2, output register 3), which has the
// amplifier, the camera's power, the user light and the battery's switch.
#include "driver/gpio.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "board.h"

static const char *TAG = "board";
#define PIN_SDA 8
#define PIN_SCL 7
#define KEY_BOOT 0
#define KEY_PWR 15
#define IOX_ADDR 0x24
#define IOX_DIR 2                    // 1: output
#define IOX_OUT 3
enum { IOX_TOUCH_RST = 1 << 0, IOX_LCD_RST = 1 << 1, IOX_SD_CD = 1 << 2, IOX_CAM_PWDN = 1 << 3,
       IOX_AMP = 1 << 4, IOX_BAT = 1 << 5, IOX_LED = 1 << 6 };   // the light is lit when low

static i2c_master_bus_handle_t s_bus;
static i2c_master_dev_handle_t s_iox;
static SemaphoreHandle_t s_lock;
static uint8_t s_out = IOX_TOUCH_RST | IOX_LCD_RST | IOX_BAT | IOX_LED;

i2c_master_bus_handle_t board_i2c(void) { return s_bus; }

static void iox(uint8_t bit, bool on)
{
    if (!s_iox) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    uint8_t out = on ? s_out | bit : s_out & ~bit;
    if (out != s_out) {
        uint8_t d[] = { IOX_OUT, out };
        if (i2c_master_transmit(s_iox, d, 2, 100) == ESP_OK) s_out = out;
    }
    xSemaphoreGive(s_lock);
}

void board_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    const i2c_master_bus_config_t bus = { .i2c_port = BOARD_I2C_PORT, .sda_io_num = PIN_SDA, .scl_io_num = PIN_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT, .glitch_ignore_cnt = 7, .flags.enable_internal_pullup = true };
    ESP_ERROR_CHECK(i2c_new_master_bus(&bus, &s_bus));
    const i2c_device_config_t dev = { .device_address = IOX_ADDR, .scl_speed_hz = 400000 };
    ESP_ERROR_CHECK(i2c_master_bus_add_device(s_bus, &dev, &s_iox));
    uint8_t out[] = { IOX_OUT, s_out }, dir[] = { IOX_DIR, 0xFF & ~(IOX_SD_CD | 1 << 7) };
    esp_err_t err = ESP_FAIL;
    for (int i = 0; i < 5 && err != ESP_OK; i++) {
        if (i) vTaskDelay(pdMS_TO_TICKS(50));       // it's a little computer of its own: it may still be starting
        err = i2c_master_transmit(s_iox, out, 2, 100);
        if (err == ESP_OK) err = i2c_master_transmit(s_iox, dir, 2, 100);
    }
    if (err != ESP_OK) ESP_LOGE(TAG, "the input/output chip doesn't answer: no speaker");
    const gpio_config_t keys = { .pin_bit_mask = 1ULL << KEY_BOOT | 1ULL << KEY_PWR, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE };
    gpio_config(&keys);
}

void board_led(bool on) { iox(IOX_LED, !on); }
void board_amp(bool on) { iox(IOX_AMP, on); }
void board_cam_power(bool on) { iox(IOX_CAM_PWDN, !on); }
void board_off(void) { iox(IOX_BAT, false); }
bool board_talk_key(void) { return gpio_get_level(KEY_BOOT) == 0; }
bool board_pwr_key(void) { return gpio_get_level(KEY_PWR) == 0; }
