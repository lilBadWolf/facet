// The speaker (ES8311), the microphones (ES7210) and their settings (NVS "snd"/"cfg", JSON).
//
// Playing: a voice and music each have a queue; one task mixes them, with the music low under the
// voice, and switches the amplifier off when there's nothing to play.
// Listening: with the setting on, and a Facet that asked, the voice detector (../../firmware/common/vad.c)
// picks out what's said, and only that leaves this board. It doesn't listen while the speaker plays: it
// would hear itself. Holding the talk button (BOOT) always listens, and hushes the speaker.
#include <math.h>
#include <string.h>
#include "driver/i2s_std.h"
#include "esp_check.h"
#include "esp_codec_dev.h"
#include "esp_codec_dev_defaults.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/ringbuf.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "nvs.h"
#include "board.h"
#include "eyebot.h"
#include "sound.h"
#include "vad.h"

static const char *TAG = "sound";
#define PIN_MCLK 10
#define PIN_BCLK 11
#define PIN_WS 12
#define PIN_DIN 13                    // from the microphones (as in Waveshare's code; their table has the two swapped)
#define PIN_DOUT 14
#define VOICE_BYTES (SOUND_RATE * 2 * 10)
#define MUSIC_BYTES (SOUND_RATE * 2 * 4)
#define VOICE_AHEAD (SOUND_RATE * 2 * 15 / 100)   // collected before a voice starts, so Wi-Fi hiccups don't show
#define MUSIC_AHEAD (SOUND_RATE * 2)
#define BOOST 2.0f                    // speech comes quiet: up to this much louder, never clipping
#define CEILING 30000.f
#define DUCK 0.18f                    // music under a voice
#define TAIL_US 400000                // after playing, before listening again: the room still rings
#define SILENCE_MS 700
#define PREROLL 25                    // frames kept from before the speech: its first syllable

static esp_codec_dev_handle_t s_spk, s_mic;
static struct { RingbufHandle_t q; size_t size; volatile uint32_t gen; volatile bool on; volatile int64_t since; } s_out[2];
static volatile bool s_hold, s_talk_key;
static volatile int64_t s_played;     // when anything last came out of the speaker
static volatile float s_mic_db = -100;
static volatile bool s_speech;
static SemaphoreHandle_t s_lock;
static sound_settings_t s_set = { .volume = 80, .music = 50 };

// ---- settings -----------------------------------------------------------------------------------
static bool text(const cJSON *j, const char *key, char *out, size_t n, bool *ok)
{
    const cJSON *v = cJSON_GetObjectItem(j, key);
    if (!v) return false;
    if (!cJSON_IsString(v) || !dev_text_ok(v->valuestring, n - 1, false)) { *ok = false; return false; }
    strlcpy(out, v->valuestring, n);
    return true;
}

static esp_err_t parse(const cJSON *j, sound_settings_t *s)
{
    bool ok = true;
    const cJSON *v;
#define PCT(name, field) \
    if ((v = cJSON_GetObjectItem(j, name))) { if (!cJSON_IsNumber(v)) return ESP_ERR_INVALID_ARG; s->field = v->valueint < 0 ? 0 : v->valueint > 100 ? 100 : v->valueint; }
    PCT("volume", volume)
    PCT("music_volume", music)
    if ((v = cJSON_GetObjectItem(j, "listen"))) { if (!cJSON_IsBool(v)) return ESP_ERR_INVALID_ARG; s->listen = cJSON_IsTrue(v); }
    if (text(j, "speech", s->speech, sizeof(s->speech), &ok)) {
        if (s->speech[0] && strncmp(s->speech, "http://", 7) && strncmp(s->speech, "https://", 8)) return ESP_ERR_INVALID_ARG;
        for (size_t n = strlen(s->speech); n && s->speech[n - 1] == '/'; ) s->speech[--n] = 0;
    }
    text(j, "speech_model", s->model, sizeof(s->model), &ok);
    text(j, "speech_voice", s->voice, sizeof(s->voice), &ok);
    text(j, "speech_key", s->key, sizeof(s->key), &ok);
    return ok ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static cJSON *settings_json(const sound_settings_t *s, bool secret)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "volume", s->volume);
    cJSON_AddNumberToObject(o, "music_volume", s->music);
    cJSON_AddBoolToObject(o, "listen", s->listen);
    cJSON_AddStringToObject(o, "speech", s->speech);
    cJSON_AddStringToObject(o, "speech_model", s->model);
    cJSON_AddStringToObject(o, "speech_voice", s->voice);
    if (secret) cJSON_AddStringToObject(o, "speech_key", s->key);
    else cJSON_AddBoolToObject(o, "speech_has_key", s->key[0] != 0);
    return o;
}

