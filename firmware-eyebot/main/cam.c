// The camera (AI-Thinker ESP32-CAM pinout), its settings (NVS "cam"/"cfg", JSON), the frames
// every viewer shares, the flash LED, and motion detection.
//
// Frames: one grabber task pulls JPEGs from the sensor while anyone wants them (a viewer asked in
// the last 2 s, or motion detection is on) and publishes each as a reference-counted copy, so the
// dashboard, /capture, RTSP and the motion check all read the same frame without waiting on each
// other.
//
// Motion: a few times a second the latest frame is decoded at 1/8 scale, averaged into a 32x24
// grid of brightness and compared with a slowly updated background. Enough changed cells, two
// checks in a row, is movement. The room watch on the tool server hears "arrived" when movement
// starts, "here" each minute it goes on, and "empty" after the quiet minutes; on "arrived" the
// tool server looks through this camera to see who it is.
#include <ctype.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_camera.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "img_converters.h"
#include "mdns.h"
#include "nvs.h"
#include "sdkconfig.h"
#include "eyebot.h"

static const char *TAG = "cam";

// AI-Thinker ESP32-CAM
#define PIN_PWDN 32
#define PIN_XCLK 0
#define PIN_SIOD 26
#define PIN_SIOC 27
#define PIN_D7 35
#define PIN_D6 34
#define PIN_D5 39
#define PIN_D4 36
#define PIN_D3 21
#define PIN_D2 19
#define PIN_D1 18
#define PIN_D0 5
#define PIN_VSYNC 25
#define PIN_HREF 23
#define PIN_PCLK 22
#define PIN_FLASH 4                 // the white LED (LEDC timer 1; the camera's clock has timer 0)
#define FLASH_MAX_DUTY 170          // of 255: the LED gets hot at full power

const eye_size_t eye_sizes[] = {
    { "qvga", "320x240", FRAMESIZE_QVGA },   { "vga", "640x480", FRAMESIZE_VGA },
    { "svga", "800x600", FRAMESIZE_SVGA },   { "xga", "1024x768", FRAMESIZE_XGA },
    { "hd", "1280x720", FRAMESIZE_HD },      { "sxga", "1280x1024", FRAMESIZE_SXGA },
    { "uxga", "1600x1200", FRAMESIZE_UXGA },
};
const int eye_nsizes = sizeof(eye_sizes) / sizeof(*eye_sizes);

static eye_settings_t s_set = {
    .framesize = 2, .quality = 12, .brightness = 1, .contrast = 0, .saturation = -2,
    .hmirror = false, .vflip = true, .light = 0, .motion = true, .sensitivity = 2, .quiet_min = 5, .tools = CONFIG_FACET_TOOLS_URL,
};
static bool s_loaded, s_ok;
static char s_sensor[16] = "none";
static SemaphoreHandle_t s_lock;     // s_latest, refs, s_set
static frame_t *s_latest;
static uint32_t s_seq;
static volatile int64_t s_view_until;   // viewers asked for frames until then
static TaskHandle_t s_grabber;
static float s_fps;
static volatile bool s_light_changed;   // the flash LED went on or off: motion starts over

// ---- settings ---------------------------------------------------------------------------------
static int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }

static cJSON *settings_json(const eye_settings_t *s)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "size", eye_sizes[s->framesize].id);
    cJSON_AddNumberToObject(o, "quality", s->quality);
    cJSON_AddNumberToObject(o, "brightness", s->brightness);
    cJSON_AddNumberToObject(o, "contrast", s->contrast);
    cJSON_AddNumberToObject(o, "saturation", s->saturation);
    cJSON_AddBoolToObject(o, "hmirror", s->hmirror);
    cJSON_AddBoolToObject(o, "vflip", s->vflip);
    cJSON_AddNumberToObject(o, "light", s->light);
    cJSON_AddBoolToObject(o, "motion", s->motion);
    cJSON_AddNumberToObject(o, "sensitivity", s->sensitivity);
    cJSON_AddNumberToObject(o, "quiet_min", s->quiet_min);
    cJSON_AddStringToObject(o, "tools", s->tools);
    cJSON_AddStringToObject(o, "facet", s->facet);
    return o;
}

