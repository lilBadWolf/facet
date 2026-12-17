// Wi-Fi setup over USB: the Improv serial protocol (https://www.improv-wifi.com/serial/).
// After flashing, the browser flasher (ESP Web Tools) asks for the network name and password and
// sends them here; so does its "Connect to Wi-Fi" menu later. The board tries the network first
// and only keeps it once it has joined.
//
// Packet: "IMPROV" | version 1 | type | length | data… | checksum (sum of all bytes before it).
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/usb_serial_jtag.h"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "facet.h"

static const char *TAG = "improv";

enum { T_STATE = 1, T_ERROR = 2, T_RPC = 3, T_RESULT = 4 };
enum { S_READY = 2, S_PROVISIONING = 3, S_PROVISIONED = 4 };
enum { E_NONE = 0, E_INVALID = 1, E_UNKNOWN_RPC = 2, E_NO_CONNECT = 3 };
enum { C_WIFI = 1, C_STATE = 2, C_INFO = 3, C_SCAN = 4 };

static void send(uint8_t type, const uint8_t *data, uint8_t len)
{
    uint8_t p[9 + 256 + 1];
    memcpy(p, "IMPROV", 6);
    p[6] = 1;
    p[7] = type;
    p[8] = len;
    memcpy(p + 9, data, len);
    uint8_t sum = 0;
    for (int i = 0; i < 9 + len; i++) sum += p[i];
    p[9 + len] = sum;
    p[10 + len] = '\n';
    usb_serial_jtag_write_bytes(p, 11 + len, pdMS_TO_TICKS(100));
}

static void send_byte(uint8_t type, uint8_t v) { send(type, &v, 1); }

// An RPC result: the command, then strings, each prefixed with its length.
static void send_result(uint8_t cmd, const char *const *strs, int n)
{
    uint8_t d[256];
    int len = 2;
    for (int i = 0; i < n; i++) {
        size_t sl = strlen(strs[i]);
        if (len + 1 + sl > sizeof(d)) break;
        d[len++] = sl;
        memcpy(d + len, strs[i], sl);
        len += sl;
    }
    d[0] = cmd;
    d[1] = len - 2;
    send(T_RESULT, d, len);
}

static void send_url(uint8_t cmd)
{
    char url[40] = "";
    esp_netif_ip_info_t ip;
    esp_netif_t *sta = esp_netif_get_handle_from_ifkey("WIFI_STA_DEF");
    if (sta && esp_netif_get_ip_info(sta, &ip) == ESP_OK && ip.ip.addr)
        snprintf(url, sizeof(url), "http://" IPSTR "/", IP2STR(&ip.ip));
    const char *s[] = { url };
    send_result(cmd, s, url[0] ? 1 : 0);
}

static void scan(void)
{
    wifi_scan_config_t sc = { .show_hidden = false };
    uint16_t n = 0;
    wifi_ap_record_t *aps = NULL;
    if (esp_wifi_scan_start(&sc, true) == ESP_OK && esp_wifi_scan_get_ap_num(&n) == ESP_OK && n) {
        if (n > 20) n = 20;
        aps = calloc(n, sizeof(*aps));
        if (!aps || esp_wifi_scan_get_ap_records(&n, aps) != ESP_OK) n = 0;
    } else {
        esp_wifi_clear_ap_list();
        n = 0;
    }
    for (int i = 0; i < n; i++) {
        const char *ssid = (const char *)aps[i].ssid;
        if (!*ssid) continue;
        bool dup = false;   // one line per network name, the strongest first (scan order)
        for (int j = 0; j < i && !dup; j++) dup = strcmp(ssid, (const char *)aps[j].ssid) == 0;
        if (dup) continue;
        char rssi[8];
        snprintf(rssi, sizeof(rssi), "%d", aps[i].rssi);
        const char *s[] = { ssid, rssi, aps[i].authmode == WIFI_AUTH_OPEN ? "NO" : "YES" };
        send_result(C_SCAN, s, 3);
    }
    free(aps);
    send_result(C_SCAN, NULL, 0);   // end of list
}

static void rpc(const uint8_t *d, uint8_t len)
{
    if (len < 2 || d[1] != len - 2) { send_byte(T_ERROR, E_INVALID); return; }
    switch (d[0]) {
    case C_WIFI: {
        char ssid[33] = "", pass[65] = "";
        uint8_t sl = d[2];
        if (3 + sl > len || sl >= sizeof(ssid)) { send_byte(T_ERROR, E_INVALID); return; }
        memcpy(ssid, d + 3, sl);
        uint8_t pl = 3 + sl < len ? d[3 + sl] : 0;
        if (4 + sl + pl > len || pl >= sizeof(pass)) { send_byte(T_ERROR, E_INVALID); return; }
        memcpy(pass, d + 4 + sl, pl);
        send_byte(T_STATE, S_PROVISIONING);
        ESP_LOGI(TAG, "joining a new network");
        if (net_provision(ssid, pass) == ESP_OK) {
            send_byte(T_STATE, S_PROVISIONED);
            send_url(C_WIFI);
        } else {
            send_byte(T_ERROR, E_NO_CONNECT);
            send_byte(T_STATE, net_connected() ? S_PROVISIONED : S_READY);
        }
        memset(pass, 0, sizeof(pass));
        break;
    }
    case C_STATE:
        if (net_connected()) { send_byte(T_STATE, S_PROVISIONED); send_url(C_STATE); }
        else send_byte(T_STATE, S_READY);
        break;
    case C_INFO: {
        const esp_app_desc_t *app = esp_app_get_description();
        const char *s[] = { "Facet", app->version, "ESP32-S3", "Facet" };
        send_result(C_INFO, s, 4);
        break;
    }
    case C_SCAN:
        scan();
        break;
    default:
        send_byte(T_ERROR, E_UNKNOWN_RPC);
    }
}

static void improv_task(void *arg)
{
    static uint8_t buf[9 + 256 + 1];
    int n = 0;
    for (;;) {
        uint8_t c;
        if (usb_serial_jtag_read_bytes(&c, 1, portMAX_DELAY) != 1) continue;
        // Match the "IMPROV" header byte by byte; anything else starts over.
        if (n < 6) {
            if (c == "IMPROV"[n]) buf[n++] = c;
            else n = (c == 'I') ? (buf[0] = c, 1) : 0;
            continue;
        }
        buf[n++] = c;
        if (n < 9) continue;
        int total = 9 + buf[8] + 1;
        if (n < total) continue;
        n = 0;
        uint8_t sum = 0;
        for (int i = 0; i < total - 1; i++) sum += buf[i];
        if (buf[6] != 1 || sum != buf[total - 1]) { send_byte(T_ERROR, E_INVALID); continue; }
        if (buf[7] == T_RPC) rpc(buf + 9, buf[8]);
    }
}

void improv_start(void)
{
    usb_serial_jtag_driver_config_t cfg = { .rx_buffer_size = 512, .tx_buffer_size = 512 };
    if (usb_serial_jtag_driver_install(&cfg) != ESP_OK) {
        ESP_LOGW(TAG, "USB serial unavailable: no Wi-Fi setup over USB");
        return;
    }
    // Stack in internal RAM: the scan and Wi-Fi calls don't run from PSRAM stacks.
    xTaskCreate(improv_task, "improv", 3584, NULL, 3, NULL);
}
