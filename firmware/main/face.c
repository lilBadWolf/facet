// Device face. Two ways to draw it, driven by the same springs and logic as web/face.js:
//  - sprites (sprites.c): the persona's face pre-rendered by Studio, so it looks exactly like
//    the app; blinking and talking swap small eye and mouth frames over a base picture.
//  - procedural (v0): cheap LVGL primitives, for personas that have no sprites on the device.
//
// Public setters only stash values; a 60 Hz LVGL timer (which runs with the display lock
// held) applies them. So they are safe to call from any task or LVGL event callback.
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "lvgl.h"
#include "lvgl_private.h"   // the display's flush_cb and draw buffers, to turn what it sends
#include "esp_heap_caps.h"
#include "board.h"
#include "bsp/display.h"
#include "bsp/touch.h"
#include "facet.h"
#include "round.h"
#include "stuck.h"
#include "sprites.h"
#include "storage.h"
#include "imu.h"
#include "pmu.h"
#include "nomad.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/idf_additions.h"

static const char *TAG = "face";

void ui_ptt(bool down);          // main.c
void ui_next_persona(int dir);   // main.c

// The face is laid out on 480x480. A round 466x466 screen shows the middle of it: the corners and a
// 7 px rim are cut off, so what must be seen whole is kept nearer the middle there (BOARD_ROUND).
#define W 480
#define H 480
#define OFF_X ((BSP_LCD_H_RES - W) / 2)
#define OFF_Y ((BSP_LCD_V_RES - H) / 2)

typedef struct { float x, v, target, k, zeta; } spring_t;
static float spring_step(spring_t *s, float dt)
{
    float c = 2.f * sqrtf(s->k) * s->zeta;
    s->v += (s->k * (s->target - s->x) - c * s->v) * dt;
    s->x += s->v * dt;
    return s->x;
}
#define SPRING(v, k, z) { v, 0, v, k, z }

enum { EYE_L, EYE_R, LOOK_X, LOOK_Y, BROW_Y, BROW_TILT, SMILE, MOUTH_OPEN, MOUTH_W, SQUINT, BOB, SCALE, SLIDE, NP };
static spring_t P[NP] = {
    [EYE_L] = SPRING(1, 900, .8f), [EYE_R] = SPRING(1, 900, .8f),
    [LOOK_X] = SPRING(0, 260, .75f), [LOOK_Y] = SPRING(0, 260, .75f),
    [BROW_Y] = SPRING(0, 160, .65f), [BROW_TILT] = SPRING(0, 160, .7f),
    [SMILE] = SPRING(.1f, 120, .7f), [MOUTH_OPEN] = SPRING(0, 520, .55f), [MOUTH_W] = SPRING(1, 200, .7f),
    [SQUINT] = SPRING(0, 160, .8f), [BOB] = SPRING(0, 60, .7f), [SCALE] = SPRING(1, 90, .62f),
    [SLIDE] = SPRING(0, 170, .95f),   // horizontal swipe offset (px) on persona change
};

typedef struct { const char *name; float brow_y, brow_tilt, smile, mouth_w, squint; } expr_t;
static const expr_t EXPRS[] = {
    {"neutral", 0, 0, .1f, 1, 0},       {"happy", .25f, 0, .9f, 1.1f, 0},
    {"angry", -.4f, 1, -.5f, .85f, .45f}, {"smug", 0, 0, .45f, 1, .3f},
    {"thinking", .1f, 0, -.05f, .6f, 0}, {"surprised", .9f, 0, 0, .7f, 0},
    {"sad", .15f, -.9f, -.6f, 1, .15f},  {"wink", 0, 0, .6f, 1, 0},
};

typedef struct { int eye_x, eye_y, eye_w, eye_h, radius, mouth_y, mouth_w; } rig_t;
static rig_t rig_for(const char *name)
{
    if (!strcmp(name, "cowpoke")) return (rig_t){88, 215, 72, 78, LV_RADIUS_CIRCLE, 340, 170};
    if (!strcmp(name, "starlet")) return (rig_t){90, 210, 96, 58, 29, 345, 110};
    if (!strcmp(name, "grinner")) return (rig_t){85, 200, 64, 64, LV_RADIUS_CIRCLE, 330, 230};
    if (!strcmp(name, "executive")) return (rig_t){92, 205, 92, 66, 12, 345, 120};
    return (rig_t){86, 212, 76, 104, 26, 338, 118};   // facet (also: image, or an unknown style)
}

static lv_obj_t *s_eye[2], *s_brow[2], *s_mouth_line, *s_mouth_open, *s_caption, *s_edge[4], *s_dots[3];
static lv_obj_t *s_img_base, *s_img_eyes, *s_img_mouth;   // sprite mode
static lv_obj_t *s_zzz[3];                                // asleep: z's out of the mouth
static float s_mouth_x = W / 2, s_mouth_y = 340;          // the mouth on screen, as last drawn

// Asleep: the face sleeps (eyes shut, slow deep breaths, z's) on a dimmed screen, and drifts
// slowly so an AMOLED never holds one picture in one place all night.
#define BREATH_S 5.5f
static bool s_asleep;
static bool s_sprite;
// GIF face (a persona's face.rig "gif"): one GIF at a time from /storage/gifs, by slot, like
// web/gifs.js gifSlot. Studio sends them at most 240 px; shown scaled up to fill the face.
static lv_obj_t *s_gif;
static bool s_gifmode;
static const char *s_gif_slot;
static char s_gif_path[96];
static char s_rest[16];                                    // the persona's resting mood
static const char *s_sprite_expr;                          // expression the sprites show
static int s_eye_frame = -1, s_mouth_frame = -1;
static lv_point_precise_t s_brow_pts[2][3], s_mouth_pts[9];
static rig_t s_rig;
static lv_color_t s_primary, s_bg;

static volatile face_state_t s_state = ST_OFFLINE, s_state_pending = ST_OFFLINE;
static const persona_t *volatile s_persona_pending;
static volatile bool s_awake_pending = true;
static volatile int s_lit;            // what the screen was last set to
static volatile bool s_bright_dirty = true;   // apply dev_brightness() on the next frame
static volatile bool s_settled;               // face_settled(): shown, lit, still
static const expr_t *s_expr = &EXPRS[0];
static const char *volatile s_expr_pending;
static char s_caption_pending[160];
static volatile bool s_caption_dirty;

// A picture over the face (face_show_picture), just the picture: RGB565 pixels from the tool server's /picture,
// handed over from the brain task and put up by the LVGL timer; a tap or its time closes it.
static lv_obj_t *s_pic, *s_pic_img, *s_pic_gif, *s_pic_via;   // s_pic_via: "via GIPHY" on a GIF (their terms)
static char s_pic_gif_new[64], s_pic_gif_path[64];   // a GIF to show (face_show_gif), and the one showing
static lv_image_dsc_t s_pic_dsc;
static uint16_t *s_pic_px;                        // shown (owned here)
static portMUX_TYPE s_pic_mux = portMUX_INITIALIZER_UNLOCKED;
static uint16_t *s_pic_new;                       // waiting to be shown
static int s_pic_w, s_pic_h, s_pic_ms;
static volatile bool s_pic_hide;
static int64_t s_pic_until;                       // when it closes by itself (us)
static void picture_update(void);
static float s_t, s_expr_until, s_next_blink = 1.5f, s_blink = -1, s_next_saccade = 1, s_wink_until;
static float breath(void) { return sinf(s_t * 6.2832f / BREATH_S); }   // -1 out .. 1 in
// On a round screen a face that fills it looks off centre as soon as it drifts: just enough to move the edges.
#define DRIFT_X (BOARD_ROUND ? 3.f : 26.f)
#define DRIFT_Y (BOARD_ROUND ? 3.f : 20.f)
static float drift_x(void) { return s_asleep ? DRIFT_X * sinf(s_t * .031f) : 0; }
static float drift_y(void) { return s_asleep ? DRIFT_Y * sinf(s_t * .023f + 1.f) : 0; }

static float frand(float a, float b) { return a + (esp_random() / (float)UINT32_MAX) * (b - a); }

static lv_color_t parse_color(const cJSON *pal, const char *key, uint32_t dflt)
{
    const cJSON *v = cJSON_GetObjectItem(pal, key);
    return cJSON_IsString(v) && v->valuestring[0] == '#' ? lv_color_hex(strtoul(v->valuestring + 1, NULL, 16)) : lv_color_hex(dflt);
}

static const persona_t *s_cur;
#define FADE_OUT 1.2f  // seconds: a fade's way down, then up (about the pace of the sleep breathing)
#define FADE_IN 2.4f
static volatile int s_swipe_dir;   // set by a finger swipe; 0 = derive from list order

static int pack_index(const persona_t *p)
{
    for (int i = 0; i < pack_count(); i++) if (pack_get(i) == p) return i;
    return 0;
}

