// Wi-Fi station (several known networks, the strongest in range) + mDNS lookup of the model server.
#include "esp_attr.h"
#include "ready.h"
#include <string.h>
#include <ctype.h>
#include <stdlib.h>
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "nvs.h"
#include "mdns.h"
#include "lwip/ip4_addr.h"
#include "facet.h"

static const char *TAG = "net";

// ---- known networks ---------------------------------------------------------------------
// Up to MAX_KNOWN networks, newest first, kept in NVS "wifi"/"known" (an array of known_t).
// The Wi-Fi task joins the strongest one in range, tries the next when that fails, and moves
// to a clearly stronger one only while the face is idle and the signal is weak. Setup over USB
// (improv.c) and Studio (server.c, /api/wifi) add to the list; nothing ever reads a password
// back out.
#define MAX_KNOWN 8
typedef struct { char ssid[33]; char pass[65]; } known_t;
EXT_RAM_BSS_ATTR static known_t s_known[MAX_KNOWN];
static int s_nknown;
static SemaphoreHandle_t s_list;          // s_known
static SemaphoreHandle_t s_radio;         // scans and joins, one at a time
static char s_current[33];                // the network joined, "" when none

static EventGroupHandle_t s_events;
#define GOT_IP BIT0
#define KICK   BIT1                        // wake the Wi-Fi task: disconnected, or the list changed
#define FAILED BIT2                        // a join attempt ended without an address
static volatile bool s_joining;            // a join is in progress: its disconnects are expected
static volatile bool s_provisioning;       // setup over USB has the radio: the task stands back

#define ROAM_CHECK_MS 60000
#define ROAM_WEAK_DBM (-75)                // only look elsewhere below this
#define ROAM_BETTER_DB 10                  // and only for a network this much stronger

// ---- the device's name -------------------------------------------------------------------
// Set from Studio (/api/name), kept in NVS "dev"/"name". Studio, Home Assistant and the boot
// screen show it; the mDNS host name comes from it: "Kitchen" answers at kitchen-facet.local.
// Unnamed, the board is "Facet" at facet.local, as before names existed.
// Letters, digits, space and . _ ' - only (1..DEVICE_NAME_MAX): safe in JSON, a host name, the font.
// Two buffers: a rename fills the spare one, then swaps, so readers never see half a name.
static char s_names[2][DEVICE_NAME_MAX + 1];
static volatile int s_name_at = -1;        // which buffer is live; -1 = not read from NVS yet

static void apply_name(void)
{
    char host[DEVICE_NAME_MAX + 8];
    net_host(host, sizeof(host));
    const char *name = net_name();
    mdns_hostname_set(host);                // all quietly fail before mdns_init / wyoming_start
    mdns_instance_name_set(name);
    mdns_service_instance_name_set("_wyoming", "_tcp", name);
    net_announce();
}

// _facet._tcp on port 80 (the API). TXT: kind, room, the persona (id and name), caps (what it
// can do) and the API version. Lists: comma-separated; nothing here is secret.
void net_announce(void)
{
    static bool added;
    const persona_t *p = brain_persona();
    char caps[48];
    snprintf(caps, sizeof(caps), "speak,listen,screen,room%s", ready_card() ? ",sd" : "");
    mdns_txt_item_t txt[] = {
        { "kind", "face" }, { "room", dev_room() }, { "persona", p ? p->id : "" },
        { "pname", p ? p->name : "" }, { "caps", caps }, { "api", "1" },
    };
    size_t n = sizeof(txt) / sizeof(*txt);
    if (!added) {
        if (mdns_service_add(net_name(), "_facet", "_tcp", 80, txt, n) != ESP_OK) return;   // before mdns_init
        added = true;
    } else {
        mdns_service_instance_name_set("_facet", "_tcp", net_name());
        mdns_service_txt_set("_facet", "_tcp", txt, n);
    }
}

bool net_name_valid(const char *name)
{
    size_t n = strlen(name);
    if (n > DEVICE_NAME_MAX) return false;
    for (const char *c = name; *c; c++)
        if (!(isalnum((unsigned char)*c) || strchr(" ._'-", *c))) return false;
    return true;
}

