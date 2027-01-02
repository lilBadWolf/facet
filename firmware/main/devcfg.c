// The device's own settings, set from Studio (/api/device) and kept in NVS "dev": speaker
// volume, screen brightness and how a persona change looks (swipe or fade). (Its name lives beside them, in net.c.) Defaults: the
// CONFIG_FACET_VOLUME build option and full brightness, as before these were settable.
#include <string.h>
#include <stdlib.h>
#include "nvs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "sdkconfig.h"
#include "esp_timer.h"
#include "facet.h"

static const char *TAG = "devcfg";
static int s_volume = -1, s_bright = -1, s_fade = -1;

static int load(const char *key, int def, int lo, int hi)
{
    nvs_handle_t h;
    uint8_t v;
    int out = def;
    if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_u8(h, key, &v) == ESP_OK && v >= lo && v <= hi) out = v;
        nvs_close(h);
    }
    return out;
}

int dev_volume(void)
{
    if (s_volume < 0) s_volume = load("vol", CONFIG_FACET_VOLUME, 0, 100);
    return s_volume;
}

int dev_brightness(void)
{
    if (s_bright < 0) s_bright = load("bright", 100, DEV_BRIGHT_MIN, 100);
    return s_bright;
}

bool dev_fade(void)
{
    if (s_fade < 0) s_fade = load("fade", 0, 0, 1);
    return s_fade;
}

esp_err_t dev_set(int volume, int brightness, int fade)
{
    if ((volume != -1 && (volume < 0 || volume > 100)) ||
        (brightness != -1 && (brightness < DEV_BRIGHT_MIN || brightness > 100)) ||
        (fade != -1 && fade != 0 && fade != 1)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    if (volume >= 0 && volume != dev_volume()) err = nvs_set_u8(h, "vol", volume);
    if (err == ESP_OK && brightness >= 0 && brightness != dev_brightness()) err = nvs_set_u8(h, "bright", brightness);
    if (err == ESP_OK && fade >= 0 && fade != dev_fade()) err = nvs_set_u8(h, "fade", fade);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    if (volume >= 0 && volume != s_volume) { s_volume = volume; audio_set_volume(volume); }
    if (brightness >= 0 && brightness != s_bright) { s_bright = brightness; face_brightness_changed(); }
    if (fade >= 0) s_fade = fade;
    ESP_LOGI(TAG, "volume %d, brightness %d, %s", s_volume, s_bright, s_fade ? "fade" : "swipe");
    return ESP_OK;
}

// Idle lines' loudness, as a share of the volume (0..100, 100 until set): the speaker turns down
// to it while one plays (brain.c), so idle chatter can sit quieter than answers.
static int s_idle_vol = -1;

int dev_idle_volume(void)
{
    if (s_idle_vol < 0) s_idle_vol = load("ivol", 100, 0, 100);
    return s_idle_vol;
}

esp_err_t dev_set_idle_volume(int pct)
{
    if (pct < 0 || pct > 100) return ESP_ERR_INVALID_ARG;
    if (pct == dev_idle_volume()) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "ivol", pct);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_idle_vol = pct;
    ESP_LOGI(TAG, "idle lines at %d%% of the volume", pct);
    return ESP_OK;
}

// On battery the screen is no brighter than this, and half of it once left alone (face.c).
static int s_bat_bright = -1;

int dev_battery_brightness(void)
{
    if (s_bat_bright < 0) s_bat_bright = load("batbright", 60, DEV_BRIGHT_MIN, 100);
    return s_bat_bright;
}

esp_err_t dev_set_battery_brightness(int pct)
{
    if (pct < DEV_BRIGHT_MIN || pct > 100) return ESP_ERR_INVALID_ARG;
    if (pct == dev_battery_brightness()) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "batbright", pct);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err == ESP_OK) s_bat_bright = pct;
    return err;
}

// Asleep on battery, the round board switches itself off after this many minutes (main.c).
static int s_bat_sleep = -1;

int dev_battery_sleep(void)
{
    if (s_bat_sleep < 0) s_bat_sleep = load("batsleep", 10, 5, 15);
    return s_bat_sleep;
}

esp_err_t dev_set_battery_sleep(int minutes)
{
    if (minutes != 5 && minutes != 10 && minutes != 15) return ESP_ERR_INVALID_ARG;
    if (minutes == dev_battery_sleep()) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "batsleep", minutes);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err == ESP_OK) s_bat_sleep = minutes;
    return err;
}

// Idle lines' schedule, this board's own (Devices page): on or off, every min..max minutes, and
// quiet hours. Kept as one blob ("idle"); until it's set, the pack's settings.idle rules (brain.c).
// Plain ints: the idle task reads them while the web server may be writing them.
static dev_idle_t s_idle;
static bool s_idle_read;