static void set_sprite_mode(bool on)
{
    s_sprite = on;
    s_sprite_expr = NULL;
    s_eye_frame = s_mouth_frame = -1;
    for (int i = 0; i < 2; i++) { lv_obj_set_hidden(s_eye[i], on); lv_obj_set_hidden(s_brow[i], on); }
    lv_obj_set_hidden(s_mouth_line, on);
    if (on) lv_obj_set_hidden(s_mouth_open, true);
    lv_obj_set_hidden(s_img_base, !on);
    lv_obj_set_hidden(s_img_eyes, !on);
    lv_obj_set_hidden(s_img_mouth, !on);
    if (!on) return;
    lv_image_set_src(s_img_base, sprites_base());
    sprite_rect_t e = sprites_eyes_rect(), m = sprites_mouth_rect();
    lv_obj_set_size(s_img_eyes, e.w, e.h);
    lv_obj_set_size(s_img_mouth, m.w, m.h);
}

// GIF mode on (the persona's face is GIFs) or off. The drawn face and sprites hide under it.
static void set_gif_mode(bool on)
{
    s_gifmode = on;
    s_gif_slot = NULL;
    if (on) {
        set_sprite_mode(false);
        for (int i = 0; i < 2; i++) { lv_obj_set_hidden(s_eye[i], true); lv_obj_set_hidden(s_brow[i], true); }
        lv_obj_set_hidden(s_mouth_line, true);
        lv_obj_set_hidden(s_mouth_open, true);
    } else if (lv_gif_is_loaded(s_gif)) lv_gif_pause(s_gif);
    lv_obj_set_hidden(s_gif, !on);
}

static bool gif_has(const cJSON *gifs, const char *slot) { return cJSON_GetArraySize(cJSON_GetObjectItem(gifs, slot)) > 0; }

// Which GIF slot for what the face is doing: asleep, listening, thinking come first; then a mood
// that has GIFs; then speaking; else default.
static const char *gif_slot(const cJSON *gifs)
{
    const char *e = s_expr->name;
    bool mood = strcmp(e, "neutral") != 0;
    const char *want = s_asleep ? "asleep" : s_state == ST_LISTENING ? "listening" : s_state == ST_THINKING ? "thinking"
                     : mood && gif_has(gifs, e) ? e : s_state == ST_SPEAKING ? "speaking" : mood ? e : "default";
    return gif_has(gifs, want) ? want : "default";
}

static void render_gif(float sx)
{
    const cJSON *gifs = cJSON_GetObjectItem(s_cur->face, "gifs");
    const char *slot = gif_slot(gifs);
    if (!s_gif_slot || strcmp(slot, s_gif_slot)) {
        s_gif_slot = slot;
        const cJSON *list = cJSON_GetObjectItem(gifs, slot);
        int n = cJSON_GetArraySize(list);
        const char *id = n ? cJSON_GetStringValue(cJSON_GetArrayItem(list, (int)(esp_random() % n))) : NULL;
        if (id) {
            snprintf(s_gif_path, sizeof(s_gif_path), "A:" STORAGE "/gifs/%s.gif", id);
            lv_gif_set_src(s_gif, s_gif_path);
            if (!lv_gif_is_loaded(s_gif)) ESP_LOGW(TAG, "GIF face: couldn't open %s", s_gif_path);
            else {
                int w = lv_image_get_src_width(s_gif), h = lv_image_get_src_height(s_gif);
                if (w > 0 && h > 0) {
                    float k = fminf(440.f / w, 440.f / h);
                    lv_image_set_scale(s_gif, (uint32_t)(k * 256));
                }
                lv_gif_resume(s_gif);
            }
        }
    }
    int w = lv_obj_get_width(s_gif), h = lv_obj_get_height(s_gif);
    int dx = (int)lroundf(sx + drift_x()), dy = s_asleep ? (int)lroundf(P[BOB].x * .6f + drift_y()) : 0;
    lv_obj_set_pos(s_gif, W / 2 - w / 2 + dx, H / 2 - h / 2 + dy);
    s_mouth_x = W / 2 + dx; s_mouth_y = 330 + dy;   // where sleep's z's start
}

// Sprite frames from the springs: which expression, how open the eyes and the mouth are.
static void render_sprites(float sx)
{
    const char *want = s_expr->name;
    if (s_state == ST_THINKING) want = "thinking";
    else if (!strcmp(want, "neutral")) want = s_rest;
    if (want != s_sprite_expr && (!s_sprite_expr || strcmp(want, s_sprite_expr))) {
        sprites_set_expression(want);   // a few ms: decodes two small strips
        s_sprite_expr = want;
        s_eye_frame = s_mouth_frame = -1;
    }
    float eye = (P[EYE_L].x + P[EYE_R].x) / 2;
    int ef = s_asleep ? 2 : s_state == ST_OFFLINE ? 1 : eye > .7f ? 0 : eye > .3f ? 1 : 2;
    int n = sprites_mouth_frames();
    int mf = (int)lroundf(fminf(1, fmaxf(0, P[MOUTH_OPEN].x)) * (n - 1));
    if (ef != s_eye_frame) { lv_image_set_src(s_img_eyes, sprites_eyes(ef)); s_eye_frame = ef; }
    if (mf != s_mouth_frame) { lv_image_set_src(s_img_mouth, sprites_mouth(mf)); s_mouth_frame = mf; }
    sprite_rect_t e = sprites_eyes_rect(), m = sprites_mouth_rect();
    // Asleep the picture rises with each breath and drifts; awake it sits still (bob is for
    // the drawn face). Whole pixels only, so it moves a few times a breath, not every frame.
    int dx = (int)lroundf(sx + drift_x()), dy = s_asleep ? (int)lroundf(P[BOB].x * .6f + drift_y()) : 0;
    lv_obj_set_pos(s_img_base, dx, dy);
    lv_obj_set_pos(s_img_eyes, e.x + dx, e.y + dy);
    lv_obj_set_pos(s_img_mouth, m.x + dx, m.y + dy);
    s_mouth_x = m.x + dx + m.w / 2.f; s_mouth_y = m.y + dy + m.h * .3f;   // the strip runs down with the open mouth
}

static void apply_persona(const persona_t *p, bool slide)
{
    if (p == s_cur && (s_sprite || s_gifmode)) return;   // woken: it's all still here, no need to load it again
    if (slide && s_cur && p != s_cur) {
        // Swipe: the new face slides in from the right when moving forward, the left going back.
        int dir = s_swipe_dir;
        if (!dir) {
            int n = pack_count(), d = ((pack_index(p) - pack_index(s_cur)) % n + n) % n;
            dir = d <= n / 2 ? 1 : -1;
        }
        P[SLIDE].x = dir * (float)W; P[SLIDE].v = 0; P[SLIDE].target = 0;
    }
    s_swipe_dir = 0;
    s_cur = p;
    // Body nodes can follow along (e.g. lights in the persona's color).
    char msg[64];
    snprintf(msg, sizeof(msg), "{\"do\":\"persona\",\"id\":\"%s\"}", p->id);
    link_broadcast(msg);
    const cJSON *rest = cJSON_GetObjectItem(p->face, "rest");
    strlcpy(s_rest, cJSON_IsString(rest) ? rest->valuestring : "neutral", sizeof(s_rest));
    set_sprite_mode(sprites_load(p->id));
    const cJSON *rig = cJSON_GetObjectItem(p->face, "rig");
    set_gif_mode(cJSON_IsString(rig) && !strcmp(rig->valuestring, "gif") && gif_has(cJSON_GetObjectItem(p->face, "gifs"), "default"));
    s_rig = rig_for(cJSON_IsString(rig) ? rig->valuestring : "facet");
    const cJSON *pal = cJSON_GetObjectItem(p->face, "palette");
    s_primary = parse_color(pal, "primary", 0x7FE07A);
    s_bg = parse_color(pal, "bg", 0x000000);
    lv_color_t glow = parse_color(pal, "glow", 0x2F9E3A);
    lv_obj_set_style_bg_color(lv_screen_active(), s_bg, 0);
    for (int i = 0; i < 2; i++) {
        lv_obj_set_style_bg_color(s_eye[i], s_primary, 0);
        lv_obj_set_style_radius(s_eye[i], s_rig.radius, 0);
        lv_obj_set_style_shadow_color(s_eye[i], glow, 0);
        lv_obj_set_style_line_color(s_brow[i], s_primary, 0);
    }
    lv_obj_set_style_line_color(s_mouth_line, s_primary, 0);
    lv_obj_set_style_border_color(s_mouth_open, s_primary, 0);
    for (int i = 0; i < 4; i++) {
        lv_obj_set_style_bg_color(s_edge[i], s_primary, 0);
        lv_obj_set_style_border_color(s_edge[i], s_primary, 0);   // a round screen's rings
        lv_obj_set_style_bg_grad_color(s_edge[i], s_primary, 0);
    }
    for (int i = 0; i < 3; i++) lv_obj_set_style_bg_color(s_dots[i], s_primary, 0);
    // z's in the accent (a primary can match the face behind them, as on an orange clock).
    lv_color_t accent = parse_color(pal, "accent", 0xFFFFFF);
    for (int i = 0; i < 3; i++) lv_obj_set_style_text_color(s_zzz[i], accent, 0);
}

