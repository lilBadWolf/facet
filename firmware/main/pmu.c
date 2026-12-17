// AXP2101 power chip. The BSP never touches it, so it runs on its power-on defaults.
// The radio's start-up spike made it cut power on a hub-powered board (screen dark, USB gone),
// so this raises the USB input limit before Wi-Fi starts, and logs why the last power-off
// happened, which tells a weak supply from a bad battery from a long press on PWR.
#include "pmu.h"
#include "bsp/esp-bsp.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_log.h"

static const char *TAG = "pmu";

#define AXP2101_ADDR      0x34
#define REG_PWRON_STATUS  0x20
#define REG_PWROFF_STATUS 0x21
#define REG_INPUT_CUR_LIM 0x16   // bits 2:0: 100, 500, 900, 1000, 1500, 2000 mA
#define VBUS_LIMIT_2000MA 5

static i2c_master_dev_handle_t s_dev;

static int rd(uint8_t reg)
{
    uint8_t v;
    return i2c_master_transmit_receive(s_dev, &reg, 1, &v, 1, 100) == ESP_OK ? v : -1;
}

static esp_err_t wr(uint8_t reg, uint8_t v)
{
    uint8_t b[2] = {reg, v};
    return i2c_master_transmit(s_dev, b, 2, 100);
}

static void log_sources(void)
{
    static const char *off[8] = {"PWR pulled down", "software", "PWR held low", "VSYS under-voltage",
                                 "VBUS over-voltage", "DCDC under-voltage", "DCDC over-voltage",
                                 "over-temperature"};
    static const char *on[6] = {"PWR key", "battery inserted", "VBUS inserted", "battery charging",
                                "battery removed", "EN pin"};
    int r_on = rd(REG_PWRON_STATUS), r_off = rd(REG_PWROFF_STATUS);
    for (int b = 0; b < 6 && r_on > 0; b++)
        if (r_on & (1 << b)) ESP_LOGI(TAG, "powered on by: %s", on[b]);
    for (int b = 0; b < 8 && r_off > 0; b++)
        if (r_off & (1 << b)) ESP_LOGW(TAG, "last power-off: %s", off[b]);
}

esp_err_t pmu_init(void)
{
    ESP_RETURN_ON_ERROR(bsp_i2c_init(), TAG, "i2c");
    i2c_device_config_t dev = {
        .dev_addr_length = I2C_ADDR_BIT_LEN_7,
        .device_address = AXP2101_ADDR,
        .scl_speed_hz = 400000,
    };
    ESP_RETURN_ON_ERROR(i2c_master_bus_add_device(bsp_i2c_get_handle(), &dev, &s_dev), TAG, "add");

    log_sources();
    int lim = rd(REG_INPUT_CUR_LIM);
    if (lim < 0) {
        ESP_LOGE(TAG, "AXP2101 not answering at 0x%02x", AXP2101_ADDR);
        return ESP_ERR_NOT_FOUND;
    }
    if ((lim & 0x07) != VBUS_LIMIT_2000MA)
        ESP_RETURN_ON_ERROR(wr(REG_INPUT_CUR_LIM, (lim & 0xF8) | VBUS_LIMIT_2000MA), TAG, "limit");
    ESP_LOGI(TAG, "USB input limit: was setting %d, now 2000 mA", lim & 0x07);
    return ESP_OK;
}
