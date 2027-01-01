// What ST's VL53L7CX driver needs of the board: I2C reads and writes, and waiting. Each returns 0 when it went well.
#pragma once
#include <stdint.h>
#include "driver/i2c_master.h"

#define VL53L7CX_NB_TARGET_PER_ZONE 1U

typedef struct {
    uint16_t address;
    i2c_master_dev_handle_t handle;
} VL53L7CX_Platform;

uint8_t VL53L7CX_RdByte(VL53L7CX_Platform *p, uint16_t reg, uint8_t *value);
uint8_t VL53L7CX_WrByte(VL53L7CX_Platform *p, uint16_t reg, uint8_t value);
uint8_t VL53L7CX_RdMulti(VL53L7CX_Platform *p, uint16_t reg, uint8_t *data, uint32_t n);
uint8_t VL53L7CX_WrMulti(VL53L7CX_Platform *p, uint16_t reg, uint8_t *data, uint32_t n);
void VL53L7CX_SwapBuffer(uint8_t *data, uint16_t n);
uint8_t VL53L7CX_WaitMs(VL53L7CX_Platform *p, uint32_t ms);