static void load(void)
{
    nvs_handle_t h;
    size_t n = 0;
    char *txt = NULL;
    if (nvs_open("snd", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_str(h, "cfg", NULL, &n) == ESP_OK && n < 2048 && (txt = malloc(n)) && nvs_get_str(h, "cfg", txt, &n) == ESP_OK) {
        cJSON *j = cJSON_Parse(txt);
        sound_settings_t s = s_set;
        if (j && parse(j, &s) == ESP_OK) s_set = s;
        cJSON_Delete(j);
    }
    free(txt);
    nvs_close(h);
}

void sound_settings(sound_settings_t *out)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_set;
    xSemaphoreGive(s_lock);
}

esp_err_t sound_apply(const cJSON *j)
{
    sound_settings_t s, old;
    sound_settings(&s);
    old = s;
    esp_err_t err = parse(j, &s);
    if (err != ESP_OK) return err;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_set = s;
    xSemaphoreGive(s_lock);
    if (s_spk && s.volume != old.volume) esp_codec_dev_set_out_vol(s_spk, s.volume);
    cJSON *o = settings_json(&s, true);
    char *txt = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    nvs_handle_t h;
    if (txt && nvs_open("snd", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_str(h, "cfg", txt);
        nvs_commit(h);
        nvs_close(h);
    }
    cJSON_free(txt);
    if (s.listen != old.listen) talk_changed();
    return ESP_OK;
}

cJSON *sound_json(void)
{
    sound_settings_t s;
    sound_settings(&s);
    cJSON *o = settings_json(&s, false);
    cJSON_AddBoolToObject(o, "ok", s_spk && s_mic);
    cJSON_AddNumberToObject(o, "mic_db", lroundf(s_mic_db));
    cJSON_AddBoolToObject(o, "hearing", s_speech);
    cJSON_AddBoolToObject(o, "speaking", sound_playing(OUT_VOICE));
    cJSON_AddItemToObject(o, "music", radio_json());
    cJSON_AddItemToObject(o, "facets", talk_json());
    return o;
}

// ---- playing ------------------------------------------------------------------------------------
static size_t queued(out_t w)
{
    UBaseType_t n = 0;
    vRingbufferGetInfo(s_out[w].q, NULL, NULL, NULL, NULL, &n);
    return n;
}

uint32_t sound_gen(out_t w) { return s_out[w].gen; }

bool sound_put(out_t to, uint32_t gen, const int16_t *pcm, size_t samples)
{
    if (!s_spk) return false;
    const uint8_t *p = (const uint8_t *)pcm;
    for (size_t left = samples * 2; left; ) {
        size_t n = left > 2048 ? 2048 : left;
        if (gen != s_out[to].gen) return false;
        if (xRingbufferSend(s_out[to].q, p, n, pdMS_TO_TICKS(100)) != pdTRUE) continue;
        if (!s_out[to].since) s_out[to].since = esp_timer_get_time();
        p += n;
        left -= n;
    }
    return true;
}

void sound_flush(out_t w)
{
    if (!s_spk) return;
    s_out[w].gen++;
    size_t got;
    void *it;
    while ((it = xRingbufferReceiveUpTo(s_out[w].q, &got, 0, s_out[w].size))) vRingbufferReturnItem(s_out[w].q, it);
    s_out[w].on = false;
    s_out[w].since = 0;
}

bool sound_playing(out_t w) { return s_spk && (s_out[w].on || queued(w)) && !(w == OUT_MUSIC && s_hold); }
void sound_hold_music(bool hold) { s_hold = hold; }

// The next 20 ms of one queue into buf, false when it has nothing to give (yet).
static bool take(out_t w, int16_t *buf, size_t ahead, int64_t patience)
{
    size_t have = queued(w);
    if (!have) { s_out[w].on = false; s_out[w].since = 0; return false; }
    if (!s_out[w].on) {
        if (have < ahead && esp_timer_get_time() - s_out[w].since < patience) return false;
        s_out[w].on = true;
    }
    size_t at = 0, got;
    while (at < SOUND_FRAME * 2) {                 // it may come in two parts, where the queue wraps
        void *it = xRingbufferReceiveUpTo(s_out[w].q, &got, 0, SOUND_FRAME * 2 - at);
        if (!it) break;
        memcpy((uint8_t *)buf + at, it, got);
        vRingbufferReturnItem(s_out[w].q, it);
        at += got;
    }
    memset((uint8_t *)buf + at, 0, SOUND_FRAME * 2 - at);
    return at > 0;
}

static void player_task(void *arg)
{
    static int16_t voice[SOUND_FRAME], music[SOUND_FRAME], out[SOUND_FRAME * 2];
    float gain = BOOST, level = 1;
    bool amp = false;
    int64_t last_voice = 0, last = 0;
    for (;;) {
        int64_t now = esp_timer_get_time();
        bool v = !s_talk_key && take(OUT_VOICE, voice, VOICE_AHEAD, 250000);
        bool m = !s_hold && !s_talk_key && take(OUT_MUSIC, music, MUSIC_AHEAD, 1500000);
        if (!v && !m) {
            if (amp && now - last > 300000) { board_amp(false); amp = false; }
            vTaskDelay(pdMS_TO_TICKS(5));
            continue;
        }
        if (!amp) {
            board_amp(true);
            amp = true;
            memset(out, 0, sizeof(out));
            esp_codec_dev_write(s_spk, out, sizeof(out));       // it opens on silence, not on the first word
        }
        last = now;
        if (v) last_voice = now;
        sound_settings_t s;
        sound_settings(&s);
        float share = s.music / 100.f, want = share * share * (now - last_voice < 500000 && last_voice ? DUCK : 1);
        if (v) {
            int peak = 1;
            for (int i = 0; i < SOUND_FRAME; i++) { int a = abs(voice[i]); if (a > peak) peak = a; }
            float g = fminf(BOOST, CEILING / peak);
            gain = g < gain ? g : gain + (g - gain) * 0.02f;
        }
        for (int i = 0; i < SOUND_FRAME; i++) {
            level += (want - level) * 0.0008f;
            float x = (v ? voice[i] * gain : 0) + (m ? music[i] * level : 0);
            out[2 * i] = out[2 * i + 1] = (int16_t)fmaxf(-32768.f, fminf(32767.f, x));
        }
        esp_codec_dev_write(s_spk, out, sizeof(out));
        s_played = esp_timer_get_time();
    }
}

// ---- listening ----------------------------------------------------------------------------------
static void ear_task(void *arg)
{
    static int16_t in[SOUND_FRAME * 2], mono[SOUND_FRAME];
    int16_t *pre = heap_caps_malloc(PREROLL * SOUND_FRAME * 2, MALLOC_CAP_SPIRAM);
    int pre_at = 0, pre_n = 0, held = 0;
    vad_t vad;
    bool fresh = true, talking = false, by_key = false;
    for (;;) {
        if (esp_codec_dev_read(s_mic, in, sizeof(in)) != ESP_CODEC_DEV_OK) { vTaskDelay(pdMS_TO_TICKS(10)); continue; }
        double sq = 0;
        for (int i = 0; i < SOUND_FRAME; i++) {
            mono[i] = (in[2 * i] + in[2 * i + 1]) / 2;
            sq += (double)mono[i] * mono[i];
        }
        float db = 10.f * log10f((float)(sq / SOUND_FRAME) / (32768.f * 32768.f) + 1e-10f);
        s_mic_db = db > s_mic_db ? db : s_mic_db * 0.9f + db * 0.1f;

        // The button: from the press on, for as long as it's held.
        bool key = board_talk_key();
        held = key ? held + 1 : 0;
        if (held == 3) {
            if (talking) talk_ear(EAR_DROP, false, NULL, 0);
            s_talk_key = talking = by_key = true;          // the speaker hushes; what a voice had left is dropped
            sound_flush(OUT_VOICE);
            talk_ear(EAR_START, true, NULL, 0);
        }
        if (by_key) {
            if (key) talk_ear(EAR_SOUND, true, mono, SOUND_FRAME);
            else { talk_ear(EAR_END, true, NULL, 0); s_talk_key = talking = by_key = false; fresh = true; }
            s_speech = talking;
            continue;
        }

        sound_settings_t s;
        sound_settings(&s);
        bool loud = sound_playing(OUT_VOICE) || sound_playing(OUT_MUSIC) || esp_timer_get_time() - s_played < TAIL_US;
        if (!s.listen || !talk_listeners() || loud) {
            if (talking) { talk_ear(EAR_DROP, false, NULL, 0); talking = false; }
            s_speech = false;
            fresh = true;
            pre_n = 0;
            continue;
        }
        if (fresh) { vad_init(&vad, 3600000, SILENCE_MS, 20000); fresh = false; }
        if (!talking && pre) {
            memcpy(pre + pre_at * SOUND_FRAME, mono, sizeof(mono));
            pre_at = (pre_at + 1) % PREROLL;
            if (pre_n < PREROLL) pre_n++;
        }
        vad_event_t e = vad_feed(&vad, db);
        if (e == VAD_START) {
            talking = true;
            talk_ear(EAR_START, false, NULL, 0);
            for (int i = 0; i < pre_n; i++) talk_ear(EAR_SOUND, false, pre + (pre_at + PREROLL - pre_n + i) % PREROLL * SOUND_FRAME, SOUND_FRAME);
            pre_n = 0;
        } else if (talking) {
            talk_ear(EAR_SOUND, false, mono, SOUND_FRAME);
        }
        if (e == VAD_END) { talk_ear(EAR_END, false, NULL, 0); talking = false; }
        if (e == VAD_END || e == VAD_TIMEOUT) {            // on to the next, knowing how quiet the room is
            float floor = vad.floor;
            vad_init(&vad, 3600000, SILENCE_MS, 20000);
            vad.floor = floor;
            vad.have_floor = true;
            vad.t = 1000;
        }
        s_speech = talking;
    }
}

// PWR: a tap is music on or off; held 2 s, it goes off (on battery).
static void key_task(void *arg)
{
    int held = 0;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(20));
        if (board_pwr_key()) {
            if (++held == 100) { ESP_LOGI(TAG, "off"); board_off(); }
        } else {
            if (held >= 2 && held < 50) radio_key();
            held = 0;
        }
    }
}

