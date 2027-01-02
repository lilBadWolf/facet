// The device brain: STT -> streaming chat -> per-sentence TTS, straight to the model server(s).
// Same flow as web/brain.js. Two tasks so sentence N+1 is synthesized while N plays:
//   brain task: STT + LLM stream + chunking, pushes sentences to a queue
//   tts task:   pops sentences, streams Qwen3-TTS PCM straight into the audio ring buffer
#include <math.h>
#include "esp_attr.h"
#include <string.h>
#include <stdlib.h>
#include <ctype.h>
#include "freertos/FreeRTOS.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/task.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "esp_log.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"   // https:// servers: certificates checked against the public CAs
#include "esp_tls_errors.h"
#include "esp_heap_caps.h"
#include "board.h"
#include <stdio.h>
#include <time.h>
#include <strings.h>
#include <sys/stat.h>
#include "mbedtls/base64.h"
#include "facet.h"
#include "ears.h"
#include "ima.h"
#include "storage.h"
#include "ready.h"
#include "mcp.h"
#include "pmu.h"
#include "nomad.h"
#include "room.h"

static const char *TAG = "brain";

typedef enum { JOB_VOICE, JOB_THERE, JOB_TEXT, JOB_GREET, JOB_SAY, JOB_REPLAY, JOB_IDLE, JOB_RELAY, JOB_CHAT, JOB_CHAT_AHEAD } job_kind_t;
typedef struct { job_kind_t kind; int16_t *pcm; size_t samples; char *text; const persona_t *persona; bool button, main; int64_t at; } job_t;   // the last three: JOB_THERE
typedef struct { char *text; const char *expr; uint32_t gen; bool idle, ahead; } say_t;   // idle: an idle line; ahead: only made ready (small talk)

static QueueHandle_t s_jobs, s_says;
static const persona_t *s_persona;
static cJSON *s_history;                 // [{role, content}...] for the current persona
static volatile bool s_forget;           // drop the conversation before the next job (brain_forget)
static char *s_last_pic;                 // the last picture a tool brought in (a data: URL), for show_picture "last"

// show_picture, like web/picture.js SHOW_TOOL (no faces here: the board has no camera of its own,
// and the catalog's pictures need the admin key).
static const char SHOW_TOOL[] =
    "{\"type\":\"function\",\"function\":{\"name\":\"show_picture\",\"description\":\"Show a picture on your "
    "screen for a few seconds, for the people in the room to see. Use it when someone asks to see something, "
    "or what something looks like (a place, an animal, a famous person or a character), or on your own when a picture would help: talking about ducks, show a duck (what=find). For fun or a "
    "reaction, an animated GIF (what=gif: a happy dance, a thumbs up, a dancing cat). Now and then, "
    "not every turn. Say what you're showing.\",\"parameters\":{\"type\":\"object\",\"properties\":{"
    "\"what\":{\"type\":\"string\",\"enum\":[\"find\",\"gif\",\"last\",\"web\"],\"description\":\"find: a picture of a "
    "thing, animal, place, landmark, food, famous person or character (give query); gif: an animated GIF (give query); last: the last picture a camera showed you; web: a "
    "picture at a web address (give url)\"},\"query\":{\"type\":\"string\",\"description\":\"For find: what to "
    "show, in a few words\"},\"url\":{\"type\":\"string\",\"description\":\"For web: the picture's https "
    "address\"}},"
    "\"required\":[\"what\"]}}}";
#define PIC_MAX (BOARD_ROUND ? 400 : 460)   // inside the screen's rounded corners; a round one shows it smaller (face.c)

// show_picture: get it from the tool server, put it up for 12 s. Answers what happened (malloc'd).
static char *show_picture(const char *args)
{
    cJSON *a = cJSON_Parse(args ? args : "{}");
    const char *what = cJSON_GetStringValue(cJSON_GetObjectItem(a, "what")) ?: "find";
    const char *query = cJSON_GetStringValue(cJSON_GetObjectItem(a, "query"));
    const char *url = cJSON_GetStringValue(cJSON_GetObjectItem(a, "url"));
    const char *caption = cJSON_GetStringValue(cJSON_GetObjectItem(a, "caption"));
    char title[96], said[160];
    int w = 0, h = 0;
    uint16_t *px = NULL;
    if (!strcmp(what, "gif") && !strcmp(dev_gifs(), "off")) {
        cJSON_Delete(a);
        return strdup("GIFs are turned off on this Facet: show a picture instead (what: find).");
    }
    if (!strcmp(what, "gif")) {
        // Two files in turn: the next GIF never overwrites the one on screen.
        static int turn;
        char file[48], lv[56];
        turn ^= 1;
        snprintf(file, sizeof(file), STORAGE "/pic%d.gif", turn);
        if (!query || !*query) query = caption;
        bool ok = mcp_gif(query ? query : "", 240, file, title, sizeof(title));
        if (ok) {
            snprintf(lv, sizeof(lv), "A:%s", file);
            face_show_gif(lv, 12000);
            snprintf(said, sizeof(said), "Showing a GIF: %s.", title);
        } else snprintf(said, sizeof(said), "Couldn't show it: %s", title[0] ? title : "no GIF.");
        cJSON_Delete(a);
        return strdup(said);
    }
    if (!strcmp(what, "last")) {
        if (!s_last_pic) { cJSON_Delete(a); return strdup("You haven't seen a picture from a camera yet."); }
        px = mcp_picture(NULL, NULL, s_last_pic, PIC_MAX, PIC_MAX, &w, &h, title, sizeof(title));
    } else if (!strcmp(what, "web")) {
        if (!url || strncmp(url, "https://", 8)) { cJSON_Delete(a); return strdup("That's not a web address of a picture (it needs https)."); }
        px = mcp_picture(NULL, url, NULL, PIC_MAX, PIC_MAX, &w, &h, title, sizeof(title));
    } else {
        if (!query || !*query) query = caption;
        px = mcp_picture(query ? query : "", NULL, NULL, PIC_MAX, PIC_MAX, &w, &h, title, sizeof(title));
    }
    if (!px) snprintf(said, sizeof(said), "Couldn't show it: %s", title[0] ? title : "no picture.");
    else {
        face_show_picture(px, w, h, 12000);
        snprintf(said, sizeof(said), title[0] ? "Showing a picture: %s." : "Showing it.", title);
    }
    cJSON_Delete(a);
    return strdup(said);
}
static volatile uint32_t s_gen;          // bumped on abort: stale work checks and bails
static volatile bool s_eyebots;          // there's an EyeBot with sound: its tools are offered (from the tool server)
// The turn that answers someone at the EyeBot (remote.c), and until when they needn't say its name.
static volatile bool s_there, s_there_name;    // s_there_name: only its name was said, so it greets and listens
static volatile uint32_t s_there_gen;
static volatile int64_t s_there_until;
bool brain_there(void) { return s_there && s_there_gen == s_gen; }
static void follow_up(bool asked)              // it's done speaking. asked: with a question
{
    if (!brain_there() || !remote_connected()) { if (asked) ui_follow_up(); return; }
    if ((asked && dev_follow_up()) || s_there_name) s_there_until = esp_timer_get_time() + 10000000;
    s_there_name = false;
}
static bool s_relaying;                  // a relayed message: said as is, no tools (it isn't a request)

// The other Facets on now, from the last check-in ("Ada, in the Kitchen; …"), for each
// turn's note. Written by the reminder task, read by the brain task.
static char s_others[480];
static portMUX_TYPE s_others_mux = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_told_at;           // when it was last told its room, for the note

// Who came into this room, from a camera or sensor here (the tool server's RoomWatch, POST
// /api/presence): for each turn's note, for half an hour. Same lock as s_others.
static char s_room_here[200];
static char s_room_names[160];   // "Sam, Ana": who, by name (for memory: their facts first)
static int64_t s_room_here_at;

// Who's speaking this turn, known by their voice (mcp_voice): "" when not known. Brain task only.
static char s_speaker[48];

// The voice check runs in its own task while the words are transcribed. Whichever of the two
// finishes with the recording last frees it (refs).
typedef struct {
    int16_t *pcm;
    size_t samples;
    char present[160];
    char who[48];
    SemaphoreHandle_t done;
    int refs;
} voice_job_t;

static void voice_release(voice_job_t *v)
{
    if (__atomic_sub_fetch(&v->refs, 1, __ATOMIC_ACQ_REL)) return;
    free(v->pcm);
    vSemaphoreDelete(v->done);
    free(v);
}

static void voice_task(void *arg)
{
    voice_job_t *v = arg;
    char *who = mcp_voice(v->pcm, v->samples, AUDIO_RATE, v->present);
    if (who) { strlcpy(v->who, who, sizeof(v->who)); free(who); }
    xSemaphoreGive(v->done);
    voice_release(v);
    vTaskDeleteWithCaps(NULL);
}

static void room_names(char *out, size_t n);

// Starts the voice check of a recording (it takes the recording: free it with voice_release),
// or NULL when there's no room for it (the recording is still the caller's then).
static voice_job_t *voice_start(int16_t *pcm, size_t samples)
{
    voice_job_t *v = calloc(1, sizeof(*v));
    if (!v) return NULL;
    v->pcm = pcm;
    v->samples = samples;
    v->refs = 2;
    room_names(v->present, sizeof(v->present));
    v->done = xSemaphoreCreateBinary();
    if (!v->done || xTaskCreatePinnedToCoreWithCaps(voice_task, "voice", 8192, v, 4, NULL, 0, MALLOC_CAP_SPIRAM) != pdPASS) {
        if (v->done) vSemaphoreDelete(v->done);
        free(v);
        return NULL;
    }
    return v;
}

// Who's here, by name: whoever is speaking (known by voice) first, then who a camera saw.
static void who_is_here(char *out, size_t n)
{
    char present[sizeof(s_room_names)], *save = NULL;
    room_names(present, sizeof(present));
    strlcpy(out, s_speaker, n);
    for (char *t = strtok_r(present, ",", &save); t; t = strtok_r(NULL, ",", &save)) {
        while (*t == ' ') t++;
        if (!*t || !strcasecmp(t, s_speaker)) continue;
        if (out[0]) strlcat(out, ", ", n);
        strlcat(out, t, n);
    }
}

// The names of the people who came in, if that was in the last half hour ("" when none).
static void room_names(char *out, size_t n)
{
    taskENTER_CRITICAL(&s_others_mux);
    bool fresh = s_room_names[0] && esp_timer_get_time() - s_room_here_at < 10LL * 60 * 1000000;
    strlcpy(out, fresh ? s_room_names : "", n);
    taskEXIT_CRITICAL(&s_others_mux);
}

static void others_copy(char *out, size_t n)
{
    taskENTER_CRITICAL(&s_others_mux);
    strlcpy(out, s_others, n);
    taskEXIT_CRITICAL(&s_others_mux);
}

// Model servers. The pack's: one, or one per job (llm/stt/tts base_url, else omlx.base_url), each
// with its key (the job's api_key when it has its own server, else omlx.api_key). Or this board's
// own list (Devices page, kept in NVS): servers in order, each with its key and model picks;
// everything goes to one of them, the active one: the first, or after a failed request the next
// that answers (with more than one, fallback is on). Back to the first once it answers again.
enum { SRV_CHAT, SRV_STT, SRV_TTS, SRV_N };
static char s_base[SRV_N][128];
static const char *s_key[SRV_N];         // into the pack (kept for good), or NULL

#define LIST_MAX 4
#define DOWN_US (60LL * 1000000)          // a server that failed isn't tried again sooner
typedef struct { char url[128], key[160], model[SRV_N][64]; } srv_t;
EXT_RAM_BSS_ATTR static srv_t s_list[LIST_MAX];
static int s_nlist;                       // 0: the pack's servers
static volatile int s_active;
static int64_t s_down_until[LIST_MAX];
static SemaphoreHandle_t s_list_mux;

// Where one request goes: a copy, so the list can change meanwhile. idx: the list's server, or -1.
typedef struct { char base[128], key[160], model[64]; int idx; } target_t;

// ---- replay ------------------------------------------------------------------
// Like the app, the device keeps the last reply's audio as it plays, so a replay is instant and
// costs the model server nothing. A new reply replaces it once it starts speaking; a new persona
// clears it (replaying would put the old voice in the new face).
#define TAKE_MAX (AUDIO_RATE * 30)        // 30 s of mono speech, 1.4 MB of PSRAM
static int16_t *s_take;
static volatile size_t s_take_len;
static volatile bool s_take_fresh;        // the next sentence spoken starts a new take
static char s_take_text[512];
static volatile bool s_take_skip;         // speaking an idle line: replay keeps the last reply

static void take_clear(void) { s_take_len = 0; s_take_text[0] = 0; s_take_fresh = false; }

static void take_sentence(const char *text)   // tts task, before each sentence is spoken
{
    if (s_take_fresh) { take_clear(); }
    size_t l = strlen(s_take_text);
    if (l < sizeof(s_take_text) - 2) snprintf(s_take_text + l, sizeof(s_take_text) - l, "%s%s", l ? " " : "", text);
}

static void take_add(const int16_t *pcm, size_t n)
{
    if (!s_take || s_take_skip) return;
    if (n > TAKE_MAX - s_take_len) n = TAKE_MAX - s_take_len;
    memcpy(s_take + s_take_len, pcm, n * 2);
    s_take_len += n;
}

static const cJSON *setting(const char *section, const char *key)
{
    return cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), section), key);
}

// The model a job uses: on a server of the list, its pick; else (or no pick) the pack's: chat, the
// persona's own model when it has one, else llm.model; speech-to-text stt.model; voice tts.model.
// A persona's own chat model goes first either way, as before lists.
static void target(int job, target_t *t)
{
    xSemaphoreTake(s_list_mux, portMAX_DELAY);
    if (s_nlist) {
        const srv_t *v = &s_list[s_active];
        strlcpy(t->base, v->url, sizeof(t->base));
        strlcpy(t->key, v->key, sizeof(t->key));
        strlcpy(t->model, v->model[job], sizeof(t->model));
        t->idx = s_active;
    } else {
        strlcpy(t->base, s_base[job], sizeof(t->base));
        strlcpy(t->key, s_key[job] ? s_key[job] : "", sizeof(t->key));
        t->model[0] = 0;
        t->idx = -1;
    }
    xSemaphoreGive(s_list_mux);
    const char *own = job == SRV_CHAT ? s_persona->model : NULL;
    if (own && *own) { strlcpy(t->model, own, sizeof(t->model)); return; }
    if (t->model[0]) return;
    static const char *const part[SRV_N] = { "llm", "stt", "tts" };
    const char *m = cJSON_GetStringValue(setting(part[job], "model"));
    strlcpy(t->model, m && *m ? m : job == SRV_STT ? "parakeet-ultra-mlx" : "", sizeof(t->model));
}

static void url(const target_t *t, char *out, size_t n, const char *path)
{
    char raw[200];
    snprintf(raw, sizeof(raw), "%s%s", t->base, path);
    net_resolve_url(raw, out, n);
}

// The server isn't there: no connection, or a proxy in front of it says so (502-504).
static bool unreachable(int status) { return status == 0 || (status >= 502 && status <= 504); }

// Whether a list server answers GET /models within a few seconds.
static bool answers(const srv_t *v)
{
    char raw[200], u[200];
    snprintf(raw, sizeof(raw), "%s/models", v->url);
    net_resolve_url(raw, u, sizeof(u));
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .timeout_ms = 3000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    http_auth(h, v->key);
    bool ok = esp_http_client_perform(h) == ESP_OK && esp_http_client_get_status_code(h) == 200;
    esp_http_client_cleanup(h);
    return ok;
}

// A request to list server idx failed for want of the server: move to the next that answers.
// True when another server is active now (send the request again, there).
static bool failover(int idx)
{
    if (idx < 0 || s_nlist < 2) return false;
    int64_t now = esp_timer_get_time();
    s_down_until[idx] = now + DOWN_US;
    for (int i = 0; i < s_nlist; i++) {
        if (i == idx || s_down_until[i] > now) continue;
        srv_t v;
        xSemaphoreTake(s_list_mux, portMAX_DELAY);
        if (i >= s_nlist) { xSemaphoreGive(s_list_mux); break; }
        v = s_list[i];
        xSemaphoreGive(s_list_mux);
        if (answers(&v)) {
            s_active = i;
            ESP_LOGW(TAG, "model server %s isn't answering: using %s", s_list[idx].url, v.url);
            return true;
        }
        s_down_until[i] = now + DOWN_US;
    }
    return false;
}

// On a fallback: every 30 s, back to an earlier server once it answers again.
static void servers_task(void *arg)
{
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(30000));
        int at = s_active;
        for (int i = 0; i < at && i < s_nlist; i++) {
            if (s_down_until[i] > esp_timer_get_time()) continue;
            srv_t v;
            xSemaphoreTake(s_list_mux, portMAX_DELAY);
            v = s_list[i];
            xSemaphoreGive(s_list_mux);
            if (answers(&v)) { s_active = i; ESP_LOGI(TAG, "model server %s answers again: back on it", v.url); break; }
        }
    }
}

static bool copy_str(char *out, size_t n, const cJSON *v, bool need)
{
    if (!v) { out[0] = 0; return !need; }
    if (!cJSON_IsString(v) || strlen(v->valuestring) >= n) return false;
    strlcpy(out, v->valuestring, n);
    return !need || *out;
}

