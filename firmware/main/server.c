#include "server.h"
#include <math.h>
#include "imu.h"
#include "nomad.h"
#include "stuck.h"
#include "pmu.h"
#include <ctype.h>
#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "esp_app_desc.h"
#include "esp_app_format.h"
#include "esp_ota_ops.h"
#include "esp_heap_caps.h"
#include "board.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "facet.h"
#include "ears.h"
#include "storage.h"
#include "ready.h"
#include "mcp.h"

static const char *TAG = "server";

static void cors(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, OPTIONS");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type, X-Facet-Pin");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
}

static esp_err_t reply(httpd_req_t *req, const char *status, const char *json)
{
    cors(req);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t on_options(httpd_req_t *req)
{
    cors(req);
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, NULL, 0);
}

// ---- the PIN ----
// With one set, every request that changes the device (or lists its Wi-Fi) carries it in an
// X-Facet-Pin header. /api/info stays open so Studio can find the board and see it needs one;
// the screen's send-progress box stays open too (plain POSTs, no preflight). Five wrong in a
// row and it refuses everyone for a minute, so it can't be guessed by trying them all.
#define PIN_TRIES 5
#define PIN_LOCK_US (60 * 1000000LL)

static esp_err_t pin_guard(httpd_req_t *req)
{
    static int wrong;
    static int64_t locked_until;
    const char *pin = dev_pin();
    if (*pin) {
        int64_t now = esp_timer_get_time();
        if (now < locked_until)
            return reply(req, "429 Too Many Requests", "{\"error\":\"too many wrong PINs; try again in a minute\",\"pin\":true}");
        char got[DEV_PIN_MAX + 2] = "";
        bool have = httpd_req_get_hdr_value_str(req, "X-Facet-Pin", got, sizeof(got)) == ESP_OK;
        // Compare every digit whatever the first mismatch, so the time taken gives nothing away.
        size_t n = strlen(pin), m = strlen(got);
        unsigned diff = n ^ m;
        for (size_t i = 0; i < n; i++) diff |= (unsigned char)pin[i] ^ (unsigned char)(i < m ? got[i] : 0);
        if (diff) {
            if (have && ++wrong >= PIN_TRIES) { wrong = 0; locked_until = now + PIN_LOCK_US; ESP_LOGW(TAG, "PIN: locked a minute"); }
            return reply(req, "401 Unauthorized", have ? "{\"error\":\"wrong PIN\",\"pin\":true}"
                                                       : "{\"error\":\"this Facet has a PIN\",\"pin\":true}");
        }
        wrong = 0;
    }
    return ((esp_err_t (*)(httpd_req_t *))req->user_ctx)(req);
}

static cJSON *read_json(httpd_req_t *req);

// {"pin": "1234"} sets it (4..8 digits), {"pin": ""} takes it away. Behind the PIN itself.
static esp_err_t on_pin(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const cJSON *p = cJSON_GetObjectItem(j, "pin");
    esp_err_t err = cJSON_IsString(p) ? dev_set_pin(p->valuestring) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG) return reply(req, "400 Bad Request", "{\"error\":\"a PIN is 4 to 8 digits\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save it\"}");
    return reply(req, "200 OK", *dev_pin() ? "{\"pin\":true}" : "{\"pin\":false}");
}

// Idle lines' schedule in effect: the board's own (Devices page) when set, else the pack's
// settings.idle (with web/idle.js's defaults). "own" says which.
static int idle_hm(const char *t, int dflt)
{
    int h, m;
    return t && sscanf(t, "%d:%d", &h, &m) == 2 && h >= 0 && h < 24 && m >= 0 && m < 60 ? h * 60 + m : dflt;
}

static void add_idle(cJSON *o)
{
    dev_idle_t d;
    bool own = dev_idle(&d);
    if (!own) {
        const cJSON *p = cJSON_GetObjectItem(pack_settings(), "idle"), *q = cJSON_GetObjectItem(p, "quiet_hours");
        const cJSON *lo = cJSON_GetObjectItem(p, "min_minutes"), *hi = cJSON_GetObjectItem(p, "max_minutes");
        d.enabled = !cJSON_IsFalse(cJSON_GetObjectItem(p, "enabled"));
        d.min_minutes = cJSON_IsNumber(lo) ? lo->valueint : 5;
        d.max_minutes = cJSON_IsNumber(hi) ? hi->valueint : 15;
        d.quiet = !cJSON_IsFalse(cJSON_GetObjectItem(q, "enabled"));
        d.quiet_start = idle_hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "start")), 22 * 60);
        d.quiet_end = idle_hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "end")), 8 * 60);
    }
    char t[8];
    cJSON *i = cJSON_AddObjectToObject(o, "idle");
    cJSON_AddBoolToObject(i, "own", own);
    cJSON_AddBoolToObject(i, "enabled", d.enabled);
    cJSON_AddNumberToObject(i, "min_minutes", d.min_minutes);
    cJSON_AddNumberToObject(i, "max_minutes", d.max_minutes);
    cJSON *q = cJSON_AddObjectToObject(i, "quiet_hours");
    cJSON_AddBoolToObject(q, "enabled", d.quiet);
    snprintf(t, sizeof(t), "%02d:%02d", d.quiet_start / 60 % 24, d.quiet_start % 60);
    cJSON_AddStringToObject(q, "start", t);
    snprintf(t, sizeof(t), "%02d:%02d", d.quiet_end / 60 % 24, d.quiet_end % 60);
    cJSON_AddStringToObject(q, "end", t);
}

