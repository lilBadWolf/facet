// Audio: ES7210 dual mics in, ES8311 speaker out, via Waveshare's BSP (esp_codec_dev).
//
// - One I2S clock for both directions, so both run at AUDIO_RATE (24 kHz), stereo frames.
// - Playback: a PSRAM ring buffer filled by the brain as TTS bytes arrive; a writer task
//   drains it to the codec and measures the envelope the face uses for lip-sync.
// - Recording: while push-to-talk is held, mic frames are downmixed to mono into PSRAM.
// - Listening (audio_listen_start): the same recording, ended by the voice detector (vad.c)
//   instead of a button: it waits for speech, then stops once you've gone quiet.
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/ringbuf.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "esp_heap_caps.h"
#include "esp_codec_dev.h"
#include "bsp/esp-bsp.h"
#include "facet.h"
#include "vad.h"
#include "ears.h"
#include "room.h"

static const char *TAG = "audio";

#define FRAME 480                       // 20 ms @ 24 kHz
#define PLAY_BUF_BYTES (AUDIO_RATE * 2 * 20)   // 20 s of mono speech
#define REC_MAX_SAMPLES (AUDIO_RATE * 30)      // 30 s max utterance
// Speech from the model server peaks well below full scale, and the codec's 0 dB is the most
// it should be asked for (above that it clips hard). So the player adds up to BOOST of its own
// gain, backing off on loud syllables so nothing clips: louder without crackle.
#define BOOST 2.0f
#define CEILING 30000.f

static esp_codec_dev_handle_t s_spk, s_mic;
static RingbufHandle_t s_play;
static volatile bool s_recording, s_flush;
static int16_t *s_rec;
static volatile size_t s_rec_len;
static volatile float s_level, s_bright, s_mic_level, s_mic_db = -100;
static float s_gain = BOOST;
static volatile int64_t s_here_at;      // this speaker last said something
static vad_t s_vad;
static ears_t s_ears;
static volatile int64_t s_people_at;    // people were last heard talking here
#define REFILL (AUDIO_RATE * 2 * 7 / 10)       // bytes: ran dry, so this much before it goes on
static volatile bool s_more;
static volatile audio_gaps_t s_gaps;
static volatile bool s_listening;
static volatile listen_result_t s_listen = LISTEN_IDLE;

static float envelope(const int16_t *s, int n, float *bright)
{
    double sum = 0;
    int zc = 0;
    for (int i = 0; i < n; i++) {
        sum += (double)s[i] * s[i];
        if (i && ((s[i] ^ s[i - 1]) < 0)) zc++;
    }
    float db = 10.f * log10f((float)(sum / n) / (32768.f * 32768.f) + 1e-10f);
    // zero-crossing rate is a cheap stand-in for the web's spectral brightness
    if (bright) *bright = fminf(1.f, zc / (float)n * 6.f);
    return fmaxf(0.f, fminf(1.f, (db + 48.f) / 34.f));
}

static size_t waiting_bytes(void)
{
    UBaseType_t n = 0;
    vRingbufferGetInfo(s_play, NULL, NULL, NULL, NULL, &n);
    return n;
}

