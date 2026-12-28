// QMI8658 6-axis IMU (accelerometer + gyroscope) on the shared I2C bus, at 0x6B (or 0x6A).
// Read when asked (GET /api/sensors): the board's tilt, how fast it's turning, and the chip's
// temperature. Accelerometer ±4 g, gyroscope ±512 °/s, both at about 235 Hz.
#include "imu.h"
#include <math.h>
#include "bsp/esp-bsp.h"
#include "driver/i2c_master.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"
#include "esp_heap_caps.h"

static const char *TAG = "imu";

#define REG_WHO_AM_I 0x00   // 0x05
#define REG_CTRL1    0x02   // bit 6: address auto-increment
#define REG_CTRL2    0x03   // accelerometer: range 6:4, ODR 3:0
#define REG_CTRL3    0x04   // gyroscope: range 6:4, ODR 3:0
#define REG_CTRL7    0x08   // bit 0 accelerometer on, bit 1 gyroscope on
#define REG_TEMP_L   0x33   // then TEMP_H, AX..AZ, GX..GZ (little-endian)

static i2c_master_dev_handle_t s_dev;
static double s_bias[3];   // the gyroscope at rest, measured at start-up

static int rd(uint8_t reg, uint8_t *buf, size_t n)
{
    return i2c_master_transmit_receive(s_dev, &reg, 1, buf, n, 100) == ESP_OK ? 0 : -1;
}

static esp_err_t wr(uint8_t reg, uint8_t v)
{
    uint8_t b[2] = {reg, v};
    return i2c_master_transmit(s_dev, b, 2, 100);
}

static void zero_task(void *arg);
esp_err_t imu_init(void)
{
    if (bsp_i2c_init() != ESP_OK) return ESP_FAIL;
    const uint8_t addrs[] = {0x6B, 0x6A};
    for (int i = 0; i < 2 && !s_dev; i++) {
        i2c_device_config_t cfg = {.dev_addr_length = I2C_ADDR_BIT_LEN_7, .device_address = addrs[i], .scl_speed_hz = 400000};
        if (i2c_master_bus_add_device(bsp_i2c_get_handle(), &cfg, &s_dev) != ESP_OK) { s_dev = NULL; continue; }
        uint8_t id = 0;
        if (rd(REG_WHO_AM_I, &id, 1) || id != 0x05) { i2c_master_bus_rm_device(s_dev); s_dev = NULL; }
    }
    if (!s_dev) { ESP_LOGW(TAG, "no QMI8658 answering"); return ESP_ERR_NOT_FOUND; }
    wr(REG_CTRL1, 0x40);
    wr(REG_CTRL2, (1 << 4) | 0x05);   // ±4 g
    wr(REG_CTRL3, (5 << 4) | 0x05);   // ±512 °/s
    wr(REG_CTRL7, 0x03);
    xTaskCreateWithCaps(zero_task, "imu_zero", 3072, NULL, 3, NULL, MALLOC_CAP_SPIRAM);   // start-up doesn't wait for it
    return ESP_OK;
}

static void zero_task(void *arg)
{
    // The gyroscope reads a few degrees a second at rest (it isn't calibrated): half a second of
    // samples at start-up, when the board is sitting still, is the offset taken off every reading.
    vTaskDelay(pdMS_TO_TICKS(100));
    double sum[3] = {0}, lo[3], hi[3];
    int n = 0;
    for (int k = 0; k < 50; k++, vTaskDelay(pdMS_TO_TICKS(10))) {
        uint8_t b[6];
        if (rd(REG_TEMP_L + 8, b, 6)) continue;
        for (int i = 0; i < 3; i++) {
            double v = (int16_t)(b[2 * i] | (b[2 * i + 1] << 8)) / 64.0;
            sum[i] += v;
            if (!n || v < lo[i]) lo[i] = v;
            if (!n || v > hi[i]) hi[i] = v;
        }
        n++;
    }
    // Picked up or turned meanwhile: that's not the offset. None is closer than a wrong one.
    bool still = n > 0;
    for (int i = 0; i < 3 && still; i++) still = hi[i] - lo[i] < 5 && fabs(sum[i] / n) < 25;
    for (int i = 0; i < 3 && still; i++) s_bias[i] = sum[i] / n;
    ESP_LOGI(TAG, "QMI8658 ready (gyro offset %.1f, %.1f, %.1f)", s_bias[0], s_bias[1], s_bias[2]);
    vTaskDeleteWithCaps(NULL);
}

bool imu_gravity(float g[3])
{
    uint8_t b[6];
    if (!s_dev || rd(REG_TEMP_L + 2, b, sizeof(b))) return false;
    for (int i = 0; i < 3; i++) g[i] = (int16_t)(b[2 * i] | (b[2 * i + 1] << 8)) / 8192.0f;
    return true;
}

cJSON *imu_json(void)
{
    if (!s_dev) return NULL;
    uint8_t b[14];
    if (rd(REG_TEMP_L, b, sizeof(b))) return NULL;
    int16_t v[6];
    for (int i = 0; i < 6; i++) v[i] = (int16_t)(b[2 + 2 * i] | (b[3 + 2 * i] << 8));
    double ax = v[0] / 8192.0, ay = v[1] / 8192.0, az = v[2] / 8192.0;
    double gx = v[3] / 64.0 - s_bias[0], gy = v[4] / 64.0 - s_bias[1], gz = v[5] / 64.0 - s_bias[2];
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "temperature_c", round(((int8_t)b[1] + b[0] / 256.0) * 10) / 10);
    cJSON *a = cJSON_AddArrayToObject(o, "accel_g"), *g = cJSON_AddArrayToObject(o, "gyro_dps");
    double av[3] = {ax, ay, az}, gv[3] = {gx, gy, gz};
    for (int i = 0; i < 3; i++) {
        cJSON_AddItemToArray(a, cJSON_CreateNumber(round(av[i] * 1000) / 1000));
        cJSON_AddItemToArray(g, cJSON_CreateNumber(round(gv[i] * 10) / 10));
    }
    double r2d = 180 / M_PI;
    cJSON_AddNumberToObject(o, "pitch", round(atan2(-ax, sqrt(ay * ay + az * az)) * r2d * 10) / 10);
    cJSON_AddNumberToObject(o, "roll", round(atan2(ay, az) * r2d * 10) / 10);
    cJSON_AddNumberToObject(o, "turning_dps", round(sqrt(gx * gx + gy * gy + gz * gz) * 10) / 10);
    return o;
}