static esp_err_t codecs(void)
{
    i2s_chan_handle_t tx, rx;
    i2s_chan_config_t cc = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    cc.auto_clear = true;
    ESP_RETURN_ON_ERROR(i2s_new_channel(&cc, &tx, &rx), TAG, "i2s");
    const i2s_std_config_t std = {
        .clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(SOUND_RATE),
        .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
        .gpio_cfg = { .mclk = PIN_MCLK, .bclk = PIN_BCLK, .ws = PIN_WS, .dout = PIN_DOUT, .din = PIN_DIN },
    };
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(tx, &std), TAG, "tx");
    ESP_RETURN_ON_ERROR(i2s_channel_init_std_mode(rx, &std), TAG, "rx");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(tx), TAG, "tx on");
    ESP_RETURN_ON_ERROR(i2s_channel_enable(rx), TAG, "rx on");
    audio_codec_i2s_cfg_t ic = { .port = I2S_NUM_0, .rx_handle = rx, .tx_handle = tx };
    const audio_codec_data_if_t *data = audio_codec_new_i2s_data(&ic);

    audio_codec_i2c_cfg_t sc = { .port = BOARD_I2C_PORT, .addr = ES8311_CODEC_DEFAULT_ADDR, .bus_handle = board_i2c() };
    es8311_codec_cfg_t es = { .ctrl_if = audio_codec_new_i2c_ctrl(&sc), .gpio_if = audio_codec_new_gpio(),
        .codec_mode = ESP_CODEC_DEV_WORK_MODE_DAC, .pa_pin = GPIO_NUM_NC, .use_mclk = true,
        .hw_gain = { .pa_voltage = 5.0, .codec_dac_voltage = 3.3 } };
    esp_codec_dev_cfg_t dc = { .dev_type = ESP_CODEC_DEV_TYPE_OUT, .codec_if = es8311_codec_new(&es), .data_if = data };
    audio_codec_i2c_cfg_t mc = { .port = BOARD_I2C_PORT, .addr = ES7210_CODEC_DEFAULT_ADDR, .bus_handle = board_i2c() };
    es7210_codec_cfg_t e7 = { .ctrl_if = audio_codec_new_i2c_ctrl(&mc) };
    esp_codec_dev_cfg_t mcfg = { .dev_type = ESP_CODEC_DEV_TYPE_IN, .codec_if = es7210_codec_new(&e7), .data_if = data };
    if (!dc.codec_if || !mcfg.codec_if) return ESP_FAIL;
    esp_codec_dev_handle_t spk = esp_codec_dev_new(&dc), mic = esp_codec_dev_new(&mcfg);
    esp_codec_dev_sample_info_t fs = { .sample_rate = SOUND_RATE, .channel = 2, .bits_per_sample = 16 };
    if (!spk || !mic || esp_codec_dev_open(spk, &fs) || esp_codec_dev_open(mic, &fs)) return ESP_FAIL;
    esp_codec_dev_set_in_gain(mic, 24.0);
    s_spk = spk;
    s_mic = mic;
    return ESP_OK;
}

