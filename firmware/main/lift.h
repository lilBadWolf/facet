#pragma once
// Was it just lifted to be looked at? For a Facet someone carries, on a desk or round a neck. Moving isn't
// enough: on a necklace or a keychain it always moves. A look is: it's at a clearly different angle than it
// has rested at lately, tilted toward a face (neither hanging straight down nor lying flat), and held steady.
// Walking and swinging are never steady; sitting still, it hangs as it has been hanging.
#include <math.h>
#include <stdbool.h>

#define LIFT_ANGLE 25.0f        // degrees from how it has rested
#define LIFT_STEADY 0.05f       // g of jitter: a hand's, not a step's
#define LIFT_HELD 0.8f          // seconds
#define LIFT_REST 20.0f         // how slowly "how it has rested" follows, seconds

typedef struct { bool on; float f[3], rest[3], jitter, held; } lift_t;

static inline float lift_len(const float v[3]) { return sqrtf(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]); }

// Every reading of the accelerometer (g, in g; dt seconds since the last). True once per look.
static inline bool lift_step(lift_t *l, const float g[3], float dt)
{
    if (!l->on) { *l = (lift_t){ .on = true, .jitter = 1 }; for (int i = 0; i < 3; i++) l->f[i] = l->rest[i] = g[i]; return false; }
    float d[3], k = fminf(1, dt * 6), dot = 0;
    for (int i = 0; i < 3; i++) { d[i] = g[i] - l->f[i]; l->f[i] += d[i] * k; dot += l->f[i] * l->rest[i]; }
    l->jitter += (lift_len(d) - l->jitter) * fminf(1, dt * 3);
    float f = lift_len(l->f), r = lift_len(l->rest), tilt = f > 0 ? fabsf(l->f[2]) / f : 1;
    float angle = f > 0 && r > 0 ? acosf(fmaxf(-1, fminf(1, dot / (f * r)))) * 57.29578f : 0;
    for (int i = 0; i < 3; i++) l->rest[i] += (l->f[i] - l->rest[i]) * fminf(1, dt / LIFT_REST);
    bool look = angle > LIFT_ANGLE && l->jitter < LIFT_STEADY && fabsf(f - 1) < 0.12f && tilt > 0.25f && tilt < 0.95f;
    l->held = look ? l->held + dt : 0;
    if (l->held < LIFT_HELD) return false;
    l->on = false;
    return true;
}