static void update_targets(float dt)
{
    if (s_expr != &EXPRS[0] && s_t > s_expr_until && s_state != ST_SPEAKING) s_expr = &EXPRS[0];
    P[BROW_Y].target = s_expr->brow_y;
    P[BROW_TILT].target = s_expr->brow_tilt;
    P[SMILE].target = s_expr->smile;
    P[MOUTH_W].target = s_expr->mouth_w;
    P[SQUINT].target = s_expr->squint;

    if (s_asleep) {
        // Deep slumber: a long slow breath in (rise and swell), the mouth falling open on it.
        float b = breath(), in = (b + 1) / 2;
        P[BROW_Y].target = -.25f;
        P[BROW_TILT].target = 0;
        P[SMILE].target = .05f;
        P[EYE_L].target = P[EYE_R].target = 0;
        P[LOOK_X].target = 0; P[LOOK_Y].target = .2f;
        P[MOUTH_OPEN].target = .1f + .32f * in * in;
        P[MOUTH_W].target = .7f;
        P[BOB].target = -b * 7;
        P[SCALE].target = 1 + .035f * in;
        s_blink = -1;
        return;
    }
    float open = 1, look = .35f;
    switch (s_state) {
    case ST_LISTENING: open = 1.12f; P[BROW_Y].target += .3f + audio_mic_level() * .3f; look = .12f; break;
    case ST_THINKING: P[LOOK_X].target = sinf(s_t * 1.4f) * .5f; P[LOOK_Y].target = -.55f; look = 0; break;
    case ST_SPEAKING: look = .12f; break;
    case ST_OFFLINE: open = .35f; P[SMILE].target = -.1f; look = .1f; break;
    default: break;
    }
    if (s_state == ST_SPEAKING) {
        P[MOUTH_OPEN].target = fminf(1.f, audio_level() * 1.15f);
        P[MOUTH_W].target *= .82f + .3f * audio_brightness();
        P[BOB].target = audio_level() * 4;
    } else {
        P[MOUTH_OPEN].target = !strcmp(s_expr->name, "surprised") ? .55f : 0;
        P[BOB].target = sinf(s_t * 6.2832f / 4.5f) * 3;
    }
    if (look > 0 && s_t > s_next_saccade) {
        P[LOOK_X].target = frand(-look, look);
        P[LOOK_Y].target = frand(-look * .6f, look * .6f);
        s_next_saccade = s_t + (frand(0, 1) < .2f ? frand(.15f, .35f) : frand(.8f, 3.2f));
    }
    float blink = 1;
    if (s_t > s_next_blink && s_blink < 0) s_blink = 0;
    if (s_blink >= 0) {
        s_blink += dt;
        if (s_blink < .07f) blink = 0;
        else { s_blink = -1; s_next_blink = s_t + (frand(0, 1) < .15f ? .18f : frand(2.2f, 6)); }
    }
    float sq = 1 - P[SQUINT].x * .45f;
    P[EYE_L].target = open * blink * sq;
    P[EYE_R].target = open * blink * sq * (s_wink_until > s_t ? 0 : 1);
    P[SCALE].target = 1;
}

static void render_decorations(void);

static void render(void)
{
    float sc = P[SCALE].x, bob = P[BOB].x + drift_y(), sx = P[SLIDE].x;
    if (s_gifmode) { render_gif(sx); render_decorations(); return; }
    if (s_sprite) { render_sprites(sx); render_decorations(); return; }
    sx += drift_x();
    for (int i = 0; i < 2; i++) {
        int side = i ? 1 : -1;
        float open = fmaxf(.06f, P[i ? EYE_R : EYE_L].x);
        int w = s_rig.eye_w * sc, h = fmaxf(4, s_rig.eye_h * open * sc);
        int cx = W / 2 + sx + side * s_rig.eye_x * sc + P[LOOK_X].x * 10;
        int cy = s_rig.eye_y + bob + P[LOOK_Y].x * 8;
        lv_obj_set_size(s_eye[i], w, h);
        lv_obj_set_pos(s_eye[i], cx - w / 2, cy - h / 2);

        float by = s_rig.eye_y - s_rig.eye_h / 2 - 30 - P[BROW_Y].x * 18 + bob;
        float tilt = P[BROW_TILT].x * 14, hw = s_rig.eye_w * .45f;
        s_brow_pts[i][0] = (lv_point_precise_t){cx - side * hw, by + tilt};   // inner end
        s_brow_pts[i][1] = (lv_point_precise_t){cx, by - 6};
        s_brow_pts[i][2] = (lv_point_precise_t){cx + side * hw, by};
        lv_line_set_points(s_brow[i], s_brow_pts[i], 3);
    }
    // mouth: quadratic curve through raised/lowered corners
    float mw = s_rig.mouth_w * P[MOUTH_W].x, my = s_rig.mouth_y + bob, smile = P[SMILE].x;
    float corner = my - smile * 22, mid = my + smile * 18;
    for (int i = 0; i < 9; i++) {
        float u = i / 8.f, x = W / 2 + sx - mw / 2 + mw * u;
        float y = (1 - u) * (1 - u) * corner + 2 * u * (1 - u) * mid + u * u * corner;
        s_mouth_pts[i] = (lv_point_precise_t){x, y};
    }
    lv_line_set_points(s_mouth_line, s_mouth_pts, 9);
    s_mouth_x = W / 2 + sx; s_mouth_y = (corner + mid) / 2;
    float open = P[MOUTH_OPEN].x;
    if (open > .05f) {
        int ow = mw * .8f, oh = 8 + open * 55;
        lv_obj_set_hidden(s_mouth_open, false);
        lv_obj_set_size(s_mouth_open, ow, oh);
        lv_obj_set_pos(s_mouth_open, W / 2 + sx - ow / 2, (corner + mid) / 2 - 4);
    } else {
        lv_obj_set_hidden(s_mouth_open, true);
    }
    render_decorations();
}

// Listening glow and thinking dots, over either kind of face.
// Listening lights the screen's edges in the persona's color, fading inward: it breathes while
// waiting and swells with your voice. (Only those strips redraw, so it's cheap at 60 Hz.)
enum { EDGE_TOP, EDGE_BOTTOM, EDGE_LEFT, EDGE_RIGHT };
static float s_edge_lvl;

// Three z's out of the mouth, one per breath and a half, drifting up and out, growing and fading.
static void render_zzz(void)
{
    for (int i = 0; i < 3; i++) {
        lv_obj_set_hidden(s_zzz[i], !s_asleep);
        if (!s_asleep) continue;
        float ph = fmodf(s_t / (BREATH_S * 1.5f) + i / 3.f, 1.f);       // 0..1 over its rise
        int x = (int)(s_mouth_x + 12 + ph * 110 + 8 * sinf(s_t * 1.3f + i));
        int y = (int)(s_mouth_y - 26 - ph * 170);                        // label's top-left: lift it to the lips
        lv_obj_set_pos(s_zzz[i], x, y);
        lv_obj_set_style_text_opa(s_zzz[i], (lv_opa_t)(255 * fminf(1, ph * 5) * (1 - ph)), 0);
        lv_obj_set_style_transform_scale(s_zzz[i], (int32_t)(256 * (.5f + ph * .9f)), 0);
    }
}

static void render_decorations(void)
{
    render_zzz();
    bool on = s_state == ST_LISTENING;
    float m = on ? audio_mic_level() : 0;
    s_edge_lvl += (m - s_edge_lvl) * (m > s_edge_lvl ? .5f : .12f);   // quick to rise, slow to fall
    for (int i = 0; i < 4; i++) lv_obj_set_hidden(s_edge[i], !on);
    if (on) {
        float breath = .5f + .5f * sinf(s_t * 2.4f);
        int depth = (int)(14 + 8 * breath + 46 * s_edge_lvl);
        lv_opa_t opa = (lv_opa_t)fminf(255, 120 + 50 * breath + 135 * s_edge_lvl);
#if BOARD_ROUND
        // Rings inside one another, fainter inward. A ring's change redraws the whole screen, so
        // they follow in steps, at most 15 times a second.
        static float drawn_at;
        if (s_t - drawn_at < 1 / 15.f) opa = 0;
        else drawn_at = s_t;
        for (int i = 0; opa && i < 4; i++) {
            int step = depth / 4, in = 7 + i * step;
            lv_obj_set_pos(s_edge[i], in, in);
            lv_obj_set_size(s_edge[i], W - 2 * in, H - 2 * in);
            lv_obj_set_style_border_width(s_edge[i], step, 0);
            lv_obj_set_style_border_opa(s_edge[i], opa * (4 - i) / 4, 0);
        }
#else
        lv_obj_set_size(s_edge[EDGE_TOP], W, depth);
        lv_obj_set_size(s_edge[EDGE_BOTTOM], W, depth);
        lv_obj_set_y(s_edge[EDGE_BOTTOM], H - depth);
        lv_obj_set_size(s_edge[EDGE_LEFT], depth, H);
        lv_obj_set_size(s_edge[EDGE_RIGHT], depth, H);
        lv_obj_set_x(s_edge[EDGE_RIGHT], W - depth);
        // Opaque at the screen's edge, clear inward: top/left start opaque, bottom/right end so.
        for (int i = 0; i < 4; i++) {
            bool outer_first = i == EDGE_TOP || i == EDGE_LEFT;
            lv_obj_set_style_bg_main_opa(s_edge[i], outer_first ? opa : 0, 0);
            lv_obj_set_style_bg_grad_opa(s_edge[i], outer_first ? 0 : opa, 0);
        }
#endif
    }
    for (int i = 0; i < 3; i++) {
        bool on = s_state == ST_THINKING;
        lv_obj_set_hidden(s_dots[i], !on);
        lv_obj_set_style_bg_opa(s_dots[i], (lv_opa_t)(100 + 155 * fmaxf(0, sinf(s_t * 3 + i * .5f))), 0);
    }
}

