// Turning the face to any angle on a round screen. LVGL only turns in quarters, so here it draws the
// face upright and what it draws is kept as a whole picture (s_pic). What goes to the screen is that
// picture turned: all of it while the angle changes, else just the part that changed.
#include "board.h"
#if BOARD_ROUND
#include "round.h"
#include <math.h>
#include <string.h>
#include "driver/spi_master.h"
#include "esp_check.h"
#include "esp_heap_caps.h"
#include "esp_lcd_co5300.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "lvgl_private.h"   // the draw buffers' stride

static const char *TAG = "round";
#define N      BSP_LCD_H_RES
#define STRIDE (N + 2)               // a spare column and row, for blending with the next pixel
#define LINES  20                    // rows sent at once; even, as the panel wants
#define SMOOTH_MAX 45000             // pixels: a bigger part is sent unblended, to keep up

static esp_lcd_panel_handle_t s_panel;
static SemaphoreHandle_t s_free;     // strips not on their way to the panel
static uint16_t *s_pic;              // N x N, as LVGL draws it
static uint16_t *s_strip[2];
static int s_next;
static int16_t s_half[N];            // per row, half the width of the disc
static float s_deg;                  // showing now
static volatile float s_want = NAN;  // not known yet
static bool s_moving;
static lv_area_t s_part;             // drawn, not sent yet
static bool s_part_any;

static bool sent(esp_lcd_panel_io_handle_t io, esp_lcd_panel_io_event_data_t *e, void *ctx)
{
    BaseType_t woke = pdFALSE;
    xSemaphoreGiveFromISR(s_free, &woke);
    return woke == pdTRUE;
}

float round_deg(void) { return s_deg; }
void round_want(float deg) { s_want = deg; }

static inline uint16_t swap16(uint32_t p) { return (uint16_t)(p << 8 | (p & 0xFFFF) >> 8); }   // as the panel takes it

// Four neighbours blended; fu, fv: 0..31 of the way to the next. The colours spread out so that all
// three blend in one multiplication.
#define SPREAD(p) (((p) | (uint32_t)(p) << 16) & 0x07E0F81Fu)
static inline uint16_t blend(const uint16_t *p, uint32_t fu, uint32_t fv)
{
    uint32_t a = SPREAD(p[0]), b = SPREAD(p[1]), c = SPREAD(p[STRIDE]), d = SPREAD(p[STRIDE + 1]);
    a = (a + ((b - a) * fu >> 5)) & 0x07E0F81Fu;
    c = (c + ((d - c) * fu >> 5)) & 0x07E0F81Fu;
    a = (a + ((c - a) * fv >> 5)) & 0x07E0F81Fu;
    return swap16(a | a >> 16);
}

// Sends the screen's x1..x2, y1..y2 (even start, odd end), turned from the picture.
static void send(int x1, int y1, int x2, int y2, bool smooth)
{
    float r = s_deg * (float)M_PI / 180;
    int32_t co = (int32_t)lroundf(cosf(r) * 65536), si = (int32_t)lroundf(sinf(r) * 65536);
    const int32_t mid = (N - 1) * 32768;                 // the centre, 16.16
    int w = x2 - x1 + 1;
    for (int y0 = y1; y0 <= y2; y0 += LINES) {
        int rows = y2 - y0 + 1 < LINES ? y2 - y0 + 1 : LINES;
        if (!xSemaphoreTake(s_free, pdMS_TO_TICKS(250))) ESP_LOGW(TAG, "a strip never finished sending");   // carry on: don't hang the face
        uint16_t *out = s_strip[s_next];
        s_next ^= 1;
        for (int y = y0; y < y0 + rows; y++, out += w) {
            int from = N / 2 - s_half[y], to = N / 2 - 1 + s_half[y];      // inside the disc
            if (from < x1) from = x1;
            if (to > x2) to = x2;
            if (from > to) { memset(out, 0, w * 2); continue; }
            memset(out, 0, (from - x1) * 2);
            memset(out + to + 1 - x1, 0, (x2 - to) * 2);
            // Where this row's first pixel comes from: turned back about the centre. In half pixels,
            // as the centre falls between two.
            int32_t dx = 2 * from - (N - 1), dy = 2 * y - (N - 1);
            int32_t u = mid + (dx * co + dy * si) / 2, v = mid + (dy * co - dx * si) / 2;
            uint16_t *o = out + from - x1, *end = out + to + 1 - x1;
            if (smooth) {
                for (; o < end; o++, u += co, v -= si)
                    *o = blend(s_pic + (v >> 16) * STRIDE + (u >> 16), (u >> 11) & 31, (v >> 11) & 31);
            } else {
                u += 32768; v += 32768;
                for (; o < end; o++, u += co, v -= si) *o = swap16(s_pic[(v >> 16) * STRIDE + (u >> 16)]);
            }
        }
        if (esp_lcd_panel_draw_bitmap(s_panel, x1, y0, x2 + 1, y0 + rows, s_strip[s_next ^ 1]) != ESP_OK) xSemaphoreGive(s_free);
    }
}

