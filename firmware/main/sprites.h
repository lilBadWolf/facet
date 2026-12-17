#pragma once
#include <stdbool.h>
#include "lvgl.h"

// Pre-rendered faces sent from Studio (/storage/faces/<id>/): a full-screen base picture plus,
// for each expression, strips of eye frames (open, half, closed) and mouth frames (closed to
// wide open). The face swaps those two small regions to blink and talk. Any face style the
// web app can draw works, with no drawing code here.
typedef struct { int x, y, w, h; } sprite_rect_t;

bool sprites_load(const char *persona_id);        // false: this persona has no sprites
void sprites_unload(void);
bool sprites_loaded(void);
void sprites_set_expression(const char *name);    // decodes that expression's strips (or neutral's)
const lv_image_dsc_t *sprites_base(void);
const lv_image_dsc_t *sprites_eyes(int frame);    // 0 open, 1 half, 2 closed
const lv_image_dsc_t *sprites_mouth(int frame);   // 0 closed .. sprites_mouth_frames()-1
int sprites_mouth_frames(void);
sprite_rect_t sprites_eyes_rect(void);
sprite_rect_t sprites_mouth_rect(void);
