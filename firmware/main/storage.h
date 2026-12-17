#pragma once
#include <stdbool.h>
#include <stddef.h>
#include "esp_err.h"

// LittleFS on the "storage" partition, at /storage: the persona pack, voice clips and face
// sprites that Studio sends over Wi-Fi (server.c).
#define STORAGE "/storage"

esp_err_t storage_init(void);
bool storage_exists(const char *path);                 // full path, e.g. STORAGE "/pack.json"
long storage_size(const char *path);                   // -1 if missing
// Whole file into PSRAM, NUL-terminated; caller frees. NULL if missing or out of memory.
void *storage_read(const char *path, size_t *len);
void storage_usage(size_t *used, size_t *total);
