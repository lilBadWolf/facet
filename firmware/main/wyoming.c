// Home Assistant Assist satellite, over the Wyoming protocol (TCP 10700, advertised by mDNS as
// _wyoming._tcp, which Home Assistant's Wyoming integration discovers).
//
// Talking stays with the personas (brain.c): this satellite never asks Home Assistant to run its
// voice pipeline. What Home Assistant gets is an Assist device it can send announcements to
// (assist_satellite.announce): the audio is played in the persona's face and the device answers
// "played" when it's done, as HA waits for.
//
// Wire format (wyoming/event.py): a JSON header line {"type", "version", "data_length",
// "payload_length"}, then data_length bytes of JSON data, then payload_length bytes of payload.
// Home Assistant pings every few seconds and drops a satellite that is silent for 5 s, so the
// loop never blocks for long: announcements finish playing while it keeps answering.
#include "esp_attr.h"
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <math.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "lwip/sockets.h"
#include "mdns.h"
#include "facet.h"
#include "wyoming.h"

static const char *TAG = "wyoming";

#define PORT 10700
#define VERSION "1.5.4"
#define IDLE_MS 15000              // no event for this long (HA pings every ~2 s): the link is dead
#define MAX_DATA 4096
#define MAX_PAYLOAD 16384

static int s_sock = -1;
// Buffers in PSRAM (taken when the task starts): as static arrays they were 65 KB of internal
// RAM, and Wi-Fi then couldn't start.
static uint8_t *s_payload;
static int16_t *s_mono, *s_out;   // MAX_PAYLOAD/2 and MAX_PAYLOAD samples

// ---- framing -----------------------------------------------------------------
static bool send_all(const void *buf, size_t n)
{
    const char *p = buf;
    while (n) {
        int w = send(s_sock, p, n, 0);
        if (w <= 0) return false;
        p += w; n -= w;
    }
    return true;
}

static bool send_event(const char *type, const char *data_json)
{
    char head[160];
    size_t dl = data_json ? strlen(data_json) : 0;
    int hl = dl ? snprintf(head, sizeof(head), "{\"type\":\"%s\",\"version\":\"%s\",\"data_length\":%u}\n", type, VERSION, (unsigned)dl)
                : snprintf(head, sizeof(head), "{\"type\":\"%s\",\"version\":\"%s\"}\n", type, VERSION);
    return send_all(head, hl) && (!dl || send_all(data_json, dl));
}

// Reads exactly n bytes (the socket has a receive timeout; a timeout mid-event is a dead link).
static bool recv_all(void *buf, size_t n)
{
    char *p = buf;
    while (n) {
        int r = recv(s_sock, p, n, 0);
        if (r <= 0) return false;
        p += r; n -= r;
    }
    return true;
}

// ---- announcements -------------------------------------------------------------
// Home Assistant sends 22050 Hz mono s16le; the speaker runs at AUDIO_RATE. Linear resampling,
// carried across chunks.
static int s_in_rate = 22050, s_in_channels = 1;
static double s_pos;
static int16_t s_prev;
static bool s_playing, s_wait_played;

static void announce_start(const cJSON *d)
{
    const cJSON *r = cJSON_GetObjectItem(d, "rate"), *c = cJSON_GetObjectItem(d, "channels");
    s_in_rate = cJSON_IsNumber(r) ? r->valueint : 22050;
    s_in_channels = cJSON_IsNumber(c) && c->valueint > 0 ? c->valueint : 1;
    s_pos = 0; s_prev = 0;
    s_playing = true;
    s_wait_played = false;
    ESP_LOGI(TAG, "announcement (%d Hz)", s_in_rate);
    brain_abort();                              // an announcement cuts in, like a reminder would
    face_set_state(ST_SPEAKING);
}

