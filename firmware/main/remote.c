// Listening and speaking through an EyeBot that has a microphone and speaker, like web/eyebot.js: a
// WebSocket to ws://<it>:81/audio (firmware-eyebot/main/talk.c has the messages). Someone who calls
// this Facet by name there, or holds its talk button, is answered there. Only while this Facet is awake.
//
// Kept as {"name", "url", "pin", "listen", "speak": "heard"|"always"|"never"} (devcfg.c). A tool can
// change it (eyebot_use) from a task that mustn't write flash, so it's kept a moment later (remote_keep).
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/idf_additions.h"
#include "freertos/semphr.h"
#include "freertos/stream_buffer.h"
#include "freertos/task.h"
#include "lwip/netdb.h"
#include "lwip/sockets.h"
#include "facet.h"

static const char *TAG = "remote";
#define OUT_BYTES (AUDIO_RATE * 2 * 2)       // 2 s of voice on its way out
#define HEARD_STEP (AUDIO_RATE * 4)          // samples: what's heard grows by this, as memory is short
#define HEARD_MAX (AUDIO_RATE * 28)
#define FRAME_MAX 8192
#define SEND_MAX 3840                        // 80 ms of voice in a message at most

typedef enum { SPEAK_HEARD, SPEAK_ALWAYS, SPEAK_NEVER } speak_t;
static const char *const SPEAK[] = { "heard", "always", "never" };
typedef struct { char name[33], url[96], pin[DEV_PIN_MAX + 1]; bool listen; speak_t speak; } cfg_t;
static cfg_t s_cfg;                          // url "": none
static SemaphoreHandle_t s_mx;
static volatile uint32_t s_ver;              // changes with s_cfg
static volatile bool s_unsaved;
static volatile bool s_on, s_hears, s_main, s_hush, s_sent;
static char s_why[8];                        // why it may not listen: "off", "pin", ""
static StreamBufferHandle_t s_out;
static uint8_t *s_in, *s_pack, *s_piece;     // a message being received; one going out, and the voice for it
static int16_t *s_heard;
static size_t s_heard_n, s_heard_room;
static bool s_hearing, s_button;

static cfg_t cfg_now(void)
{
    xSemaphoreTake(s_mx, portMAX_DELAY);
    cfg_t c = s_cfg;
    xSemaphoreGive(s_mx);
    return c;
}

// ---- settings -------------------------------------------------------------------------------
static bool take(const cJSON *j, cfg_t *c)
{
    if (cJSON_IsNull(j)) { memset(c, 0, sizeof(*c)); return true; }
    if (!cJSON_IsObject(j)) return false;
    const cJSON *n = cJSON_GetObjectItem(j, "name"), *u = cJSON_GetObjectItem(j, "url"), *p = cJSON_GetObjectItem(j, "pin"),
                *l = cJSON_GetObjectItem(j, "listen"), *s = cJSON_GetObjectItem(j, "speak");
    if (cJSON_IsString(u)) {
        if (strncmp(u->valuestring, "http://", 7) || strlen(u->valuestring) >= sizeof(c->url)) return false;
        bool same = !strcmp(u->valuestring, c->url) || (cJSON_IsString(n) && c->name[0] && !strcasecmp(n->valuestring, c->name));
        if (!same) memset(c, 0, sizeof(*c));              // another one: the PIN was the old one's
        strlcpy(c->url, u->valuestring, sizeof(c->url));
    } else if (u) return false;
    if (cJSON_IsString(n)) strlcpy(c->name, n->valuestring, sizeof(c->name)); else if (n) return false;
    if (cJSON_IsString(p)) { if (!dev_pin_valid(p->valuestring)) return false; strlcpy(c->pin, p->valuestring, sizeof(c->pin)); } else if (p) return false;
    if (cJSON_IsBool(l)) c->listen = cJSON_IsTrue(l); else if (l) return false;
    if (s) {
        int i = 0;
        while (i < 3 && (!cJSON_IsString(s) || strcmp(s->valuestring, SPEAK[i]))) i++;
        if (i == 3) return false;
        c->speak = i;
    }
    return c->url[0] != 0;
}

