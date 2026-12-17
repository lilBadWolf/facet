// Facet body node (ESP32-C3 Super Mini). A template: it finds the face, follows its
// Wi-Fi channel, pairs with it, and runs commands. Fill in on_command() for your hardware.
//
// Out of the box, with no wiring, the onboard LED shows the link:
//   fast blink = searching for the face, slow pulse = connected, solid = the face is speaking.
// {"do":"blink"} from the face blinks it three times.
//
// Protocol and the channel rule: ../../firmware/common/facet_link.h.
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "cJSON.h"
#include "driver/gpio.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_now.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "facet_link.h"

static const char *TAG = "node";
static const uint8_t BROADCAST[6] = {0xff, 0xff, 0xff, 0xff, 0xff, 0xff};

#if CONFIG_NODE_ROLE_WHEELS
#define ROLE LINK_ROLE_WHEELS
#define NAME "wheels"
#elif CONFIG_NODE_ROLE_HEAD
#define ROLE LINK_ROLE_HEAD
#define NAME "head"
#elif CONFIG_NODE_ROLE_SENSES
#define ROLE LINK_ROLE_SENSES
#define NAME "senses"
#else
#define ROLE LINK_ROLE_LIGHTS
#define NAME "lights"
#endif

#define HELLO_MS   2000   // keepalive so the face knows we're still here
#define LED        CONFIG_NODE_LED_GPIO
#define PAIR_PIN   CONFIG_NODE_PAIR_GPIO

typedef struct { uint8_t mac[6]; int len; uint8_t data[250]; } rx_t;

static QueueHandle_t s_rx;
static uint16_t s_seq;
static uint8_t s_face[6];          // the paired face (all zero = not paired: take the first one heard)
static bool s_locked;              // found the face and on its channel
static int64_t s_face_seen_us;
static int64_t s_output_deadline;  // outputs stop at this time (0 = nothing running)
static bool s_speaking;

// ---- outputs: replace these with your motors / servos / LEDs -------------------------------
static void led(bool on) { gpio_set_level(LED, on ? 0 : 1); }   // Super Mini LED is active low

// Must leave the hardware safe: motors off, servos holding. Called when a timed command
// ends, on {"do":"stop"}, and whenever the face goes quiet.
static void outputs_stop(void)
{
    s_output_deadline = 0;
    // e.g. motor_set(0, 0);
}

static void on_command(cJSON *cmd)
{
    const char *what = cJSON_GetStringValue(cJSON_GetObjectItem(cmd, "do"));
    if (!what) return;
    // Anything that moves should take "ms" and stop by itself when it runs out, so a lost
    // link can never leave a motor running.
    const cJSON *ms = cJSON_GetObjectItem(cmd, "ms");
    if (!strcmp(what, "stop")) {
        outputs_stop();
    } else if (!strcmp(what, "state")) {           // face broadcast: idle/listening/thinking/speaking
        s_speaking = !strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cmd, "s")) ?: "", "speaking");
    } else if (!strcmp(what, "persona")) {         // face broadcast: {"do":"persona","id":"house"}
        ESP_LOGI(TAG, "persona: %s", cJSON_GetStringValue(cJSON_GetObjectItem(cmd, "id")) ?: "?");
    } else if (!strcmp(what, "blink")) {
        for (int i = 0; i < 3; i++) { led(true); vTaskDelay(pdMS_TO_TICKS(120)); led(false); vTaskDelay(pdMS_TO_TICKS(120)); }
    }
    // else if (!strcmp(what, "drive")) { motor_set(l, r); s_output_deadline = now + ms; }
    if (cJSON_IsNumber(ms) && s_output_deadline)
        s_output_deadline = esp_timer_get_time() + (int64_t)ms->valuedouble * 1000;
}

// ---- link ----------------------------------------------------------------------------------
static esp_err_t send_frame(const uint8_t *mac, uint8_t type, const void *payload, size_t len)
{
    if (len > LINK_MAX_JSON) return ESP_ERR_INVALID_SIZE;
    uint8_t buf[sizeof(link_hdr_t) + LINK_MAX_JSON];
    uint8_t ch; wifi_second_chan_t sec;
    esp_wifi_get_channel(&ch, &sec);
    link_hdr_t *h = (link_hdr_t *)buf;
    *h = (link_hdr_t){ .magic = LINK_MAGIC, .version = LINK_VERSION, .type = type, .role = ROLE,
                       .seq = s_seq++, .channel = ch, .len = (uint8_t)len };
    if (len) memcpy(buf + sizeof(*h), payload, len);
    return esp_now_send(mac, buf, sizeof(*h) + len);
}

// Send an event to the face, e.g. node_event("{\"bump\":\"left\"}").
void node_event(const char *json)
{
    if (s_locked) send_frame(s_face, LINK_EVENT, json, strlen(json));
}

static void send_hello(void)
{
    link_hello_t h = { .fw_major = 1, .fw_minor = 0 };
    strlcpy(h.name, NAME, sizeof(h.name));
    send_frame(s_face, LINK_HELLO, &h, sizeof(h));
}

static void on_recv(const esp_now_recv_info_t *info, const uint8_t *data, int len)
{
    if (len > (int)sizeof(((rx_t *)0)->data)) return;
    rx_t rx = { .len = len };
    memcpy(rx.mac, info->src_addr, 6);
    memcpy(rx.data, data, len);
    xQueueSend(s_rx, &rx, 0);
}

static bool paired(void) { static const uint8_t zero[6]; return memcmp(s_face, zero, 6) != 0; }

