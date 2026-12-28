#include "sprites.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "storage.h"

static const char *TAG = "sprites";

#define EYE_FRAMES 3
#define MOUTH_MAX 8

static char s_dir[64];
static cJSON *s_manifest;
static sprite_rect_t s_eyes_r, s_mouth_r;
static int s_mouth_n;
static char s_expr[16];
static uint8_t *s_base_px, *s_eyes_px, *s_mouth_px;
static lv_image_dsc_t s_base, s_eyes[EYE_FRAMES], s_mouth[MOUTH_MAX];

// QOI file -> RGB565 pixels in PSRAM. Decoded straight to 2 bytes a pixel: by way of a decoder's 3, a
// whole face needs 690 KB in one piece, which is there at start-up but not always later.
static uint8_t *load_qoi(const char *name, int *w, int *h)
{
    char path[96];
    snprintf(path, sizeof(path), "%s/%s", s_dir, name);
    size_t len;
    uint8_t *file = storage_read(path, &len);
    if (!file) { ESP_LOGE(TAG, "missing %s", path); return NULL; }
    const uint8_t *p = file + 14, *end = file + len;
    uint32_t dw = 0, dh = 0;
    if (len > 14 && !memcmp(file, "qoif", 4)) {
        dw = (uint32_t)file[4] << 24 | file[5] << 16 | file[6] << 8 | file[7];
        dh = (uint32_t)file[8] << 24 | file[9] << 16 | file[10] << 8 | file[11];
    }
    size_t n = dw && dh && dw <= 4096 && dh <= 4096 ? (size_t)dw * dh : 0;
    uint16_t *out = n ? heap_caps_malloc(n * 2, MALLOC_CAP_SPIRAM) : NULL;
    if (!out) {
        ESP_LOGE(TAG, "%s %s (%u bytes in one piece at most)", n ? "no memory for" : "can't decode", path,
                 (unsigned)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM));
        free(file);
        return NULL;
    }
    uint8_t seen[64][4] = {0}, c[4] = {0, 0, 0, 255};
    int run = 0;
    for (size_t i = 0; i < n; i++) {
        if (run) run--;
        else if (p < end) {
            uint8_t b = *p++;
            if (b == 0xFE && end - p >= 3) { memcpy(c, p, 3); p += 3; }
            else if (b == 0xFF && end - p >= 4) { memcpy(c, p, 4); p += 4; }
            else if (b >> 6 == 0) memcpy(c, seen[b], 4);
            else if (b >> 6 == 1) { c[0] += (b >> 4 & 3) - 2; c[1] += (b >> 2 & 3) - 2; c[2] += (b & 3) - 2; }
            else if (b >> 6 == 2 && p < end) {
                int g = (b & 63) - 32, d = *p++;
                c[0] += g - 8 + (d >> 4); c[1] += g; c[2] += g - 8 + (d & 15);
            } else run = b & 63;
            memcpy(seen[(c[0] * 3 + c[1] * 5 + c[2] * 7 + c[3] * 11) % 64], c, 4);
        }
        out[i] = ((c[0] & 0xF8) << 8) | ((c[1] & 0xFC) << 3) | (c[2] >> 3);
    }
    free(file);
    *w = dw; *h = dh;
    return (uint8_t *)out;
}

static void make_dsc(lv_image_dsc_t *dsc, const uint8_t *px, int w, int h)
{
    memset(dsc, 0, sizeof(*dsc));
    dsc->header.magic = LV_IMAGE_HEADER_MAGIC;
    dsc->header.cf = LV_COLOR_FORMAT_RGB565;
    dsc->header.w = w;
    dsc->header.h = h;
    dsc->header.stride = w * 2;
    dsc->data_size = w * h * 2;
    dsc->data = px;
}

static sprite_rect_t rect(const cJSON *a)
{
    sprite_rect_t r = {0};
    if (cJSON_GetArraySize(a) == 4) {
        r.x = cJSON_GetArrayItem(a, 0)->valueint; r.y = cJSON_GetArrayItem(a, 1)->valueint;
        r.w = cJSON_GetArrayItem(a, 2)->valueint; r.h = cJSON_GetArrayItem(a, 3)->valueint;
    }
    return r;
}

void sprites_unload(void)
{
    free(s_base_px); free(s_eyes_px); free(s_mouth_px);
    s_base_px = s_eyes_px = s_mouth_px = NULL;
    cJSON_Delete(s_manifest);
    s_manifest = NULL;
    s_expr[0] = 0;
}

