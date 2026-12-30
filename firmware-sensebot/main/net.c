// Wi-Fi station (up to 8 known networks, the strongest in range), the device's name/room/PIN
// in NVS, and mDNS: sensebot-xxxx.local, plus _facet._tcp (kind=sensor, caps = what it senses) so
// the tool server finds it (room_climate reads every device with "climate"), and _http._tcp.
#include <ctype.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/semphr.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "mdns.h"
#include "nvs.h"
#include "sensor.h"

static const char *TAG = "net";

#define MAX_KNOWN 8
typedef struct { char ssid[33]; char pass[65]; } known_t;
static known_t s_known[MAX_KNOWN];
static int s_nknown;
static SemaphoreHandle_t s_list, s_radio;
static EventGroupHandle_t s_ev;
#define GOT_IP BIT0
#define KICK   BIT1
#define FAILED BIT2
static volatile bool s_joining, s_provisioning;
static volatile bool s_want_off, s_off;      // the radio: asked for, and as it is
static bool s_added;                         // our mDNS services
static char s_current[33];
static esp_netif_t *s_sta;

// ---- name, room, description, PIN (NVS "dev") ------------------------------------------------
static char s_name[NAME_MAX_LEN + 1], s_room[NAME_MAX_LEN + 1], s_desc[DESC_MAX_LEN + 1], s_pin[PIN_MAX + 1];
static char s_default_name[16], s_default_host[16];

bool dev_text_ok(const char *s, size_t max, bool name)
{
    if (strlen(s) > max) return false;
    for (const char *c = s; *c; c++) {
        if (name ? !(isalnum((unsigned char)*c) || strchr(" ._'-", *c)) : (*c < 0x20 || *c > 0x7e)) return false;
    }
    return true;
}

static void nvs_str(nvs_handle_t h, const char *key, char *out, size_t len)
{
    size_t n = len;
    if (nvs_get_str(h, key, out, &n) != ESP_OK) out[0] = 0;
}

static void load_dev(void)
{
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(s_default_name, sizeof(s_default_name), "SenseBot %02X%02X", mac[4], mac[5]);
    snprintf(s_default_host, sizeof(s_default_host), "sensebot-%02x%02x", mac[4], mac[5]);
    nvs_handle_t h;
    if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
        nvs_str(h, "name", s_name, sizeof(s_name));
        nvs_str(h, "room", s_room, sizeof(s_room));
        nvs_str(h, "desc", s_desc, sizeof(s_desc));
        nvs_str(h, "pin", s_pin, sizeof(s_pin));
        nvs_close(h);
    }
    if (!dev_text_ok(s_name, NAME_MAX_LEN, true)) s_name[0] = 0;
    if (!dev_text_ok(s_room, NAME_MAX_LEN, true)) s_room[0] = 0;
    if (!dev_text_ok(s_desc, DESC_MAX_LEN, false)) s_desc[0] = 0;
}

const char *dev_name(void) { return s_name[0] ? s_name : s_default_name; }
const char *dev_room(void) { return s_room; }
const char *dev_desc(void) { return s_desc; }
const char *dev_pin(void) { return s_pin; }

void dev_host(char *out, size_t len)
{
    if (!s_name[0]) { strlcpy(out, s_default_host, len); return; }
    char slug[NAME_MAX_LEN + 1];
    size_t k = 0;
    for (const char *c = s_name; *c && k < sizeof(slug) - 1; c++) {
        if (isalnum((unsigned char)*c)) slug[k++] = tolower((unsigned char)*c);
        else if (*c != '\'' && k && slug[k - 1] != '-') slug[k++] = '-';
    }
    while (k && slug[k - 1] == '-') k--;
    slug[k] = 0;
    if (!k) strlcpy(out, s_default_host, len);
    else if (strstr(slug, "sensebot")) strlcpy(out, slug, len);   // "SenseBot D898" -> sensebot-d898
    else snprintf(out, len, "%s-sensebot", slug);
}

static void trimmed(char *dst, size_t len, const char *src)
{
    while (*src == ' ') src++;
    strlcpy(dst, src, len);
    for (size_t n = strlen(dst); n && dst[n - 1] == ' '; ) dst[--n] = 0;
}