// ---- boot and NO SIGNAL screens ------------------------------------------------
// One opaque layer over the face: a progress box while booting (and while Studio sends), then
// a banner: NO SIGNAL while the model server is unreachable or Wi-Fi is down (asleep, the
// face sleeps instead). Phosphor green on near-black, with
// a faint flicker. The banner drifts slowly so an AMOLED never holds one picture in one place.
#define LIME lv_color_hex(0x9BE07A)   // House's phosphor green (his picture's highlights, brightened)
#define INK  lv_color_hex(0x0E1A0C)
#define BOX_W 300
#define BOX_H 68
#define FILL_W (BOX_W - 10)
static lv_obj_t *s_over, *s_boot, *s_fill, *s_pct, *s_head, *s_name, *s_sig, *s_sig_text;
static volatile float s_boot_target = 5, s_boot_upto = 12;
static volatile bool s_boot_abort;
static float s_boot_shown, s_boot_full_at = -1;
static bool s_booted;
// With the fade setting the boot box doesn't just vanish: at the user's brightness until it's
// done, then the light goes down with the box still up (s_boot_fade), and only once it's dark
// (s_boot_dark) does the box go and the first persona come up out of the dark.
static bool s_boot_fade, s_boot_dark;
// The round board starts often (off is its sleep on battery): no box there, the persona itself comes
// up at once, drowsy (ST_OFFLINE's face), and opens its eyes when it can hear and talk.
static volatile bool s_starting = true;
static int s_shown_pct = -1;

// Receiving personas from Studio: the same box, headed RECEIVING. Set from the web server's
// task; a send that stops reporting (the app closed mid-way) lets go after XFER_QUIET s.
#define XFER_QUIET 20
static volatile float s_xfer_target, s_xfer_upto;
static volatile int64_t s_xfer_at;            // esp_timer time of the last report, 0 = none
static bool s_xfer_shown;
static const char *volatile s_xfer_head = "RECEIVING";   // or UPDATING (a new firmware)

void face_boot(int pct, int upto)
{
    if (pct < 0 || pct >= 100) s_starting = false;
    if (pct < 0) { s_boot_abort = true; return; }
    s_boot_target = pct;
    s_boot_upto = upto > pct ? upto : pct;
}

void face_progress_head(const char *text) { s_xfer_head = text; }

void face_progress(int pct, int upto)
{
    if (pct < 0) { s_xfer_at = 0; return; }
    if (pct > 100) pct = 100;
    s_xfer_target = pct;
    s_xfer_upto = upto > pct ? (upto > 100 ? 100 : upto) : pct;
    s_xfer_at = esp_timer_get_time();
}

static lv_obj_t *plain(lv_obj_t *parent, int w, int h)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_size(o, w, h);
    lv_obj_set_clickable(o, false);
    lv_obj_set_scrollable(o, false);
    return o;
}

static void screens_create(lv_obj_t *scr)
{
    s_over = plain(scr, W, H);
    lv_obj_set_style_bg_color(s_over, lv_color_hex(0x090907), 0);
    lv_obj_set_style_bg_opa(s_over, LV_OPA_COVER, 0);

    s_boot = plain(s_over, BOX_W, BOX_H);
    lv_obj_center(s_boot);
    lv_obj_set_style_border_color(s_boot, LIME, 0);
    lv_obj_set_style_border_width(s_boot, 3, 0);
    lv_obj_set_style_radius(s_boot, 6, 0);
    s_fill = plain(s_boot, 0, BOX_H - 10);
    lv_obj_set_pos(s_fill, 5, 5);
    lv_obj_set_style_bg_color(s_fill, LIME, 0);
    lv_obj_set_style_bg_opa(s_fill, LV_OPA_COVER, 0);
    for (int x = 3; x < FILL_W; x += 5) {            // vertical scan stripes, clipped by the fill
        lv_obj_t *st = plain(s_fill, 2, BOX_H - 10);
        lv_obj_set_pos(st, x, 0);
        lv_obj_set_style_bg_color(st, INK, 0);
        lv_obj_set_style_bg_opa(st, LV_OPA_40, 0);
    }
    s_pct = lv_label_create(s_boot);
    lv_obj_set_style_text_font(s_pct, &lv_font_montserrat_32, 0);
    lv_obj_set_style_text_color(s_pct, LIME, 0);
    lv_label_set_text(s_pct, "0%");
    s_head = lv_label_create(s_over);
    lv_obj_set_style_text_font(s_head, &lv_font_montserrat_22, 0);
    lv_obj_set_style_text_color(s_head, LIME, 0);
    lv_obj_set_style_text_letter_space(s_head, 4, 0);
    lv_label_set_text(s_head, "RECEIVING");
    lv_obj_align(s_head, LV_ALIGN_CENTER, 0, -BOX_H / 2 - 26);
    lv_obj_set_hidden(s_head, true);
    s_name = lv_label_create(s_over);                  // which board this is, under the box
    lv_obj_set_style_text_font(s_name, &lv_font_montserrat_22, 0);
    lv_obj_set_style_text_color(s_name, LIME, 0);
    lv_obj_set_style_text_letter_space(s_name, 2, 0);
    lv_label_set_text(s_name, net_name());
    lv_obj_align(s_name, LV_ALIGN_CENTER, 0, BOX_H / 2 + 26);

    s_sig = plain(s_over, 360, 70);
    lv_obj_center(s_sig);
    lv_obj_t *banner = plain(s_sig, 318, 70);
    lv_obj_set_pos(banner, 21, 0);
    lv_obj_set_style_bg_color(banner, LIME, 0);
    lv_obj_set_style_bg_opa(banner, LV_OPA_COVER, 0);
    lv_obj_set_style_radius(banner, 3, 0);
    lv_obj_t *txt = s_sig_text = lv_label_create(banner);
    lv_obj_set_style_text_font(txt, &lv_font_montserrat_32, 0);
    lv_obj_set_style_text_color(txt, INK, 0);
    lv_obj_set_style_text_letter_space(txt, 4, 0);
    lv_label_set_text(txt, "NO SIGNAL");
    lv_obj_center(txt);
    for (int i = 0; i < 2; i++) {
        lv_obj_t *bar = plain(s_sig, 10, 70);
        lv_obj_set_pos(bar, i ? 350 : 0, 0);
        lv_obj_set_style_bg_color(bar, LIME, 0);
        lv_obj_set_style_bg_opa(bar, LV_OPA_COVER, 0);
    }
    lv_obj_set_hidden(s_sig, true);
}

// Move the bar toward target (quickly), then creep toward upto while waiting for the next report.
static void bar_step(float dt, float target, float upto)
{
    if (s_boot_shown < target) s_boot_shown = fminf(target, s_boot_shown + fmaxf(25.f * dt, (target - s_boot_shown) * 5.f * dt));
    else if (s_boot_shown < upto) s_boot_shown = fminf(upto, s_boot_shown + 3.f * dt);   // waiting: creep
    int fw = (int)(FILL_W * s_boot_shown / 100.f);
    lv_obj_set_width(s_fill, fw);
    int pct = (int)s_boot_shown;
    if (pct != s_shown_pct) {
        s_shown_pct = pct;
        lv_label_set_text_fmt(s_pct, "%d%%", pct);
        lv_obj_update_layout(s_pct);
        int lw = lv_obj_get_width(s_pct), x = 5 + fw + 10;
        bool inside = x + lw > BOX_W - 12;               // no room after the fill: on it, dark
        if (inside) x = 5 + fw - 10 - lw;
        lv_obj_set_style_text_color(s_pct, inside ? INK : LIME, 0);
        lv_obj_align(s_pct, LV_ALIGN_LEFT_MID, x - 3, 0);
    }
}

