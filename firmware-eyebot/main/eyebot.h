// EyeBot: a camera node for the house. Shared declarations.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "esp_wifi_types.h"
#include "cJSON.h"

#define NAME_MAX_LEN 32
#define DESC_MAX_LEN 80
#define URL_MAX_LEN 120
#define PIN_MIN 4
#define PIN_MAX 8

// ---- net.c: Wi-Fi (several known networks), the device's name, room, mDNS ----------------
void net_start(void);
bool net_connected(void);
esp_err_t net_provision(const char *ssid, const char *pass);   // try it now; keep it if it joins
esp_err_t net_known_add(const char *ssid, const char *pass);
bool net_known_forget(const char *ssid);
int net_scan(wifi_ap_record_t *out, int max);
cJSON *net_wifi_json(void);
void net_ip(char *out, size_t len);                             // "" when offline

const char *dev_name(void);         // "EyeBot 1A2B" until named
void dev_host(char *out, size_t len);   // eyebot-1a2b, or kitchen for one named "Kitchen"
const char *dev_room(void);
const char *dev_desc(void);
esp_err_t dev_set(const char *name, const char *room, const char *desc);   // NULL: unchanged
const char *dev_pin(void);
esp_err_t dev_set_pin(const char *pin);
bool dev_text_ok(const char *s, size_t max, bool name);
typedef enum { PIN_OK, PIN_WRONG, PIN_LOCKED } pin_result_t;
pin_result_t pin_try(const char *got);   // server.c: five wrong in a row and it refuses everyone for a minute
void net_announce(void);            // refresh the mDNS TXT records

// ---- improv.c: Wi-Fi setup over the USB serial port (the web flasher) ----------------------
void improv_start(void);

// ---- cam.c: the camera, its settings, frames shared by every viewer, motion -----------------
typedef struct frame {
    uint8_t *buf;
    size_t len;
    uint16_t w, h;
    uint32_t seq;
    int refs;
} frame_t;

typedef struct {
    uint8_t framesize;      // index into eye_sizes
    uint8_t quality;        // JPEG 10 (best) .. 40
    int8_t brightness, contrast, saturation;   // -2 .. 2
    bool hmirror, vflip;
    uint8_t light;          // flash LED while someone watches, 0..100 %
    bool motion;            // look for movement all the time
    uint8_t sensitivity;    // 1 low, 2 medium, 3 high
    uint8_t quiet_min;      // minutes without movement before the room counts as empty
    char tools[URL_MAX_LEN + 1];   // tool server base URL (motion reports), "" = none
    char facet[NAME_MAX_LEN + 1];  // the Facet this EyeBot belongs to (one enclosure): only it hears, "" = the room
} eye_settings_t;

typedef struct { const char *id; const char *label; int fs; } eye_size_t;
extern const eye_size_t eye_sizes[];
extern const int eye_nsizes;

esp_err_t eye_start(void);
void eye_stop(void);              // before a firmware update; only a restart brings the camera back
bool eye_ok(void);
const char *eye_sensor(void);
frame_t *eye_frame(uint32_t after, int timeout_ms);   // a frame newer than seq `after`, referenced
frame_t *eye_frame_lit(int timeout_ms);   // with the LED on, just for this picture
void eye_release(frame_t *f);
uint32_t eye_seq(void);
float eye_fps(void);
void eye_settings(eye_settings_t *out);
esp_err_t eye_apply(const cJSON *j);                   // partial update from the dashboard / API
cJSON *eye_json(void);
cJSON *motion_json(void);
void motion_start(void);
void resolve_local(const char *base, char *out, size_t len);   // http://x.local:1 -> http://<ip>:1

// ---- server.c / rtsp.c ------------------------------------------------------------------------
void server_start(void);
void rtsp_start(void);
int rtsp_clients(void);
