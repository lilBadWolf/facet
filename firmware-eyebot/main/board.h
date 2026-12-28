// The two boards this firmware runs on:
//   ESP32-CAM (AI-Thinker layout)   a camera, a white flash LED, no sound
//   Waveshare ESP32-S3-CAM-OVxxxx   a camera, two microphones, a speaker, buttons (board_s3.c)
// They're told apart by the chip they're built for.
#pragma once
#include <stdbool.h>
#include "sdkconfig.h"

#if CONFIG_IDF_TARGET_ESP32S3
#define HAS_SOUND 1
#define BOARD_PROJECT "eyebot-s3"    // an update for the other board is refused by this name (facet_ota.h)
#define BOARD_CHIP "ESP32-S3"
#define PIN_XCLK 38
#define PIN_SIOD -1                  // shares the I2C bus board_start() opened
#define PIN_SIOC -1
#define PIN_D7 21
#define PIN_D6 39
#define PIN_D5 40
#define PIN_D4 42
#define PIN_D3 46
#define PIN_D2 48
#define PIN_D1 47
#define PIN_D0 45
#define PIN_VSYNC 17
#define PIN_HREF 18
#define PIN_PCLK 41
#define BOARD_I2C_PORT 0
#else
#define HAS_SOUND 0
#define BOARD_PROJECT "eyebot"
#define BOARD_CHIP "ESP32"
#define PIN_XCLK 0
#define PIN_SIOD 26
#define PIN_SIOC 27
#define PIN_D7 35
#define PIN_D6 34
#define PIN_D5 39
#define PIN_D4 36
#define PIN_D3 21
#define PIN_D2 19
#define PIN_D1 18
#define PIN_D0 5
#define PIN_VSYNC 25
#define PIN_HREF 23
#define PIN_PCLK 22
#define PIN_FLASH 4                  // the white LED (LEDC timer 1; the camera's clock has timer 0)
#define BOARD_I2C_PORT -1
#endif

void board_start(void);              // before the camera
void board_cam_power(bool on);
void board_led(bool on);             // the small status light
#if HAS_SOUND
#include "driver/i2c_master.h"
i2c_master_bus_handle_t board_i2c(void);
void board_amp(bool on);             // the speaker's amplifier
bool board_talk_key(void);           // BOOT held
bool board_pwr_key(void);            // PWR held
void board_off(void);                // lets go of the battery (on USB it stays on)
#endif
