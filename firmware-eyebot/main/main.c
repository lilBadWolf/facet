// EyeBot: starts Wi-Fi and the USB Wi-Fi setup first (the web flasher asks within seconds of a
// reset), then the camera, the web server, RTSP and motion detection. The red LED on the back
// (GPIO33, lit when low) blinks while it has no network and stays off once it has.
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "esp_log.h"
#include "nvs_flash.h"
#include "eyebot.h"
#include "facet_near.h"

#define PIN_STATUS 33

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    gpio_set_direction(PIN_STATUS, GPIO_MODE_OUTPUT);
    gpio_set_level(PIN_STATUS, 1);

    net_start();
    improv_start();
    eye_start();
    server_start();
    rtsp_start();
    motion_start();

    for (bool on = false;; on = !on) {
        gpio_set_level(PIN_STATUS, net_connected() ? 1 : !on);
        if (on && net_connected()) near_send(dev_name());   // tells a Facet passing by it's near
        vTaskDelay(pdMS_TO_TICKS(500));
    }
}
