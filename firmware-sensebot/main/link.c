// Facet link (ESP-NOW), node side, as a "senses" node: the face hears from the SenseBot directly,
// without the tool server. Protocol: ../../firmware/common/facet_link.h.
//
// Unlike the firmware-node template, the SenseBot is on Wi-Fi, so it can't sweep channels to
// find the face: the radio stays on its router's channel. It hears a face that's on the same
// channel (the same network, as a rule), and pairs only with the Facet it belongs to (the setting
// "facet", e.g. "PDQ-88B-1"). A board's beacon carries its hostname ("pdq-88b-1-facet",
// cut to 15 characters), not its Facet name, so the SenseBot looks its Facet up over mDNS (_facet._tcp instance -> hostname) and matches the
// beacon against either. The pairing is kept in NVS "link". It says hello
// every 2 s, and sends events:
//   {"presence":"arrived"|"empty","room":"office"}        when the tool server couldn't be told
//   {"t":23.5,"rh":51.7,"here":true,"mm":1180}            every 10 s while there's no Wi-Fi
// ESP-NOW is the fallback: with Wi-Fi up, presence goes through the tool server (which reaches an
// app too, and greets by name). With no Wi-Fi for 45 s, it sweeps the channels for its board, as
// the firmware-node template does, and Wi-Fi then retries every 5 minutes (net.c).
#include <ctype.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "mdns.h"
#include "nvs.h"
#include "facet_link.h"
#include "sensor.h"

static const char *TAG = "link";
static const uint8_t BROADCAST[6] = {0xff, 0xff, 0xff, 0xff, 0xff, 0xff};
#define HELLO_MS   2000
#define STATE_MS   10000

typedef struct { uint8_t mac[6]; int len; uint8_t data[250]; } rx_t;

static QueueHandle_t s_rx;
static uint16_t s_seq;
static uint8_t s_face[6];
static char s_face_name[LINK_NAME_LEN + 1];
static int64_t s_face_seen_us;
static uint32_t s_sent, s_cmds;
static volatile bool s_forget;
static bool s_up;

// "Facet Desk" and "facet-desk" are the same name: letters and digits only, any case.
static void squash(char *out, size_t len, const char *in)
{
    size_t k = 0;
    for (; *in && k + 1 < len; in++) if (isalnum((unsigned char)*in)) out[k++] = tolower((unsigned char)*in);
    out[k] = 0;
}

static char s_facet_host[64];       // our Facet's mDNS hostname, as last looked up (kept in NVS)
static char s_host_for[NAME_MAX_LEN + 1];