// Fields present in j replace those in s; anything out of range is refused.
static esp_err_t parse_settings(const cJSON *j, eye_settings_t *s)
{
    const cJSON *v;
    if ((v = cJSON_GetObjectItem(j, "size"))) {
        int at = -1;
        for (int i = 0; i < eye_nsizes; i++) if (cJSON_IsString(v) && !strcmp(v->valuestring, eye_sizes[i].id)) at = i;
        if (at < 0) return ESP_ERR_INVALID_ARG;
        s->framesize = at;
    }
#define NUM(key, field, lo, hi) \
    if ((v = cJSON_GetObjectItem(j, key))) { if (!cJSON_IsNumber(v)) return ESP_ERR_INVALID_ARG; s->field = clampi(v->valueint, lo, hi); }
#define FLAG(key, field) \
    if ((v = cJSON_GetObjectItem(j, key))) { if (!cJSON_IsBool(v)) return ESP_ERR_INVALID_ARG; s->field = cJSON_IsTrue(v); }
    NUM("quality", quality, 10, 40)
    NUM("brightness", brightness, -2, 2)
    NUM("contrast", contrast, -2, 2)
    NUM("saturation", saturation, -2, 2)
    NUM("light", light, 0, 100)
    NUM("sensitivity", sensitivity, 1, 3)
    NUM("quiet_min", quiet_min, 1, 60)
    FLAG("hmirror", hmirror)
    FLAG("vflip", vflip)
    FLAG("motion", motion)
    if ((v = cJSON_GetObjectItem(j, "tools"))) {
        if (!cJSON_IsString(v) || strlen(v->valuestring) > URL_MAX_LEN) return ESP_ERR_INVALID_ARG;
        const char *u = v->valuestring;
        if (*u && strncmp(u, "http://", 7) && strncmp(u, "https://", 8)) return ESP_ERR_INVALID_ARG;
        strlcpy(s->tools, u, sizeof(s->tools));
        for (size_t n = strlen(s->tools); n && s->tools[n - 1] == '/'; ) s->tools[--n] = 0;
    }
    if ((v = cJSON_GetObjectItem(j, "facet"))) {
        if (!cJSON_IsString(v) || !dev_text_ok(v->valuestring, NAME_MAX_LEN, true)) return ESP_ERR_INVALID_ARG;
        strlcpy(s->facet, v->valuestring, sizeof(s->facet));
    }
    return ESP_OK;
}

static void load_settings(void)
{
    if (s_loaded) return;
    s_loaded = true;
    if (!s_lock) s_lock = xSemaphoreCreateMutex();
    nvs_handle_t h;
    if (nvs_open("cam", NVS_READONLY, &h) != ESP_OK) return;
    size_t n = 0;
    char *txt = NULL;
    if (nvs_get_str(h, "cfg", NULL, &n) == ESP_OK && n < 1024 && (txt = malloc(n)) && nvs_get_str(h, "cfg", txt, &n) == ESP_OK) {
        cJSON *j = cJSON_Parse(txt);
        eye_settings_t s = s_set;
        if (j && parse_settings(j, &s) == ESP_OK) s_set = s;
        cJSON_Delete(j);
    }
    free(txt);
    nvs_close(h);
}