static bool idle_valid(const dev_idle_t *d)
{
    return d->min_minutes >= 1 && d->min_minutes <= 240 && d->max_minutes >= d->min_minutes && d->max_minutes <= 240
        && d->quiet_start >= 0 && d->quiet_start < 24 * 60 && d->quiet_end >= 0 && d->quiet_end < 24 * 60;
}

bool dev_idle(dev_idle_t *out)
{
    if (!s_idle_read) {
        nvs_handle_t h;
        dev_idle_t d;
        size_t n = sizeof(d);
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_blob(h, "idle", &d, &n) == ESP_OK && n == sizeof(d) && idle_valid(&d)) { d.set = true; s_idle = d; }
            nvs_close(h);
        }
        s_idle_read = true;
    }
    if (out) *out = s_idle;
    return s_idle.set;
}

esp_err_t dev_set_idle(const dev_idle_t *d)
{
    if (!idle_valid(d)) return ESP_ERR_INVALID_ARG;
    dev_idle_t v = *d;
    v.set = true;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_blob(h, "idle", &v, sizeof(v));
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_idle = v;
    s_idle_read = true;
    ESP_LOGI(TAG, "idle lines %s, every %d-%d min, quiet hours %s %02d:%02d-%02d:%02d", v.enabled ? "on" : "off",
             v.min_minutes, v.max_minutes, v.quiet ? "on" : "off", v.quiet_start / 60, v.quiet_start % 60, v.quiet_end / 60, v.quiet_end % 60);
    return ESP_OK;
}

// On/off choices that otherwise come with the personas (the app's own settings): captions and
// listening for the answer to a question. -1 until set on this board (Devices page): then the
// pack's value rules. One u8 each in NVS: 0 or 1.
static int s_flag[DEV_FLAGS] = { -2, -2, -2, -2 };
static const char *const FLAG_KEYS[DEV_FLAGS] = { "capt", "follow", "chat", "moves" };

int dev_flag(dev_flag_t f)
{
    if (f < 0 || f >= DEV_FLAGS) return -1;
    if (s_flag[f] == -2) { int v = load(FLAG_KEYS[f], 255, 0, 1); s_flag[f] = v > 1 ? -1 : v; }   // 255: not set
    return s_flag[f];
}

esp_err_t dev_set_flag(dev_flag_t f, bool on)
{
    if (f < 0 || f >= DEV_FLAGS) return ESP_ERR_INVALID_ARG;
    if (dev_flag(f) == on) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, FLAG_KEYS[f], on);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_flag[f] = on;
    ESP_LOGI(TAG, "%s %s", FLAG_KEYS[f], on ? "on" : "off");
    return ESP_OK;
}

// Which way the face is turned: -1 by the IMU (the default), else 0..3 quarter turns clockwise,
// fixed. A u8 in NVS ("rot", 255 or missing: by the IMU).
static int s_rot = -2;

int dev_rotation(void)
{
    if (s_rot == -2) { int v = load("rot", 255, 0, 3); s_rot = v > 3 ? -1 : v; }
    return s_rot;
}

esp_err_t dev_set_rotation(int r)
{
    if (r < -1 || r > 3) return ESP_ERR_INVALID_ARG;
    if (dev_rotation() == r) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "rot", r < 0 ? 255 : r);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_rot = r;
    return ESP_OK;
}

// Which tools the chat model gets (brain.c tools_mode): 0 none, 1 the short list, 2 all; -1
// until set on this board (Devices page), when the pack's tools.mode rules. A u8 in NVS.
static int s_tmode = -2;

int dev_tools_mode(void)
{
    if (s_tmode == -2) { int v = load("tmode", 255, 0, 2); s_tmode = v > 2 ? -1 : v; }
    return s_tmode;
}

esp_err_t dev_set_tools_mode(int mode)
{
    if (mode < 0 || mode > 2) return ESP_ERR_INVALID_ARG;
    if (dev_tools_mode() == mode) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "tmode", mode);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_tmode = mode;
    ESP_LOGI(TAG, "tools: %s", mode == 2 ? "all" : mode == 1 ? "short list" : "none");
    return ESP_OK;
}

// The room it's in ("Kitchen"; "" for none): other Facets and the tool server see it (net.c's
// announcement, /api/info), so a persona knows where the others are. Same characters as a name.
// Two buffers, like the name (net.c): one that moves around changes it while others read it.
static char s_rooms[2][DEVICE_NAME_MAX + 1];
static volatile int s_room_at = -1;        // which one is live; -1: not read from NVS yet
static volatile int64_t s_room_changed;    // dev_room_now's, not in NVS yet; 0: nothing to write
#define ROOM_KEEP_US (30 * 1000000LL)      // it's written once it has stayed in one room this long