// A list as POST /api/device {"servers": [...]} sends it, or as kept in NVS: up to LIST_MAX of
// {"url": "http(s)://…", "key", "chat", "stt", "tts"}; [] goes back to the pack's servers.
static esp_err_t set_list(const cJSON *list, bool keep)
{
    if (!cJSON_IsArray(list) || cJSON_GetArraySize(list) > LIST_MAX) return ESP_ERR_INVALID_ARG;
    EXT_RAM_BSS_ATTR static srv_t tmp[LIST_MAX];
    int n = 0;
    const cJSON *e;
    static const char *const job[SRV_N] = { "chat", "stt", "tts" };
    cJSON_ArrayForEach(e, list) {
        srv_t *v = &tmp[n];
        if (!cJSON_IsObject(e) || !copy_str(v->url, sizeof(v->url), cJSON_GetObjectItem(e, "url"), true)
            || (strncmp(v->url, "http://", 7) && strncmp(v->url, "https://", 8))
            || !copy_str(v->key, sizeof(v->key), cJSON_GetObjectItem(e, "key"), false)) return ESP_ERR_INVALID_ARG;
        for (int j = 0; j < SRV_N; j++)
            if (!copy_str(v->model[j], sizeof(v->model[j]), cJSON_GetObjectItem(e, job[j]), false)) return ESP_ERR_INVALID_ARG;
        size_t l = strlen(v->url);
        while (l && v->url[l - 1] == '/') v->url[--l] = 0;
        n++;
    }
    if (keep) {
        cJSON *clean = cJSON_CreateArray();
        for (int i = 0; i < n; i++) {
            cJSON *o = cJSON_CreateObject();
            cJSON_AddStringToObject(o, "url", tmp[i].url);
            cJSON_AddStringToObject(o, "key", tmp[i].key);
            for (int j = 0; j < SRV_N; j++) cJSON_AddStringToObject(o, job[j], tmp[i].model[j]);
            cJSON_AddItemToArray(clean, o);
        }
        char *json = n ? cJSON_PrintUnformatted(clean) : NULL;
        cJSON_Delete(clean);
        esp_err_t err = dev_set_servers(json);
        free(json);
        if (err != ESP_OK) return err;
    }
    xSemaphoreTake(s_list_mux, portMAX_DELAY);
    memcpy(s_list, tmp, sizeof(srv_t) * n);
    s_nlist = n;
    s_active = 0;
    memset(s_down_until, 0, sizeof(s_down_until));
    xSemaphoreGive(s_list_mux);
    if (n) ESP_LOGI(TAG, "model servers: %d, first %s", n, tmp[0].url);
    else ESP_LOGI(TAG, "model servers: the pack's");
    return ESP_OK;
}

esp_err_t brain_set_servers(const cJSON *list) { return set_list(list, true); }

// For GET /api/info: "servers" (no keys: "key" true when one is set) and "server", the one in use.
void brain_servers_info(cJSON *o)
{
    cJSON *a = cJSON_AddArrayToObject(o, "servers");
    static const char *const job[SRV_N] = { "chat", "stt", "tts" };
    xSemaphoreTake(s_list_mux, portMAX_DELAY);
    for (int i = 0; i < s_nlist; i++) {
        cJSON *v = cJSON_CreateObject();
        cJSON_AddStringToObject(v, "url", s_list[i].url);
        cJSON_AddBoolToObject(v, "key", s_list[i].key[0] != 0);
        for (int j = 0; j < SRV_N; j++) cJSON_AddStringToObject(v, job[j], s_list[i].model[j]);
        cJSON_AddItemToArray(a, v);
    }
    cJSON_AddNumberToObject(o, "server", s_nlist ? s_active : -1);
    xSemaphoreGive(s_list_mux);
}

// ---- STT -----------------------------------------------------------------
static char *transcribe_on(const target_t *t, const int16_t *pcm, size_t samples, bool *down)
{
    static const char *B = "----facet7d3f";
    char head[512], u[200];
    const cJSON *lang = setting("stt", "language");
    int hl = snprintf(head, sizeof(head),
        "--%s\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n%s\r\n"
        "--%s\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n%s\r\n"
        "--%s\r\nContent-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n",
        B, t->model, B, cJSON_IsString(lang) ? lang->valuestring : "en", B);
    char tail[64];
    int tl = snprintf(tail, sizeof(tail), "\r\n--%s--\r\n", B);

    uint32_t data = samples * 2;
    uint8_t wav[44];
    memcpy(wav, "RIFF", 4); *(uint32_t *)(wav + 4) = 36 + data; memcpy(wav + 8, "WAVEfmt ", 8);
    *(uint32_t *)(wav + 16) = 16; *(uint16_t *)(wav + 20) = 1; *(uint16_t *)(wav + 22) = 1;
    *(uint32_t *)(wav + 24) = AUDIO_RATE; *(uint32_t *)(wav + 28) = AUDIO_RATE * 2;
    *(uint16_t *)(wav + 32) = 2; *(uint16_t *)(wav + 34) = 16; memcpy(wav + 36, "data", 4); *(uint32_t *)(wav + 40) = data;

    url(t, u, sizeof(u), "/audio/transcriptions");
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_POST, .timeout_ms = 60000, .buffer_size = 2048 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    char ct[80];
    snprintf(ct, sizeof(ct), "multipart/form-data; boundary=%s", B);
    esp_http_client_set_header(h, "Content-Type", ct);
    http_auth(h, t->key);
    char *text = NULL;
    *down = true;
    if (esp_http_client_open(h, hl + 44 + data + tl) == ESP_OK) {
        esp_http_client_write(h, head, hl);
        esp_http_client_write(h, (const char *)wav, 44);
        esp_http_client_write(h, (const char *)pcm, data);
        esp_http_client_write(h, tail, tl);
        esp_http_client_fetch_headers(h);
        char resp[1024];
        int n = esp_http_client_read_response(h, resp, sizeof(resp) - 1);
        *down = unreachable(esp_http_client_get_status_code(h));
        if (n > 0 && esp_http_client_get_status_code(h) == 200) {
            resp[n] = 0;
            cJSON *j = cJSON_Parse(resp);
            const cJSON *t = cJSON_GetObjectItem(j, "text");
            if (cJSON_IsString(t)) text = strdup(t->valuestring);
            cJSON_Delete(j);
        } else {
            ESP_LOGE(TAG, "STT failed: HTTP %d", esp_http_client_get_status_code(h));
        }
    }
    esp_http_client_cleanup(h);
    return text;
}

// Heard on the active server; when that one isn't there and another is now, heard there.
static char *transcribe(const int16_t *pcm, size_t samples)
{
    target_t t;
    bool down;
    target(SRV_STT, &t);
    char *text = transcribe_on(&t, pcm, samples, &down);
    if (!text && down && failover(t.idx)) {
        target(SRV_STT, &t);
        text = transcribe_on(&t, pcm, samples, &down);
    }
    return text;
}

// ---- TTS task ------------------------------------------------------------
// Qwen3-TTS (Base), cloning the persona's voice from its reference clip, as the web brain does.
// The clip (up to ~1 MB as base64) is encoded straight from flash while the request is sent.
static bool send_clip_base64(esp_http_client_handle_t h, FILE *f)
{
    EXT_RAM_BSS_ATTR static uint8_t raw[3072];
    EXT_RAM_BSS_ATTR static unsigned char b64[4097];
    size_t n, out;
    while ((n = fread(raw, 1, sizeof(raw), f)) > 0) {
        if (mbedtls_base64_encode(b64, sizeof(b64), &out, raw, n) != 0) return false;
        if (esp_http_client_write(h, (const char *)b64, out) != (int)out) return false;
    }
    return true;
}

// A clip goes along with every sentence, so it goes as small as it can: 16-bit WAV -> IMA ADPCM WAV, a
// quarter of the size, and the voice comes out the same. common/ima.c, and web/clip.js in the app.
// Whole clips (up to 900 KB of base64) held up the sentence, and took the air from the other Facets here.
static int clip_samples(FILE *f, int *rate)        // 0: not a plain 16-bit mono WAV; sent as it is
{
    uint8_t h[44];
    bool ok = fread(h, 1, 44, f) == 44 && !memcmp(h, "RIFF", 4) && !memcmp(h + 8, "WAVEfmt ", 8) && h[16] == 16 && h[20] == 1
        && h[22] == 1 && h[34] == 16 && !memcmp(h + 36, "data", 4);
    uint32_t bytes = h[40] | h[41] << 8 | h[42] << 16 | (uint32_t)h[43] << 24;
    *rate = h[24] | h[25] << 8 | h[26] << 16;
    if (!ok) rewind(f);
    return ok ? bytes / 2 : 0;
}
typedef struct { uint8_t raw[3072]; unsigned char b64[4097]; size_t n; } b64_out_t;
static bool b64_put(esp_http_client_handle_t h, b64_out_t *o, const uint8_t *p, size_t n, bool last)
{
    while (n || last) {
        size_t k = sizeof(o->raw) - o->n < n ? sizeof(o->raw) - o->n : n, out;
        memcpy(o->raw + o->n, p, k);
        o->n += k; p += k; n -= k;
        if (o->n < sizeof(o->raw) && !last) break;           // 3072 is a whole number of threes: no padding inside
        if (o->n && (mbedtls_base64_encode(o->b64, sizeof(o->b64), &out, o->raw, o->n) != 0
                     || esp_http_client_write(h, (const char *)o->b64, out) != (int)out)) return false;
        o->n = 0;
        if (!n) break;
    }
    return true;
}

static bool send_clip_ima(esp_http_client_handle_t h, FILE *f, int samples, int rate)
{
    EXT_RAM_BSS_ATTR static b64_out_t o;
    EXT_RAM_BSS_ATTR static int16_t pcm[IMA_SAMPLES];
    uint8_t head[IMA_HEAD], block[IMA_BLOCK];
    o.n = 0;
    ima_head(head, samples, rate);
    if (!b64_put(h, &o, head, sizeof(head), false)) return false;
    int idx = 0;
    for (int at = 0; at < samples; at += IMA_SAMPLES) {
        size_t got = fread(pcm, 2, samples - at < IMA_SAMPLES ? samples - at : IMA_SAMPLES, f);
        memset(pcm + got, 0, (IMA_SAMPLES - got) * 2);
        ima_block(pcm, &idx, block);
        if (!b64_put(h, &o, block, sizeof(block), false)) return false;
    }
    return b64_put(h, &o, NULL, 0, true);
}

// Whether a speech model clones from a clip, as web/voices.js clones() decides: Qwen3-TTS Base
// ("qwen3-tts" and later "base") or Kyutai Pocket TTS ("pocket-tts"), any case. Other models take
// a voice name and no clip.
static bool clones(const char *model)
{
    if (!model) return false;
    char low[96];
    size_t i = 0;
    for (; model[i] && i < sizeof(low) - 1; i++) low[i] = (char)tolower((unsigned char)model[i]);
    low[i] = 0;
    const char *q = strstr(low, "qwen3-tts");
    return (q && strstr(q, "base")) || strstr(low, "pocket-tts");
}

// ---- speech played while it's still being made (like web/livespeech.js) ----
// Asked for a WAV with "stream", omlx sends the sound as it goes: a long sentence starts after ~0.4 s,
// not ~3.7 s. A server that refuses is asked for the whole sentence as PCM, and remembered.
#define LIVE_START 0.35f                  // seconds of sound to have before it starts
#define LIVE_HOLD (AUDIO_RATE * 2 * 20)   // bytes held back at most while waiting for enough
static char s_no_live[2][200];            // "server model" that doesn't
static voice_times_t s_voice;             // the last sentence, for /api/info
voice_times_t brain_voice_times(void) { return s_voice; }
static char s_whole_clip[200];            // "server model" that wants the clip as it is
static float s_reserve = LIVE_START;      // more after a line that ran dry, back down by and by
static void no_live_key(const target_t *t, char *out, size_t n) { snprintf(out, n, "%s %s", t->base, t->model); }

// ---- a line of small talk made ready while the other Facet is still talking ----
// Its sound is kept here, not played, until the line itself comes up in s_says. If that's before all
// of it is made, what's here starts playing and the rest follows as it comes. It's kept in s_take, after
// the last reply (small talk isn't kept for replay): there isn't PSRAM to spare for a buffer of its own.
#define AHEAD_MIN (AUDIO_RATE * 6)        // samples: with less room than this after the reply, it's not tried
static struct { int16_t *pcm; size_t n, max; char *text; uint32_t gen; bool making, stop, whole; say_t *up; } s_ahead;   // the speech task's own
static void say_begin(const say_t *s);

static void ahead_clear(void)
{
    free(s_ahead.text);
    memset(&s_ahead, 0, sizeof(s_ahead));
}

// Has the line come up? Something else to say, or a line that no longer counts, ends the making.
static void ahead_check(void)
{
    say_t next;
    if (!s_ahead.making || s_ahead.stop || xQueuePeek(s_says, &next, 0) != pdTRUE) return;
    if (next.gen != s_ahead.gen || next.ahead || !next.text || strcmp(next.text, s_ahead.text)) { s_ahead.stop = true; return; }
    xQueueReceive(s_says, s_ahead.up, 0);
    s_ahead.making = false;                       // from here on it's played as it comes
    say_begin(s_ahead.up);
    audio_play(s_ahead.pcm, s_ahead.n);
}

// The sound of a line, as it comes: to the speaker, or kept for later.
static void sound_out(const int16_t *pcm, size_t n)
{
    ahead_check();
    if (!s_ahead.making) { audio_more(true); audio_play(pcm, n); take_add(pcm, n); return; }
    if (s_ahead.stop) return;
    if (s_ahead.n + n > s_ahead.max) { s_ahead.stop = true; return; }
    memcpy(s_ahead.pcm + s_ahead.n, pcm, n * 2);
    s_ahead.n += n;
}

typedef struct {
    uint8_t head[256];                    // the WAV's header, until its sound begins
    size_t nhead;
    bool sound, bad;
    uint8_t *held;                        // sound not played yet: there isn't enough to start
    size_t nheld;
    bool going, odd;
    uint8_t half;                         // the first byte of a sample cut in two
    float have, first;                    // seconds of sound come; how much of it at once at the start
    int64_t t0;
    int letters;
    float speed;
} live_t;

static uint32_t le32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

// Where the sound begins in the header so far, 0 when it isn't all here; bad: not one we can play.
static size_t wav_sound(live_t *v)
{
    const uint8_t *b = v->head;
    if (v->nhead < 12) return 0;
    if (memcmp(b, "RIFF", 4) || memcmp(b + 8, "WAVE", 4)) { v->bad = true; return 0; }
    bool fmt = false;
    for (size_t i = 12; i + 8 <= v->nhead;) {
        uint32_t size = le32(b + i + 4);
        if (!memcmp(b + i, "data", 4)) { v->bad = !fmt; return i + 8; }
        if (!memcmp(b + i, "fmt ", 4)) {
            if (i + 24 > v->nhead) return 0;
            fmt = b[i + 8] == 1 && b[i + 10] == 1 && le32(b + i + 12) == AUDIO_RATE && b[i + 22] == 16;
            if (!fmt) { v->bad = true; return 0; }
        }
        if (size > sizeof(v->head)) { v->bad = true; return 0; }
        i += 8 + size + (size & 1);
    }
    if (v->nhead == sizeof(v->head)) v->bad = true;
    return 0;
}

// Enough to start without running dry? web/livespeech.js enough().
static bool live_enough(const live_t *v)
{
    if (v->have < s_reserve) return false;
    float more = v->have - v->first, took = (esp_timer_get_time() - v->t0) / 1e6f;
    if (more <= 0 || took <= 0) return v->have >= s_reserve * 2;
    float rate = more / took * 0.9f;
    float left = v->letters * 0.065f / v->speed - v->have;
    if (left < 0) left = 0;
    return rate >= 1 || v->have >= left * (1 / rate - 1);
}

static void live_play(live_t *v, const uint8_t *p, size_t n)   // whole samples, aligned by the caller
{
    sound_out((const int16_t *)p, n / 2);
}

static void live_flush(live_t *v)
{
    if (v->nheld) live_play(v, v->held, v->nheld & ~(size_t)1);
    v->nheld = 0;
}

// Sound as it came from the server, in pieces of any size. buf: aligned, with room for one byte more.
static void live_feed(live_t *v, uint8_t *buf, size_t n)
{
    if (!v->sound) {                      // still the header: byte by byte, it's short
        size_t k = 0, at = 0;
        while (k < n && !v->bad && !(at = wav_sound(v)) && v->nhead < sizeof(v->head)) v->head[v->nhead++] = buf[k++];
        if (!at && !v->bad) at = wav_sound(v);
        if (!at || v->bad) return;
        v->sound = true;
        n -= k;
        memmove(buf, buf + k, n);
    }
    if (v->odd) { memmove(buf + 1, buf, n); buf[0] = v->half; n++; v->odd = false; }
    if (n & 1) { v->half = buf[n - 1]; v->odd = true; n--; }
    if (!n) return;
    v->have += n / 2.f / AUDIO_RATE;
    if (!v->t0) { v->t0 = esp_timer_get_time(); v->first = v->have; }
    if (v->going) { live_play(v, buf, n); return; }
    if (v->held && v->nheld + n <= LIVE_HOLD) { memcpy(v->held + v->nheld, buf, n); v->nheld += n; }
    else { live_flush(v); v->going = true; live_play(v, buf, n); return; }     // no room to wait any longer
    if (live_enough(v)) { live_flush(v); v->going = true; }
}

