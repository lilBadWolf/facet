// The VL53L7CX's 8x8 distances, made ready to send (tested on a computer by tests/test_zones.py).
#pragma once
#include <stdint.h>
#include <stdio.h>

// The sensor's zones in rows as seen from behind it, looking out (the order it hands them over in,
// checked with a hand in front of it; how it's mounted can still turn the picture);
// 0 = nothing seen there. Only a target it's sure of counts: status 5, or 9 (sure, but a wide echo).
static inline void zones_read(const int16_t *mm, const uint8_t *status, const uint8_t *targets, uint16_t out[64])
{
    for (int i = 0; i < 64; i++) {
        out[i] = targets[i] && (status[i] == 5 || status[i] == 9) && mm[i] > 0 ? (uint16_t)mm[i] : 0;
    }
}

// The one distance for everything that wants a number: the middle value of the middle 4x4 zones,
// which look at about the same spot a VL53L1X does. 0 when most of them see nothing.
static inline uint16_t zones_middle(const uint16_t g[64])
{
    uint16_t v[16];
    int n = 0;
    for (int i = 0; i < 16; i++) {
        uint16_t d = g[(2 + i / 4) * 8 + 2 + i % 4];
        if (!d) continue;
        int k = n++;
        for (; k && v[k - 1] > d; k--) v[k] = v[k - 1];
        v[k] = d;
    }
    return n >= 8 ? v[n / 2] : 0;
}

static inline uint16_t zones_nearest(const uint16_t g[64])
{
    uint16_t best = 0;
    for (int i = 0; i < 64; i++) if (g[i] && (!best || g[i] < best)) best = g[i];
    return best;
}

#define ZONES_TEXT (64 * 6 + 3)
static inline void zones_text(const uint16_t g[64], char out[ZONES_TEXT])
{
    int n = 0;
    for (int i = 0; i < 64; i++) n += snprintf(out + n, ZONES_TEXT - n, "%c%u", i ? ',' : '[', g[i]);
    snprintf(out + n, ZONES_TEXT - n, "]");
}
