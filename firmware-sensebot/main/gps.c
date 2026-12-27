// ATGM336H GPS on UART0 (its TX -> GPIO20, its RX <- GPIO21), 9600 baud NMEA, and its PPS pulse
// on GPIO10 (rising edge, once a second with a fix). Kept from the sentences:
//   RMC  time, date, fix, position, speed      GGA  fix quality, satellites used, HDOP, altitude
//   GSA  which satellites the fix uses         GSV  every satellite in view: elevation, azimuth, SNR
//   TXT  the module's notes ("ANTENNA OK")
// The house doesn't move, so a steady fix (a minute of good readings, averaged) is saved, and the
// place is still known when the sky isn't. The clock is set from a valid RMC.
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "driver/uart.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "nvs.h"
#include "esp_http_client.h"
#include "sensor.h"

static const char *TAG = "gps";
#define PORT UART_NUM_0
#define MAX_SATS 48
#define AVERAGE_N 60

typedef struct { char sys; uint16_t prn; int8_t el; int16_t az; int8_t snr; } sat_t;

static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static int64_t s_nmea_at;           // last good sentence
static uint32_t s_sentences, s_bad;
// fix
static bool s_valid;                // RMC status A
static int s_quality, s_used;       // GGA
static float s_hdop = NAN, s_alt = NAN, s_speed_kn = NAN;
static double s_lat = NAN, s_lon = NAN;
static char s_utc[48];              // "2026-12-22T21:15:03Z"
static int64_t s_fix_at;
static char s_antenna[24];
// satellites in view: one list per system (GP GPS, BD/GB BeiDou, GL GLONASS, GA Galileo, GQ QZSS)
static sat_t s_sats[MAX_SATS];
static int s_nsats;
static sat_t s_build[MAX_SATS];
static int s_nbuild;
static char s_build_sys;
static uint16_t s_used_prn[24];
static int s_nused_prn, s_nused_next;
static uint16_t s_used_next[24];
// saved place
static double s_saved_lat = NAN, s_saved_lon = NAN, s_sum_lat, s_sum_lon;
static int s_nsum;
// PPS
static volatile int64_t s_pps_at, s_pps_prev;
static volatile uint32_t s_pps_count;
static bool s_clock_set;
// the last pulse whose second is known: the RMC that follows a pulse says which second it was
static int64_t s_sec_at, s_sec_utc;

static void IRAM_ATTR on_pps(void *arg)
{
    int64_t t = esp_timer_get_time();
    s_pps_prev = s_pps_at;
    s_pps_at = t;
    s_pps_count++;
}

static double nmea_deg(const char *v, const char *hemi)
{
    if (!*v || !*hemi) return NAN;
    double x = atof(v);
    int d = (int)(x / 100);
    double deg = d + (x - d * 100) / 60.0;
    return (*hemi == 'S' || *hemi == 'W') ? -deg : deg;
}

static char sys_of(const char *talker)
{
    if (!strncmp(talker, "GP", 2)) return 'G';
    if (!strncmp(talker, "BD", 2) || !strncmp(talker, "GB", 2)) return 'B';
    if (!strncmp(talker, "GL", 2)) return 'R';
    if (!strncmp(talker, "GA", 2)) return 'E';
    if (!strncmp(talker, "GQ", 2)) return 'J';
    return 'N';
}

static double dist_m(double la1, double lo1, double la2, double lo2)
{
    double r = M_PI / 180, x = (lo2 - lo1) * r * cos((la1 + la2) / 2 * r), y = (la2 - la1) * r;
    return sqrt(x * x + y * y) * 6371000;
}

// ---- the town: asked of the tool server once for the saved place (GET /town: GeoNames, offline),
// kept in NVS with the spot it was for; again only if the saved place moves more than 2 km.
// "Town, ST" in the US, else "Town, Region", the same names piFacet gets.
static char s_town[64];
static double s_town_lat = NAN, s_town_lon = NAN;
static volatile bool s_town_due;
static char s_town_err[48];        // why the last lookup failed, for /api/location

