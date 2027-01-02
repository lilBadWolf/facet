// Facet: the Waveshare board as the face, ears and mouth of local models on omlx.
//
// Controls: hold the screen to talk; swipe left/right to change persona.
// The Key3 button (GPIO18): tap to replay the last reply; hold 1 s to sleep (screen dark, not
// listening, reminders wait). Asleep, a tap of the button or the screen wakes it.
// The BOOT button (GPIO0): tap for the next persona; hold a moment to listen hands-free (it ends
// when you go quiet; press BOOT again to cancel). Both buttons held 5 s clear the device PIN.
// When the persona ends on a question, it listens for the answer without a touch (follow_task).
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "esp_ota_ops.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "nvs_flash.h"
#include "stuck.h"
#include "esp_netif_sntp.h"
#include <time.h>
#include "facet.h"
#include "room.h"
#include "pmu.h"
#include "imu.h"
#include "nomad.h"
#include "server.h"
#include "board.h"
#include "storage.h"
#include "ready.h"
#include "wyoming.h"

static const char *TAG = "main";
#define KEY3 BOARD_KEY3             // "Key3" user button; on a board without one, the PWR button
#define BOOT_KEY GPIO_NUM_0         // BOOT: only a strapping pin at reset; after that a free button
#define LISTEN_MS 250               // BOOT held this long starts listening; shorter is a tap
#define HOLD_MS 1000                // a press this long is "hold": sleep or wake
#define TAP_MS 30                   // shorter is contact bounce
#define PIN_CLEAR_MS 5000           // BOOT and Key3 held together this long clear the device PIN

static volatile bool s_talking, s_asleep, s_swallow;
static volatile bool s_follow_want, s_following;   // a question was asked / listening for its answer
static volatile bool s_following_auto;             // listening on its own, not because BOOT asked
static volatile bool s_ready;                      // started: it can hear and answer
static volatile int s_ready_at;
int ui_ready_at(void) { return s_ready_at; }
static volatile bool s_listen_want;                // BOOT asked it to listen

static void follow_stop(void)
{
    s_follow_want = s_listen_want = false;
    if (s_following) { s_following = false; audio_listen_cancel(); }
}

bool ui_asleep(void) { return s_asleep; }

// Sleep is the app's power-off: quiet, dark and off the mic. Waking greets, like Power on.
static void set_asleep_greet(bool on, bool greet);
static void set_asleep(bool on) { set_asleep_greet(on, true); }
// Asleep this long: waking starts a fresh conversation (a nap keeps it). Like web/app.js FRESH_AFTER.
#define FRESH_AFTER_US (3LL * 3600 * 1000000)
static int64_t s_slept_at;
static void set_asleep_greet(bool on, bool greet)
{
    if (on == s_asleep) return;
    if (on) {
        nomad_slept();
        s_asleep = true;
        s_slept_at = esp_timer_get_time();
        follow_stop();
        if (s_talking) { s_talking = false; size_t n; free(audio_record_stop(&n)); }
        brain_abort();
        face_caption("");
        face_set_state(ST_IDLE);
        face_set_awake(false);
        ESP_LOGI(TAG, "asleep");
    } else {
        if (!nomad_brief()) nomad_used();                // not for a look or a hello: those end by themselves
        face_set_awake(true);
        face_set_state(ST_IDLE);
        s_asleep = false;
        ESP_LOGI(TAG, "awake");
        if (s_slept_at && esp_timer_get_time() - s_slept_at > FRESH_AFTER_US) brain_forget();
        brain_set_persona(brain_persona(), greet);
    }
}

void ui_sleep(void) { set_asleep(true); }
void ui_wake(void) { set_asleep(false); }
void ui_wake_quiet(void) { set_asleep_greet(false, false); }

// Stops recording and drops it: the press wasn't for talking after all.
static void ptt_cancel(void)
{
    if (!s_talking) return;
    s_talking = false;
    size_t n;
    free(audio_record_stop(&n));
    face_set_state(ST_IDLE);
}

void ui_ptt(bool down)
{
    if (!s_ready) return;
    nomad_used();
    // Asleep, touching the screen wakes it; that touch isn't also the start of talking.
    if (down && s_asleep) { s_swallow = true; set_asleep(false); return; }
    if (s_swallow) { if (!down) s_swallow = false; return; }
    if (down) follow_stop();                 // holding to talk takes over from listening
    if (down && !s_talking) {
        s_talking = true;
        brain_abort();                       // barge-in: talking cuts off speech
        audio_record_start();
        face_set_state(ST_LISTENING);
    } else if (!down && s_talking) {
        s_talking = false;
        size_t n;
        int16_t *pcm = audio_record_stop(&n);
        if (!pcm || n < AUDIO_RATE * 3 / 10) {   // < 0.3 s: treat as an accidental tap
            free(pcm);
            face_set_state(ST_IDLE);
            return;
        }
        brain_voice_turn(pcm, n);
    }
}

