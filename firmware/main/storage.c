#include "storage.h"
#include <stdio.h>
#include <sys/stat.h>
#include "esp_littlefs.h"
#include "esp_heap_caps.h"
#include "esp_log.h"

static const char *TAG = "storage";

esp_err_t storage_init(void)
{
    esp_vfs_littlefs_conf_t conf = {
        .base_path = STORAGE,
        .partition_label = "storage",
        .format_if_mount_failed = true,   // first boot: the partition is blank
    };
    esp_err_t err = esp_vfs_littlefs_register(&conf);
    if (err != ESP_OK) { ESP_LOGE(TAG, "mount failed: %s", esp_err_to_name(err)); return err; }
    size_t used, total;
    storage_usage(&used, &total);
    ESP_LOGI(TAG, "%u KB used of %u KB", (unsigned)(used / 1024), (unsigned)(total / 1024));
    return ESP_OK;
}

bool storage_exists(const char *path) { struct stat st; return stat(path, &st) == 0; }

long storage_size(const char *path)
{
    struct stat st;
    return stat(path, &st) == 0 ? (long)st.st_size : -1;
}

void *storage_read(const char *path, size_t *len)
{
    long n = storage_size(path);
    if (n < 0) return NULL;
    FILE *f = fopen(path, "rb");
    if (!f) return NULL;
    char *buf = heap_caps_malloc(n + 1, MALLOC_CAP_SPIRAM);
    if (buf && fread(buf, 1, n, f) != (size_t)n) { free(buf); buf = NULL; }
    fclose(f);
    if (!buf) return NULL;
    buf[n] = 0;
    if (len) *len = n;
    return buf;
}

void storage_usage(size_t *used, size_t *total)
{
    *used = *total = 0;
    esp_littlefs_info("storage", total, used);
}
