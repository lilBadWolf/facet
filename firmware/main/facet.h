// Facet firmware: shared declarations.
// Mirrors the browser implementation in web/ (brain.js, text.js, face.js).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "cJSON.h"

// ---- audio (audio.c) --------------------------------------------------------
// Mic (ES7210) and speaker (ES8311) share one I2S clock, so both run at the TTS
// native 24 kHz: no resampling for playback, and Whisper accepts any rate.
#define AUDIO_RATE 24000

esp_err_t audio_init(int volume);
void audio_record_start(void);
// Stops recording; returns a malloc'd 16-bit mono PCM buffer (caller frees).
int16_t *audio_record_stop(size_t *samples);
// Queue speech PCM (mono s16le @ AUDIO_RATE) for playback. Blocks when the buffer is full.
void audio_play(const int16_t *pcm, size_t samples);
void audio_stop_playback(void);
bool audio_is_playing(void);
float audio_level(void);        // 0..1 envelope of what is playing now (lip-sync)
float audio_brightness(void);   // 0..1 spectral brightness proxy (ee vs oo)
float audio_mic_level(void);    // 0..1 while recording
// Hands-free recording ended by the voice detector: waits up to wait_ms for speech, then
// stops silence_ms after it. Poll the result; on LISTEN_END take the words with audio_record_stop().
typedef enum { LISTEN_IDLE, LISTEN_WAITING, LISTEN_HEARD, LISTEN_END, LISTEN_TIMEOUT } listen_result_t;
void audio_listen_start(int wait_ms, int silence_ms);
listen_result_t audio_listen_result(void);
void audio_listen_cancel(void);

// ---- network (net.c) -----------------------------------------------------
esp_err_t net_start(void);      // Wi-Fi STA + mDNS; blocks until connected or times out
bool net_connected(void);
bool net_wait(uint32_t ms);     // wait for an address (portMAX_DELAY: until there is one)
// Try a new network; kept (NVS) only once joined, else the old one comes back. Blocks ~20 s.
esp_err_t net_provision(const char *ssid, const char *pass);
void improv_start(void);        // Wi-Fi setup over USB from the browser flasher (improv.c)
// Resolve "http://host.local:port/..." to "http://<ip>:port/..." via mDNS (lwIP can't).
void net_resolve_url(const char *in, char *out, size_t out_len);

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
    float speed;
    bool tools;         // may use the tool server (persona "tools": false turns it off)
    cJSON *face;        // rig, palette, scanlines, rig_overrides
    cJSON *aliases;     // array of strings
    cJSON *idle_lines;  // array of strings said now and then while idle (may be NULL)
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
    char pending[16]; bool in_think;
    int emitted;
} chunker_t;

typedef void (*segment_cb)(const char *text, const char *expr, void *ctx);
void chunker_init(chunker_t *c);
void chunker_feed(chunker_t *c, const char *delta, segment_cb cb, void *ctx);
void chunker_flush(chunker_t *c, segment_cb cb, void *ctx);
void chunker_free(chunker_t *c);
const persona_t *match_persona_switch(const char *text);
// Finds a switch phrase anywhere and copies the text before/after it (empty if none).
const persona_t *split_persona_switch(const char *text, char *before, size_t bn, char *after, size_t an);

// ---- brain (brain.c): STT -> LLM stream -> TTS, straight to omlx -----------------
typedef enum { ST_IDLE, ST_LISTENING, ST_THINKING, ST_SPEAKING, ST_OFFLINE } face_state_t;

esp_err_t brain_init(void);
void brain_voice_turn(int16_t *pcm, size_t samples);   // takes ownership of pcm
void brain_text_turn(const char *text);
void brain_set_persona(const persona_t *p, bool greet);
const persona_t *brain_persona(void);
void brain_abort(void);
void brain_replay(void);               // say the last reply again, from the audio kept of it
bool brain_can_replay(void);
bool ui_asleep(void);                  // main.c: the face is asleep (SLEEP banner, not listening)
void ui_follow_up(void);               // main.c: a reply ended in a question; listen for the answer
bool ends_with_question(const char *text);   // text.c

// ---- face (face.c) ---------------------------------------------------------------
esp_err_t face_init(void);
void face_set_persona(const persona_t *p);
void face_swipe(int dir);   // direction of the next persona change: +1 next, -1 previous
void face_set_state(face_state_t s);
face_state_t face_get_state(void);        // the state most recently set
void face_set_expression(const char *expr);
void face_caption(const char *text);
void face_set_awake(bool awake);       // asleep: NO SIGNAL, dimmed
void face_boot(int pct, int upto);     // boot progress: shows pct, creeps toward upto while waiting; -1 ends it
