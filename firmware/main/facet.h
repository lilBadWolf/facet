// Facet firmware: shared declarations.
// Mirrors the browser implementation in web/ (brain.js, text.js, face.js).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "cJSON.h"
#include "esp_wifi_types.h"

// ---- audio (audio.c) --------------------------------------------------------
// Mic (ES7210) and speaker (ES8311) share one I2S clock, so both run at the TTS
// native 24 kHz: no resampling for playback, and Whisper accepts any rate.
#define AUDIO_RATE 24000

esp_err_t audio_init(int volume);
void audio_set_volume(int volume);   // 0..100, at once
void audio_record_start(void);
// Stops recording; returns a malloc'd 16-bit mono PCM buffer (caller frees).
int16_t *audio_record_stop(size_t *samples);
// Queue speech PCM (mono s16le @ AUDIO_RATE) for playback. Blocks when the buffer is full.
void audio_play(const int16_t *pcm, size_t samples);
// More of this line is on its way: if the sound runs dry meanwhile, the player waits until there's a
// fair piece of it again: one pause, not a stutter. False once all of it has come.
void audio_more(bool on);
typedef struct { int n, ms; } audio_gaps_t;
audio_gaps_t audio_gaps(void);   // how often that happened since the start, and how long it took in all
void audio_stop_playback(void);
bool audio_is_playing(void);
bool audio_here_within(int ms);  // this speaker (not an EyeBot's) was talking this lately
float audio_level(void);        // 0..1 envelope of what is playing now (lip-sync)
float audio_brightness(void);   // 0..1 spectral brightness proxy (ee vs oo)
float audio_mic_level(void);    // 0..1 while recording
bool audio_people_within(int ms);   // people were heard talking in this room (ears.h), this lately
float audio_mic_db(void);       // the room's sound level now, dBFS (about -90 quiet .. 0 loudest)
// Hands-free recording ended by the voice detector: waits up to wait_ms for speech, then
// stops silence_ms after it. Poll the result; on LISTEN_END take the words with audio_record_stop().
typedef enum { LISTEN_IDLE, LISTEN_WAITING, LISTEN_HEARD, LISTEN_END, LISTEN_TIMEOUT } listen_result_t;
void audio_listen_start(int wait_ms, int silence_ms);
listen_result_t audio_listen_result(void);
void audio_listen_cancel(void);

// ---- network (net.c) -----------------------------------------------------
void net_rest(bool on);        // lets the radio doze between messages (asleep on battery); changes only
void net_keep(void);            // writes the network last joined to flash, if it changed; from an internal stack
esp_err_t net_start(void);      // Wi-Fi STA + mDNS; blocks until connected or times out
#define DEVICE_NAME_MAX 24
const char *net_name(void);                 // the device's name, "Facet" when none is set
void net_host(char *out, size_t len);       // its mDNS host name: "kitchen-facet", or "facet"
bool net_name_valid(const char *name);
// The _facet._tcp announcement (mDNS): name, room, the persona showing and what this Facet can
// do, so other Facets and the tool server can find it. Call again when any of them changes.
void net_announce(void);
esp_err_t net_set_name(const char *name);   // "" clears it; renames on the network at once
bool net_connected(void);
bool net_wait(uint32_t ms);     // wait for an address (portMAX_DELAY: until there is one)
// Known networks (up to 8, NVS): the board joins the strongest in range.
// Join a new network now; added to the known list only once joined. Blocks up to ~30 s.
esp_err_t net_provision(const char *ssid, const char *pass);
esp_err_t net_known_add(const char *ssid, const char *pass);   // add or update, without joining
bool net_known_forget(const char *ssid);
cJSON *net_wifi_json(void);     // {networks: [names], max, current?, rssi?}: no passwords
int net_scan(wifi_ap_record_t *out, int max);   // nearby networks, strongest first
void improv_start(void);        // Wi-Fi setup over USB from the browser flasher (improv.c)
// Resolve "http://host.local:port/..." to "http://<ip>:port/..." via mDNS (lwIP can't).
// https:// URLs are left alone: their certificate names the host.
void net_resolve_url(const char *in, char *out, size_t out_len);
// Adds a server's key from the pack to a request, as web/auth.js reads it: a plain key is
// "Authorization: Bearer <key>", "Name: value" is that header. NULL or "" adds nothing.
struct esp_http_client;          // esp_http_client_handle_t, without its header (it declares send())
void http_auth(struct esp_http_client *h, const char *key);