// True when the server wasn't there (nothing was played). *again: live didn't work and nothing was
// played, ask the usual way; 2: this server never streams speech, remember it; 3: it may not know the small clip.
static bool speak_on(const target_t *t, const char *text, bool live, bool small, int *again)
{
    char u[200];
    url(t, u, sizeof(u), "/audio/speech");
    const char *model = t->model;
    bool cloning = clones(model), down = true;
    cJSON *body = cJSON_CreateObject();
    cJSON_AddStringToObject(body, "model", model);
    cJSON_AddStringToObject(body, "input", text);
    cJSON_AddNumberToObject(body, "speed", s_persona->speed);
    cJSON_AddStringToObject(body, "response_format", live ? "wav" : "pcm");
    if (live) { cJSON_AddBoolToObject(body, "stream", true); cJSON_AddNumberToObject(body, "streaming_interval", 0.3); }
    if (!cloning) {   // a standard speech model: a voice name, the persona's, else the pack's
        const char *v = s_persona->voice && *s_persona->voice ? s_persona->voice
                      : cJSON_GetStringValue(setting("tts", "voice"));
        cJSON_AddStringToObject(body, "voice", v && *v ? v : "alloy");
    }
    FILE *clip = cloning && s_persona->ref_clip ? fopen(s_persona->ref_clip, "rb") : NULL;
    long clip_len = clip ? storage_size(s_persona->ref_clip) : 0;
    if (clip) {
        cJSON_AddStringToObject(body, "ref_text", s_persona->ref_text);
        cJSON_AddRawToObject(body, "temperature", "0.3");   // steadier from sentence to sentence (web/voices.js STEADY)
    }
    int clip_rate = 0, samples = clip && small ? clip_samples(clip, &clip_rate) : 0;
    if (samples) clip_len = ima_size(samples);
    char *json = cJSON_PrintUnformatted(body);
    cJSON_Delete(body);
    // With a clip the body is  {...,"ref_audio":"<base64>"}: the JSON minus its closing brace,
    // then the clip, then the end.
    size_t jl = strlen(json);
    static const char *open_ref = ",\"ref_audio\":\"", *close_ref = "\"}";
    size_t b64_len = clip ? 4 * ((clip_len + 2) / 3) : 0;
    size_t total = clip ? (jl - 1) + strlen(open_ref) + b64_len + strlen(close_ref) : jl;

    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_POST, .timeout_ms = 60000, .buffer_size = 4096 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    esp_http_client_set_header(h, "Content-Type", "application/json");
    http_auth(h, t->key);
    uint32_t gen = s_gen;
    int64_t asked = esp_timer_get_time();
    if (esp_http_client_open(h, total) == ESP_OK) {
        bool sent;
        if (clip) {
            sent = esp_http_client_write(h, json, jl - 1) == (int)(jl - 1)
                && esp_http_client_write(h, open_ref, strlen(open_ref)) > 0
                && (samples ? send_clip_ima(h, clip, samples, clip_rate) : send_clip_base64(h, clip))
                && esp_http_client_write(h, close_ref, strlen(close_ref)) > 0;
        } else {
            sent = esp_http_client_write(h, json, jl) == (int)jl;
        }
        if (!sent) ESP_LOGE(TAG, "TTS: sending the request failed");
        int sent_ms = (esp_timer_get_time() - asked) / 1000;
        esp_http_client_fetch_headers(h);
        int status = esp_http_client_get_status_code(h);
        down = unreachable(status);
        // Stream PCM into the player as it arrives; keep sample alignment across reads.
        EXT_RAM_BSS_ATTR static uint8_t buf[4096 + 4] __attribute__((aligned(4)));
        if (samples && !down && status != 200) *again = 3;
        else if (status == 200 && live) {
            EXT_RAM_BSS_ATTR static live_t v;
            static uint8_t *held;
            if (!held) held = heap_caps_malloc(LIVE_HOLD, MALLOC_CAP_SPIRAM);     // kept: every line needs it
            memset(&v, 0, sizeof(v));
            v.held = held;
            v.letters = strlen(text);
            v.speed = s_persona->speed > 0.1f ? s_persona->speed : 1;
            int64_t began = 0;
            audio_gaps_t gaps = audio_gaps();
            int n;
            while (gen == s_gen && !s_ahead.stop && !v.bad && (n = esp_http_client_read(h, (char *)buf, 2048)) > 0) {
                live_feed(&v, buf, n);
                if (v.going && !began) began = esp_timer_get_time();
            }
            if (gen == s_gen && !v.bad) live_flush(&v);
            float came = v.t0 ? (esp_timer_get_time() - v.t0) / 1e6f : 0;
            audio_more(false);
            if (v.bad) *again = 2;
            if (!v.bad) s_ahead.whole = true;
            if (!v.bad && !s_ahead.making) {
                audio_gaps_t g = audio_gaps();
                bool dry = g.n > gaps.n;
                s_reserve = dry ? fminf(1.5f, s_reserve + 0.4f) : fmaxf(LIVE_START, s_reserve - 0.05f);
                s_voice = (voice_times_t){ .sent_ms = sent_ms, .gaps = g.n - gaps.n, .gap_ms = g.ms - gaps.ms, .pace = came > 0.05f ? (v.have - v.first) / came : 0, .streamed = true, .letters = v.letters, .wait_ms = ((began ? began : esp_timer_get_time()) - asked) / 1000, .sound_ms = v.have * 1000 };
                ESP_LOGI(TAG, "speech: %d ms of sound, asked in %d, playing after %d ms, came x%.1f, ran dry %d times", s_voice.sound_ms, s_voice.sent_ms, s_voice.wait_ms, s_voice.pace, s_voice.gaps);
            }
        } else if (live) {
            if (!down) *again = status == 400 || status == 404 || status == 415 || status == 422 || status == 501 ? 2 : 1;
        } else if (status == 200) {
            int carry = 0, n = 0;
            while (gen == s_gen && !s_ahead.stop && (n = esp_http_client_read(h, (char *)buf + carry, 4096)) > 0) {
                n += carry;
                carry = n & 1;
                sound_out((const int16_t *)buf, n / 2);
                if (carry) buf[0] = buf[n - 1];
            }
            s_ahead.whole = n == 0;
        } else {
            ESP_LOGE(TAG, "TTS failed: HTTP %d", esp_http_client_get_status_code(h));
        }
    }
    audio_more(false);
    esp_http_client_cleanup(h);
    if (clip) fclose(clip);
    free(json);
    return down;
}

// With the clip made small, or as it is for a server that refuses that (remembered, when that was why).
static bool speak_clip(const target_t *t, const char *text, bool live, int *again)
{
    char key[200];
    no_live_key(t, key, sizeof(key));
    bool small = strcmp(key, s_whole_clip) != 0;
    *again = 0;
    bool down = speak_on(t, text, live, small, again);
    if (*again != 3) return down;
    *again = 0;
    down = speak_on(t, text, live, false, again);
    if (!down && !*again) {
        ESP_LOGI(TAG, "%s wants the clip as it is", t->base);
        strlcpy(s_whole_clip, key, sizeof(s_whole_clip));
    }
    return down;
}

static void speak(const char *text)
{
    target_t t;
    target(SRV_TTS, &t);
    char key[200];
    no_live_key(&t, key, sizeof(key));
    int again = 1;
    uint32_t gen = s_gen;
    bool down = false;
    if (strcmp(key, s_no_live[0]) && strcmp(key, s_no_live[1])) {
        down = speak_clip(&t, text, true, &again);
        if (gen != s_gen || (!down && !again)) return;
        if (again == 2) {
            ESP_LOGI(TAG, "%s doesn't stream speech: asking for whole sentences", t.base);
            strlcpy(s_no_live[1], s_no_live[0], sizeof(s_no_live[1]));
            strlcpy(s_no_live[0], key, sizeof(s_no_live[0]));
        }
    }
    if (!down) down = speak_clip(&t, text, false, &again);
    if (down && failover(t.idx)) {
        target(SRV_TTS, &t);
        speak_clip(&t, text, false, &again);
    }
}

// Is there a recording of this line on the card?
static bool ready_has(const char *text)
{
    if (!ready_card()) return false;
    char path[48];
    ready_path(s_persona->id, text, path, sizeof(path));
    struct stat st;
    return stat(path, &st) == 0;
}

// A line recorded ahead (Studio's ready-made lines, on the microSD card): played from the card,
// in place of asking for it again. False when there's no card or no recording of this line.
static bool speak_ready(const char *text)
{
    if (!ready_card()) return false;
    char path[48];
    ready_path(s_persona->id, text, path, sizeof(path));
    FILE *f = fopen(path, "rb");
    if (!f) return false;
    ESP_LOGI(TAG, "ready-made: %s", text);
    EXT_RAM_BSS_ATTR static int16_t pcm[2048];
    uint32_t gen = s_gen;
    size_t n;
    while (gen == s_gen && (n = fread(pcm, sizeof(int16_t), 2048, f)) > 0) {
        audio_play(pcm, n);
        take_add(pcm, n);
    }
    fclose(f);
    return true;
}

static volatile bool s_tts_busy;   // a sentence is being synthesized/queued right now
static volatile bool s_idle_saying; // an idle line or small talk is being said
static volatile bool s_chatting;   // working out its next line of small talk
static volatile bool s_brain_busy; // a turn is still being worked out (e.g. a tool lookup)
static volatile bool s_asked;      // the last thing said ended in a question

// A line is about to be heard: the face, the caption, the others in the room, the volume.
static void say_begin(const say_t *s)
{
    s_tts_busy = true;
    if (s->expr) face_set_expression(s->expr);
    // Not over a persona change: wait until the new face is in, lit and still (a
    // ready-made greeting would otherwise start while it's still fading in).
    for (int i = 0; i < 160 && !face_settled() && s->gen == s_gen; i++) vTaskDelay(pdMS_TO_TICKS(50));
    face_set_state(ST_SPEAKING);
    if (pack_captions()) face_caption(s->text);
    s_take_skip = s->idle;
    s_idle_saying = s->idle;
    room_said(s->text);
    if (!s->idle) take_sentence(s->text);
    // An idle line plays at its own share of the volume (Devices page), back up after.
    if (s->idle && dev_idle_volume() < 100) audio_set_volume(dev_volume() * dev_idle_volume() / 100);
}

// Makes a line's sound ready. True when the line came up meanwhile (*up): it's said, as far as it goes.
static bool make_ahead(say_t *s, say_t *up)
{
    ahead_clear();
    if (s->gen != s_gen || ready_has(s->text)) return false;     // on the card already: nothing to make
    size_t kept = s_take_len;
    if (!s_take || TAKE_MAX - kept < AHEAD_MIN || !(s_ahead.text = strdup(s->text))) return false;   // made when it comes up, as before
    s_ahead.pcm = s_take + kept;
    s_ahead.max = TAKE_MAX - kept;
    s_ahead.gen = s->gen;
    s_ahead.up = up;
    s_ahead.making = true;
    speak(s->text);
    bool said = !s_ahead.making, good = s_ahead.whole && !s_ahead.stop && s_ahead.n && s->gen == s_gen;
    s_ahead.making = s_ahead.stop = false;
    if (said || !good) ahead_clear();
    return said;
}

// The line made ready, if this is it. Either way it's not needed any more.
static bool speak_ahead(const say_t *s)
{
    bool it = s_ahead.text && s_ahead.gen == s->gen && !strcmp(s_ahead.text, s->text);
    if (it) audio_play(s_ahead.pcm, s_ahead.n);
    ahead_clear();
    return it;
}

static void tts_task(void *arg)
{
    say_t s;
    for (;;) {
        xQueueReceive(s_says, &s, portMAX_DELAY);
        bool begun = false;
        if (s.ahead) {                   // nobody hears this yet
            say_t up;
            begun = make_ahead(&s, &up);
            free(s.text);
            if (!begun) continue;
            s = up;
        }
        s_tts_busy = true;
        if (begun || s.gen == s_gen) {
            if (s.expr && !(s.text && *s.text)) face_set_expression(s.expr);
            if (s.text && *s.text) {
                if (!begun) {
                    say_begin(&s);
                    if (!speak_ahead(&s) && !speak_ready(s.text)) speak(s.text);
                }
                if (s.idle && dev_idle_volume() < 100) {
                    while (s.gen == s_gen && audio_is_playing()) vTaskDelay(pdMS_TO_TICKS(20));
                    audio_set_volume(dev_volume());
                }
                s_take_skip = false;
                s_asked = !s.idle && ends_with_question(s.text);   // an idle line asks nobody
            }
        }
        free(s.text);
        s_tts_busy = false;
        // Idle once nothing is queued and the speaker has drained.
        if (uxQueueMessagesWaiting(s_says) == 0) {
            while (audio_is_playing() && uxQueueMessagesWaiting(s_says) == 0) vTaskDelay(pdMS_TO_TICKS(50));
            s_idle_saying = false;
            if (uxQueueMessagesWaiting(s_says) == 0 && s.gen == s_gen && !s_brain_busy) {
                bool asked = s_asked;
                s_asked = false;
                face_set_state(ST_IDLE);
                follow_up(asked);   // listen for the answer
            }
        }
    }
}

// ---- said at the EyeBot (remote.c) ----
// What was said to this Facet there: its name taken off ("" when that's all), or NULL: not for it.
static char *there_words(const job_t *j)
{
    int ms = j->samples * 1000 / AUDIO_RATE;
    int64_t now = esp_timer_get_time();
    if (ui_asleep() || face_get_state() == ST_LISTENING || now - j->at > 8000000) return NULL;   // busy with someone here, or old
    // This Facet's own voice, or another's in the room, may be what the EyeBot heard.
    if (!j->button && (audio_here_within(ms + 800) || room_spoke_within(900))) return NULL;
    bool answer = j->button || j->at - ms * 1000LL < s_there_until;
    char *text = transcribe(j->pcm, j->samples), *rest = NULL;
    if (text && *text) {
        const char *names[16] = { s_persona->name, s_persona->id, net_name() };
        int n = 3;
        if (j->main) names[n++] = remote_name();
        const cJSON *a;
        cJSON_ArrayForEach(a, s_persona->aliases) if (n < 16 && cJSON_IsString(a)) names[n++] = a->valuestring;
        rest = called_by(text, names, n);
        if (!rest && answer) rest = strdup(text);
    }
    ESP_LOGI(TAG, "at %s: %s%s", remote_name(), text ? text : "(nothing)", rest ? "" : " (not for me)");
    free(text);
    if (rest) s_there_until = 0;
    return rest;
}

static void on_segment(const char *text, const char *expr, void *ctx)
{
    say_t s = { .text = strdup(text), .expr = expr, .gen = *(uint32_t *)ctx };
    xQueueSend(s_says, &s, portMAX_DELAY);
}

// "Today is Friday, December 18, 2026." and "It's 3:15 PM." (web/clock.js dateLine, timeLine),
// once the clock has been set from the network; false before that.
static bool clock_set(struct tm *tm)
{
    time_t t = time(NULL);
    localtime_r(&t, tm);
    return tm->tm_year + 1900 >= 2025;
}

static bool date_line(char *out, size_t n)
{
    struct tm tm;
    if (!clock_set(&tm)) return false;
    char day[40];
    strftime(day, sizeof(day), "%A, %B", &tm);
    snprintf(out, n, "Today is %s %d, %d.", day, tm.tm_mday, tm.tm_year + 1900);
    return true;
}

static bool time_line(char *out, size_t n)
{
    struct tm tm;
    if (!clock_set(&tm)) return false;
    int h = tm.tm_hour % 12 ? tm.tm_hour % 12 : 12;
    snprintf(out, n, "It's %d:%02d %s.", h, tm.tm_min, tm.tm_hour < 12 ? "AM" : "PM");
    return true;
}

static bool now_line(char *out, size_t n)   // both (web/clock.js nowLine)
{
    char d[80], t[32];
    if (!date_line(d, sizeof(d)) || !time_line(t, sizeof(t))) return false;
    snprintf(out, n, "%s %s", d, t);
    return true;
}

// ---- LLM stream ------------------------------------------------------------
// Tool calls, as they stream in (arguments arrive in pieces).
#define MAX_CALLS 6
typedef struct { char id[64], name[64]; char *args; size_t args_len; } call_t;

static bool write_all(esp_http_client_handle_t h, const char *buf, size_t len)
{
    while (len) {
        int n = esp_http_client_write(h, buf, len);
        if (n <= 0) return false;
        buf += n; len -= n;
    }
    return true;
}

static void append(char **s, size_t *len, const char *add)
{
    size_t al = strlen(add);
    char *t = realloc(*s, *len + al + 1);
    if (!t) return;
    memcpy(t + *len, add, al + 1);
    *s = t; *len += al;
}

