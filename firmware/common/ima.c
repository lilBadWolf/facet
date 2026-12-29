// 16-bit sound -> IMA ADPCM WAV: see ima.h.
#include "ima.h"
#include <string.h>

size_t ima_size(int samples) { return IMA_HEAD + (size_t)((samples + IMA_SAMPLES - 1) / IMA_SAMPLES) * IMA_BLOCK; }

static void put32(uint8_t *p, uint32_t v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }
void ima_head(uint8_t *h, int samples, int rate)
{
    uint32_t data = ima_size(samples) - IMA_HEAD;
    memcpy(h, "RIFF", 4); put32(h + 4, IMA_HEAD - 8 + data); memcpy(h + 8, "WAVEfmt ", 8); put32(h + 16, 20);
    put32(h + 20, 0x11 | 1 << 16); put32(h + 24, rate); put32(h + 28, (uint32_t)((uint64_t)rate * IMA_BLOCK / IMA_SAMPLES));
    put32(h + 32, IMA_BLOCK | 4 << 16); put32(h + 36, 2 | IMA_SAMPLES << 16);
    memcpy(h + 40, "fact", 4); put32(h + 44, 4); put32(h + 48, samples); memcpy(h + 52, "data", 4); put32(h + 56, data);
}

static int ima_nibble(int s, int *pred, int *idx)
{
    static const int16_t STEP[89] = {7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,
        173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,
        3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,
        29794,32767};
    static const int8_t MOVE[8] = {-1, -1, -1, -1, 2, 4, 6, 8};
    int step = STEP[*idx], d = s - *pred, n = 0, by = step >> 3;
    if (d < 0) { n = 8; d = -d; }
    for (int bit = 4; bit; bit >>= 1, step >>= 1) if (d >= step) { n |= bit; d -= step; by += step; }
    *pred += n & 8 ? -by : by;
    *pred = *pred > 32767 ? 32767 : *pred < -32768 ? -32768 : *pred;
    *idx += MOVE[n & 7];
    *idx = *idx < 0 ? 0 : *idx > 88 ? 88 : *idx;
    return n;
}

void ima_block(const int16_t *pcm, int *index, uint8_t *block)
{
    int pred = pcm[0];
    block[0] = pred; block[1] = pred >> 8; block[2] = *index; block[3] = 0;
    for (int i = 0; i < IMA_BLOCK - 4; i++) {
        int lo = ima_nibble(pcm[1 + 2 * i], &pred, index);
        block[4 + i] = lo | ima_nibble(pcm[2 + 2 * i], &pred, index) << 4;
    }
}