const char *dev_room(void)
{
    if (s_room_at < 0) {
        nvs_handle_t h;
        char *room = s_rooms[0];
        size_t n = sizeof(s_rooms[0]);
        room[0] = 0;
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_str(h, "room", room, &n) != ESP_OK || !net_name_valid(room)) room[0] = 0;
            nvs_close(h);
        }
        s_room_at = 0;
    }
    return s_rooms[s_room_at];
}

static esp_err_t room_write(const char *room)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = *room ? nvs_set_str(h, "room", room) : nvs_erase_key(h, "room");
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    return err;
}

static void room_swap(const char *room)
{
    int to = s_room_at == 0;
    strlcpy(s_rooms[to], room, sizeof(s_rooms[to]));
    s_room_at = to;
    ESP_LOGI(TAG, "room: %s", *room ? room : "(none)");
    net_announce();
}

// Set by hand (Devices page).
esp_err_t dev_set_room(const char *room)
{
    if (strlen(room) > DEVICE_NAME_MAX || (*room && !net_name_valid(room))) return ESP_ERR_INVALID_ARG;
    if (!strcmp(room, dev_room()) && !s_room_changed) return ESP_OK;
    esp_err_t err = room_write(room);
    if (err != ESP_OK) return err;
    s_room_changed = 0;
    room_swap(room);
    near_told();
    return ESP_OK;
}

bool dev_moves(void) { return dev_flag(DEV_MOVES) == 1; }

void dev_room_now(const char *room)
{
    if (strlen(room) > DEVICE_NAME_MAX || (*room && !net_name_valid(room)) || !strcmp(room, dev_room())) return;
    room_swap(room);
    s_room_changed = esp_timer_get_time();
}

void dev_room_keep(void)
{
    int64_t at = s_room_changed;
    if (!at || esp_timer_get_time() - at < ROOM_KEEP_US) return;
    room_write(dev_room());
    if (s_room_changed == at) s_room_changed = 0;
}

// Where it is in the world ("Springfield, IL"): set by hand (Devices page), else looked up from
// its internet address (brain.c: city-level, often a town or two off); GPS someday. Each turn's
// note tells the model, and a tool's location defaults to it. Kept in NVS ("place", "psrc":
// "set" or "ip"), so a board that starts offline still knows its last. One set by hand wins
// until cleared.
static char s_place[DEV_PLACE_MAX + 1], s_psrc[4];
static bool s_place_read;
static portMUX_TYPE s_place_mux = portMUX_INITIALIZER_UNLOCKED;

void dev_place(char *place, size_t n, char *src, size_t sn)
{
    if (!s_place_read) {
        char p[sizeof(s_place)] = "", s[sizeof(s_psrc)] = "";
        nvs_handle_t h;
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            size_t pl = sizeof(p), sl = sizeof(s);
            if (nvs_get_str(h, "place", p, &pl) != ESP_OK || nvs_get_str(h, "psrc", s, &sl) != ESP_OK) p[0] = s[0] = 0;
            nvs_close(h);
        }
        taskENTER_CRITICAL(&s_place_mux);
        strlcpy(s_place, p, sizeof(s_place)); strlcpy(s_psrc, s, sizeof(s_psrc));
        s_place_read = true;
        taskEXIT_CRITICAL(&s_place_mux);
    }
    taskENTER_CRITICAL(&s_place_mux);
    if (place) strlcpy(place, s_place, n);
    if (src) strlcpy(src, s_psrc, sn);
    taskEXIT_CRITICAL(&s_place_mux);
}

static bool place_valid(const char *p)
{
    if (strlen(p) > DEV_PLACE_MAX) return false;
    for (const unsigned char *c = (const unsigned char *)p; *c; c++) if (*c < 0x20 || *c == 0x7f) return false;
    return true;
}

esp_err_t dev_set_place(const char *place, const char *src)
{
    if (!place_valid(place) || (strcmp(src, "set") && strcmp(src, "ip") && strcmp(src, "gps"))) return ESP_ERR_INVALID_ARG;
    char was[DEV_PLACE_MAX + 1], wsrc[4];
    dev_place(was, sizeof(was), wsrc, sizeof(wsrc));
    if (strcmp(src, "set") && !strcmp(wsrc, "set")) return ESP_OK;    // set by hand: that stays
    if (!*place) src = "";                                            // cleared: looked up again
    if (!strcmp(place, was) && !strcmp(src, wsrc)) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    if (*place) { err = nvs_set_str(h, "place", place); if (err == ESP_OK) err = nvs_set_str(h, "psrc", src); }
    else { nvs_erase_key(h, "place"); nvs_erase_key(h, "psrc"); }
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    taskENTER_CRITICAL(&s_place_mux);
    strlcpy(s_place, place, sizeof(s_place)); strlcpy(s_psrc, src, sizeof(s_psrc));
    taskEXIT_CRITICAL(&s_place_mux);
    ESP_LOGI(TAG, "place: %s%s", *place ? place : "(none: looked up)", !strcmp(src, "ip") ? " (by internet address)" : "");
    return ESP_OK;
}