static void save_host(void)
{
    nvs_handle_t h;
    if (nvs_open("link", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_str(h, "host", s_facet_host);
    nvs_set_str(h, "for", s_host_for);
    nvs_commit(h);
    nvs_close(h);
}

// The hostname we know for the Facet we're set to now ("" if none, or it was for another one).
static const char *known_host(void)
{
    sense_settings_t s;
    sense_settings(&s);
    return s.facet[0] && !strcasecmp(s_host_for, s.facet) ? s_facet_host : "";
}

const char *link_facet_host(void) { return known_host(); }

bool link_name_is_facet(const char *name)
{
    sense_settings_t s;
    sense_settings(&s);
    char a[LINK_NAME_LEN + NAME_MAX_LEN + 2], b[NAME_MAX_LEN + 2], c[sizeof(s_facet_host)];
    squash(a, sizeof(a), name);
    squash(b, sizeof(b), s.facet);
    squash(c, sizeof(c), known_host());
    if (b[0] && a[0] && (!strcmp(a, b) || (c[0] && !strcmp(a, c)))) return true;
    // A beacon has room for only the start of a long hostname: compare that much.
    char cut[LINK_NAME_LEN];
    strlcpy(cut, known_host(), sizeof(cut));
    squash(c, sizeof(c), cut);
    return b[0] && strlen(name) == LINK_NAME_LEN - 1 && c[0] && !strcmp(a, c);
}

static const char *txt_of(const mdns_result_t *r, const char *key)
{
    for (size_t i = 0; i < r->txt_count; i++)
        if (r->txt[i].key && !strcmp(r->txt[i].key, key)) return r->txt[i].value ? r->txt[i].value : "";
    return "";
}

// Our Facet's hostname, from its _facet._tcp announcement. Set to an EyeBot (one enclosure), it's
// the board that EyeBot belongs to (its "facet" TXT record).
static void look_up_facet(void)
{
    sense_settings_t s;
    sense_settings(&s);
    if (!s.facet[0] || !net_connected()) return;
    mdns_result_t *res = NULL;
    if (mdns_query_ptr("_facet", "_tcp", 2000, 20, &res) != ESP_OK) return;
    char want[NAME_MAX_LEN + 2], got[96];
    squash(want, sizeof(want), s.facet);
    for (int hop = 0; hop < 2; hop++) {
        const mdns_result_t *r = res;
        for (; r; r = r->next) {
            if (!r->instance_name) continue;
            squash(got, sizeof(got), r->instance_name);
            if (!strcmp(got, want)) break;
        }
        if (!r || strcmp(txt_of(r, "kind"), "camera") || !*txt_of(r, "facet")) break;
        squash(want, sizeof(want), txt_of(r, "facet"));   // an EyeBot: on to its Facet
    }
    for (mdns_result_t *r = res; r; r = r->next) {
        if (!r->instance_name || !r->hostname) continue;
        squash(got, sizeof(got), r->instance_name);
        if (strcmp(got, want)) continue;
        bool changed = strcmp(s_facet_host, r->hostname) || strcasecmp(s_host_for, s.facet);
        strlcpy(s_facet_host, r->hostname, sizeof(s_facet_host));
        strlcpy(s_host_for, s.facet, sizeof(s_host_for));
        if (changed) { ESP_LOGI(TAG, "%s is %s.local", s.facet, r->hostname); save_host(); }
        break;
    }
    mdns_query_results_free(res);
}

static bool paired(void) { static const uint8_t zero[6]; return memcmp(s_face, zero, 6) != 0; }
static bool face_here(void) { return paired() && s_face_seen_us && esp_timer_get_time() - s_face_seen_us < LINK_LOST_MS * 1000LL; }

static esp_err_t send_frame(const uint8_t *mac, uint8_t type, const void *payload, size_t len)
{
    if (len > LINK_MAX_JSON) return ESP_ERR_INVALID_SIZE;
    uint8_t buf[sizeof(link_hdr_t) + LINK_MAX_JSON];
    uint8_t ch = 0; wifi_second_chan_t sec;
    esp_wifi_get_channel(&ch, &sec);
    link_hdr_t *h = (link_hdr_t *)buf;
    *h = (link_hdr_t){ .magic = LINK_MAGIC, .version = LINK_VERSION, .type = type, .role = LINK_ROLE_SENSES,
                       .seq = s_seq++, .channel = ch, .len = (uint8_t)len };
    if (len) memcpy(buf + sizeof(*h), payload, len);
    return esp_now_send(mac, buf, sizeof(*h) + len);
}

bool link_event(const char *json)
{
    if (!s_up || !face_here() || send_frame(s_face, LINK_EVENT, json, strlen(json)) != ESP_OK) return false;
    s_sent++;
    return true;
}

bool link_holding(void) { return s_up && !net_connected() && face_here(); }

static void on_recv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
    if (len > (int)sizeof(((rx_t *)0)->data)) return;
    rx_t rx = { .len = len };
    memcpy(rx.mac, info->src_addr, 6);
    memcpy(rx.data, data, len);
    xQueueSend(s_rx, &rx, 0);
}

static void save_face(const uint8_t *mac)
{
    memcpy(s_face, mac, 6);
    nvs_handle_t h;
    if (nvs_open("link", NVS_READWRITE, &h) == ESP_OK) {
        if (mac[0] | mac[1] | mac[2] | mac[3] | mac[4] | mac[5]) nvs_set_blob(h, "face", mac, 6); else nvs_erase_key(h, "face");
        nvs_commit(h);
        nvs_close(h);
    }
    if (paired()) {
        esp_now_peer_info_t peer = { .channel = 0, .ifidx = WIFI_IF_STA };
        memcpy(peer.peer_addr, s_face, 6);
        if (!esp_now_is_peer_exist(s_face)) esp_now_add_peer(&peer);
        ESP_LOGI(TAG, "paired with face " MACSTR, MAC2STR(mac));
    }
}

static void handle(const rx_t *rx)
{
    int plen = link_check(rx->data, rx->len);
    if (plen < 0) return;
    const link_hdr_t *h = (const link_hdr_t *)rx->data;
    if (h->type == LINK_BEACON) {
        char name[LINK_NAME_LEN + 1] = "";
        if (plen >= (int)sizeof(link_beacon_t)) {
            memcpy(name, ((const link_beacon_t *)(rx->data + sizeof(*h)))->name, LINK_NAME_LEN);
            name[LINK_NAME_LEN] = 0;
        }
        bool ours = link_name_is_facet(name);
        bool from_paired = paired() && !memcmp(rx->mac, s_face, 6);
        // Before its hostname is known (offline since it was set), the paired board is trusted.
        if (from_paired && !ours && !known_host()[0]) ours = true;
        if (from_paired && !ours) { s_forget = true; return; }   // set to another Facet now
        if (!ours) return;                                    // somebody else's face
        if (!paired() || memcmp(rx->mac, s_face, 6)) save_face(rx->mac);
        if (!face_here()) ESP_LOGI(TAG, "%s is here", name);
        s_face_seen_us = esp_timer_get_time();
        strlcpy(s_face_name, name, sizeof(s_face_name));
        return;
    }
    if (!paired() || memcmp(rx->mac, s_face, 6)) return;     // a neighbor's face, or another node
    if (h->type == LINK_CMD && (h->role == LINK_ROLE_ANY || h->role == LINK_ROLE_SENSES)) {
        s_cmds++;   // the face's broadcasts (state, persona) need nothing from a sensor
    }
}

static void state_event(void)
{
    char j[LINK_MAX_JSON + 1];
    int n = snprintf(j, sizeof(j), "{");
    float c, rh;
    int age;
    if (dht_get(&c, &rh, &age)) n += snprintf(j + n, sizeof(j) - n, "\"t\":%.1f,\"rh\":%.1f,", c, rh);
    if (radar_ok()) n += snprintf(j + n, sizeof(j) - n, "\"here\":%s,", radar_present() ? "true" : "false");
    cJSON *d = tof_json();
    const cJSON *mm = cJSON_GetObjectItem(d, "mm");
    if (cJSON_IsNumber(mm)) n += snprintf(j + n, sizeof(j) - n, "\"mm\":%d,", mm->valueint);
    cJSON_Delete(d);
    if (n > 1) j[n - 1] = '}'; else strlcpy(j, "{}", sizeof(j));
    link_event(j);
}

// No Wi-Fi: PROBE on each channel 1..13 and listen briefly (a face answers a PROBE with a beacon
// at once), stopping where our Facet answers. Skipped while Wi-Fi is scanning or joining.
static void sweep(void)
{
    if (!net_radio_try()) return;
    for (uint8_t ch = 1; ch <= 13 && !face_here() && !net_connected(); ch++) {
        if (esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE) != ESP_OK) break;
        send_frame(BROADCAST, LINK_PROBE, NULL, 0);
        int64_t until = esp_timer_get_time() + LINK_PROBE_WAIT_MS * 1000LL;
        rx_t rx;
        while (esp_timer_get_time() < until)
            if (xQueueReceive(s_rx, &rx, pdMS_TO_TICKS(10)) == pdTRUE) handle(&rx);
        if (face_here()) ESP_LOGI(TAG, "no Wi-Fi: found our Facet on channel %d", ch);
    }
    net_radio_release();
}

