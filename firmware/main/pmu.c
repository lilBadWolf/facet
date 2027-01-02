// AXP2101 power chip. The BSP never touches it, so it runs on its power-on defaults.
// The radio's start-up spike made it cut power on a hub-powered board (screen dark, USB gone),
// so this raises the USB input limit before Wi-Fi starts, and logs why the last power-off
// happened, which tells a weak supply from a bad battery from a long press on PWR.
#include "pmu.h"
#include "board.h"
#include "bsp/esp-bsp.h"
#include "driver/i2c_master.h"
#include "esp_check.h"
#include "esp_log.h"
#include <math.h>

static const char *TAG = "pmu";

#define AXP2101_ADDR      0x34
#define REG_PWRON_STATUS  0x20
#define REG_PWROFF_STATUS 0x21
#define REG_INPUT_CUR_LIM 0x16   // bits 2:0: 100, 500, 900, 1000, 1500, 2000 mA
#define VBUS_LIMIT_2000MA 5

// Charging (from XPowersLib's XPowersAXP2101): currents in 25 mA steps to 200 mA, then 100 mA steps from 300 mA.
#define REG_PRECHARGE     0x61   // bits 3:0
#define REG_CHARGE        0x62   // bits 4:0
#define REG_CHARGE_END    0x63   // bits 3:0, bit 4: stop there
#define REG_CHARGE_VOLT   0x64   // bits 2:0: 1 4.0 V, 2 4.1, 3 4.2, 4 4.35, 5 4.4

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

static int charge_ma(void)
{
    int v = rd(REG_CHARGE);
    if (v < 0) return -1;
    v &= 0x1F;
    return v <= 8 ? v * 25 : (v - 6) * 100;
}

// The round case only has room for a small cell (Miss Minutes': 320 mAh): charge it at 200 mA, well under
// its capacity an hour (the next step, 300, is close to it), to 4.2 V. Other boards keep the chip's own setting.
static void gentle_charge(void)
{
    static const struct { uint8_t reg, mask, v; } set[] = {
        {REG_PRECHARGE, 0x0F, 1}, {REG_CHARGE, 0x1F, 8}, {REG_CHARGE_END, 0x1F, 0x10 | 1}, {REG_CHARGE_VOLT, 0x07, 3} };
    int was = charge_ma();
    for (int i = 0; i < 4; i++) {
        int v = rd(set[i].reg);
        if (v < 0 || wr(set[i].reg, (v & ~set[i].mask) | set[i].v) != ESP_OK) ESP_LOGE(TAG, "charge setting 0x%02x failed", set[i].reg);
    }
    ESP_LOGI(TAG, "battery charging: was %d mA, now %d mA", was, charge_ma());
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

// ---- what it measures: battery, USB input, the system rail, its own temperature ----
#define REG_STATUS1   0x00   // bit 5 VBUS good, bit 3 battery present
#define REG_STATUS2   0x01   // bits 6:5: 01 charging, 10 discharging; bits 2:0 charger state
#define REG_ADC_EN    0x30   // bit 0 battery V, 2 VBUS V, 3 VSYS V, 4 die temperature
#define REG_GAUGE     0x18   // bit 3: the fuel gauge on
#define REG_VBAT_H    0x34
#define REG_VBUS_H    0x38
#define REG_VSYS_H    0x3A
#define REG_TDIE_H    0x3C
#define REG_BAT_PCT   0xA4

static int rd14(uint8_t reg_h, uint8_t mask)
{
    int h = rd(reg_h), l = rd(reg_h + 1);
    return h < 0 || l < 0 ? -1 : ((h & mask) << 8) | l;
}

static void measure(void)
{
    static bool measuring;
    if (!measuring) {
        int a = rd(REG_ADC_EN), g = rd(REG_GAUGE);
        if (a >= 0) wr(REG_ADC_EN, a | 0x1D);
        if (g >= 0) wr(REG_GAUGE, g | 0x08);
        measuring = true;
    }
}

cJSON *pmu_json(void)
{
    if (!s_dev) return NULL;
    measure();
    int s1 = rd(REG_STATUS1), s2 = rd(REG_STATUS2);
    if (s1 < 0 || s2 < 0) return NULL;
    static const char *state[8] = {"trickle", "pre-charge", "charging", "topping off", "full", "not charging", "?", "?"};
    bool bat = s1 & 0x08, usb = s1 & 0x20;
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "battery", bat);
    cJSON_AddBoolToObject(o, "usb", usb);
    if (bat) {
        int pct = rd(REG_BAT_PCT), mv = rd14(REG_VBAT_H, 0x1F);
        if (pct >= 0 && pct <= 100) cJSON_AddNumberToObject(o, "percent", pct);
        if (mv > 0) cJSON_AddNumberToObject(o, "battery_mv", mv);
        int c = (s2 >> 5) & 3;
        cJSON_AddBoolToObject(o, "charging", c == 1);
        cJSON_AddStringToObject(o, "charger", c == 2 ? "discharging" : state[s2 & 7]);
    }
    int ma = charge_ma();
    if (ma >= 0) cJSON_AddNumberToObject(o, "charge_ma", ma);      // the most it charges at
    int vbus = rd14(REG_VBUS_H, 0x3F), vsys = rd14(REG_VSYS_H, 0x3F), t = rd14(REG_TDIE_H, 0x3F);
    if (usb && vbus > 0) cJSON_AddNumberToObject(o, "usb_mv", vbus);
    if (vsys > 0) cJSON_AddNumberToObject(o, "system_mv", vsys);
    if (t > 0) cJSON_AddNumberToObject(o, "temperature_c", round((22.0 + (7274 - t) / 20.0) * 10) / 10);
    return o;
}

