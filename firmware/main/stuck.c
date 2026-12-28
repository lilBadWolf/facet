// Watches the task that draws the face. If it stops for 10 seconds, where it stopped is kept (over the
// restart in RTC memory, then in flash) for GET /api/info "stuck", and the board restarts: a face that
// neither moves nor hears a touch is no use to anyone. Read the addresses with xtensa-esp32s3-elf-addr2line.
#include "stuck.h"
#include <stdio.h>
#include <string.h>
#include "esp_attr.h"
#include "esp_cpu_utils.h"
#include "esp_debug_helpers.h"
#include "esp_log.h"
#include "esp_private/freertos_debug.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/xtensa_context.h"
#include "nvs.h"

static const char *TAG = "stuck";
#define MAGIC 0x57AC4B0F
static RTC_NOINIT_ATTR struct { uint32_t magic; char where[240]; } s_kept;
static char s_last[240];                 // the last time it happened, from flash
static TaskHandle_t volatile s_task;
static volatile int s_quiet;             // seconds since the last tick

void stuck_tick(void)
{
    if (!s_task) s_task = xTaskGetCurrentTaskHandle();
    s_quiet = 0;
}

const char *stuck_last(void) { return s_last; }

static void restart(void *arg) { vTaskDelay(pdMS_TO_TICKS(300)); esp_restart(); }

static void every_second(void *arg)
{
    if (!s_task || ++s_quiet != 10) return;
    static const char *const names[] = {"running", "ready", "blocked", "suspended", "deleted"};
    eTaskState st = eTaskGetState(s_task);
    vTaskSuspend(s_task);                // so that its registers are all on its stack
    vTaskDelay(2);
    TaskSnapshot_t snap;
    int n = snprintf(s_kept.where, sizeof(s_kept.where), "%lld s, %s:", (long long)(esp_timer_get_time() / 1000000),
                     st < 5 ? names[st] : "?");
    if (vTaskGetSnapshot(s_task, &snap) == pdTRUE) {
        const XtExcFrame *x = (const XtExcFrame *)snap.pxTopOfStack;
        esp_backtrace_frame_t f = {.pc = x->pc, .sp = x->a1, .next_pc = x->a0};
        do n += snprintf(s_kept.where + n, sizeof(s_kept.where) - n, " %lx", (unsigned long)esp_cpu_process_stack_pc(f.pc));
        while (n < (int)sizeof(s_kept.where) - 10 && f.next_pc && esp_backtrace_get_next_frame(&f));
    }
    s_kept.magic = MAGIC;
    ESP_LOGE(TAG, "the face stopped: %s", s_kept.where);
    xTaskCreate(restart, "restart", 4096, NULL, 5, NULL);
}

void stuck_init(void)
{
    nvs_handle_t h;
    if (nvs_open("dev", NVS_READWRITE, &h) == ESP_OK) {
        if (s_kept.magic == MAGIC) {
            s_kept.where[sizeof(s_kept.where) - 1] = 0;
            nvs_set_str(h, "stuck", s_kept.where);
            nvs_commit(h);
        }
        size_t n = sizeof(s_last);
        if (nvs_get_str(h, "stuck", s_last, &n) != ESP_OK) s_last[0] = 0;
        nvs_close(h);
    }
    s_kept.magic = 0;
    const esp_timer_create_args_t a = {.callback = every_second, .name = "stuck", .skip_unhandled_events = true};
    esp_timer_handle_t t;
    if (esp_timer_create(&a, &t) == ESP_OK) esp_timer_start_periodic(t, 1000000);
}
