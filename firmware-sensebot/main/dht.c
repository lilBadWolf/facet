// DHT22 / AM2302 on one data line (PIN_DHT, open drain with a pull-up). Read every 5 s, the
// sensor's own pace being one reading per 2 s at most; the last good reading is kept, and counts
// as current for 5 minutes.
//
// The exchange: pull the line low 2 ms, let go; the sensor answers low 80 us, high 80 us, then
// 40 bits, each low ~50 us and then high 26-28 us (a 0) or ~70 us (a 1): humidity x10 (16 bits),
// temperature x10 (15 bits, top bit = below zero), checksum. The bits are timed with interrupts
// off, about 5 ms.
#include <math.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_rom_sys.h"
#include "esp_timer.h"
#include "sensor.h"

static const char *TAG = "dht";
#define EVERY_MS   5000
#define FRESH_US   (300 * 1000000LL)

static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static float s_c = NAN, s_rh = NAN;
static int64_t s_at;               // when the last good reading came (0: never)
static uint32_t s_good, s_bad;
static const char *s_last_err = "";

// Microseconds until the line reaches `level`, or -1 after `limit` us.
static inline int wait_for(int level, int limit)
{
    int64_t t0 = esp_timer_get_time();
    while (gpio_get_level(PIN_DHT) != level) {
        if (esp_timer_get_time() - t0 > limit) return -1;
    }
    return (int)(esp_timer_get_time() - t0);
}

static const char *read_once(float *c, float *rh)
{
    uint8_t b[5] = {0};
    const char *err = NULL;
    gpio_set_level(PIN_DHT, 0);
    esp_rom_delay_us(2000);
    portENTER_CRITICAL(&s_mux);
    gpio_set_level(PIN_DHT, 1);
    if (wait_for(0, 100) < 0) err = "no answer (is it wired to GPIO3 and powered?)";
    else if (wait_for(1, 100) < 0 || wait_for(0, 100) < 0) err = "bad start";
    else {
        for (int i = 0; i < 40 && !err; i++) {
            if (wait_for(1, 80) < 0) { err = "lost a bit"; break; }
            int high = wait_for(0, 100);
            if (high < 0) { err = "lost a bit"; break; }
            b[i / 8] = (b[i / 8] << 1) | (high > 40);
        }
    }
    portEXIT_CRITICAL(&s_mux);
    if (err) return err;
    if ((uint8_t)(b[0] + b[1] + b[2] + b[3]) != b[4]) return "checksum";
    float h = ((b[0] << 8) | b[1]) / 10.0f;
    float t = (((b[2] & 0x7f) << 8) | b[3]) / 10.0f;
    if (b[2] & 0x80) t = -t;
    if (h > 100 || t < -40 || t > 80) return "out of range";
    *c = t;
    *rh = h;
    return NULL;
}

static void dht_task(void *arg)
{
    bool was_ok = false;
    vTaskDelay(pdMS_TO_TICKS(2000));   // the sensor needs a second or two after power-up
    for (;;) {
        float c = 0, rh = 0;
        const char *err = read_once(&c, &rh);
        if (!err) {
            portENTER_CRITICAL(&s_mux);
            s_c = c; s_rh = rh; s_at = esp_timer_get_time();
            portEXIT_CRITICAL(&s_mux);
            s_good++;
            s_last_err = "";
        } else {
            s_bad++;
            s_last_err = err;
            ESP_LOGD(TAG, "%s", err);
        }
        bool ok = dht_ok();
        if (ok != was_ok) {
            if (ok) ESP_LOGI(TAG, "%.1f C, %.1f%%", s_c, s_rh);
            else ESP_LOGW(TAG, "no good reading lately (%s)", s_last_err);
            was_ok = ok;
            sense_changed();
        }
        vTaskDelay(pdMS_TO_TICKS(EVERY_MS));
    }
}

void dht_start(void)
{
    gpio_config_t io = {
        .pin_bit_mask = 1ULL << PIN_DHT, .mode = GPIO_MODE_INPUT_OUTPUT_OD, .pull_up_en = GPIO_PULLUP_ENABLE,
    };
    gpio_config(&io);
    gpio_set_level(PIN_DHT, 1);
    xTaskCreate(dht_task, "dht", 2560, NULL, 6, NULL);
}

bool dht_ok(void) { return s_at && esp_timer_get_time() - s_at < FRESH_US; }

bool dht_get(float *c, float *rh, int *age_s)
{
    portENTER_CRITICAL(&s_mux);
    *c = s_c; *rh = s_rh;
    int64_t at = s_at;
    portEXIT_CRITICAL(&s_mux);
    *age_s = at ? (int)((esp_timer_get_time() - at) / 1000000) : -1;
    return at && esp_timer_get_time() - at < FRESH_US;
}

cJSON *dht_json(void)
{
    cJSON *o = cJSON_CreateObject();
    float c, rh;
    int age;
    bool ok = dht_get(&c, &rh, &age);
    cJSON_AddBoolToObject(o, "ok", ok);
    if (ok) {
        cJSON_AddNumberToObject(o, "temperature_c", round(c * 10.0) / 10.0);
        cJSON_AddNumberToObject(o, "temperature_f", round((c * 9.0 / 5 + 32) * 10) / 10.0);
        cJSON_AddNumberToObject(o, "humidity", round(rh * 10.0) / 10.0);
    }
    cJSON_AddNumberToObject(o, "age", age);
    cJSON_AddNumberToObject(o, "good", s_good);
    cJSON_AddNumberToObject(o, "bad", s_bad);
    cJSON_AddStringToObject(o, "error", s_last_err);
    return o;
}