static void save_settings(void)
{
    cJSON *j = settings_json(&s_set);
    char *txt = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    nvs_handle_t h;
    if (txt && nvs_open("cam", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_str(h, "cfg", txt);
        nvs_commit(h);
        nvs_close(h);
    }
    free(txt);
}

void eye_settings(eye_settings_t *out)
{
    load_settings();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_set;
    xSemaphoreGive(s_lock);
}

// The driver sets a sensor up with hundreds of register writes and gives up at the first one that's
// lost, which happens at random on these boards: that one is sent again (linked in with --wrap, see
// CMakeLists.txt).
#define WRITE_TRIES 5
static int s_rewrites;
int __real_SCCB_Write16(uint8_t addr, uint16_t reg, uint8_t data);
int __real_SCCB_Write(uint8_t addr, uint8_t reg, uint8_t data);
int __wrap_SCCB_Write16(uint8_t addr, uint16_t reg, uint8_t data)
{
    int err = __real_SCCB_Write16(addr, reg, data);
    for (int i = 1; err && i < WRITE_TRIES; i++) {
        s_rewrites++;
        vTaskDelay(pdMS_TO_TICKS(10));
        err = __real_SCCB_Write16(addr, reg, data);
    }
    return err;
}
int __wrap_SCCB_Write(uint8_t addr, uint8_t reg, uint8_t data)
{
    int err = __real_SCCB_Write(addr, reg, data);
    for (int i = 1; err && i < WRITE_TRIES; i++) {
        s_rewrites++;
        vTaskDelay(pdMS_TO_TICKS(10));
        err = __real_SCCB_Write(addr, reg, data);
    }
    return err;
}

static void apply_sensor(const eye_settings_t *s)
{
    sensor_t *x = s_ok ? esp_camera_sensor_get() : NULL;
    if (!x) return;
    x->set_framesize(x, eye_sizes[s->framesize].fs);
    x->set_quality(x, s->quality);
    x->set_brightness(x, s->brightness);
    x->set_contrast(x, s->contrast);
    x->set_saturation(x, s->saturation);
    x->set_hmirror(x, s->hmirror);
    x->set_vflip(x, s->vflip);
}

esp_err_t eye_apply(const cJSON *j)
{
    load_settings();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    eye_settings_t s = s_set;
    esp_err_t err = parse_settings(j, &s);
    bool motion_changed = s.motion != s_set.motion || strcmp(s.facet, s_set.facet);   // both are announced
    if (err == ESP_OK) s_set = s;
    xSemaphoreGive(s_lock);
    if (err != ESP_OK) return err;
    apply_sensor(&s);
    save_settings();
    if (motion_changed) net_announce();
    if (s_grabber) xTaskNotifyGive(s_grabber);
    return ESP_OK;
}

cJSON *eye_json(void)
{
    eye_settings_t s;
    eye_settings(&s);
    cJSON *o = settings_json(&s);
    cJSON_AddBoolToObject(o, "ok", s_ok);
    cJSON_AddStringToObject(o, "sensor", s_sensor);
    cJSON_AddNumberToObject(o, "fps", lroundf(s_fps * 10) / 10.0);
    cJSON *sizes = cJSON_AddArrayToObject(o, "sizes");
    for (int i = 0; i < eye_nsizes; i++) {
        cJSON *z = cJSON_CreateObject();
        cJSON_AddStringToObject(z, "id", eye_sizes[i].id);
        cJSON_AddStringToObject(z, "label", eye_sizes[i].label);
        cJSON_AddItemToArray(sizes, z);
    }
    return o;
}

bool eye_ok(void) { return s_ok; }
const char *eye_sensor(void) { return s_sensor; }
float eye_fps(void) { return s_fps; }
uint32_t eye_seq(void) { return s_seq; }

// ---- frames -----------------------------------------------------------------------------------
void eye_release(frame_t *f)
{
    if (!f) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    bool last = --f->refs == 0;
    xSemaphoreGive(s_lock);
    if (last) heap_caps_free(f);
}

static frame_t *next_frame(uint32_t after, int timeout_ms, bool viewer)
{
    if (!s_ok) return NULL;
    int64_t until = esp_timer_get_time() + timeout_ms * 1000LL;
    for (;;) {
        int64_t now = esp_timer_get_time();
        if (viewer) {
            bool idle = s_view_until < now;
            s_view_until = now + 2000000;
            if (idle && s_grabber) xTaskNotifyGive(s_grabber);
        }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        frame_t *f = s_latest;
        if (f && f->seq != after) f->refs++;
        else f = NULL;
        xSemaphoreGive(s_lock);
        if (f) return f;
        if (now > until) return NULL;
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}

frame_t *eye_frame(uint32_t after, int timeout_ms) { return next_frame(after, timeout_ms, true); }

// GET /capture?light=1: the LED on for one picture, whatever the setting. It goes off by itself
// if the picture never comes.
#define LIT_PCT 60
#define LIT_SETTLE_US 900000           // the exposure catches up with the light
static volatile int64_t s_lit_until;
frame_t *eye_frame_lit(int timeout_ms)
{
    int64_t start = esp_timer_get_time();
    s_lit_until = start + 4000000;
    frame_t *f = NULL;
    do {
        eye_release(f);
        f = eye_frame(eye_seq(), timeout_ms);
    } while (f && esp_timer_get_time() - start < LIT_SETTLE_US);
    s_lit_until = 0;
    return f;
}

static void set_light(uint8_t pct)
{
    static int last = -1;
    int duty = pct * FLASH_MAX_DUTY / 100;
    if (duty == last) return;
    if ((last > 0) != (duty > 0)) s_light_changed = true;
    last = duty;
    ledc_set_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_1, duty);
    ledc_update_duty(LEDC_LOW_SPEED_MODE, LEDC_CHANNEL_1);
}

static volatile bool s_stop, s_stopped;

static void grab_task(void *arg)
{
    int count = 0, missed = 0;
    int64_t window = esp_timer_get_time();
    for (;;) {
        if (s_stop) { set_light(0); s_stopped = true; vTaskSuspend(NULL); }
        eye_settings_t s;
        eye_settings(&s);
        int64_t now = esp_timer_get_time();
        bool viewers = s_view_until > now;
        if (!viewers && !s.motion) {
            set_light(0);
            s_fps = 0;
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(1000));
            continue;
        }
        set_light(s_lit_until > now ? (s.light > LIT_PCT ? s.light : LIT_PCT) : viewers ? s.light : 0);
        camera_fb_t *fb = esp_camera_fb_get();
        if (!fb) {
            // A register write the sensor missed at the start can leave it sending nothing: set it again.
            if (++missed % 2 == 0) { ESP_LOGW(TAG, "no pictures: setting the sensor again"); apply_sensor(&s); }
            vTaskDelay(pdMS_TO_TICKS(50));
            continue;
        }
        missed = 0;
        frame_t *f = heap_caps_malloc(sizeof(frame_t) + fb->len, MALLOC_CAP_SPIRAM);
        if (f) {
            f->buf = (uint8_t *)(f + 1);
            memcpy(f->buf, fb->buf, fb->len);
            f->len = fb->len;
            f->w = fb->width;
            f->h = fb->height;
            f->refs = 1;
        }
        esp_camera_fb_return(fb);
        if (!f) { vTaskDelay(pdMS_TO_TICKS(50)); continue; }
        xSemaphoreTake(s_lock, portMAX_DELAY);
        frame_t *old = s_latest;
        f->seq = ++s_seq ? s_seq : ++s_seq;   // never 0: "after 0" means any frame
        s_latest = f;
        xSemaphoreGive(s_lock);
        eye_release(old);
        count++;
        if (now - window >= 2000000) {
            s_fps = count * 1e6f / (now - window);
            count = 0;
            window = now;
        }
        // Motion alone needs a few frames a second, not the sensor's full rate.
        if (!viewers) vTaskDelay(pdMS_TO_TICKS(150));
    }
}