static void announce_chunk(const uint8_t *payload, size_t len)
{
    if (!s_playing) return;
    int16_t *mono = s_mono, *out = s_out;
    size_t n = len / 2 / s_in_channels;
    const int16_t *in = (const int16_t *)payload;
    for (size_t i = 0; i < n; i++) {
        int sum = 0;
        for (int c = 0; c < s_in_channels; c++) sum += in[i * s_in_channels + c];
        mono[i] = sum / s_in_channels;
    }
    if (s_in_rate == AUDIO_RATE) { audio_play(mono, n); return; }
    double step = (double)s_in_rate / AUDIO_RATE;
    size_t k = 0;
    while (s_pos < (double)n - 1 && k < MAX_PAYLOAD) {
        int i = (int)floor(s_pos);
        double f = s_pos - i;
        int16_t a = i < 0 ? s_prev : mono[i], b = mono[i + 1];
        out[k++] = (int16_t)(a + (b - a) * f);
        s_pos += step;
    }
    if (n) { s_pos -= n; s_prev = mono[n - 1]; }
    audio_play(out, k);
}

static void announce_stop(void)
{
    if (!s_playing) return;
    s_playing = false;
    s_wait_played = true;                       // "played" goes once the speaker has drained
}

static void check_played(void)
{
    if (!s_wait_played || audio_is_playing()) return;
    s_wait_played = false;
    if (!ui_asleep()) face_set_state(ST_IDLE);
    send_event("played", NULL);
    ESP_LOGI(TAG, "announcement played");
}

// ---- events --------------------------------------------------------------------
static void send_info(void)
{
    // Satellite info, so Home Assistant treats this as an Assist satellite (not a service).
    // The name is the device's (net.c keeps it to characters that need no JSON escaping).
    char info[600];
    snprintf(info, sizeof(info),
        "{\"asr\":[],\"tts\":[],\"handle\":[],\"intent\":[],\"wake\":[],\"mic\":[],\"snd\":[],"
        "\"satellite\":{\"name\":\"%s\",\"description\":\"Facet: personas on a Waveshare AMOLED board\","
        "\"attribution\":{\"name\":\"Facet\",\"url\":\"\"},\"installed\":true,\"version\":\"1.0\","
        "\"area\":null,\"has_vad\":false,\"active_wake_words\":[],\"max_active_wake_words\":0,"
        "\"supports_trigger\":false}}", net_name());
    send_event("info", info);
}

static void handle(const char *type, const cJSON *data, const uint8_t *payload, size_t plen)
{
    if (!strcmp(type, "describe")) send_info();
    else if (!strcmp(type, "ping")) {
        const char *t = cJSON_GetStringValue(cJSON_GetObjectItem(data, "text"));
        if (t) {
            cJSON *o = cJSON_CreateObject();
            cJSON_AddStringToObject(o, "text", t);
            char *j = cJSON_PrintUnformatted(o);
            send_event("pong", j);
            free(j);
            cJSON_Delete(o);
        } else send_event("pong", NULL);
    }
    else if (!strcmp(type, "run-satellite")) ESP_LOGI(TAG, "Home Assistant connected");
    else if (!strcmp(type, "pause-satellite")) ESP_LOGI(TAG, "Home Assistant paused the satellite");
    else if (!strcmp(type, "audio-start")) announce_start(data);
    else if (!strcmp(type, "audio-chunk")) announce_chunk(payload, plen);
    else if (!strcmp(type, "audio-stop")) announce_stop();
    else ESP_LOGD(TAG, "ignored %s", type);
}

