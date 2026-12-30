// Settings (NVS "sense"), what the SenseBot announces it can sense, and presence told to the tool
// server for the one Facet it belongs to (POST /presence?client=<name>&room=<room>, body
// {"event", "sensor": true, "facet": "<its Facet>"}): only that Facet hears, nobody else in the room.
//   arrived  the radar starts seeing someone (the server looks through a camera in the room to
//            greet them by name)
//   here     still someone there, once a minute
//   empty    nobody on the radar for quiet_min minutes
// With no Facet chosen it tells nobody.
// Also keeps what the dashboard draws over time: climate once a minute for 3 hours, and when the
// room was occupied (the last 32 spells).
#include <ctype.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "mdns.h"
#include "nvs.h"
#include "sensor.h"

static const char *TAG = "report";
#define HERE_EVERY_US (60 * 1000000LL)
#define HIST 180
#define SPELLS 32

static sense_settings_t s_set = { .tools = CONFIG_FACET_TOOLS_URL, .report = true, .quiet_min = 5 };
static volatile bool s_changed;
static bool s_occupied;
static int64_t s_seen_at, s_here_at, s_since;
static char s_last_event[12] = "", s_last_result[64] = "";
static int64_t s_last_report;
static bool s_arrival_owed;      // an arrival the tool server hasn't had yet (offline at the time)

static int16_t s_hist_t[HIST], s_hist_h[HIST];   // x10; INT16_MIN = no reading
static int s_hist_n, s_hist_at;
typedef struct { int64_t from, to; } spell_t;   // uptime us; to = 0 while it lasts
static spell_t s_spells[SPELLS];
static int s_nspells;

// ---- settings ---------------------------------------------------------------------------------
static void load(void)
{
    nvs_handle_t h;
    if (nvs_open("sense", NVS_READONLY, &h) != ESP_OK) return;
    size_t n = sizeof(s_set.tools);
    char t[URL_MAX_LEN + 1];
    if (nvs_get_str(h, "tools", t, &n) == ESP_OK) strlcpy(s_set.tools, t, sizeof(s_set.tools));
    n = sizeof(s_set.facet);
    char f[NAME_MAX_LEN + 1];
    if (nvs_get_str(h, "facet", f, &n) == ESP_OK && dev_text_ok(f, NAME_MAX_LEN, true)) strlcpy(s_set.facet, f, sizeof(s_set.facet));
    uint8_t v;
    if (nvs_get_u8(h, "report", &v) == ESP_OK) s_set.report = v;
    if (nvs_get_u8(h, "quiet", &v) == ESP_OK && v >= 1 && v <= 60) s_set.quiet_min = v;
    nvs_close(h);
}

void sense_settings(sense_settings_t *out) { *out = s_set; }

