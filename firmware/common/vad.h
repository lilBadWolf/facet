// Voice activity detection for "listen for the answer". Port of web/vad.js (keep in step).
#pragma once
#include <stdbool.h>

#define VAD_FRAME_MS 20

typedef enum { VAD_NONE, VAD_START, VAD_END, VAD_TIMEOUT } vad_event_t;

typedef struct {
    int wait_ms, silence_ms, max_ms;
    int t, loud, quiet, spoke;
    float floor;
    bool have_floor, talking, done;
} vad_t;

void vad_init(vad_t *v, int wait_ms, int silence_ms, int max_ms);
// One 20 ms frame's loudness in dBFS.
vad_event_t vad_feed(vad_t *v, float db);
