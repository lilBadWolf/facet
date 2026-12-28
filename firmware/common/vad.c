// Voice activity detection: port of web/vad.js (the tests live there: tests/vad.test.js).
// It learns the room's noise floor while waiting; speech is START_DB over it for START_MS,
// silence is back within END_DB of it for silence_ms.
#include "vad.h"
#include <math.h>

#define CALIBRATE_MS 160   // the first frames only teach the floor (the speaker's tail fades)
#define START_DB 12.f
#define END_DB 6.f
#define START_MS 120
#define MIN_DB -62.f

void vad_init(vad_t *v, int wait_ms, int silence_ms, int max_ms)
{
    *v = (vad_t){ .wait_ms = wait_ms, .silence_ms = silence_ms, .max_ms = max_ms };
}

vad_event_t vad_feed(vad_t *v, float db)
{
    if (v->done) return VAD_NONE;
    v->t += VAD_FRAME_MS;
    if (!v->talking) {
        // Track the floor: down quickly, up slowly (so speech doesn't drag it up).
        if (!v->have_floor) { v->floor = db; v->have_floor = true; }
        else v->floor += (db - v->floor) * (db < v->floor ? 0.3f : 0.02f);
        if (v->t > CALIBRATE_MS && db > fmaxf(v->floor + START_DB, MIN_DB)) v->loud += VAD_FRAME_MS;
        else v->loud = 0;
        if (v->loud >= START_MS) { v->talking = true; v->spoke = v->loud; return VAD_START; }
        if (v->t >= v->wait_ms) { v->done = true; return VAD_TIMEOUT; }
        return VAD_NONE;
    }
    v->spoke += VAD_FRAME_MS;
    v->quiet = db > fmaxf(v->floor + END_DB, MIN_DB) ? 0 : v->quiet + VAD_FRAME_MS;
    if (v->quiet >= v->silence_ms || v->spoke >= v->max_ms) { v->done = true; return VAD_END; }
    return VAD_NONE;
}