// One streamed completion: content goes to the chunker (spoken as it arrives) and to *reply;
// returns how many tool calls the model made (in calls), or -1 if the request failed.
// llm.extra_body (chat_template_kwargs and the like) is understood by omlx and vLLM and refused by
// strict servers such as OpenAI's. Once the chat server refuses it by name, stop sending it, as
// web/brain.js postChat does.
static bool s_no_extra;

// Whether a refused request's error names a field of llm.extra_body.
static bool refuses_extra(const char *err)
{
    const cJSON *e;
    cJSON_ArrayForEach(e, setting("llm", "extra_body")) if (e->string && strstr(err, e->string)) return true;
    return false;
}

// Returns the number of tool calls, 0 for a plain reply, -1 on failure, -2 when the server
// refused llm.extra_body (send again without it), -3 when the server wasn't there (*idx: which).
static int completion(const char *json, chunker_t *ch, char **reply, size_t *reply_len, call_t *calls, uint32_t gen, int *idx)
{
    char u[200];
    target_t t;
    target(SRV_CHAT, &t);
    *idx = t.idx;
    url(&t, u, sizeof(u), "/chat/completions");
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_POST, .timeout_ms = 120000, .buffer_size = 2048 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    esp_http_client_set_header(h, "Content-Type", "application/json");
    http_auth(h, t.key);
    int ncalls = 0;
    if (esp_http_client_open(h, strlen(json)) != ESP_OK) {
        ESP_LOGE(TAG, "can't reach the chat server at %s", u);
        face_set_state(ST_OFFLINE);
        esp_http_client_cleanup(h);
        return -3;
    }
    write_all(h, json, strlen(json));
    esp_http_client_fetch_headers(h);
    int status = esp_http_client_get_status_code(h);
    if (status != 200) {
        char err[512];
        int got = esp_http_client_read(h, err, sizeof(err) - 1);
        err[got > 0 ? got : 0] = 0;
        if (!s_no_extra && (status == 400 || status == 422) && refuses_extra(err)) {
            esp_http_client_cleanup(h);
            return -2;
        }
        ESP_LOGE(TAG, "LLM failed: HTTP %d %.200s", status, err);
        face_set_expression("sad");
        face_set_state(ST_IDLE);
        esp_http_client_cleanup(h);
        return unreachable(status) ? -3 : -1;
    }
    EXT_RAM_BSS_ATTR static char line[4096];
    size_t ll = 0;
    char rb[512];
    int n;
    bool done = false;
    while (!done && gen == s_gen && (n = esp_http_client_read(h, rb, sizeof(rb))) > 0) {
        for (int i = 0; i < n && !done; i++) {
            if (rb[i] != '\n') { if (ll < sizeof(line) - 1) line[ll++] = rb[i]; continue; }
            line[ll] = 0;
            ll = 0;
            if (strncmp(line, "data:", 5) != 0) continue;
            const char *d = line + 5;
            while (*d == ' ') d++;
            if (strncmp(d, "[DONE]", 6) == 0) { done = true; break; }
            cJSON *j = cJSON_Parse(d);
            const cJSON *delta = cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(j, "choices"), 0), "delta");
            const cJSON *c = cJSON_GetObjectItem(delta, "content");
            if (cJSON_IsString(c) && *c->valuestring) {
                append(reply, reply_len, c->valuestring);
                if (ch) chunker_feed(ch, c->valuestring, on_segment, &gen);   // NULL: not said as it comes
            }
            const cJSON *tc;
            cJSON_ArrayForEach(tc, cJSON_GetObjectItem(delta, "tool_calls")) {
                const cJSON *ix = cJSON_GetObjectItem(tc, "index");
                int k = cJSON_IsNumber(ix) ? ix->valueint : ncalls;
                if (k < 0 || k >= MAX_CALLS) continue;
                if (k >= ncalls) {
                    for (int z = ncalls; z <= k; z++) memset(&calls[z], 0, sizeof(call_t));
                    ncalls = k + 1;
                }
                call_t *cl = &calls[k];
                const char *id = cJSON_GetStringValue(cJSON_GetObjectItem(tc, "id"));
                if (id && *id) strlcpy(cl->id, id, sizeof(cl->id));
                const cJSON *fn = cJSON_GetObjectItem(tc, "function");
                const char *nm = cJSON_GetStringValue(cJSON_GetObjectItem(fn, "name"));
                if (nm) strlcat(cl->name, nm, sizeof(cl->name));
                const char *ar = cJSON_GetStringValue(cJSON_GetObjectItem(fn, "arguments"));
                if (ar) append(&cl->args, &cl->args_len, ar);
            }
            cJSON_Delete(j);
        }
    }
    esp_http_client_cleanup(h);
    return ncalls;
}

// ---- one-off questions to the chat model (memory, summaries) --------------------------------
// Not streamed, temperature 0. The answer's text (malloc'd, any thinking removed) or NULL.
static char *chat_once_on(cJSON *messages, int max_tokens, const target_t *t, bool *down, const cJSON *tools)
{
    const cJSON *llm = cJSON_GetObjectItem(pack_settings(), "llm");
    cJSON *body = cJSON_CreateObject();
    cJSON_AddStringToObject(body, "model", t->model);
    cJSON_AddBoolToObject(body, "stream", false);
    cJSON_AddNumberToObject(body, "temperature", 0);
    cJSON_AddNumberToObject(body, "max_tokens", max_tokens);
    const cJSON *extra = s_no_extra ? NULL : cJSON_GetObjectItem(llm, "extra_body"), *e;
    cJSON_ArrayForEach(e, extra) cJSON_AddItemToObject(body, e->string, cJSON_Duplicate(e, true));
    cJSON_AddItemReferenceToObject(body, "messages", messages);
    if (cJSON_GetArraySize(tools)) cJSON_AddItemReferenceToObject(body, "tools", (cJSON *)tools);
    char *json = cJSON_PrintUnformatted(body);
    cJSON_Delete(body);
    if (!json) return NULL;
    char u[200];
    url(t, u, sizeof(u), "/chat/completions");
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_POST, .timeout_ms = 180000, .buffer_size = 2048 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    esp_http_client_set_header(h, "Content-Type", "application/json");
    http_auth(h, t->key);
    char *text = NULL, *buf = NULL;
    *down = true;
    if (esp_http_client_open(h, strlen(json)) == ESP_OK && write_all(h, json, strlen(json))) {
        esp_http_client_fetch_headers(h);
        int status = esp_http_client_get_status_code(h);
        *down = unreachable(status);
        size_t cap = 32768, got = 0;
        buf = heap_caps_malloc(cap + 1, MALLOC_CAP_SPIRAM);
        int n;
        while (buf && got < cap && (n = esp_http_client_read(h, buf + got, cap - got)) > 0) got += n;
        if (buf) buf[got] = 0;
        if (status == 200 && buf) {
            cJSON *j = cJSON_Parse(buf);
            const char *c = cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(
                cJSON_GetArrayItem(cJSON_GetObjectItem(j, "choices"), 0), "message"), "content"));
            if (c) {
                text = strdup(c);
                if (text) strip_thinking(text);
            }
            cJSON_Delete(j);
        } else ESP_LOGW(TAG, "chat model: HTTP %d", status);
    }
    free(buf);
    free(json);
    esp_http_client_cleanup(h);
    return text;
}

static char *chat_once(cJSON *messages, int max_tokens)
{
    target_t t;
    bool down;
    target(SRV_CHAT, &t);
    char *text = chat_once_on(messages, max_tokens, &t, &down, NULL);
    if (!text && down && failover(t.idx)) {
        target(SRV_CHAT, &t);
        text = chat_once_on(messages, max_tokens, &t, &down, NULL);
    }
    return text;
}

// ---- memory that saves itself (like web/memory.js) ------------------------------------------
static cJSON *s_known;            // the facts recalled for this turn: "already known" to the check

// Worth a check? Only when the user talked about themselves or asked to remember.
static bool worth_checking(const char *t)
{
    static const char *const words[] = { "i", "i'm", "im", "i've", "i'll", "i'd", "my", "me", "mine", "myself",
                                         "we", "we're", "our", "ours", "us", "remember" };
    char w[16];
    for (const char *c = t; *c; ) {
        while (*c && !isalnum((unsigned char)*c) && *c != '\'') c++;
        size_t n = 0;
        while (*c && (isalnum((unsigned char)*c) || *c == '\'')) { if (n < sizeof(w) - 1) w[n++] = tolower((unsigned char)*c); c++; }
        w[n] = 0;
        for (size_t i = 0; n && i < sizeof(words) / sizeof(*words); i++) if (!strcmp(w, words[i])) return true;
    }
    return false;
}

// The facts in the model's answer: a JSON object somewhere in it, sensible sentences only.
static int parse_facts(const char *text, cJSON *out)
{
    const char *a = strchr(text, '{'), *b = strrchr(text, '}');
    if (!a || !b || b < a) return 0;
    cJSON *j = cJSON_ParseWithLength(a, b - a + 1);
    int n = 0;
    const cJSON *f;
    cJSON_ArrayForEach(f, cJSON_GetObjectItem(j, "facts")) {
        if (!cJSON_IsString(f) || n >= 5) continue;
        char clean[201];
        size_t k = 0;
        bool space = false;
        for (const char *c = f->valuestring; *c && k < sizeof(clean) - 1; c++) {
            if (isspace((unsigned char)*c)) { space = k > 0; continue; }
            if (space) { clean[k++] = ' '; space = false; if (k >= sizeof(clean) - 1) break; }
            clean[k++] = *c;
        }
        clean[k] = 0;
        if (k < 12 || strlen(f->valuestring) > 200 || strncasecmp(clean, "the user", 8)) continue;
        bool dup = false;
        const cJSON *o;
        cJSON_ArrayForEach(o, out) if (!strcasecmp(o->valuestring, clean)) dup = true;
        if (!dup) { cJSON_AddItemToArray(out, cJSON_CreateString(clean)); n++; }
    }
    cJSON_Delete(j);
    return n;
}

static bool auto_save(void)
{
    const cJSON *on = setting("memory", "auto_save");
    return !cJSON_IsFalse(on) && mcp_can_remember() && cJSON_GetStringValue(setting("memory", "extract_prompt"));
}

// After a reply has been said: any lasting facts in that exchange go to memory_remember.
static void note_facts(const char *user_text, const char *reply)
{
    if (!auto_save() || !*reply || !worth_checking(user_text)) return;
    char now[160] = "";
    now_line(now, sizeof(now));
    char *sys = NULL;
    size_t sl = 0;
    sys = calloc(1, 1);
    append(&sys, &sl, cJSON_GetStringValue(setting("memory", "extract_prompt")));
    append(&sys, &sl, "\n\n");
    append(&sys, &sl, now);
    append(&sys, &sl, "\n\nAlready known:\n");
    const cJSON *k;
    int nk = 0;
    cJSON_ArrayForEach(k, s_known) { append(&sys, &sl, "- "); append(&sys, &sl, k->valuestring); append(&sys, &sl, "\n"); nk++; }
    if (!nk) append(&sys, &sl, "(nothing yet)");
    cJSON *msgs = cJSON_CreateArray();
    cJSON *m = cJSON_CreateObject();
    cJSON_AddStringToObject(m, "role", "system");
    cJSON_AddStringToObject(m, "content", sys);
    cJSON_AddItemToArray(msgs, m);
    free(sys);
    size_t ul = strlen(user_text) + strlen(reply) + 24;
    char *ex = malloc(ul);
    snprintf(ex, ul, "User: %s\nAssistant: %s", user_text, reply);
    m = cJSON_CreateObject();
    cJSON_AddStringToObject(m, "role", "user");
    cJSON_AddStringToObject(m, "content", ex);
    cJSON_AddItemToArray(msgs, m);
    free(ex);
    char *answer = chat_once(msgs, 200);
    cJSON_Delete(msgs);
    if (!answer) return;
    cJSON *facts = cJSON_CreateArray();
    parse_facts(answer, facts);
    free(answer);
    const cJSON *f;
    cJSON_ArrayForEach(f, facts) {
        cJSON *a = cJSON_CreateObject();
        cJSON_AddStringToObject(a, "fact", f->valuestring);
        char present[sizeof(s_room_names)];
        room_names(present, sizeof(present));
        if (s_speaker[0]) cJSON_AddStringToObject(a, "about", s_speaker);                         // who said it, by voice
        else if (present[0] && !strchr(present, ',')) cJSON_AddStringToObject(a, "about", present);   // the one person here
        char *args = cJSON_PrintUnformatted(a);
        cJSON_Delete(a);
        char *out = args ? mcp_call("memory_remember", args) : NULL;
        ESP_LOGI(TAG, "memory: %s -> %.60s", f->valuestring, out ? out : "");
        free(out);
        free(args);
    }
    cJSON_Delete(facts);
}

// ---- the conversation so far (like web/memory.js) ---------------------------------------------
static char *s_summary;           // the conversation before s_history (brain task only)
static const persona_t *s_summary_of;   // whose conversation it is: another persona drops it

static void summarize(cJSON *dropped)
{
    const char *prompt = cJSON_GetStringValue(setting("llm", "summary_prompt"));
    if (!prompt) prompt =
        "You keep a short running summary of a spoken conversation between a user and an assistant, so the "
        "assistant can carry on after older messages are gone. Fold the older messages below into the summary so far.\n\n"
        "Rules:\n- At most 80 words, plain sentences, past tense, from the assistant's side (\"The user asked…, I said…\").\n"
        "- Keep what matters for carrying on: topics, questions still open, promises, names, decisions. Drop greetings and small talk.\n"
        "- Reply with the new summary only.";
    char *u = NULL;
    size_t ul = 0;
    u = calloc(1, 1);
    append(&u, &ul, "Summary so far: ");
    append(&u, &ul, s_summary ? s_summary : "(none yet)");
    append(&u, &ul, "\n\nOlder messages:");
    const cJSON *m;
    cJSON_ArrayForEach(m, dropped) {
        const char *role = cJSON_GetStringValue(cJSON_GetObjectItem(m, "role"));
        append(&u, &ul, role && !strcmp(role, "user") ? "\nUser: " : "\nAssistant: ");
        append(&u, &ul, cJSON_GetStringValue(cJSON_GetObjectItem(m, "content")) ?: "");
    }
    cJSON *msgs = cJSON_CreateArray();
    cJSON *a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "role", "system");
    cJSON_AddStringToObject(a, "content", prompt);
    cJSON_AddItemToArray(msgs, a);
    a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "role", "user");
    cJSON_AddStringToObject(a, "content", u);
    cJSON_AddItemToArray(msgs, a);
    free(u);
    char *text = chat_once(msgs, 250);
    cJSON_Delete(msgs);
    if (text) {
        while (*text && isspace((unsigned char)*text)) memmove(text, text + 1, strlen(text));
        if (strlen(text) > 1200) text[1200] = 0;
        if (*text) { free(s_summary); s_summary = text; s_summary_of = s_persona; ESP_LOGI(TAG, "summary: %s", s_summary); }
        else free(text);
    }
}

// Too long: the older half (down to about half of keep, at a user message) becomes the summary,
// so the prompt's start, which the server caches, changes only now and then.
static void trim_history(void)
{
    int keep = cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "llm"), "history_turns")->valueint * 2;
    int n = cJSON_GetArraySize(s_history);
    if (n <= keep) return;
    int cut = n - (keep / 2 > 2 ? keep / 2 : 2);
    while (cut < n && strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetArrayItem(s_history, cut), "role")) ?: "", "user")) cut++;
    cJSON *dropped = cJSON_CreateArray();
    for (int i = 0; i < cut; i++) cJSON_AddItemToArray(dropped, cJSON_DetachItemFromArray(s_history, 0));
    summarize(dropped);
    cJSON_Delete(dropped);
}

// Whether the chat model takes pictures (Studio sends settings.vision.pictures: false for a
// text-only model). Pictures come from the tool server's camera_look; see mcp_call_seen.
static bool sees(void) { return !cJSON_IsFalse(setting("vision", "pictures")); }

// ---- a lookup line while a tool runs (like web/brain.js lookupLine) --------------------------
// Only one recorded on the microSD card: it must never hold up the answer behind it.
static void say_lookup(uint32_t gen)
{
    const cJSON *lines = cJSON_GetArraySize(s_persona->lookup_lines) ? s_persona->lookup_lines
                       : cJSON_GetObjectItem(pack_settings(), "lookup_lines");
    if (!ready_card() || !cJSON_GetArraySize(lines)) return;
    static char last[128];
    const char *pick[8];
    int n = 0;
    const cJSON *l;
    cJSON_ArrayForEach(l, lines) {
        if (!cJSON_IsString(l) || n >= 8 || (cJSON_GetArraySize(lines) > 1 && !strcmp(l->valuestring, last))) continue;
        char path[48];
        struct stat st;
        ready_path(s_persona->id, l->valuestring, path, sizeof(path));
        if (stat(path, &st) == 0) pick[n++] = l->valuestring;
    }
    if (!n) return;
    const char *line = pick[esp_random() % n];
    strlcpy(last, line, sizeof(last));
    say_t s = { .text = strdup(line), .gen = gen, .idle = true };   // not part of the reply
    if (xQueueSend(s_says, &s, 0) != pdTRUE) free(s.text);
}

