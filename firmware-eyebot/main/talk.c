// Facets speaking and listening through this EyeBot: a WebSocket, ws://<it>:81/audio, on a web server
// of its own so a picture being sent never holds up a voice.
//
// The Facet sends text messages (JSON) and binary ones (sound: 24 kHz, 16-bit, mono, little endian):
//   {"name": "House", "listen": true, "pin": "1234"}   who it is, and that it wants to hear the microphones
//   {"hush": true}                                      stop what it's saying
//   binary                                              a voice for the speaker; one Facet at a time
// and gets:
//   {"name", "room", "listen": true|false, "why": "off"|"pin", "main": true|false}   whether it will hear;
//                                                       again when that changes. main: the one to answer when
//                                                       this EyeBot is called by its own name
//   {"heard": "start", "button": true|false}, binary…, {"heard": "end"|"drop"}   something said here
//   {"busy": true}                                      another Facet is speaking: this one isn't heard
// Speaking is open on the network, like watching. Listening needs the setting on, and the PIN when
// there is one. What's said while someone holds the talk button goes to one Facet: the one this EyeBot
// belongs to, else the one that spoke last, else the first.
#include <string.h>
#include <strings.h>
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/ringbuf.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "eyebot.h"
#include "sound.h"
#include <unistd.h>

static const char *TAG = "talk";
#define MAX_CLIENTS 4
#define FRAME_MAX 16384
#define EAR_BYTES (96 * 1024)

typedef struct { int fd; bool wants, pin_ok; char name[NAME_MAX_LEN + 1]; } client_t;
static client_t s_client[MAX_CLIENTS];
static SemaphoreHandle_t s_lock;
static httpd_handle_t s_http;
static RingbufHandle_t s_ear;
static volatile int s_speaker = -1;      // the socket whose voice is playing, or was last
static volatile bool s_lost;             // a piece of this utterance didn't fit: forget it

typedef struct { uint8_t what, button; uint16_t pad; int16_t pcm[]; } heard_t;

static bool may_hear(const client_t *c)  // the button is consent enough; the setting covers the rest
{
    return c->fd >= 0 && c->wants && c->pin_ok;
}

int talk_listeners(void)
{
    int n = 0;
    for (int i = 0; i < MAX_CLIENTS; i++) n += may_hear(&s_client[i]);
    return n;
}

cJSON *talk_json(void)
{
    cJSON *a = cJSON_CreateArray();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < MAX_CLIENTS; i++) {
        const client_t *c = &s_client[i];
        if (c->fd < 0 || !c->name[0]) continue;
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", c->name);
        cJSON_AddBoolToObject(o, "listens", may_hear(c));
        cJSON_AddItemToArray(a, o);
    }
    xSemaphoreGive(s_lock);
    return a;
}

static esp_err_t send_to(int fd, httpd_ws_type_t type, const void *data, size_t len)
{
    httpd_ws_frame_t f = { .type = type, .payload = (uint8_t *)data, .len = len, .final = true };
    esp_err_t err = httpd_ws_send_frame_async(s_http, fd, &f);
    if (err != ESP_OK) httpd_sess_trigger_close(s_http, fd);
    return err;
}

// The Facet this EyeBot belongs to, else the first that hears it.
static int main_fd(void)
{
    eye_settings_t e;
    eye_settings(&e);
    int first = -1;
    for (int i = 0; i < MAX_CLIENTS; i++) {
        if (!may_hear(&s_client[i])) continue;
        if (e.facet[0] && !strcasecmp(e.facet, s_client[i].name)) return s_client[i].fd;
        if (first < 0) first = s_client[i].fd;
    }
    return first;
}

static void tell_state(const client_t *c)
{
    sound_settings_t s;
    sound_settings(&s);
    bool ok = may_hear(c) && s.listen;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "name", dev_name());
    cJSON_AddStringToObject(o, "room", dev_room());
    cJSON_AddBoolToObject(o, "listen", ok);
    cJSON_AddBoolToObject(o, "main", main_fd() == c->fd);
    if (c->wants && !ok) cJSON_AddStringToObject(o, "why", !c->pin_ok ? "pin" : "off");
    char *t = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    if (t) send_to(c->fd, HTTPD_WS_TYPE_TEXT, t, strlen(t));
    cJSON_free(t);
}

