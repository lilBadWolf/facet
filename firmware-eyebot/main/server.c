// HTTP on port 80:
//   GET  /             the dashboard (dashboard.html)
//   GET  /capture      one JPEG (what the tool server's camera_look fetches)
//   GET  /stream       live MJPEG (multipart/x-mixed-replace), up to MAX_STREAMS at once
//   GET  /api/info     who it is, camera, motion, Wi-Fi, stream addresses
//   POST /api/camera   camera and motion settings (partial JSON)
//   POST /api/device   {"name", "room", "desc"}
//   POST /api/pin      {"pin": "1234"} sets it, "" clears it
//   POST /api/wifi     {"ssid", "pass"} adds a network; {"forget": "ssid"} drops one
//   GET  /api/scan     networks in range
//   POST /api/sound    the speaker's and microphones' settings (partial JSON; the board with sound)
//   POST /api/say      {"text", "voice"?} an announcement, or {"url"} an MP3 or WAV
//   POST /api/music    {"action": play|next|pause|resume|stop, "query"?}
//   POST /api/restart
//   POST /api/ota       the app image as the body: a firmware update over Wi-Fi (../../firmware/common/facet_ota.h)
// Watching is open on the LAN (the tool server fetches /capture with no PIN), and so are /api/say and
// /api/music, as passing a message to a Facet is. With a PIN set,
// every change carries it in an X-Facet-Pin header, as on the Facet board; five wrong in a row
// and it refuses everyone for a minute.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "eyebot.h"
#include "facet_ota.h"
#include "board.h"
#include "sound.h"

static const char *TAG = "http";
#define MAX_STREAMS 3
#define PIN_TRIES 5
#define PIN_LOCK_US (60 * 1000000LL)

extern const char dashboard_start[] asm("_binary_dashboard_html_start");
extern const char dashboard_end[] asm("_binary_dashboard_html_end");

static int s_streams;

static void cors(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type, X-Facet-Pin");
}