// Tools the brain makes unneeded by telling the model already, and the ones for Studio and
// Settings, not personas: adding a camera points the tool server at any address (like
// web/brain.js TOLD_ALREADY).
// The short list (tools_mode 1): the pack's tools.few, or, from a pack sent before it had one,
// the same list as personas/_settings.yaml ships.
static const cJSON *few_list(void)
{
    static cJSON *dflt;
    const cJSON *few = cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "tools"), "few");
    if (cJSON_IsArray(few)) return few;
    if (!dflt) dflt = cJSON_Parse("[\"web_search\",\"get_weather\",\"calculate\",\"wikipedia_lookup\",\"news_headlines\","
                                  "\"memory_remember\",\"reminder_set\",\"intent__HassTurnOn\",\"intent__HassTurnOff\",\"show_picture\"]");
    return dflt;
}

static bool told_already(const char *name);

// Which tools the chat model gets: 2 all, 1 the short list (few_list), 0 none. A slow model
// server (a Pi) reads a short list far faster, and a small model picks from it better.
// This board's own choice (Devices page), else the pack's tools.mode.
int tools_mode(void)
{
    int own = dev_tools_mode();
    if (own >= 0) return own;
    const char *m = cJSON_GetStringValue(setting("tools", "mode")) ?: "";
    return !strcmp(m, "none") ? 0 : !strcmp(m, "few") ? 1 : 2;
}

static bool in_list(const cJSON *list, const char *name)
{
    const cJSON *e;
    cJSON_ArrayForEach(e, list) if (cJSON_IsString(e) && !strcmp(e->valuestring, name)) return true;
    return false;
}

static bool told_already(const char *name)
{
    return !strcmp(name, "memory_recall") || !strcmp(name, "get_current_datetime")
        || !strcmp(name, "camera_register") || !strcmp(name, "camera_forget");
}

// Was this place named by the user lately (any word of it, 4 letters or digits or more, in the
// last three things they said)? If not, it's the model's guess.
static bool named_lately(const char *loc)
{
    static const char *const VAGUE[] = { "here", "there", "your", "where", "wherever", "current", "location",
                                         "home", "local", "city", "town", "area", "near", "place", "default" };
    char w[48];
    for (const char *p = loc; *p;) {
        size_t n = 0;
        while (*p && !isalnum((unsigned char)*p)) p++;
        while (*p && isalnum((unsigned char)*p)) { if (n < sizeof(w) - 1) w[n++] = *p; p++; }
        w[n] = 0;
        bool vague = n < 4;
        for (size_t i = 0; !vague && i < sizeof(VAGUE) / sizeof(*VAGUE); i++) vague = !strcasecmp(w, VAGUE[i]);
        if (vague) continue;
        int seen = 0;
        for (int i = cJSON_GetArraySize(s_history) - 1; i >= 0 && seen < 3; i--) {
            const cJSON *m = cJSON_GetArrayItem(s_history, i);
            if (strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(m, "role")) ?: "", "user")) continue;
            seen++;
            const char *c = cJSON_GetStringValue(cJSON_GetObjectItem(m, "content"));
            if (c && strcasestr(c, w)) return true;
        }
    }
    return false;
}

// A tool's "location" the user didn't name (weather, sunrise, "near here"): where this Facet is
// instead, when it knows. A small model guesses a city otherwise, often New York.
static void fix_location(char **args)
{
    char place[DEV_PLACE_MAX + 1];
    dev_place(place, sizeof(place), NULL, 0);
    if (!place[0] || !*args) return;
    cJSON *a = cJSON_Parse(*args);
    const cJSON *l = cJSON_GetObjectItem(a, "location");
    if (cJSON_IsString(l) && strcasecmp(l->valuestring, place) && !named_lately(l->valuestring)) {
        ESP_LOGI(TAG, "location %s -> %s (not said)", l->valuestring, place);
        cJSON_ReplaceItemInObject(a, "location", cJSON_CreateString(place));
        char *fixed = cJSON_PrintUnformatted(a);
        if (fixed) { free(*args); *args = fixed; }
    }
    cJSON_Delete(a);
}

// This turn's tools: the tool server's, as many as the model server in use takes (tools_mode),
// and show_picture. *see: the chat model takes pictures, so camera_look is offered (on the short
// list too) and its rules go in the system prompt.
static cJSON *turn_tools(bool *see)
{
    int mode = tools_mode();
    const cJSON *few = few_list();
    const cJSON *all = s_persona->tools && !s_relaying && mode ? mcp_tools() : NULL, *t;
    *see = s_persona->tools && !s_relaying && sees() && mode;
    cJSON *tools = cJSON_CreateArray();
    cJSON_ArrayForEach(t, all) {
        const char *nm = cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(t, "function"), "name"));
        if (nm && !told_already(nm) && (mode == 2 || in_list(few, nm) || (*see && !strcmp(nm, "camera_look")) || (s_eyebots && !strncmp(nm, "eyebot_", 7)))) cJSON_AddItemToArray(tools, cJSON_Duplicate(t, true));
    }
    if (all && (mode == 2 || in_list(few, "show_picture"))) cJSON_AddItemToArray(tools, cJSON_Parse(SHOW_TOOL));
    return tools;
}

// System prompt (malloc'd): persona, today's date, style rules, tool rules, camera_look rules, the
// auto-save note, and the summary of the conversation so far. The same turn after turn.
static char *system_prompt(const cJSON *tools, bool see)
{
    const cJSON *tcfg = cJSON_GetObjectItem(pack_settings(), "tools"), *t;
    bool use_tools = cJSON_GetArraySize(tools) > 0;
    char *sp = calloc(1, 1);
    size_t sl = 0;
    append(&sp, &sl, s_persona->system_prompt);
    char line[160];
    if (date_line(line, sizeof(line))) { append(&sp, &sl, "\n\n"); append(&sp, &sl, line); }
    append(&sp, &sl, "\n\n");
    append(&sp, &sl, pack_style_rules());
    const char *rules = cJSON_GetStringValue(cJSON_GetObjectItem(tcfg, "rules"));
    if (use_tools && rules && *rules) { append(&sp, &sl, "\n\n"); append(&sp, &sl, rules); }
    bool cams = false;
    cJSON_ArrayForEach(t, tools) if (!strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(cJSON_GetObjectItem(t, "function"), "name")) ?: "", "camera_look")) cams = true;
    if (see && cams) { append(&sp, &sl, "\n\n"); append(&sp, &sl, "You can see with camera_look: the room you're in when you leave the camera out, or another of the house's cameras by name. When the user asks about anything you would need to see (what they are holding or wearing, whether you recognize them or everyone here), look first, then say what you actually see, briefly and in character. When you are told who you see, use their names; say so when there's someone you don't know. Never make up what you see."); }
    const char *asn = cJSON_GetStringValue(setting("memory", "auto_save_note"));
    if (auto_save() && asn) { append(&sp, &sl, "\n\n"); append(&sp, &sl, asn); }
    if (s_summary) { append(&sp, &sl, "\n\nEarlier in this conversation (a summary; those messages are gone):\n"); append(&sp, &sl, s_summary); }
    return sp;
}

// Has the chat model read this persona's system prompt and tools ahead of the first question
// (like web/brain.js warmChat): a one-token request. On a Pi that's most of a turn's wait.
// Sent again only when the prompt, the tools or the server changed. Brain task, when idle.
static uint32_t s_warmed;
static void warm_chat(void)
{
    if (s_summary && s_summary_of != s_persona) return;     // the next turn starts a new conversation
    bool see;
    cJSON *tools = turn_tools(&see);
    char *sp = system_prompt(tools, see);
    target_t t;
    target(SRV_CHAT, &t);
    char *names = cJSON_PrintUnformatted(tools);
    uint32_t key = 5381;
    for (const char *parts[] = { sp, names ? names : "", t.base, t.model }, **q = parts; q < parts + 4; q++)
        for (const unsigned char *c = (const unsigned char *)*q; *c; c++) key = key * 33 + *c;
    free(names);
    if (key != s_warmed) {
        cJSON *msgs = cJSON_CreateArray(), *m = cJSON_CreateObject(), *u = cJSON_CreateObject();
        cJSON_AddStringToObject(m, "role", "system"); cJSON_AddStringToObject(m, "content", sp);
        cJSON_AddStringToObject(u, "role", "user"); cJSON_AddStringToObject(u, "content", ".");
        cJSON_AddItemToArray(msgs, m); cJSON_AddItemToArray(msgs, u);
        int64_t t0 = esp_timer_get_time();
        bool down;
        char *r = chat_once_on(msgs, 1, &t, &down, tools);
        if (r || !down) {                // not again until something changes (a slow server may be still reading)
            s_warmed = key;
            ESP_LOGI(TAG, "chat %s (%d tools) in %.1f s", r ? "warmed" : "warm-up unanswered", cJSON_GetArraySize(tools), (esp_timer_get_time() - t0) / 1e6);
        }
        free(r);
        cJSON_Delete(msgs);
    }
    free(sp);
    cJSON_Delete(tools);
}

// Told in confidence ("keep that between us", like web/memory.js isPrivate), or this persona knows a
// secret of theirs that fits: the room's other Facets don't hear the words. It stays so for the rest
// of that conversation.
static bool is_secret(const char *text, const char *memory)
{
    static const char *const SAYS[] = { "between us", "between just us", "just between", "between you and me", "between you and i",
        "between the two of us", "our secret", "our little secret", "keep this a secret", "keep that a secret", "keep it a secret",
        "keep this secret", "keep that secret", "keep it secret", "keep this private", "keep that private", "keep it private",
        "keep this quiet", "keep that quiet", "keep it quiet", "to yourself", "keep a secret", "don't tell", "don\xE2\x80\x99t tell",
        "dont tell", "do not tell", "never tell", "don't mention", "don\xE2\x80\x99t mention", "do not mention", "never mention" };
    static const persona_t *who;
    static int64_t until;
    int64_t now = esp_timer_get_time();
    bool yes = who == s_persona && now < until;
    for (size_t i = 0; !yes && i < sizeof(SAYS) / sizeof(*SAYS); i++) yes = strcasestr(text, SAYS[i]) != NULL;
    if (yes) { who = s_persona; until = now + 10LL * 60 * 1000000; }
    return yes || (memory && strstr(memory, "(just between you and them"));
}

// Asked about its battery: how it is. Only then, so other questions have no more to read.
static bool battery_line(const char *text, char *out, size_t n)
{
    static const char *const ABOUT[] = { "batter", "charg", "power", "plug", "juice", "running low" };
    bool asked = false;
    for (size_t i = 0; !asked && i < sizeof(ABOUT) / sizeof(*ABOUT); i++) asked = strcasestr(text, ABOUT[i]) != NULL;
    if (!asked) return false;
    pmu_state_t b = pmu_state();
    if (!b.fitted) snprintf(out, n, "You run on USB power; you have no battery.");
    else if (b.percent < 0) snprintf(out, n, "You have a battery, %s. Its level isn't known yet.", b.usb ? "and you're plugged in" : "and you're running on it");
    else snprintf(out, n, "Your own battery is at %d%%%s.", b.percent, b.charging ? ", and charging" : b.usb ? ", and you're plugged in (not charging: it's full, or about to start)"
                  : b.percent <= PMU_LOW ? ", you're running on it, and you need charging soon" : ", and you're running on it");
    return true;
}

// Says once that the battery is low, when nothing else is being said and it isn't quiet hours.
static int quiet_state(void);
static void battery_low(void)
{
    static bool told;
    pmu_state_t b = pmu_state();
    if (!b.fitted || b.usb) { told = false; return; }
    if (told || b.percent < 0 || b.percent > PMU_LOW) return;
    if (ui_asleep() || room_busy() || quiet_state() == 1 || !net_connected() || face_get_state() != ST_IDLE || uxQueueMessagesWaiting(s_jobs)
        || uxQueueMessagesWaiting(s_says) || s_tts_busy || audio_is_playing()) return;
    char line[96];
    snprintf(line, sizeof(line), "My battery is down to %d percent. Could you plug me in?", b.percent);
    job_t j = { .kind = JOB_SAY, .text = strdup(line) };
    if (j.text && xQueueSend(s_jobs, &j, 0) == pdTRUE) told = true;
    else free(j.text);
}

