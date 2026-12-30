// The readings over the USB cable, for a computer the SenseBot is plugged into (piFacet's
// pieye.py). Only while it's asked: the computer sends "SENSE\n" every few seconds, and the lines
// stop 15 seconds after the last one, so the log and the Wi-Fi setup (improv.c, on the same port)
// have it to themselves otherwise.
//
// A piFacet also sends "MINE\n" each time: these are its own sensors, on its cable. The radios then go
// off (net.c, main.c) and it tells the house what they see. They come back a minute after the last
// one (30 s after a start: it remembers), or at once on "FREE\n" (piFacet's Sensors tab: Wi-Fi on for a while, for its page or an update).
//
//   @<what> <uptime ms> <json> *<crc>\n     crc: CRC-16/CCITT-FALSE of everything from @ to the }
//
//   info      every 5 s: name, room, firmware, ip ("" while off Wi-Fi), caps, owned (the radios are off or
//             going off), report and quiet_min (its settings), occupied (what its radar has told so far)
//   radar     10 a second   distance  10 a second   (as GET /api/radar and /api/distance)
//   climate   every 2 s     gps       every second  (as in GET /api/live)
//   tick      5 a second: {"us" its counter as this left, "asked_us" when the last SENSE came}
//   pps       each GPS pulse whose second is known: {"at_us" by the same counter, "utc" Unix time}.
//             With the ticks, pieye sets the computer's clock by it (pifacet/pulseclock.py)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/usb_serial_jtag.h"
#include "esp_app_desc.h"
#include "esp_timer.h"
#include "nvs.h"
#include "sensor.h"

#define ASKED_US (15 * 1000000LL)
#define OWNED_US (60 * 1000000LL)
#define START_US (30 * 1000000LL)
#define TICK_MS 100

static volatile int64_t s_until;
static int64_t s_asked, s_owned_until;
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static TaskHandle_t s_task;

static uint16_t crc16(const char *p, size_t n)
{
    uint16_t c = 0xffff;
    while (n--) {
        c ^= (uint16_t)((uint8_t)*p++) << 8;
        for (int i = 0; i < 8; i++) c = (c & 0x8000) ? (uint16_t)(c << 1) ^ 0x1021 : (uint16_t)(c << 1);
    }
    return c;
}

// Takes o. One write, so a log line can't land inside it; it starts on a line of its own in case
// a log line was half out. With nobody reading, the line is dropped.
static void send(const char *what, cJSON *o)
{
    char *j = o ? cJSON_PrintUnformatted(o) : NULL;
    cJSON_Delete(o);
    if (!j) return;
    size_t cap = strlen(j) + 48;
    char *line = malloc(cap);
    if (line) {
        int n = snprintf(line, cap, "\n@%s %lld %s", what, (long long)(esp_timer_get_time() / 1000), j);
        n += snprintf(line + n, cap - n, " *%04x\n", crc16(line + 1, n - 1));
        usb_serial_jtag_write_bytes(line, n, pdMS_TO_TICKS(20));
        free(line);
    }
    cJSON_free(j);
}

// Stamped as late as it can be, and sent ahead of the readings: how long it took is what matters.
static void send_tick(void)
{
    char line[96];
    portENTER_CRITICAL(&s_mux);
    int64_t asked = s_asked;
    portEXIT_CRITICAL(&s_mux);
    int64_t now = esp_timer_get_time();
    int n = snprintf(line, sizeof(line), "\n@tick %lld {\"us\":%lld,\"asked_us\":%lld}", (long long)(now / 1000), (long long)now, (long long)asked);
    n += snprintf(line + n, sizeof(line) - n, " *%04x\n", crc16(line + 1, n - 1));
    usb_serial_jtag_write_bytes(line, n, pdMS_TO_TICKS(20));
}

static cJSON *info(void)
{
    char caps[64], ip[16];
    sense_caps(caps, sizeof(caps));
    net_ip(ip, sizeof(ip));
    cJSON *o = cJSON_CreateObject();
    cJSON_AddStringToObject(o, "device", "sensebot");
    cJSON_AddStringToObject(o, "name", dev_name());
    cJSON_AddStringToObject(o, "room", dev_room());
    cJSON_AddStringToObject(o, "firmware", esp_app_get_description()->version);
    cJSON_AddStringToObject(o, "ip", ip);
    cJSON_AddStringToObject(o, "caps", caps);
    cJSON_AddBoolToObject(o, "owned", usb_owned());
    cJSON *s = sense_json();
    for (const char *k[] = { "report", "quiet_min", "occupied" }, **q = k; q < k + 3; q++)
        cJSON_AddItemToObject(o, *q, cJSON_DetachItemFromObject(s, *q));
    cJSON_Delete(s);
    return o;
}