const char *net_name(void)
{
    if (s_name_at < 0) {
        nvs_handle_t h;
        size_t n = sizeof(s_names[0]);
        s_names[0][0] = 0;
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_str(h, "name", s_names[0], &n) != ESP_OK || !net_name_valid(s_names[0])) s_names[0][0] = 0;
            nvs_close(h);
        }
        s_name_at = 0;
    }
    const char *n = s_names[s_name_at];
    return *n ? n : "Facet";
}

void net_host(char *out, size_t len)
{
    const char *name = net_name();
    char slug[DEVICE_NAME_MAX + 1];
    size_t k = 0;
    for (const char *c = name; *c && k < sizeof(slug) - 1; c++) {
        if (isalnum((unsigned char)*c)) slug[k++] = tolower((unsigned char)*c);
        else if (*c != '\'' && k && slug[k - 1] != '-') slug[k++] = '-';   // "Bob's" -> bobs
    }
    while (k && slug[k - 1] == '-') k--;
    slug[k] = 0;
    if (!k || !strcmp(slug, "facet")) strlcpy(out, "facet", len);
    else if (k >= 5 && !strcmp(slug + k - 5, "facet")) strlcpy(out, slug, len);   // "Kitchen Facet"
    else snprintf(out, len, "%s-facet", slug);
}

esp_err_t net_set_name(const char *name)
{
    char clean[DEVICE_NAME_MAX + 1];
    while (*name == ' ') name++;
    strlcpy(clean, name, sizeof(clean));
    for (size_t n = strlen(clean); n && clean[n - 1] == ' '; ) clean[--n] = 0;
    if (strlen(name) > DEVICE_NAME_MAX || !net_name_valid(clean)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = *clean ? nvs_set_str(h, "name", clean) : nvs_erase_key(h, "name");
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    net_name();                             // make sure the live buffer is loaded
    int spare = !s_name_at;
    strlcpy(s_names[spare], clean, sizeof(s_names[spare]));
    s_name_at = spare;
    apply_name();
    ESP_LOGI(TAG, "named \"%s\"", net_name());
    return ESP_OK;
}

static void save_known(void)
{
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "known", s_known, s_nknown * sizeof(known_t));
    nvs_commit(h);
    nvs_close(h);
}

// Puts a network first (an existing entry for it moves up, with the new password). The oldest
// falls off a full list. Caller holds s_list.
static void put_known(const char *ssid, const char *pass)
{
    int at = s_nknown;
    for (int i = 0; i < s_nknown; i++) if (!strcmp(s_known[i].ssid, ssid)) { at = i; break; }
    if (at == s_nknown && s_nknown == MAX_KNOWN) at = MAX_KNOWN - 1;   // drop the oldest
    else if (at == s_nknown) s_nknown++;
    memmove(&s_known[1], &s_known[0], at * sizeof(known_t));
    strlcpy(s_known[0].ssid, ssid, sizeof(s_known[0].ssid));
    strlcpy(s_known[0].pass, pass, sizeof(s_known[0].pass));
}