// One reply, like web/brain.js chatTurn: the model may call tools (MCP, mcp.c) for up
// to settings.tools.max_rounds rounds; the last round offers none, so it has to answer. Tool
// calls and results live only in this turn's messages; the history keeps what was said.
// The system prompt stays the same turn after turn (the date changes once a day), so the model
// server reuses its cache of it and of the conversation after it. What changes every turn, the
// time and the facts from memory, comes as a note with the new message only.
// Returns the reply (malloc'd, maybe empty) for the after-reply work, or NULL.
static char *chat(const char *user_text, uint32_t gen)
{
    if (s_summary && s_summary_of != s_persona) { free(s_summary); s_summary = NULL; }   // a new conversation
    cJSON_AddItemToArray(s_history, cJSON_CreateObject());
    cJSON *last = cJSON_GetArrayItem(s_history, cJSON_GetArraySize(s_history) - 1);
    cJSON_AddStringToObject(last, "role", "user");
    cJSON_AddStringToObject(last, "content", user_text);

    const cJSON *llm = cJSON_GetObjectItem(pack_settings(), "llm");
    const cJSON *tcfg = cJSON_GetObjectItem(pack_settings(), "tools");
    bool see;
    cJSON *tools = turn_tools(&see);
    bool use_tools = cJSON_GetArraySize(tools) > 0;
    const cJSON *mr = cJSON_GetObjectItem(tcfg, "max_rounds");
    int rounds = cJSON_IsNumber(mr) ? mr->valueint : 3;
    char *sp = system_prompt(tools, see);
    char line[160];

    // This turn's note: the time, and the facts closest to what was said.
    cJSON_Delete(s_known);
    s_known = cJSON_CreateArray();
    char present[sizeof(s_room_names) + sizeof(s_speaker)];
    who_is_here(present, sizeof(present));
    char *memory = s_persona->tools ? mcp_memory(s_persona->id, user_text, present, s_known) : NULL;
    char *note = calloc(1, 1);
    size_t nl = 0;
    if (time_line(line, sizeof(line))) append(&note, &nl, line);
    const char *room = dev_room();   // where it is, like web/brain.js hereLine
    char place[DEV_PLACE_MAX + 1], psrc[4];
    dev_place(place, sizeof(place), psrc, sizeof(psrc));
    if ((room && *room) || place[0]) {
        if (room && !strncasecmp(room, "the ", 4)) room += 4;
        if (nl) append(&note, &nl, "\n\n");
        append(&note, &nl, "You're");
        if (room && *room) { append(&note, &nl, " in the "); append(&note, &nl, room); if (place[0]) append(&note, &nl, ","); }
        if (place[0]) { append(&note, &nl, !strcmp(psrc, "ip") ? " around " : " in "); append(&note, &nl, place); }
        append(&note, &nl, ".");
    }
    if (dev_moves()) {
        if (nl) append(&note, &nl, " ");
        append(&note, &nl, !*room ? "You move around the house, and don't know which room you're in now: when it matters (\"the lights in here\"), ask."
               : s_told_at && esp_timer_get_time() - s_told_at < 15 * 1000000LL ? "They've just told you which room you're in."
               : "You move around the house, so that room can change.");
    }
    if (battery_line(s_relaying ? "" : user_text, line, sizeof(line))) { if (nl) append(&note, &nl, "\n\n"); append(&note, &nl, line); }
    char others[sizeof(s_others)];
    others_copy(others, sizeof(others));
    if (others[0]) { if (nl) append(&note, &nl, "\n\n"); append(&note, &nl, "Other Facets on now: "); append(&note, &nl, others); append(&note, &nl, "."); }
    char *said = room_line(s_relaying ? "" : user_text);                     // what the other Facets in the room said lately
    if (said) { if (nl) append(&note, &nl, "\n\n"); append(&note, &nl, said); free(said); }
    room_turn(s_relaying ? "" : user_text, is_secret(user_text, memory));
    char here[sizeof(s_room_here)];
    taskENTER_CRITICAL(&s_others_mux);
    bool fresh = s_room_here[0] && esp_timer_get_time() - s_room_here_at < 10LL * 60 * 1000000;
    strlcpy(here, fresh ? s_room_here : "", sizeof(here));
    taskEXIT_CRITICAL(&s_others_mux);
    if (here[0]) { if (nl) append(&note, &nl, "\n\n"); append(&note, &nl, here); }
    if (s_speaker[0]) {   // like web/brain.js speakerLine
        if (nl) append(&note, &nl, "\n\n");
        append(&note, &nl, s_speaker); append(&note, &nl, " is the one speaking to you now (you know their voice).");
    }
    if (memory) { if (nl) append(&note, &nl, "\n\n"); append(&note, &nl, memory); free(memory); }
    if (gen != s_gen) { free(sp); free(note); cJSON_Delete(tools); return NULL; }

    cJSON *msgs = cJSON_CreateArray();
    cJSON *sys = cJSON_CreateObject();
    cJSON_AddStringToObject(sys, "role", "system");
    cJSON_AddStringToObject(sys, "content", sp);
    free(sp);
    cJSON_AddItemToArray(msgs, sys);
    const cJSON *m;
    cJSON_ArrayForEach(m, s_history) cJSON_AddItemToArray(msgs, cJSON_Duplicate(m, true));
    if (nl) {   // only the newest message carries the note
        char *with = NULL;
        size_t wl = 0;
        with = calloc(1, 1);
        append(&with, &wl, "[For you, not said aloud: ");
        append(&with, &wl, note);
        append(&with, &wl, "]\n\n");
        append(&with, &wl, user_text);
        cJSON *newest = cJSON_GetArrayItem(msgs, cJSON_GetArraySize(msgs) - 1);
        cJSON_ReplaceItemInObject(newest, "content", cJSON_CreateString(with));
        free(with);
    }
    free(note);

    chunker_t ch;
    chunker_init(&ch);
    char *reply = calloc(1, 1);
    size_t reply_len = 0;
    bool filled = false;                         // a lookup line said this turn
    size_t round_from = 0;                       // where this round's words begin in reply
    EXT_RAM_BSS_ATTR static call_t calls[MAX_CALLS];
    for (int round = 0; gen == s_gen; round++) {
        cJSON *body = cJSON_CreateObject();
        target_t at;
        target(SRV_CHAT, &at);
        cJSON_AddStringToObject(body, "model", at.model);
        cJSON_AddBoolToObject(body, "stream", true);
        cJSON_AddItemToObject(body, "temperature", cJSON_Duplicate(cJSON_GetObjectItem(llm, "temperature"), true));
        cJSON_AddItemToObject(body, "max_tokens", cJSON_Duplicate(cJSON_GetObjectItem(llm, "max_tokens"), true));
        const cJSON *extra = s_no_extra ? NULL : cJSON_GetObjectItem(llm, "extra_body"), *e;
        cJSON_ArrayForEach(e, extra) cJSON_AddItemToObject(body, e->string, cJSON_Duplicate(e, true));
        cJSON_AddItemReferenceToObject(body, "messages", msgs);
        if (use_tools && round < rounds) cJSON_AddItemReferenceToObject(body, "tools", tools);
        char *json = cJSON_PrintUnformatted(body);
        cJSON_Delete(body);                      // references: msgs and tools stay
        size_t said_from = reply_len;
        int idx = -1;
        int n = json ? completion(json, &ch, &reply, &reply_len, calls, gen, &idx) : -1;
        free(json);
        if (n == -3 && reply_len == said_from && gen == s_gen && failover(idx)) {
            face_set_state(ST_THINKING);
            round--;                             // the same round, on the server answering now
            continue;
        }
        if (n == -3) n = -1;
        if (n == -2) {
            ESP_LOGW(TAG, "the chat server refuses llm.extra_body: sending without it from now on");
            s_no_extra = true;
            round--;                             // the same round again
            continue;
        }
        if (n <= 0 || gen != s_gen) {
            for (int k = 0; k < (n > 0 ? n : 0); k++) free(calls[k].args);
            break;
        }

        // Tool round: say any "one moment" line now (or, when nothing was said, a ready-made
        // lookup line), show the thinking face, run the tools.
        chunker_flush(&ch, on_segment, &gen);
        reply_len = said_from + strip_thinking(reply + said_from);
        round_from = reply_len;
        if (reply_len == said_from && !filled) { filled = true; say_lookup(gen); }
        face_set_state(ST_THINKING);
        cJSON *a = cJSON_CreateObject();
        cJSON_AddStringToObject(a, "role", "assistant");
        if (reply_len > said_from) cJSON_AddStringToObject(a, "content", reply + said_from);
        else cJSON_AddNullToObject(a, "content");
        cJSON *tcs = cJSON_AddArrayToObject(a, "tool_calls");
        for (int k = 0; k < n; k++) {
            if (!calls[k].id[0]) snprintf(calls[k].id, sizeof(calls[k].id), "call_%d_%d", round, k);
            cJSON *tc = cJSON_CreateObject();
            cJSON_AddStringToObject(tc, "id", calls[k].id);
            cJSON_AddStringToObject(tc, "type", "function");
            cJSON *fn = cJSON_AddObjectToObject(tc, "function");
            cJSON_AddStringToObject(fn, "name", calls[k].name);
            cJSON_AddStringToObject(fn, "arguments", calls[k].args ? calls[k].args : "{}");
            cJSON_AddItemToArray(tcs, tc);
        }
        cJSON_AddItemToArray(msgs, a);
        cJSON *seen = NULL;                      // pictures: a user message after the tool results
        for (int k = 0; k < n; k++) {
            cJSON *pics = see ? cJSON_CreateArray() : NULL;
            fix_location(&calls[k].args);
            char *out = !calls[k].name[0] || gen != s_gen ? strdup("Tool error: no tool named")
                      : !strcmp(calls[k].name, "show_picture") ? show_picture(calls[k].args)
                      : mcp_call_seen(calls[k].name, calls[k].args, pics);
            const cJSON *pic;
            cJSON_ArrayForEach(pic, pics) {      // e.g. camera_look: the model sees it next
                if (cJSON_IsString(pic)) { free(s_last_pic); s_last_pic = strdup(pic->valuestring); }
                if (!seen) { seen = cJSON_CreateObject(); cJSON_AddStringToObject(seen, "role", "user"); cJSON_AddArrayToObject(seen, "content"); }
                char said[96];
                snprintf(said, sizeof(said), "(The picture from %s.)", calls[k].name);
                cJSON *tx = cJSON_CreateObject();
                cJSON_AddStringToObject(tx, "type", "text");
                cJSON_AddStringToObject(tx, "text", said);
                cJSON_AddItemToArray(cJSON_GetObjectItem(seen, "content"), tx);
                cJSON *im = cJSON_CreateObject();
                cJSON_AddStringToObject(im, "type", "image_url");
                cJSON_AddStringToObject(cJSON_AddObjectToObject(im, "image_url"), "url", pic->valuestring);
                cJSON_AddItemToArray(cJSON_GetObjectItem(seen, "content"), im);
            }
            cJSON_Delete(pics);
            ESP_LOGI(TAG, "tool %s %s -> %.120s", calls[k].name, calls[k].args ? calls[k].args : "{}", out ? out : "");
            cJSON *r = cJSON_CreateObject();
            cJSON_AddStringToObject(r, "role", "tool");
            cJSON_AddStringToObject(r, "tool_call_id", calls[k].id);
            cJSON_AddStringToObject(r, "content", out ? out : "");
            cJSON_AddItemToArray(msgs, r);
            free(out);
            free(calls[k].args);
            calls[k].args = NULL;
        }
        if (seen) cJSON_AddItemToArray(msgs, seen);
    }
    if (gen == s_gen) chunker_flush(&ch, on_segment, &gen);
    reply_len = round_from + strip_thinking(reply + round_from);
    // Nothing but thinking: better than no answer at all. Not part of the reply.
    if (gen == s_gen && ch.thought && !reply_len) on_segment("Sorry, I lost my train of thought. Say that again?", NULL, &gen);
    cJSON_Delete(msgs);
    cJSON_Delete(tools);
    chunker_free(&ch);

    if (reply_len) {
        ESP_LOGI(TAG, "reply: %s", reply);
        cJSON *a = cJSON_CreateObject();
        cJSON_AddStringToObject(a, "role", "assistant");
        cJSON_AddStringToObject(a, "content", reply);
        cJSON_AddItemToArray(s_history, a);
    }
    return reply;
}

// Waits until everything queued has been spoken (or the turn was aborted).
static void wait_spoken(uint32_t gen)
{
    while (gen == s_gen && (uxQueueMessagesWaiting(s_says) || s_tts_busy || audio_is_playing()))
        vTaskDelay(pdMS_TO_TICKS(50));
}

static void switch_persona(const persona_t *p)   // like brain_set_persona, minus the abort
{
    s_persona = p;
    cJSON_Delete(s_history);
    s_history = cJSON_CreateArray();
    take_clear();
    face_set_persona(p);
    pack_remember(p);
    net_announce();   // other Facets see who's here now
}

// Once a reply has been said: memory saves itself (unless the user is already saying more),
// and a conversation grown too long gets its older half summarized.
static void after_reply(const char *user_text, char *reply, uint32_t gen)
{
    if (!reply) return;
    wait_spoken(gen);
    if (gen == s_gen && !uxQueueMessagesWaiting(s_jobs)) note_facts(user_text, reply);
    trim_history();
    free(reply);
}

// Handles an utterance in the order it was said (same as the web brain): a question before
// "switch to X" is answered by the current persona first; one after it is answered by X.
static void run_text(const char *text, uint32_t gen)
{
    char room[DEVICE_NAME_MAX + 1];
    if (dev_moves() && told_room(text, near_rooms(), room, sizeof(room))) {   // "you're in the kitchen now"
        dev_room_now(room);
        near_told();
        s_told_at = esp_timer_get_time();
    }
    char before[256], after[256];
    const persona_t *target = split_persona_switch(text, before, sizeof(before), after, sizeof(after));
    if (!target) { face_set_state(ST_THINKING); after_reply(text, chat(text, gen), gen); return; }
    if (before[0]) {
        face_set_state(ST_THINKING);
        after_reply(before, chat(before, gen), gen);                       // let them finish before the swipe
        if (gen != s_gen) return;
    }
    if (target != s_persona) switch_persona(target);
    if (after[0]) { face_set_state(ST_THINKING); after_reply(after, chat(after, gen), gen); }
    else if (target->greeting[0]) on_segment(target->greeting, "happy", &gen);
}

static void collect(const char *text, const char *expr, void *ctx)
{
    char *out = ctx;
    if (out[0] && *text) strlcat(out, " ", 480);
    strlcat(out, text, 480);
}

// Nothing going on here that small talk would get in the way of.
static bool chat_quiet(void)
{
    return !ui_asleep() && face_get_state() == ST_IDLE && !uxQueueMessagesWaiting(s_jobs) && !uxQueueMessagesWaiting(s_says)
        && !s_tts_busy && !audio_is_playing() && !room_taken() && !room_music() && !audio_people_within(PEOPLE_MS);
}

static int quiet_state(void);
static bool small_talk(void) { return dev_flag(DEV_SMALLTALK) != 0 && quiet_state() == 0; }

// Hellos to a Facet that comes close (nomad.c).
bool brain_sociable(void) { return s_persona && net_connected() && small_talk(); }
bool brain_can_greet(void)
{
    return brain_sociable() && !room_chat_turn() && (ui_asleep() ? dev_moves() && nomad_dozing() : chat_quiet());
}
bool brain_greet_facet(const char *client, const char *name)
{
    room_chat_meet(client, name);
    job_t j = { .kind = JOB_CHAT };
    if (xQueueSend(s_jobs, &j, 0) == pdTRUE) return true;
    room_chat_drop();
    return false;
}

// The next line of small talk with another Facet in this room (room.c), written by the chat model.
// Streamed, so a touch or a question stops it at once. Said like an idle line. ahead: the other one is
// still talking: the words are kept, and their sound made ready (make_ahead), until it's done.
EXT_RAM_BSS_ATTR static struct { uint32_t key, gen; const persona_t *who; char text[480]; } s_next;
static volatile bool s_chat_ahead;        // working on that now

static void chat_say(int turn, const char *text, uint32_t gen, bool ahead)
{
    const cJSON *rest = cJSON_GetObjectItem(s_persona->face, "rest");
    if (!ahead) room_chat_say(turn, s_persona->name, text);
    say_t s = { .text = strdup(text), .gen = gen, .idle = true, .ahead = ahead, .expr = cJSON_IsString(rest) ? rest->valuestring : "neutral" };
    if (!s.text) return;
    if (!ahead) s_tts_busy = true;       // until it's picked up: idle for a moment, it would forget whom the line is for (room_tell)
    xQueueSend(s_says, &s, portMAX_DELAY);
}

static void small_talk_write(int turn, uint32_t gen, bool ahead);
static void small_talk_line(uint32_t gen, bool ahead)
{
    int turn = room_chat_turn();
    if (ahead) {
        if (!turn || ui_asleep() || !small_talk() || face_get_state() != ST_IDLE || s_tts_busy || audio_is_playing()) return;
        if (s_next.key && s_next.key == room_chat_key() && s_next.gen == gen) return;     // told again: done already
        s_chat_ahead = true;
        small_talk_write(turn, gen, true);
        s_chat_ahead = false;
        return;
    }
    s_chatting = true;
    for (int i = 0; i < 10 && uxQueueMessagesWaiting(s_says); i++) vTaskDelay(pdMS_TO_TICKS(10));   // the sound to make ready, just asked for
    if (!turn) {}
    else if (!small_talk() || !chat_quiet()) room_chat_drop();
    else if (s_next.key && s_next.key == room_chat_key() && s_next.gen == gen && s_next.who == s_persona) chat_say(turn, s_next.text, gen, false);
    else small_talk_write(turn, gen, false);
    s_next.key = 0;
    s_chatting = false;
}

static void small_talk_write(int turn, uint32_t gen, bool ahead)
{
    uint32_t key = room_chat_key();
    char now[160] = "";
    now_line(now, sizeof(now));
    char *ask = room_chat_prompt(turn, dev_room(), now), *sys = calloc(1, 1), *reply = calloc(1, 1);
    size_t sl = 0, rl = 0;
    append(&sys, &sl, s_persona->system_prompt);
    append(&sys, &sl, "\n\n");
    append(&sys, &sl, pack_style_rules());
    const cJSON *llm = cJSON_GetObjectItem(pack_settings(), "llm");
    target_t t;
    target(SRV_CHAT, &t);
    cJSON *body = cJSON_CreateObject();
    cJSON_AddStringToObject(body, "model", t.model);
    cJSON_AddBoolToObject(body, "stream", true);
    cJSON_AddItemToObject(body, "temperature", cJSON_Duplicate(cJSON_GetObjectItem(llm, "temperature"), true));
    cJSON_AddNumberToObject(body, "max_tokens", 140);
    const cJSON *extra = s_no_extra ? NULL : cJSON_GetObjectItem(llm, "extra_body"), *e;
    cJSON_ArrayForEach(e, extra) cJSON_AddItemToObject(body, e->string, cJSON_Duplicate(e, true));
    cJSON *msgs = cJSON_AddArrayToObject(body, "messages"), *m = cJSON_CreateObject();
    cJSON_AddStringToObject(m, "role", "system"); cJSON_AddStringToObject(m, "content", sys ? sys : "");
    cJSON_AddItemToArray(msgs, m);
    m = cJSON_CreateObject();
    cJSON_AddStringToObject(m, "role", "user"); cJSON_AddStringToObject(m, "content", ask ? ask : "");
    cJSON_AddItemToArray(msgs, m);
    char *json = cJSON_PrintUnformatted(body);
    cJSON_Delete(body);
    free(sys);
    free(ask);
    EXT_RAM_BSS_ATTR static call_t calls[MAX_CALLS];
    int idx, n = json ? completion(json, NULL, &reply, &rl, calls, gen, &idx) : -1;
    free(json);
    for (int k = 0; k < (n > 0 ? n : 0); k++) free(calls[k].args);
    if (n < 0 && gen == s_gen) face_set_state(ST_IDLE);       // only an aside: no error on the face
    EXT_RAM_BSS_ATTR static char text[480];
    text[0] = 0;
    chunker_t ch;
    chunker_init(&ch);
    chunker_feed(&ch, reply ? reply : "", collect, text);
    chunker_flush(&ch, collect, text);
    chunker_free(&ch);
    free(reply);
    bool good = n >= 0 && gen == s_gen && room_chat_turn() == turn && room_chat_ok(text);
    if (ahead) {                          // no good: written anew when it's due
        if (!good || key != room_chat_key()) return;
        s_next.key = key;
        s_next.gen = gen;
        s_next.who = s_persona;
        strlcpy(s_next.text, text, sizeof(s_next.text));
        chat_say(turn, text, gen, true);
    } else if (good && chat_quiet()) chat_say(turn, text, gen, false);
    else room_chat_drop();
}