// Switches the camera off for good, before a firmware update: it streams into PSRAM all the time, and
// writing flash meanwhile crashed the board at a random point of the upload. A restart brings it back.
void eye_stop(void)
{
    if (!s_ok) return;
    s_stop = true;
    if (s_grabber) xTaskNotifyGive(s_grabber);
    for (int i = 0; i < 60 && !s_stopped; i++) vTaskDelay(pdMS_TO_TICKS(100));
    s_ok = false;
    esp_camera_deinit();
}

esp_err_t eye_start(void)
{
    load_settings();
    ledc_timer_config_t t = { .speed_mode = LEDC_LOW_SPEED_MODE, .duty_resolution = LEDC_TIMER_8_BIT,
                              .timer_num = LEDC_TIMER_1, .freq_hz = 5000, .clk_cfg = LEDC_AUTO_CLK };
    ledc_timer_config(&t);
    ledc_channel_config_t c = { .gpio_num = PIN_FLASH, .speed_mode = LEDC_LOW_SPEED_MODE, .channel = LEDC_CHANNEL_1,
                                .timer_sel = LEDC_TIMER_1, .duty = 0 };
    ledc_channel_config(&c);

    camera_config_t cfg = {
        .pin_pwdn = PIN_PWDN, .pin_reset = -1, .pin_xclk = PIN_XCLK,
        .pin_sccb_sda = PIN_SIOD, .pin_sccb_scl = PIN_SIOC,
        .pin_d7 = PIN_D7, .pin_d6 = PIN_D6, .pin_d5 = PIN_D5, .pin_d4 = PIN_D4,
        .pin_d3 = PIN_D3, .pin_d2 = PIN_D2, .pin_d1 = PIN_D1, .pin_d0 = PIN_D0,
        .pin_vsync = PIN_VSYNC, .pin_href = PIN_HREF, .pin_pclk = PIN_PCLK,
        .xclk_freq_hz = 20000000, .ledc_timer = LEDC_TIMER_0, .ledc_channel = LEDC_CHANNEL_0,
        .pixel_format = PIXFORMAT_JPEG,
        .frame_size = FRAMESIZE_UXGA,   // buffers sized for the largest choice; the setting follows
        .jpeg_quality = 10, .fb_count = 2,
        .fb_location = CAMERA_FB_IN_PSRAM, .grab_mode = CAMERA_GRAB_LATEST,
    };
    // Some modules miss register writes during setup (a sagging 3.3 V, a marginal clock): power
    // the sensor off and on through PWDN and try again, at a slower clock after the first try.
    esp_err_t err = ESP_FAIL;
    for (int attempt = 0; attempt < 4 && err != ESP_OK; attempt++) {
        if (attempt) {
            esp_camera_deinit();
            gpio_reset_pin(PIN_PWDN);
            gpio_set_direction(PIN_PWDN, GPIO_MODE_OUTPUT);
            gpio_set_level(PIN_PWDN, 1);
            vTaskDelay(pdMS_TO_TICKS(200));
            gpio_set_level(PIN_PWDN, 0);
            vTaskDelay(pdMS_TO_TICKS(200));
            cfg.xclk_freq_hz = 10000000;
            ESP_LOGW(TAG, "camera setup failed; again at 10 MHz (try %d)", attempt + 1);
        }
        err = esp_camera_init(&cfg);
    }
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "camera didn't start (0x%x): is its ribbon cable seated, and the board on 5 V?", err);
        return err;
    }
    sensor_t *x = esp_camera_sensor_get();
    camera_sensor_info_t *info = x ? esp_camera_sensor_get_info(&x->id) : NULL;
    strlcpy(s_sensor, info ? info->name : "unknown", sizeof(s_sensor));
    s_ok = true;
    eye_settings_t s;
    eye_settings(&s);
    apply_sensor(&s);
    ESP_LOGI(TAG, "%s camera, %s (%d writes sent again)", s_sensor, eye_sizes[s.framesize].label, s_rewrites);
    xTaskCreatePinnedToCore(grab_task, "grab", 4096, NULL, 5, &s_grabber, 1);
    return ESP_OK;
}