static void player_task(void *arg)
{
    int16_t stereo[FRAME * 2];
    bool in_line = false;                // some of a line that's still coming has been played
    for (;;) {
        size_t got = 0;
        int16_t *mono = xRingbufferReceiveUpTo(s_play, &got, pdMS_TO_TICKS(30), FRAME * 2);
        if (!mono) {
            s_level *= 0.8f;
            if (in_line && s_more && !s_flush) {
                int64_t t0 = esp_timer_get_time();
                while (s_more && !s_flush && waiting_bytes() < REFILL) { vTaskDelay(pdMS_TO_TICKS(10)); s_level *= 0.93f; }
                if (!s_flush) { s_gaps.n++; s_gaps.ms += (esp_timer_get_time() - t0) / 1000; }
            }
            in_line = false;
            continue;
        }
        in_line = s_more;
        if (s_flush) { vRingbufferReturnItem(s_play, mono); continue; }
        int n = got / 2;
        float b, target = envelope(mono, n, &b);
        s_level += (target - s_level) * (target > s_level ? 0.6f : 0.25f);   // same feel as the web
        s_bright += (b - s_bright) * 0.2f;
        if (remote_takes(brain_there())) {               // out of an EyeBot, at this same pace; silence here
            remote_play(mono, n);
            vRingbufferReturnItem(s_play, mono);
            memset(stereo, 0, n * 4);
            esp_codec_dev_write(s_spk, stereo, n * 4);
            continue;
        }
        s_here_at = esp_timer_get_time();
        int peak = 1;
        for (int i = 0; i < n; i++) { int a = abs(mono[i]); if (a > peak) peak = a; }
        float want = fminf(BOOST, CEILING / peak);
        if (want < s_gain) s_gain = want;                // instant attack: never clip
        else s_gain += (want - s_gain) * 0.02f;          // slow release: no pumping
        for (int i = 0; i < n; i++) {
            float v = mono[i] * s_gain;
            stereo[2 * i] = stereo[2 * i + 1] = (int16_t)fmaxf(-32768.f, fminf(32767.f, v));
        }
        vRingbufferReturnItem(s_play, mono);
        esp_codec_dev_write(s_spk, stereo, n * 4);
    }
}

static void recorder_task(void *arg)
{
    int16_t stereo[FRAME * 2];
    bool ours = true;
    for (int k = 0;; k++) {
        if (esp_codec_dev_read(s_mic, stereo, sizeof(stereo)) != ESP_CODEC_DEV_OK) {
            vTaskDelay(pdMS_TO_TICKS(10));
            continue;
        }
        int16_t mono[FRAME];
        for (int i = 0; i < FRAME; i++) mono[i] = (stereo[2 * i] + stereo[2 * i + 1]) / 2;
        s_mic_level = envelope(mono, FRAME, NULL);
        {
            double sq = 0;
            for (int i = 0; i < FRAME; i++) sq += (double)mono[i] * mono[i];
            float db = 10.f * log10f((float)(sq / FRAME) / (32768.f * 32768.f) + 1e-10f);
            s_mic_db = db > s_mic_db ? db : s_mic_db * 0.9f + db * 0.1f;   // quick up, slow down
            // Anyone talking here? Not while a Facet is: this one, or another in the room.
            if (k % 5 == 0) ours = !room_ready() || audio_is_playing() || audio_here_within(1500) || room_spoke_within(1500) || room_music();
            if (ours) ears_skip(&s_ears);
            else if (ears_feed(&s_ears, db)) s_people_at = esp_timer_get_time();
        }
        if (s_recording && s_rec_len + FRAME <= REC_MAX_SAMPLES) {
            memcpy(s_rec + s_rec_len, mono, sizeof(mono));
            s_rec_len += FRAME;
        }
        if (s_listening) {
            double sum = 0;
            for (int i = 0; i < FRAME; i++) sum += (double)mono[i] * mono[i];
            float db = 10.f * log10f((float)(sum / FRAME) / (32768.f * 32768.f) + 1e-10f);
            vad_event_t e = vad_feed(&s_vad, db);
            if (e == VAD_START) {
                // Keep half a second before the speech (the first syllable), drop the wait.
                size_t keep = AUDIO_RATE / 2;
                if (s_rec_len > keep) {
                    memmove(s_rec, s_rec + s_rec_len - keep, keep * 2);
                    s_rec_len = keep;
                }
                s_listen = LISTEN_HEARD;
            } else if (e == VAD_END || e == VAD_TIMEOUT) {
                s_recording = s_listening = false;
                s_listen = e == VAD_END ? LISTEN_END : LISTEN_TIMEOUT;
            }
        }
    }
}

void audio_set_volume(int volume)
{
    if (s_spk) esp_codec_dev_set_out_vol(s_spk, volume);
}