static void brain_task(void *arg)
{
    job_t job;
    for (;;) {
        if (!xQueueReceive(s_jobs, &job, pdMS_TO_TICKS(30000))) {   // nothing to do: have the model ready
            if (net_connected() && !ui_asleep() && s_persona) warm_chat();
            continue;
        }
        // What nobody here asked for waits while another Facet in the room is talking; anything asked goes first.
        if ((job.kind == JOB_RELAY || job.kind == JOB_SAY) && !ui_asleep()) {
            int waited = 0;
            while (room_busy() && waited < 60000 && !uxQueueMessagesWaiting(s_jobs)) { vTaskDelay(pdMS_TO_TICKS(100)); waited += 100; }
            if (waited && uxQueueMessagesWaiting(s_jobs)) {
                job_t next;
                if (xQueueReceive(s_jobs, &next, 0)) { xQueueSendToFront(s_jobs, &job, 0); job = next; }
            }
        }
        uint32_t gen = s_gen;
        char *there = NULL;                // what was said to it at the EyeBot
        if (job.kind == JOB_THERE) {
            if (!(there = there_words(&job))) { free(job.pcm); continue; }
            if (audio_is_playing() || uxQueueMessagesWaiting(s_says)) brain_abort();
            gen = s_there_gen = s_gen;
            s_there_name = !*there;
            if (*there) job.kind = JOB_VOICE;
            else { free(there); there = NULL; free(job.pcm); job.kind = JOB_GREET; job.persona = s_persona; }
            s_there = true;
        } else s_there = false;
        if (job.kind == JOB_CHAT || job.kind == JOB_CHAT_AHEAD) { small_talk_line(gen, job.kind == JOB_CHAT_AHEAD); continue; }
        room_chat_drop();
        room_turn("", false);
        if (s_forget) {                    // woken after bedtime or a long sleep: a fresh conversation
            s_forget = false;
            cJSON_Delete(s_history);
            s_history = cJSON_CreateArray();
            free(s_summary);
            s_summary = NULL;
        }
        if (job.kind == JOB_REPLAY) {
            size_t n = s_take_len;
            if (!n) continue;
            face_set_state(ST_SPEAKING);
            if (pack_captions()) face_caption(s_take_text);
            audio_play(s_take, n);
            while (gen == s_gen && audio_is_playing()) vTaskDelay(pdMS_TO_TICKS(50));
            if (gen == s_gen) face_set_state(ST_IDLE);
            continue;
        }
        if (job.kind != JOB_IDLE && (job.kind != JOB_GREET || job.persona->greeting[0])) s_take_fresh = true;
        s_brain_busy = true;
        s_asked = false;
        if (job.kind != JOB_VOICE) s_speaker[0] = 0;   // typed, relayed, a reminder: nobody's voice
        if (job.kind == JOB_VOICE) {
            face_set_state(ST_THINKING);
            // Who's speaking, by voice, alongside the words: waited for at most 1.5 s once they're in.
            // Not when another Facet's voice may be in it: it would be kept as somebody unknown.
            voice_job_t *vj = room_spoke_within(job.samples * 1000 / AUDIO_RATE + 2000) ? NULL : voice_start(job.pcm, job.samples);
            char *text = there ? there : transcribe(job.pcm, job.samples);
            s_speaker[0] = 0;
            if (vj) {
                if (text && *text && xSemaphoreTake(vj->done, pdMS_TO_TICKS(1500)) == pdTRUE) strlcpy(s_speaker, vj->who, sizeof(s_speaker));
                voice_release(vj);
            } else free(job.pcm);
            if (s_speaker[0]) ESP_LOGI(TAG, "speaking: %s", s_speaker);
            ESP_LOGI(TAG, "heard: %s", text ? text : "(nothing)");
            if (text && *text && gen == s_gen && is_sleep_command(text)) {
                face_set_state(ST_IDLE);
                ui_sleep();                      // "Go to sleep": no reply, just sleep
            } else if (text && *text && gen == s_gen) run_text(text, gen);
            else { face_set_expression("thinking"); face_set_state(ST_IDLE); }
            free(text);
        } else if (job.kind == JOB_TEXT) {
            run_text(job.text, gen);
            free(job.text);
        } else if (job.kind == JOB_RELAY) {
            // Not run_text: a message is never a "switch to X", and it gets no tools (asked to pass
            // it on, a persona with tools tried to pass it on again).
            face_set_state(ST_THINKING);
            s_relaying = true;
            after_reply(job.text, chat(job.text, gen), gen);
            s_relaying = false;
            free(job.text);
        } else if (job.kind == JOB_SAY) {
            // A line to say as-is (a reminder), kept in the conversation like a reply.
            cJSON *a = cJSON_CreateObject();
            cJSON_AddStringToObject(a, "role", "assistant");
            cJSON_AddStringToObject(a, "content", job.text);
            cJSON_AddItemToArray(s_history, a);
            on_segment(job.text, "surprised", &gen);
            free(job.text);
        } else if (job.kind == JOB_IDLE) {
            // An idle line: in the persona's voice, but not part of the conversation.
            const cJSON *rest = cJSON_GetObjectItem(s_persona->face, "rest");
            say_t s = { .text = job.text, .gen = gen, .idle = true,
                        .expr = cJSON_IsString(rest) ? rest->valuestring : "neutral" };
            if (xQueueSend(s_says, &s, portMAX_DELAY) != pdTRUE) free(job.text);
        } else if (job.kind == JOB_GREET && job.persona->greeting[0]) {
            on_segment(job.persona->greeting, "happy", &gen);
        }
        s_brain_busy = false;
        // Nothing left to say (a turn that ended in a tool round or an error, or one that was still
        // being remembered when its last words had been said): back to idle.
        face_state_t st = face_get_state();
        if (gen == s_gen && !uxQueueMessagesWaiting(s_says) && !s_tts_busy && !audio_is_playing()
            && (st == ST_THINKING || st == ST_SPEAKING)) {
            bool asked = s_asked;
            s_asked = false;
            face_set_state(ST_IDLE);
            follow_up(asked);
        }
    }
}

// ---- reminders -------------------------------------------------------------
// The tool server keeps reminders (reminder_set). Like web/app.js, the device asks for due
// ones every 20 s while it's idle; each is handed out once, so whichever Facet asks first
// says it. The claim URL is the origin of the tool server in use (mcp.c) + /reminders/claim.
// The same task checks in at <origin>/facets/claim (see check_in).
static bool server_url(const char *path, char *out, size_t n)
{
    char raw[192];
    return mcp_origin(path, raw, sizeof(raw)) && (net_resolve_url(raw, out, n), true);
}

// A path with ?client=<this board's name>, %-encoded.
bool client_url(const char *path, char *out, size_t n)
{
    char q[160];
    int k = snprintf(q, sizeof(q), "%s?client=", path);
    for (const unsigned char *c = (const unsigned char *)net_name(); *c && k < (int)sizeof(q) - 4; c++)
        k += isalnum(*c) || *c == '-' || *c == '_' || *c == '.' ? snprintf(q + k, sizeof(q) - k, "%c", *c)
                                                                : snprintf(q + k, sizeof(q) - k, "%%%02X", *c);
    return server_url(q, out, n);
}

static bool server_url(const char *path, char *out, size_t n);

// The house's GPS: the town a device with "location" found (a piFacet's), from the tool server's
// GET /place. Exact, so it's said as "in" there. True once it has one.
static bool place_from_tools(void)
{
    char url[224], buf[256];
    if (!server_url("/place", url, sizeof(url))) return false;
    esp_http_client_config_t cfg = { .url = url, .timeout_ms = 5000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) return false;
    int n = -1;
    if (esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200)
        n = esp_http_client_read_response(h, buf, sizeof(buf) - 1);
    esp_http_client_cleanup(h);
    if (n <= 0) return false;
    buf[n] = 0;
    cJSON *j = cJSON_Parse(buf);
    const char *place = cJSON_GetStringValue(cJSON_GetObjectItem(j, "place"));
    bool ok = place && *place && dev_set_place(place, "gps") == ESP_OK;
    cJSON_Delete(j);
    return ok;
}

// Where it is, roughly, from its internet address: a city and region from a free lookup service
// (no key), the second when the first doesn't answer. Often a town or two off, so a place set by
// hand (Devices page) always wins. True once it has one.
static bool look_up_ip_place(void)
{
    static const char *const URLS[] = { "https://get.geojs.io/v1/ip/geo.json", "https://ipwho.is/" };
    EXT_RAM_BSS_ATTR static char buf[2048];
    for (size_t i = 0; i < sizeof(URLS) / sizeof(*URLS); i++) {
        esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = URLS[i], .timeout_ms = 5000 };
        esp_http_client_handle_t h = esp_http_client_init(&cfg);
        if (!h) continue;
        int n = -1;
        if (esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200) {
            n = 0;
            for (int r; n < (int)sizeof(buf) - 1 && (r = esp_http_client_read(h, buf + n, sizeof(buf) - 1 - n)) > 0;) n += r;
        }
        esp_http_client_cleanup(h);
        if (n <= 0) continue;
        buf[n] = 0;
        cJSON *j = cJSON_Parse(buf);
        const char *city = cJSON_GetStringValue(cJSON_GetObjectItem(j, "city")), *region = cJSON_GetStringValue(cJSON_GetObjectItem(j, "region"));
        char place[DEV_PLACE_MAX + 1] = "";
        if (city && *city) snprintf(place, sizeof(place), region && *region && strcmp(region, city) ? "%s, %s" : "%s", city, region);
        cJSON_Delete(j);
        if (place[0] && dev_set_place(place, "ip") == ESP_OK) return true;
    }
    ESP_LOGW(TAG, "couldn't look up where it is");
    return false;
}

// Seconds until the next look: the house's GPS first (kept 6 hours); a guess from the internet
// address asks again for GPS in an hour; nothing at all, in 10 minutes.
static int look_up_place(void)
{
    if (place_from_tools()) return 6 * 3600;
    return look_up_ip_place() ? 3600 : 600;
}

// POST to the tool server; the answer in resp (n bytes, or -1).
static int server_post(const char *url, char *resp, size_t cap)
{
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 5000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    mcp_auth(h);
    int n = -1, status = 0;
    esp_err_t err = esp_http_client_open(h, 0);
    if (err == ESP_OK) {
        esp_http_client_fetch_headers(h);
        n = esp_http_client_read_response(h, resp, cap - 1);
        status = esp_http_client_get_status_code(h);
        if (status != 200) n = -1;
    }
    esp_http_client_cleanup(h);
    if (n >= 0) resp[n] = 0;
    else ESP_LOGW(TAG, "tool server %s: %s", url, err != ESP_OK ? esp_err_to_name(err) : status ? "refused" : "no answer");
    if (err != ESP_OK || (status >= 502 && status <= 504)) mcp_unreachable();   // on to the next tool server, if any
    return n;
}

// Checking in (POST /facets/claim): who else is on, for the note. Messages for this board come
// to /api/relay, so the tool server keeps none here.
static bool check_in(char *resp, size_t cap)
{
    char url[224];
    if (!client_url("/facets/claim", url, sizeof(url)) || server_post(url, resp, cap) < 0) return false;
    cJSON *j = cJSON_Parse(resp);
    char list[sizeof(s_others)] = "";
    const cJSON *o;
    cJSON_ArrayForEach(o, cJSON_GetObjectItem(j, "others")) {
        size_t l = strlen(list);
        if (cJSON_IsString(o) && l < sizeof(list) - 1) snprintf(list + l, sizeof(list) - l, "%s%s", l ? "; " : "", o->valuestring);
    }
    s_eyebots = cJSON_GetArraySize(cJSON_GetObjectItem(j, "eyebots")) > 0;
    room_set_mates(cJSON_GetObjectItem(j, "mates"));
    cJSON_Delete(j);
    char was[sizeof(s_others)];
    others_copy(was, sizeof(was));
    if (strcmp(was, list)) ESP_LOGI(TAG, "other Facets on: %s", list[0] ? list : "none");
    taskENTER_CRITICAL(&s_others_mux);
    strlcpy(s_others, list, sizeof(s_others));
    taskEXIT_CRITICAL(&s_others_mux);
    return true;
}

// Tells the tool server, and so the other Facets in this room, when this one listens, thinks,
// speaks or goes quiet, with what it says (POST /facets/room). See room.c.
static void room_task(void *arg)
{
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(100));
        const persona_t *p = s_persona;
        if (!p || !net_connected()) continue;
        face_state_t st = face_get_state();
        const char *state = ui_asleep() ? "idle" : st == ST_LISTENING ? "listening" : st == ST_SPEAKING || audio_is_playing() ? "speaking"
            : st == ST_THINKING || s_chatting || s_tts_busy ? "thinking" : "idle";
        char *body = room_tell(state, p->name, p->id, !ui_asleep() && small_talk() && !audio_people_within(PEOPLE_MS));
        if (!body) continue;
        char url[224];
        if (client_url("/facets/room", url, sizeof(url))) {
            esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 3000 };
            esp_http_client_handle_t h = esp_http_client_init(&cfg);
            if (h) {
                mcp_auth(h);
                esp_http_client_set_header(h, "Content-Type", "application/json");
                if (esp_http_client_open(h, strlen(body)) == ESP_OK && write_all(h, body, strlen(body))) esp_http_client_fetch_headers(h);
                esp_http_client_cleanup(h);
            }
        }
        free(body);
    }
}

// Another Facet in this room began or stopped talking (the tool server, POST /api/room).
void brain_room(const cJSON *event)
{
    room_news_t news = room_hear(event);
    if (news != ROOM_NEWS) {
        const char *from = cJSON_GetStringValue(cJSON_GetObjectItem(event, "client"));
        if (from) nomad_met(from);
        if (dev_moves() && small_talk() && (!ui_asleep() || nomad_dozing())) nomad_wake_briefly(45);      // it was greeted: awake to answer
    }
    if (ui_asleep()) { room_chat_drop(); return; }
    // Someone's talking to that one: hush, unless this is an answer.
    const char *state = cJSON_GetStringValue(cJSON_GetObjectItem(event, "state"));
    if (state && !strcmp(state, "listening") && (s_idle_saying || s_chatting)) {
        room_chat_drop();
        brain_abort();
        face_set_state(ST_IDLE);
    } else if (state && !strcmp(state, "listening")) {    // an answer being made ready isn't needed now
        room_chat_drop();
        if (s_chat_ahead) brain_abort();
    }
    if (news != ROOM_NEWS) {              // a line of small talk for this one: its answer, made ready or said
        if (!small_talk()) { room_chat_drop(); return; }
        job_t j = { .kind = news == ROOM_AHEAD ? JOB_CHAT_AHEAD : JOB_CHAT };
        xQueueSend(s_jobs, &j, 0);
    }
}

static void reminder_task(void *arg)
{
    EXT_RAM_BSS_ATTR static char resp[4096];
    const persona_t *said_hello = NULL;
    bool was_asleep = true;
    int next_try = 0;                           // after a failed check-in, try again in 20 s
    int place_due = 5, place_tried = -600;
    for (int tick = 1;; tick++) {
        vTaskDelay(pdMS_TO_TICKS(1000));
        bool asleep = ui_asleep();
        near_tick(tick, asleep || (face_get_state() == ST_IDLE && !audio_is_playing() && !s_tts_busy));   // which room it's in
        // Where it is, while not set by hand: soon after it joins a network (it may have moved),
        // then every 6 hours; unknown (cleared on the Devices page), within a minute.
        if (!net_connected()) place_due = tick + 5;
        else {
            char place[DEV_PLACE_MAX + 1], src[4];
            dev_place(place, sizeof(place), src, sizeof(src));
            if (strcmp(src, "set") && (tick >= place_due || (!place[0] && tick - place_tried >= 60))) {
                place_tried = tick;
                place_due = tick + look_up_place();
            }
        }
        nomad_tick();
        if (tick % 10 == 0) battery_low();
        if (tick % 20 == 0 && net_connected()) mcp_check();   // a list from Devices; back to the first server
        // Check in when it comes on, wakes or changes persona (messages kept for this persona
        // come at once), then every 20 s (who else is on).
        bool changed = s_persona != said_hello || was_asleep;
        if (net_connected() && !asleep && tick >= next_try && (changed || tick % 20 == 0)) {
            if (check_in(resp, sizeof(resp))) { said_hello = s_persona; was_asleep = false; }
            else next_try = tick + 20;
        }
        if (asleep) was_asleep = true;
        if (tick % 20) continue;
        if (asleep || room_busy()) continue;    // asleep, or another Facet here is talking: they keep on the tool server
        if (!net_connected() || face_get_state() != ST_IDLE || uxQueueMessagesWaiting(s_jobs)
            || uxQueueMessagesWaiting(s_says) || s_tts_busy || audio_is_playing()) continue;
        char claim[224];                        // by name: a reminder set for this room comes here
        if (!client_url("/reminders/claim", claim, sizeof(claim))) continue;
        int n = server_post(claim, resp, sizeof(resp));
        if (n <= 2) continue;                   // nothing due: "[]"
        cJSON *due = cJSON_Parse(resp);
        char line[320] = "";
        const cJSON *it;
        cJSON_ArrayForEach(it, due) {
            const char *t = cJSON_GetStringValue(cJSON_GetObjectItem(it, "text"));
            size_t l = strlen(line);
            if (t && l < sizeof(line) - 1) snprintf(line + l, sizeof(line) - l, "%s%s", l ? "; " : "Reminder: ", t);
        }
        cJSON_Delete(due);
        if (!line[0]) continue;
        strlcat(line, ".", sizeof(line));
        ESP_LOGI(TAG, "%s", line);
        job_t j = { .kind = JOB_SAY, .text = strdup(line) };
        if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(j.text);
    }
}

// ---- idle lines ------------------------------------------------------------------------------
// Now and then, while nothing's going on, the persona says one of its idle_lines. Same rules as
// web/idle.js: a random gap of min..max minutes, not within after_talk minutes of anything else
// happening, not in quiet hours (when on), never the same line twice in a row. In quiet hours,
// when a line would be due, it goes to sleep instead (bedtime), with both waits halved; woken
// then, it answers as usual and dozes off again at the next due moment. Put to sleep at bedtime,
// it wakes when quiet hours end (morning); put to sleep by hand or by voice, it stays asleep.
static int idle_num(const char *key, int dflt)
{
    const cJSON *v = setting("idle", key);
    return cJSON_IsNumber(v) ? v->valueint : dflt;
}