// {"enabled": true, "min_minutes": 5, "max_minutes": 15, "quiet_hours": {"enabled": true, "start": "22:00", "end": "08:00"}}
static esp_err_t set_idle(const cJSON *j)
{
    const cJSON *en = cJSON_GetObjectItem(j, "enabled"), *lo = cJSON_GetObjectItem(j, "min_minutes"),
                *hi = cJSON_GetObjectItem(j, "max_minutes"), *q = cJSON_GetObjectItem(j, "quiet_hours");
    const cJSON *qe = cJSON_GetObjectItem(q, "enabled");
    if (!cJSON_IsBool(en) || !cJSON_IsNumber(lo) || !cJSON_IsNumber(hi) || !cJSON_IsBool(qe)) return ESP_ERR_INVALID_ARG;
    dev_idle_t d = { .enabled = cJSON_IsTrue(en), .quiet = cJSON_IsTrue(qe),
                     .min_minutes = lo->valueint, .max_minutes = hi->valueint,
                     .quiet_start = idle_hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "start")), -1),
                     .quiet_end = idle_hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "end")), -1) };
    return dev_set_idle(&d);
}

static esp_err_t on_info(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject(), *list = cJSON_AddArrayToObject(o, "personas");
    cJSON_AddStringToObject(o, "device", "facet");
    cJSON_AddStringToObject(o, "screen", BOARD_SCREEN);          // square or round: which firmware it takes
    cJSON_AddStringToObject(o, "model", BOARD_MODEL);
    char host[DEVICE_NAME_MAX + 8];
    net_host(host, sizeof(host));
    cJSON_AddStringToObject(o, "name", net_name());
    cJSON_AddStringToObject(o, "host", host);
    cJSON_AddStringToObject(o, "firmware", esp_app_get_description()->version);
    cJSON_AddNumberToObject(o, "volume", dev_volume());
    cJSON_AddNumberToObject(o, "brightness", dev_brightness());
    cJSON_AddNumberToObject(o, "brightness_now", face_lit());
    pmu_state_t bat = pmu_state();
    if (bat.fitted) {                     // nothing to set or show without one
        cJSON_AddNumberToObject(o, "battery_brightness", dev_battery_brightness());
        if (BOARD_ROUND) cJSON_AddNumberToObject(o, "battery_sleep", dev_battery_sleep());      // the one that switches itself off
        cJSON *b = cJSON_AddObjectToObject(o, "battery");
        if (bat.percent >= 0) cJSON_AddNumberToObject(b, "percent", bat.percent);
        cJSON_AddBoolToObject(b, "charging", bat.charging);
        cJSON_AddBoolToObject(b, "usb", bat.usb);
    }
    cJSON_AddNumberToObject(o, "idle_volume", dev_idle_volume());
    add_idle(o);
    cJSON_AddBoolToObject(o, "captions", pack_captions());       // this board's, else as sent with the personas
    cJSON_AddBoolToObject(o, "follow_up", dev_follow_up());
    cJSON_AddBoolToObject(o, "small_talk", dev_flag(DEV_SMALLTALK) != 0);
    cJSON_AddBoolToObject(o, "moves", dev_moves());
    cJSON_AddItemToObject(o, "facets", nomad_json());            // the other Facets it hears, and how loud
    if (dev_moves()) cJSON_AddItemToObject(o, "near", near_info());   // what it hears by Bluetooth, for its room
    voice_times_t vt = brain_voice_times();
    if (vt.letters) {     // the last streamed sentence: how long its sound took to begin
        cJSON *v = cJSON_AddObjectToObject(o, "last_voice");
        cJSON_AddNumberToObject(v, "letters", vt.letters);
        cJSON_AddNumberToObject(v, "wait_ms", vt.wait_ms);
        cJSON_AddNumberToObject(v, "sound_ms", vt.sound_ms);
        cJSON_AddNumberToObject(v, "sent_ms", vt.sent_ms);           // asking for it, the voice's clip included
        cJSON_AddNumberToObject(v, "pace", round(vt.pace * 10) / 10);     // times faster than it's said
        cJSON_AddNumberToObject(v, "gaps", vt.gaps);                 // times the sound ran dry
        cJSON_AddNumberToObject(v, "gap_ms", vt.gap_ms);
    }
    audio_gaps_t gaps = audio_gaps();                                // since it started
    cJSON *vg = cJSON_AddObjectToObject(o, "voice_gaps");
    cJSON_AddNumberToObject(vg, "n", gaps.n);
    cJSON_AddNumberToObject(vg, "ms", gaps.ms);
    cJSON_AddStringToObject(o, "transition", dev_fade() ? "fade" : "swipe");
    cJSON_AddStringToObject(o, "gifs", dev_gifs());
    int tm = tools_mode();
    cJSON_AddStringToObject(o, "tools_mode", tm == 2 ? "all" : tm == 1 ? "few" : "none");   // this board's, else the pack's
    cJSON_AddBoolToObject(o, "pin", *dev_pin() != 0);
    if (dev_rotation() < 0) cJSON_AddStringToObject(o, "rotation", "auto");    // which way the face is turned
    else cJSON_AddNumberToObject(o, "rotation", dev_rotation() * 90);
    cJSON_AddNumberToObject(o, "turned", face_turned_deg());
    cJSON_AddItemToObject(o, "eyebot", remote_info());
    brain_servers_info(o);
    mcp_servers_info(o);
    // Why it last started (a surprise restart shows here: "panic", "brownout", "watchdog").
    static const char *const why[] = { [ESP_RST_POWERON] = "power on", [ESP_RST_SW] = "restart", [ESP_RST_PANIC] = "panic",
        [ESP_RST_INT_WDT] = "watchdog", [ESP_RST_TASK_WDT] = "watchdog", [ESP_RST_WDT] = "watchdog",
        [ESP_RST_DEEPSLEEP] = "deep sleep", [ESP_RST_BROWNOUT] = "brownout", [ESP_RST_EXT] = "reset pin", [ESP_RST_USB] = "usb" };
    esp_reset_reason_t rr = esp_reset_reason();
    cJSON_AddStringToObject(o, "started", rr < sizeof(why) / sizeof(*why) && why[rr] ? why[rr] : "other");
    cJSON_AddNumberToObject(o, "uptime", (double)(esp_timer_get_time() / 1000000));
    cJSON *up = cJSON_AddObjectToObject(o, "start_ms");                      // how long starting took
    if (face_shown_at()) cJSON_AddNumberToObject(up, "face", face_shown_at());
    cJSON_AddNumberToObject(up, "ready", ui_ready_at());
    if (*stuck_last()) cJSON_AddStringToObject(o, "stuck", stuck_last());   // stuck.c
    // Who's here and what it can do (also in the _facet._tcp announcement).
    cJSON_AddStringToObject(o, "kind", "face");
    cJSON_AddStringToObject(o, "room", dev_room());
    char place[DEV_PLACE_MAX + 1], psrc[4];
    dev_place(place, sizeof(place), psrc, sizeof(psrc));
    cJSON *loc = cJSON_AddObjectToObject(o, "location");   // where it is: set here, or looked up
    cJSON_AddStringToObject(loc, "place", place);
    cJSON_AddStringToObject(loc, "source", psrc);
    cJSON_AddBoolToObject(o, "asleep", ui_asleep());   // the tool server keeps messages for waking
    const persona_t *cur = brain_persona();
    if (cur) {
        cJSON *pp = cJSON_AddObjectToObject(o, "persona");
        cJSON_AddStringToObject(pp, "id", cur->id);
        cJSON_AddStringToObject(pp, "name", cur->name);
    }
    cJSON *caps = cJSON_AddArrayToObject(o, "caps");
    static const char *const cap[] = { "speak", "listen", "screen", "room" };
    for (int i = 0; i < 4; i++) cJSON_AddItemToArray(caps, cJSON_CreateString(cap[i]));
    if (ready_card()) cJSON_AddItemToArray(caps, cJSON_CreateString("sd"));
    for (int i = 0; i < pack_count(); i++) cJSON_AddItemToArray(list, cJSON_CreateString(pack_get(i)->id));
    size_t used, total;
    storage_usage(&used, &total);
    cJSON_AddNumberToObject(o, "used", used);
    cJSON_AddNumberToObject(o, "total", total);
    cJSON_AddBoolToObject(o, "sent_pack", storage_exists(STORAGE "/pack.json"));
    // The microSD card, for ready-made lines: Studio only offers to send them when there's one.
    cJSON *sd = cJSON_AddObjectToObject(o, "sd");
    cJSON_AddBoolToObject(sd, "card", ready_card());
    if (!ready_slot()) cJSON_AddBoolToObject(sd, "slot", false);             // nowhere to put one
    if (ready_unreadable()) cJSON_AddBoolToObject(sd, "unreadable", true);   // there, but not FAT32
    if (ready_card()) {
        uint64_t free_b, total;
        ready_usage(&free_b, &total);
        cJSON_AddNumberToObject(sd, "free", (double)free_b);
        cJSON_AddNumberToObject(sd, "total", (double)total);
    }
    // Memory, for keeping an eye on the board: internal RAM is the scarce kind (Wi-Fi, TLS and
    // the display need it), PSRAM is the big kind. Bytes free now, the lowest it has been, the
    // largest single block.
    cJSON *ram = cJSON_AddObjectToObject(o, "ram");
    cJSON_AddNumberToObject(ram, "internal_free", heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(ram, "internal_min", heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(ram, "internal_block", heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(ram, "psram_free", heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t r = reply(req, "200 OK", s);
    free(s);
    return r;
}

// The board's own sensors, open like /api/info (a SenseBot that belongs to this Facet shows them):
// battery and power (AXP2101), tilt and turning (QMI8658), the room's sound level (the mics).
static esp_err_t on_sensors(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject(), *p = pmu_json(), *m = imu_json();
    cJSON_AddStringToObject(o, "name", net_name());
    if (p) cJSON_AddItemToObject(o, "power", p);
    if (m) {
        float d = face_down_deg();   // where gravity points in the screen's plane, and the face's turn
        if (!isnan(d)) cJSON_AddNumberToObject(m, "down_deg", roundf(d));
        cJSON_AddNumberToObject(m, "turned", face_turned_deg());
        cJSON_AddItemToObject(o, "imu", m);
    }
    cJSON *snd = cJSON_AddObjectToObject(o, "sound");
    cJSON_AddNumberToObject(snd, "dbfs", round((double)audio_mic_db() * 10) / 10);
    cJSON_AddBoolToObject(snd, "people", audio_people_within(PEOPLE_MS));   // talking here, lately: small talk waits
    cJSON_AddNumberToObject(o, "uptime", (double)(esp_timer_get_time() / 1000000));
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t r = reply(req, "200 OK", s);
    free(s);
    return r;
}

// Letters, digits, . _ - and / only; no "..", no leading slash. Keeps writes inside /storage.
static bool safe_path(const char *p)
{
    if (!*p || *p == '/' || strstr(p, "..") || strlen(p) > 96) return false;
    for (const char *c = p; *c; c++)
        if (!(isalnum((unsigned char)*c) || strchr("._-/", *c))) return false;
    return true;
}

static void make_parents(char *path)
{
    for (char *s = path + strlen(STORAGE) + 1; (s = strchr(s, '/')); s++) {
        *s = 0;
        mkdir(path, 0775);
        *s = '/';
    }
}

// "sd/speech/<8 hex>.pcm": a ready-made line, for the microSD card (FAT, short names only).
static bool ready_file(const char *rel)
{
    const char *h = rel + strlen("sd/speech/");
    if (strncmp(rel, "sd/speech/", 10) || strlen(h) != 12 || strcmp(h + 8, ".pcm")) return false;
    for (int i = 0; i < 8; i++) if (!isxdigit((unsigned char)h[i])) return false;
    return true;
}

static esp_err_t on_put(httpd_req_t *req)
{
    const char *rel = req->uri + strlen("/api/files/");
    char path[128], tmp[136];
    if (!strncmp(rel, "sd/", 3)) {
        if (!ready_file(rel)) return reply(req, "400 Bad Request", "{\"error\":\"bad path\"}");
        if (!ready_card()) return reply(req, "409 Conflict", "{\"error\":\"no microSD card in the device\"}");
        snprintf(path, sizeof(path), READY_DIR "/%s", rel + 10);
        snprintf(tmp, sizeof(tmp), READY_DIR "/%.8s.tmp", rel + 10);   // 8.3, like every name there
    } else {
        if (!safe_path(rel)) return reply(req, "400 Bad Request", "{\"error\":\"bad path\"}");
        snprintf(path, sizeof(path), STORAGE "/%s", rel);
        snprintf(tmp, sizeof(tmp), "%s.part", path);
        make_parents(path);
    }
    FILE *f = fopen(tmp, "wb");
    if (!f) return reply(req, "500 Internal Server Error", "{\"error\":\"can't create the file\"}");
    static char *buf;
    if (!buf) buf = heap_caps_malloc(8192, MALLOC_CAP_SPIRAM);
    size_t left = req->content_len;
    bool ok = buf != NULL;
    while (ok && left > 0) {
        int n = httpd_req_recv(req, buf, left < 8192 ? left : 8192);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0 || fwrite(buf, 1, n, f) != (size_t)n) ok = false;
        else left -= n;
    }
    fclose(f);
    if (ok) { unlink(path); ok = rename(tmp, path) == 0; }
    if (!ok) {
        unlink(tmp);
        ESP_LOGE(TAG, "upload of %s failed (storage full?)", rel);
        return reply(req, "507 Insufficient Storage", "{\"error\":\"write failed: storage full?\"}");
    }
    ESP_LOGI(TAG, "got %s (%u bytes)", rel, (unsigned)req->content_len);
    return reply(req, "200 OK", "{\"ok\":true}");
}

// Deletes one file: a path under /storage as PUT takes it, or a ready-made line on the card
// (sd/speech/<8 hex>.pcm). Folders aren't deleted here (Send to device's wipe clears those).
static esp_err_t on_delete(httpd_req_t *req)
{
    const char *rel = req->uri + strlen("/api/files/");
    char path[128];
    if (!strncmp(rel, "sd/", 3)) {
        if (!ready_file(rel)) return reply(req, "400 Bad Request", "{\"error\":\"bad path\"}");
        snprintf(path, sizeof(path), READY_DIR "/%s", rel + 10);
    } else {
        if (!safe_path(rel)) return reply(req, "400 Bad Request", "{\"error\":\"bad path\"}");
        snprintf(path, sizeof(path), STORAGE "/%s", rel);
    }
    struct stat st;
    if (stat(path, &st) != 0 || S_ISDIR(st.st_mode)) return reply(req, "404 Not Found", "{\"error\":\"no such file\"}");
    if (unlink(path) != 0) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't delete it\"}");
    ESP_LOGI(TAG, "deleted %s", rel);
    return reply(req, "200 OK", "{\"ok\":true}");
}

static void remove_tree(const char *dir)
{
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *e;
    char p[160];
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (strlen(dir) + strlen(e->d_name) + 2 > sizeof(p)) continue;   // longer than we ever write
        strcpy(p, dir); strcat(p, "/"); strcat(p, e->d_name);
        if (e->d_type == DT_DIR) remove_tree(p); else unlink(p);
    }
    closedir(d);
    rmdir(dir);
}

// {"text": "what's on my calendar?"}: a turn as if it had been said (the reply is spoken).
static esp_err_t on_ask(httpd_req_t *req)
{
    char body[600];
    int len = req->content_len < sizeof(body) - 1 ? req->content_len : sizeof(body) - 1, got = 0, n;
    while (got < len && (n = httpd_req_recv(req, body + got, len - got)) > 0) got += n;
    body[got] = 0;
    cJSON *j = cJSON_Parse(body);
    const char *text = cJSON_GetStringValue(cJSON_GetObjectItem(j, "text"));
    if (!text || !*text) { cJSON_Delete(j); return reply(req, "400 Bad Request", "{\"error\":\"no text\"}"); }
    if (ui_asleep()) ui_wake_quiet();
    brain_text_turn(text);
    cJSON_Delete(j);
    return reply(req, "200 OK", "{\"ok\":true}");
}

// {"from": "Atlas", "message": "dinner is ready"}: another Facet's persona (through the tool
// server's facet_tell) asks the persona here to pass a message on, which it does in its own
// words. Open, like Home Assistant's announcements on the Wyoming port: the tool server has no
// PIN. Kept short, and one every few seconds is plenty.
static esp_err_t on_relay(httpd_req_t *req)
{
    if (req->content_len > 1024) return reply(req, "413 Payload Too Large", "{\"error\":\"too long\"}");
    static int64_t last;
    int64_t now = esp_timer_get_time();
    if (last && now - last < 3000000) return reply(req, "429 Too Many Requests", "{\"error\":\"one moment\"}");
    cJSON *j = read_json(req);
    const char *from = cJSON_GetStringValue(cJSON_GetObjectItem(j, "from"));
    const char *msg = cJSON_GetStringValue(cJSON_GetObjectItem(j, "message"));
    if (!msg || !*msg || strlen(msg) > 400) { cJSON_Delete(j); return reply(req, "400 Bad Request", "{\"error\":\"a message (up to 400 characters) is needed\"}"); }
    char who[48];
    strlcpy(who, from && *from ? from : "Someone", sizeof(who));
    last = now;
    ESP_LOGI(TAG, "relay from %s: %s", who, msg);
    if (ui_asleep()) ui_wake_quiet();
    brain_relay(who, msg);
    cJSON_Delete(j);
    const persona_t *p = brain_persona();
    char out[96];
    snprintf(out, sizeof(out), "{\"ok\":true,\"persona\":\"%s\"}", p ? p->name : "");
    return reply(req, "200 OK", out);
}

// The tool server (RoomWatch): someone came into this room ({"event": "arrived", "names": ["Sam"],
// "strangers": 0, "alone": true, "greet": true}), or it's empty ({"event": "empty"}). Open like /api/relay: it
// can only wake or sleep the face, or ask it to greet.
static esp_err_t on_presence(httpd_req_t *req)
{
    if (req->content_len > 1024) return reply(req, "413 Payload Too Large", "{\"error\":\"too long\"}");
    static int64_t last;
    int64_t now = esp_timer_get_time();
    if (last && now - last < 1000000) return reply(req, "429 Too Many Requests", "{\"error\":\"one moment\"}");
    cJSON *j = read_json(req);
    const char *ev = cJSON_GetStringValue(cJSON_GetObjectItem(j, "event"));
    if (!ev || (strcmp(ev, "arrived") && strcmp(ev, "empty"))) { cJSON_Delete(j); return reply(req, "400 Bad Request", "{\"error\":\"event: arrived or empty\"}"); }
    last = now;
    char names[160] = "";
    const cJSON *arr = cJSON_GetObjectItem(j, "names"), *it;
    cJSON_ArrayForEach(it, arr) {
        const char *n = cJSON_GetStringValue(it);
        if (!n || !*n || strlen(names) + strlen(n) + 6 >= sizeof(names)) continue;
        if (names[0]) strlcat(names, ", ", sizeof(names));
        strlcat(names, n, sizeof(names));
    }
    const cJSON *st = cJSON_GetObjectItem(j, "strangers");
    bool greet = cJSON_IsTrue(cJSON_GetObjectItem(j, "greet"));
    ESP_LOGI(TAG, "presence: %s %s%s", ev, names, greet ? " (greet)" : "");
    brain_presence(ev, names, cJSON_IsNumber(st) ? st->valueint : 0, cJSON_IsTrue(cJSON_GetObjectItem(j, "alone")), greet);
    cJSON_Delete(j);
    return reply(req, "200 OK", "{\"ok\":true}");
}

// The tool server: another Facet in this room began or stopped talking ({"client", "name", "state",
// "text", …}, see room.c). Open like /api/presence: it's only taken note of, or answered as small talk.
static esp_err_t on_room(httpd_req_t *req)
{
    if (req->content_len > 6000) return reply(req, "413 Payload Too Large", "{\"error\":\"too long\"}");
    cJSON *j = read_json(req);
    if (!j) return reply(req, "400 Bad Request", "{\"error\":\"JSON\"}");
    brain_room(j);
    cJSON_Delete(j);
    return reply(req, "200 OK", "{\"ok\":true}");
}

// Erases the microSD card and makes it FAT32 (Studio asks first). Takes a few seconds to half
// a minute, depending on the card.
static esp_err_t on_sd_format(httpd_req_t *req)
{
    if (!ready_card() && !ready_unreadable())
        return reply(req, "409 Conflict", "{\"error\":\"no microSD card in the device\"}");
    face_caption("Formatting the microSD card...");
    esp_err_t err = ready_format();
    face_caption("");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"formatting failed: is the card locked or damaged?\"}");
    return reply(req, "200 OK", "{\"ok\":true}");
}

static esp_err_t on_wipe(httpd_req_t *req)
{
    unlink(STORAGE "/pack.json");
    pack_forget_last();   // the new pack starts on the persona Studio was showing
    remove_tree(STORAGE "/voices");
    remove_tree(STORAGE "/faces");
    ready_wipe();         // ready-made lines come with the pack they were made for, or not at all
    ESP_LOGI(TAG, "wiped the sent pack");
    return reply(req, "200 OK", "{\"ok\":true}");
}

// ---- Wi-Fi: the known networks (net.c). Names go out, passwords only ever come in. ----
static cJSON *read_json(httpd_req_t *req)
{
    if (req->content_len == 0 || req->content_len > 4096) return NULL;
    char *buf = heap_caps_malloc(req->content_len + 1, MALLOC_CAP_SPIRAM);
    if (!buf) return NULL;
    size_t got = 0;
    while (got < req->content_len) {
        int n = httpd_req_recv(req, buf + got, req->content_len - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) { free(buf); return NULL; }
        got += n;
    }
    buf[got] = 0;
    cJSON *j = cJSON_Parse(buf);
    memset(buf, 0, got);   // it may hold passwords
    free(buf);
    return j;
}

static esp_err_t wifi_reply(httpd_req_t *req, cJSON *extra_errors)
{
    cJSON *o = net_wifi_json();
    if (extra_errors) cJSON_AddItemToObject(o, "errors", extra_errors);
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t r = reply(req, "200 OK", s);
    free(s);
    return r;
}

static esp_err_t on_wifi_get(httpd_req_t *req) { return wifi_reply(req, NULL); }

// {"networks": [{"ssid": "…", "password": "…"}, …]}: added (or updated) without joining.
static esp_err_t on_wifi_put(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const cJSON *list = cJSON_GetObjectItem(j, "networks"), *n;
    if (!cJSON_IsArray(list)) { cJSON_Delete(j); return reply(req, "400 Bad Request", "{\"error\":\"expected {\\\"networks\\\": [{ssid, password}]}\"}"); }
    cJSON *errors = cJSON_CreateArray();
    int added = 0;
    // Last first, so the list's first network ends up first (newest) on the board.
    for (int i = cJSON_GetArraySize(list) - 1; i >= 0; i--) {
        n = cJSON_GetArrayItem(list, i);
        const char *ssid = cJSON_GetStringValue(cJSON_GetObjectItem(n, "ssid"));
        const char *pass = cJSON_GetStringValue(cJSON_GetObjectItem(n, "password"));
        if (ssid && net_known_add(ssid, pass ? pass : "") == ESP_OK) added++;
        else cJSON_AddItemToArray(errors, cJSON_CreateString(ssid ? ssid : "(no ssid)"));
    }
    cJSON_Delete(j);
    ESP_LOGI(TAG, "Wi-Fi: %d network%s added", added, added == 1 ? "" : "s");
    if (!cJSON_GetArraySize(errors)) { cJSON_Delete(errors); errors = NULL; }
    return wifi_reply(req, errors);
}

// {"ssid": "…"}
static esp_err_t on_wifi_forget(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *ssid = cJSON_GetStringValue(cJSON_GetObjectItem(j, "ssid"));
    bool ok = ssid && net_known_forget(ssid);
    if (ok) ESP_LOGI(TAG, "Wi-Fi: forgot %s", ssid);
    cJSON_Delete(j);
    if (!ok) return reply(req, "404 Not Found", "{\"error\":\"no such network\"}");
    return wifi_reply(req, NULL);
}

// ---- can the board reach its servers? (brain.c brain_check) ----
// POST with no body: the model servers it uses. {"base_url": "…", "api_key": "…"}: that one.
// The check runs in its own task: a TLS handshake needs more stack than httpd's.
typedef struct { char *base, *key; cJSON *result; SemaphoreHandle_t done; } check_job_t;

static void check_task(void *arg)
{
    check_job_t *job = arg;
    job->result = brain_check(job->base, job->key);
    xSemaphoreGive(job->done);
    vTaskDeleteWithCaps(NULL);
}

static esp_err_t on_check(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *b = cJSON_GetStringValue(cJSON_GetObjectItem(j, "base_url"));
    const char *k = cJSON_GetStringValue(cJSON_GetObjectItem(j, "api_key"));
    check_job_t job = { .base = b && *b ? strdup(b) : NULL, .key = k ? strdup(k) : NULL,
                        .done = xSemaphoreCreateBinary() };
    cJSON_Delete(j);
    // Bounded by the checks' own timeouts (10 s a server), so waiting for it is safe.
    if (!job.done || xTaskCreatePinnedToCoreWithCaps(check_task, "check", 10240, &job, 4, NULL, 1, MALLOC_CAP_SPIRAM) != pdPASS) {
        free(job.base); free(job.key);
        if (job.done) vSemaphoreDelete(job.done);
        return reply(req, "503 Service Unavailable", "{\"error\":\"no memory for the check\"}");
    }
    xSemaphoreTake(job.done, portMAX_DELAY);
    vSemaphoreDelete(job.done);
    free(job.base);
    if (job.key) { memset(job.key, 0, strlen(job.key)); free(job.key); }
    char *s = cJSON_PrintUnformatted(job.result);
    cJSON_Delete(job.result);
    esp_err_t r = reply(req, "200 OK", s ? s : "{}");
    free(s);
    return r;
}

// Rename the device: {"name": "Kitchen"} ("" clears it). Answers like /api/info's name and host.
static esp_err_t on_name(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(j, "name"));
    esp_err_t err = name ? net_set_name(name) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG)
        return reply(req, "400 Bad Request", "{\"error\":\"a name is up to 24 letters, digits, spaces and . _ ' -\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save the name\"}");
    char host[DEVICE_NAME_MAX + 8], out[96];
    net_host(host, sizeof(host));
    snprintf(out, sizeof(out), "{\"name\":\"%s\",\"host\":\"%s\"}", net_name(), host);
    return reply(req, "200 OK", out);
}

