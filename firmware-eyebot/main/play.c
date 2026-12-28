// Announcements and music. An announcement is text (made into speech by an OpenAI-style speech server)
// or the address of an MP3 or WAV; music is the tool server's collection (GET /music/songs and
// /music/file/{id}), shuffled, one song after another. Both are fetched and decoded as they play.
#include <math.h>
#include <string.h>
#include <strings.h>
#include "esp_crt_bundle.h"
#include "esp_heap_caps.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "eyebot.h"
#include "sound.h"
#define MINIMP3_IMPLEMENTATION
#define MINIMP3_ONLY_MP3
#define MINIMP3_NO_SIMD
#include "minimp3.h"

static const char *TAG = "play";
#define IN_BYTES 16384
#define SAY_MAX 600

// ---- one sound, from the network to a queue -----------------------------------------------------
typedef struct { esp_http_client_handle_t h; uint8_t *buf; int n; bool end; } in_t;

static bool more(in_t *in)            // tops the buffer up; false at the end
{
    while (!in->end && in->n < IN_BYTES) {
        int r = esp_http_client_read(in->h, (char *)in->buf + in->n, IN_BYTES - in->n);
        if (r <= 0) { in->end = true; break; }
        in->n += r;
        if (in->n >= IN_BYTES / 2) break;
    }
    return in->n > 0;
}
static void used(in_t *in, int n) { in->n -= n; memmove(in->buf, in->buf + n, in->n); }

typedef struct { out_t to; uint32_t gen; int rate, chans; double at; int16_t last; } rs_t;

// Any rate, one or two channels -> 24 kHz mono, a straight line between samples. out holds 2 x 1152 x 3.
static bool put(rs_t *r, const int16_t *pcm, int frames, int16_t *out)
{
    double step = (double)r->rate / SOUND_RATE;
    int k = 0;
    for (; r->at < frames; r->at += step) {
        int i = (int)r->at;
        float f = r->at - i;
        #define AT(x) ((x) < 0 ? r->last : r->chans == 2 ? (pcm[2 * (x)] + pcm[2 * (x) + 1]) / 2 : pcm[x])
        out[k++] = AT(i - 1) + (AT(i) - AT(i - 1)) * f;
    }
    r->at -= frames;
    r->last = AT(frames - 1);
    return sound_put(r->to, r->gen, out, k);
}