// NVS list, else the single network older firmware saved ("ssid"/"pass", moved over once),
// then the menuconfig network if it isn't there yet.
static void load_known(void)
{
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READWRITE, &h) == ESP_OK) {
        size_t n = sizeof(s_known);
        if (nvs_get_blob(h, "known", s_known, &n) == ESP_OK) s_nknown = n / sizeof(known_t);
        known_t old = {0};
        size_t sl = sizeof(old.ssid), pl = sizeof(old.pass);
        if (nvs_get_str(h, "ssid", old.ssid, &sl) == ESP_OK && old.ssid[0]) {
            nvs_get_str(h, "pass", old.pass, &pl);
            bool have = false;
            for (int i = 0; i < s_nknown; i++) have |= !strcmp(s_known[i].ssid, old.ssid);
            if (!have) put_known(old.ssid, old.pass);
            nvs_erase_key(h, "ssid");
            nvs_erase_key(h, "pass");
            nvs_commit(h);
            ESP_LOGI(TAG, "moved the saved network into the known list");
        }
        nvs_close(h);
        save_known();
    }
    if (CONFIG_FACET_WIFI_SSID[0]) {
        bool have = false;
        for (int i = 0; i < s_nknown; i++) have |= !strcmp(s_known[i].ssid, CONFIG_FACET_WIFI_SSID);
        if (!have && s_nknown < MAX_KNOWN) {
            strlcpy(s_known[s_nknown].ssid, CONFIG_FACET_WIFI_SSID, sizeof(s_known[0].ssid));
            strlcpy(s_known[s_nknown].pass, CONFIG_FACET_WIFI_PASSWORD, sizeof(s_known[0].pass));
            s_nknown++;
            save_known();                 // so it's still known after an update to a build without it
        }
    }
    ESP_LOGI(TAG, "%d known network%s", s_nknown, s_nknown == 1 ? "" : "s");
}

esp_err_t net_known_add(const char *ssid, const char *pass)
{
    if (!ssid || !*ssid || strlen(ssid) > 32 || (pass && strlen(pass) > 64)) return ESP_ERR_INVALID_ARG;
    xSemaphoreTake(s_list, portMAX_DELAY);
    put_known(ssid, pass ? pass : "");
    save_known();
    xSemaphoreGive(s_list);
    if (s_events) xEventGroupSetBits(s_events, KICK);   // offline: try it now
    return ESP_OK;
}

bool net_known_forget(const char *ssid)
{
    bool found = false;
    xSemaphoreTake(s_list, portMAX_DELAY);
    for (int i = 0; i < s_nknown; i++) {
        if (strcmp(s_known[i].ssid, ssid)) continue;
        memmove(&s_known[i], &s_known[i + 1], (s_nknown - i - 1) * sizeof(known_t));
        memset(&s_known[--s_nknown], 0, sizeof(known_t));
        found = true;
        break;
    }
    if (found) save_known();
    xSemaphoreGive(s_list);
    return found;
}

cJSON *net_wifi_json(void)
{
    cJSON *o = cJSON_CreateObject(), *list = cJSON_AddArrayToObject(o, "networks");
    xSemaphoreTake(s_list, portMAX_DELAY);
    for (int i = 0; i < s_nknown; i++) cJSON_AddItemToArray(list, cJSON_CreateString(s_known[i].ssid));
    xSemaphoreGive(s_list);
    cJSON_AddNumberToObject(o, "max", MAX_KNOWN);
    wifi_ap_record_t ap;
    if (net_connected() && esp_wifi_sta_get_ap_info(&ap) == ESP_OK) {
        cJSON_AddStringToObject(o, "current", (const char *)ap.ssid);
        cJSON_AddNumberToObject(o, "rssi", ap.rssi);
    }
    return o;
}

// Where it was last joined: tried first at start-up, on that channel, before any search (two
// searches of every channel are 5 s). Kept in NVS "wifi"/"last".
typedef struct { char ssid[33]; uint8_t channel; } last_t;
static last_t s_last;
static volatile bool s_last_changed;

// Writes it to flash, from a task with an internal stack (the Wi-Fi task's is in PSRAM).
void net_rest(bool on)
{
    static bool resting;
    if (near_on()) return;                  // it dozes already, and has to
    if (on != resting && esp_wifi_set_ps(on ? WIFI_PS_MIN_MODEM : WIFI_PS_NONE) == ESP_OK) resting = on;
}

void net_keep(void)
{
    if (!s_last_changed) return;
    s_last_changed = false;
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "last", &s_last, sizeof(s_last));
    nvs_commit(h);
    nvs_close(h);
}