static void send_all(bool smooth) { send(0, 0, N - 1, N - 1, smooth); }

// The part of the screen where a part of the picture ends up.
static void send_part(void)
{
    if (!s_part_any) return;
    s_part_any = false;
    float r = s_deg * (float)M_PI / 180, c = cosf(r), s = sinf(r), mid = (N - 1) / 2.f;
    float cx = (s_part.x1 + s_part.x2) / 2.f - mid, cy = (s_part.y1 + s_part.y2) / 2.f - mid;
    float hw = (s_part.x2 - s_part.x1) / 2.f + 1.5f, hh = (s_part.y2 - s_part.y1) / 2.f + 1.5f;
    float x = mid + cx * c - cy * s, y = mid + cx * s + cy * c;
    float ex = hw * fabsf(c) + hh * fabsf(s), ey = hw * fabsf(s) + hh * fabsf(c);
    int x1 = LV_MAX((int)floorf(x - ex), 0) & ~1, y1 = LV_MAX((int)floorf(y - ey), 0) & ~1;
    int x2 = LV_MIN((int)ceilf(x + ex) | 1, N - 1), y2 = LV_MIN((int)ceilf(y + ey) | 1, N - 1);
    if (x1 < x2 && y1 < y2) send(x1, y1, x2, y2, (x2 - x1) * (y2 - y1) <= SMOOTH_MAX);
}

// LVGL's drawing, a strip at a time: into the picture. Strips that follow on from one another go to
// the screen together.
static void flush(lv_display_t *disp, const lv_area_t *a, uint8_t *px)
{
    int w = lv_area_get_width(a);
    uint32_t stride = disp->buf_act->header.stride;
    for (int y = a->y1; y <= a->y2; y++, px += stride) memcpy(s_pic + y * STRIDE + a->x1, px, w * 2);
    if (!s_moving) {                                    // moving: all of it goes with the next step
        if (s_part_any && s_part.x1 == a->x1 && s_part.x2 == a->x2 && s_part.y2 + 1 == a->y1) s_part.y2 = a->y2;
        else { send_part(); s_part = *a; s_part_any = true; }
        if (lv_display_flush_is_last(disp)) send_part();
    }
    lv_display_flush_ready(disp);
}

// Eases towards the wanted angle. A degree or two of drift or trembling doesn't set it off.
#define START_DEG 2.5f
#define STOP_DEG  0.4f
void round_step(float dt)
{
    static int frames;
    static int64_t since, busy;
    static bool begun;
    if (isnan(s_want)) return;
    if (!begun) { begun = true; s_deg = fmodf(s_want + 720, 360); send_all(true); return; }   // starts out level
    float off = remainderf(s_want - s_deg, 360);
    if (!s_moving) {
        if (fabsf(off) < START_DEG) return;
        s_moving = true;
        s_part_any = false;
        frames = 0; busy = 0; since = esp_timer_get_time();
    }
    bool there = fabsf(off) < STOP_DEG;
    s_deg = there ? s_want : s_deg + off * (1 - expf(-dt * 9));
    s_deg = fmodf(s_deg + 720, 360);
    int64_t t = esp_timer_get_time();
    send_all(there);
    busy += esp_timer_get_time() - t;
    frames++;
    if (there) {
        s_moving = false;
        ESP_LOGI(TAG, "turned to %d° in %d frames, %d ms each, %d a second", (int)s_deg, frames, (int)(busy / frames / 1000),
                 (int)(frames * 1000000LL / (esp_timer_get_time() - since + 1)));
    }
}

static esp_lcd_panel_io_handle_t s_io;