void ui_next_persona(int dir)
{
    if (s_asleep || !s_ready) return;
    follow_stop();
    int count = pack_count(), cur = 0;
    for (int i = 0; i < count; i++) if (pack_get(i) == brain_persona()) cur = i;
    face_swipe(dir);
    brain_set_persona(pack_get((cur + dir + count) % count), true);
}

// ---- listen for the answer ----------------------------------------------------------------
// brain.c calls ui_follow_up() when a reply that ended in "?" has finished playing. This waits a
// moment for the room to go quiet, then records until the voice detector hears an answer and
// silence after it (audio.c), and hands the words to the brain like a released hold. Anything
// else that changes the face (a touch, a swipe, sleep, an announcement) ends the wait.
static bool follow_enabled(int *wait_ms, int *silence_ms)
{
    const cJSON *l = cJSON_GetObjectItem(pack_settings(), "listen");
    const cJSON *w = cJSON_GetObjectItem(l, "wait_ms"), *q = cJSON_GetObjectItem(l, "silence_ms");
    *wait_ms = cJSON_IsNumber(w) ? w->valueint : 5000;
    *silence_ms = cJSON_IsNumber(q) ? q->valueint : 800;
    return dev_follow_up();
}

// Listen for the answer: this board's own choice (Devices page) when set, else the pack's.
bool dev_follow_up(void)
{
    int own = dev_flag(DEV_FOLLOW_UP);
    if (own >= 0) return own;
    return !cJSON_IsFalse(cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "listen"), "follow_up"));
}

void ui_follow_up(void) { if (!s_asleep && !s_talking) s_follow_want = true; }

// BOOT's listening: as for an answer, but asked for, so it doesn't need the follow-up setting and
// it cuts off the persona if it's speaking. Ends by itself when you go quiet.
static void ui_listen(void) { nomad_used(); if (!s_asleep && !s_talking) s_listen_want = true; }
static bool ui_listening(void) { return s_following || s_listen_want; }

static void follow_task(void *arg)
{
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(50));
        if (s_listen_want && !s_following) {
            s_listen_want = s_follow_want = false;
            int wait_ms, silence_ms;
            follow_enabled(&wait_ms, &silence_ms);
            if (audio_is_playing() || face_get_state() == ST_SPEAKING || face_get_state() == ST_THINKING) {
                brain_abort();                       // barge-in, as holding the screen does
                vTaskDelay(pdMS_TO_TICKS(200));      // the speaker's tail fades
            }
            if (s_asleep || s_talking) continue;
            s_following = true;
            s_following_auto = false;
            audio_listen_start(wait_ms, silence_ms);
            face_set_state(ST_LISTENING);
            ESP_LOGI(TAG, "listening (BOOT)");
            continue;
        }
        if (s_follow_want && !s_following) {
            s_follow_want = false;
            int wait_ms, silence_ms;
            if (!follow_enabled(&wait_ms, &silence_ms)) continue;
            vTaskDelay(pdMS_TO_TICKS(250));           // the speaker's last word fades
            if (s_asleep || s_talking || face_get_state() != ST_IDLE || audio_is_playing() || room_speaking()) continue;
            s_following = s_following_auto = true;
            audio_listen_start(wait_ms, silence_ms);
            face_set_state(ST_LISTENING);
            ESP_LOGI(TAG, "listening for the answer");
            continue;
        }
        if (!s_following) continue;
        if (face_get_state() != ST_LISTENING) { follow_stop(); continue; }   // something else took over
        if (s_following_auto && room_speaking()) {                           // another Facet's voice isn't the answer
            follow_stop();
            face_set_state(ST_IDLE);
            continue;
        }
        listen_result_t r = audio_listen_result();
        if (r == LISTEN_END) {
            s_following = false;
            size_t n;
            int16_t *pcm = audio_record_stop(&n);
            if (pcm && n >= AUDIO_RATE * 3 / 10) { ESP_LOGI(TAG, "heard an answer"); brain_voice_turn(pcm, n); }
            else { free(pcm); face_set_state(ST_IDLE); }
        } else if (r == LISTEN_TIMEOUT) {
            s_following = false;
            audio_listen_cancel();
            ESP_LOGI(TAG, "no answer");
            face_set_state(ST_IDLE);
        }
    }
}

