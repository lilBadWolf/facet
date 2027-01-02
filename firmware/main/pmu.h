#pragma once
#include <stdbool.h>
#include "esp_err.h"

// Configure the AXP2101 before anything power-hungry starts; logs the last power-off reason.
esp_err_t pmu_init(void);

#include "cJSON.h"
// Battery and power now: {battery, percent, charging, usb, battery_mv, usb_mv, system_mv, temperature_c}.
cJSON *pmu_json(void);

// The PWR button, where it does Key3's job (a board without one): is it held now? Held 10 s, the chip
// itself switches the board off.
void pmu_key_init(void);
bool pmu_key_down(void);

#define PMU_LOW 15           // percent: time to charge it
typedef struct { bool fitted, usb, charging; int percent; } pmu_state_t;   // percent: -1 not known (yet)
pmu_state_t pmu_state(void); // the battery now; fitted is false when there's none (or no answer)
bool pmu_on_battery(void);   // running from the battery: one is fitted and there's no USB power
void pmu_off(void);          // everything off (under 40 uA): the PWR button or plugging in USB starts it again
