// Sound, on the board that has it (board.h, HAS_SOUND). Everything is 24 kHz, 16-bit, mono.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
#include "esp_err.h"

#define SOUND_RATE 24000
#define SOUND_FRAME 480              // 20 ms

// ---- sound.c: speaker, microphones, settings ----
typedef struct {
    uint8_t volume;                  // the speaker, 0..100
    uint8_t music;                   // music's share of it, 0..100
    bool listen;                     // the microphones: send what's said to the Facets that asked (off until switched on)
    char speech[121];                // speech server for announcements (OpenAI's API), "" = none
    char model[64], voice[48], key[128];
} sound_settings_t;
void sound_start(void);
void sound_settings(sound_settings_t *out);
esp_err_t sound_apply(const cJSON *j);
cJSON *sound_json(void);
// Two things can sound at once: a voice, and music under it. These wait while there's plenty queued
// already, and return false when it was stopped meanwhile.
typedef enum { OUT_VOICE, OUT_MUSIC } out_t;
uint32_t sound_gen(out_t which);      // changes when it's silenced: what began before that is refused
bool sound_put(out_t to, uint32_t gen, const int16_t *pcm, size_t samples);
void sound_flush(out_t which);       // silence it now
bool sound_playing(out_t which);
void sound_hold_music(bool hold);    // paused: what's queued stays

// What the microphones hear, as it happens. EAR_START: someone began talking (button: holding the
// talk button), then their voice in EAR_SOUND pieces, then EAR_END, or EAR_DROP: forget that one.
typedef enum { EAR_START, EAR_SOUND, EAR_END, EAR_DROP } ear_t;
void talk_ear(ear_t what, bool button, const int16_t *pcm, size_t samples);   // talk.c; mustn't wait

// ---- talk.c: Facets speaking and listening through this one (a WebSocket on port 81) ----
void talk_start(void);
int talk_listeners(void);            // Facets allowed to hear the microphones now
void talk_changed(void);             // the listening setting changed: tell them
cJSON *talk_json(void);

// ---- play.c: announcements and music ----
void play_start(void);
esp_err_t play_say(const char *text, const char *voice);   // made into speech by the speech server
esp_err_t play_url(const char *url);                       // an MP3 or WAV, over any music
esp_err_t radio(const char *action, const char *query, char *why, size_t n);   // play, next, pause, resume, stop
void radio_key(void);                // the PWR button: music on or off
cJSON *radio_json(void);