// ---- the PWR button: the chip latches each press and release ----
#define REG_KEY_TIMES 0x27   // bits 3:2: how long PWR is held to power off: 4, 6, 8, 10 s
#define REG_INT_EN2   0x41   // bit 1 PWR pressed, bit 0 PWR released
#define REG_INT_ST2   0x49   // the same bits, latched; writing 1 clears

void pmu_key_init(void)
{
    if (!s_dev) return;
    int t = rd(REG_KEY_TIMES), en = rd(REG_INT_EN2);
    if (t >= 0) wr(REG_KEY_TIMES, (t & ~0x03) | 0x0C);   // and a short press switches on (bits 1:0: 128 ms)
    if (en >= 0) wr(REG_INT_EN2, en | 0x03);
    wr(REG_INT_ST2, 0x03);
}

bool pmu_key_down(void)
{
    static bool down;
    static int gone;                   // pressed and released between two looks: down for one of them
    if (!s_dev) return false;
    if (gone && !--gone) down = false;
    int st = rd(REG_INT_ST2);
    if (st <= 0 || !(st & 0x03)) return down;
    wr(REG_INT_ST2, st & 0x03);
    if ((st & 0x03) == 0x03) { down = !down; if (down) gone = 4; else gone = 0; }   // both: a quick tap, or let go and pressed again
    else { down = st & 0x02; gone = 0; }
    return down;
}

pmu_state_t pmu_state(void)
{
    pmu_state_t b = { .percent = -1 };
    if (!s_dev) return b;
    measure();
    int s1 = rd(REG_STATUS1), s2 = rd(REG_STATUS2);
    if (s1 < 0 || s2 < 0 || !(s1 & 0x08)) return b;
    b.fitted = true;
    b.usb = s1 & 0x20;
    b.charging = ((s2 >> 5) & 3) == 1;
    int pct = rd(REG_BAT_PCT), mv = rd14(REG_VBAT_H, 0x1F);
    if (pct >= 0 && pct <= 100 && mv > 2500) b.percent = pct;      // no voltage yet: it has only just begun to measure
    return b;
}

bool pmu_on_battery(void)
{
    int s1 = s_dev ? rd(REG_STATUS1) : -1;
    return s1 >= 0 && (s1 & 0x08) && !(s1 & 0x20);
}

#define REG_COMMON 0x10      // bit 0: power off now
void pmu_off(void)
{
    int v = s_dev ? rd(REG_COMMON) : -1;
    ESP_LOGI(TAG, "switching off");
    if (v >= 0) wr(REG_COMMON, v | 0x01);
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
    if (BOARD_ROUND) gentle_charge();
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
