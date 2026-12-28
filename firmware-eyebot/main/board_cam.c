// The ESP32-CAM: the red LED on the back (GPIO33, lit when low) and the camera's power pin.
#include "driver/gpio.h"
#include "board.h"

#define PIN_STATUS 33
#define PIN_PWDN 32

void board_start(void)
{
    gpio_set_direction(PIN_STATUS, GPIO_MODE_OUTPUT);
    gpio_set_level(PIN_STATUS, 1);
}

void board_led(bool on) { gpio_set_level(PIN_STATUS, !on); }

void board_cam_power(bool on)
{
    gpio_reset_pin(PIN_PWDN);
    gpio_set_direction(PIN_PWDN, GPIO_MODE_OUTPUT);
    gpio_set_level(PIN_PWDN, !on);
}