esp_err_t audio_init(int volume)
{
    s_spk = bsp_audio_codec_speaker_init();
    s_mic = bsp_audio_codec_microphone_init();
    if (!s_spk || !s_mic) return ESP_FAIL;
    esp_codec_dev_sample_info_t fs = { .sample_rate = AUDIO_RATE, .channel = 2, .bits_per_sample = 16 };
    esp_codec_dev_open(s_spk, &fs);
    esp_codec_dev_open(s_mic, &fs);
    esp_codec_dev_set_in_gain(s_mic, 24.0);      // Waveshare's example default
    esp_codec_dev_set_out_vol(s_spk, volume);

    s_rec = heap_caps_malloc(REC_MAX_SAMPLES * 2, MALLOC_CAP_SPIRAM);
    StaticRingbuffer_t *rb_struct = heap_caps_malloc(sizeof(StaticRingbuffer_t), MALLOC_CAP_INTERNAL);
    uint8_t *rb_store = heap_caps_malloc(PLAY_BUF_BYTES, MALLOC_CAP_SPIRAM);
    if (!s_rec || !rb_struct || !rb_store) return ESP_ERR_NO_MEM;
    s_play = xRingbufferCreateStatic(PLAY_BUF_BYTES, RINGBUF_TYPE_BYTEBUF, rb_store, rb_struct);

    xTaskCreatePinnedToCore(player_task, "player", 6144, NULL, 8, NULL, 1);
    xTaskCreatePinnedToCore(recorder_task, "recorder", 6144, NULL, 7, NULL, 1);
    ESP_LOGI(TAG, "audio ready at %d Hz", AUDIO_RATE);
    return ESP_OK;
}

void audio_record_start(void) { s_listening = false; s_listen = LISTEN_IDLE; s_rec_len = 0; s_recording = true; }

void audio_listen_start(int wait_ms, int silence_ms)
{
    s_recording = s_listening = false;
    vad_init(&s_vad, wait_ms, silence_ms, 28000);   // a turn ends by 28 s of speech (the buffer holds 30)
    s_rec_len = 0;
    s_listen = LISTEN_WAITING;
    s_listening = s_recording = true;
}

listen_result_t audio_listen_result(void) { return s_listen; }

void audio_listen_cancel(void)
{
    if (!s_listening && s_listen == LISTEN_IDLE) return;
    s_listening = s_recording = false;
    s_listen = LISTEN_IDLE;
}

int16_t *audio_record_stop(size_t *samples)
{
    s_recording = false;
    *samples = s_rec_len;
    int16_t *copy = heap_caps_malloc(s_rec_len * 2 + 2, MALLOC_CAP_SPIRAM);
    if (copy) memcpy(copy, s_rec, s_rec_len * 2);
    return copy;
}

void audio_play(const int16_t *pcm, size_t samples)
{
    s_flush = false;
    const uint8_t *p = (const uint8_t *)pcm;
    size_t left = samples * 2;
    while (left && !s_flush) {
        size_t chunk = left > 4096 ? 4096 : left;
        if (xRingbufferSend(s_play, p, chunk, pdMS_TO_TICKS(100)) == pdTRUE) { p += chunk; left -= chunk; }
    }
}

void audio_stop_playback(void)
{
    remote_hush();
    s_flush = true;                    // player drops whatever is still queued
    size_t got;
    void *item;
    while ((item = xRingbufferReceiveUpTo(s_play, &got, 0, PLAY_BUF_BYTES))) vRingbufferReturnItem(s_play, item);
}

bool audio_here_within(int ms) { return s_here_at && esp_timer_get_time() - s_here_at < ms * 1000LL; }

void audio_more(bool on) { s_more = on; }
audio_gaps_t audio_gaps(void) { return (audio_gaps_t){ s_gaps.n, s_gaps.ms }; }
bool audio_people_within(int ms) { return s_people_at && esp_timer_get_time() - s_people_at < ms * 1000LL; }

bool audio_is_playing(void) { return waiting_bytes() > 0 || s_level > 0.02f; }

float audio_level(void) { return s_level; }
float audio_brightness(void) { return s_bright; }
float audio_mic_level(void) { return s_mic_level; }
float audio_mic_db(void) { return s_mic_db; }