// On or off, and the gap between lines: the board's own (Devices page) when set, else the pack's.
static bool idle_on(void)
{
    dev_idle_t d;
    return dev_idle(&d) ? d.enabled : !cJSON_IsFalse(setting("idle", "enabled"));
}

static void idle_gap(int *lo, int *hi)
{
    dev_idle_t d;
    if (dev_idle(&d)) { *lo = d.min_minutes; *hi = d.max_minutes; }
    else { *lo = idle_num("min_minutes", 5); *hi = idle_num("max_minutes", 15); }
    if (*lo < 1) *lo = 1;
    if (*hi < *lo) *hi = *lo;
}

static int hm(const char *s, int dflt)
{
    int h, m;
    return s && sscanf(s, "%d:%d", &h, &m) == 2 ? h * 60 + m : dflt;
}

// 1 in quiet hours, 0 not (or turned off), -1 no network time yet (nobody knows).
// The board's own schedule (Devices page, devcfg.c) when it has one, else the pack's.
static int quiet_state(void)
{
    dev_idle_t d;
    int s, e;
    if (dev_idle(&d)) {
        if (!d.quiet) return 0;
        s = d.quiet_start; e = d.quiet_end;
    } else {
        const cJSON *q = setting("idle", "quiet_hours");
        if (cJSON_IsFalse(cJSON_GetObjectItem(q, "enabled"))) return 0;
        s = hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "start")), 22 * 60);
        e = hm(cJSON_GetStringValue(cJSON_GetObjectItem(q, "end")), 8 * 60);
    }
    time_t now = time(NULL);
    struct tm t;
    localtime_r(&now, &t);
    if (t.tm_year < 2025 - 1900) return -1;
    int m = t.tm_hour * 60 + t.tm_min;
    if (s == e) return 0;
    return (s < e ? (m >= s && m < e) : (m >= s || m < e)) ? 1 : 0;
}

static void idle_task(void *arg)
{
    const int64_t MIN = 60LL * 1000000;
    int64_t last_talk = esp_timer_get_time(), from = 0, gap = 0;
    int last_line = -1;
    bool bedtime = false;                         // asleep because quiet hours put it to sleep
    const persona_t *who = NULL;
    int was_lo = 0, was_hi = 0;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(5000));
        int64_t now = esp_timer_get_time();
        int lo, hi;
        idle_gap(&lo, &hi);
        if (!from || who != s_persona || lo != was_lo || hi != was_hi) {   // first time, a new persona or a new gap: start one
            who = s_persona; last_line = -1; was_lo = lo; was_hi = hi;
            from = now; gap = (lo * MIN) + (int64_t)(esp_random() % ((hi - lo) * 60 + 1)) * 1000000;
        }
        if (ui_asleep()) {                        // morning: wake if bedtime put it to sleep
            if (bedtime && quiet_state() == 0) {
                bedtime = false;
                ESP_LOGI(TAG, "quiet hours over: waking up");
                brain_forget();                   // a new day: a fresh conversation
                ui_wake();
            }
            continue;
        }
        bedtime = false;                          // awake (woken, or never asleep)
        bool quiet_room = !ui_asleep() && net_connected() && face_get_state() == ST_IDLE
            && !uxQueueMessagesWaiting(s_jobs) && !uxQueueMessagesWaiting(s_says) && !s_tts_busy && !audio_is_playing();
        if (!quiet_room || room_busy()) { if (!ui_asleep()) last_talk = now; continue; }   // or another Facet here is talking
        // Quiet hours: no line, and both waits halved. With the real time known it's bedtime;
        // without it, just wait (a line could land in the middle of the night, a nap at noon).
        int quiet = quiet_state();
        int64_t div = quiet > 0 ? 2 : 1;
        if (!idle_on() || now < from + gap / div
            || now < last_talk + idle_num("after_talk_minutes", 3) * MIN / div) continue;
        if (!quiet && audio_people_within(PEOPLE_MS)) continue;     // people are talking here: once they're done
        from = now; gap = (lo * MIN) + (int64_t)(esp_random() % ((hi - lo) * 60 + 1)) * 1000000;
        if (quiet) {
            if (quiet > 0) { ESP_LOGI(TAG, "quiet hours: going to sleep"); bedtime = true; ui_sleep(); }
            continue;
        }
        if (room_music()) continue;                       // music from another Facet here: quiet, too
        if (small_talk() && room_chat_partner()) {        // small talk instead
            job_t j = { .kind = JOB_CHAT };
            if (xQueueSend(s_jobs, &j, 0) != pdTRUE) room_chat_drop();
            continue;
        }
        int n = cJSON_GetArraySize(s_persona->idle_lines);
        if (n <= 0) continue;
        int k = esp_random() % n;
        if (n > 1 && k == last_line) k = (k + 1 + esp_random() % (n - 1)) % n;
        const char *line = cJSON_GetStringValue(cJSON_GetArrayItem(s_persona->idle_lines, k));
        if (!line || !*line) continue;
        last_line = k;
        ESP_LOGI(TAG, "idle line: %s", line);
        job_t j = { .kind = JOB_IDLE, .text = strdup(line) };
        if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(j.text);
    }
}

// ---- checking the servers ----------------------------------------------------
// GET <base>/models with the key: whether the board can reach a model server, and over
// https:// whether its certificate is trusted. For Studio (server.c /api/check).
static void check_one(cJSON *out, const char *base, const char *key)
{
    char raw[200], u[200];
    snprintf(raw, sizeof(raw), "%s/models", base);
    net_resolve_url(raw, u, sizeof(u));
    cJSON_AddStringToObject(out, "url", base);
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u,
                                     .method = HTTP_METHOD_GET, .timeout_ms = 10000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) { cJSON_AddStringToObject(out, "error", "bad URL"); return; }
    http_auth(h, key);
    int64_t t0 = esp_timer_get_time();
    esp_err_t err = esp_http_client_open(h, 0);
    if (err == ESP_OK && esp_http_client_fetch_headers(h) >= 0) {
        int st = esp_http_client_get_status_code(h);
        cJSON_AddNumberToObject(out, "status", st);
        cJSON_AddNumberToObject(out, "ms", (double)((esp_timer_get_time() - t0) / 1000));
        if (st == 401 || st == 403) cJSON_AddStringToObject(out, "error", "the server refused the key (or needs one)");
        else if (st != 200) cJSON_AddStringToObject(out, "error", "the server answered with an error");
    } else {
        int tls_code = 0, cert_flags = 0;
        esp_err_t tls = esp_http_client_get_and_clear_last_tls_error(h, &tls_code, &cert_flags);
        // mbedTLS (esp-tls reports it without the sign): 0x2700 = the chain is trusted but the
        // name or dates are wrong; 0x3000 = no trusted root signed it (self-signed, a private CA).
        int code = tls_code < 0 ? -tls_code : tls_code;
        bool cert = cert_flags || code == 0x2700 || code == 0x3000;
        const char *why = cert ? "its certificate isn't trusted (self-signed, expired, or for another name)"
                        : tls == ESP_ERR_ESP_TLS_CANNOT_RESOLVE_HOSTNAME ? "couldn't look up the host name (DNS)"
                        : !strncmp(base, "https://", 8) && tls_code ? "the secure connection failed"
                        : "no answer (wrong address, or not reachable from the board)";
        cJSON_AddStringToObject(out, "error", why);
        if (tls_code) cJSON_AddNumberToObject(out, "tls_code", tls_code);
    }
    esp_http_client_cleanup(h);
}

cJSON *brain_check(const char *base, const char *key)
{
    cJSON *o = cJSON_CreateObject(), *list = cJSON_AddArrayToObject(o, "servers");
    if (base) {
        check_one(cJSON_AddObjectToObject(o, "checked"), base, key);
        cJSON_DeleteItemFromObject(o, "servers");
        return o;
    }
    static const char *const role[SRV_N] = { "chat", "stt", "tts" };
    if (s_nlist) {          // this board's list: each server, the active one doing every job
        srv_t copy[LIST_MAX];
        xSemaphoreTake(s_list_mux, portMAX_DELAY);
        int n = s_nlist, at = s_active;
        memcpy(copy, s_list, sizeof(srv_t) * n);
        xSemaphoreGive(s_list_mux);
        for (int i = 0; i < n; i++) {
            cJSON *s = cJSON_CreateObject(), *jobs = cJSON_AddArrayToObject(s, "jobs");
            if (i == at) for (int j = 0; j < SRV_N; j++) cJSON_AddItemToArray(jobs, cJSON_CreateString(role[j]));
            cJSON_AddBoolToObject(s, "active", i == at);
            check_one(s, copy[i].url, copy[i].key);
            cJSON_AddItemToArray(list, s);
        }
        return o;
    }
    for (int i = 0; i < SRV_N; i++) {
        bool dup = false;   // one check per server; its row lists every job it does
        for (int j = 0; j < i && !dup; j++) dup = !strcmp(s_base[i], s_base[j]);
        if (dup) continue;
        cJSON *s = cJSON_CreateObject(), *jobs = cJSON_AddArrayToObject(s, "jobs");
        for (int j = i; j < SRV_N; j++) if (!strcmp(s_base[i], s_base[j])) cJSON_AddItemToArray(jobs, cJSON_CreateString(role[j]));
        check_one(s, s_base[i], s_key[i]);
        cJSON_AddItemToArray(list, s);
    }
    return o;
}

// ---- public API -----------------------------------------------------------
static void *psram_malloc(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT); }

esp_err_t brain_init(void)
{
    s_list_mux = xSemaphoreCreateMutex();
    const char *main_url = cJSON_GetStringValue(setting("omlx", "base_url"));
    if (!main_url || !*main_url) main_url = CONFIG_FACET_OMLX_URL;
    const char *main_key = cJSON_GetStringValue(setting("omlx", "api_key"));
    static const char *const role[SRV_N] = { "llm", "stt", "tts" };
    for (int i = 0; i < SRV_N; i++) {
        const char *u = cJSON_GetStringValue(setting(role[i], "base_url"));
        bool own = u && *u;
        strlcpy(s_base[i], own ? u : main_url, sizeof(s_base[i]));
        s_key[i] = own ? cJSON_GetStringValue(setting(role[i], "api_key")) : main_key;
        if (s_key[i] && *s_key[i]) ESP_LOGI(TAG, "%s: sending a key", role[i]);
    }
    // This board's own list (Devices page), when it has one: in place of the pack's servers.
    const char *kept = dev_servers();
    if (kept) {
        cJSON *l = cJSON_Parse(kept);
        if (set_list(l, false) != ESP_OK) ESP_LOGW(TAG, "the kept model server list doesn't read: using the pack's");
        cJSON_Delete(l);
    }
    // JSON (tool lists, tool results, the conversation) lives in PSRAM: internal RAM is for
    // Wi-Fi and the display.
    cJSON_Hooks hooks = { .malloc_fn = psram_malloc, .free_fn = free };
    cJSON_InitHooks(&hooks);
    mcp_init();
    room_init();
    s_jobs = xQueueCreate(4, sizeof(job_t));
    s_says = xQueueCreate(16, sizeof(say_t));
    s_history = cJSON_CreateArray();
    s_persona = pack_default();
    s_take = heap_caps_malloc(TAKE_MAX * 2, MALLOC_CAP_SPIRAM);
    if (!s_take) ESP_LOGW(TAG, "no room to keep replies: replay is off");
    // Stacks in PSRAM: internal RAM is what Wi-Fi and the display's DMA need. Safe because code
    // runs from PSRAM (SPIRAM_XIP_FROM_PSRAM), so flash writes don't stall these tasks.
    xTaskCreatePinnedToCoreWithCaps(brain_task, "brain", 12288, NULL, 5, NULL, 0, MALLOC_CAP_SPIRAM);
    xTaskCreatePinnedToCoreWithCaps(tts_task, "tts", 8192, NULL, 6, NULL, 0, MALLOC_CAP_SPIRAM);
    xTaskCreatePinnedToCoreWithCaps(reminder_task, "remind", 8192,   // room for a TLS handshake
                                    NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM);
    xTaskCreatePinnedToCoreWithCaps(room_task, "room", 8192, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM);   // room for a TLS handshake
    xTaskCreatePinnedToCoreWithCaps(idle_task, "idle", 4096, NULL, 3, NULL, 0, MALLOC_CAP_SPIRAM);
    xTaskCreatePinnedToCoreWithCaps(servers_task, "servers", 8192,   // room for a TLS handshake
                                    NULL, 2, NULL, 0, MALLOC_CAP_SPIRAM);
    net_announce();
    return ESP_OK;
}

void brain_abort(void)
{
    s_gen++;
    audio_stop_playback();
}

void brain_voice_turn(int16_t *pcm, size_t samples)
{
    nomad_used();
    job_t j = { .kind = JOB_VOICE, .pcm = pcm, .samples = samples };
    if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(pcm);
}

void brain_there_turn(int16_t *pcm, size_t samples, bool button, bool main)
{
    job_t j = { .kind = JOB_THERE, .pcm = pcm, .samples = samples, .button = button, .main = main, .at = esp_timer_get_time() };
    if (!s_jobs || xQueueSend(s_jobs, &j, 0) != pdTRUE) free(pcm);
}

// A message another Facet's persona asked this one to pass on ("I'll let Ada tell them"):
// said by this persona, in its own words, as a turn of its own.
void brain_relay(const char *from, const char *message)
{
    size_t n = strlen(from) + strlen(message) + 200;
    char *t = malloc(n);
    if (!t) return;
    snprintf(t, n, "[Not said aloud: %s, on another Facet in the house, asks you to pass this on to whoever is "
             "with you: \"%s\" It is for the person here with you. Say it to them now, briefly, in your own "
             "words and as yourself.]", from, message);
    job_t j = { .kind = JOB_RELAY, .text = t };
    if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(t);
}

// Someone came into this room, or it's empty (the tool server's RoomWatch: another camera here,
// or a motion sensor). Arrived: wake (not in quiet hours), and greet when asked to (only one Facet
// in the room is). Empty: go to sleep. Like web/app.js heardPresence.
void brain_presence(const char *event, const char *names, int strangers, bool alone, bool greet)
{
    if (!strcmp(event, "arrived")) {
        taskENTER_CRITICAL(&s_others_mux);
        if (names[0]) snprintf(s_room_here, sizeof(s_room_here), "%s came into the room in the last few minutes.", names);
        else strlcpy(s_room_here, "Someone came into the room a little while ago.", sizeof(s_room_here));
        strlcpy(s_room_names, names, sizeof(s_room_names));
        s_room_here_at = esp_timer_get_time();
        taskEXIT_CRITICAL(&s_others_mux);
        if (dev_moves()) return;                     // it's only passing through: good to know, no more
        if (ui_asleep()) {
            if (quiet_state() == 1) return;          // night: it stays asleep
            ui_wake_quiet();
        }
        if (!greet || (!names[0] && strangers <= 0)) return;
        // Like web/presence.js arrivalText.
        size_t n = strlen(names) + 460;
        char *t = malloc(n);
        if (!t) return;
        char unknown[120] = "";
        if (strangers > 0) snprintf(unknown, sizeof(unknown), "%s you don't recognize just came in; %s. ",
                                    strangers == 1 ? "Someone" : "Some people",
                                    alone ? "you may ask who they are" : "don't ask who they are");
        snprintf(t, n, "[Not said aloud: %s%s%s%s Greet them briefly, in character and in your own words, using their names. "
                 "Don't mention cameras.]", names[0] ? names : "", names[0] ? " just came into the room. " : "", unknown,
                 alone ? "They're the only one here now: whoever you talked with earlier has left." : "");
        job_t j = { .kind = JOB_RELAY, .text = t };
        if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(t);
    } else if (!strcmp(event, "empty")) {
        taskENTER_CRITICAL(&s_others_mux);
        s_room_here[0] = 0;
        s_room_names[0] = 0;
        taskEXIT_CRITICAL(&s_others_mux);
        if (!dev_moves() && !ui_asleep() && face_get_state() == ST_IDLE) ui_sleep();
    }
}

void brain_text_turn(const char *text)
{
    job_t j = { .kind = JOB_TEXT, .text = strdup(text) };
    if (xQueueSend(s_jobs, &j, 0) != pdTRUE) free(j.text);
}

void brain_set_persona(const persona_t *p, bool greet)
{
    brain_abort();
    if (p != s_persona) {               // another persona: a new conversation (waking keeps it, unless brain_forget)
        cJSON_Delete(s_history);
        s_history = cJSON_CreateArray();
    }
    s_persona = p;
    take_clear();
    face_set_persona(p);
    pack_remember(p);
    net_announce();   // other Facets see who's here now
    if (greet) {
        job_t j = { .kind = JOB_GREET, .persona = p };
        xQueueSend(s_jobs, &j, 0);
    }
}

const persona_t *brain_persona(void) { return s_persona; }

// The conversation (and its summary) goes before the next job: woken after bedtime or a long
// sleep. What the tool server's memory keeps about the user stays.
void brain_forget(void) { s_forget = true; }

bool brain_can_replay(void) { return s_take_len > 0; }

void brain_replay(void)
{
    if (!s_take_len) return;
    brain_abort();                      // cuts off whatever is being said now
    job_t j = { .kind = JOB_REPLAY };
    xQueueSend(s_jobs, &j, 0);
}