esp_err_t dev_set(const char *name, const char *room, const char *desc)
{
    char n[NAME_MAX_LEN + 1], r[NAME_MAX_LEN + 1], d[DESC_MAX_LEN + 1];
    if (name && (strlen(name) > NAME_MAX_LEN || !dev_text_ok(name, NAME_MAX_LEN, true))) return ESP_ERR_INVALID_ARG;
    if (room && (strlen(room) > NAME_MAX_LEN || !dev_text_ok(room, NAME_MAX_LEN, true))) return ESP_ERR_INVALID_ARG;
    if (desc && (strlen(desc) > DESC_MAX_LEN || !dev_text_ok(desc, DESC_MAX_LEN, false))) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    if (name) { trimmed(n, sizeof(n), name); strlcpy(s_name, n, sizeof(s_name)); nvs_set_str(h, "name", n); }
    if (room) { trimmed(r, sizeof(r), room); strlcpy(s_room, r, sizeof(s_room)); nvs_set_str(h, "room", r); }
    if (desc) { trimmed(d, sizeof(d), desc); strlcpy(s_desc, d, sizeof(s_desc)); nvs_set_str(h, "desc", d); }
    err = nvs_commit(h);
    nvs_close(h);
    char host[NAME_MAX_LEN + 8];
    dev_host(host, sizeof(host));
    mdns_hostname_set(host);
    mdns_instance_name_set(dev_name());
    net_announce();
    ESP_LOGI(TAG, "\"%s\" in \"%s\" (%s.local)", dev_name(), s_room, host);
    return err;
}

esp_err_t dev_set_pin(const char *pin)
{
    size_t n = strlen(pin);
    if (n && (n < PIN_MIN || n > PIN_MAX)) return ESP_ERR_INVALID_ARG;
    for (size_t i = 0; i < n; i++) if (!isdigit((unsigned char)pin[i])) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = n ? nvs_set_str(h, "pin", pin) : nvs_erase_key(h, "pin");
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err == ESP_OK) strlcpy(s_pin, pin, sizeof(s_pin));
    ESP_LOGI(TAG, "PIN %s", n ? "set" : "cleared");
    return err;
}

// _facet._tcp TXT: kind, room, caps (only the sensors that are working), desc, api.
void net_announce(void)
{
    if (s_off) return;                       // again when the radio's back
    char caps[64];
    sense_caps(caps, sizeof(caps));
    static sense_settings_t ss;   // the TXT values point into it
    sense_settings(&ss);
    mdns_txt_item_t txt[] = {
        { "kind", "sensor" }, { "room", s_room }, { "caps", caps }, { "desc", s_desc }, { "api", "1" },
        { "facet", ss.facet },    // whom it belongs to: a Facet, or the EyeBot it shares an enclosure with
    };
    size_t n = sizeof(txt) / sizeof(*txt);
    if (!s_added) {
        if (mdns_service_add(dev_name(), "_facet", "_tcp", 80, txt, n) != ESP_OK) return;
        mdns_service_add(dev_name(), "_http", "_tcp", 80, NULL, 0);
        s_added = true;
    } else {
        mdns_service_instance_name_set("_facet", "_tcp", dev_name());
        mdns_service_instance_name_set("_http", "_tcp", dev_name());
        mdns_service_txt_set("_facet", "_tcp", txt, n);
    }
}

// ---- known networks (NVS "wifi"/"known") ------------------------------------------------------
static void save_known(void)
{
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "known", s_known, s_nknown * sizeof(known_t));
    nvs_commit(h);
    nvs_close(h);
}

// Newest first; an existing entry moves up with the new password; the oldest falls off.
static void put_known(const char *ssid, const char *pass)
{
    int at = s_nknown;
    for (int i = 0; i < s_nknown; i++) if (!strcmp(s_known[i].ssid, ssid)) { at = i; break; }
    if (at == s_nknown && s_nknown == MAX_KNOWN) at = MAX_KNOWN - 1;
    else if (at == s_nknown) s_nknown++;
    memmove(&s_known[1], &s_known[0], at * sizeof(known_t));
    strlcpy(s_known[0].ssid, ssid, sizeof(s_known[0].ssid));
    strlcpy(s_known[0].pass, pass, sizeof(s_known[0].pass));
}

static void load_known(void)
{
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READONLY, &h) == ESP_OK) {
        size_t n = sizeof(s_known);
        if (nvs_get_blob(h, "known", s_known, &n) == ESP_OK) s_nknown = n / sizeof(known_t);
        nvs_close(h);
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
    xEventGroupSetBits(s_ev, KICK);
    return ESP_OK;
}

