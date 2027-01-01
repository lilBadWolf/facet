idf_component_register(SRCS "src/vl53l7cx_api.c" "src/vl53l7cx_buffers.c" "src/platform.c"
                       INCLUDE_DIRS "include" REQUIRES esp_driver_i2c PRIV_REQUIRES freertos)
# What the sensor isn't asked for. PUBLIC: these shape the results struct, so everyone must agree.
target_compile_definitions(${COMPONENT_LIB} PUBLIC
    VL53L7CX_DISABLE_AMBIENT_PER_SPAD VL53L7CX_DISABLE_NB_SPADS_ENABLED VL53L7CX_DISABLE_SIGNAL_PER_SPAD
    VL53L7CX_DISABLE_RANGE_SIGMA_MM VL53L7CX_DISABLE_REFLECTANCE_PERCENT VL53L7CX_DISABLE_MOTION_INDICATOR)