static void load_last(void)
{
    nvs_handle_t h;
    size_t n = sizeof(s_last);
    if (nvs_open("wifi", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_blob(h, "last", &s_last, &n) != ESP_OK || n != sizeof(s_last)) memset(&s_last, 0, sizeof(s_last));
    s_last.ssid[32] = 0;
    nvs_close(h);
}

static void joined(const char *ssid)
{
    strlcpy(s_current, ssid, sizeof(s_current));
    ESP_LOGI(TAG, "joined %s", ssid);
    xEventGroupClearBits(s_events, KICK);
    wifi_ap_record_t ap;
    if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK || (s_last.channel == ap.primary && !strcmp(s_last.ssid, ssid))) return;
    strlcpy(s_last.ssid, ssid, sizeof(s_last.ssid));
    s_last.channel = ap.primary;
    s_last_changed = true;
}

// ---- radio ------------------------------------------------------------------------------
static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        bool had = xEventGroupGetBits(s_events) & GOT_IP;
        xEventGroupClearBits(s_events, GOT_IP);
        if (s_joining) { xEventGroupSetBits(s_events, FAILED); return; }
        if (had) ESP_LOGW(TAG, "lost %s", s_current);
        s_current[0] = 0;
        xEventGroupSetBits(s_events, KICK);
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&e->ip_info.ip));
        // Public host names (https:// servers, NTP) go through these, in order: the router's, then
        // the fallback (1.1.1.1, sdkconfig). A router that names one server twice would make a
        // failing lookup time out on it twice before the fallback, so the copy goes.
        esp_netif_dns_info_t dns[3] = {0};
        for (int i = 0; i < 3; i++) esp_netif_get_dns_info(e->esp_netif, i, &dns[i]);
        if (dns[1].ip.type == ESP_IPADDR_TYPE_V4 && dns[1].ip.u_addr.ip4.addr
            && dns[1].ip.u_addr.ip4.addr == dns[0].ip.u_addr.ip4.addr) {
            esp_netif_dns_info_t none = {0};
            none.ip.type = ESP_IPADDR_TYPE_V4;
            esp_netif_set_dns_info(e->esp_netif, ESP_NETIF_DNS_BACKUP, &none);
            dns[1] = none;
        }
        static const char *const slot[3] = { "main", "backup", "fallback" };
        for (int i = 0; i < 3; i++)
            if (dns[i].ip.type == ESP_IPADDR_TYPE_V4 && dns[i].ip.u_addr.ip4.addr)
                ESP_LOGI(TAG, "DNS %s: " IPSTR, slot[i], IP2STR(&dns[i].ip.u_addr.ip4));
        xEventGroupSetBits(s_events, GOT_IP);
    }
}

int net_scan(wifi_ap_record_t *out, int max)
{
    wifi_scan_config_t sc = { .show_hidden = false };
    uint16_t n = 0;
    xSemaphoreTake(s_radio, portMAX_DELAY);
    if (esp_wifi_scan_start(&sc, true) == ESP_OK && esp_wifi_scan_get_ap_num(&n) == ESP_OK && n) {
        if (n > max) n = max;
        if (esp_wifi_scan_get_ap_records(&n, out) != ESP_OK) n = 0;
    } else {
        esp_wifi_clear_ap_list();
        n = 0;
    }
    xSemaphoreGive(s_radio);
    // Strongest first.
    for (int i = 1; i < n; i++)
        for (int j = i; j > 0 && out[j].rssi > out[j - 1].rssi; j--) {
            wifi_ap_record_t t = out[j]; out[j] = out[j - 1]; out[j - 1] = t;
        }
    return n;
}