static void restart_soon(void *arg);

// Volume, brightness, persona change: {"volume": 0..100, "idle_volume": 0..100 (% of volume), "brightness": 10..100,
// "battery_brightness": 10..100 (the most on battery power),
// "battery_sleep": 5 | 10 | 15 (minutes asleep on battery before the round board switches off),
// "transition": "swipe" | "fade", "room": "Kitchen", "location": "Springfield, IL" ("" to look it up), "gifs": "g" | "pg" | "pg-13" | "r" | "off",
// "idle": {idle lines' schedule, as set_idle takes it}, "captions": bool, "follow_up": bool, "small_talk": bool, "moves": bool (it goes from room to room),
// "servers": [{url, key, chat, stt, tts}, …] (its model servers in order; [] for the pack's),
// "tools": [{url, key}, …] (its tool servers in order; [] for the pack's),
// "tools_mode": "all" | "few" | "none" (what the chat model gets: the short list is faster on a slow server)}, any of
// them. Applied at once.
static esp_err_t on_device(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const cJSON *v = cJSON_GetObjectItem(j, "volume"), *b = cJSON_GetObjectItem(j, "brightness"),
                *t = cJSON_GetObjectItem(j, "transition"), *rm = cJSON_GetObjectItem(j, "room"), *lc = cJSON_GetObjectItem(j, "location"),
                *gf = cJSON_GetObjectItem(j, "gifs"), *iv = cJSON_GetObjectItem(j, "idle_volume"), *bb = cJSON_GetObjectItem(j, "battery_brightness"), *bs = cJSON_GetObjectItem(j, "battery_sleep"),
                *il = cJSON_GetObjectItem(j, "idle"), *cp = cJSON_GetObjectItem(j, "captions"),
                *fu = cJSON_GetObjectItem(j, "follow_up"), *sv = cJSON_GetObjectItem(j, "servers"),
                *st = cJSON_GetObjectItem(j, "small_talk"), *mv = cJSON_GetObjectItem(j, "moves"), *tl = cJSON_GetObjectItem(j, "tools"), *tm = cJSON_GetObjectItem(j, "tools_mode"),
                *ro = cJSON_GetObjectItem(j, "rotation"), *eb = cJSON_GetObjectItem(j, "eyebot");
    int fade = !t ? -1 : !cJSON_IsString(t) ? 2 : !strcmp(t->valuestring, "fade") ? 1 : !strcmp(t->valuestring, "swipe") ? 0 : 2;
    esp_err_t err = !j || (!cJSON_IsNumber(v) && !cJSON_IsNumber(b) && !t && !rm && !lc && !gf && !iv && !bb && !bs && !il && !cp && !fu && !st && !mv && !sv && !tl && !tm && !ro && !eb) ? ESP_ERR_INVALID_ARG
        : (cJSON_IsNumber(v) || cJSON_IsNumber(b) || t) ? dev_set(cJSON_IsNumber(v) ? v->valueint : -1, cJSON_IsNumber(b) ? b->valueint : -1, fade)
        : ESP_OK;
    if (err == ESP_OK && rm) err = cJSON_IsString(rm) ? dev_set_room(rm->valuestring) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && lc) err = cJSON_IsString(lc) ? dev_set_place(lc->valuestring, "set") : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && iv) err = cJSON_IsNumber(iv) ? dev_set_idle_volume(iv->valueint) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && bb) err = cJSON_IsNumber(bb) ? dev_set_battery_brightness(bb->valueint) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && bs) err = cJSON_IsNumber(bs) ? dev_set_battery_sleep(bs->valueint) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && gf) err = cJSON_IsString(gf) ? dev_set_gifs(gf->valuestring) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && il) err = set_idle(il);
    if (err == ESP_OK && cp) err = cJSON_IsBool(cp) ? dev_set_flag(DEV_CAPTIONS, cJSON_IsTrue(cp)) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && fu) err = cJSON_IsBool(fu) ? dev_set_flag(DEV_FOLLOW_UP, cJSON_IsTrue(fu)) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && st) err = cJSON_IsBool(st) ? dev_set_flag(DEV_SMALLTALK, cJSON_IsTrue(st)) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && mv) err = cJSON_IsBool(mv) ? dev_set_flag(DEV_MOVES, cJSON_IsTrue(mv)) : ESP_ERR_INVALID_ARG;
    if (err == ESP_OK && eb) err = remote_set(eb);
    if (err == ESP_OK && sv) err = brain_set_servers(sv);
    if (err == ESP_OK && tl) err = mcp_set_servers(tl);
    if (err == ESP_OK && tm) {
        const char *m = cJSON_GetStringValue(tm) ?: "";
        err = dev_set_tools_mode(!strcmp(m, "all") ? 2 : !strcmp(m, "few") ? 1 : !strcmp(m, "none") ? 0 : -1);
    }
    if (err == ESP_OK && ro) {   // "auto" (the IMU decides), or 0, 90, 180, 270 (clockwise)
        int r = cJSON_IsString(ro) && !strcmp(ro->valuestring, "auto") ? -1
              : cJSON_IsNumber(ro) && ro->valueint >= 0 && ro->valueint <= 270 && ro->valueint % 90 == 0 ? ro->valueint / 90 : -2;
        err = dev_set_rotation(r);
    }
    bool mv_on = err == ESP_OK && cJSON_IsTrue(mv);
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG)
        return reply(req, "400 Bad Request", "{\"error\":\"volume and idle_volume are 0..100, brightness and battery_brightness 10..100, battery_sleep 5, 10 or 15 minutes, transition swipe or fade, room up to 24 letters, digits, spaces and . _ ' -, location up to 63 characters, gifs g, pg, pg-13, r or off, idle lines every 1..240 minutes with quiet hours as HH:MM, captions, follow_up, small_talk and moves true or false, servers up to 4 of {url: http(s)://…, key, chat, stt, tts}, tools up to 4 of {url: http(s)://…, key}, tools_mode all, few or none, rotation auto, 0, 90, 180 or 270, eyebot null or {name, url: http://…, pin, listen, speak: heard, always or never}\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save it\"}");
    char out[224];
    snprintf(out, sizeof(out), "{\"volume\":%d,\"idle_volume\":%d,\"brightness\":%d,\"transition\":\"%s\",\"room\":\"%s\",\"gifs\":\"%s\"}",
             dev_volume(), dev_idle_volume(), dev_brightness(), dev_fade() ? "fade" : "swipe", dev_room(), dev_gifs());
    esp_err_t sent = reply(req, "200 OK", out);
    if (mv_on && near_needs_restart()) xTaskCreate(restart_soon, "restart", 4096, NULL, 5, NULL);   // for Bluetooth's memory
    return sent;
}

