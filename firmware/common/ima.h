// 16-bit sound -> IMA ADPCM WAV, a quarter of the size. web/clip.js is the same (keep in step).
#pragma once
#include <stddef.h>
#include <stdint.h>

#define IMA_BLOCK 512
#define IMA_SAMPLES ((IMA_BLOCK - 4) * 2 + 1)      // in a block: one in its header, two a byte after
#define IMA_HEAD 60

size_t ima_size(int samples);                      // of the whole file
void ima_head(uint8_t *head, int samples, int rate);                       // IMA_HEAD bytes
void ima_block(const int16_t *pcm, int *index, uint8_t *block);            // IMA_SAMPLES in, IMA_BLOCK out; index starts at 0