void sound_start(void)
{
    s_lock = xSemaphoreCreateMutex();
    load();
    static const size_t SIZE[2] = { VOICE_BYTES, MUSIC_BYTES };
    static StaticRingbuffer_t rb[2];
    for (int i = 0; i < 2; i++) {
        uint8_t *mem = heap_caps_malloc(SIZE[i], MALLOC_CAP_SPIRAM);
        if (!mem) return;
        s_out[i].size = SIZE[i];
        s_out[i].q = xRingbufferCreateStatic(SIZE[i], RINGBUF_TYPE_BYTEBUF, mem, &rb[i]);
    }
    talk_start();
    play_start();
    if (codecs() != ESP_OK) { ESP_LOGE(TAG, "the sound chips didn't start"); s_spk = s_mic = NULL; return; }
    esp_codec_dev_set_out_vol(s_spk, s_set.volume);
    xTaskCreatePinnedToCore(player_task, "player", 4096, NULL, 8, NULL, 0);
    xTaskCreatePinnedToCore(ear_task, "ear", 4096, NULL, 7, NULL, 0);
    xTaskCreateWithCaps(key_task, "keys", 4096, NULL, 3, NULL, MALLOC_CAP_SPIRAM);
    ESP_LOGI(TAG, "speaker and microphones ready");
}