// The BSP's settings, with only the pause the CO5300 needs after leaving sleep (120 ms).
esp_err_t round_panel(size_t max_transfer, esp_lcd_panel_handle_t *panel, esp_lcd_panel_io_handle_t *io)
{
    const co5300_lcd_init_cmd_t cmds[] = {
        {0xFE, (uint8_t[]){0x20}, 1, 0}, {0x19, (uint8_t[]){0x10}, 1, 0}, {0x1C, (uint8_t[]){0xA0}, 1, 0},
        {0xFE, (uint8_t[]){0x00}, 1, 0}, {0xC4, (uint8_t[]){0x80}, 1, 0}, {0x3A, (uint8_t[]){0x55}, 1, 0},
        {0x35, (uint8_t[]){0x00}, 1, 0}, {0x53, (uint8_t[]){0x20}, 1, 0}, {0x51, (uint8_t[]){0x00}, 1, 0},   // dark until there's a face
        {0x63, (uint8_t[]){0xFF}, 1, 0},
        {0x2A, (uint8_t[]){0x00, 0x06, 0x01, 0xD7}, 4, 0}, {0x2B, (uint8_t[]){0x00, 0x00, 0x01, 0xD1}, 4, 0},
        {0x11, NULL, 0, 130}, {0x29, NULL, 0, 20},
    };
    const spi_bus_config_t bus = CO5300_PANEL_BUS_QSPI_CONFIG(BSP_LCD_PCLK, BSP_LCD_DATA0, BSP_LCD_DATA1, BSP_LCD_DATA2,
                                                              BSP_LCD_DATA3, max_transfer);
    ESP_RETURN_ON_ERROR(spi_bus_initialize(BSP_LCD_SPI_NUM, &bus, SPI_DMA_CH_AUTO), TAG, "bus");
    esp_lcd_panel_io_spi_config_t ioc = CO5300_PANEL_IO_QSPI_CONFIG(BSP_LCD_CS, NULL, NULL);
    ioc.trans_queue_depth = CONFIG_BSP_LCD_TRANS_QUEUE_DEPTH;
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_io_spi((esp_lcd_spi_bus_handle_t)BSP_LCD_SPI_NUM, &ioc, &s_io), TAG, "io");
    co5300_vendor_config_t vendor = {.init_cmds = cmds, .init_cmds_size = sizeof(cmds) / sizeof(*cmds), .flags = {.use_qspi_interface = 1}};
    const esp_lcd_panel_dev_config_t dev = {.reset_gpio_num = BSP_LCD_RST, .rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB,
                                            .bits_per_pixel = BSP_LCD_BITS_PER_PIXEL, .vendor_config = &vendor};
    ESP_RETURN_ON_ERROR(esp_lcd_new_panel_co5300(s_io, &dev, panel), TAG, "panel");
    esp_lcd_panel_set_gap(*panel, 0x06, 0);
    esp_lcd_panel_reset(*panel);
    ESP_RETURN_ON_ERROR(esp_lcd_panel_init(*panel), TAG, "init");
    esp_lcd_panel_disp_on_off(*panel, true);
    *io = s_io;
    return ESP_OK;
}

void round_brightness(int percent)
{
    uint8_t v = (uint8_t)(LV_CLAMP(0, percent, 100) * 255 / 100);
    esp_lcd_panel_io_tx_param(s_io, 0x02 << 24 | 0x51 << 8, &v, 1);
}

esp_err_t round_init(lv_display_t *disp, esp_lcd_panel_handle_t panel, esp_lcd_panel_io_handle_t io)
{
    s_panel = panel;
    s_pic = heap_caps_calloc(STRIDE * STRIDE, 2, MALLOC_CAP_SPIRAM);
    for (int i = 0; i < 2; i++) s_strip[i] = heap_caps_malloc(N * LINES * 2, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    s_free = xSemaphoreCreateCounting(2, 2);
    if (!s_pic || !s_strip[0] || !s_strip[1] || !s_free) { ESP_LOGE(TAG, "no memory"); return ESP_ERR_NO_MEM; }
    for (int y = 0; y < N; y++) {
        float dy = y - (N - 1) / 2.f, r = (N - 1) / 2.f;
        s_half[y] = (int16_t)sqrtf(r * r - dy * dy);
    }
    const esp_lcd_panel_io_callbacks_t cbs = {.on_color_trans_done = sent};     // instead of the adapter's
    esp_err_t err = esp_lcd_panel_io_register_event_callbacks(io, &cbs, NULL);
    if (err == ESP_OK) lv_display_set_flush_cb(disp, flush);
    return err;
}
#endif