// banner: NULL for none, else what it says ("NO SIGNAL"). Returns true while the
// layer covers the face (which then needn't be drawn).
static int s_shown_at;
int face_shown_at(void) { return s_shown_at; }
static bool screens_update(float dt, const char *banner)
{
    bool no_signal = banner != NULL;
    static float flicker_at;
    bool flick = s_t - flicker_at > .09f;
    if (flick) flicker_at = s_t;
    if (BOARD_ROUND && !s_booted) {
        lv_obj_set_hidden(s_boot, true);
        lv_obj_set_hidden(s_name, true);
        if (!s_cur) return true;
        s_booted = true;
        s_shown_at = (int)(esp_timer_get_time() / 1000);
    }
    if (!s_booted) {
        bar_step(dt, s_boot_target, s_boot_upto);
        if (flick) lv_obj_set_style_opa(s_boot, 225 + esp_random() % 31, 0);
        bool done = s_boot_abort;
        if (!done && s_boot_shown >= 99.9f) {
            if (s_boot_full_at < 0) s_boot_full_at = s_t;
            else if (s_t - s_boot_full_at > .5f) done = true;
        }
        if (done && dev_fade() && !s_boot_dark) { s_boot_fade = true; return true; }
        if (!done) return true;
        s_booted = true;
        lv_obj_set_hidden(s_boot, true);
        lv_obj_set_hidden(s_name, true);
    }
    int64_t at = s_xfer_at;
    bool xfer = at && esp_timer_get_time() - at < XFER_QUIET * 1000000LL;
    if (xfer != s_xfer_shown) {
        s_xfer_shown = xfer;
        if (xfer) { s_boot_shown = 0; s_shown_pct = -1; lv_label_set_text(s_name, net_name()); lv_label_set_text(s_head, s_xfer_head); }
        lv_obj_set_hidden(s_boot, !xfer);
        lv_obj_set_hidden(s_head, !xfer);
        lv_obj_set_hidden(s_name, !xfer);
    }
    if (xfer) {
        bar_step(dt, s_xfer_target, s_xfer_upto);
        if (flick) lv_obj_set_style_opa(s_boot, 225 + esp_random() % 31, 0);
        lv_obj_set_hidden(s_over, false);
        lv_obj_set_hidden(s_sig, true);
        return true;
    }
    lv_obj_set_hidden(s_over, !no_signal);
    lv_obj_set_hidden(s_sig, !no_signal);
    if (!no_signal) return false;
    static const char *said;
    if (banner != said) { said = banner; lv_label_set_text(s_sig_text, banner); }
    // A slow wander over the middle of the screen (periods of ~1.5 and ~2 minutes).
    lv_obj_align(s_sig, LV_ALIGN_CENTER, (int)((BOARD_ROUND ? 12.f : 46.f) * sinf(s_t * .07f)),
                 (int)((BOARD_ROUND ? 60.f : 130.f) * sinf(s_t * .05f + 1.f)));
    if (flick) lv_obj_set_style_opa(s_sig, 222 + esp_random() % 34, 0);
    return true;
}

// The screen's brightness, percent. On battery it's capped (dev_battery_brightness), and at half of that
// once nobody has touched or talked with it for REST_S. It moves there gently, quicker up than down.
#define REST_S 60
static pmu_state_t s_bat;            // looked at once a second
static float power_light(float dt, bool awake)
{
    static float level = -1;
    static int64_t looked = -2000000, stirred;
    int64_t now = esp_timer_get_time();
    if (now - looked > 1000000) { 
        looked = now;
        bool was = s_bat.fitted && !s_bat.usb;
        s_bat = pmu_state();
        if (s_bat.fitted && !s_bat.usb && !was) stirred = now;      // just unplugged: someone's there
    }
    if (!awake || s_state == ST_LISTENING || s_state == ST_THINKING || s_state == ST_SPEAKING || now < s_pic_until
        || lv_display_get_inactive_time(NULL) < 1000) stirred = now;
    if (awake && lv_display_get_inactive_time(NULL) < 100) nomad_used();      // touched
    float want = dev_brightness();
    if (s_bat.fitted && !s_bat.usb) {
        int cap = dev_battery_brightness();
        if (now - stirred > REST_S * 1000000LL) cap = cap / 2 > DEV_BRIGHT_MIN ? cap / 2 : DEV_BRIGHT_MIN;
        want = fminf(want, cap);
    }
    if (level < 0) level = want;
    level = want > level ? fminf(want, level + 200 * dt) : fmaxf(want, level - 60 * dt);
    return level;
}

// The battery, as a ring round the edge: all the time while it charges (asleep too, as dim as the rest),
// for a few seconds when USB power comes or goes and when it wakes (or starts), and all the time once
// it's low and not plugged in, in red.
#define RING_S 5
static lv_obj_t *s_ring;