// ---- a new firmware over Wi-Fi ----
// POST the app image (facet-app.bin, not the merged one) as the body. It goes into the other
// OTA slot; only once the whole image checks out (esp_ota_end verifies it) does the board switch
// to it and restart. The new firmware must then prove itself (main.c marks it good once it's
// up), or the bootloader goes back to this one. Anything that isn't a Facet build for this chip
// is refused at its first bytes, before anything is written.
static void restart_soon(void *arg);

// Does the image written into p (len bytes) hold together: every segment the header lists ends
// inside what was sent? esp_ota_end's own check trusts those sizes, so a cut-short or damaged
// file sends it reading gigabytes past the end (and the watchdog restarts the board).
static bool image_fits(const esp_partition_t *p, size_t len)
{
    esp_image_header_t h;
    if (esp_partition_read(p, 0, &h, sizeof(h)) != ESP_OK) return false;
    if (h.segment_count == 0 || h.segment_count > ESP_IMAGE_MAX_SEGMENTS) return false;
    size_t off = sizeof(h);
    for (int i = 0; i < h.segment_count; i++) {
        esp_image_segment_header_t sh;
        if (len - off < sizeof(sh) || esp_partition_read(p, off, &sh, sizeof(sh)) != ESP_OK) return false;
        off += sizeof(sh);
        if (sh.data_len > len - off) return false;
        off += sh.data_len;
    }
    return off < len;             // then the checksum (and hash)
}