// Whether it was a piFacet's when it last ran: then it starts without Wi-Fi, and gives that one half a
// minute to say so again. Before net_start.
void usb_recall(void)
{
    nvs_handle_t h;
    uint8_t v = 0;
    if (nvs_open("dev", NVS_READONLY, &h) != ESP_OK) return;
    nvs_get_u8(h, "owned", &v);
    nvs_close(h);
    if (v) s_owned_until = esp_timer_get_time() + START_US;
}

// From main's loop: written only when it changes. Wi-Fi on for a while (FREE) changes nothing.
void usb_remember(void)
{
    static int8_t was = -1;
    portENTER_CRITICAL(&s_mux);
    int64_t until = s_owned_until, asked = s_asked;
    portEXIT_CRITICAL(&s_mux);
    int64_t now = esp_timer_get_time();
    int8_t is = until > now && asked ? 1 : until > now || (asked && now - asked < OWNED_US) ? was : 0;
    if (is == was || is < 0) return;
    was = is;
    nvs_handle_t h;
    uint8_t v = 0;
    if (nvs_open("dev", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_get_u8(h, "owned", &v);
    if (v != is) { nvs_set_u8(h, "owned", is); nvs_commit(h); }
    nvs_close(h);
}

void usb_release(void)
{
    portENTER_CRITICAL(&s_mux);
    s_owned_until = 0;
    portEXIT_CRITICAL(&s_mux);
}

bool usb_owned(void)
{
    portENTER_CRITICAL(&s_mux);
    int64_t until = s_owned_until;
    portEXIT_CRITICAL(&s_mux);
    return esp_timer_get_time() < until;
}

static void usb_task(void *arg)
{
    int64_t pulse = 0, utc = 0;
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        TickType_t at = xTaskGetTickCount();
        for (int t = 0; esp_timer_get_time() < s_until; t++) {
            if (t % 2 == 0) send_tick();
            if (gps_second(&pulse, &utc)) {
                cJSON *o = cJSON_CreateObject();
                cJSON_AddNumberToObject(o, "at_us", (double)pulse);
                cJSON_AddNumberToObject(o, "utc", (double)utc);
                send("pps", o);
            }
            if (t % (5000 / TICK_MS) == 0) send("info", info());
            if (radar_ok()) send("radar", radar_json());
            if (tof_ok()) send("distance", tof_json());
            if (t % (2000 / TICK_MS) == 1 && dht_ok()) send("climate", dht_json());
            if (t % (1000 / TICK_MS) == 2 && gps_ok()) send("gps", gps_json());
            vTaskDelayUntil(&at, pdMS_TO_TICKS(TICK_MS));
        }
    }
}

void usb_byte(uint8_t c)
{
    static char line[8];
    static int n;
    if (c != '\n') {
        if (n < (int)sizeof(line) - 1) line[n] = c;
        n++;                                 // too long: not one of ours, whatever it ends in
        return;
    }
    line[n < (int)sizeof(line) ? n : 0] = 0;
    n = 0;
    int64_t now = esp_timer_get_time();
    bool mine = !strcmp(line, "MINE");
    if (mine || !strcmp(line, "FREE")) {
        portENTER_CRITICAL(&s_mux);
        s_owned_until = mine ? now + OWNED_US : 0;
        portEXIT_CRITICAL(&s_mux);
        return;
    }
    size_t l = strlen(line);                 // the first may come after a stray byte
    if (l < 5 || strcmp(line + l - 5, "SENSE")) return;
    portENTER_CRITICAL(&s_mux);
    s_asked = now;
    s_until = now + ASKED_US;
    portEXIT_CRITICAL(&s_mux);
    if (s_task) xTaskNotifyGive(s_task);
}

void usb_start(void) { xTaskCreate(usb_task, "usb", 4096, NULL, 3, &s_task); }
