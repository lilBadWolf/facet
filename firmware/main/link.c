// Facet link, face side: ESP-NOW to body nodes (ESP32-C3s). Protocol and the channel
// rule are in ../common/facet_link.h.
//
// The face beacons every second and answers node PROBEs at once, so a node finds it in
// one channel sweep (~2 s). It watches its own channel (the router decides it) and beacons
// immediately when it changes, so nodes follow a router that hops channels.
#include "esp_attr.h"
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "cJSON.h"
#include "facet.h"
#include "facet_link.h"
#include "nomad.h"

static const char *TAG = "link";
static const uint8_t BROADCAST[6] = {0xff, 0xff, 0xff, 0xff, 0xff, 0xff};

typedef struct {
    uint8_t mac[6];
    uint8_t role;
    char name[LINK_NAME_LEN];
    int64_t seen_us;
} node_t;

typedef struct {
    uint8_t mac[6];
    int8_t rssi;
    int len;
    uint8_t data[250];
} rx_t;

#define MAX_NODES 8
EXT_RAM_BSS_ATTR static node_t s_nodes[MAX_NODES];
static int s_count;
static SemaphoreHandle_t s_lock;
static QueueHandle_t s_rx;
static uint16_t s_seq;
static bool s_ready;

static uint8_t current_channel(void)
{
    uint8_t ch = 0;
    wifi_second_chan_t sec;
    esp_wifi_get_channel(&ch, &sec);
    return ch;
}

static esp_err_t send_frame(const uint8_t *mac, uint8_t type, uint8_t role, const void *payload, size_t len)
{
    if (len > LINK_MAX_JSON) return ESP_ERR_INVALID_SIZE;
    uint8_t buf[sizeof(link_hdr_t) + LINK_MAX_JSON];
    link_hdr_t *h = (link_hdr_t *)buf;
    *h = (link_hdr_t){ .magic = LINK_MAGIC, .version = LINK_VERSION, .type = type, .role = role,
                       .seq = s_seq++, .channel = current_channel(), .len = (uint8_t)len };
    if (len) memcpy(buf + sizeof(*h), payload, len);
    // Fails harmlessly while Wi-Fi is mid-reconnect (it hops channels); the next beacon recovers.
    return esp_now_send(mac, buf, sizeof(*h) + len);
}

static void send_beacon(void)
{
    link_face_t f = { .b.uptime_ms = (uint32_t)(esp_timer_get_time() / 1000), .flags = nomad_flags() };
    char host[DEVICE_NAME_MAX + 8];
    net_host(host, sizeof(host));
    strlcpy(f.b.name, host, sizeof(f.b.name));  // a long one is cut: nodes compare that much of it
    strlcpy(f.client, net_name(), sizeof(f.client));
    const persona_t *p = brain_persona();
    if (p && p->name) strlcpy(f.persona, p->name, sizeof(f.persona));
    send_frame(BROADCAST, LINK_BEACON, LINK_ROLE_ANY, &f, sizeof(f));
}

// Runs in the Wi-Fi task: copy and hand off, nothing slow here.
static void on_recv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
    if (len > (int)sizeof(((rx_t *)0)->data)) return;
    rx_t rx = { .len = len, .rssi = info->rx_ctrl ? info->rx_ctrl->rssi : -127 };
    memcpy(rx.mac, info->src_addr, 6);
    memcpy(rx.data, data, len);
    xQueueSend(s_rx, &rx, 0);
}

static void remember_node(const uint8_t *mac, uint8_t role, const link_hello_t *hello)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    node_t *n = NULL;
    for (int i = 0; i < s_count; i++) if (!memcmp(s_nodes[i].mac, mac, 6)) n = &s_nodes[i];
    if (!n && s_count < MAX_NODES) {
        n = &s_nodes[s_count++];
        memcpy(n->mac, mac, 6);
        // channel 0 = "whatever channel Wi-Fi is on now", so peers follow channel changes.
        esp_now_peer_info_t peer = { .channel = 0, .ifidx = WIFI_IF_STA, .encrypt = false };
        memcpy(peer.peer_addr, mac, 6);
        if (!esp_now_is_peer_exist(mac)) esp_now_add_peer(&peer);
        ESP_LOGI(TAG, "node joined: %.*s (role %d) " MACSTR, LINK_NAME_LEN, hello->name, role, MAC2STR(mac));
    }
    if (n) {
        n->role = role;
        strlcpy(n->name, hello->name, sizeof(n->name));
        n->seen_us = esp_timer_get_time();
    }
    xSemaphoreGive(s_lock);
}