esp_err_t sense_apply(const cJSON *j)
{
    sense_settings_t s = s_set;
    const cJSON *v;
    if ((v = cJSON_GetObjectItem(j, "tools"))) {
        const char *u = cJSON_GetStringValue(v);
        if (!u || strlen(u) > URL_MAX_LEN || (*u && strncmp(u, "http://", 7) && strncmp(u, "https://", 8))) return ESP_ERR_INVALID_ARG;
        strlcpy(s.tools, u, sizeof(s.tools));
        for (size_t n = strlen(s.tools); n && s.tools[n - 1] == '/'; ) s.tools[--n] = 0;
    }
    bool facet_changed = false;
    if ((v = cJSON_GetObjectItem(j, "facet"))) {
        const char *f = cJSON_GetStringValue(v);
        if (!f || !dev_text_ok(f, NAME_MAX_LEN, true)) return ESP_ERR_INVALID_ARG;
        facet_changed = strcasecmp(f, s.facet) != 0;
        strlcpy(s.facet, f, sizeof(s.facet));
    }
    if ((v = cJSON_GetObjectItem(j, "report"))) { if (!cJSON_IsBool(v)) return ESP_ERR_INVALID_ARG; s.report = cJSON_IsTrue(v); }
    if ((v = cJSON_GetObjectItem(j, "quiet_min"))) {
        if (!cJSON_IsNumber(v) || v->valueint < 1 || v->valueint > 60) return ESP_ERR_INVALID_ARG;
        s.quiet_min = v->valueint;
    }
    nvs_handle_t h;
    esp_err_t err = nvs_open("sense", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    nvs_set_str(h, "tools", s.tools);
    nvs_set_str(h, "facet", s.facet);
    nvs_set_u8(h, "report", s.report);
    nvs_set_u8(h, "quiet", s.quiet_min);
    err = nvs_commit(h);
    nvs_close(h);
    s_set = s;
    if (facet_changed) {
        sense_changed();                  // announced
        link_forget();                    // pair again, with the new one
        if (s_occupied) s_arrival_owed = true;   // and tell it someone's here
    }
    return err;
}

void sense_caps(char *out, size_t len)
{
    out[0] = 0;
    const char *names[] = { "climate", "presence", "distance", "location" };
    bool on[] = { dht_ok(), radar_ok(), tof_ok(), gps_ok() };
    for (int i = 0; i < 4; i++) {
        if (!on[i]) continue;
        if (out[0]) strlcat(out, ",", len);
        strlcat(out, names[i], len);
    }
}

void sense_changed(void) { s_changed = true; }

// ---- telling the tool server --------------------------------------------------------------------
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

void tools_base(char *out, size_t len)
{
    resolve_local(s_set.tools, out, len);
    size_t n = strlen(out);
    while (n && out[n - 1] == '/') out[--n] = 0;
}

static bool report(const char *event)
{
    strlcpy(s_last_event, event, sizeof(s_last_event));
    s_last_report = esp_timer_get_time();
    if (usb_owned()) { s_arrival_owed = false; strlcpy(s_last_result, "the piFacet it's plugged into tells", sizeof(s_last_result)); return true; }
    if (!s_set.report) { strlcpy(s_last_result, "reporting is off", sizeof(s_last_result)); return true; }
    if (!s_set.facet[0]) { strlcpy(s_last_result, "no Facet chosen", sizeof(s_last_result)); return true; }
    if (!s_set.tools[0]) { strlcpy(s_last_result, "no tool server set", sizeof(s_last_result)); return false; }
    if (!net_connected()) {
        strlcpy(s_last_result, "offline", sizeof(s_last_result));
        if (!strcmp(event, "arrived")) s_arrival_owed = true;
        return false;
    }
    char base[URL_MAX_LEN + 1], client[3 * NAME_MAX_LEN + 1], room[3 * NAME_MAX_LEN + 1], url[URL_MAX_LEN + 220];
    resolve_local(s_set.tools, base, sizeof(base));
    url_encode(client, sizeof(client), dev_name());
    url_encode(room, sizeof(room), dev_room());
    snprintf(url, sizeof(url), "%s/presence?client=%s&room=%s", base, client, room);
    char body[64 + NAME_MAX_LEN];
    snprintf(body, sizeof(body), "{\"event\":\"%s\",\"sensor\":true,\"facet\":\"%s\"}", event, s_set.facet);
    esp_http_client_config_t c = { .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 20000 };
    esp_http_client_handle_t h = esp_http_client_init(&c);
    if (!h) return false;
    esp_http_client_set_header(h, "Content-Type", "application/json");
    esp_http_client_set_post_field(h, body, strlen(body));
    esp_err_t err = esp_http_client_perform(h);
    if (err == ESP_OK) {
        int code = esp_http_client_get_status_code(h);
        snprintf(s_last_result, sizeof(s_last_result), code == 200 ? "sent" : "tool server answered %d", code);
    } else {
        strlcpy(s_last_result, "couldn't reach the tool server", sizeof(s_last_result));
    }
    esp_http_client_cleanup(h);
    if (!strcmp(event, "arrived")) s_arrival_owed = strcmp(s_last_result, "sent") != 0;
    ESP_LOGI(TAG, "presence: %s -> %s", event, s_last_result);
    return !strcmp(s_last_result, "sent");
}

// Arrived / empty: the tool server first; ESP-NOW straight to its board when that fails.
static void tell(const char *event)
{
    if (report(event)) return;
    char j[96];
    snprintf(j, sizeof(j), "{\"presence\":\"%s\",\"room\":\"%s\"}", event, dev_room());
    if (link_event(j)) {
        strlcat(s_last_result, "; sent over ESP-NOW", sizeof(s_last_result));
        if (!strcmp(event, "arrived")) s_arrival_owed = false;   // the Facet knows
        ESP_LOGI(TAG, "presence: %s -> over ESP-NOW", event);
    }
}

// ---- the watch ----------------------------------------------------------------------------------
static void spell_start(int64_t now)
{
    if (s_nspells == SPELLS) { memmove(s_spells, s_spells + 1, (SPELLS - 1) * sizeof(spell_t)); s_nspells--; }
    s_spells[s_nspells++] = (spell_t){ now, 0 };
}

static void sample_climate(void)
{
    float c, rh;
    int age;
    bool ok = dht_get(&c, &rh, &age) && age < 120;
    s_hist_t[s_hist_at] = ok ? (int16_t)lroundf(c * 10) : INT16_MIN;
    s_hist_h[s_hist_at] = ok ? (int16_t)lroundf(rh * 10) : INT16_MIN;
    s_hist_at = (s_hist_at + 1) % HIST;
    if (s_hist_n < HIST) s_hist_n++;
}

static void report_task(void *arg)
{
    int64_t next_sample = esp_timer_get_time() + 20 * 1000000LL;   // first one once the DHT has read
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        int64_t now = esp_timer_get_time();
        if (s_changed) { s_changed = false; net_announce(); }
        if (now >= next_sample) { sample_climate(); next_sample = now + 60 * 1000000LL; }
        if (!radar_ok()) continue;
        bool present = radar_present();
        if (present) s_seen_at = now;
        if (present && !s_occupied) {
            s_occupied = true;
            s_since = s_here_at = now;
            spell_start(now);
            tell("arrived");
        } else if (s_occupied && s_arrival_owed && net_connected() && now - s_last_report > 15 * 1000000LL) {
            s_here_at = now;
            report("arrived");                       // the one it missed (offline at the time)
        } else if (present && now - s_here_at > HERE_EVERY_US) {
            s_here_at = now;
            report("here");
        } else if (!present && s_occupied && now - s_seen_at > s_set.quiet_min * 60 * 1000000LL) {
            s_occupied = false;
            s_arrival_owed = false;
            s_since = now;
            if (s_nspells) s_spells[s_nspells - 1].to = s_seen_at;
            tell("empty");
        }
    }
}

