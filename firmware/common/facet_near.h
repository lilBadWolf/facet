// Which room a Facet that moves around is in, by Bluetooth. Devices that stay put (SenseBots, EyeBots,
// a piFacet) send a short "I'm here" a few times a second; the one that moves listens, and tells the
// tool server how loud each is (POST /facets/near), which knows their rooms and works out where it is.
// Nothing connects or pairs. What's sent is a number made from the device's name, no name or room.
//
// The advertisement, 31 bytes at most: flags, then manufacturer data (0xFF) with company id 0xFFFF (none):
//   'F' 'N'  1 (version)  ref (int8: dBm one metre away)  id (4 bytes, little endian: near_id of the name)
// pifacet/near.py sends the same. The tool server's Near.java has near_id too. Keep all three in step.
//
// Bluetooth shares the radio with Wi-Fi, which must then doze between beacons (WIFI_PS_MIN_MODEM; with
// WIFI_PS_NONE the chip aborts). It also takes internal RAM. So it's only started where it's used, once
// Wi-Fi is up. Include in one .c file. Needs the bt component with NimBLE (see the sdkconfig.defaults).
#pragma once
#include <ctype.h>
#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "host/ble_hs.h"
#include "host/ble_gap.h"

#define NEAR_REF (-59)               // dBm at one metre, about, for these boards' antennas
#define NEAR_MAX 12
#define NEAR_GONE_US (20 * 1000000LL)   // not heard for this long: out of range
#if CONFIG_IDF_TARGET_ESP32S3
#define NEAR_RAM (36 * 1024)         // internal RAM there must be before it's started (NimBLE itself is in PSRAM)
#else
#define NEAR_RAM (60 * 1024)
#endif

typedef struct { uint32_t id; float loss; int64_t at; int n; } near_t;   // loss: dB since one metre away, smoothed

static near_t s_near[NEAR_MAX];
static portMUX_TYPE s_near_mux = portMUX_INITIALIZER_UNLOCKED;
static bool s_near_up, s_near_synced, s_near_listen;
static uint32_t s_near_send;         // our own id, 0: not sending
static int s_near_cost;              // internal RAM it took

// FNV-1a over the name, lowercase, without spaces at the ends.
static uint32_t near_id(const char *name)
{
    uint32_t h = 2166136261u;
    size_t n = strlen(name);
    while (n && name[n - 1] == ' ') n--;
    while (n && *name == ' ') { name++; n--; }
    for (size_t i = 0; i < n; i++) h = (h ^ (uint8_t)tolower((unsigned char)name[i])) * 16777619u;
    return h ? h : 1;
}

static void near_heard(const uint8_t *d, int len, int rssi)
{
    for (int i = 0; i + 1 < len && d[i]; i += d[i] + 1) {
        if (i + 1 + d[i] > len) return;
        const uint8_t *p = d + i + 2;
        if (d[i + 1] != 0xFF || d[i] < 11 || p[0] != 0xFF || p[1] != 0xFF || p[2] != 'F' || p[3] != 'N' || p[4] != 1) continue;
        uint32_t id = p[6] | p[7] << 8 | p[8] << 16 | (uint32_t)p[9] << 24;
        float loss = (int8_t)p[5] - rssi;
        int64_t now = esp_timer_get_time();
        taskENTER_CRITICAL(&s_near_mux);
        near_t *e = NULL, *old = &s_near[0];
        for (int k = 0; k < NEAR_MAX; k++) {
            if (s_near[k].n && s_near[k].id == id) { e = &s_near[k]; break; }
            if (s_near[k].at < old->at) old = &s_near[k];
        }
        if (!e || now - e->at > NEAR_GONE_US) { e = e ? e : old; *e = (near_t){ .id = id, .loss = loss }; }
        // Fades (a person in between) are deep and short: louder counts more than quieter.
        e->loss += (loss - e->loss) * (loss < e->loss ? 0.35f : 0.12f);
        e->at = now;
        e->n++;
        taskEXIT_CRITICAL(&s_near_mux);
        return;
    }
}

static int near_event(struct ble_gap_event *ev, void *arg);

