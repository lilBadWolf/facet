// A Facet that moves around ("It moves around"), often on battery: when it sleeps, what wakes it, and saying
// hello to another Facet it comes close to. See nomad.h.
//
// How close: every board already says it's there once a second over ESP-NOW (link.c). How loud that arrives
// tells the distance, roughly: no Bluetooth needed in the ones that stay put, no room, and two that both move
// can meet. The words go through the tool server, as small talk does (room.c).
#include <string.h>
#include <strings.h>
#include <time.h>
#include "esp_attr.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "facet.h"
#include "lift.h"
#include "nomad.h"
#include "pmu.h"

static const char *TAG = "nomad";
#define SEC 1000000LL
#define CLOSE NOMAD_METRE                // dBm, smoothed: about within reach of each other
#define APART (-57)                     // quieter than this for APART_S: it has left again
#define CLOSE_S 3
#define APART_S 60
#define BACKUP_S 10                     // the one meant to begin didn't: the other does
#define MISSED_S 300                    // close this long without a good moment: let it be
#define AGAIN_S 3600                    // one hello an hour with the same Facet
#define IDLE_S 300                      // on battery, nobody using it this long: asleep
#define LOOK_S 20                       // lifted to look at, then left alone: back to sleep
#define HELLO_S 45                      // woken only to say hello: the same
#define LOOKS 3                         // looks in a row that came to nothing: it's being worn, so stop
#define LOOKS_S 1800                    // for this long, or until it's used

typedef struct { char client[DEVICE_NAME_MAX + 1], name[48]; uint8_t flags; float level; int64_t at, close, apart; bool met; } other_t;
typedef struct { uint32_t id, at; } hello_t;       // at: the real time, so it holds across being switched off

#define OTHERS 6
#define HELLOS 8
EXT_RAM_BSS_ATTR static other_t s_other[OTHERS];
static hello_t s_hello[HELLOS];
static volatile bool s_hello_changed;
static SemaphoreHandle_t s_lock;
static volatile uint8_t s_flags;
static volatile int64_t s_used_at, s_brief_until;
static volatile bool s_brief, s_lifted, s_doze;       // s_doze: asleep because nobody used it, not because it was told to
static volatile int s_looks;
static int64_t s_look_at;

static uint32_t id_of(const char *s) { uint32_t h = 2166136261u; for (; *s; s++) h = (h ^ (uint8_t)(*s | 32)) * 16777619u; return h ? h : 1; }

