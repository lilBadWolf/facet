// A 24 GHz radar on UART1: an LD2410C (is someone there, and how far) or an LD2450 (where up to three
// people are). They share the pins and the speed; the reports say which one it is.
//
// LD2450: 30 bytes, ten times a second: AA FF 03 00 | 3 people of x y speed step (2 each, LE) | 55 CC.
// mm and cm/s (+ going away), the top bit set for positive (not two's complement); all zeros = nobody.
// Its x grows to its left with the lettering upright; x_cm is turned round, to grow to its right looking out.
// pifacet/tracker.py reads the same radar on the Pi.
//
// LD2410C presence radar (its TX -> GPIO6, its RX <- GPIO7), 256000 baud.
// It reports ~10 times a second whether someone's there, moving or still, how far (cm) and how
// strongly. Switched into engineering mode at start, its reports also carry the energy in each
// 0.75 m "gate", moving and still, which the dashboard draws.
//
// Report frame: F4 F3 F2 F1 | length (2, LE) | type (1 eng / 2 basic) AA state movecm(2) moveE
//   stillcm(2) stillE detectcm(2) [eng: maxMoveGate maxStillGate moveE[] stillE[] light out] 55 00
//   | F8 F7 F6 F5
// Command frame: FD FC FB FA | length | command (2) value… | 04 03 02 01
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/uart.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "sensor.h"

static const char *TAG = "radar";
#define PORT UART_NUM_1
#define BAUD 256000
#define GATES 9

typedef struct {
    uint8_t state;            // 0 nobody, 1 moving, 2 still, 3 both
    uint16_t move_cm, still_cm, detect_cm;
    uint8_t move_e, still_e;
    bool eng;
    uint8_t ngates;
    uint8_t move_g[GATES], still_g[GATES];
    uint8_t light;
} radar_t;

#define PEOPLE 3
typedef struct { int16_t x, y, speed; } person_t;      // mm, mm, cm/s; x = y = 0: nobody

static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static radar_t s_r;
static int64_t s_at;          // last report (0 = never)
static uint32_t s_frames;
static bool s_tracks;         // it's an LD2450
static person_t s_who[PEOPLE];

static void command(uint16_t cmd, const uint8_t *val, uint8_t vlen)
{
    uint8_t f[4 + 2 + 2 + 8 + 4] = { 0xFD, 0xFC, 0xFB, 0xFA, (uint8_t)(2 + vlen), 0, cmd & 0xff, cmd >> 8 };
    memcpy(f + 8, val, vlen);
    memcpy(f + 8 + vlen, "\x04\x03\x02\x01", 4);
    uart_write_bytes(PORT, f, 12 + vlen);
    vTaskDelay(pdMS_TO_TICKS(120));
}

static void several_people(void)      // an LD2450 set to follow one person: follow three
{
    static const uint8_t one[] = { 0x01, 0x00 };
    command(0x00FF, one, 2);
    command(0x0090, NULL, 0);
    command(0x00FE, NULL, 0);
}

static void track_read(const uint8_t *f, person_t *who)
{
    for (int i = 0; i < 3; i++) {
        int16_t v[3];
        for (int k = 0; k < 3; k++) {
            uint16_t raw = f[4 + 8 * i + 2 * k] | (f[5 + 8 * i + 2 * k] << 8);
            v[k] = (raw & 0x8000) ? (int16_t)(raw & 0x7fff) : (int16_t)-raw;
        }
        who[i] = (person_t){ v[0], v[1], v[2] };
    }
}

// A byte from the radar, looked at as an LD2450's. True when it finished a report.
static bool track_byte(uint8_t b)
{
    static const uint8_t H[4] = { 0xAA, 0xFF, 0x03, 0x00 };
    static uint8_t f[30];
    static int n;
    if (n < 4 && b != H[n]) { n = 0; if (b != H[0]) return false; }
    f[n++] = b;
    if (n < 30) return false;
    n = 0;
    if (f[28] != 0x55 || f[29] != 0xCC) return false;
    person_t who[PEOPLE];
    track_read(f, who);
    portENTER_CRITICAL(&s_mux);
    memcpy(s_who, who, sizeof(who));
    s_tracks = true;
    s_at = esp_timer_get_time();
    portEXIT_CRITICAL(&s_mux);
    s_frames++;
    return true;
}