void talk_changed(void)
{
    if (!s_http) return;
    client_t all[MAX_CLIENTS];
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(all, s_client, sizeof(all));
    xSemaphoreGive(s_lock);
    for (int i = 0; i < MAX_CLIENTS; i++) if (all[i].fd >= 0) tell_state(&all[i]);
}

// ---- what the microphones heard, on its way out -------------------------------------------------
void talk_ear(ear_t what, bool button, const int16_t *pcm, size_t samples)
{
    if (!s_ear || !talk_listeners()) return;
    if (what == EAR_START) s_lost = false;
    if (s_lost && what == EAR_SOUND) return;
    if (s_lost && what == EAR_END) what = EAR_DROP;
    heard_t *h;
    if (xRingbufferSendAcquire(s_ear, (void **)&h, sizeof(heard_t) + samples * 2, 0) != pdTRUE) { s_lost = true; return; }
    h->what = what;
    h->button = button;
    if (samples) memcpy(h->pcm, pcm, samples * 2);
    xRingbufferSendComplete(s_ear, h);
}

static int for_button(void)
{
    eye_settings_t e;
    eye_settings(&e);
    int fd = main_fd();
    const client_t *c = NULL;
    for (int i = 0; i < MAX_CLIENTS; i++) if (s_client[i].fd == fd) c = &s_client[i];
    if (fd < 0 || (e.facet[0] && c && !strcasecmp(e.facet, c->name))) return fd;
    for (int i = 0; i < MAX_CLIENTS; i++) if (may_hear(&s_client[i]) && s_client[i].fd == s_speaker) return s_speaker;
    return fd;
}

static void ear_out_task(void *arg)
{
    int to[MAX_CLIENTS], n = 0;
    for (;;) {
        size_t len;
        heard_t *h = xRingbufferReceive(s_ear, &len, portMAX_DELAY);
        if (!h) continue;
        if (h->what == EAR_START) {
            n = 0;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (h->button) { int fd = for_button(); if (fd >= 0) to[n++] = fd; }
            else for (int i = 0; i < MAX_CLIENTS; i++) if (may_hear(&s_client[i])) to[n++] = s_client[i].fd;
            xSemaphoreGive(s_lock);
        }
        const char *t = h->what == EAR_START ? (h->button ? "{\"heard\":\"start\",\"button\":true}" : "{\"heard\":\"start\",\"button\":false}")
                      : h->what == EAR_END ? "{\"heard\":\"end\"}" : h->what == EAR_DROP ? "{\"heard\":\"drop\"}" : NULL;
        for (int i = 0; i < n; i++) {
            esp_err_t err = t ? send_to(to[i], HTTPD_WS_TYPE_TEXT, t, strlen(t))
                              : send_to(to[i], HTTPD_WS_TYPE_BINARY, h->pcm, len - sizeof(heard_t));
            if (err != ESP_OK) to[i--] = to[--n];
        }
        vRingbufferReturnItem(s_ear, h);
    }
}

// ---- the socket ---------------------------------------------------------------------------------
static client_t *client_of(int fd)
{
    for (int i = 0; i < MAX_CLIENTS; i++) if (s_client[i].fd == fd) return &s_client[i];
    return NULL;
}

static void on_close(httpd_handle_t h, int fd)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    client_t *c = client_of(fd);
    if (c) { ESP_LOGI(TAG, "%s left", c->name[0] ? c->name : "a Facet"); memset(c, 0, sizeof(*c)); c->fd = -1; }
    if (s_speaker == fd) s_speaker = -1;
    xSemaphoreGive(s_lock);
    close(fd);
    if (c) talk_changed();
}