esp_err_t remote_set(const cJSON *j)
{
    cfg_t c = cfg_now();
    if (!take(j, &c)) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(s_mx, portMAX_DELAY);
    s_cfg = c;
    xSemaphoreGive(s_mx);
    s_ver++;
    s_unsaved = true;
    return ESP_OK;
}

void remote_keep(void)
{
    if (!s_unsaved) return;
    s_unsaved = false;
    cfg_t c = cfg_now();
    char *t = NULL;
    if (c.url[0]) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", c.name);
        cJSON_AddStringToObject(o, "url", c.url);
        cJSON_AddStringToObject(o, "pin", c.pin);
        cJSON_AddBoolToObject(o, "listen", c.listen);
        cJSON_AddStringToObject(o, "speak", SPEAK[c.speak]);
        t = cJSON_PrintUnformatted(o);
        cJSON_Delete(o);
    }
    if (dev_set_eyebot(t) != ESP_OK) ESP_LOGW(TAG, "couldn't keep the choice of EyeBot");
    cJSON_free(t);
}

cJSON *remote_info(void)
{
    cfg_t c = cfg_now();
    if (!c.url[0]) return cJSON_CreateNull();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "name", c.name);
    cJSON_AddStringToObject(o, "url", c.url);
    cJSON_AddBoolToObject(o, "listen", c.listen);
    cJSON_AddStringToObject(o, "speak", SPEAK[c.speak]);
    cJSON_AddBoolToObject(o, "has_pin", c.pin[0] != 0);
    cJSON_AddBoolToObject(o, "connected", s_on);
    if (s_on && c.listen && !s_hears) cJSON_AddStringToObject(o, "why", s_why);
    return o;
}

char *remote_use(const char *json)
{
    cJSON *j = cJSON_Parse(json);
    esp_err_t err = j ? remote_set(j) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err != ESP_OK) return strdup("But this Facet couldn't take that setting.");
    if (!cfg_now().listen) return NULL;
    vTaskDelay(pdMS_TO_TICKS(300));
    for (int i = 0; i < 30 && !(s_on && (s_hears || s_why[0])); i++) vTaskDelay(pdMS_TO_TICKS(100));
    if (!s_on) return strdup("It doesn't answer right now; it's tried again by itself.");
    if (s_hears) return NULL;
    return strdup(!strcmp(s_why, "pin") ? "But that EyeBot has a PIN: the user can enter it once on this Facet's Devices page (Listen through)."
                                        : "But listening is switched off on that EyeBot: the user can switch it on at its dashboard (Sound).");
}

const char *remote_name(void) { return s_cfg.name; }

// ---- speaking -------------------------------------------------------------------------------
bool remote_takes(bool there)
{
    return s_on && (s_cfg.speak == SPEAK_ALWAYS || (there && s_cfg.speak == SPEAK_HEARD));
}
bool remote_connected(void) { return s_on; }
void remote_play(const int16_t *pcm, size_t samples) { s_sent = true; xStreamBufferSend(s_out, pcm, samples * 2, 0); }
void remote_hush(void) { if (s_sent && s_on) s_hush = true; }

// ---- the socket -----------------------------------------------------------------------------
static bool all_out(int fd, const uint8_t *p, size_t n)
{
    while (n) {
        int k = send(fd, p, n, 0);
        if (k <= 0) return false;
        p += k;
        n -= k;
    }
    return true;
}
static bool all_in(int fd, uint8_t *p, size_t n)
{
    while (n) {
        int k = recv(fd, p, n, 0);
        if (k <= 0) return false;
        p += k;
        n -= k;
    }
    return true;
}

// A client's messages are masked; with a mask of zeros the data goes as it is.
static bool say(int fd, int op, const void *data, size_t n)
{
    uint8_t *buf = s_pack;                   // this task's only
    if (n > SEND_MAX) return false;
    size_t h = 0;
    buf[h++] = 0x80 | op;
    if (n < 126) buf[h++] = 0x80 | n;
    else { buf[h++] = 0x80 | 126; buf[h++] = n >> 8; buf[h++] = n; }
    memset(buf + h, 0, 4);
    h += 4;
    memcpy(buf + h, data, n);
    return all_out(fd, buf, h + n);
}