static esp_err_t reply(httpd_req_t *req, const char *status, const char *json)
{
    cors(req);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t reply_json(httpd_req_t *req, cJSON *o)
{
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t err = reply(req, "200 OK", s ? s : "{}");
    free(s);
    return err;
}

static cJSON *read_json(httpd_req_t *req)
{
    if (req->content_len <= 0 || req->content_len > 1024) return NULL;
    char *buf = malloc(req->content_len + 1);
    if (!buf) return NULL;
    int got = 0;
    while (got < req->content_len) {
        int r = httpd_req_recv(req, buf + got, req->content_len - got);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (r <= 0) { free(buf); return NULL; }
        got += r;
    }
    buf[got] = 0;
    cJSON *j = cJSON_Parse(buf);
    free(buf);
    return j;
}

// ---- PIN ----------------------------------------------------------------------------------------
pin_result_t pin_try(const char *got)
{
    static int wrong;
    static int64_t locked_until;
    const char *pin = dev_pin();
    int64_t now = esp_timer_get_time();
    if (now < locked_until) return PIN_LOCKED;
    size_t n = strlen(pin), m = strlen(got);
    unsigned diff = n ^ m;
    for (size_t i = 0; i < n; i++) diff |= (unsigned char)pin[i] ^ (unsigned char)(i < m ? got[i] : 0);
    if (!diff) { wrong = 0; return PIN_OK; }
    if (m && ++wrong >= PIN_TRIES) { wrong = 0; locked_until = now + PIN_LOCK_US; ESP_LOGW(TAG, "PIN: locked a minute"); }
    return PIN_WRONG;
}

static esp_err_t pin_guard(httpd_req_t *req)
{
    if (*dev_pin()) {
        char got[PIN_MAX + 2] = "";
        httpd_req_get_hdr_value_str(req, "X-Facet-Pin", got, sizeof(got));
        pin_result_t r = pin_try(got);
        if (r == PIN_LOCKED)
            return reply(req, "429 Too Many Requests", "{\"error\":\"too many wrong PINs; try again in a minute\",\"pin\":true}");
        if (r != PIN_OK)
            return reply(req, "401 Unauthorized", *got ? "{\"error\":\"wrong PIN\",\"pin\":true}"
                                                       : "{\"error\":\"this EyeBot has a PIN\",\"pin\":true}");
    }
    return ((esp_err_t (*)(httpd_req_t *))req->user_ctx)(req);
}

// ---- pages and pictures -------------------------------------------------------------------------
static esp_err_t on_index(httpd_req_t *req)
{
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    httpd_resp_set_hdr(req, "Cache-Control", "no-cache");
    return httpd_resp_send(req, dashboard_start, dashboard_end - dashboard_start - 1);
}

static esp_err_t on_capture(httpd_req_t *req)
{
    char q[32], v[4];
    bool lit = httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK && httpd_query_key_value(q, "light", v, sizeof(v)) == ESP_OK && v[0] == '1';
    frame_t *f = lit ? eye_frame_lit(4000) : eye_frame(eye_seq(), 4000);   // a fresh one, not the last viewer's
    if (!f) return reply(req, "503 Service Unavailable", eye_ok() ? "{\"error\":\"no picture\"}" : "{\"error\":\"camera not working\"}");
    cors(req);
    httpd_resp_set_type(req, "image/jpeg");
    httpd_resp_set_hdr(req, "Content-Disposition", "inline; filename=capture.jpg");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t err = httpd_resp_send(req, (const char *)f->buf, f->len);
    eye_release(f);
    return err;
}

static void stream_task(void *arg)
{
    httpd_req_t *req = arg;
    cors(req);
    httpd_resp_set_type(req, "multipart/x-mixed-replace;boundary=eyebotframe");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    uint32_t last = 0;
    int misses = 0;
    while (misses < 5) {
        frame_t *f = eye_frame(last, 2000);
        if (!f) { misses++; continue; }
        misses = 0;
        last = f->seq;
        char hdr[96];
        int n = snprintf(hdr, sizeof(hdr), "--eyebotframe\r\nContent-Type: image/jpeg\r\nContent-Length: %u\r\n\r\n", (unsigned)f->len);
        esp_err_t err = httpd_resp_send_chunk(req, hdr, n);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, (const char *)f->buf, f->len);
        if (err == ESP_OK) err = httpd_resp_send_chunk(req, "\r\n", 2);
        eye_release(f);
        if (err != ESP_OK) break;   // the viewer went away
    }
    httpd_resp_send_chunk(req, NULL, 0);
    httpd_req_async_handler_complete(req);
    __atomic_sub_fetch(&s_streams, 1, __ATOMIC_SEQ_CST);
    vTaskDelete(NULL);
}

static esp_err_t on_stream(httpd_req_t *req)
{
    if (!eye_ok()) return reply(req, "503 Service Unavailable", "{\"error\":\"camera not working\"}");
    if (__atomic_add_fetch(&s_streams, 1, __ATOMIC_SEQ_CST) > MAX_STREAMS) {
        __atomic_sub_fetch(&s_streams, 1, __ATOMIC_SEQ_CST);
        return reply(req, "503 Service Unavailable", "{\"error\":\"too many viewers\"}");
    }
    httpd_req_t *copy;
    if (httpd_req_async_handler_begin(req, &copy) != ESP_OK) {
        __atomic_sub_fetch(&s_streams, 1, __ATOMIC_SEQ_CST);
        return ESP_FAIL;
    }
    if (xTaskCreate(stream_task, "stream", 4096, copy, 5, NULL) != pdPASS) {
        httpd_req_async_handler_complete(copy);
        __atomic_sub_fetch(&s_streams, 1, __ATOMIC_SEQ_CST);
        return ESP_FAIL;
    }
    return ESP_OK;
}