// ---- motion -----------------------------------------------------------------------------------
#define GW 32
#define GH 24
#define CELLS (GW * GH)

typedef enum { EV_ARRIVED, EV_HERE, EV_EMPTY } ev_t;
static const char *const EV_NAME[] = { "arrived", "here", "empty" };
static QueueHandle_t s_events;
static float s_score;                 // % of cells changed, last check
static int64_t s_last_motion;         // when movement was last seen (us), 0 = never
static bool s_occupied;
static char s_last_event[12] = "", s_last_result[64] = "";
static int64_t s_last_report;

cJSON *motion_json(void)
{
    eye_settings_t s;
    eye_settings(&s);
    int64_t now = esp_timer_get_time();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "enabled", s.motion);
    cJSON_AddNumberToObject(o, "score", lroundf(s_score * 10) / 10.0);
    cJSON_AddBoolToObject(o, "moving", s_last_motion && now - s_last_motion < 2000000);
    cJSON_AddBoolToObject(o, "occupied", s_occupied);
    cJSON_AddNumberToObject(o, "since_s", s_last_motion ? (double)((now - s_last_motion) / 1000000) : -1);
    cJSON_AddStringToObject(o, "last_event", s_last_event);
    cJSON_AddStringToObject(o, "last_result", s_last_result);
    cJSON_AddNumberToObject(o, "last_report_s", s_last_report ? (double)((now - s_last_report) / 1000000) : -1);
    return o;
}