static int join(const cfg_t *c)
{
    char url[128];
    net_resolve_url(c->url, url, sizeof(url));             // a .local name to an address
    char host[80];
    strlcpy(host, url + 7, sizeof(host));
    host[strcspn(host, ":/")] = 0;
    struct addrinfo hint = { .ai_family = AF_INET, .ai_socktype = SOCK_STREAM }, *ai = NULL;
    if (getaddrinfo(host, "81", &hint, &ai) || !ai) return -1;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    struct timeval t = { .tv_sec = 4 };
    int on = 1;
    if (fd >= 0) {
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &t, sizeof(t));
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &t, sizeof(t));
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof(on));
        int idle = 10, every = 5, count = 3;               // one that vanished is noticed
        setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &on, sizeof(on));
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &every, sizeof(every));
        setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &count, sizeof(count));
    }
    bool ok = fd >= 0 && connect(fd, ai->ai_addr, ai->ai_addrlen) == 0;
    freeaddrinfo(ai);
    if (ok) {
        char q[256];
        int n = snprintf(q, sizeof(q), "GET /audio HTTP/1.1\r\nHost: %s:81\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                         "Sec-WebSocket-Key: ZmFjZXQtZmFjZXQtMTIzNA==\r\nSec-WebSocket-Version: 13\r\n\r\n", host);
        ok = all_out(fd, (uint8_t *)q, n);
        char a[512];
        for (n = 0; ok && n < (int)sizeof(a) - 1; ) {      // its answer, up to the empty line
            ok = all_in(fd, (uint8_t *)a + n, 1);
            a[++n] = 0;
            if (n >= 4 && !memcmp(a + n - 4, "\r\n\r\n", 4)) break;
        }
        ok = ok && !strncmp(a, "HTTP/1.1 101", 12);
    }
    if (ok) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", net_name());
        cJSON_AddBoolToObject(o, "listen", c->listen);
        if (c->pin[0]) cJSON_AddStringToObject(o, "pin", c->pin);
        char *s = cJSON_PrintUnformatted(o);
        cJSON_Delete(o);
        ok = s && say(fd, 1, s, strlen(s));
        cJSON_free(s);
    }
    if (ok) return fd;
    if (fd >= 0) close(fd);
    return -1;
}

static void heard_drop(void)
{
    free(s_heard);
    s_heard = NULL;
    s_heard_n = s_heard_room = 0;
    s_hearing = false;
}

static void heard_add(const uint8_t *pcm, size_t n)
{
    if (s_heard_n + n > s_heard_room && s_heard_room < HEARD_MAX) {
        int16_t *more = heap_caps_realloc(s_heard, (s_heard_room + HEARD_STEP) * 2, MALLOC_CAP_SPIRAM);
        if (more) { s_heard = more; s_heard_room += HEARD_STEP; }
        else ESP_LOGW(TAG, "no memory for more than %d s of it", (int)(s_heard_room / AUDIO_RATE));
    }
    if (n > s_heard_room - s_heard_n) n = s_heard_room - s_heard_n;
    if (n) memcpy(s_heard + s_heard_n, pcm, n * 2);
    s_heard_n += n;
}

static void on_text(const cfg_t *c, char *txt)
{
    cJSON *j = cJSON_Parse(txt);
    const cJSON *h = cJSON_GetObjectItem(j, "heard");
    if (cJSON_GetObjectItem(j, "name")) {
        s_hears = cJSON_IsTrue(cJSON_GetObjectItem(j, "listen"));
        s_main = cJSON_IsTrue(cJSON_GetObjectItem(j, "main"));
        const char *why = cJSON_GetStringValue(cJSON_GetObjectItem(j, "why"));
        strlcpy(s_why, s_hears ? "" : why ? why : c->listen ? "off" : "", sizeof(s_why));
        if (!s_on) ESP_LOGI(TAG, "with %s: %s", c->name, s_hears ? "speaks and listens" : "speaks");
        s_on = true;
    } else if (cJSON_IsString(h)) {
        if (!strcmp(h->valuestring, "start")) {
            s_hearing = true;
            s_heard_n = 0;
            s_button = cJSON_IsTrue(cJSON_GetObjectItem(j, "button"));
            if (s_button && s_sent && audio_is_playing()) brain_abort();     // held while it speaks there: it stops
        } else {
            if (s_hearing && !strcmp(h->valuestring, "end") && s_heard_n > AUDIO_RATE * 3 / 10) {
                brain_there_turn(s_heard, s_heard_n, s_button, s_main);      // it's the brain's now
                s_heard = NULL;
            }
            heard_drop();
        }
    }
    cJSON_Delete(j);
}

