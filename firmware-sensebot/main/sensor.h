// SenseBot: an ESP32-C3 Super Mini sensor station for the house. Shared declarations.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "esp_wifi_types.h"
#include "cJSON.h"

// ---- the wiring ---------------------------------------------------------------------------------
#define PIN_LED       8    // onboard blue LED, lit when low
#define PIN_DHT       3    // DHT22 / AM2302 data
#define PIN_I2C_SDA   4    // VL53L1X (TOF400C) or VL53L7CX
#define PIN_I2C_SCL   5
#define PIN_RADAR_RX  6    // LD2410C or LD2450 TX -> here
#define PIN_RADAR_TX  7    // its RX <- here
#define PIN_GPS_RX    20   // ATGM336H TX -> here (UART0 RX)
#define PIN_GPS_TX    21   // ATGM336H RX <- here (UART0 TX)
#define PIN_PPS       10   // ATGM336H PPS, a pulse each second once it has a fix

#define NAME_MAX_LEN 32
#define DESC_MAX_LEN 80
#define URL_MAX_LEN 120
#define PIN_MIN 4
#define PIN_MAX 8

// ---- net.c: Wi-Fi (several known networks), the device's name, room, mDNS ----------------
void net_start(void);
bool net_connected(void);
esp_err_t net_provision(const char *ssid, const char *pass);   // try it now; keep it if it joins
esp_err_t net_known_add(const char *ssid, const char *pass);
bool net_known_forget(const char *ssid);
int net_scan(wifi_ap_record_t *out, int max);
cJSON *net_wifi_json(void);
void net_ip(char *out, size_t len);                             // "" when offline

const char *dev_name(void);         // "SenseBot 1A2B" until named
void dev_host(char *out, size_t len);   // sensebot-1a2b, or kitchen-sensebot
const char *dev_room(void);
const char *dev_desc(void);
esp_err_t dev_set(const char *name, const char *room, const char *desc);   // NULL: unchanged
const char *dev_pin(void);
esp_err_t dev_set_pin(const char *pin);
bool dev_text_ok(const char *s, size_t max, bool name);
void net_announce(void);            // refresh the mDNS TXT records (caps follow what's working)
bool net_radio_try(void);           // the radio, if Wi-Fi isn't scanning or joining (link.c's channel sweep)
void net_radio_release(void);
void net_radio(bool on);            // Wi-Fi (and ESP-NOW with it) on or off, as soon as it can
bool net_radio_off(void);

// ---- improv.c: Wi-Fi setup over the USB port (the web flasher) ------------------------------
void improv_start(void);

// ---- usb.c: the readings over the USB cable, while a computer asks --------------------------------
void usb_start(void);
void usb_byte(uint8_t c);           // each byte that came in outside an Improv packet's body
void usb_recall(void);
void usb_remember(void);
void usb_release(void);             // the radios on again, until the next MINE
bool usb_owned(void);               // plugged into a piFacet, which has it as its own sensors

// ---- the sensors: each starts its own task and keeps its latest reading ----------------------
void dht_start(void);
bool dht_ok(void);                  // a good reading in the last 5 minutes
bool dht_get(float *c, float *rh, int *age_s);
cJSON *dht_json(void);

void tof_start(void);
bool tof_ok(void);
cJSON *tof_json(void);

void radar_start(void);
bool radar_ok(void);                // frames arriving
bool radar_present(void);           // someone there (moving or still)
cJSON *radar_json(void);

void gps_start(void);
bool gps_ok(void);                  // NMEA arriving
bool gps_fix(void);
bool gps_second(int64_t *at_us, int64_t *utc);   // a new pulse, by esp_timer, and the second it marked
cJSON *gps_json(void);

// ---- report.c: settings, and presence reported to the tool server -----------------------------
typedef struct {
    char tools[URL_MAX_LEN + 1];    // tool server base URL, "" = none
    char facet[NAME_MAX_LEN + 1];   // the Facet this SenseBot belongs to: only it hears (presence, ESP-NOW)
    bool report;                    // tell the tool server when someone comes and goes
    uint8_t quiet_min;              // minutes with nobody on the radar before the room counts as empty
} sense_settings_t;

void report_start(void);
void sense_settings(sense_settings_t *out);
esp_err_t sense_apply(const cJSON *j);   // partial update from the dashboard / API
cJSON *sense_json(void);                 // settings plus the presence state
void sense_caps(char *out, size_t len);  // "climate,presence,distance,location"
void sense_changed(void);                // a sensor came or went: re-announce
cJSON *history_json(void);               // climate over 3 hours, occupied spells

// ---- link.c: ESP-NOW to a Facet board, as a "senses" node ------------------------------------
void link_start(void);
bool link_event(const char *json);       // to the paired face, if it's on our channel; true if sent
bool link_holding(void);                 // offline, and holding the face's channel: Wi-Fi tries less often
void link_forget(void);
bool link_name_is_facet(const char *name);
const char *link_facet_host(void);          // our Facet board's hostname, once looked up ("" until then)
void board_start(void);                     // the board's own sensors, for the dashboard (board.c)
cJSON *board_json(void);                    // its last /api/sensors answer, or NULL
void tools_base(char *out, size_t len);     // the tool server's URL, a .local name looked up   // a face's name (beacon, tool server) is ours
cJSON *link_json(void);

// ---- server.c ---------------------------------------------------------------------------------
void server_start(void);
