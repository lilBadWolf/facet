#pragma once
// Ready-made lines on the microSD card: greetings and idle lines recorded ahead in Studio
// (where you can hear and redo each one), sent with the personas, and played from the card
// instead of being made again each time. Optional: with no card everything is made as before.
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#define READY_DIR "/sdcard/speech"

void ready_init(void);                  // mounts the card if there is one (never formats it)
bool ready_slot(void);                  // this board has a card slot
bool ready_card(void);                  // a card is mounted
bool ready_unreadable(void);            // a card answered, but has no FAT on it (exFAT, say)
// Erases the card and makes it FAT32 (a new partition table, one partition), then mounts it.
// Only ever on the user's say-so (Studio's "Format the card", after a warning).
esp_err_t ready_format(void);
void ready_usage(uint64_t *free_bytes, uint64_t *total_bytes);
// The file for a persona's line: READY_DIR/<8 hex>.pcm, the hash (FNV-1a, 32 bits) of
// "<persona id>\n<line, trimmed>". web/device.js names the files the same way.
void ready_path(const char *persona_id, const char *text, char *out, size_t n);
void ready_wipe(void);                  // removes every ready-made line