static bool one_message(int fd, const cfg_t *c)
{
    uint8_t h[4];
    if (!all_in(fd, h, 2)) return false;
    size_t n = h[1] & 0x7f;
    if (n == 126) { if (!all_in(fd, h + 2, 2)) return false; n = h[2] << 8 | h[3]; }
    if (n > FRAME_MAX || (h[1] & 0x80) || !all_in(fd, s_in, n)) return false;
    switch (h[0] & 0x0f) {
    case 1: s_in[n] = 0; on_text(c, (char *)s_in); break;
    case 2:
        if (s_hearing) heard_add(s_in, n / 2);
        break;
    case 8: return false;
    case 9: return n <= 125 && say(fd, 10, s_in, n);
    }
    return true;
}

static void talk_through(int fd, const cfg_t *c, uint32_t ver)
{
    while (ver == s_ver && !ui_asleep()) {
        fd_set r;
        FD_ZERO(&r);
        FD_SET(fd, &r);
        struct timeval t = { .tv_usec = 20000 };
        int k = select(fd + 1, &r, NULL, NULL, &t);
        if (k < 0 || (k > 0 && !one_message(fd, c))) return;
        if (s_hush) {
            xStreamBufferReset(s_out);
            s_hush = s_sent = false;
            if (!say(fd, 1, "{\"hush\":true}", 13)) return;
        }
        size_t n = xStreamBufferReceive(s_out, s_piece, SEND_MAX, 0);
        if (n && !say(fd, 2, s_piece, n)) return;
    }
    say(fd, 8, "", 0);
}

static void remote_task(void *arg)
{
    int wait = 2;
    for (;;) {
        uint32_t ver = s_ver;
        cfg_t c = cfg_now();
        int fd = -1;
        if (c.url[0] && (c.listen || c.speak == SPEAK_ALWAYS) && !ui_asleep() && net_connected()) {
            fd = join(&c);
            if (fd >= 0) {
                talk_through(fd, &c, ver);
                if (s_on) wait = 2;
                close(fd);
                ESP_LOGI(TAG, "left %s", c.name);
            } else if (wait < 30) wait *= 2;
        } else wait = 2;
        heard_drop();
        s_on = s_hears = s_main = s_hush = s_sent = false;
        s_why[0] = 0;
        xStreamBufferReset(s_out);
        for (int i = 0; i < wait * 4 && ver == s_ver; i++) vTaskDelay(pdMS_TO_TICKS(250));
    }
}

void remote_start(void)
{
    s_mx = xSemaphoreCreateMutex();
    cJSON *j = cJSON_Parse(dev_eyebot() ?: "");
    if (j && !take(j, &s_cfg)) memset(&s_cfg, 0, sizeof(s_cfg));
    cJSON_Delete(j);
    s_in = heap_caps_malloc(FRAME_MAX + 1 + SEND_MAX + 16 + SEND_MAX, MALLOC_CAP_SPIRAM);
    s_out = xStreamBufferCreateWithCaps(OUT_BYTES, 1, MALLOC_CAP_SPIRAM);
    if (!s_in || !s_out) return;
    s_pack = s_in + FRAME_MAX + 1;
    s_piece = s_pack + SEND_MAX + 16;
    xTaskCreatePinnedToCoreWithCaps(remote_task, "remote", 5120, NULL, 5, NULL, 0, MALLOC_CAP_SPIRAM);
}
