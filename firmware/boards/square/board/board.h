// Waveshare ESP32-S3-Touch-AMOLED-2.16: 480x480, square with rounded corners, a microSD slot,
// and three buttons (PWR, BOOT, Key3).
#pragma once
#include "bsp/esp-bsp.h"

#define BOARD_MODEL     "ESP32-S3-Touch-AMOLED-2.16"
#define BOARD_SCREEN    "square"
#define BOARD_ROUND     0
#define BOARD_KEY3      GPIO_NUM_18              // active low (10k pull-up on board)
#define BOARD_TOUCH_FLAGS {.swap_xy = 1, .mirror_x = 0, .mirror_y = 1}   // as bsp_display_start()