static bool look_up_town(double lat, double lon, char *out, size_t n)
{
    char base[160], url[224];
    tools_base(base, sizeof(base));
    if (!base[0]) { snprintf(s_town_err, sizeof(s_town_err), "no tool server set"); return false; }
    snprintf(url, sizeof(url), "%s/town?lat=%.4f&lon=%.4f", base, lat, lon);
    esp_http_client_config_t cfg = { .url = url, .timeout_ms = 20000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) return false;
    char buf[256];
    int len = -1;
    esp_err_t e = esp_http_client_open(h, 0);
    if (e != ESP_OK) snprintf(s_town_err, sizeof(s_town_err), "tool server: %s", esp_err_to_name(e));
    else if (esp_http_client_fetch_headers(h) < 0) snprintf(s_town_err, sizeof(s_town_err), "tool server: no answer");
    else if (esp_http_client_get_status_code(h) != 200) snprintf(s_town_err, sizeof(s_town_err), "tool server: HTTP %d", esp_http_client_get_status_code(h));
    else len = esp_http_client_read_response(h, buf, sizeof(buf) - 1);
    esp_http_client_cleanup(h);
    if (len <= 0) return false;
    buf[len] = 0;
    cJSON *j = cJSON_Parse(buf);
    const char *place = cJSON_GetStringValue(cJSON_GetObjectItem(j, "place"));
    bool ok = place && *place;
    if (ok) { strlcpy(out, place, n); s_town_err[0] = 0; }
    else snprintf(s_town_err, sizeof(s_town_err), "no town near here");
    cJSON_Delete(j);
    return ok;
}

static void town_task(void *arg)
{
    for (;;) {
        if (s_town_due && net_connected() && !isnan(s_saved_lat)) {
            double lat = s_saved_lat, lon = s_saved_lon;
            char town[64];
            if (look_up_town(lat, lon, town, sizeof(town))) {
                nvs_handle_t h;
                if (nvs_open("gps", NVS_READWRITE, &h) == ESP_OK) {
                    nvs_set_str(h, "town", town);
                    nvs_set_i64(h, "tlat", (int64_t)llround(lat * 1e7));
                    nvs_set_i64(h, "tlon", (int64_t)llround(lon * 1e7));
                    nvs_commit(h);
                    nvs_close(h);
                }
                strlcpy(s_town, town, sizeof(s_town));
                s_town_lat = lat; s_town_lon = lon; s_town_due = false;
                ESP_LOGI(TAG, "town found for the saved place");
            } else {
                ESP_LOGW(TAG, "couldn't look up the town; again in a minute");
                vTaskDelay(pdMS_TO_TICKS(60000));
                continue;
            }
        }
        vTaskDelay(pdMS_TO_TICKS(15000));
    }
}

// The town wants (re)looking up when there's a saved place and none for it (or 2 km off).
static void check_town(void)
{
    if (isnan(s_saved_lat)) return;
    if (!s_town[0] || isnan(s_town_lat) || dist_m(s_saved_lat, s_saved_lon, s_town_lat, s_town_lon) > 2000) s_town_due = true;
}

static void save_place(double lat, double lon)
{
    nvs_handle_t h;
    if (nvs_open("gps", NVS_READWRITE, &h) != ESP_OK) return;
    nvs_set_i64(h, "lat", (int64_t)llround(lat * 1e7));
    nvs_set_i64(h, "lon", (int64_t)llround(lon * 1e7));
    nvs_commit(h);
    nvs_close(h);
    s_saved_lat = lat; s_saved_lon = lon;
    ESP_LOGI(TAG, "saved the place (good fix, averaged)");
    check_town();
}

static void load_place(void)
{
    nvs_handle_t h;
    int64_t a, b;
    if (nvs_open("gps", NVS_READONLY, &h) != ESP_OK) return;
    if (nvs_get_i64(h, "lat", &a) == ESP_OK && nvs_get_i64(h, "lon", &b) == ESP_OK) { s_saved_lat = a / 1e7; s_saved_lon = b / 1e7; }
    size_t tl = sizeof(s_town);
    if (nvs_get_str(h, "town", s_town, &tl) != ESP_OK) s_town[0] = 0;
    if (nvs_get_i64(h, "tlat", &a) == ESP_OK && nvs_get_i64(h, "tlon", &b) == ESP_OK) { s_town_lat = a / 1e7; s_town_lon = b / 1e7; }
    nvs_close(h);
    check_town();
}