static void ring_create(lv_obj_t *scr)
{
    int d = BOARD_ROUND ? BSP_LCD_H_RES - 20 : W - 12;
    s_ring = lv_arc_create(scr);
    lv_obj_remove_style(s_ring, NULL, LV_PART_KNOB);
    lv_obj_set_clickable(s_ring, false);
    lv_obj_set_size(s_ring, d, d);
    lv_obj_center(s_ring);
    lv_obj_set_style_pad_all(s_ring, 0, 0);
    lv_arc_set_rotation(s_ring, 270);               // from the top, clockwise
    lv_arc_set_bg_angles(s_ring, 0, 360);
    lv_arc_set_range(s_ring, 0, 100);
    lv_obj_set_style_arc_width(s_ring, 6, LV_PART_MAIN);
    lv_obj_set_style_arc_width(s_ring, 6, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(s_ring, lv_color_hex(0x242424), LV_PART_MAIN);
    lv_obj_set_hidden(s_ring, true);
}

static void ring_step(bool awake, bool covered)
{
    static bool was_awake, was_usb, shown;
    static int value = -1;
    static uint32_t colour;
    static float until;
    bool known = s_booted && s_bat.fitted && s_bat.percent >= 0, up = known && awake && !covered;
    if (up && (!was_awake || s_bat.usb != was_usb)) until = s_t + RING_S;
    if (up || !awake) was_awake = up;               // covered for a moment isn't asleep
    if (up) was_usb = s_bat.usb;
    bool low = s_bat.percent <= PMU_LOW && !s_bat.usb;
    bool show = (known && s_bat.charging) || (up && (low || s_t < until));
    if (show) {
        uint32_t c = low ? 0xFF3B30 : s_bat.percent <= PMU_LOW * 2 ? 0xFFB020 : 0x4CD964;
        if (c != colour) { colour = c; lv_obj_set_style_arc_color(s_ring, lv_color_hex(c), LV_PART_INDICATOR); }
        if (s_bat.percent != value) { value = s_bat.percent; lv_arc_set_value(s_ring, value); }
    }
    if (show != shown) { shown = show; lv_obj_set_hidden(s_ring, !show); }
}

static void tick(lv_timer_t *t)
{
    stuck_tick();
    static uint32_t last;
    uint32_t now = lv_tick_get();
    float dt = last ? fminf(.05f, (now - last) / 1000.f) : .016f;
    last = now;
    s_t += dt;

    // Brightness: what Studio set while awake. Asleep the light breathes with the face: 30% of
    // that (never below 5%) at the top of each breath, down to 40% of that as it breathes out.
    // The panel command goes from here, the task that owns the display, and only on a change
    // (whole percents: a few a second while asleep).
    // A fade (Studio's "fade" persona change) dims the light to dark over FADE_OUT, changes the
    // persona at the bottom, then brings it back up over FADE_IN. Power up and waking come up
    // from dark the same way. A swipe changes at once and slides the new face in.
    static bool awake = true;
    static int lit = -1;
    static float light = 1;               // the fade: 0 dark .. 1 full
    static const persona_t *fade_to;      // going down, to change to this at the bottom
    const persona_t *p = s_persona_pending;
    if (p) {
        s_persona_pending = NULL;
        if (!dev_fade() || p == s_cur) { fade_to = NULL; apply_persona(p, true); }
        else if (!s_cur) apply_persona(p, false);   // power up: under the boot box, which fades away
        else fade_to = p;
    }
    if (s_boot_fade) {
        light -= dt / FADE_OUT;
        if (light <= 0) { light = 0; s_boot_fade = false; s_boot_dark = true; }
    } else if (fade_to) {
        light -= dt / FADE_OUT;
        if (light <= 0) { light = 0; apply_persona(fade_to, false); fade_to = NULL; }
    } else if (light < 1) light = fminf(1, light + dt / FADE_IN);

    if (s_awake_pending != awake || s_bright_dirty) {
        if (s_awake_pending && !awake && dev_fade()) light = 0;   // waking
        awake = s_awake_pending; s_bright_dirty = false; s_asleep = !awake; lit = -1;
    }
    static bool slow;                               // asleep on battery: drawn a third as often
    bool want_slow = !awake && light >= 1 && s_bat.fitted && !s_bat.usb;
    if (want_slow != slow) { slow = want_slow; lv_timer_set_period(t, slow ? 50 : 16); }
    int b = (int)lroundf(power_light(dt, awake)), want = b;
    if (!awake) {
        int top = b * 30 / 100 > 5 && !(s_bat.fitted && !s_bat.usb) ? b * 30 / 100 : 5;     // on battery: only just there
        float in = (breath() + 1) / 2;
        want = (int)lroundf(top * (.4f + .6f * in));
        if (want < 2) want = 2;
    }
    if (light < 1) want = (int)lroundf(want * light * light * (3 - 2 * light));   // eased
    if (want != lit && !(BOARD_ROUND && !s_cur)) {
#if BOARD_ROUND
        round_brightness(want);
#else
        bsp_display_brightness_set(want);
#endif
        lit = s_lit = want;
    }
    // Settled: the boot box (or a send's RECEIVING box) is gone, the persona showing is the one
    // asked for, at full light, done sliding in. At power-up the face sits at full light under
    // the boot box, so the box has to count too.
    s_settled = s_booted && !s_xfer_shown && awake && !s_persona_pending && !fade_to && !s_boot_fade && light >= 1
             && fabsf(P[SLIDE].x) < 4;

    if (s_state_pending != s_state) {
        s_state = s_state_pending;
        static const char *names[] = {"idle", "listening", "thinking", "speaking", "offline"};
        char msg[48];
        snprintf(msg, sizeof(msg), "{\"do\":\"state\",\"s\":\"%s\"}", names[s_state]);
        link_broadcast(msg);
        if (s_state == ST_LISTENING) P[SCALE].v += .4f;
    }
    const char *e = s_expr_pending;
    if (e) {
        s_expr_pending = NULL;
        for (size_t i = 0; i < sizeof(EXPRS) / sizeof(*EXPRS); i++)
            if (!strcmp(EXPRS[i].name, e)) { s_expr = &EXPRS[i]; s_expr_until = s_t + 4; }
        if (!strcmp(e, "wink")) s_wink_until = s_t + .45f;
        if (!strcmp(e, "surprised")) P[SCALE].v += .6f;
    }
    if (s_caption_dirty) { s_caption_dirty = false; lv_label_set_text(s_caption, s_caption_pending); }
    picture_update();

    // Asleep shows the sleeping face, not a banner; NO SIGNAL waits until it wakes.
    const char *banner = !awake || (BOARD_ROUND && s_starting) ? NULL
                       : (s_state == ST_OFFLINE || (s_booted && !net_connected())) ? "NO SIGNAL" : NULL;
    bool covered = screens_update(dt, banner);
    update_targets(dt);
    // In small steps: over a slow frame (a round screen turning) the stiff ones, the eyelids first,
    // would overshoot further each time, and the eyes flutter.
    int steps = (int)ceilf(dt * 120);
    for (int k = 0; k < steps; k++)
        for (int i = 0; i < NP; i++) spring_step(&P[i], dt / steps);
    if (!covered) render();
    ring_step(awake, covered);
#if BOARD_ROUND
    round_step(dt);
#endif
}

// The scale at which a picture shows whole: inside the rounded corners, or the round screen's circle.
static float whole_fit(int w, int h)
{
#if BOARD_ROUND
    return 462.f / sqrtf((float)w * w + (float)h * h);
#else
    return fminf(460.f / w, 460.f / h);
#endif
}

// Puts up a picture that came in, or takes it down (tapped, its time up, or asleep). LVGL timer.
static void picture_update(void)
{
    taskENTER_CRITICAL(&s_pic_mux);
    uint16_t *px = s_pic_new;
    int w = s_pic_w, h = s_pic_h, ms = s_pic_ms;
    char gif[sizeof(s_pic_gif_new)];
    strlcpy(gif, s_pic_gif_new, sizeof(gif));
    s_pic_new = NULL;
    s_pic_gif_new[0] = 0;
    taskEXIT_CRITICAL(&s_pic_mux);
    if (gif[0]) {
        strlcpy(s_pic_gif_path, gif, sizeof(s_pic_gif_path));
        lv_gif_set_src(s_pic_gif, s_pic_gif_path);
        if (lv_gif_is_loaded(s_pic_gif)) {
            int gw = lv_image_get_src_width(s_pic_gif), gh = lv_image_get_src_height(s_pic_gif);
            if (gw > 0 && gh > 0) lv_image_set_scale(s_pic_gif, (uint32_t)(whole_fit(gw, gh) * 256));
            lv_obj_center(s_pic_gif);
            lv_gif_resume(s_pic_gif);
            lv_image_set_src(s_pic_img, NULL);
            lv_image_cache_drop(&s_pic_dsc);
            free(s_pic_px);
            s_pic_px = NULL;
            lv_obj_set_hidden(s_pic_img, true);
            lv_obj_set_hidden(s_pic_gif, false);
            lv_obj_set_hidden(s_pic_via, false);
            lv_obj_move_foreground(s_pic_via);
            lv_obj_set_hidden(s_pic, false);
            lv_obj_move_foreground(s_pic);
            s_pic_until = esp_timer_get_time() + (int64_t)ms * 1000;
            s_pic_hide = false;
        } else ESP_LOGW(TAG, "couldn't open the GIF %s", s_pic_gif_path);
    }
    if (px) {
        lv_obj_set_hidden(s_pic_gif, true);
        lv_obj_set_hidden(s_pic_via, true);
        lv_obj_set_hidden(s_pic_img, false);
        lv_image_cache_drop(&s_pic_dsc);
        memset(&s_pic_dsc, 0, sizeof(s_pic_dsc));
        s_pic_dsc.header.magic = LV_IMAGE_HEADER_MAGIC;
        s_pic_dsc.header.cf = LV_COLOR_FORMAT_RGB565;
        s_pic_dsc.header.w = w;
        s_pic_dsc.header.h = h;
        s_pic_dsc.header.stride = w * 2;
        s_pic_dsc.data = (const uint8_t *)px;
        s_pic_dsc.data_size = (uint32_t)w * h * 2;
        lv_image_set_src(s_pic_img, &s_pic_dsc);
        lv_image_set_scale(s_pic_img, (uint32_t)(fminf(1, whole_fit(w, h)) * 256));
        free(s_pic_px);                           // the one before, no longer drawn
        s_pic_px = px;
        lv_obj_set_hidden(s_pic, false);
        lv_obj_move_foreground(s_pic);
        s_pic_until = esp_timer_get_time() + (int64_t)ms * 1000;
        s_pic_hide = false;
    }
    bool up = !lv_obj_has_flag(s_pic, LV_OBJ_FLAG_HIDDEN);
    if (up && (s_pic_hide || s_asleep || esp_timer_get_time() > s_pic_until)) {
        lv_obj_set_hidden(s_pic, true);
        if (lv_gif_is_loaded(s_pic_gif)) lv_gif_pause(s_pic_gif);
        lv_image_set_src(s_pic_img, NULL);
        lv_image_cache_drop(&s_pic_dsc);
        free(s_pic_px);
        s_pic_px = NULL;
    }
    s_pic_hide = false;
}

static void on_pic_tap(lv_event_t *e) { (void)e; s_pic_hide = true; }

// A touch is a hold (talk) only once the finger has stayed put for HOLD_MS: a swipe moves
// before that, so swiping between personas never starts listening or cuts off speech.
// Asleep, the first touch wakes it (ui_ptt handles that at once).
#define HOLD_MS 300
#define STILL_PX 18
static void on_touch(lv_event_t *e)
{
    static lv_point_t at;
    static uint32_t since;
    static bool down, talking, dead;   // dead: moved, so this touch is a swipe
    lv_event_code_t code = lv_event_get_code(e);
    lv_indev_t *in = lv_indev_active();
    if (code == LV_EVENT_PRESSED) {
        lv_indev_get_point(in, &at);
        since = lv_tick_get();
        down = true; talking = false; dead = false;
        if (ui_asleep()) { ui_ptt(true); talking = true; }   // wakes; ui_ptt swallows the rest
    } else if (code == LV_EVENT_PRESSING && down && !talking && !dead) {
        lv_point_t p;
        lv_indev_get_point(in, &p);
        if (LV_ABS(p.x - at.x) > STILL_PX || LV_ABS(p.y - at.y) > STILL_PX) dead = true;
        else if (lv_tick_elaps(since) >= HOLD_MS) { talking = true; ui_ptt(true); }
    } else if (code == LV_EVENT_RELEASED || code == LV_EVENT_PRESS_LOST) {
        if (talking) ui_ptt(false);
        down = talking = false;
    } else if (code == LV_EVENT_GESTURE) {
        if (talking) return;           // drifted while talking: not a swipe
        lv_dir_t d = lv_indev_get_gesture_dir(in);
#if BOARD_ROUND
        lv_point_t p;                  // across the face, however it's turned
        lv_indev_get_point(in, &p);
        float r = round_deg() * (float)M_PI / 180, mx = p.x - at.x, my = p.y - at.y;
        float ax = mx * cosf(r) + my * sinf(r), ay = my * cosf(r) - mx * sinf(r);
        d = fabsf(ax) < fabsf(ay) ? LV_DIR_NONE : ax < 0 ? LV_DIR_LEFT : LV_DIR_RIGHT;
#endif
        if (d == LV_DIR_LEFT) ui_next_persona(1);
        else if (d == LV_DIR_RIGHT) ui_next_persona(-1);
    }
}

// The CO5300 takes areas on even coordinates only (as the BSP's own rounder does).
static void round_to_even(lv_event_t *e)
{
    lv_area_t *a = lv_event_get_param(e);
    a->x1 &= ~1; a->y1 &= ~1;
    a->x2 |= 1;  a->y2 |= 1;
}

// bsp_display_start() puts LVGL's draw buffers in PSRAM, which SPI DMA can't read: every flush
// then needs a 48 KB contiguous bounce buffer in internal RAM, and once Wi-Fi and the brain are
// running there isn't one (ESP_ERR_NO_MEM, blank screen). Same setup here, but with small draw
// buffers in internal RAM, taken once at boot, that DMA sends straight to the panel.
#define DRAW_LINES 20   // even, for the rounder; 2 x 480 x 20 x 2 bytes = 38 KB

// The face is drawn, and the screen's "that part is sent" interrupt handled, on one core. On two, the
// SPI driver can switch that interrupt off just as the face switches it on, and the face then waits
// for the screen for ever. The interrupt stays on the core that sets the screen up, so a task there
// does it. Core 1: the network and the voice keep core 0 busy.
#define FACE_CORE 1
typedef struct {
    esp_lcd_panel_handle_t panel;
    esp_lcd_panel_io_handle_t io;
    esp_err_t err;
    TaskHandle_t waiting;
} panel_job_t;

static void panel_task(void *arg)
{
    panel_job_t *j = arg;
    const bsp_display_config_t cfg = {
        .max_transfer_sz = BSP_LCD_H_RES * DRAW_LINES * BSP_LCD_BITS_PER_PIXEL / 8,
    };
#if BOARD_ROUND
    j->err = round_panel(cfg.max_transfer_sz, &j->panel, &j->io);
#else
    j->err = bsp_display_new(&cfg, &j->panel, &j->io);
#endif
    xTaskNotifyGive(j->waiting);
    vTaskDelete(NULL);
}

static lv_display_t *display_start(void)
{
    esp_lv_adapter_config_t lv_cfg = ESP_LV_ADAPTER_DEFAULT_CONFIG();
    lv_cfg.task_core_id = FACE_CORE;
    ESP_ERROR_CHECK(esp_lv_adapter_init(&lv_cfg));

    panel_job_t job = {.waiting = xTaskGetCurrentTaskHandle()};
    if (xTaskCreatePinnedToCore(panel_task, "panel", 6144, &job, 5, NULL, FACE_CORE) != pdPASS) return NULL;
    ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
    ESP_ERROR_CHECK(job.err);
    esp_lcd_panel_handle_t panel = job.panel;
    esp_lcd_panel_io_handle_t io = job.io;

    esp_lv_adapter_display_config_t disp_cfg = {
        .panel = panel,
        .panel_io = io,
        .profile = {
            .interface = ESP_LV_ADAPTER_PANEL_IF_OTHER,
            .rotation = ESP_LV_ADAPTER_ROTATE_0,
            .hor_res = BSP_LCD_H_RES,
            .ver_res = BSP_LCD_V_RES,
            .buffer_height = DRAW_LINES,
            .use_psram = false,
            .enable_ppa_accel = false,
            .require_double_buffer = true,
        },
        .tear_avoid_mode = ESP_LV_ADAPTER_TEAR_AVOID_MODE_NONE,
    };
    lv_display_t *disp = esp_lv_adapter_register_display(&disp_cfg);
    if (!disp) return NULL;
    lv_display_add_event_cb(disp, round_to_even, LV_EVENT_INVALIDATE_AREA, NULL);
#if BOARD_ROUND
    ESP_ERROR_CHECK(round_init(disp, panel, io));
#endif

    const bsp_display_cfg_t touch_cfg = {
        .touch_flags = BOARD_TOUCH_FLAGS,
    };
    esp_lcd_touch_handle_t tp;
    ESP_ERROR_CHECK(bsp_touch_new(&touch_cfg, &tp));
    const esp_lv_adapter_touch_config_t tcfg = ESP_LV_ADAPTER_TOUCH_DEFAULT_CONFIG(disp, tp);
    esp_lv_adapter_register_touch(&tcfg);

#if !BOARD_ROUND
    ESP_ERROR_CHECK(bsp_display_brightness_init());
#endif
    ESP_ERROR_CHECK(esp_lv_adapter_start());
    return disp;
}

// ---- turning the face with the board ----------------------------------------------------------
// LVGL draws turned (lv_display_set_rotation, which also turns touches to match) and each strip it
// sends is turned here before the adapter's own flush gets it. The CO5300's MADCTL can't do it: once
// its row/column exchange is set, clearing it doesn't bring the picture back.
// A round screen turns by any angle instead (round.c).
static float s_down = NAN;                  // gravity's angle in the screen's plane, degrees
float face_down_deg(void) { return s_down; }

#if BOARD_ROUND
int face_turned_deg(void) { return (int)lroundf(round_deg()) % 360; }

// Gravity's angle when the board hangs the usual way up (lanyard at the top, USB-C at the bottom),
// measured on the board. Turning it clockwise adds to the angle, so the face turns back by as much.
#define ROT_DOWN0 0.0f
static void orient_task(void *arg)
{
    float f[3] = {0};
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(25));
        float g[3];
        if (!imu_gravity(g)) continue;
        nomad_motion(g, .025f);
        float all = sqrtf(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]);
        if (all > 0.7f && all < 1.4f)                            // knocked or shaken: that's not gravity
            for (int i = 0; i < 3; i++) f[i] += (g[i] - f[i]) * .25f;
        int fixed = dev_rotation();
        float flat = sqrtf(f[0] * f[0] + f[1] * f[1]);
        s_down = flat < 0.35f ? NAN : atan2f(f[1], f[0]) * 180 / (float)M_PI;   // lying down: leave it
        if (fixed >= 0) round_want(fixed * 90);
        else if (!isnan(s_down)) round_want(ROT_DOWN0 - s_down);
    }
}
#else
static int s_rot_now;                       // quarter turns clockwise showing now
static lv_display_flush_cb_t s_flush;       // the adapter's
static uint8_t *s_turned[2];                // one per draw buffer: LVGL doesn't reuse one until it's sent

