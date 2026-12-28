#pragma once
// A round screen's face, kept level at any angle (round.c). Only on boards with one (BOARD_ROUND).
#include <stdbool.h>
#include "esp_err.h"
#include "esp_lcd_panel_io.h"
#include "esp_lcd_panel_ops.h"
#include "lvgl.h"

esp_err_t round_init(lv_display_t *disp, esp_lcd_panel_handle_t panel, esp_lcd_panel_io_handle_t io);
void round_want(float deg);      // how far clockwise the face should be turned; any task
void round_step(float dt);       // follows it; from LVGL's task, every frame
float round_deg(void);           // how far it's turned now, 0..360