// Key3 (PWR where there's no Key3): tap = replay (or wake), hold = sleep (or wake). Hold acts at 1 s, without waiting
// for the release, so you know when to let go.
// BOOT: tap = next persona (or wake); hold LISTEN_MS = listen, hands free: let go and talk, and
// it ends when you go quiet (asleep, the hold just wakes it). While it listens, a press of BOOT
// cancels it.
// Without a Key3, PWR is like a phone's: tap = sleep or wake, hold OFF_MS = off (as you let go); the
// next press starts the board. BOOT is push-to-talk: hold it while talking, let go for the answer; its
// tap says the last line again (swipe to change persona).
// There, asleep on battery is light at first (a very dim face, the radio dozing): a touch, a button or
// someone coming in wakes it. After dev_battery_sleep() minutes it's off: the deepest sleep there is.
// Both together for PIN_CLEAR_MS: clears the device PIN (whoever has the board in hand can always
// get back in). Nothing else holds both, so it never goes off by accident; once both are down
// neither does anything else (listening BOOT started is cancelled) until both are let go.
#define OFF_MS 2000
static void sleep_battery(void)
{
    static int64_t since, looked;
    int64_t now = esp_timer_get_time();
    if (!s_asleep) { if (!nomad_brief()) since = 0; looked = 0; net_rest(false); return; }   // a look or a hello doesn't start it over
    if (looked && now - looked < 1000000) return;
    looked = now;
    bool battery = pmu_on_battery();
    net_rest(battery);
    if (!battery) since = 0;
    else if (!since) since = now;
    else if (KEY3 < 0 && now - since >= dev_battery_sleep() * 60000000LL) { since = 0; pmu_off(); }
}

static void button_task(void *arg)
{
    gpio_config_t io = { .pin_bit_mask = (KEY3 >= 0 ? 1ULL << (KEY3 & 63) : 0) | (1ULL << BOOT_KEY), .mode = GPIO_MODE_INPUT,
                         .pull_up_en = GPIO_PULLUP_ENABLE };
    gpio_config(&io);
    if (KEY3 < 0) pmu_key_init();
    bool was = false, held = false, k_used = false;
    bool b_was = false, b_held = false, b_used = false;
    bool both_was = false, cleared = false;
    TickType_t t0 = 0, b_t0 = 0, both_t0 = 0;
    for (;;) {
        TickType_t now = xTaskGetTickCount();
        bool b_down = gpio_get_level(BOOT_KEY) == 0, down = KEY3 < 0 ? pmu_key_down() : gpio_get_level(KEY3) == 0;
        if (b_down && !b_was) {
            b_t0 = now; b_held = false; b_used = false;
            if (KEY3 < 0) {                   // recording from the press on, so the first word is in it
                b_used = s_asleep;            // only wakes it
                if (s_asleep) set_asleep(false);
                else if (!down) ui_ptt(true);
            } else if (ui_listening()) { follow_stop(); face_set_state(ST_IDLE); b_used = true; }   // cancel
        }
        if (down && !was) { t0 = now; held = false; k_used = false; }

        // Both held: the PIN reset, and nothing else.
        bool both = b_down && down;
        if (both && !both_was) {
            both_t0 = now; cleared = false;
            b_used = k_used = true;
            if (KEY3 < 0) ptt_cancel();
            if (b_held && ui_listening()) { follow_stop(); face_set_state(ST_IDLE); }
            b_held = false;
        }
        if (both && !cleared && now - both_t0 >= pdMS_TO_TICKS(PIN_CLEAR_MS)) {
            cleared = true;
            if (*dev_pin() && dev_set_pin("") == ESP_OK) face_caption("PIN cleared. Set a new one from the Studio.");
            else face_caption("This Facet has no PIN.");
        }
        both_was = both;

        if (KEY3 < 0 && !b_down && b_was && !b_used) {
            if (now - b_t0 >= pdMS_TO_TICKS(LISTEN_MS)) ui_ptt(false);
            else {
                ptt_cancel();
                if (now - b_t0 >= pdMS_TO_TICKS(TAP_MS)) brain_replay();
            }
            b_used = true;
        }
        if (KEY3 >= 0 && b_down && !b_used && !down && !b_held && now - b_t0 >= pdMS_TO_TICKS(LISTEN_MS)) {
            b_held = true;                    // held: listen (or wake), on the spot, not at the release
            if (s_asleep) set_asleep(false);
            else ui_listen();
        }
        if (!b_down && b_was && !b_used && !b_held) {
            if (now - b_t0 >= pdMS_TO_TICKS(TAP_MS)) {
                if (s_asleep) set_asleep(false);
                else ui_next_persona(1);
            }
        }
        b_was = b_down;

        if (KEY3 < 0 && down && !k_used && !b_down && !held && now - t0 >= pdMS_TO_TICKS(OFF_MS)) { held = true; set_asleep(true); }
        if (KEY3 < 0 && !down && was && held && !k_used) pmu_off();      // let go: a held PWR would start it again
        if (KEY3 >= 0 && down && !k_used && !b_down && !held && now - t0 >= pdMS_TO_TICKS(HOLD_MS)) { held = true; set_asleep(!s_asleep); }
        if (!down && was && !k_used && !held && now - t0 >= pdMS_TO_TICKS(TAP_MS)) {
            if (KEY3 < 0) set_asleep(!s_asleep);
            else if (s_asleep) set_asleep(false);
            else { follow_stop(); brain_replay(); }
        }
        was = down;
        sleep_battery();
        net_keep();
        nomad_keep();
        remote_keep();
        dev_room_keep();                      // here for the internal stack: it writes flash
        vTaskDelay(pdMS_TO_TICKS(15));
    }
}