static void save_face(const uint8_t *mac)
{
    memcpy(s_face, mac, 6);
    nvs_handle_t h;
    if (nvs_open("link", NVS_READWRITE, &h) == ESP_OK) { nvs_set_blob(h, "face", mac, 6); nvs_commit(h); nvs_close(h); }
    ESP_LOGI(TAG, "paired with face " MACSTR, MAC2STR(mac));
}

static void forget_face(void)
{
    memset(s_face, 0, 6);
    nvs_handle_t h;
    if (nvs_open("link", NVS_READWRITE, &h) == ESP_OK) { nvs_erase_key(h, "face"); nvs_commit(h); nvs_close(h); }
    ESP_LOGW(TAG, "forgot the paired face; the next one heard becomes ours");
}

// Returns true if this frame is a beacon from our face (pairing with it if we have none).
static bool handle(const rx_t *rx)
{
    int plen = link_check(rx->data, rx->len);
    if (plen < 0) return false;
    const link_hdr_t *h = (const link_hdr_t *)rx->data;
    bool ours = paired() ? !memcmp(rx->mac, s_face, 6) : h->type == LINK_BEACON;
    if (!ours) return false;                       // a neighbor's face, or another node
    if (h->type == LINK_BEACON) {
        if (!paired()) save_face(rx->mac);
        s_face_seen_us = esp_timer_get_time();
        return true;
    }
    if (h->type == LINK_CMD && (h->role == LINK_ROLE_ANY || h->role == ROLE)) {
        cJSON *cmd = cJSON_ParseWithLength((const char *)rx->data + sizeof(*h), plen);
        if (cmd) { on_command(cmd); cJSON_Delete(cmd); }
    }
    return false;
}

// Sweep channels 1..13: PROBE on each and listen briefly. The face answers a PROBE with a
// beacon at once, so one sweep takes ~1.6 s. Repeats until the face turns up.
static void find_face(void)
{
    bool on = false;
    for (;;) {
        for (uint8_t ch = 1; ch <= 13; ch++) {
            esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
            led(on = !on);                         // fast blink while searching
            send_frame(BROADCAST, LINK_PROBE, NULL, 0);
            int64_t until = esp_timer_get_time() + LINK_PROBE_WAIT_MS * 1000LL;
            rx_t rx;
            while (esp_timer_get_time() < until)
                if (xQueueReceive(s_rx, &rx, pdMS_TO_TICKS(10)) == pdTRUE && handle(&rx)) {
                    esp_now_peer_info_t peer = { .channel = 0, .ifidx = WIFI_IF_STA };
                    memcpy(peer.peer_addr, s_face, 6);
                    if (!esp_now_is_peer_exist(s_face)) esp_now_add_peer(&peer);
                    ESP_LOGI(TAG, "found the face on channel %d", ch);
                    s_locked = true;
                    return;
                }
        }
    }
}

static void pair_button_task(void *arg)
{
    gpio_config_t io = { .pin_bit_mask = 1ULL << PAIR_PIN, .mode = GPIO_MODE_INPUT, .pull_up_en = GPIO_PULLUP_ENABLE };
    gpio_config(&io);
    int held = 0;
    for (;;) {
        held = gpio_get_level(PAIR_PIN) == 0 ? held + 1 : 0;
        if (held == 30) { forget_face(); s_locked = false; }   // 3 s at 100 ms
        vTaskDelay(pdMS_TO_TICKS(100));
    }
}

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) { nvs_flash_erase(); nvs_flash_init(); }
    gpio_config_t io = { .pin_bit_mask = 1ULL << LED, .mode = GPIO_MODE_OUTPUT };
    gpio_config(&io);
    led(false);

    nvs_handle_t h;
    size_t n = 6;
    if (nvs_open("link", NVS_READONLY, &h) == ESP_OK) { nvs_get_blob(h, "face", s_face, &n); nvs_close(h); }

    // Wi-Fi radio on, never joining a network: we only use it for ESP-NOW.
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    wifi_init_config_t init = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&init));
    ESP_ERROR_CHECK(esp_wifi_set_storage(WIFI_STORAGE_RAM));
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_start());
    ESP_ERROR_CHECK(esp_wifi_set_ps(WIFI_PS_NONE));
    s_rx = xQueueCreate(16, sizeof(rx_t));
    ESP_ERROR_CHECK(esp_now_init());
    esp_now_register_recv_cb(on_recv);
    esp_now_peer_info_t bcast = { .channel = 0, .ifidx = WIFI_IF_STA };
    memcpy(bcast.peer_addr, BROADCAST, 6);
    esp_now_add_peer(&bcast);
    xTaskCreate(pair_button_task, "pair", 2048, NULL, 2, NULL);
    ESP_LOGI(TAG, "%s node, %s", NAME, paired() ? "paired" : "not paired yet");

    int64_t next_hello = 0;
    for (;;) {
        if (!s_locked) { outputs_stop(); find_face(); next_hello = 0; }
        rx_t rx;
        if (xQueueReceive(s_rx, &rx, pdMS_TO_TICKS(20)) == pdTRUE) handle(&rx);
        int64_t now = esp_timer_get_time();
        if (now >= next_hello) { send_hello(); next_hello = now + HELLO_MS * 1000LL; }
        if (s_output_deadline && now >= s_output_deadline) outputs_stop();
        if (now - s_face_seen_us > LINK_LOST_MS * 1000LL) {
            // The face went quiet: it rebooted, or its router moved it to another channel.
            ESP_LOGW(TAG, "lost the face, stopping and searching");
            s_locked = false;
            continue;
        }
        led(s_speaking || (now / 1000) % 2000 < 80);   // solid while speaking, else a short pulse
    }
}
