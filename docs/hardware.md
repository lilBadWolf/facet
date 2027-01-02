# Hardware: Waveshare ESP32-S3-Touch-AMOLED-2.16

Sources: the [Waveshare docs](https://docs.waveshare.com/ESP32-S3-Touch-AMOLED-2.16),
the [schematic](https://files.waveshare.com/wiki/ESP32-S3-Touch-AMOLED-2.16/ESP32-S3-Touch-AMOLED-2.16-Schematic.pdf)
and the [example repo](https://github.com/waveshareteam/ESP32-S3-Touch-AMOLED-2.16).
A shallow clone of the examples is in `vendor/waveshare-examples` (gitignored).

> Pin numbers below are copied from Waveshare's wiki tables and have **not** been checked
> against the schematic. The firmware doesn't hard-code them: it uses Waveshare's BSP
> component (`waveshare/esp32_s3_touch_amoled_2_16` ^2.0.1), which owns the pin map.

## Core

| | |
|---|---|
| SoC | ESP32-S3R8: dual-core Xtensa LX7 @ 240 MHz, vector (PIE) instructions |
| Memory | 512 KB SRAM, **8 MB octal PSRAM**, **16 MB flash** |
| Radio | 2.4 GHz Wi-Fi 4, Bluetooth 5 LE, onboard antenna |
| Display | 2.16" AMOLED, **480×480**, 16.7M colors, CO5300 driver over **QSPI** |
| Touch | CST9220 capacitive, I2C |
| Audio | ES8311 codec (speaker out) + ES7210 ADC (**dual mics**), echo-cancellation circuit |
| IMU | QMI8658 6-axis (accelerometer + gyroscope) |
| RTC | PCF85063 |
| Power | AXP2101 PMU, Li-ion charging via MX1.25 connector, USB-C |
| Storage | TF (microSD) slot: optional, holds ready-made lines (FAT32; exFAT isn't supported by ESP-IDF) |
| Buttons | BOOT (GPIO0), user key (GPIO18), PWR (into the PMU, not a GPIO) |

## Pin map (from the wiki)

| Function | GPIO |
|---|---|
| QSPI display: CS / CLK / D0–D3 / RESET | 12 / 38 / 4, 5, 6, 7 / 39 |
| I2C shared bus (touch, PMU, IMU, RTC, codecs): SCL / SDA | 14 / 15 |
| Touch INT / RESET | 11 / 40 |
| I2S MCLK / BCLK / LRCK | 42 / 9 / 45 |
| I2S DOUT → ES8311 (speaker) / DIN ← ES7210 (mics) | 8 / 10 |
| Speaker amplifier enable (PA_CTRL) | 46 |
| IMU INT1 / INT2 | 17 / 21 |
| RTC INT | 13 |
| TF card CMD / CLK / D0 / CS | 1 / 2 / 3 / 41 |
| User button (Key3, active low, 10k pull-up) | 18 |
| BOOT | 0 |
| USB D− / D+ | 19 / 20 |
| UART0 TX / RX | 43 / 44 |

Known I2C address: AXP2101 at `0x34`. Others aren't published; the BSP knows them.

## The round board: ESP32-S3-Touch-AMOLED-1.75C

Waveshare's round board in an aluminium case ([docs](https://docs.waveshare.com/ESP32-S3-Touch-AMOLED-1.75C)) runs the
same firmware, built for it (`firmware/boards/round/`, `FACET_BOARD=round`). The chips are the same; what differs:

| | 2.16 (square) | 1.75C (round) |
|---|---|---|
| Screen | 480×480 | 466×466, a circle |
| Flash | 16 MB (9.9 MB for personas) | 32 MB (25.9 MB for personas) |
| microSD | yes | no slot: lines are made as they're needed |
| Buttons | BOOT, Key3, PWR | BOOT, PWR. PWR: tap to sleep or wake, hold 2 s and let go to switch off. BOOT: hold while talking, tap to hear it again |
| Sleep | dimmed, still on Wi-Fi | the same on USB; on battery it sleeps very dimly for 5, 10 or 15 minutes, then switches off (under 40 µA by the AXP2101's data sheet), and PWR starts it again |
| Display RESET / touch RESET / I2S MCLK | 39 / 40 / 42 | 1 / 2 / 16 |
| Turning the face | quarter turns | any angle, smoothly (`round.c`) |

- **Turning.** LVGL turns only in quarters, so the finished picture is kept in PSRAM (0.44 MB) and turned on its way to
  the screen: about 26 ms for a whole frame, so some 30 a second while it turns. Otherwise only the changed part is sent.
- **Updates.** Each board refuses the other's firmware (the image's project name: `facet` or `facet-round`), and the
  Devices page sends the right one.
- **Battery.** An MX1.25 2-pin plug for a 3.7 V lithium cell, with room in the case. Check the plug's polarity first.

## Constraints that shaped the design

- **One I2S clock for mic and speaker.** ES8311 and ES7210 share MCLK/BCLK/LRCK, so record
  and play run at the same sample rate. We use 24 kHz (the TTS model's native rate). Waveshare's
  examples use 16 kHz stereo.
- **QSPI display bandwidth.** A full 480×480 RGB565 frame is 450 KB. QSPI at 40–80 MHz
  gives roughly 20–40 full frames per second at best. Smooth animation comes from **partial
  updates**: only the eye and mouth regions change each frame. LVGL does this automatically
  with dirty areas.
- **AMOLED burn-in.** Static bright pixels wear the panel unevenly. The face never holds
  still (breathing bob, saccades, drift); the NO SIGNAL banner drifts, and asleep the
  sleeping face drifts on a dimmed panel. Keep big static elements dim.
- **Internal RAM is the scarce resource**, not PSRAM. Wi-Fi needs its buffers in the 512 KB of
  internal SRAM, so LVGL's heap, cJSON, big buffers and most task stacks live in PSRAM
  (`lv_mem_psram.c`, `heap_caps_malloc(MALLOC_CAP_SPIRAM)`). Big static buffers are marked
  `EXT_RAM_BSS_ATTR` (PSRAM), and FreeRTOS, ring-buffer and heap code runs from flash
  (`sdkconfig.defaults`). The boot log prints the free internal RAM, and `/api/info` reports it
  under `ram` (free now, lowest so far, largest block, PSRAM free): about 70–90 KB free, lowest
  ~66 KB (measured Dec 18, 2026; it was 12–13 KB before these moves). If Wi-Fi logs "malloc
  buffer fail", something new took internal RAM.
- **Allocations of 1 KB and more go to PSRAM** (`SPIRAM_MALLOC_ALWAYSINTERNAL`; it was 4 KB). A reply makes many
  small ones: with Bluetooth on, that took free internal RAM down to 7.5 KB, now 26 KB.
- **A task with a PSRAM stack must not freeze the cache.** Plain file and NVS reads and writes
  are fine from one, but OTA calls (`esp_ota_*`: the otadata check, writing an update) map
  flash, and that asserts in `esp_cache_freeze_caches_disable_interrupts`
  (`s_task_stack_is_sane_when_cache_frozen`). So the web server (updates), `ota_ok` and the
  buttons task (clearing the PIN) keep internal stacks. Test an Update over Wi-Fi after moving
  any stack.
- **HTTPS** (`sdkconfig.defaults`): mbedTLS allocates in PSRAM (`MBEDTLS_EXTERNAL_MEM_ALLOC`),
  so a TLS connection (~40 KB) doesn't touch internal RAM; turning it on cost under 1 KB at
  boot. A handshake needs a big stack, so code that makes requests runs on PSRAM-stack tasks
  of 8 KB or more (the web server's 6 KB stack is too small: `/api/check` runs its own task).
- **Power.** With no battery, an unpowered USB hub can't cover the radio's start-up spike;
  `pmu.c` raises the AXP2101's USB input limit to 2 A and logs why it last powered off.
- **ESP-IDF v5.5+ is required** by the BSP. Arduino examples exist (LVGL 8.4) but we use IDF.

## Verify when it arrives

Answered at bring-up (Dec 17, 2026): the speaker works, the 24 kHz codec config works, and
the display, touch, mics and Key3 button all work under our firmware. Still open:

1. **How does the echo-cancellation reference reach the mics?** Hands-free listening (M4)
   needs a copy of the speaker signal next to the mic signal. Check whether the ES7210 has a
   loopback/reference channel from the speaker path (schematic, or record while playing a
   tone and look for it on the extra channels), or whether the AEC circuit handles it in
   hardware. This decides how well barge-in will work.
2. Is the panel round-cornered or square? The web face has a round-mask option in Settings.
3. Battery connector polarity before plugging in a cell. **MX1.25 polarity varies between
   vendors.**
