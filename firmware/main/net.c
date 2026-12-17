// Wi-Fi station + mDNS lookup of the omlx host.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "esp_wifi.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "nvs.h"
#include "mdns.h"
#include "lwip/ip4_addr.h"
#include "facet.h"

static const char *TAG = "net";
static EventGroupHandle_t s_events;
static bool s_has_creds;
#define GOT_IP BIT0

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data)
{
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        if (s_has_creds) esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED && s_has_creds) {
        xEventGroupClearBits(s_events, GOT_IP);
        ESP_LOGW(TAG, "disconnected, retrying");
        vTaskDelay(pdMS_TO_TICKS(1000));
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&e->ip_info.ip));
        xEventGroupSetBits(s_events, GOT_IP);
    }
}

// Credentials: NVS "wifi" namespace (written by provisioning) wins over menuconfig defaults.
static void load_credentials(wifi_config_t *cfg)
{
    strlcpy((char *)cfg->sta.ssid, CONFIG_FACET_WIFI_SSID, sizeof(cfg->sta.ssid));
    strlcpy((char *)cfg->sta.password, CONFIG_FACET_WIFI_PASSWORD, sizeof(cfg->sta.password));
    nvs_handle_t h;
    if (nvs_open("wifi", NVS_READONLY, &h) == ESP_OK) {
        size_t n = sizeof(cfg->sta.ssid);
        nvs_get_str(h, "ssid", (char *)cfg->sta.ssid, &n);
        n = sizeof(cfg->sta.password);
        nvs_get_str(h, "pass", (char *)cfg->sta.password, &n);
        nvs_close(h);
    }
}

esp_err_t net_start(void)
{
    s_events = xEventGroupCreate();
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
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL));

    wifi_config_t cfg = {0};
    load_credentials(&cfg);
    s_has_creds = cfg.sta.ssid[0] != 0;
    // The radio starts even without credentials, so the ESP-NOW link to body nodes works
    // with no router at all (on channel 1).
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    if (s_has_creds) ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &cfg));
    // No power save: latency matters more than battery, and ESP-NOW frames sent to a dozing
    // radio get lost.
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    ESP_ERROR_CHECK(esp_wifi_start());
#if CONFIG_FACET_LINK
    if (!s_has_creds) esp_wifi_set_channel(1, WIFI_SECOND_CHAN_NONE);
    link_start();   // after esp_wifi_start; follows whatever channel the router picks
#endif
    ESP_ERROR_CHECK(mdns_init());
    mdns_hostname_set("facet");
    mdns_instance_name_set("Facet");
    if (!s_has_creds) {
        ESP_LOGW(TAG, "no Wi-Fi yet: set it up over USB from the flasher");
        return ESP_ERR_INVALID_STATE;
    }
    return net_wait(20000) ? ESP_OK : ESP_ERR_TIMEOUT;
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

static void join(const wifi_config_t *cfg)
{
    s_has_creds = false;        // the disconnect below must not trigger a retry of the old one
    esp_wifi_disconnect();
    vTaskDelay(pdMS_TO_TICKS(300));
    xEventGroupClearBits(s_events, GOT_IP);
    esp_wifi_set_config(WIFI_IF_STA, (wifi_config_t *)cfg);
    s_has_creds = true;
    esp_wifi_connect();
}

esp_err_t net_provision(const char *ssid, const char *pass)
{
    if (!s_events || !*ssid) return ESP_ERR_INVALID_STATE;
    bool had = s_has_creds;
    wifi_config_t old = {0}, cfg = {0};
    esp_wifi_get_config(WIFI_IF_STA, &old);
    strlcpy((char *)cfg.sta.ssid, ssid, sizeof(cfg.sta.ssid));
    strlcpy((char *)cfg.sta.password, pass, sizeof(cfg.sta.password));
    join(&cfg);
    if (net_wait(20000)) {
        nvs_handle_t h;
        if (nvs_open("wifi", NVS_READWRITE, &h) == ESP_OK) {
            nvs_set_str(h, "ssid", ssid);
            nvs_set_str(h, "pass", pass);
            nvs_commit(h);
            nvs_close(h);
        }
        ESP_LOGI(TAG, "new network saved");
        return ESP_OK;
    }
    ESP_LOGW(TAG, "couldn't join the new network");
    if (had) join(&old);
    else { s_has_creds = false; esp_wifi_disconnect(); }
    return ESP_FAIL;
}

void net_resolve_url(const char *in, char *out, size_t out_len)
{
    strlcpy(out, in, out_len);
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
