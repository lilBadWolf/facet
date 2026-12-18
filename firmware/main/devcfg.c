// The device's own settings, set from Studio (/api/device) and kept in NVS "dev": speaker
// volume and screen brightness. (Its name lives beside them, in net.c.) Defaults: the
// CONFIG_FACET_VOLUME build option and full brightness, as before these were settable.
#include "nvs.h"
#include "esp_log.h"
#include "sdkconfig.h"
#include "facet.h"

static const char *TAG = "devcfg";
static int s_volume = -1, s_bright = -1;

static int load(const char *key, int def, int lo, int hi)
{
    nvs_handle_t h;
    uint8_t v;
    int out = def;
    if (nvs_open("dev", NVS_READONLY, &h) == ESP_OK) {
        if (nvs_get_u8(h, key, &v) == ESP_OK && v >= lo && v <= hi) out = v;
        nvs_close(h);
    }
    return out;
}

int dev_volume(void)
{
    if (s_volume < 0) s_volume = load("vol", CONFIG_FACET_VOLUME, 0, 100);
    return s_volume;
}

int dev_brightness(void)
{
    if (s_bright < 0) s_bright = load("bright", 100, DEV_BRIGHT_MIN, 100);
    return s_bright;
}

esp_err_t dev_set(int volume, int brightness)
{
    if ((volume != -1 && (volume < 0 || volume > 100)) ||
        (brightness != -1 && (brightness < DEV_BRIGHT_MIN || brightness > 100))) return ESP_ERR_INVALID_ARG;
    nvs_handle_t h;
    esp_err_t err = nvs_open("dev", NVS_READWRITE, &h);
    if (err != ESP_OK) return err;
    if (volume >= 0 && volume != dev_volume()) err = nvs_set_u8(h, "vol", volume);
    if (err == ESP_OK && brightness >= 0 && brightness != dev_brightness()) err = nvs_set_u8(h, "bright", brightness);
    if (err == ESP_OK) err = nvs_commit(h);
    nvs_close(h);
    if (err != ESP_OK) return err;
    if (volume >= 0 && volume != s_volume) { s_volume = volume; audio_set_volume(volume); }
    if (brightness >= 0 && brightness != s_bright) { s_bright = brightness; face_brightness_changed(); }
    ESP_LOGI(TAG, "volume %d, brightness %d", s_volume, s_bright);
    return ESP_OK;
}
