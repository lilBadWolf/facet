// Are people talking in this room? Port of web/ears.js (keep in step; the tests live there).
#pragma once
#include <stdbool.h>

#define EARS_FRAME_MS 20
#define PEOPLE_MS 30000                  // this long after the last of it, they're done

typedef struct { float floor; int loud; bool have; } ears_t;

bool ears_feed(ears_t *e, float db);     // one 20 ms frame's loudness in dBFS; true while there's talking
void ears_skip(ears_t *e);               // something of ours is making the sound