static void near_apply(void)
{
    if (!s_near_synced) return;
    if (ble_gap_adv_active()) ble_gap_adv_stop();
    if (s_near_send) {
        uint8_t d[] = { 2, 0x01, 0x06, 11, 0xFF, 0xFF, 0xFF, 'F', 'N', 1, (uint8_t)NEAR_REF,
                        s_near_send, s_near_send >> 8, s_near_send >> 16, s_near_send >> 24 };
        struct ble_gap_adv_params p = { .conn_mode = BLE_GAP_CONN_MODE_NON, .disc_mode = BLE_GAP_DISC_MODE_GEN,
                                        .itvl_min = BLE_GAP_ADV_ITVL_MS(280), .itvl_max = BLE_GAP_ADV_ITVL_MS(340) };
        int rc = ble_gap_adv_set_data(d, sizeof(d));
        if (!rc) rc = ble_gap_adv_start(BLE_OWN_ADDR_PUBLIC, NULL, BLE_HS_FOREVER, &p, near_event, NULL);
        if (rc) ESP_LOGW("near", "can't send: %d", rc);
    }
    if (s_near_listen && !ble_gap_disc_active()) {
        // Listening a sixth of the time: Wi-Fi has the radio for the rest.
        struct ble_gap_disc_params p = { .passive = 1, .itvl = BLE_GAP_SCAN_ITVL_MS(300), .window = BLE_GAP_SCAN_WIN_MS(50), .filter_duplicates = 0 };
        int rc = ble_gap_disc(BLE_OWN_ADDR_PUBLIC, BLE_HS_FOREVER, &p, near_event, NULL);
        if (rc) ESP_LOGW("near", "can't listen: %d", rc);
    } else if (!s_near_listen && ble_gap_disc_active()) ble_gap_disc_cancel();
}

static int near_event(struct ble_gap_event *ev, void *arg)
{
    if (ev->type == BLE_GAP_EVENT_DISC) near_heard(ev->disc.data, ev->disc.length_data, ev->disc.rssi);
    return 0;
}

static void near_on_sync(void) { s_near_synced = true; near_apply(); }
static void near_on_reset(int reason) { s_near_synced = false; ESP_LOGW("near", "Bluetooth restarted: %d", reason); }
static void near_task(void *arg) { nimble_port_run(); nimble_port_freertos_deinit(); }

// Sends name's number (NULL or "": doesn't) and listens (or not). Safe to call again with something
// else; with neither, a Bluetooth that never started stays off. False: it can't here.
static bool near_set(const char *name, bool listen)
{
    s_near_send = name && *name ? near_id(name) : 0;
    s_near_listen = listen;
    if (!s_near_up) {
        if (!s_near_send && !listen) return true;
        int before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
        if (before < NEAR_RAM) { ESP_LOGW("near", "no room for Bluetooth: %d bytes of internal RAM", before); return false; }
        esp_wifi_set_ps(WIFI_PS_MIN_MODEM);
        esp_err_t err = nimble_port_init();
        if (err != ESP_OK) {
            ESP_LOGW("near", "Bluetooth didn't start: %s", esp_err_to_name(err));
            esp_wifi_set_ps(WIFI_PS_NONE);
            return false;
        }
        s_near_up = true;
        ble_hs_cfg.sync_cb = near_on_sync;
        ble_hs_cfg.reset_cb = near_on_reset;
        nimble_port_freertos_init(near_task);
        s_near_cost = before - (int)heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
        ESP_LOGI("near", "Bluetooth on: %d bytes of internal RAM", s_near_cost);
        return true;
    }
    near_apply();
    return true;
}

// Bluetooth off again, and its memory back. Not while near_set or near_send may run in another task.
__attribute__((unused)) static void near_stop(void)
{
    if (!s_near_up) return;
    s_near_synced = false;
    int rc = nimble_port_stop();
    if (rc) { ESP_LOGW("near", "Bluetooth didn't stop: %d", rc); s_near_synced = true; return; }
    nimble_port_deinit();
    s_near_up = false;
    s_near_send = 0;
    esp_wifi_set_ps(WIFI_PS_NONE);
    ESP_LOGI("near", "Bluetooth off");
}

// For one that stays put, every few seconds: starts sending (or tries again in five minutes), and
// follows a new name.
__attribute__((unused)) static void near_send(const char *name)
{
    static int64_t next;
    uint32_t id = near_id(name);
    if ((s_near_up && id == s_near_send) || esp_timer_get_time() < next) return;
    if (!near_set(name, false)) { s_near_send = 0; next = esp_timer_get_time() + 300 * 1000000LL; }
}

// What's in range now, closest first. out: room for NEAR_MAX.
__attribute__((unused)) static int near_list(near_t *out)
{
    int n = 0;
    int64_t now = esp_timer_get_time();
    taskENTER_CRITICAL(&s_near_mux);
    for (int i = 0; i < NEAR_MAX; i++) {
        if (s_near[i].n < 2 || now - s_near[i].at > NEAR_GONE_US) continue;
        int k = n++;
        for (; k > 0 && out[k - 1].loss > s_near[i].loss; k--) out[k] = out[k - 1];
        out[k] = s_near[i];
    }
    taskEXIT_CRITICAL(&s_near_mux);
    return n;
}