static void url_encode(char *out, size_t len, const char *in)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t k = 0;
    for (; *in && k + 4 < len; in++) {
        unsigned char c = *in;
        if (isalnum(c) || strchr("-_.~", c)) out[k++] = c;
        else { out[k++] = '%'; out[k++] = hex[c >> 4]; out[k++] = hex[c & 15]; }
    }
    out[k] = 0;
}

// http://toolbox.local:8282 -> http://192.168.1.10:8282: lwIP doesn't look up .local names.
static void resolve_local(const char *base, char *out, size_t len)
{
    strlcpy(out, base, len);
    const char *h = strstr(base, "://");
    if (!h) return;
    h += 3;
    const char *end = h + strcspn(h, ":/");
    size_t hl = end - h;
    if (hl < 7 || hl > 63 || strncmp(end - 6, ".local", 6)) return;
    char name[64];
    memcpy(name, h, hl - 6);
    name[hl - 6] = 0;
    esp_ip4_addr_t ip = {0};
    if (mdns_query_a(name, 2000, &ip) != ESP_OK || !ip.addr) return;
    snprintf(out, len, "%.*s" IPSTR "%s", (int)(h - base), base, IP2STR(&ip), end);
}

static void report(ev_t ev)
{
    eye_settings_t s;
    eye_settings(&s);
    strlcpy(s_last_event, EV_NAME[ev], sizeof(s_last_event));
    s_last_report = esp_timer_get_time();
    if (!s.tools[0]) { strlcpy(s_last_result, "no tool server set", sizeof(s_last_result)); return; }
    if (!net_connected()) { strlcpy(s_last_result, "offline", sizeof(s_last_result)); return; }
    char base[URL_MAX_LEN + 1], client[3 * NAME_MAX_LEN + 1], room[3 * NAME_MAX_LEN + 1], url[URL_MAX_LEN + 220];
    resolve_local(s.tools, base, sizeof(base));
    url_encode(client, sizeof(client), dev_name());
    url_encode(room, sizeof(room), dev_room());
    snprintf(url, sizeof(url), "%s/presence?client=%s&room=%s", base, client, room);
    // Set to a Facet: only it hears (the tool server still looks through this camera for who).
    char body[64 + NAME_MAX_LEN];
    if (s.facet[0]) snprintf(body, sizeof(body), "{\"event\":\"%s\",\"look\":true,\"facet\":\"%s\"}", EV_NAME[ev], s.facet);
    else snprintf(body, sizeof(body), "{\"event\":\"%s\",\"look\":true}", EV_NAME[ev]);
    esp_http_client_config_t c = { .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 20000 };
    esp_http_client_handle_t h = esp_http_client_init(&c);
    if (!h) return;
    esp_http_client_set_header(h, "Content-Type", "application/json");
    esp_http_client_set_post_field(h, body, strlen(body));
    esp_err_t err = esp_http_client_perform(h);
    if (err == ESP_OK) {
        int code = esp_http_client_get_status_code(h);
        snprintf(s_last_result, sizeof(s_last_result), code == 200 ? "sent" : "tool server answered %d", code);
    } else {
        snprintf(s_last_result, sizeof(s_last_result), "couldn't reach the tool server");
    }
    esp_http_client_cleanup(h);
    ESP_LOGI(TAG, "motion: %s -> %s", EV_NAME[ev], s_last_result);
}

