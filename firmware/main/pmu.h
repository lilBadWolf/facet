#pragma once
#include "esp_err.h"

// Configure the AXP2101 before anything power-hungry starts; logs the last power-off reason.
esp_err_t pmu_init(void);

#include "cJSON.h"
// Battery and power now: {battery, percent, charging, usb, battery_mv, usb_mv, system_mv, temperature_c}.
cJSON *pmu_json(void);