static esp_err_t on_ota(httpd_req_t *req)
{
    const esp_partition_t *to = esp_ota_get_next_update_partition(NULL);
    size_t len = req->content_len;
    const size_t head = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t);
    if (!to) return reply(req, "500 Internal Server Error", "{\"error\":\"no update slot\"}");
    if (len < head || len > to->size) return reply(req, "400 Bad Request", "{\"error\":\"that's not a firmware image of the right size\"}");
    static char *buf;
    if (!buf) buf = heap_caps_malloc(8192, MALLOC_CAP_SPIRAM);
    if (!buf) return reply(req, "503 Service Unavailable", "{\"error\":\"no memory\"}");

    // The first bytes: image header, first segment, app description. Check before writing.
    size_t got = 0;
    while (got < head) {
        int n = httpd_req_recv(req, buf + got, head - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) return ESP_FAIL;
        got += n;
    }
    const esp_image_header_t *ih = (const esp_image_header_t *)buf;
    const esp_app_desc_t *d = (const esp_app_desc_t *)(buf + sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t));
    if (ih->magic != ESP_IMAGE_HEADER_MAGIC || ih->chip_id != ESP_CHIP_ID_ESP32S3 || d->magic_word != ESP_APP_DESC_MAGIC_WORD
        || strncmp(d->project_name, esp_app_get_description()->project_name, sizeof(d->project_name)))
        return reply(req, "400 Bad Request", "{\"error\":\"that isn't Facet firmware for this board\"}");
    char version[sizeof(d->version) + 1] = "";
    memcpy(version, d->version, sizeof(d->version));
    ESP_LOGI(TAG, "update: %s (%u bytes) into %s", version, (unsigned)len, to->label);

    face_progress_head("UPDATING");
    face_progress(0, 5);
    esp_ota_handle_t ota;
    esp_err_t err = esp_ota_begin(to, len, &ota);   // erases what the image needs (a few seconds)
    if (err == ESP_OK) err = esp_ota_write(ota, buf, got);
    size_t left = len - got;
    int shown = -1;
    while (err == ESP_OK && left > 0) {
        int n = httpd_req_recv(req, buf, left < 8192 ? left : 8192);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) { err = ESP_FAIL; break; }
        err = esp_ota_write(ota, buf, n);
        left -= n;
        int pct = (int)(100 * (len - left) / len);
        if (pct != shown) { shown = pct; face_progress(pct, pct + 2 > 100 ? 100 : pct + 2); }
    }
    if (err == ESP_OK && !image_fits(to, len)) { err = ESP_ERR_OTA_VALIDATE_FAILED; esp_ota_abort(ota); }
    else if (err == ESP_OK) err = esp_ota_end(ota); // checks the whole image (its hash)
    else esp_ota_abort(ota);
    if (err == ESP_OK) err = esp_ota_set_boot_partition(to);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "update failed: %s", esp_err_to_name(err));
        face_progress(-1, 0);
        face_progress_head("RECEIVING");
        char out[96];
        snprintf(out, sizeof(out), "{\"error\":\"the update failed (%s); still on the old firmware\"}", esp_err_to_name(err));
        return reply(req, err == ESP_ERR_OTA_VALIDATE_FAILED ? "400 Bad Request" : "500 Internal Server Error", out);
    }
    face_progress(100, 100);
    face_caption("Restarting with the new firmware...");
    char out[96];
    snprintf(out, sizeof(out), "{\"ok\":true,\"version\":\"%s\"}", version);
    esp_err_t r = reply(req, "200 OK", out);
    xTaskCreate(restart_soon, "restart", 4096, NULL, 5, NULL);
    return r;
}