void nomad_init(void)
{
    s_lock = xSemaphoreCreateMutex();
    s_used_at = esp_timer_get_time();
    nvs_handle_t h;
    size_t n = sizeof(s_hello);
    if (nvs_open("dev", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_blob(h, "hellos", s_hello, &n) != ESP_OK || n != sizeof(s_hello)) memset(s_hello, 0, sizeof(s_hello));
    nvs_close(h);
}

void nomad_keep(void)
{
    if (!s_hello_changed) return;
    s_hello_changed = false;
    nvs_handle_t h;
    if (nvs_open("dev", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_blob(h, "hellos", s_hello, sizeof(s_hello));
    nvs_commit(h);
    nvs_close(h);
}

uint8_t nomad_flags(void) { return s_flags; }

void nomad_heard(const char *client, const char *name, uint8_t flags, int rssi)
{
    if (!s_lock || !*client || !strcasecmp(client, net_name())) return;
    int64_t now = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    other_t *o = NULL, *old = &s_other[0];
    for (int i = 0; i < OTHERS; i++) {
        if (!strcasecmp(s_other[i].client, client)) { o = &s_other[i]; break; }
        if (s_other[i].at < old->at) old = &s_other[i];
    }
    if (!o || now - o->at > APART_S * SEC) {
        o = o ? o : old;
        *o = (other_t){ .level = rssi };
        strlcpy(o->client, client, sizeof(o->client));
    }
    strlcpy(o->name, *name ? name : client, sizeof(o->name));
    o->flags = flags;
    o->level += (rssi - o->level) * 0.35f;
    o->at = now;
    xSemaphoreGive(s_lock);
}

static bool greeted(const char *client, uint32_t now)
{
    uint32_t id = id_of(client);
    for (int i = 0; i < HELLOS; i++) if (s_hello[i].id == id && now >= s_hello[i].at && now - s_hello[i].at < AGAIN_S) return true;
    return false;
}

void nomad_met(const char *client)
{
    if (!s_lock) return;
    uint32_t id = id_of(client), now = (uint32_t)time(NULL);
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < OTHERS; i++) if (!strcasecmp(s_other[i].client, client)) s_other[i].met = true;
    hello_t *h = &s_hello[0];
    for (int i = 0; i < HELLOS; i++) {
        if (s_hello[i].id == id) { h = &s_hello[i]; break; }
        if (s_hello[i].at < h->at) h = &s_hello[i];
    }
    if (h->id != id || now - h->at > 300) { *h = (hello_t){ id, now }; s_hello_changed = true; }   // not every line of a chat
    xSemaphoreGive(s_lock);
}

// Another Facet has come close: whom to say hello to now, if anyone.
static bool someone(char *client, char *name, size_t n)
{
    int64_t now = esp_timer_get_time();
    uint32_t clock = (uint32_t)time(NULL);
    bool found = false, moves = dev_moves();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < OTHERS && !found; i++) {
        other_t *o = &s_other[i];
        if (!*o->client || now - o->at > APART_S * SEC) continue;
        if (o->level < APART) { o->close = 0; if (!o->apart) o->apart = now; else if (now - o->apart > APART_S * SEC) o->met = false; }
        else o->apart = 0;
        if (o->level >= CLOSE) { if (!o->close) { o->close = now; ESP_LOGI(TAG, "%s is close (%.0f dBm)", o->client, o->level); } }
        else if (o->level < CLOSE - 5) o->close = 0;
        if (!o->close || o->met || clock < 1700000000u) continue;
        bool theirs = o->flags & NOMAD_MOVES;
        if (!moves && !theirs) continue;          // both stay put: always been beside each other
        if (now - o->close > MISSED_S * SEC || greeted(o->client, clock)) { o->met = true; continue; }
        // The one that came begins; both moving, the first by name. The other, if that one doesn't.
        bool first = moves != theirs ? moves : strcasecmp(net_name(), o->client) < 0;
        if (now - o->close < (CLOSE_S + (first ? 0 : BACKUP_S)) * SEC || !(o->flags & NOMAD_OPEN)) continue;
        strlcpy(client, o->client, n);
        strlcpy(name, o->name, n);
        found = true;
    }
    xSemaphoreGive(s_lock);
    return found;
}

void nomad_used(void) { s_used_at = esp_timer_get_time(); s_brief = s_doze = false; s_looks = 0; }
void nomad_slept(void) { s_brief = s_doze = false; }
bool nomad_dozing(void) { return s_doze; }
bool nomad_brief(void) { return s_brief; }
void nomad_wake_briefly(int seconds)
{
    s_brief_until = esp_timer_get_time() + seconds * SEC;
    if (!ui_asleep()) return;
    s_brief = true;
    ui_wake_quiet();
}

void nomad_motion(const float g[3], float dt)
{
    static lift_t lift;
    if (!ui_asleep() || !dev_moves()) { lift.on = false; return; }
    if (lift_step(&lift, g, dt)) s_lifted = true;
}

void nomad_tick(void)
{
    static bool was_usb;
    if (!s_lock) return;
    int64_t now = esp_timer_get_time();
    bool moves = dev_moves(), asleep = ui_asleep();
    s_flags = (moves ? NOMAD_MOVES : 0) | (brain_sociable() && (!asleep || (moves && s_doze)) ? NOMAD_OPEN : 0);
    pmu_state_t b = pmu_state();
    if (b.usb != was_usb) { was_usb = b.usb; if (!asleep) nomad_used(); }
    if (s_lifted) {
        s_lifted = false;
        if (now - s_look_at > LOOKS_S * SEC) s_looks = 0;
        if (asleep && s_looks < LOOKS) {
            ESP_LOGI(TAG, "lifted: awake for a look");
            s_looks = s_looks + 1;
            s_look_at = now;
            nomad_wake_briefly(LOOK_S);
            return;
        }
    }
    bool still = !asleep && face_get_state() == ST_IDLE && !audio_is_playing();
    if (still && s_brief && now > s_brief_until) { ESP_LOGI(TAG, "left alone: back to sleep"); bool doze = s_doze; ui_sleep(); s_doze = doze; return; }
    if (still && !s_brief && moves && b.fitted && !b.usb && now - s_used_at > IDLE_S * SEC && now > s_brief_until) {
        ESP_LOGI(TAG, "on battery and not used: asleep");
        s_doze = true;
        ui_sleep();
        return;
    }
    char client[48], name[48];
    static char woke[48];
    static int64_t woke_at, listen_until;
    if (now > listen_until && brain_can_greet() && someone(client, name, sizeof(client))) {
        if (asleep) {                                    // first awake, and a moment to hear whether people are talking
            if (!strcmp(woke, client) && now - woke_at < 600 * SEC) return;      // it did, and there was no good moment
            strlcpy(woke, client, sizeof(woke));
            woke_at = now;
            listen_until = now + 5 * SEC;
            nomad_wake_briefly(HELLO_S);
            return;
        }
        ESP_LOGI(TAG, "saying hello to %s (%s)", name, client);
        nomad_wake_briefly(HELLO_S);
        if (brain_greet_facet(client, name)) nomad_met(client);
    }
}

cJSON *nomad_json(void)
{
    cJSON *l = cJSON_CreateArray();
    if (!s_lock) return l;
    int64_t now = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < OTHERS; i++) {
        if (!*s_other[i].client || now - s_other[i].at > 30 * SEC) continue;
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "client", s_other[i].client);
        cJSON_AddStringToObject(o, "name", s_other[i].name);
        cJSON_AddNumberToObject(o, "dbm", (int)s_other[i].level);
        cJSON_AddBoolToObject(o, "close", s_other[i].close != 0);
        cJSON_AddItemToArray(l, o);
    }
    xSemaphoreGive(s_lock);
    return l;
}
