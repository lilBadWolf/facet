#pragma once
#include "esp_err.h"
#include "cJSON.h"

// QMI8658 6-axis IMU on the board's shared I2C bus: tilt, turning, its temperature.
esp_err_t imu_init(void);
cJSON *imu_json(void);   // NULL when there's no IMU
#include <stdbool.h>
bool imu_gravity(float g[3]);   // the accelerometer now, in g (board axes); false without an IMU