static void link_task(void *arg)
{
    int64_t next_hello = 0, next_state = 0, next_lookup = 0, offline_since = 0, next_sweep = 0;
    rx_t rx;
    for (;;) {
        int64_t t = esp_timer_get_time();
        if (net_connected() || net_radio_off()) offline_since = 0;
        else if (!offline_since) offline_since = t;
        sense_settings_t set;
        sense_settings(&set);
        if (offline_since && t - offline_since > 45000000LL && set.facet[0] && !face_here() && t >= next_sweep) {
            sweep();
            next_sweep = esp_timer_get_time() + 5000000LL;
        }
        if (t >= next_lookup && net_connected()) {
            look_up_facet();
            next_lookup = t + (face_here() ? 300 : 30) * 1000000LL;   // often until it's found
        }
        if (xQueueReceive(s_rx, &rx, pdMS_TO_TICKS(100)) == pdTRUE) handle(&rx);
        if (s_forget) {
            s_forget = false;
            if (paired() && esp_now_is_peer_exist(s_face)) esp_now_del_peer(s_face);
            static const uint8_t zero[6];
            save_face(zero);
            s_face_seen_us = 0;
            s_face_name[0] = 0;
            next_lookup = 0;
            ESP_LOGW(TAG, "forgot the paired face; listening for ours");
        }
        int64_t now = esp_timer_get_time();
        if (face_here() && now >= next_hello) {
            link_hello_t hello = { .fw_major = 1, .fw_minor = 0 };
            strlcpy(hello.name, "sensebot", sizeof(hello.name));
            send_frame(s_face, LINK_HELLO, &hello, sizeof(hello));
            next_hello = now + HELLO_MS * 1000LL;
        }
        if (face_here() && !net_connected() && now >= next_state) { state_event(); next_state = now + STATE_MS * 1000LL; }
    }
}

