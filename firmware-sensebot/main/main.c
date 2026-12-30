// SenseBot: starts Wi-Fi and the USB Wi-Fi setup first (the web flasher asks within seconds
// of a reset), then the sensors, the web server and the presence reports. The blue LED blinks
// while there's no network, and flashes briefly every few seconds once there is. Plugged into a
// piFacet, it's that one's own sensors (usb.c): no Wi-Fi, no Bluetooth, everything over the cable.
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "driver/gpio.h"
#include "nvs_flash.h"
#include "sensor.h"
#include "facet_near.h"

void app_main(void)
{
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase();
        nvs_flash_init();
    }
    gpio_reset_pin(PIN_LED);
    gpio_set_direction(PIN_LED, GPIO_MODE_OUTPUT);
    gpio_set_level(PIN_LED, 1);

    usb_recall();
    net_radio(!usb_owned());
    report_start();      // settings first: the announcement reads them
    net_start();
    link_start();        // ESP-NOW rides the Wi-Fi radio
    board_start();       // the Facet board's own sensors, for the dashboard
    improv_start();
    dht_start();
    tof_start();
    radar_start();
    gps_start();
    server_start();

    for (int t = 0;; t++) {
        net_radio(!usb_owned());
        usb_remember();
        bool on = net_connected() || usb_owned() ? (t % 10 == 0) : (t & 1);
        gpio_set_level(PIN_LED, on ? 0 : 1);
        if (usb_owned()) near_stop();
        else if (t % 10 == 9 && net_connected()) near_send(dev_name());   // tells a Facet passing by it's near
        vTaskDelay(pdMS_TO_TICKS(300));
    }
}