static uint32_t le32(const uint8_t *p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

// raw: 24 kHz PCM with no header. False when it couldn't be played (not when it was stopped).
static bool decode(in_t *in, out_t to, uint32_t gen, bool raw)
{
    int16_t *out = heap_caps_malloc(2 * 1152 * 3 * 2, MALLOC_CAP_SPIRAM);
    int16_t *pcm = heap_caps_malloc(MINIMP3_MAX_SAMPLES_PER_FRAME * 2, MALLOC_CAP_SPIRAM);
    mp3dec_t *mp3 = heap_caps_malloc(sizeof(mp3dec_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    rs_t rs = { .to = to, .gen = gen, .rate = SOUND_RATE, .chans = 1 };
    bool ok = false;
    if (!out || !pcm || !mp3 || !more(in)) goto done;
    if (!raw && in->n > 44 && !memcmp(in->buf, "RIFF", 4)) {
        int at = 12;                                             // chunk by chunk to the sound
        while (at + 8 < in->n && memcmp(in->buf + at, "data", 4)) {
            const uint8_t *c = in->buf + at;
            if (!memcmp(c, "fmt ", 4)) { rs.chans = c[10]; rs.rate = le32(c + 12); if (c[8] != 1 || c[22] != 16) goto done; }
            at += 8 + le32(c + 4) + (le32(c + 4) & 1);
        }
        if (at + 8 >= in->n || rs.chans < 1 || rs.chans > 2 || rs.rate < 8000 || rs.rate > 48000) goto done;
        used(in, at + 8);
        raw = true;
    }
    if (raw) {
        while (more(in)) {
            int frames = in->n / (2 * rs.chans);
            if (!frames) { if (in->end) break; continue; }
            if (frames > 1024) frames = 1024;
            memcpy(pcm, in->buf, frames * 2 * rs.chans);
            ok = true;
            if (!put(&rs, pcm, frames, out)) break;
            used(in, frames * 2 * rs.chans);
        }
        goto done;
    }
    if (in->n > 10 && !memcmp(in->buf, "ID3", 3)) {              // its title and cover: not sound
        int skip = 10 + ((in->buf[6] & 127) << 21 | (in->buf[7] & 127) << 14 | (in->buf[8] & 127) << 7 | (in->buf[9] & 127));
        while (skip && more(in)) { int n = skip < in->n ? skip : in->n; used(in, n); skip -= n; }
    }
    mp3dec_init(mp3);
    while (more(in)) {
        mp3dec_frame_info_t fi;
        int n = mp3dec_decode_frame(mp3, in->buf, in->n, pcm, &fi);
        if (!fi.frame_bytes) { if (in->end || in->n >= IN_BYTES) break; continue; }
        used(in, fi.frame_bytes);
        if (!n) continue;
        rs.rate = fi.hz;
        rs.chans = fi.channels;
        ok = true;
        if (!put(&rs, pcm, n, out)) break;
    }
done:
    heap_caps_free(out);
    heap_caps_free(pcm);
    heap_caps_free(mp3);
    return ok;
}

// body: POSTed as JSON when there is one.
static bool fetch_play(const char *url, const char *body, const char *key, out_t to, bool raw)
{
    uint32_t gen = sound_gen(to);                // silenced from here on: it stops
    char where[256];
    resolve_local(url, where, sizeof(where));
    esp_http_client_config_t c = { .url = where, .timeout_ms = 20000, .buffer_size = 4096, .crt_bundle_attach = esp_crt_bundle_attach };
    in_t in = { .h = esp_http_client_init(&c), .buf = heap_caps_malloc(IN_BYTES, MALLOC_CAP_SPIRAM) };
    bool ok = false;
    if (!in.h || !in.buf) goto done;
    if (body) {
        esp_http_client_set_method(in.h, HTTP_METHOD_POST);
        esp_http_client_set_header(in.h, "Content-Type", "application/json");
        if (key && *key) {
            char auth[140];
            snprintf(auth, sizeof(auth), "Bearer %s", key);
            esp_http_client_set_header(in.h, "Authorization", auth);
        }
    }
    int len = body ? strlen(body) : 0;
    if (esp_http_client_open(in.h, len) != ESP_OK || (len && esp_http_client_write(in.h, body, len) != len)) { ESP_LOGW(TAG, "can't reach %s", where); goto done; }
    esp_http_client_fetch_headers(in.h);
    int code = esp_http_client_get_status_code(in.h);
    if (code != 200) { ESP_LOGW(TAG, "%s answered %d", where, code); goto done; }
    ok = decode(&in, to, gen, raw);
done:
    if (in.h) esp_http_client_cleanup(in.h);
    heap_caps_free(in.buf);
    return ok;
}

// ---- announcements ------------------------------------------------------------------------------
typedef struct { char *text, *voice, *url; } say_t;
static QueueHandle_t s_say;

static void say_task(void *arg)
{
    say_t s;
    for (;;) {
        if (xQueueReceive(s_say, &s, portMAX_DELAY) != pdTRUE) continue;
        while (sound_playing(OUT_VOICE)) vTaskDelay(pdMS_TO_TICKS(50));   // after whoever is speaking
        if (s.url) fetch_play(s.url, NULL, NULL, OUT_VOICE, false);
        else {
            sound_settings_t set;
            sound_settings(&set);
            char url[160];
            size_t n = strlen(set.speech);
            snprintf(url, sizeof(url), "%s%s/audio/speech", set.speech, n > 3 && !strcmp(set.speech + n - 3, "/v1") ? "" : "/v1");
            cJSON *o = cJSON_CreateObject();
            cJSON_AddStringToObject(o, "model", set.model[0] ? set.model : "tts-1");
            cJSON_AddStringToObject(o, "input", s.text);
            const char *voice = s.voice && *s.voice ? s.voice : set.voice;
            if (*voice) cJSON_AddStringToObject(o, "voice", voice);
            cJSON_AddStringToObject(o, "response_format", "pcm");
            char *body = cJSON_PrintUnformatted(o);
            cJSON_Delete(o);
            if (body) fetch_play(url, body, set.key, OUT_VOICE, true);
            cJSON_free(body);
        }
        free(s.text); free(s.voice); free(s.url);
    }
}

static esp_err_t enqueue(say_t s)
{
    if (s_say && xQueueSend(s_say, &s, 0) == pdTRUE) return ESP_OK;
    free(s.text); free(s.voice); free(s.url);
    return ESP_ERR_NO_MEM;
}

esp_err_t play_say(const char *text, const char *voice)
{
    sound_settings_t set;
    sound_settings(&set);
    if (!set.speech[0]) return ESP_ERR_NOT_FOUND;
    if (!text || !*text || strlen(text) > SAY_MAX) return ESP_ERR_INVALID_ARG;
    return enqueue((say_t){ .text = strdup(text), .voice = voice ? strdup(voice) : NULL });
}

esp_err_t play_url(const char *url)
{
    if (!url || strlen(url) > 240 || (strncmp(url, "http://", 7) && strncmp(url, "https://", 8))) return ESP_ERR_INVALID_ARG;
    return enqueue((say_t){ .url = strdup(url) });
}

// ---- the radio ----------------------------------------------------------------------------------
typedef struct { char id[24], title[80], artist[64], folder[40]; } song_t;
static song_t *s_songs;                 // what was asked for, shuffled
static int s_nsongs, s_at;
static volatile bool s_on, s_paused, s_skip;
static SemaphoreHandle_t s_mx;
static TaskHandle_t s_radio;

static void base_url(char *out, size_t n)
{
    eye_settings_t e;
    eye_settings(&e);
    resolve_local(e.tools, out, n);
}

static bool matches(const cJSON *song, const char *query)
{
    char all[260] = "";
    static const char *const K[] = { "artist", "title", "folder" };
    for (int i = 0; i < 3; i++) {
        const cJSON *v = cJSON_GetObjectItem(song, K[i]);
        if (cJSON_IsString(v)) { strlcat(all, v->valuestring, sizeof(all)); strlcat(all, " ", sizeof(all)); }
    }
    char q[100];
    strlcpy(q, query, sizeof(q));
    for (char *save, *w = strtok_r(q, " ,", &save); w; w = strtok_r(NULL, " ,", &save)) if (!strcasestr(all, w)) return false;
    return true;
}

static esp_err_t load_songs(const char *query, char *why, size_t n)
{
    char url[200];
    base_url(url, 160);
    if (!url[0]) { strlcpy(why, "no tool server set (Motion card)", n); return ESP_ERR_NOT_FOUND; }
    strlcat(url, "/music/songs", sizeof(url));
    esp_http_client_config_t c = { .url = url, .timeout_ms = 6000, .buffer_size = 2048, .crt_bundle_attach = esp_crt_bundle_attach };
    esp_http_client_handle_t h = esp_http_client_init(&c);
    const size_t cap = 512 * 1024;
    char *txt = heap_caps_malloc(cap, MALLOC_CAP_SPIRAM);
    size_t got = 0;
    if (h && txt && esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200)
        for (int r; got < cap - 1 && (r = esp_http_client_read(h, txt + got, cap - 1 - got)) > 0; ) got += r;
    if (h) esp_http_client_cleanup(h);
    cJSON *j = NULL;
    if (txt) { txt[got] = 0; j = cJSON_Parse(txt); }
    heap_caps_free(txt);
    int total = cJSON_GetArraySize(j), k = 0;
    song_t *list = total ? heap_caps_calloc(total, sizeof(song_t), MALLOC_CAP_SPIRAM) : NULL;
    const cJSON *s;
    if (list) cJSON_ArrayForEach(s, j) {
        const cJSON *id = cJSON_GetObjectItem(s, "id"), *t = cJSON_GetObjectItem(s, "title"), *a = cJSON_GetObjectItem(s, "artist"), *f = cJSON_GetObjectItem(s, "folder");
        if (!cJSON_IsString(id) || (query && *query && !matches(s, query))) continue;
        strlcpy(list[k].id, id->valuestring, sizeof(list[k].id));
        if (cJSON_IsString(t)) strlcpy(list[k].title, t->valuestring, sizeof(list[k].title));
        if (cJSON_IsString(a)) strlcpy(list[k].artist, a->valuestring, sizeof(list[k].artist));
        if (cJSON_IsString(f)) strlcpy(list[k].folder, f->valuestring, sizeof(list[k].folder));
        k++;
    }
    cJSON_Delete(j);
    if (!k) { heap_caps_free(list); strlcpy(why, total ? "nothing like that in the music" : "the tool server has no music", n); return ESP_ERR_NOT_FOUND; }
    for (int i = k - 1; i > 0; i--) { int r = esp_random() % (i + 1); song_t t = list[i]; list[i] = list[r]; list[r] = t; }
    xSemaphoreTake(s_mx, portMAX_DELAY);
    heap_caps_free(s_songs);
    s_songs = list;
    s_nsongs = k;
    s_at = 0;
    xSemaphoreGive(s_mx);
    return ESP_OK;
}

static void radio_task(void *arg)
{
    int failed = 0;
    for (;;) {
        if (!s_on) { failed = 0; ulTaskNotifyTake(pdTRUE, portMAX_DELAY); continue; }
        song_t song = {0};
        xSemaphoreTake(s_mx, portMAX_DELAY);
        if (s_nsongs) song = s_songs[s_at % s_nsongs];
        s_skip = false;
        xSemaphoreGive(s_mx);
        if (!song.id[0]) { s_on = false; continue; }
        char url[220];
        base_url(url, 160);
        strlcat(url, "/music/file/", sizeof(url));
        strlcat(url, song.id, sizeof(url));
        ESP_LOGI(TAG, "music: %s, %s", song.title, song.artist);
        bool ok = fetch_play(url, NULL, NULL, OUT_MUSIC, false);
        failed = ok ? 0 : failed + 1;
        if (failed >= 5) { ESP_LOGW(TAG, "five songs in a row wouldn't play: music off"); s_on = false; }
        while (ok && s_on && !s_skip && (sound_playing(OUT_MUSIC) || s_paused)) vTaskDelay(pdMS_TO_TICKS(50));
        xSemaphoreTake(s_mx, portMAX_DELAY);
        if (!s_skip) s_at++;            // play and next moved on by themselves
        xSemaphoreGive(s_mx);
    }
}

static void jump(int to)
{
    xSemaphoreTake(s_mx, portMAX_DELAY);
    s_at = to;
    s_skip = true;
    xSemaphoreGive(s_mx);
    sound_flush(OUT_MUSIC);
}

static void hold(bool on) { s_paused = on; sound_hold_music(on); }

esp_err_t radio(const char *action, const char *query, char *why, size_t n)
{
    if (!action || !s_mx) return ESP_ERR_INVALID_ARG;
    if (!strcmp(action, "play")) {
        esp_err_t err = load_songs(query, why, n);
        if (err != ESP_OK) return err;
        jump(0);
        hold(false);
        s_on = true;
        xTaskNotifyGive(s_radio);
    } else if (!strcmp(action, "stop")) {
        s_on = false;
        jump(0);
        hold(false);
    } else if (!strcmp(action, "pause") || !strcmp(action, "resume")) {
        if (!s_on) { strlcpy(why, "no music is on", n); return ESP_ERR_INVALID_STATE; }
        hold(action[0] == 'p');
    } else if (!strcmp(action, "next")) {
        if (!s_on) { strlcpy(why, "no music is on", n); return ESP_ERR_INVALID_STATE; }
        hold(false);
        jump(s_at + 1);
    } else return ESP_ERR_INVALID_ARG;
    return ESP_OK;
}

// The button's work, on a task that may wait for the network.
static void key_job(void *arg)
{
    char why[64];
    radio(s_on ? "stop" : "play", "", why, sizeof(why));
    vTaskDelete(NULL);
}
void radio_key(void) { xTaskCreate(key_job, "radio_key", 6144, NULL, 4, NULL); }

cJSON *radio_json(void)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "on", s_on);
    cJSON_AddBoolToObject(o, "paused", s_paused);
    if (s_mx) xSemaphoreTake(s_mx, portMAX_DELAY);
    if (s_on && s_nsongs) {
        const song_t *s = &s_songs[s_at % s_nsongs];
        cJSON_AddStringToObject(o, "title", s->title);
        cJSON_AddStringToObject(o, "artist", s->artist);
        cJSON_AddNumberToObject(o, "songs", s_nsongs);
    }
    if (s_mx) xSemaphoreGive(s_mx);
    return o;
}

void play_start(void)
{
    s_mx = xSemaphoreCreateMutex();
    s_say = xQueueCreate(6, sizeof(say_t));
    // minimp3 needs 16 KB of stack; nothing here writes to flash, so it can be in PSRAM.
    xTaskCreatePinnedToCoreWithCaps(say_task, "say", 28 * 1024, NULL, 5, NULL, 1, MALLOC_CAP_SPIRAM);
    xTaskCreatePinnedToCoreWithCaps(radio_task, "radio", 28 * 1024, NULL, 4, &s_radio, 1, MALLOC_CAP_SPIRAM);
}