// Returns the second it says (Unix time), 0 when it isn't a time.
static int64_t set_clock(const char *hms, const char *dmy)
{
    if (strlen(hms) < 6 || strlen(dmy) != 6) return 0;
    struct tm t = {0};
    t.tm_hour = (hms[0] - '0') * 10 + hms[1] - '0';
    t.tm_min = (hms[2] - '0') * 10 + hms[3] - '0';
    t.tm_sec = (hms[4] - '0') * 10 + hms[5] - '0';
    t.tm_mday = (dmy[0] - '0') * 10 + dmy[1] - '0';
    t.tm_mon = (dmy[2] - '0') * 10 + dmy[3] - '0' - 1;
    t.tm_year = 100 + (dmy[4] - '0') * 10 + dmy[5] - '0';
    if (t.tm_year < 124) return 0;     // the module's made-up date before it has the almanac
    snprintf(s_utc, sizeof(s_utc), "%04d-%02d-%02dT%02d:%02d:%02dZ", t.tm_year + 1900, t.tm_mon + 1, t.tm_mday, t.tm_hour, t.tm_min, t.tm_sec);
    static int64_t last;
    int64_t now = esp_timer_get_time();
    if (!s_clock_set) { setenv("TZ", "UTC0", 1); tzset(); }
    time_t sec = mktime(&t);
    if (!s_clock_set || now - last > 3600000000LL) {
        struct timeval tv = { .tv_sec = sec };
        settimeofday(&tv, NULL);
        if (!s_clock_set) ESP_LOGI(TAG, "clock set from GPS: %s", s_utc);
        s_clock_set = true;
        last = now;
    }
    // a fraction that isn't zero: not the second the pulse marked
    return strspn(hms + 6, ".0") == strlen(hms + 6) ? sec : 0;
}

static void sentence(char *s)
{
    // s = "GNRMC,....", checksum already verified and cut off
    char *f[24];
    int n = 0;
    for (char *p = s; n < 24; ) {
        f[n++] = p;
        char *c = strchr(p, ',');
        if (!c) break;
        *c = 0;
        p = c + 1;
    }
    if (strlen(f[0]) != 5) return;
    const char *type = f[0] + 2;
    portENTER_CRITICAL(&s_mux);
    if (!strcmp(type, "RMC") && n >= 10) {
        s_valid = f[2][0] == 'A';
        if (s_valid) {
            s_lat = nmea_deg(f[3], f[4]);
            s_lon = nmea_deg(f[5], f[6]);
            s_speed_kn = *f[7] ? atof(f[7]) : NAN;
            s_fix_at = esp_timer_get_time();
        }
        // a new second: the GSA lists gathered since are this fix's
        memcpy(s_used_prn, s_used_next, sizeof(s_used_prn));
        s_nused_prn = s_nused_next;
        s_nused_next = 0;
        portEXIT_CRITICAL(&s_mux);
        int64_t sec = set_clock(f[1], f[9]), now = esp_timer_get_time();
        portENTER_CRITICAL(&s_mux);
        if (sec && s_valid && s_pps_at && now - s_pps_at < 950000) { s_sec_at = s_pps_at; s_sec_utc = sec; }
        portEXIT_CRITICAL(&s_mux);
        if (s_valid && s_quality > 0 && s_used >= 5 && s_hdop < 2.5f) {
            s_sum_lat += s_lat; s_sum_lon += s_lon;
            if (++s_nsum >= AVERAGE_N) {
                double la = s_sum_lat / s_nsum, lo = s_sum_lon / s_nsum;
                if (isnan(s_saved_lat) || dist_m(la, lo, s_saved_lat, s_saved_lon) > 50) save_place(la, lo);
                s_nsum = 0; s_sum_lat = s_sum_lon = 0;
            }
        } else {
            s_nsum = 0; s_sum_lat = s_sum_lon = 0;
        }
        return;
    }
    if (!strcmp(type, "GGA") && n >= 10) {
        s_quality = atoi(f[6]);
        s_used = atoi(f[7]);
        s_hdop = *f[8] ? atof(f[8]) : NAN;
        s_alt = *f[9] ? atof(f[9]) : NAN;
    } else if (!strcmp(type, "GSA") && n >= 15) {
        for (int i = 3; i < 15 && s_nused_next < 24; i++) if (*f[i]) s_used_next[s_nused_next++] = atoi(f[i]);
    } else if (!strcmp(type, "GSV") && n >= 4) {
        int total = atoi(f[1]), num = atoi(f[2]);
        char sys = sys_of(f[0]);
        if (num == 1) { s_nbuild = 0; s_build_sys = sys; }
        if (sys == s_build_sys) {
            // 4 fields a satellite (PRN, elevation, azimuth, SNR); NMEA 4.1 adds a signal id at the end
            for (int i = 4; i + 3 < n && s_nbuild < MAX_SATS; i += 4) {
                if (!*f[i]) continue;
                s_build[s_nbuild++] = (sat_t){ sys, (uint16_t)atoi(f[i]), (int8_t)atoi(f[i + 1]),
                    (int16_t)atoi(f[i + 2]), (int8_t)(*f[i + 3] ? atoi(f[i + 3]) : -1) };
            }
            if (num == total) {
                // replace this system's satellites with the new list
                int k = 0;
                for (int i = 0; i < s_nsats; i++) if (s_sats[i].sys != sys) s_sats[k++] = s_sats[i];
                for (int i = 0; i < s_nbuild && k < MAX_SATS; i++) s_sats[k++] = s_build[i];
                s_nsats = k;
            }
        }
    } else if (!strcmp(type, "TXT") && n >= 5) {
        if (strstr(f[4], "ANTENNA")) strlcpy(s_antenna, f[4], sizeof(s_antenna));
    }
    portEXIT_CRITICAL(&s_mux);
}