// A firmware fresh from an update over Wi-Fi (server.c /api/ota) boots on probation: until it
// says it's good, any restart goes back to the old one. It's good once its web server is up (so
// Studio can reach it), or after a minute without crashing (a router that's down isn't its fault).
static void mark_good(void)
{
    esp_ota_img_states_t st;
    if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &st) == ESP_OK && st == ESP_OTA_IMG_PENDING_VERIFY
        && esp_ota_mark_app_valid_cancel_rollback() == ESP_OK)
        ESP_LOGI(TAG, "new firmware marked good");
}

static void mark_good_later(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(60000));
    mark_good();
    vTaskDelete(NULL);
}

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ESP_ERROR_CHECK(nvs_flash_init());
    }
    stuck_init();
    near_boot();
    improv_start();   // Wi-Fi setup over USB answers from the first second, as the flasher expects
    // Internal stack: it reads and writes flash (otadata), and a task with a PSRAM stack can't
    // touch flash (the cache is frozen meanwhile: assert in esp_cache_freeze_caches_disable_interrupts).
    xTaskCreate(mark_good_later, "ota_ok", 3072, NULL, 2, NULL);
    // Power chip first: the display and radio draw more than its defaults allow on USB alone.
    if (pmu_init() != ESP_OK) ESP_LOGW(TAG, "power chip not configured; carrying on");
    imu_init();
    storage_init();   // the pack, voices and faces sent from Studio (the built-in pack if none)
    ready_init();     // a microSD card, if one is in: ready-made lines from Studio
    ESP_ERROR_CHECK(pack_load());
    ESP_ERROR_CHECK(face_init());   // shows the boot progress box
    face_set_persona(pack_default());
    face_set_state(ST_OFFLINE);
    face_boot(12, 18);
    ESP_ERROR_CHECK(audio_init(dev_volume()));   // CONFIG_FACET_VOLUME until Studio sets one
    face_boot(25, 30);
    face_boot(30, 80);              // joining Wi-Fi: the long wait

    esp_err_t net = net_start();
    if (net != ESP_OK) {
        // NO SIGNAL until there is a network: the router comes back, or one is set up over USB.
        face_boot(-1, 0);
        face_caption(net == ESP_ERR_INVALID_STATE ? "No Wi-Fi yet. Set it up over USB from the flasher."
                                                  : "Can't reach the Wi-Fi. Still trying.");
        ESP_LOGE(TAG, "network unavailable; waiting");
        net_wait(portMAX_DELAY);
        face_caption("");
    }
    face_boot(85, 90);
    // The clock, for the date line in every prompt: network time, in the zone Studio sent.
    const char *tz = cJSON_GetStringValue(cJSON_GetObjectItem(pack_settings(), "time_zone"));
    setenv("TZ", tz && *tz ? tz : "UTC0", 1);
    tzset();
    esp_sntp_config_t sntp = ESP_NETIF_SNTP_DEFAULT_CONFIG("pool.ntp.org");
    esp_netif_sntp_init(&sntp);
    remote_start();   // the EyeBot it listens and speaks through, if one was chosen
    server_start();   // Studio's "Send to device"
    mark_good();
    wyoming_start();  // Home Assistant: an Assist device it can send announcements to
    ESP_ERROR_CHECK(brain_init());
    face_boot(95, 98);
    xTaskCreate(button_task, "key3", 3072, NULL, 4, NULL);   // internal stack: clearing the PIN writes flash
    xTaskCreatePinnedToCoreWithCaps(follow_task, "follow", 3072, NULL, 4, NULL, 1, MALLOC_CAP_SPIRAM);
    face_set_state(ST_IDLE);
    s_ready_at = (int)(esp_timer_get_time() / 1000);
    s_ready = true;
    face_boot(100, 100);
    brain_set_persona(pack_default(), true);   // greet
    ESP_LOGI(TAG, "internal RAM free: %u bytes (largest block %u), PSRAM free: %u",
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
             (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL),
             (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));
}
