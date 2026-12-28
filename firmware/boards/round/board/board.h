// Waveshare ESP32-S3-Touch-AMOLED-1.75C: a round 466x466 screen in an aluminium case, no microSD
// slot, and two buttons (PWR, BOOT). Otherwise the 2.16's chips; only a few pins differ.
#pragma once
#include "bsp/esp-bsp.h"

#define BOARD_MODEL     "ESP32-S3-Touch-AMOLED-1.75C"
#define BOARD_SCREEN    "round"
#define BOARD_ROUND     1
#define BOARD_KEY3      GPIO_NUM_NC              // no such button: PWR does its job (pmu.c, main.c)
#define BOARD_TOUCH_FLAGS {.swap_xy = 0, .mirror_x = 1, .mirror_y = 1}   // as bsp_display_start()
