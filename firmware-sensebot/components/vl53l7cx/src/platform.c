#include "platform.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define CHUNK 240            // the sensor counts its registers up by itself, so a long block goes in pieces
#define TIMEOUT_MS 100

uint8_t VL53L7CX_WrMulti(VL53L7CX_Platform *p, uint16_t reg, uint8_t *data, uint32_t n)
{
    while (n) {
        uint32_t k = n < CHUNK ? n : CHUNK;
        uint8_t a[2] = { reg >> 8, reg & 0xff };
        i2c_master_transmit_multi_buffer_info_t part[2] = {
            { .write_buffer = a, .buffer_size = 2 }, { .write_buffer = data, .buffer_size = k },
        };
        if (i2c_master_multi_buffer_transmit(p->handle, part, 2, TIMEOUT_MS) != ESP_OK) return 1;
        reg += k; data += k; n -= k;
    }
    return 0;
}

uint8_t VL53L7CX_RdMulti(VL53L7CX_Platform *p, uint16_t reg, uint8_t *data, uint32_t n)
{
    while (n) {
        uint32_t k = n < CHUNK ? n : CHUNK;
        uint8_t a[2] = { reg >> 8, reg & 0xff };
        if (i2c_master_transmit_receive(p->handle, a, 2, data, k, TIMEOUT_MS) != ESP_OK) return 1;
        reg += k; data += k; n -= k;
    }
    return 0;
}

uint8_t VL53L7CX_WrByte(VL53L7CX_Platform *p, uint16_t reg, uint8_t value) { return VL53L7CX_WrMulti(p, reg, &value, 1); }
uint8_t VL53L7CX_RdByte(VL53L7CX_Platform *p, uint16_t reg, uint8_t *value) { return VL53L7CX_RdMulti(p, reg, value, 1); }

void VL53L7CX_SwapBuffer(uint8_t *data, uint16_t n)
{
    for (uint32_t i = 0; i + 3 < n; i += 4) {
        uint8_t a = data[i], b = data[i + 1];
        data[i] = data[i + 3]; data[i + 1] = data[i + 2]; data[i + 2] = b; data[i + 3] = a;
    }
}

uint8_t VL53L7CX_WaitMs(VL53L7CX_Platform *p, uint32_t ms)
{
    (void)p;
    vTaskDelay(ms / portTICK_PERIOD_MS + 1);      // at least that long, never nothing
    return 0;
}