// ---- link.c: ESP-NOW to body nodes (protocol: ../common/facet_link.h) ----
#include "facet_link.h"
esp_err_t link_start(void);                        // net_start() calls it once Wi-Fi is up
int link_send(link_role_t role, const char *json); // CMD to known nodes of a role; returns how many
void link_broadcast(const char *json);             // CMD to every node in range
int link_node_count(void);                         // nodes heard from recently

// ---- persona pack (pack.c) ------------------------------------------------
typedef struct {
    const char *id, *name, *greeting, *system_prompt, *model;
    const char *ref_clip, *ref_text;   // cloned voice: WAV path on /storage (NULL: Qwen's default voice)
    const char *voice;                 // voice name for speech models that don't clone ("": the pack's)
    float speed;
    bool tools;         // may use the tool server (persona "tools": false turns it off)
    cJSON *face;        // rig, palette, scanlines, rig_overrides
    cJSON *aliases;     // array of strings
    cJSON *idle_lines;  // array of strings said now and then while idle (may be NULL)
    cJSON *lookup_lines;   // said while a tool lookup runs, when ready-made (NULL: the pack's)
} persona_t;

esp_err_t pack_load(void);                  // LittleFS /storage/pack.json, else the embedded one
int pack_count(void);
const persona_t *pack_get(int i);
const persona_t *pack_find(const char *id);
const persona_t *pack_default(void);        // the last one used, else the pack's default
void pack_remember(const persona_t *p);     // starts on this one next boot
void pack_forget_last(void);                // a new pack: start on its default_persona
const cJSON *pack_settings(void);           // the "settings" object of pack.json
const char *pack_style_rules(void);
bool pack_captions(void);                   // show spoken lines as captions (the app's Settings)

// ---- text (text.c): port of web/text.js ---------------------------------------
typedef struct {
    char *buf; size_t len, cap;
    char pending[16]; bool in_think, thought;   // thought: some thinking was dropped
    int emitted;
} chunker_t;
size_t strip_thinking(char *s);             // the thinking out of a whole text, in place

typedef void (*segment_cb)(const char *text, const char *expr, void *ctx);
void chunker_init(chunker_t *c);
void chunker_feed(chunker_t *c, const char *delta, segment_cb cb, void *ctx);
void chunker_flush(chunker_t *c, segment_cb cb, void *ctx);
void chunker_free(chunker_t *c);
const persona_t *match_persona_switch(const char *text);
// Finds a switch phrase anywhere and copies the text before/after it (empty if none).
const persona_t *split_persona_switch(const char *text, char *before, size_t bn, char *after, size_t an);
bool is_sleep_command(const char *text);   // "go to sleep", "sleep now, Ada": the whole utterance
// "You're in the kitchen now": the room (true), as named; rooms: those known, one a line (NULL: none).
bool told_room(const char *text, const char *rooms, char *out, size_t n);

// ---- brain (brain.c): STT -> LLM stream -> TTS, straight to omlx -----------------
typedef enum { ST_IDLE, ST_LISTENING, ST_THINKING, ST_SPEAKING, ST_OFFLINE } face_state_t;

esp_err_t brain_init(void);
void brain_voice_turn(int16_t *pcm, size_t samples);   // takes ownership of pcm
// Something said at the EyeBot (remote.c); takes pcm. button: its talk button was held. main: it's this
// Facet that answers when the EyeBot itself is called.
void brain_there_turn(int16_t *pcm, size_t samples, bool button, bool main);
bool brain_there(void);               // what's being said answers someone at the EyeBot
// Can the board reach its model servers ({servers: [{jobs, url, status?, ms?, error?}]}), or the
// one given ({checked: {…}})? Blocks up to ~10 s a server, and needs a stack fit for TLS.
cJSON *brain_check(const char *base_url, const char *api_key);
esp_err_t brain_set_servers(const cJSON *list);   // POST /api/device "servers": kept, used from the next request
void brain_servers_info(cJSON *o);    // GET /api/info: "servers" (keys left out) and "server", the one in use
void brain_text_turn(const char *text);
bool client_url(const char *path, char *out, size_t n);   // the tool server's, with ?client=<this board's name>
void brain_relay(const char *from, const char *message);   // another Facet's persona asks this one to pass a message on
void brain_presence(const char *event, const char *names, int strangers, bool alone, bool greet);   // the tool server: someone came into this room, or it's empty
typedef struct { bool streamed; int letters, wait_ms, sound_ms, sent_ms, gaps, gap_ms; float pace; } voice_times_t;   // sent_ms: until it was asked; pace: how much
                                       // faster than it's said it came; gaps: times it ran dry