void link_start(void)
{
    nvs_handle_t h;
    size_t n = 6;
    if (nvs_open("link", NVS_READONLY, &h) == ESP_OK) {
        nvs_get_blob(h, "face", s_face, &n);
        size_t hn = sizeof(s_facet_host), fn = sizeof(s_host_for);
        if (nvs_get_str(h, "host", s_facet_host, &hn) != ESP_OK) s_facet_host[0] = 0;
        if (nvs_get_str(h, "for", s_host_for, &fn) != ESP_OK) s_host_for[0] = 0;
        nvs_close(h);
    }
    s_rx = xQueueCreate(12, sizeof(rx_t));
    if (esp_now_init() != ESP_OK) { ESP_LOGW(TAG, "no ESP-NOW"); return; }
    esp_now_register_recv_cb(on_recv);
    esp_now_peer_info_t bcast = { .channel = 0, .ifidx = WIFI_IF_STA };
    memcpy(bcast.peer_addr, BROADCAST, 6);
    esp_now_add_peer(&bcast);
    if (paired()) {
        esp_now_peer_info_t peer = { .channel = 0, .ifidx = WIFI_IF_STA };
        memcpy(peer.peer_addr, s_face, 6);
        esp_now_add_peer(&peer);
    }
    s_up = true;
    xTaskCreate(link_task, "link", 3072, NULL, 4, NULL);
    ESP_LOGI(TAG, "ESP-NOW as a senses node, %s", paired() ? "paired" : "listening for its Facet");
}

void link_forget(void) { s_forget = true; }

cJSON *link_json(void)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "up", s_up);
    cJSON_AddBoolToObject(o, "paired", paired());
    if (paired()) {
        char mac[18];
        snprintf(mac, sizeof(mac), MACSTR, MAC2STR(s_face));
        cJSON_AddStringToObject(o, "face", mac);
    }
    cJSON_AddBoolToObject(o, "here", face_here());
    cJSON_AddStringToObject(o, "face_name", s_face_name);
    uint8_t ch = 0; wifi_second_chan_t sec;
    esp_wifi_get_channel(&ch, &sec);
    cJSON_AddNumberToObject(o, "channel", ch);
    cJSON_AddNumberToObject(o, "seen_s", s_face_seen_us ? (double)((esp_timer_get_time() - s_face_seen_us) / 1000000) : -1);
    cJSON_AddNumberToObject(o, "sent", s_sent);
    return o;
}
