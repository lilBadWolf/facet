// EyeBot: starts Wi-Fi and the USB Wi-Fi setup first (the web flasher asks within seconds of a
// reset), then the camera, the web server, RTSP and motion detection; on the board with sound, the
// speaker and microphones too. The status light blinks while it has no network. Once it has, it's off,
// or on while the microphones may be listening.
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "board.h"
#include "eyebot.h"
#include "sound.h"
#include "facet_near.h"

#if HAS_SOUND
static void *json_alloc(size_t n) { return heap_caps_malloc(n, MALLOC_CAP_SPIRAM); }
#endif

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
#if HAS_SOUND
    // JSON in PSRAM: the song list alone is thousands of small pieces.
    cJSON_InitHooks(&(cJSON_Hooks){ .malloc_fn = json_alloc, .free_fn = heap_caps_free });
#endif
    board_start();

    net_start();
    improv_start();
    eye_start();
    server_start();
    rtsp_start();
    motion_start();
#if HAS_SOUND
    sound_start();
#endif

    for (bool on = false;; on = !on) {
        bool ear = false;
#if HAS_SOUND
        sound_settings_t s;
        sound_settings(&s);
        ear = s.listen;
#endif
        board_led(net_connected() ? ear : on);
        if (on && net_connected()) near_send(dev_name());   // tells a Facet passing by it's near
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