// Studio's send progress, for the screen: body "pct upto" (plain text, so no CORS preflight),
// "-1" when a send fails. Old apps never call it; the box lets go by itself if they stop.
static esp_err_t on_progress(httpd_req_t *req)
{
    char b[24] = "";
    int n = req->content_len < sizeof(b) - 1 ? httpd_req_recv(req, b, req->content_len) : -1;
    int pct = -1, upto = -1;
    if (n <= 0 || sscanf(b, "%d %d", &pct, &upto) < 1) return reply(req, "400 Bad Request", "{\"error\":\"send: pct upto\"}");
    face_progress(pct, upto);
    return reply(req, "200 OK", "{\"ok\":true}");
}

static void restart_soon(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(400));   // let the reply go out first
    esp_restart();
}

static esp_err_t on_restart(httpd_req_t *req)
{
    face_caption("Loading the new personas...");
    esp_err_t r = reply(req, "200 OK", "{\"ok\":true}");
    xTaskCreate(restart_soon, "restart", 4096, NULL, 5, NULL);
    return r;
}

esp_err_t server_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    cfg.stack_size = 6144;
    // The stack stays in internal RAM (the default): uploads and updates write flash, which a
    // task with a PSRAM stack can't do.
    cfg.max_uri_handlers = 26;
    cfg.recv_wait_timeout = 15;
    // Studio's idle connections: at most 5, the oldest closed for a new one, so the sockets the
    // brain needs for the model and tool servers are never all taken.
    cfg.max_open_sockets = 5;
    cfg.lru_purge_enable = true;
    httpd_handle_t h;
    esp_err_t err = httpd_start(&h, &cfg);
    if (err != ESP_OK) { ESP_LOGE(TAG, "httpd: %s", esp_err_to_name(err)); return err; }
    const httpd_uri_t routes[] = {
        {.uri = "/api/*", .method = HTTP_OPTIONS, .handler = on_options},
        {.uri = "/api/info", .method = HTTP_GET, .handler = on_info},
        {.uri = "/api/sensors", .method = HTTP_GET, .handler = on_sensors},
        {.uri = "/api/files/*", .method = HTTP_PUT, .handler = pin_guard, .user_ctx = on_put},
        {.uri = "/api/files/*", .method = HTTP_DELETE, .handler = pin_guard, .user_ctx = on_delete},
        {.uri = "/api/wipe", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_wipe},
        {.uri = "/api/restart", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_restart},
        {.uri = "/api/wifi", .method = HTTP_GET, .handler = pin_guard, .user_ctx = on_wifi_get},
        {.uri = "/api/wifi", .method = HTTP_PUT, .handler = pin_guard, .user_ctx = on_wifi_put},
        {.uri = "/api/wifi/forget", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_wifi_forget},
        {.uri = "/api/check", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_check},
        {.uri = "/api/progress", .method = HTTP_POST, .handler = on_progress},
        {.uri = "/api/name", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_name},
        {.uri = "/api/device", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_device},
        {.uri = "/api/ota", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_ota},
        {.uri = "/api/pin", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_pin},
        {.uri = "/api/relay", .method = HTTP_POST, .handler = on_relay},
        {.uri = "/api/presence", .method = HTTP_POST, .handler = on_presence},
        {.uri = "/api/room", .method = HTTP_POST, .handler = on_room},
        {.uri = "/api/ask", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_ask},
        {.uri = "/api/sd/format", .method = HTTP_POST, .handler = pin_guard, .user_ctx = on_sd_format},
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); i++) httpd_register_uri_handler(h, &routes[i]);
    ESP_LOGI(TAG, "listening on port 80 for Studio");
    return ESP_OK;
}