static void engineering_on(void)
{
    static const uint8_t one[] = { 0x01, 0x00 };
    command(0x00FF, one, 2);      // enable configuration
    command(0x0062, NULL, 0);     // engineering mode on
    command(0x00FE, NULL, 0);     // end configuration
    ESP_LOGI(TAG, "asked for engineering mode");
}

static void on_payload(const uint8_t *p, int n)
{
    if (n < 13 || p[1] != 0xAA || (p[0] != 1 && p[0] != 2)) return;
    radar_t r = {0};
    r.state = p[2];
    r.move_cm = p[3] | (p[4] << 8);
    r.move_e = p[5];
    r.still_cm = p[6] | (p[7] << 8);
    r.still_e = p[8];
    r.detect_cm = p[9] | (p[10] << 8);
    if (p[0] == 1 && n >= 13) {
        int nm = p[11] + 1, ns = p[12] + 1;
        if (nm <= GATES && ns <= GATES && 13 + nm + ns <= n) {
            r.eng = true;
            r.ngates = nm > ns ? nm : ns;
            memcpy(r.move_g, p + 13, nm);
            memcpy(r.still_g, p + 13 + nm, ns);
            if (13 + nm + ns + 2 <= n - 2) r.light = p[13 + nm + ns];
        }
    }
    portENTER_CRITICAL(&s_mux);
    s_r = r;
    s_tracks = false;
    s_at = esp_timer_get_time();
    portEXIT_CRITICAL(&s_mux);
    s_frames++;
}

static void radar_task(void *arg)
{
    static uint8_t buf[128];
    int n = 0, want = 0;
    bool was_ok = false;
    int64_t asked = 0;
    uint32_t basic = 0;
    bool several = false;
    vTaskDelay(pdMS_TO_TICKS(500));
    for (;;) {
        uint8_t c[64];
        int got = uart_read_bytes(PORT, c, sizeof(c), pdMS_TO_TICKS(100));
        for (int i = 0; i < got; i++) {
            uint8_t b = c[i];
            if (track_byte(b) && !several) { several = true; several_people(); }
            if (n < 4) {                                   // F4 F3 F2 F1
                static const uint8_t H[4] = { 0xF4, 0xF3, 0xF2, 0xF1 };
                if (b == H[n]) buf[n++] = b; else n = (b == 0xF4) ? (buf[0] = b, 1) : 0;
                continue;
            }
            buf[n++] = b;
            if (n == 6) {
                want = 6 + (buf[4] | (buf[5] << 8)) + 4;
                if (want > (int)sizeof(buf)) { n = 0; continue; }
            }
            if (n >= 6 && n == want) {
                if (!memcmp(buf + want - 4, "\xF8\xF7\xF6\xF5", 4)) {
                    on_payload(buf + 6, want - 10);
                    if (buf[6] == 2) basic++; else basic = 0;
                }
                n = 0;
            }
        }
        // An LD2410C sends basic reports until it's asked (and again once it's been powered off). A
        // radar saying nothing at all may be stuck in its configuration: the same words end that.
        int64_t now = esp_timer_get_time();
        if ((basic > 5 || (!radar_ok() && now > 4000000)) && (!asked || now - asked > 30000000)) { engineering_on(); asked = now; basic = 0; }
        bool ok = radar_ok();
        if (ok != was_ok) {
            several = several && ok;                    // another may be plugged in, or this one reset
            if (ok) ESP_LOGI(TAG, "%s reporting", s_tracks ? "LD2450" : "LD2410C");
            else ESP_LOGW(TAG, "no reports from the radar (TX -> GPIO6, RX <- GPIO7, 5 V)");
            was_ok = ok;
            sense_changed();
        }
    }
}

