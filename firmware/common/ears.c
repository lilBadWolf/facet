// Are people talking in this room? Port of web/ears.js, which explains it. Loudness only: nothing is
// kept, and nothing is sent anywhere.
#include "ears.h"
#include <math.h>

#define OVER_DB 10.f
#define MIN_DB -58.f
#define ENOUGH 700
#define MOST 1100

bool ears_feed(ears_t *e, float db)
{
    if (!e->have) { e->floor = db; e->have = true; }
    else e->floor += (db - e->floor) * (db < e->floor ? 0.3f : 0.002f);
    if (db > fmaxf(e->floor + OVER_DB, MIN_DB)) e->loud = e->loud + EARS_FRAME_MS > MOST ? MOST : e->loud + EARS_FRAME_MS;
    else e->loud = e->loud > EARS_FRAME_MS / 4 ? e->loud - EARS_FRAME_MS / 4 : 0;
    return e->loud >= ENOUGH;
}

void ears_skip(ears_t *e) { e->loud = 0; }