// ---- API ----------------------------------------------------------------------------------------
static esp_err_t on_info(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject();
    char host[NAME_MAX_LEN + 8], ip[16], url[64];
    dev_host(host, sizeof(host));
    net_ip(ip, sizeof(ip));
    cJSON_AddStringToObject(o, "device", "eyebot");
    cJSON_AddStringToObject(o, "kind", "camera");
    cJSON_AddStringToObject(o, "name", dev_name());
    cJSON_AddStringToObject(o, "host", host);
    cJSON_AddStringToObject(o, "room", dev_room());
    cJSON_AddStringToObject(o, "desc", dev_desc());
    cJSON_AddStringToObject(o, "firmware", esp_app_get_description()->version);
    cJSON_AddBoolToObject(o, "pin", *dev_pin() != 0);
    cJSON_AddStringToObject(o, "snap", "/capture");
    snprintf(url, sizeof(url), "rtsp://%s/", ip[0] ? ip : host);
    cJSON_AddStringToObject(o, "rtsp", url);
    cJSON_AddNumberToObject(o, "viewers", s_streams + rtsp_clients());
    cJSON_AddNumberToObject(o, "uptime", (double)(esp_timer_get_time() / 1000000));
    cJSON_AddNumberToObject(o, "heap", heap_caps_get_free_size(MALLOC_CAP_INTERNAL));
    cJSON_AddNumberToObject(o, "psram", heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    cJSON_AddItemToObject(o, "camera", eye_json());
    cJSON_AddItemToObject(o, "motion", motion_json());
#if HAS_SOUND
    cJSON_AddItemToObject(o, "sound", sound_json());
#endif
    cJSON_AddItemToObject(o, "wifi", net_wifi_json());
    return reply_json(req, o);
}

static esp_err_t on_camera(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    esp_err_t err = j ? eye_apply(j) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err != ESP_OK) return reply(req, "400 Bad Request", "{\"error\":\"a setting is out of range\"}");
    return reply_json(req, eye_json());
}

static const char *str_or_null(const cJSON *j, const char *key)
{
    const cJSON *v = cJSON_GetObjectItem(j, key);
    return cJSON_IsString(v) ? v->valuestring : NULL;
}

static esp_err_t on_device(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    esp_err_t err = j ? dev_set(str_or_null(j, "name"), str_or_null(j, "room"), str_or_null(j, "desc")) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG)
        return reply(req, "400 Bad Request", "{\"error\":\"names and rooms: letters, digits, spaces and . _ ' - (32 at most)\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save it\"}");
    return reply(req, "200 OK", "{\"ok\":true}");
}

static esp_err_t on_pin(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *p = str_or_null(j, "pin");
    esp_err_t err = p ? dev_set_pin(p) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG) return reply(req, "400 Bad Request", "{\"error\":\"a PIN is 4 to 8 digits\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save it\"}");
    return reply(req, "200 OK", *dev_pin() ? "{\"pin\":true}" : "{\"pin\":false}");
}

static esp_err_t on_wifi(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *forget = str_or_null(j, "forget"), *ssid = str_or_null(j, "ssid"), *pass = str_or_null(j, "pass");
    esp_err_t err = ESP_ERR_INVALID_ARG;
    if (forget) err = net_known_forget(forget) ? ESP_OK : ESP_ERR_NOT_FOUND;
    else if (ssid) err = net_known_add(ssid, pass ? pass : "");
    cJSON_Delete(j);
    if (err != ESP_OK) return reply(req, "400 Bad Request", "{\"error\":\"give ssid and pass, or forget\"}");
    return reply_json(req, net_wifi_json());
}

static esp_err_t on_scan(httpd_req_t *req)
{
    wifi_ap_record_t *aps = calloc(20, sizeof(*aps));
    int n = aps ? net_scan(aps, 20) : 0;
    cJSON *list = cJSON_CreateArray();
    for (int i = 0; i < n; i++) {
        if (!aps[i].ssid[0]) continue;
        bool dup = false;
        for (int k = 0; k < i && !dup; k++) dup = !strcmp((char *)aps[i].ssid, (char *)aps[k].ssid);
        if (dup) continue;
        cJSON *a = cJSON_CreateObject();
        cJSON_AddStringToObject(a, "ssid", (char *)aps[i].ssid);
        cJSON_AddNumberToObject(a, "rssi", aps[i].rssi);
        cJSON_AddBoolToObject(a, "open", aps[i].authmode == WIFI_AUTH_OPEN);
        cJSON_AddItemToArray(list, a);
    }
    free(aps);
    cJSON *o = cJSON_CreateObject();
    cJSON_AddItemToObject(o, "networks", list);
    return reply_json(req, o);
}