static void report_task(void *arg)
{
    ev_t ev;
    for (;;) if (xQueueReceive(s_events, &ev, portMAX_DELAY)) report(ev);
}

static void motion_task(void *arg)
{
    static float bg[CELLS];
    static uint32_t sum[CELLS];
    static uint16_t cnt[CELLS];
    uint8_t *px = NULL;
    size_t px_size = 0;
    bool have_bg = false;
    int hits = 0;
    uint32_t last = 0;
    int64_t last_here = 0;
    for (;;) {
        eye_settings_t s;
        eye_settings(&s);
        int64_t now = esp_timer_get_time();
        if (!s.motion || !s_ok) {
            have_bg = false;
            s_score = 0;
            if (s_occupied) { s_occupied = false; }
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        // Quiet long enough: the room is empty.
        if (s_occupied && now - s_last_motion > (int64_t)s.quiet_min * 60000000LL) {
            s_occupied = false;
            ev_t ev = EV_EMPTY;
            xQueueSend(s_events, &ev, 0);
        }
        frame_t *f = next_frame(last, 1000, false);
        if (!f) continue;
        last = f->seq;
        int w = f->w / 8, h = f->h / 8;
        size_t need = (size_t)w * h * 2;
        if (need > px_size) {
            heap_caps_free(px);
            px = heap_caps_malloc(need, MALLOC_CAP_SPIRAM);
            px_size = px ? need : 0;
        }
        bool ok = px && jpg2rgb565(f->buf, f->len, px, JPG_SCALE_8X);
        eye_release(f);
        if (!ok || w < GW || h < GH) { vTaskDelay(pdMS_TO_TICKS(200)); continue; }
        memset(sum, 0, sizeof(sum));
        memset(cnt, 0, sizeof(cnt));
        for (int y = 0; y < h; y++) {
            int cy = y * GH / h;
            const uint8_t *row = px + (size_t)y * w * 2;
            for (int x = 0; x < w; x++) {
                uint16_t p = row[2 * x] | (row[2 * x + 1] << 8);   // little-endian (esp_jpeg, no byte swap)
                int r = (p >> 11) << 3, g = ((p >> 5) & 63) << 2, b = (p & 31) << 3;
                int i = cy * GW + x * GW / w;
                sum[i] += (r * 77 + g * 150 + b * 29) >> 8;
                cnt[i]++;
            }
        }
        if (s_light_changed) { s_light_changed = false; have_bg = false; }
        static const int THR[] = { 0, 25, 18, 12 }, MIN_CELLS[] = { 0, 46, 23, 12 };
        int changed = 0;
        for (int i = 0; i < CELLS; i++) {
            float v = cnt[i] ? (float)sum[i] / cnt[i] : 0;
            if (!have_bg) bg[i] = v;
            else if (fabsf(v - bg[i]) > THR[s.sensitivity]) changed++;
            bg[i] += (v - bg[i]) * 0.05f;
        }
        if (!have_bg) { have_bg = true; hits = 0; continue; }
        s_score = changed * 100.0f / CELLS;
        if (changed > CELLS * 3 / 4) {          // the whole picture changed: a light, not a person
            have_bg = false;
            hits = 0;
            continue;
        }
        hits = changed >= MIN_CELLS[s.sensitivity] ? hits + 1 : 0;
        if (hits >= 2) {
            s_last_motion = now;
            ev_t ev;
            if (!s_occupied) {
                s_occupied = true;
                last_here = now;
                ev = EV_ARRIVED;
                xQueueSend(s_events, &ev, 0);
            } else if (now - last_here > 60000000LL) {
                last_here = now;
                ev = EV_HERE;
                xQueueSend(s_events, &ev, 0);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(150));
    }
}

void motion_start(void)
{
    s_events = xQueueCreate(4, sizeof(ev_t));
    xTaskCreate(report_task, "report", 6144, NULL, 3, NULL);
    xTaskCreatePinnedToCore(motion_task, "motion", 4096, NULL, 2, NULL, 1);
}