bool net_known_forget(const char *ssid)
{
    bool found = false;
    xSemaphoreTake(s_list, portMAX_DELAY);
    for (int i = 0; i < s_nknown && !found; i++) {
        if (strcmp(s_known[i].ssid, ssid)) continue;
        memmove(&s_known[i], &s_known[i + 1], (s_nknown - i - 1) * sizeof(known_t));
        memset(&s_known[--s_nknown], 0, sizeof(known_t));
        found = true;
    }
    if (found) save_known();
    xSemaphoreGive(s_list);
    return found;
}

bool net_connected(void) { return s_ev && (xEventGroupGetBits(s_ev) & GOT_IP); }

void net_ip(char *out, size_t len)
{
    esp_netif_ip_info_t ip;
    out[0] = 0;
    if (net_connected() && s_sta && esp_netif_get_ip_info(s_sta, &ip) == ESP_OK && ip.ip.addr)
        snprintf(out, len, IPSTR, IP2STR(&ip.ip));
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
    char ip[16];
    net_ip(ip, sizeof(ip));
    cJSON_AddStringToObject(o, "ip", ip);
    return o;
}

// ---- radio ------------------------------------------------------------------------------------
static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        bool had = xEventGroupGetBits(s_ev) & GOT_IP;
        xEventGroupClearBits(s_ev, GOT_IP);
        if (s_joining) { xEventGroupSetBits(s_ev, FAILED); return; }
        if (had) ESP_LOGW(TAG, "lost %s", s_current);
        s_current[0] = 0;
        xEventGroupSetBits(s_ev, KICK);
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&e->ip_info.ip));
        xEventGroupSetBits(s_ev, GOT_IP);
    }
}

static int scan_locked(wifi_ap_record_t *out, int max)
{
    wifi_scan_config_t sc = { .show_hidden = false };
    uint16_t n = 0;
    if (esp_wifi_scan_start(&sc, true) == ESP_OK && esp_wifi_scan_get_ap_num(&n) == ESP_OK && n) {
        if (n > max) n = max;
        if (esp_wifi_scan_get_ap_records(&n, out) != ESP_OK) n = 0;
    } else {
        esp_wifi_clear_ap_list();
        n = 0;
    }
    for (int i = 1; i < n; i++)
        for (int j = i; j > 0 && out[j].rssi > out[j - 1].rssi; j--) {
            wifi_ap_record_t t = out[j]; out[j] = out[j - 1]; out[j - 1] = t;
        }
    return n;
}

int net_scan(wifi_ap_record_t *out, int max)
{
    xSemaphoreTake(s_radio, portMAX_DELAY);
    int n = scan_locked(out, max);
    xSemaphoreGive(s_radio);
    return n;
}

// One network, two attempts. Caller holds s_radio.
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
        xEventGroupClearBits(s_ev, GOT_IP | FAILED);
        esp_wifi_set_config(WIFI_IF_STA, &cfg);
        esp_wifi_connect();
        EventBits_t b = xEventGroupWaitBits(s_ev, GOT_IP | FAILED, false, false, pdMS_TO_TICKS(15000));
        s_joining = false;
        if (b & GOT_IP) {
            strlcpy(s_current, k->ssid, sizeof(s_current));
            ESP_LOGI(TAG, "joined %s", k->ssid);
            xEventGroupClearBits(s_ev, KICK);
            return true;
        }
    }
    esp_wifi_disconnect();
    ESP_LOGW(TAG, "couldn't join %s", k->ssid);
    return false;
}

// Known networks in range, strongest first; with nothing in range, each known one in turn
// (it may be hidden).
static bool join_any(void)
{
    static wifi_ap_record_t aps[20];
    known_t list[MAX_KNOWN];
    if (s_want_off) return false;
    xSemaphoreTake(s_list, portMAX_DELAY);
    int nk = s_nknown;
    memcpy(list, s_known, sizeof(list));
    xSemaphoreGive(s_list);
    if (!nk) return false;
    int n = scan_locked(aps, 20);
    bool tried[MAX_KNOWN] = {0}, any = false;
    for (int i = 0; i < n; i++)
        for (int k = 0; k < nk && !s_want_off; k++)
            if (!tried[k] && !strcmp((const char *)aps[i].ssid, list[k].ssid)) {
                tried[k] = any = true;
                if (join(&list[k])) return true;
            }
    if (!any) for (int k = 0; k < nk && !s_want_off; k++) if (join(&list[k])) return true;
    return false;
}

// After every esp_wifi_start.
static void radio_set_up(void)
{
    // The Super Mini's antenna can't take full power: at 20 dBm it fails to authenticate with
    // most routers. 8.5 dBm (34 quarter-dBm) is the usual cure, and plenty across a house.
    esp_wifi_set_max_tx_power(34);
    esp_wifi_set_ps(WIFI_PS_NONE);   // mDNS and the dashboard answer at once; it runs on USB power
}