// One network, two attempts (the first handshake after a scan sometimes times out). Among
// several access points with this name, the strongest. Caller holds s_radio.
static bool join(const known_t *k)
{
    wifi_config_t cfg = {0};
    strlcpy((char *)cfg.sta.ssid, k->ssid, sizeof(cfg.sta.ssid));
    strlcpy((char *)cfg.sta.password, k->pass, sizeof(cfg.sta.password));
    cfg.sta.scan_method = WIFI_ALL_CHANNEL_SCAN;
    cfg.sta.sort_method = WIFI_CONNECT_AP_BY_SIGNAL;
    for (int attempt = 0; attempt < 2; attempt++) {
        s_joining = true;
        esp_wifi_disconnect();
        vTaskDelay(pdMS_TO_TICKS(200));
        xEventGroupClearBits(s_events, GOT_IP | FAILED);
        esp_wifi_set_config(WIFI_IF_STA, &cfg);
        esp_wifi_connect();
        EventBits_t b = xEventGroupWaitBits(s_events, GOT_IP | FAILED, false, false, pdMS_TO_TICKS(15000));
        s_joining = false;
        if (b & GOT_IP) {
            joined(k->ssid);
            return true;
        }
    }
    s_joining = true;                       // our own disconnect isn't a lost connection
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(100));
    s_joining = false;
    ESP_LOGW(TAG, "couldn't join %s", k->ssid);
    return false;
}

// At start-up: the last network, on its last channel first. False when it isn't there, or is weak
// by now (moved: another access point may be nearer), and then the usual search decides.
static bool join_last(void)
{
    known_t k = {0};
    xSemaphoreTake(s_list, portMAX_DELAY);
    for (int i = 0; i < s_nknown; i++) if (s_last.channel && !strcmp(s_known[i].ssid, s_last.ssid)) k = s_known[i];
    xSemaphoreGive(s_list);
    if (!k.ssid[0]) return false;
    wifi_config_t cfg = {0};
    strlcpy((char *)cfg.sta.ssid, k.ssid, sizeof(cfg.sta.ssid));
    strlcpy((char *)cfg.sta.password, k.pass, sizeof(cfg.sta.password));
    cfg.sta.scan_method = WIFI_FAST_SCAN;
    cfg.sta.channel = s_last.channel;
    xSemaphoreTake(s_radio, portMAX_DELAY);
    s_joining = true;
    xEventGroupClearBits(s_events, GOT_IP | FAILED);
    esp_wifi_set_config(WIFI_IF_STA, &cfg);
    esp_wifi_connect();
    bool ok = xEventGroupWaitBits(s_events, GOT_IP | FAILED, false, false, pdMS_TO_TICKS(6000)) & GOT_IP;
    wifi_ap_record_t ap;
    if (ok && (esp_wifi_sta_get_ap_info(&ap) != ESP_OK || ap.rssi < ROAM_WEAK_DBM)) {
        ESP_LOGI(TAG, "%s is weak here: looking around", k.ssid);
        xEventGroupClearBits(s_events, GOT_IP);
        ok = false;
    }
    s_joining = false;
    if (ok) joined(k.ssid);
    xSemaphoreGive(s_radio);
    return ok;
}

#define SCAN_MAX 24
EXT_RAM_BSS_ATTR static wifi_ap_record_t s_aps[SCAN_MAX];   // the Wi-Fi task's scans (not on its stack)

// Known networks in the last scan, strongest first; *n_seen of them were seen. The rest
// follow, newest first: they may be hidden networks, which a scan doesn't show.
static int candidates(const wifi_ap_record_t *aps, int naps, known_t *out, int *n_seen, int8_t *rssi)
{
    xSemaphoreTake(s_list, portMAX_DELAY);
    int n = 0;
    bool used[MAX_KNOWN] = {0};
    for (int a = 0; a < naps; a++)                      // aps is strongest first
        for (int i = 0; i < s_nknown; i++)
            if (!used[i] && !strcmp((const char *)aps[a].ssid, s_known[i].ssid)) {
                used[i] = true;
                if (rssi) rssi[n] = aps[a].rssi;
                out[n++] = s_known[i];
            }
    *n_seen = n;
    for (int i = 0; i < s_nknown; i++) if (!used[i]) out[n++] = s_known[i];
    xSemaphoreGive(s_list);
    return n;
}

static void connect_best(void)
{
    EXT_RAM_BSS_ATTR static known_t c[MAX_KNOWN];
    int seen, naps = net_scan(s_aps, SCAN_MAX);
    int n = candidates(s_aps, naps, c, &seen, NULL);
    if (!n) return;
    ESP_LOGI(TAG, "%d of %d known network%s in range", seen, n, n == 1 ? "" : "s");
    xSemaphoreTake(s_radio, portMAX_DELAY);
    for (int i = 0; i < n && !s_provisioning; i++) if (join(&c[i])) break;
    xSemaphoreGive(s_radio);
}