// Node events. A senses node (a SenseBot set to this Facet) sends presence here only when it can't
// reach the tool server (no Wi-Fi, or the server's down): {"presence":"arrived"|"empty"}, taken
// like the tool server's POST /api/presence. Readings ({"t":…,"rh":…}) are only logged for now.
// Override in another file to react to other nodes (bump sensor, PIR...).
__attribute__((weak)) void link_on_event(uint8_t role, const char *json)
{
    if (role == LINK_ROLE_SENSES) {
        cJSON *j = cJSON_Parse(json);
        const char *ev = cJSON_GetStringValue(cJSON_GetObjectItem(j, "presence"));
        if (ev && (!strcmp(ev, "arrived") || !strcmp(ev, "empty"))) {
            ESP_LOGI(TAG, "presence over ESP-NOW: %s", ev);
            brain_presence(ev, "", 0, false, false);
            cJSON_Delete(j);
            return;
        }
        cJSON_Delete(j);
    }
    ESP_LOGD(TAG, "event from role %d: %s", role, json);
}

static void handle(const rx_t *rx)
{
    int plen = link_check(rx->data, rx->len);
    if (plen < 0) return;
    const link_hdr_t *h = (const link_hdr_t *)rx->data;
    const uint8_t *payload = rx->data + sizeof(*h);
    switch (h->type) {
    case LINK_PROBE:
        send_beacon();                       // answer at once: the node is sweeping channels
        break;
    case LINK_BEACON:
        if (plen >= (int)sizeof(link_face_t)) {      // another Facet, and how loud it is from here
            link_face_t f;
            memcpy(&f, payload, sizeof(f));
            f.client[sizeof(f.client) - 1] = f.persona[sizeof(f.persona) - 1] = 0;
            nomad_heard(f.client, f.persona, f.flags, rx->rssi);
        }
        break;
    case LINK_HELLO:
        if (plen >= (int)sizeof(link_hello_t)) remember_node(rx->mac, h->role, (const link_hello_t *)payload);
        break;
    case LINK_EVENT: {
        char json[LINK_MAX_JSON + 1];
        memcpy(json, payload, plen);
        json[plen] = 0;
        link_on_event(h->role, json);
        break;
    }
    default:
        break;                               // unknown types are fine: newer nodes, older face
    }
}

static void link_task(void *arg)
{
    uint8_t last_channel = 0;
    int64_t next_beacon = 0;
    rx_t rx;
    for (;;) {
        if (xQueueReceive(s_rx, &rx, pdMS_TO_TICKS(100)) == pdTRUE) handle(&rx);
        uint8_t ch = current_channel();
        int64_t now = esp_timer_get_time();
        if (ch != last_channel) {
            if (last_channel) ESP_LOGI(TAG, "channel %d -> %d, re-announcing", last_channel, ch);
            last_channel = ch;
            next_beacon = 0;                 // tell nodes right away
        }
        if (now >= next_beacon) {
            send_beacon();
            next_beacon = now + LINK_BEACON_MS * 1000LL;
        }
    }
}

esp_err_t link_start(void)
{
    net_name();     // read from flash now: link_task's stack is in PSRAM, where flash can't be read
    nomad_init();
    s_lock = xSemaphoreCreateMutex();
    s_rx = xQueueCreate(16, sizeof(rx_t));
    esp_err_t err = esp_now_init();
    if (err != ESP_OK) { ESP_LOGE(TAG, "esp_now_init: %s", esp_err_to_name(err)); return err; }
    esp_now_register_recv_cb(on_recv);
    esp_now_peer_info_t bcast = { .channel = 0, .ifidx = WIFI_IF_STA, .encrypt = false };
    memcpy(bcast.peer_addr, BROADCAST, 6);
    esp_now_add_peer(&bcast);
    xTaskCreatePinnedToCoreWithCaps(link_task, "link", 4096, NULL, 4, NULL, 0, MALLOC_CAP_SPIRAM);
    s_ready = true;
    ESP_LOGI(TAG, "ESP-NOW up on channel %d", current_channel());
    return ESP_OK;
}

int link_send(link_role_t role, const char *json)
{
    if (!s_ready) return 0;
    size_t len = strlen(json);
    int sent = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < s_count; i++)
        if (role == LINK_ROLE_ANY || s_nodes[i].role == role)
            if (send_frame(s_nodes[i].mac, LINK_CMD, role, json, len) == ESP_OK) sent++;
    xSemaphoreGive(s_lock);
    return sent;
}

void link_broadcast(const char *json)
{
    if (s_ready) send_frame(BROADCAST, LINK_CMD, LINK_ROLE_ANY, json, strlen(json));
}

int link_node_count(void)
{
    if (!s_ready) return 0;
    int n = 0;
    int64_t now = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < s_count; i++) if (now - s_nodes[i].seen_us < LINK_LOST_MS * 1000LL) n++;
    xSemaphoreGive(s_lock);
    return n;
}