static int hexv(char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }

static void gps_task(void *arg)
{
    static char line[100];
    int n = 0;
    bool was_ok = false, was_fix = false;
    for (;;) {
        uint8_t c[64];
        int got = uart_read_bytes(PORT, c, sizeof(c), pdMS_TO_TICKS(200));
        for (int i = 0; i < got; i++) {
            char ch = c[i];
            if (ch == '$') { n = 0; line[n++] = ch; continue; }
            if (!n) continue;
            if (ch == '\r' || ch == '\n') {
                line[n] = 0;
                char *star = strrchr(line, '*');
                if (star && star - line > 6 && hexv(star[1]) >= 0 && hexv(star[2]) >= 0) {
                    uint8_t sum = 0;
                    for (char *p = line + 1; p < star; p++) sum ^= (uint8_t)*p;
                    if (sum == (hexv(star[1]) << 4 | hexv(star[2]))) {
                        *star = 0;
                        s_sentences++;
                        s_nmea_at = esp_timer_get_time();
                        sentence(line + 1);
                    } else s_bad++;
                }
                n = 0;
                continue;
            }
            if (n < (int)sizeof(line) - 1) line[n++] = ch; else n = 0;
        }
        bool ok = gps_ok(), fix = gps_fix();
        if (ok != was_ok) {
            if (ok) ESP_LOGI(TAG, "NMEA from the ATGM336H");
            else ESP_LOGW(TAG, "nothing from the GPS (TX -> GPIO20, 5 V)");
            was_ok = ok;
            sense_changed();
        }
        if (fix != was_fix) {
            if (fix) ESP_LOGI(TAG, "fix: %d satellites", s_used); else ESP_LOGI(TAG, "lost the fix");
            was_fix = fix;
        }
    }
}

void gps_start(void)
{
    load_place();
    uart_config_t cfg = {
        .baud_rate = 9600, .data_bits = UART_DATA_8_BITS, .parity = UART_PARITY_DISABLE,
        .stop_bits = UART_STOP_BITS_1, .flow_ctrl = UART_HW_FLOWCTRL_DISABLE, .source_clk = UART_SCLK_DEFAULT,
    };
    if (uart_driver_install(PORT, 2048, 0, 0, NULL, 0) != ESP_OK) return;
    uart_param_config(PORT, &cfg);
    uart_set_pin(PORT, PIN_GPS_TX, PIN_GPS_RX, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE);
    gpio_config_t io = { .pin_bit_mask = 1ULL << PIN_PPS, .mode = GPIO_MODE_INPUT, .intr_type = GPIO_INTR_POSEDGE };
    gpio_config(&io);
    esp_err_t e = gpio_install_isr_service(0);
    if (e == ESP_OK || e == ESP_ERR_INVALID_STATE) gpio_isr_handler_add(PIN_PPS, on_pps, NULL);
    xTaskCreate(gps_task, "gps", 3584, NULL, 6, NULL);
    xTaskCreate(town_task, "town", 6144, NULL, 3, NULL);
}