static void on_text(client_t *c, const char *txt)
{
    cJSON *j = cJSON_Parse(txt);
    if (!j) return;
    if (cJSON_IsTrue(cJSON_GetObjectItem(j, "hush"))) {
        if (s_speaker == c->fd) sound_flush(OUT_VOICE);
        cJSON_Delete(j);
        return;
    }
    const cJSON *name = cJSON_GetObjectItem(j, "name"), *pin = cJSON_GetObjectItem(j, "pin");
    bool ok = !*dev_pin() || (cJSON_IsString(pin) && pin->valuestring[0] && pin_try(pin->valuestring) == PIN_OK);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (cJSON_IsString(name)) strlcpy(c->name, name->valuestring, sizeof(c->name));
    c->wants = cJSON_IsTrue(cJSON_GetObjectItem(j, "listen"));
    c->pin_ok = ok;
    xSemaphoreGive(s_lock);
    cJSON_Delete(j);
    ESP_LOGI(TAG, "%s: %s", c->name, may_hear(c) ? "speaks and listens" : c->wants ? "speaks (wrong or no PIN to listen)" : "speaks");
    talk_changed();
}

static void on_voice(client_t *c, const int16_t *pcm, size_t samples)
{
    if (s_speaker != c->fd && sound_playing(OUT_VOICE)) { send_to(c->fd, HTTPD_WS_TYPE_TEXT, "{\"busy\":true}", 13); return; }
    s_speaker = c->fd;
    sound_put(OUT_VOICE, sound_gen(OUT_VOICE), pcm, samples);
}

static esp_err_t on_audio(httpd_req_t *req)
{
    int fd = httpd_req_to_sockfd(req);
    if (req->method == HTTP_GET) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        client_t *c = client_of(fd);
        if (!c) c = client_of(-1);
        if (c) { memset(c, 0, sizeof(*c)); c->fd = fd; }
        xSemaphoreGive(s_lock);
        return c ? ESP_OK : ESP_FAIL;
    }
    static uint8_t *buf;
    if (!buf && !(buf = heap_caps_malloc(FRAME_MAX + 1, MALLOC_CAP_SPIRAM))) return ESP_FAIL;
    httpd_ws_frame_t f = {0};
    if (httpd_ws_recv_frame(req, &f, 0) != ESP_OK || f.len > FRAME_MAX) return ESP_FAIL;
    f.payload = buf;
    if (f.len && httpd_ws_recv_frame(req, &f, FRAME_MAX) != ESP_OK) return ESP_FAIL;
    client_t *c = client_of(fd);
    if (!c) return ESP_FAIL;
    if (f.type == HTTPD_WS_TYPE_TEXT) { buf[f.len] = 0; on_text(c, (char *)buf); }
    else if (f.type == HTTPD_WS_TYPE_BINARY) on_voice(c, (int16_t *)buf, f.len / 2);
    return ESP_OK;
}

void talk_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    for (int i = 0; i < MAX_CLIENTS; i++) s_client[i].fd = -1;
    static StaticRingbuffer_t rb;
    uint8_t *mem = heap_caps_malloc(EAR_BYTES, MALLOC_CAP_SPIRAM);
    if (!mem) return;
    s_ear = xRingbufferCreateStatic(EAR_BYTES, RINGBUF_TYPE_NOSPLIT, mem, &rb);
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.server_port = 81;
    cfg.ctrl_port += 1;
    cfg.max_open_sockets = MAX_CLIENTS;
    cfg.max_uri_handlers = 1;
    cfg.task_priority = 6;
    cfg.stack_size = 5120;
    cfg.close_fn = on_close;
    cfg.send_wait_timeout = 2;
    cfg.keep_alive_enable = true;        // a Facet that vanished gives its place back
    cfg.keep_alive_idle = 10;
    cfg.keep_alive_interval = 5;
    cfg.keep_alive_count = 3;
    if (httpd_start(&s_http, &cfg) != ESP_OK) { ESP_LOGE(TAG, "no sound connection"); return; }
    const httpd_uri_t u = { .uri = "/audio", .method = HTTP_GET, .handler = on_audio, .is_websocket = true };
    httpd_register_uri_handler(s_http, &u);
    xTaskCreatePinnedToCore(ear_out_task, "ear_out", 4096, NULL, 6, NULL, 0);
}
