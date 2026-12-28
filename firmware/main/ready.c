#include "ready.h"
#include <ctype.h>
#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "board.h"
#include "esp_log.h"
#include "esp_vfs_fat.h"

static const char *TAG = "ready";
static bool s_card, s_unreadable;

#if BSP_CAPS_SDCARD
// As bsp_sdcard_mount: 1-bit SDMMC on the board's pins.
static const sdmmc_slot_config_t SLOT = {
    .clk = BSP_SD_CLK, .cmd = BSP_SD_CMD, .d0 = BSP_SD_D0,
    .d1 = GPIO_NUM_NC, .d2 = GPIO_NUM_NC, .d3 = GPIO_NUM_NC, .d4 = GPIO_NUM_NC,
    .d5 = GPIO_NUM_NC, .d6 = GPIO_NUM_NC, .d7 = GPIO_NUM_NC,
    .cd = SDMMC_SLOT_NO_CD, .wp = SDMMC_SLOT_NO_WP, .width = 1, .flags = 0,
};

void ready_init(void)
{
    // bsp_sdcard_mount: 1-bit SDMMC at BSP_SD_MOUNT_POINT; it doesn't format a card it can't
    // read (CONFIG_BSP_SD_FORMAT_ON_MOUNT_FAIL is off), so a card from a camera stays as it was.
    esp_err_t err = bsp_sdcard_mount();
    if (err != ESP_OK) {
        // ESP_FAIL: the card answered but its filesystem didn't mount (not FAT: exFAT, or blank).
        s_unreadable = err == ESP_FAIL;
        if (s_unreadable) ESP_LOGW(TAG, "microSD card isn't FAT32 (exFAT?): format it from the Studio to use it");
        else ESP_LOGI(TAG, "no microSD card (%s): lines are made as they're needed", esp_err_to_name(err));
        return;
    }
    s_card = true;
    mkdir(READY_DIR, 0775);
    uint64_t total = 0, free_b = 0;
    ready_usage(&free_b, &total);
    ESP_LOGI(TAG, "microSD card: %llu MB free of %llu MB", free_b >> 20, total >> 20);
}

esp_err_t ready_format(void)
{
    esp_err_t err;
    if (s_card) {
        esp_vfs_fat_mount_config_t cfg = { .max_files = 5, .allocation_unit_size = 32 * 1024 };
        err = esp_vfs_fat_sdcard_format_cfg(BSP_SD_MOUNT_POINT, bsp_sdcard, &cfg);
    } else {
        // Not mounted (bsp_sdcard_mount gave up): mount again, this time formatting when the
        // filesystem won't mount, which is exactly the case here.
        const sdmmc_host_t host = SDMMC_HOST_DEFAULT();
        const esp_vfs_fat_sdmmc_mount_config_t cfg = {
            .format_if_mount_failed = true, .max_files = 5, .allocation_unit_size = 32 * 1024 };
        err = esp_vfs_fat_sdmmc_mount(BSP_SD_MOUNT_POINT, &host, &SLOT, &cfg, &bsp_sdcard);
    }
    if (err != ESP_OK) { ESP_LOGE(TAG, "formatting the card failed: %s", esp_err_to_name(err)); return err; }
    s_card = true; s_unreadable = false;
    mkdir(READY_DIR, 0775);
    uint64_t total = 0, free_b = 0;
    ready_usage(&free_b, &total);
    ESP_LOGI(TAG, "microSD card formatted: %llu MB free", free_b >> 20);
    return ESP_OK;
}

void ready_usage(uint64_t *free_bytes, uint64_t *total_bytes)
{
    *free_bytes = *total_bytes = 0;
    if (s_card) esp_vfs_fat_info(BSP_SD_MOUNT_POINT, total_bytes, free_bytes);
}

#else                                // no card slot: lines are made as they're needed
void ready_init(void) { }
esp_err_t ready_format(void) { return ESP_ERR_NOT_SUPPORTED; }
void ready_usage(uint64_t *free_bytes, uint64_t *total_bytes) { *free_bytes = *total_bytes = 0; }
#endif

bool ready_slot(void) { return BSP_CAPS_SDCARD; }
bool ready_card(void) { return s_card; }
bool ready_unreadable(void) { return s_unreadable; }

void ready_path(const char *persona_id, const char *text, char *out, size_t n)
{
    uint32_t h = 2166136261u;
    for (const char *c = persona_id; *c; c++) h = (h ^ (uint8_t)*c) * 16777619u;
    h = (h ^ '\n') * 16777619u;
    const char *a = text, *b = text + strlen(text);
    while (a < b && isspace((unsigned char)*a)) a++;
    while (b > a && isspace((unsigned char)b[-1])) b--;
    for (const char *c = a; c < b; c++) h = (h ^ (uint8_t)*c) * 16777619u;
    snprintf(out, n, READY_DIR "/%08lx.pcm", (unsigned long)h);
}

void ready_wipe(void)
{
    if (!s_card) return;
    DIR *d = opendir(READY_DIR);
    if (!d) return;
    struct dirent *e;
    char p[64];
    int n = 0;
    while ((e = readdir(d))) {
        if (e->d_type == DT_DIR) continue;
        snprintf(p, sizeof(p), READY_DIR "/%.12s", e->d_name);
        if (unlink(p) == 0) n++;
    }
    closedir(d);
    if (n) ESP_LOGI(TAG, "cleared %d ready-made lines", n);
}