voice_times_t brain_voice_times(void);  // the last sentence: how long until its sound began
void brain_room(const cJSON *event);   // the tool server: another Facet in this room began or stopped talking
void brain_set_persona(const persona_t *p, bool greet);
const persona_t *brain_persona(void);
void brain_forget(void);              // a fresh conversation from the next turn (woken after a long sleep)
void brain_abort(void);
void brain_replay(void);               // say the last reply again, from the audio kept of it
bool brain_can_replay(void);
bool ui_asleep(void);                  // main.c: the face is asleep (the sleeping face, not listening)
void ui_sleep(void);                   // main.c: go to sleep (as holding Key3)
void ui_wake(void);                    // main.c: wake up and greet
void ui_wake_quiet(void);              // main.c: wake up without a greeting (something else is about to be said)
void ui_follow_up(void);               // main.c: a reply ended in a question; listen for the answer
bool ends_with_question(const char *text);   // text.c
// "Hey House, what's the time?" -> "what's the time?", the name alone -> "", not said to any of
// these names -> NULL (malloc'd). Like web/eyebot.js calledBy.
char *called_by(const char *text, const char *const *names, int nn);

// ---- face (face.c) ---------------------------------------------------------------
esp_err_t face_init(void);
void face_set_persona(const persona_t *p);
bool face_settled(void);   // the face is shown in full: no persona change, fade or slide under way
void face_swipe(int dir);   // direction of the next persona change: +1 next, -1 previous
void face_set_state(face_state_t s);
face_state_t face_get_state(void);        // the state most recently set
void face_set_expression(const char *expr);
void face_caption(const char *text);
void face_show_picture(uint16_t *px, int w, int h, int ms);   // takes px (RGB565); a tap closes it
void face_hide_picture(void);
void face_show_gif(const char *path, int ms);   // an animated GIF over the face ("A:/storage/...")
void face_set_awake(bool awake);       // asleep: NO SIGNAL, dimmed
void face_boot(int pct, int upto);     // boot progress: shows pct, creeps toward upto while waiting; -1 ends it
int face_lit(void);                  // the screen's brightness this moment, percent
void face_brightness_changed(void);  // dev_brightness() changed: the screen follows
// Device settings (devcfg.c, NVS "dev"), set from Studio's /api/device.
#define DEV_BRIGHT_MIN 10
int dev_volume(void);                 // 0..100, default CONFIG_FACET_VOLUME
int dev_brightness(void);             // DEV_BRIGHT_MIN..100, default 100
int dev_battery_brightness(void);     // the most on battery power, DEV_BRIGHT_MIN..100, default 60
esp_err_t dev_set_battery_brightness(int pct);
int dev_battery_sleep(void);          // minutes asleep on battery before the round board switches off: 5, 10 (default) or 15
esp_err_t dev_set_battery_sleep(int minutes);
bool dev_fade(void);                  // persona changes (and waking) fade through dark, not swipe
esp_err_t dev_set(int volume, int brightness, int fade);   // -1 leaves one as it is
int dev_idle_volume(void);            // idle lines' loudness, 0..100 % of dev_volume(); default 100
esp_err_t dev_set_idle_volume(int pct);
// Idle lines' schedule, this board's own (set from the Devices page). Quiet hours in minutes after midnight.
typedef struct { bool set, enabled, quiet; int16_t min_minutes, max_minutes, quiet_start, quiet_end; } dev_idle_t;
bool dev_idle(dev_idle_t *out);       // false (out unset: zeros) until set; then the pack's settings.idle no longer rules
esp_err_t dev_set_idle(const dev_idle_t *d);   // min 1..240, max min..240, quiet times 0..1439
// On/off choices otherwise sent with the personas, set per board (Devices page).
typedef enum { DEV_CAPTIONS, DEV_FOLLOW_UP, DEV_SMALLTALK, DEV_MOVES, DEV_FLAGS } dev_flag_t;
int dev_flag(dev_flag_t f);           // 1 on, 0 off, -1 not set on this board (the pack's setting rules)
esp_err_t dev_set_flag(dev_flag_t f, bool on);
bool dev_follow_up(void);             // main.c: listen for the answer to a question (this board's, else the pack's)
int dev_rotation(void);               // -1: turned by the IMU; 0..3 quarter turns clockwise, fixed
esp_err_t dev_set_rotation(int r);
int ui_ready_at(void);                  // main.c: ms from start-up until it could hear and talk
int face_shown_at(void);                // ms from start-up until the face showed (a round board; else 0)
int face_turned_deg(void);              // face.c: the how far clockwise it's turned, degrees
float face_down_deg(void);            // face.c: where gravity points in the screen's plane (NAN: lying flat)
int dev_tools_mode(void);             // tools the chat model gets: 2 all, 1 the short list, 0 none, -1 not set on this board
esp_err_t dev_set_tools_mode(int mode);
int tools_mode(void);                 // brain.c: this board's choice, else the pack's tools.mode
#define DEV_PLACE_MAX 63
// Where it is in the world ("Springfield, IL", "" unknown) and how it knows: "set" (Devices page)
// or "ip" (looked up from its internet address, roughly). Copies; any task.
void dev_place(char *place, size_t n, char *src, size_t sn);
esp_err_t dev_set_place(const char *place, const char *src);   // "" with "set": back to looking it up
const char *dev_room(void);           // the room it's in, "" when none is set
esp_err_t dev_set_room(const char *room);
bool dev_moves(void);                 // it moves around: its room can change, or be unknown
void dev_room_now(const char *room);  // it's somewhere else now (told, or found out): any task; kept a little later
void dev_room_keep(void);             // main.c's button task (internal stack): writes that to flash once it has settled
// near.c: finding its room by Bluetooth, for one that moves around.
void near_tick(int tick, bool quiet); // every second (brain.c); quiet: nothing being said or heard
bool near_on(void);                   // Bluetooth runs: Wi-Fi must keep dozing between beacons
void near_boot(void);                 // at startup: gives Bluetooth's memory back when it isn't used
bool near_needs_restart(void);        // it was just switched on, and that memory is gone
void near_told(void);                 // its room was just told, or set by hand
const char *near_rooms(void);         // the rooms in the house, one a line
cJSON *near_info(void);               // for /api/info
const char *dev_gifs(void);           // GIFs it may show: "g", "pg", "pg-13", "r" (GIPHY's ratings) or "off"
esp_err_t dev_set_gifs(const char *rating);
const char *dev_servers(void);        // this board's model server list (JSON), NULL: the pack's servers
esp_err_t dev_set_servers(const char *json);   // NULL or "" clears it
const char *dev_eyebot(void);         // the EyeBot it listens and speaks through (JSON, remote.c), NULL: none
esp_err_t dev_set_eyebot(const char *json);    // NULL clears it; an internal stack only
// remote.c: listening and speaking through an EyeBot, like web/eyebot.js.
void remote_start(void);
esp_err_t remote_set(const cJSON *j);  // {"name", "url", "pin", "listen", "speak"}, any of them, or null for none; any task
void remote_keep(void);               // main.c's button task (internal stack): writes that to flash
cJSON *remote_info(void);             // for /api/info
char *remote_use(const char *json);   // the tool eyebot_use chose: what the persona should know besides (malloc'd), or NULL
const char *remote_name(void);        // the EyeBot's
bool remote_connected(void);
bool remote_takes(bool there);        // what's said now goes out there, not here. there: it answers someone there
void remote_play(const int16_t *pcm, size_t samples);
void remote_hush(void);
const char *dev_tool_servers(void);   // this board's tool server list (JSON), NULL: the pack's tool server
esp_err_t dev_set_tool_servers(const char *json);   // NULL or "" clears it
#define DEV_PIN_MIN 4
#define DEV_PIN_MAX 8
const char *dev_pin(void);            // "" when there's none
bool dev_pin_valid(const char *pin);  // 4..8 digits, or "" (none)
esp_err_t dev_set_pin(const char *pin);
void face_progress(int pct, int upto);       // the boot box, headed RECEIVING, while Studio sends personas; -1 ends it
void face_progress_head(const char *text);   // the box's heading (a static string): RECEIVING, UPDATING