#if HAS_SOUND
static esp_err_t on_sound(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    esp_err_t err = j ? sound_apply(j) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err != ESP_OK) return reply(req, "400 Bad Request", "{\"error\":\"a setting is out of range\"}");
    return reply_json(req, sound_json());
}

static esp_err_t on_say(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *url = str_or_null(j, "url");
    esp_err_t err = url ? play_url(url) : play_say(str_or_null(j, "text"), str_or_null(j, "voice"));
    cJSON_Delete(j);
    if (err == ESP_ERR_NOT_FOUND) return reply(req, "409 Conflict", "{\"error\":\"no speech server set on this EyeBot\"}");
    if (err == ESP_ERR_NO_MEM) return reply(req, "503 Service Unavailable", "{\"error\":\"too many announcements waiting\"}");
    if (err != ESP_OK) return reply(req, "400 Bad Request", "{\"error\":\"give text (600 letters at most) or url\"}");
    return reply(req, "200 OK", "{\"ok\":true}");
}

static esp_err_t on_music(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    char why[64] = "actions: play, next, pause, resume, stop";
    esp_err_t err = radio(str_or_null(j, "action"), str_or_null(j, "query"), why, sizeof(why));
    cJSON_Delete(j);
    if (err == ESP_OK) return reply_json(req, radio_json());
    char out[100];
    snprintf(out, sizeof(out), "{\"error\":\"%s\"}", why);
    return reply(req, err == ESP_ERR_INVALID_ARG ? "400 Bad Request" : "409 Conflict", out);
}
#endif

static void restart_later(void *arg) { vTaskDelay(pdMS_TO_TICKS(500)); esp_restart(); }

static esp_err_t on_restart(httpd_req_t *req)
{
    xTaskCreate(restart_later, "restart", 4096, NULL, 5, NULL);
    return reply(req, "200 OK", "{\"ok\":true}");
}

static esp_err_t on_ota(httpd_req_t *req)
{
    eye_stop();
#if HAS_SOUND
    char why[8];
    radio("stop", "", why, sizeof(why));
#endif
    esp_err_t r = facet_ota(req, BOARD_PROJECT, reply);
    xTaskCreate(restart_later, "restart", 4096, NULL, 5, NULL);   // also when it failed: the camera is off
    return r;
}

static esp_err_t on_options(httpd_req_t *req)
{
    cors(req);
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, NULL, 0);
}

void server_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.max_uri_handlers = 18;
    cfg.max_open_sockets = 8;
    cfg.lru_purge_enable = true;
    cfg.stack_size = HAS_SOUND ? 8192 : 6144;
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t h;
    if (httpd_start(&h, &cfg) != ESP_OK) { ESP_LOGE(TAG, "couldn't start the web server"); return; }
    const httpd_uri_t open[] = {
        { .uri = "/", .method = HTTP_GET, .handler = on_index },
        { .uri = "/capture", .method = HTTP_GET, .handler = on_capture },
        { .uri = "/stream", .method = HTTP_GET, .handler = on_stream },
        { .uri = "/api/info", .method = HTTP_GET, .handler = on_info },
#if HAS_SOUND
        { .uri = "/api/say", .method = HTTP_POST, .handler = on_say },
        { .uri = "/api/music", .method = HTTP_POST, .handler = on_music },
#endif
        { .uri = "/*", .method = HTTP_OPTIONS, .handler = on_options },
    };
    for (size_t i = 0; i < sizeof(open) / sizeof(*open); i++) httpd_register_uri_handler(h, &open[i]);
    const httpd_uri_t guarded[] = {
        { .uri = "/api/camera", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_camera },
#if HAS_SOUND
        { .uri = "/api/sound", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_sound },
#endif
        { .uri = "/api/device", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_device },
        { .uri = "/api/pin", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_pin },
        { .uri = "/api/wifi", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_wifi },
        { .uri = "/api/scan", .method = HTTP_GET, .handler = pin_guard, .user_ctx = on_scan },
        { .uri = "/api/restart", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_restart },
        { .uri = "/api/ota", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_ota },
    };
    for (size_t i = 0; i < sizeof(guarded) / sizeof(*guarded); i++) httpd_register_uri_handler(h, &guarded[i]);
    ESP_LOGI(TAG, "web server on port 80");
}