static void radio_switch(void)
{
    xSemaphoreTake(s_radio, portMAX_DELAY);
    if (s_want_off) {
        s_off = true;
        mdns_service_remove_all();           // says goodbye
        s_added = false;
        vTaskDelay(pdMS_TO_TICKS(300));
        esp_wifi_disconnect();
        vTaskDelay(pdMS_TO_TICKS(200));
        esp_wifi_stop();
        xEventGroupClearBits(s_ev, GOT_IP);
        s_current[0] = 0;
        ESP_LOGI(TAG, "Wi-Fi off: a piFacet has these sensors as its own, over USB");
    } else {
        esp_wifi_start();
        radio_set_up();
        s_off = false;
        net_announce();
        ESP_LOGI(TAG, "Wi-Fi on again");
    }
    xSemaphoreGive(s_radio);
}

void net_radio(bool on)
{
    if (s_want_off == !on) return;
    s_want_off = !on;
    if (s_ev) xEventGroupSetBits(s_ev, KICK);
}

bool net_radio_off(void) { return s_off; }

static void wifi_task(void *arg)
{
    int wait_s = 5;
    for (;;) {
        if (s_want_off != s_off) { radio_switch(); wait_s = 5; }
        if (s_off) {
            xEventGroupWaitBits(s_ev, KICK, true, false, pdMS_TO_TICKS(1000));
            continue;
        }
        if (!s_provisioning && !net_connected()) {
            xSemaphoreTake(s_radio, portMAX_DELAY);
            bool ok = join_any();
            xSemaphoreGive(s_radio);
            if (ok) wait_s = 5;
            else if (wait_s < 60) wait_s *= 2;
            // Offline but talking to its Facet over ESP-NOW: each try moves the radio off that
            // channel, so try every 5 minutes instead.
            int ms = ok ? 30000 : link_holding() ? 300000 : wait_s * 1000;
            xEventGroupWaitBits(s_ev, KICK, true, false, pdMS_TO_TICKS(ms));
        } else {
            xEventGroupWaitBits(s_ev, KICK, true, false, pdMS_TO_TICKS(30000));
        }
    }
}

bool net_radio_try(void) { return s_radio && !s_off && !s_want_off && xSemaphoreTake(s_radio, 0) == pdTRUE; }
void net_radio_release(void) { xSemaphoreGive(s_radio); }

esp_err_t net_provision(const char *ssid, const char *pass)
{
    if (!ssid || !*ssid || strlen(ssid) > 32 || strlen(pass) > 64) return ESP_ERR_INVALID_ARG;
    if (s_off || s_want_off) {               // somebody at a computer is setting it up
        usb_release();
        for (int i = 0; i < 50 && (s_off || s_want_off); i++) vTaskDelay(pdMS_TO_TICKS(100));
        if (s_off) return ESP_ERR_INVALID_STATE;
    }
    s_provisioning = true;
    xSemaphoreTake(s_radio, portMAX_DELAY);
    known_t k = {0};
    strlcpy(k.ssid, ssid, sizeof(k.ssid));
    strlcpy(k.pass, pass, sizeof(k.pass));
    bool ok = join(&k);
    xSemaphoreGive(s_radio);
    s_provisioning = false;
    memset(&k, 0, sizeof(k));
    if (ok) {
        xSemaphoreTake(s_list, portMAX_DELAY);
        put_known(ssid, pass);
        save_known();
        xSemaphoreGive(s_list);
    } else {
        xEventGroupSetBits(s_ev, KICK);   // back to a known network
    }
    return ok ? ESP_OK : ESP_FAIL;
}

void net_start(void)
{
    s_list = xSemaphoreCreateMutex();
    s_radio = xSemaphoreCreateMutex();
    s_ev = xEventGroupCreate();
    load_dev();
    load_known();
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    s_sta = esp_netif_create_default_wifi_sta();
    char host[NAME_MAX_LEN + 8];
    dev_host(host, sizeof(host));
    esp_netif_set_hostname(s_sta, host);
    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    radio_set_up();
    if (mdns_init() == ESP_OK) {
        mdns_hostname_set(host);
        mdns_instance_name_set(dev_name());
        if (!s_want_off) net_announce();
    }
    xTaskCreate(wifi_task, "wifi", 4096, NULL, 4, NULL);
    ESP_LOGI(TAG, "\"%s\" at %s.local", dev_name(), host);
}