void radar_start(void)
{
    uart_config_t cfg = {
        .baud_rate = BAUD, .data_bits = UART_DATA_8_BITS, .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1, .flow_ctrl = UART_HW_FLOWCTRL_DISABLE, .source_clk = UART_SCLK_DEFAULT,
    };
    if (uart_driver_install(PORT, 1024, 256, 0, NULL, 0) != ESP_OK) return;
    uart_param_config(PORT, &cfg);
    uart_set_pin(PORT, PIN_RADAR_TX, PIN_RADAR_RX, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    xTaskCreate(radar_task, "radar", 3072, NULL, 7, NULL);
}

bool radar_ok(void) { return s_at && esp_timer_get_time() - s_at < 3000000; }

bool radar_present(void)
{
    portENTER_CRITICAL(&s_mux);
    bool on = s_r.state != 0;
    if (s_tracks) { on = false; for (int i = 0; i < PEOPLE; i++) on |= s_who[i].x || s_who[i].y; }
    portEXIT_CRITICAL(&s_mux);
    return radar_ok() && on;
}

// An LD2450's reading: the same words as an LD2410C's for the nearest moving and still person, and
// everyone in "tracker".
static cJSON *people_json(bool ok, const person_t *who)
{
    cJSON *o = cJSON_CreateObject(), *t = cJSON_CreateObject(), *a = cJSON_CreateArray();
    int near[2] = { 0, 0 };                       // still, moving
    for (int i = 0; ok && i < PEOPLE; i++) {
        if (!who[i].x && !who[i].y) continue;
        int cm = (int)lroundf(hypotf(who[i].x, who[i].y) / 10), m = who[i].speed != 0;
        if (cm < 1) cm = 1;
        if (!near[m] || cm < near[m]) near[m] = cm;
        cJSON *p = cJSON_CreateObject();
        cJSON_AddNumberToObject(p, "id", i + 1);
        cJSON_AddNumberToObject(p, "x_cm", lroundf(-who[i].x / 10.0f));
        cJSON_AddNumberToObject(p, "y_cm", lroundf(who[i].y / 10.0f));
        cJSON_AddNumberToObject(p, "cm", cm);
        cJSON_AddNumberToObject(p, "speed_cms", who[i].speed);
        cJSON_AddItemToArray(a, p);
    }
    cJSON_AddBoolToObject(o, "ok", ok);
    cJSON_AddNumberToObject(o, "frames", s_frames);
    if (ok) cJSON_AddStringToObject(o, "state", near[0] && near[1] ? "moving and still" : near[1] ? "moving" : near[0] ? "still" : "nobody");
    cJSON_AddBoolToObject(o, "present", near[0] || near[1]);
    if (near[1]) cJSON_AddNumberToObject(o, "move_cm", near[1]);
    if (near[0]) cJSON_AddNumberToObject(o, "still_cm", near[0]);
    if (near[0] || near[1]) cJSON_AddNumberToObject(o, "detect_cm", !near[0] || (near[1] && near[1] < near[0]) ? near[1] : near[0]);
    cJSON_AddBoolToObject(t, "ok", ok);
    cJSON_AddNumberToObject(t, "frames", s_frames);
    cJSON_AddItemToObject(t, "people", a);
    cJSON_AddItemToObject(o, "tracker", t);
    return o;
}

cJSON *radar_json(void)
{
    person_t who[PEOPLE];
    bool tracks;
    radar_t r;
    portENTER_CRITICAL(&s_mux);
    r = s_r;
    tracks = s_tracks;
    memcpy(who, s_who, sizeof(who));
    portEXIT_CRITICAL(&s_mux);
    if (tracks) return people_json(radar_ok(), who);
    static const char *STATE[] = { "nobody", "moving", "still", "moving and still" };
    cJSON *o = cJSON_CreateObject();
    bool ok = radar_ok();
    cJSON_AddBoolToObject(o, "ok", ok);
    cJSON_AddNumberToObject(o, "frames", s_frames);
    if (!ok) return o;
    cJSON_AddStringToObject(o, "state", STATE[r.state & 3]);
    cJSON_AddBoolToObject(o, "present", r.state != 0);
    if (r.state & 1) { cJSON_AddNumberToObject(o, "move_cm", r.move_cm); cJSON_AddNumberToObject(o, "move_energy", r.move_e); }
    if (r.state & 2) { cJSON_AddNumberToObject(o, "still_cm", r.still_cm); cJSON_AddNumberToObject(o, "still_energy", r.still_e); }
    if (r.state) cJSON_AddNumberToObject(o, "detect_cm", r.detect_cm);
    if (r.eng) {
        int mv[GATES], st[GATES];
        for (int i = 0; i < r.ngates; i++) { mv[i] = r.move_g[i]; st[i] = r.still_g[i]; }
        cJSON_AddItemToObject(o, "move_gates", cJSON_CreateIntArray(mv, r.ngates));
        cJSON_AddItemToObject(o, "still_gates", cJSON_CreateIntArray(st, r.ngates));
        cJSON_AddNumberToObject(o, "gate_cm", 75);
        cJSON_AddNumberToObject(o, "light", r.light);
    }
    return o;
}