bool sprites_loaded(void) { return s_base_px != NULL; }

bool sprites_load(const char *persona_id)
{
    sprites_unload();
    snprintf(s_dir, sizeof(s_dir), STORAGE "/faces/%s", persona_id);
    char path[96];
    snprintf(path, sizeof(path), "%s/face.json", s_dir);
    char *json = storage_read(path, NULL);
    if (!json) return false;
    s_manifest = cJSON_Parse(json);
    free(json);
    if (!s_manifest) { ESP_LOGE(TAG, "%s is invalid", path); return false; }
    s_eyes_r = rect(cJSON_GetObjectItem(s_manifest, "eyes"));
    s_mouth_r = rect(cJSON_GetObjectItem(s_manifest, "mouth"));
    const cJSON *mn = cJSON_GetObjectItem(s_manifest, "mouth_frames");
    s_mouth_n = cJSON_IsNumber(mn) ? mn->valueint : 4;
    if (s_mouth_n < 1 || s_mouth_n > MOUTH_MAX) s_mouth_n = 4;
    int w, h;
    s_base_px = load_qoi("base.qoi", &w, &h);
    if (!s_base_px) { sprites_unload(); return false; }
    make_dsc(&s_base, s_base_px, w, h);
    lv_image_cache_drop(&s_base);
    sprites_set_expression("neutral");
    if (!s_eyes_px || !s_mouth_px) { sprites_unload(); return false; }
    ESP_LOGI(TAG, "%s: eyes %dx%d, mouth %dx%d x%d", persona_id, s_eyes_r.w, s_eyes_r.h, s_mouth_r.w, s_mouth_r.h, s_mouth_n);
    return true;
}

static bool has_expression(const char *name)
{
    const cJSON *e;
    cJSON_ArrayForEach(e, cJSON_GetObjectItem(s_manifest, "expressions"))
        if (cJSON_IsString(e) && !strcmp(e->valuestring, name)) return true;
    return false;
}

void sprites_set_expression(const char *name)
{
    if (!s_manifest) return;
    if (!has_expression(name)) name = "neutral";
    if (!strcmp(name, s_expr)) return;
    char file[40];
    int w, h;
    snprintf(file, sizeof(file), "%s.eyes.qoi", name);
    uint8_t *eyes = load_qoi(file, &w, &h);
    if (!eyes || w != s_eyes_r.w || h != s_eyes_r.h * EYE_FRAMES) { free(eyes); return; }
    snprintf(file, sizeof(file), "%s.mouth.qoi", name);
    uint8_t *mouth = load_qoi(file, &w, &h);
    if (!mouth || w != s_mouth_r.w || h != s_mouth_r.h * s_mouth_n) { free(eyes); free(mouth); return; }
    free(s_eyes_px); free(s_mouth_px);
    s_eyes_px = eyes; s_mouth_px = mouth;
    size_t ef = (size_t)s_eyes_r.w * s_eyes_r.h * 2, mf = (size_t)s_mouth_r.w * s_mouth_r.h * 2;
    for (int i = 0; i < EYE_FRAMES; i++) { make_dsc(&s_eyes[i], eyes + i * ef, s_eyes_r.w, s_eyes_r.h); lv_image_cache_drop(&s_eyes[i]); }
    for (int i = 0; i < s_mouth_n; i++) { make_dsc(&s_mouth[i], mouth + i * mf, s_mouth_r.w, s_mouth_r.h); lv_image_cache_drop(&s_mouth[i]); }
    strlcpy(s_expr, name, sizeof(s_expr));
}

const lv_image_dsc_t *sprites_base(void) { return &s_base; }
const lv_image_dsc_t *sprites_eyes(int f) { return &s_eyes[f < 0 ? 0 : f >= EYE_FRAMES ? EYE_FRAMES - 1 : f]; }
const lv_image_dsc_t *sprites_mouth(int f) { return &s_mouth[f < 0 ? 0 : f >= s_mouth_n ? s_mouth_n - 1 : f]; }
int sprites_mouth_frames(void) { return s_mouth_n; }
sprite_rect_t sprites_eyes_rect(void) { return s_eyes_r; }
sprite_rect_t sprites_mouth_rect(void) { return s_mouth_r; }