int face_turned_deg(void) { return s_rot_now * 90; }

static void turned_flush(lv_display_t *disp, const lv_area_t *area, uint8_t *px)
{
    lv_display_rotation_t r = lv_display_get_rotation(disp);
    if (r == LV_DISPLAY_ROTATION_0) { s_flush(disp, area, px); return; }
    int32_t w = lv_area_get_width(area), h = lv_area_get_height(area);
    uint8_t *dst = disp->buf_2 && px == disp->buf_2->data ? s_turned[1] : s_turned[0];
    bool sideways = r == LV_DISPLAY_ROTATION_90 || r == LV_DISPLAY_ROTATION_270;
    lv_draw_sw_rotate(px, dst, w, h, w * 2, (sideways ? h : w) * 2, r, LV_COLOR_FORMAT_RGB565);
    lv_area_t a = *area;
    lv_display_rotate_area(disp, &a);
    // The adapter packs rows by the draw buffer's stride (LVGL's width) before sending; the turned
    // strip's rows are already packed at its own width, so it's told that for this one call.
    uint32_t stride = disp->buf_act->header.stride;
    disp->buf_act->header.stride = (sideways ? h : w) * 2;
    s_flush(disp, &a, dst);
    disp->buf_act->header.stride = stride;
}

static bool turning_ready(lv_display_t *disp)
{
    if (s_flush) return true;
    size_t n = BSP_LCD_H_RES * DRAW_LINES * 2;
    for (int i = 0; i < 2; i++)
        if (!(s_turned[i] = heap_caps_malloc(n, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL))) {
            ESP_LOGW(TAG, "no room to turn the face (%u bytes)", (unsigned)n);
            return false;
        }
    s_flush = disp->flush_cb;
    disp->flush_cb = turned_flush;
    return true;
}

static void apply_rotation(int q)
{
    static const lv_display_rotation_t ROT[4] = {LV_DISPLAY_ROTATION_0, LV_DISPLAY_ROTATION_90,
                                                 LV_DISPLAY_ROTATION_180, LV_DISPLAY_ROTATION_270};
    lv_display_t *disp = lv_display_get_default();
    bsp_display_lock(-1);
    if (disp && turning_ready(disp)) {
        lv_display_set_rotation(disp, ROT[q & 3]);
        lv_obj_invalidate(lv_screen_active());
        s_rot_now = q & 3;
        ESP_LOGI(TAG, "face turned %d°", s_rot_now * 90);
    }
    bsp_display_unlock();
}

// Which quarter turn suits gravity's angle in the screen's plane. ROT_DOWN0 is the angle gravity
// has when the board stands the usual way up; ROT_DIR is +1 if turning the board clockwise (seen
// from the front) adds to the angle, else -1. Both measured on the board.
#define ROT_DOWN0 90.0f
#define ROT_DIR   (+1)
static void orient_task(void *arg)
{
    int want = -1, held = 0;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(150));
        float g[3];
        if (!imu_gravity(g)) continue;
        nomad_motion(g, .15f);
        float all = sqrtf(g[0] * g[0] + g[1] * g[1] + g[2] * g[2]), flat = sqrtf(g[0] * g[0] + g[1] * g[1]);
        if (all < 0.3f || flat < 0.6f * all) { s_down = NAN; held = 0; continue; }   // lying down or moving: leave it
        s_down = atan2f(g[1], g[0]) * 180 / (float)M_PI;
        int fixed = dev_rotation();
        if (fixed >= 0) { if (fixed != s_rot_now) apply_rotation(fixed); continue; }
        float turned = ROT_DIR * (s_down - ROT_DOWN0);            // how far the board is turned clockwise
        turned = fmodf(fmodf(turned, 360) + 360, 360);
        int q = (int)lroundf(turned / 90) & 3;
        float off = fabsf(turned - q * 90.0f); if (off > 180) off = 360 - off;
        if (q == s_rot_now || off > 30) { held = 0; continue; }     // keep it until it's clearly another edge
        if (q != want) { want = q; held = 0; }
        if (++held >= 4) { apply_rotation(q); held = 0; }           // about 0.6 s on the new edge
    }
}

#endif