void report_start(void)
{
    load();
    xTaskCreate(report_task, "report", 4608, NULL, 4, NULL);
}

cJSON *sense_json(void)
{
    int64_t now = esp_timer_get_time();
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "tools", s_set.tools);
    cJSON_AddStringToObject(o, "facet", s_set.facet);
    cJSON_AddBoolToObject(o, "report", s_set.report);
    cJSON_AddNumberToObject(o, "quiet_min", s_set.quiet_min);
    cJSON_AddBoolToObject(o, "occupied", s_occupied);
    cJSON_AddNumberToObject(o, "since_s", s_since ? (double)((now - s_since) / 1000000) : -1);
    cJSON_AddNumberToObject(o, "seen_s", s_seen_at ? (double)((now - s_seen_at) / 1000000) : -1);
    cJSON_AddStringToObject(o, "last_event", s_last_event);
    cJSON_AddStringToObject(o, "last_result", s_last_result);
    cJSON_AddNumberToObject(o, "last_report_s", s_last_report ? (double)((now - s_last_report) / 1000000) : -1);
    return o;
}

// The history: climate oldest first (one a minute, null = no reading), and occupied spells as
// [seconds ago it started, seconds ago it ended (0 = still)].
cJSON *history_json(void)
{
    int64_t now = esp_timer_get_time();
    cJSON *o = cJSON_CreateObject();
    cJSON *t = cJSON_AddArrayToObject(o, "temp_c"), *h = cJSON_AddArrayToObject(o, "humidity");
    for (int i = 0; i < s_hist_n; i++) {
        int k = (s_hist_at - s_hist_n + i + HIST) % HIST;
        cJSON_AddItemToArray(t, s_hist_t[k] == INT16_MIN ? cJSON_CreateNull() : cJSON_CreateNumber(s_hist_t[k] / 10.0));
        cJSON_AddItemToArray(h, s_hist_h[k] == INT16_MIN ? cJSON_CreateNull() : cJSON_CreateNumber(s_hist_h[k] / 10.0));
    }
    cJSON_AddNumberToObject(o, "every_s", 60);
    cJSON *sp = cJSON_AddArrayToObject(o, "occupied");
    for (int i = 0; i < s_nspells; i++) {
        int pair[2] = { (int)((now - s_spells[i].from) / 1000000), s_spells[i].to ? (int)((now - s_spells[i].to) / 1000000) : 0 };
        cJSON_AddItemToArray(sp, cJSON_CreateIntArray(pair, 2));
    }
    cJSON_AddNumberToObject(o, "uptime_s", (double)(now / 1000000));
    return o;
}