// The last pulse whose second is known: false when there's none, or it's this one again.
bool gps_second(int64_t *at_us, int64_t *utc)
{
    portENTER_CRITICAL(&s_mux);
    int64_t at = s_sec_at, sec = s_sec_utc;
    portEXIT_CRITICAL(&s_mux);
    if (!at || at == *at_us) return false;
    *at_us = at;
    *utc = sec;
    return true;
}

bool gps_ok(void) { return s_nmea_at && esp_timer_get_time() - s_nmea_at < 5000000; }
bool gps_fix(void) { return gps_ok() && s_valid && s_fix_at && esp_timer_get_time() - s_fix_at < 5000000; }

static cJSON *place(double lat, double lon)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddNumberToObject(o, "lat", round(lat * 1e6) / 1e6);
    cJSON_AddNumberToObject(o, "lon", round(lon * 1e6) / 1e6);
    return o;
}

cJSON *gps_json(void)
{
    cJSON *o = cJSON_CreateObject();
    int64_t now = esp_timer_get_time();
    bool ok = gps_ok(), fix = gps_fix();
    cJSON_AddBoolToObject(o, "ok", ok);
    cJSON_AddBoolToObject(o, "fix", fix);
    portENTER_CRITICAL(&s_mux);
    double lat = s_lat, lon = s_lon;
    float hdop = s_hdop, alt = s_alt, kn = s_speed_kn;
    int used = s_used, nsats = s_nsats;
    sat_t sats[MAX_SATS];
    memcpy(sats, s_sats, sizeof(sats));
    uint16_t up[24];
    int nup = s_nused_prn;
    memcpy(up, s_used_prn, sizeof(up));
    portEXIT_CRITICAL(&s_mux);
    if (fix) {
        cJSON_AddItemToObject(o, "here", place(lat, lon));
        if (!isnan(alt)) cJSON_AddNumberToObject(o, "alt_m", round(alt * 10) / 10);
        if (!isnan(kn)) cJSON_AddNumberToObject(o, "speed_kmh", round(kn * 1.852 * 10) / 10);
    }
    if (!isnan(s_saved_lat)) cJSON_AddItemToObject(o, "saved", place(s_saved_lat, s_saved_lon));
    if (s_town[0]) cJSON_AddStringToObject(o, "place", s_town);
    else if (s_town_err[0]) cJSON_AddStringToObject(o, "town_error", s_town_err);
    cJSON_AddNumberToObject(o, "used", fix ? used : 0);
    if (fix && !isnan(hdop)) cJSON_AddNumberToObject(o, "hdop", hdop);
    if (s_utc[0]) cJSON_AddStringToObject(o, "utc", s_utc);
    cJSON_AddStringToObject(o, "antenna", s_antenna);
    cJSON_AddNumberToObject(o, "sentences", s_sentences);
    cJSON_AddNumberToObject(o, "bad", s_bad);
    cJSON *list = cJSON_AddArrayToObject(o, "sats");
    for (int i = 0; ok && i < nsats; i++) {
        cJSON *s = cJSON_CreateObject();
        char id[8];
        snprintf(id, sizeof(id), "%c%u", sats[i].sys, sats[i].prn);
        cJSON_AddStringToObject(s, "id", id);
        cJSON_AddNumberToObject(s, "el", sats[i].el);
        cJSON_AddNumberToObject(s, "az", sats[i].az);
        if (sats[i].snr >= 0) cJSON_AddNumberToObject(s, "snr", sats[i].snr);
        bool u = false;
        for (int k = 0; k < nup && !u; k++) u = up[k] == sats[i].prn;
        if (u && fix) cJSON_AddBoolToObject(s, "used", true);
        cJSON_AddItemToArray(list, s);
    }
    cJSON *pps = cJSON_AddObjectToObject(o, "pps");
    int64_t at = s_pps_at, prev = s_pps_prev;
    cJSON_AddNumberToObject(pps, "count", s_pps_count);
    cJSON_AddBoolToObject(pps, "pulsing", at && now - at < 2500000);
    cJSON_AddNumberToObject(pps, "ms_ago", at ? (double)((now - at) / 1000) : -1);
    if (at && prev && now - at < 2500000) cJSON_AddNumberToObject(pps, "period_us", (double)(at - prev));
    return o;
}