esp_err_t face_init(void)
{
    if (!display_start()) return ESP_FAIL;
    bsp_display_lock(-1);
    lv_obj_t *scr = lv_screen_active();
    lv_obj_set_style_bg_color(scr, lv_color_black(), 0);
    lv_obj_set_scrollable(scr, false);
    lv_obj_set_clickable(scr, true);
    lv_obj_add_event_cb(scr, on_touch, LV_EVENT_ALL, NULL);
    if (OFF_X || OFF_Y) {
        scr = plain(scr, W, H);          // everything below goes on this, centred on the screen
        lv_obj_set_pos(scr, OFF_X, OFF_Y);
    }

    // Sprite layers first, so the listening glow, dots and caption draw over them.
    s_img_base = lv_image_create(scr);
    s_img_eyes = lv_image_create(scr);
    s_img_mouth = lv_image_create(scr);
    for (lv_obj_t **o = (lv_obj_t *[]){s_img_base, s_img_eyes, s_img_mouth, NULL}; *o; o++) {
        lv_obj_set_hidden(*o, true);
        lv_obj_set_clickable(*o, false);
    }
    s_gif = lv_gif_create(scr);
    lv_gif_set_color_format(s_gif, LV_COLOR_FORMAT_RGB565);   // half the memory of the default ARGB8888
    lv_obj_set_hidden(s_gif, true);
    lv_obj_set_clickable(s_gif, false);

    for (int i = 0; i < 2; i++) {
        s_eye[i] = lv_obj_create(scr);
        lv_obj_remove_style_all(s_eye[i]);
        lv_obj_set_style_bg_opa(s_eye[i], LV_OPA_COVER, 0);
        lv_obj_set_style_shadow_width(s_eye[i], 24, 0);
        lv_obj_set_style_shadow_opa(s_eye[i], LV_OPA_60, 0);
        lv_obj_set_clickable(s_eye[i], false);
        s_brow[i] = lv_line_create(scr);
        lv_obj_set_style_line_width(s_brow[i], 9, 0);
        lv_obj_set_style_line_rounded(s_brow[i], true, 0);
    }
    s_mouth_open = lv_obj_create(scr);
    lv_obj_remove_style_all(s_mouth_open);
    lv_obj_set_style_bg_opa(s_mouth_open, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(s_mouth_open, lv_color_black(), 0);
    lv_obj_set_style_border_width(s_mouth_open, 6, 0);
    lv_obj_set_style_radius(s_mouth_open, 30, 0);
    lv_obj_set_clickable(s_mouth_open, false);
    s_mouth_line = lv_line_create(scr);
    lv_obj_set_style_line_width(s_mouth_line, 8, 0);
    lv_obj_set_style_line_rounded(s_mouth_line, true, 0);

    for (int i = 0; i < 4; i++) {
        s_edge[i] = lv_obj_create(scr);
        lv_obj_remove_style_all(s_edge[i]);
        lv_obj_set_pos(s_edge[i], 0, 0);
#if BOARD_ROUND
        lv_obj_set_style_radius(s_edge[i], LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_border_color(s_edge[i], s_primary, 0);
#else
        lv_obj_set_style_bg_opa(s_edge[i], LV_OPA_COVER, 0);
        lv_obj_set_style_bg_grad_color(s_edge[i], s_primary, 0);
        lv_obj_set_style_bg_grad_dir(s_edge[i], i < EDGE_LEFT ? LV_GRAD_DIR_VER : LV_GRAD_DIR_HOR, 0);
#endif
        lv_obj_set_clickable(s_edge[i], false);
        lv_obj_set_hidden(s_edge[i], true);
    }
    for (int i = 0; i < 3; i++) {
        s_dots[i] = lv_obj_create(scr);
        lv_obj_remove_style_all(s_dots[i]);
        lv_obj_set_size(s_dots[i], 12, 12);
        lv_obj_set_style_radius(s_dots[i], LV_RADIUS_CIRCLE, 0);
        lv_obj_set_pos(s_dots[i], 209 + i * 25, 434);
        lv_obj_set_clickable(s_dots[i], false);
    }
    for (int i = 0; i < 3; i++) {
        s_zzz[i] = lv_label_create(scr);
        lv_label_set_text(s_zzz[i], "z");
        lv_obj_set_style_text_font(s_zzz[i], &lv_font_montserrat_32, 0);
        lv_obj_set_style_text_color(s_zzz[i], s_primary, 0);
        lv_obj_set_hidden(s_zzz[i], true);
    }
    screens_create(scr);   // over the face, under the caption
    s_caption = lv_label_create(scr);
    lv_obj_set_width(s_caption, BOARD_ROUND ? 300 : 400);
    lv_obj_set_style_text_color(s_caption, lv_color_white(), 0);
    lv_obj_set_style_text_font(s_caption, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_align(s_caption, LV_TEXT_ALIGN_CENTER, 0);
    lv_label_set_long_mode(s_caption, LV_LABEL_LONG_WRAP);
    lv_label_set_text(s_caption, "");
    lv_obj_align(s_caption, LV_ALIGN_BOTTOM_MID, 0, BOARD_ROUND ? -62 : -40);

    ring_create(scr);

    // The picture: over everything, black around it; a tap closes it.
    s_pic = lv_obj_create(scr);
    lv_obj_remove_style_all(s_pic);
    lv_obj_set_size(s_pic, W, H);
    lv_obj_set_style_bg_color(s_pic, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(s_pic, LV_OPA_COVER, 0);
    lv_obj_set_scrollable(s_pic, false);
    lv_obj_set_clickable(s_pic, true);
    lv_obj_add_event_cb(s_pic, on_pic_tap, LV_EVENT_CLICKED, NULL);
    s_pic_img = lv_image_create(s_pic);
    lv_obj_center(s_pic_img);
    lv_obj_set_clickable(s_pic_img, false);
    s_pic_gif = lv_gif_create(s_pic);
    lv_gif_set_color_format(s_pic_gif, LV_COLOR_FORMAT_RGB565);
    lv_obj_set_hidden(s_pic_gif, true);
    lv_obj_set_clickable(s_pic_gif, false);
    s_pic_via = lv_label_create(s_pic);
    lv_obj_set_style_text_font(s_pic_via, &lv_font_montserrat_16, 0);
    lv_obj_set_style_text_color(s_pic_via, lv_color_white(), 0);
    lv_obj_set_style_text_opa(s_pic_via, LV_OPA_70, 0);
    lv_obj_set_style_bg_color(s_pic_via, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(s_pic_via, LV_OPA_50, 0);
    lv_obj_set_style_pad_hor(s_pic_via, 6, 0);
    lv_obj_set_style_radius(s_pic_via, 4, 0);
    lv_label_set_text(s_pic_via, "via GIPHY");
    lv_obj_align(s_pic_via, LV_ALIGN_BOTTOM_MID, 0, -28);
    lv_obj_set_clickable(s_pic_via, false);
    lv_obj_set_hidden(s_pic_via, true);
    lv_obj_set_hidden(s_pic, true);

    s_rig = rig_for("facet");
    lv_timer_create(tick, 16, NULL);
#if BOARD_ROUND
    bsp_display_unlock();
#else
    turning_ready(lv_display_get_default());   // at boot, while there's internal RAM for it
    bsp_display_unlock();
    if (dev_rotation() > 0) apply_rotation(dev_rotation());
#endif
    xTaskCreatePinnedToCoreWithCaps(orient_task, "orient", 3072, NULL, 2, NULL, tskNO_AFFINITY, MALLOC_CAP_SPIRAM);
    return ESP_OK;
}

void face_set_awake(bool awake) { s_awake_pending = awake; }
int face_lit(void) { return s_lit; }
void face_brightness_changed(void) { s_bright_dirty = true; }
void face_set_persona(const persona_t *p) { s_settled = false; s_persona_pending = p; }
bool face_settled(void) { return s_settled; }
void face_swipe(int dir) { s_swipe_dir = dir; }
void face_set_state(face_state_t s) { s_state_pending = s; }
face_state_t face_get_state(void) { return s_state_pending; }
void face_set_expression(const char *expr) { s_expr_pending = expr; }
void face_caption(const char *text)
{
    strlcpy(s_caption_pending, text, sizeof(s_caption_pending));
    s_caption_dirty = true;
}

// Shows a picture over the face for ms (a tap closes it sooner). Takes px: w x h RGB565, malloc'd
// (PSRAM is fine). Any task.
void face_show_picture(uint16_t *px, int w, int h, int ms)
{
    taskENTER_CRITICAL(&s_pic_mux);
    uint16_t *old = s_pic_new;
    s_pic_new = px;
    s_pic_w = w; s_pic_h = h; s_pic_ms = ms;
    taskEXIT_CRITICAL(&s_pic_mux);
    free(old);                                    // one that never got shown
}
void face_hide_picture(void) { s_pic_hide = true; }

// Shows an animated GIF over the face for ms: path as LVGL opens it ("A:/storage/…"). Any task.
void face_show_gif(const char *path, int ms)
{
    taskENTER_CRITICAL(&s_pic_mux);
    strlcpy(s_pic_gif_new, path, sizeof(s_pic_gif_new));
    s_pic_ms = ms;
    taskEXIT_CRITICAL(&s_pic_mux);
}