static void serve(void)
{
    EXT_RAM_BSS_ATTR static char line[512];
    uint8_t *payload = s_payload;
    char *databuf = heap_caps_malloc(MAX_DATA + 1, MALLOC_CAP_SPIRAM);
    if (!databuf) return;
    size_t ll = 0;
    TickType_t last = xTaskGetTickCount();
    for (;;) {
        check_played();
        fd_set rd;
        FD_ZERO(&rd);
        FD_SET(s_sock, &rd);
        struct timeval tv = { .tv_sec = 0, .tv_usec = 100000 };
        int ready = select(s_sock + 1, &rd, NULL, NULL, &tv);
        if (ready < 0) break;
        if (ready == 0) {
            if (xTaskGetTickCount() - last > pdMS_TO_TICKS(IDLE_MS)) { ESP_LOGW(TAG, "link idle: closing"); break; }
            continue;
        }
        // The header line, a byte at a time (lines are short; events are few).
        char ch;
        int r = recv(s_sock, &ch, 1, 0);
        if (r <= 0) break;
        last = xTaskGetTickCount();
        if (ch != '\n') { if (ll < sizeof(line) - 1) line[ll++] = ch; continue; }
        line[ll] = 0;
        ll = 0;
        cJSON *head = cJSON_Parse(line);
        if (!head) continue;
        const char *type = cJSON_GetStringValue(cJSON_GetObjectItem(head, "type"));
        const cJSON *dl = cJSON_GetObjectItem(head, "data_length"), *pl = cJSON_GetObjectItem(head, "payload_length");
        int dlen = cJSON_IsNumber(dl) ? dl->valueint : 0, plen = cJSON_IsNumber(pl) ? pl->valueint : 0;
        bool ok = true;
        cJSON *data = cJSON_Duplicate(cJSON_GetObjectItem(head, "data"), true);
        if (dlen > 0) {
            if (dlen > MAX_DATA) { ok = false; }
            else if ((ok = recv_all(databuf, dlen))) {
                databuf[dlen] = 0;
                cJSON *more = cJSON_Parse(databuf);
                if (more) { cJSON_Delete(data); data = more; }
            }
        }
        if (ok && plen > 0) {
            if (plen > MAX_PAYLOAD) ok = false;
            else ok = recv_all(payload, plen);
        }
        if (ok && type) handle(type, data, payload, plen > 0 ? plen : 0);
        cJSON_Delete(data);
        cJSON_Delete(head);
        if (!ok) break;
    }
    free(databuf);
    if (s_playing || s_wait_played) { s_playing = s_wait_played = false; if (!ui_asleep()) face_set_state(ST_IDLE); }
}

static void wyoming_task(void *arg)
{
    s_payload = heap_caps_malloc(MAX_PAYLOAD, MALLOC_CAP_SPIRAM);
    s_mono = heap_caps_malloc(MAX_PAYLOAD, MALLOC_CAP_SPIRAM);
    s_out = heap_caps_malloc(MAX_PAYLOAD * 2, MALLOC_CAP_SPIRAM);
    if (!s_payload || !s_mono || !s_out) { ESP_LOGE(TAG, "no memory"); vTaskDelete(NULL); return; }
    int lsock = socket(AF_INET, SOCK_STREAM, IPPROTO_IP);
    int yes = 1;
    setsockopt(lsock, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in addr = { .sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr.s_addr = htonl(INADDR_ANY) };
    if (bind(lsock, (struct sockaddr *)&addr, sizeof(addr)) || listen(lsock, 1)) {
        ESP_LOGE(TAG, "can't listen on %d", PORT);
        close(lsock);
        vTaskDelete(NULL);
        return;
    }
    ESP_LOGI(TAG, "Assist satellite on port %d", PORT);
    for (;;) {
        struct sockaddr_in peer;
        socklen_t pl = sizeof(peer);
        int s = accept(lsock, (struct sockaddr *)&peer, &pl);
        if (s < 0) { vTaskDelay(pdMS_TO_TICKS(500)); continue; }
        struct timeval tv = { .tv_sec = 5 };   // a stalled event body is a dead link
        setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
        int nodelay = 1;
        setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
        char ip[16];
        inet_ntoa_r(peer.sin_addr, ip, sizeof(ip));
        ESP_LOGI(TAG, "connection from %s", ip);
        s_sock = s;
        serve();
        close(s);
        s_sock = -1;
        ESP_LOGI(TAG, "%s disconnected", ip);
    }
}

void wyoming_start(void)
{
    mdns_service_add(net_name(), "_wyoming", "_tcp", PORT, NULL, 0);
    xTaskCreatePinnedToCoreWithCaps(wyoming_task, "wyoming", 6144, NULL, 4, NULL, 1, MALLOC_CAP_SPIRAM);
}