// The GIFs a persona may show (GIPHY's rating, mildest first) or "off" for none. G until set.
static const char *const GIF_RATINGS[] = { "g", "pg", "pg-13", "r", "off" };
static int s_gifs = -1;

const char *dev_gifs(void)
{
    if (s_gifs < 0) s_gifs = load("gifs", 0, 0, sizeof(GIF_RATINGS) / sizeof(*GIF_RATINGS) - 1);
    return GIF_RATINGS[s_gifs];
}

esp_err_t dev_set_gifs(const char *rating)
{
    int i = 0, n = sizeof(GIF_RATINGS) / sizeof(*GIF_RATINGS);
    while (i < n && strcmp(rating, GIF_RATINGS[i])) i++;
    if (i == n) return ESP_ERR_INVALID_ARG;
    if (!strcmp(rating, dev_gifs())) return ESP_OK;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(h, "gifs", i);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    s_gifs = i;
    ESP_LOGI(TAG, "GIFs: %s", rating);
    return ESP_OK;
}

// The PIN: 4 to 8 digits, or none. With one set, everything that changes the device over the
// network asks for it (server.c). Holding BOOT and Key3 together for PIN_CLEAR_MS clears it
// (main.c): whoever has the board in hand can always get back in.
static char s_pin[DEV_PIN_MAX + 1];
static bool s_pin_loaded;

const char *dev_pin(void)
{
    if (!s_pin_loaded) {
        nvs_handle_t h;
        size_t n = sizeof(s_pin);
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_str(h, "pin", s_pin, &n) != ESP_OK || !dev_pin_valid(s_pin)) s_pin[0] = 0;
            nvs_close(h);
        }
        s_pin_loaded = true;
    }
    return s_pin;
}

bool dev_pin_valid(const char *pin)
{
    size_t n = strlen(pin);
    if (n == 0) return true;                       // none
    if (n < DEV_PIN_MIN || n > DEV_PIN_MAX) return false;
    for (size_t i = 0; i < n; i++) if (pin[i] < '0' || pin[i] > '9') return false;
    return true;
}

esp_err_t dev_set_pin(const char *pin)
{
    if (!dev_pin_valid(pin)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = *pin ? nvs_set_str(h, "pin", pin) : nvs_erase_key(h, "pin");
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    strlcpy(s_pin, pin, sizeof(s_pin));
    s_pin_loaded = true;
    ESP_LOGI(TAG, "PIN %s", *pin ? "set" : "cleared");
    return ESP_OK;
}

// The model servers and the tool servers this board uses, in order (Devices page): JSON lists
// brain.c and mcp.c read and write (brain_set_servers and mcp_set_servers check them), each kept
// as one string ("srv", "tsrv"). NULL when there's none: then the pack's servers.
#define SRV_JSON_MAX 3000
typedef struct { const char *key; char *json; bool read; } kept_t;
static kept_t s_srv = { .key = "srv" }, s_tsrv = { .key = "tsrv" }, s_eyebot = { .key = "eyebot" };

static const char *kept(kept_t *k)
{
    if (!k->read) {
        k->read = true;
        nvs_handle_t h;
        size_t n = 0;
        if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_str(h, k->key, NULL, &n) == ESP_OK && n > 1 && n <= SRV_JSON_MAX && (k->json = malloc(n))
                && nvs_get_str(h, k->key, k->json, &n) != ESP_OK) { free(k->json); k->json = NULL; }
            nvs_close(h);
        }
    }
    return k->json;
}

static esp_err_t keep(kept_t *k, const char *json)
{
    if (json && strlen(json) >= SRV_JSON_MAX) return ESP_ERR_INVALID_SIZE;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    err = json && *json ? nvs_set_str(h, k->key, json) : nvs_erase_key(h, k->key);
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    kept(k);
    free(k->json);
    k->json = json && *json ? strdup(json) : NULL;
    return ESP_OK;
}

const char *dev_servers(void) { return kept(&s_srv); }
esp_err_t dev_set_servers(const char *json) { return keep(&s_srv, json); }
const char *dev_eyebot(void) { return kept(&s_eyebot); }
esp_err_t dev_set_eyebot(const char *json) { return keep(&s_eyebot, json); }
const char *dev_tool_servers(void) { return kept(&s_tsrv); }
esp_err_t dev_set_tool_servers(const char *json) { return keep(&s_tsrv, json); }
