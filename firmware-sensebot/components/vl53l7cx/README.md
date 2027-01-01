# VL53L7CX driver

STMicroelectronics' Ultra Lite Driver 2.0.0 for the VL53L7CX (BSD 3-Clause, see [LICENSE](LICENSE)), as packed in
[grrtzm/vl53l7cx-library](https://github.com/grrtzm/vl53l7cx-library) 1.0.6. `vl53l7cx_api.*` and
`vl53l7cx_buffers.*` (the sensor's own program, loaded into it at every start) are unchanged.

`platform.h` and `platform.c` are ours: they use the bus `main/tof.c` opens, and round every wait up to a whole
tick (1 ms would otherwise be no wait at all at 100 ticks a second).
