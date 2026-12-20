// Persona pack: /storage/pack.json when Studio has sent one ("Send to device"), else the one
// embedded at build time (web/pack.json, or firmware/pack.local.json). Voice clips and face
// sprites sent with it live beside it: /storage/voices/<id>.wav, /storage/faces/<id>/.
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "esp_log.h"
#include "esp_heap_caps.h"
#include "nvs.h"
#include "facet.h"
#include "storage.h"

static const char *TAG = "pack";
extern const char pack_json_start[] asm("_binary_pack_json_start");

static cJSON *s_root, *s_settings;
static persona_t *s_personas;
static int s_count;
static char *s_rules;

static const char *str(const cJSON *o, const char *k, const char *dflt)
{
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsString(v) ? v->valuestring : dflt;
}

esp_err_t pack_load(void)
{
    char *sent = storage_read(STORAGE "/pack.json", NULL);
    if (sent) {
        s_root = cJSON_Parse(sent);
        free(sent);
        if (s_root) ESP_LOGI(TAG, "using the pack sent from Studio");
        else ESP_LOGE(TAG, "/storage/pack.json is invalid; using the built-in pack");
    }
    if (!s_root) s_root = cJSON_Parse(pack_json_start);
    if (!s_root) { ESP_LOGE(TAG, "embedded pack.json is invalid"); return ESP_FAIL; }
    s_settings = cJSON_GetObjectItem(s_root, "settings");
    s_rules = (char *)str(s_settings, "style_rules", "");
    const cJSON *list = cJSON_GetObjectItem(s_root, "personas");
    s_personas = heap_caps_calloc(cJSON_GetArraySize(list), sizeof(persona_t), MALLOC_CAP_SPIRAM);
    int i = 0, shown = 0;
    const cJSON *p;
    cJSON_ArrayForEach(p, list) shown += !cJSON_IsFalse(cJSON_GetObjectItem(p, "available"));
    cJSON_ArrayForEach(p, list) {
        // Hidden in the Studio/YAML ("available: false"), unless that would leave none at all.
        if (shown && cJSON_IsFalse(cJSON_GetObjectItem(p, "available"))) continue;
        if (!shown && i) break;
        persona_t *d = &s_personas[i++];
        d->id = str(p, "id", "?");
        d->name = str(p, "name", d->id);
        // Cloned voice: the clip is a file beside the pack; its words stay in the pack.
        d->ref_text = str(cJSON_GetObjectItem(p, "qwen"), "ref_text", "");
        d->voice = str(p, "voice", "");
        char path[64];
        snprintf(path, sizeof(path), STORAGE "/voices/%s.wav", d->id);
        d->ref_clip = storage_exists(path) ? strdup(path) : NULL;
        d->greeting = str(p, "greeting", "");
        d->system_prompt = str(p, "system_prompt", "");
        d->model = str(p, "model", NULL);
        const cJSON *sp = cJSON_GetObjectItem(p, "speed");
        d->speed = cJSON_IsNumber(sp) ? (float)sp->valuedouble : 1.0f;
        d->tools = !cJSON_IsFalse(cJSON_GetObjectItem(p, "tools"));
        d->idle_lines = cJSON_GetObjectItem(p, "idle_lines");
        d->lookup_lines = cJSON_GetObjectItem(p, "lookup_lines");
        d->face = cJSON_GetObjectItem(p, "face");
        d->aliases = cJSON_GetObjectItem(p, "aliases");
    }
    s_count = i;
    ESP_LOGI(TAG, "%d personas, default %s", s_count, pack_default()->id);
    return ESP_OK;
}

int pack_count(void) { return s_count; }
const persona_t *pack_get(int i) { return (i >= 0 && i < s_count) ? &s_personas[i] : NULL; }
const cJSON *pack_settings(void) { return s_settings; }
const char *pack_style_rules(void) { return s_rules; }

// This board's own choice (Devices page) when set, else the pack's.
bool pack_captions(void)
{
    int own = dev_flag(DEV_CAPTIONS);
    if (own >= 0) return own;
    return !cJSON_IsFalse(cJSON_GetObjectItem(cJSON_GetObjectItem(s_settings, "display"), "captions"));
}

const persona_t *pack_find(const char *id)
{
    for (int i = 0; i < s_count; i++)
        if (strcmp(s_personas[i].id, id) == 0) return &s_personas[i];
    return NULL;
}

// The persona to start on: the one last used (kept in NVS), else the pack's default_persona
// (Studio sends the persona it was showing), else the first.
#define NVS_NS "facet"
#define NVS_LAST "persona"

static char s_last[48];
static bool s_last_read;

const persona_t *pack_default(void)
{
    if (!s_last_read) {
        s_last_read = true;
        nvs_handle_t h;
        size_t n = sizeof(s_last);
        if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
            if (nvs_get_str(h, NVS_LAST, s_last, &n) != ESP_OK) s_last[0] = 0;
            nvs_close(h);
        }
    }
    const persona_t *p = s_last[0] ? pack_find(s_last) : NULL;
    if (!p) p = pack_find(str(s_settings, "default_persona", ""));
    return p ? p : &s_personas[0];
}

void pack_remember(const persona_t *p)
{
    if (!p || !strcmp(s_last, p->id)) return;   // unchanged: no flash write
    strlcpy(s_last, p->id, sizeof(s_last));
    s_last_read = true;
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_str(h, NVS_LAST, p->id);
    nvs_commit(h);
    nvs_close(h);
}

void pack_forget_last(void)
{
    s_last[0] = 0;
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READWRITE, &h) != ESP_OK) return;
    nvs_erase_key(h, NVS_LAST);
    nvs_commit(h);
    nvs_close(h);
}