// Connected but weak, and idle: move to a known network that is clearly stronger.
static void maybe_roam(void)
{
    wifi_ap_record_t ap;
    if (ui_asleep() || face_get_state() != ST_IDLE || audio_is_playing()) return;
    if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK || ap.rssi >= ROAM_WEAK_DBM) return;
    EXT_RAM_BSS_ATTR static known_t c[MAX_KNOWN];
    EXT_RAM_BSS_ATTR static int8_t rssi[MAX_KNOWN];
    int seen, naps = net_scan(s_aps, SCAN_MAX);
    candidates(s_aps, naps, c, &seen, rssi);
    for (int i = 0; i < seen; i++) {
        if (!strcmp(c[i].ssid, (const char *)ap.ssid)) continue;
        if (rssi[i] < ap.rssi + ROAM_BETTER_DB) break;  // strongest first: none better
        ESP_LOGI(TAG, "%s is weak (%d dBm), moving to %s (%d dBm)", ap.ssid, ap.rssi, c[i].ssid, rssi[i]);
        xSemaphoreTake(s_radio, portMAX_DELAY);
        bool ok = join(&c[i]);
        xSemaphoreGive(s_radio);
        if (!ok) connect_best();
        return;
    }
}

static void wifi_task(void *arg)
{
    uint32_t backoff = 5000;
    if (!s_provisioning) join_last();
    for (;;) {
        if (s_provisioning) { xEventGroupWaitBits(s_events, KICK, true, false, pdMS_TO_TICKS(1000)); continue; }
        if (!net_connected()) {
            xEventGroupClearBits(s_events, KICK);
            connect_best();
            if (net_connected()) { backoff = 5000; continue; }
            // Nothing joined: wait (longer each time, up to a minute), or for a new network.
            xEventGroupWaitBits(s_events, KICK, true, false, s_nknown ? pdMS_TO_TICKS(backoff) : portMAX_DELAY);
            if (backoff < 60000) backoff *= 2;
            continue;
        }
        EventBits_t b = xEventGroupWaitBits(s_events, KICK, true, false, pdMS_TO_TICKS(ROAM_CHECK_MS));
        if (!(b & KICK)) maybe_roam();
    }
}

esp_err_t net_start(void)
{
    s_events = xEventGroupCreate();
    s_list = xSemaphoreCreateMutex();
    s_radio = xSemaphoreCreateMutex();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    // A radio that will not start leaves the face running offline; aborting here would
    // reboot-loop the whole device.
    esp_err_t err = esp_wifi_init(&init);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "Wi-Fi init failed: %s", esp_err_to_name(err));
        return err;
    }
    // The known list lives in our own NVS key; joins and roams needn't rewrite flash each time.
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));

    load_known();
    load_last();
    // The radio starts even without networks, so the ESP-NOW link to body nodes works with
    // no router at all (on channel 1).
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    // No power save: latency matters more than battery, and ESP-NOW frames sent to a dozing
    // radio get lost.
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_start());
#if CONFIG_FACET_LINK
    if (!s_nknown) esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
    link_start();   // after esp_wifi_start; follows whatever channel the router picks
#endif
    ESP_ERROR_CHECK(mdns_init());
    apply_name();
    xTaskCreatePinnedToCoreWithCaps(wifi_task, "wifi", 4096, NULL, 4, NULL, 0, MALLOC_CAP_SPIRAM);
    if (!s_nknown) {
        ESP_LOGW(TAG, "no Wi-Fi yet: set it up over USB from the flasher, or send networks from Studio");
        return ESP_ERR_INVALID_STATE;
    }
    return net_wait(30000) ? ESP_OK : ESP_ERR_TIMEOUT;
}

bool net_connected(void)
{
    return s_events && (xEventGroupGetBits(s_events) & GOT_IP);
}

bool net_wait(uint32_t ms)
{
    if (!s_events) return false;
    TickType_t t = ms == portMAX_DELAY ? portMAX_DELAY : pdMS_TO_TICKS(ms);
    return xEventGroupWaitBits(s_events, GOT_IP, false, true, t) & GOT_IP;
}

// Setup over USB: join this network now; once in, it's added to the known list. If it fails,
// the Wi-Fi task goes back to the best known network.
esp_err_t net_provision(const char *ssid, const char *pass)
{
    if (!s_events || !*ssid || strlen(ssid) > 32 || strlen(pass) > 64) return ESP_ERR_INVALID_STATE;
    known_t k = {0};
    strlcpy(k.ssid, ssid, sizeof(k.ssid));
    strlcpy(k.pass, pass, sizeof(k.pass));
    s_provisioning = true;
    xSemaphoreTake(s_radio, portMAX_DELAY);
    bool ok = join(&k);
    xSemaphoreGive(s_radio);
    s_provisioning = false;
    memset(&k, 0, sizeof(k));
    if (ok) {
        net_known_add(ssid, pass);
        ESP_LOGI(TAG, "new network saved");
        return ESP_OK;
    }
    xEventGroupSetBits(s_events, KICK);
    return ESP_FAIL;
}

void net_resolve_url(const char *in, char *out, size_t out_len)
{
    strlcpy(out, in, out_len);
    // https:// keeps its host name: the certificate is checked against it, never an IP.
    if (!strncmp(in, "https://", 8)) return;
    const char *host = strstr(in, "://");
    if (!host) return;
    host += 3;
    const char *end = host + strcspn(host, ":/");
    size_t hlen = end - host;
    if (hlen < 7 || strncmp(end - 6, ".local", 6) != 0) return;

    char name[64];
    size_t nlen = hlen - 6;
    if (nlen >= sizeof(name)) return;
    memcpy(name, host, nlen);
    name[nlen] = 0;

    static char cached_name[64];
    static esp_ip4_addr_t cached_ip;
    esp_ip4_addr_t ip = {0};
    if (strcmp(cached_name, name) == 0 && cached_ip.addr) {
        ip = cached_ip;
    } else if (mdns_query_a(name, 2000, &ip) == ESP_OK) {
        strlcpy(cached_name, name, sizeof(cached_name));
        cached_ip = ip;
    } else {
        ESP_LOGW(TAG, "mDNS lookup of %s.local failed", name);
        return;
    }
    snprintf(out, out_len, "%.*s" IPSTR "%s", (int)(host - in), in, IP2STR(&ip), end);
}

void http_auth(esp_http_client_handle_t h, const char *key)
{
    if (!key) return;
    while (isspace((unsigned char)*key)) key++;
    size_t n = strlen(key);
    while (n && isspace((unsigned char)key[n - 1])) n--;
    if (!n) return;
    // "Bearer " then the key, in PSRAM: keys can be long (JWTs), and callers' stacks are small.
    static const char BEARER[] = "Bearer ";
    char *buf = heap_caps_malloc(sizeof(BEARER) + n, MALLOC_CAP_SPIRAM);
    if (!buf) return;
    char *k = buf + sizeof(BEARER) - 1;
    memcpy(buf, BEARER, sizeof(BEARER) - 1);
    memcpy(k, key, n);
    k[n] = 0;
    // "Name: value": a header name (a letter, then letters, digits, dashes), colon, whitespace.
    char *colon = strchr(k, ':');
    bool named = colon && isalpha((unsigned char)k[0]) && isspace((unsigned char)colon[1]);
    for (const char *p = k; named && p < colon; p++) named = isalnum((unsigned char)*p) || *p == '-';
    const char *value = colon ? colon + 1 : "";
    while (named && isspace((unsigned char)*value)) value++;
    if (named && *value) {
        *colon = 0;
        esp_http_client_set_header(h, k, value);
    } else {
        esp_http_client_set_header(h, "Authorization", buf);
    }
    free(buf);   // esp_http_client keeps its own copy
}
