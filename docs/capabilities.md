# Capabilities & ideas: what this board is good at

This board is a strong **face, ears and mouth**. It is not a brain: models run on omlx.
It is also not a motor controller: that's the job of the C3 Super Minis. What follows is what
it does well, what it doesn't, and what we could build with it.

## Sweet spots

### 1. The AMOLED is the hero
- **True blacks.** Unlit pixels emit no light, so glowing faces on black look like light
  floating in a dark tube, which suits a CRT/phosphor look. A dark face is also cheap on
  battery: power scales with lit pixels.
- **480×480 at 2.16"** is about 315 PPI. Fine strokes, scanlines and anti-aliased curves look sharp.
- **Partial updates** are where it's fast. Eyes and mouth are small regions, so it can
  animate at 30–60 fps even though full-screen redraws are QSPI-bound (see [hardware](hardware.md)).
- Watch out for **burn-in**. Keep things moving and dim the face when idle.

### 2. Dual mics + echo cancellation = real conversation
- Two mics allow **beamforming** and noise suppression. The onboard AEC circuit lets it
  hear you *while it is talking*, which is the hardware basis for true **barge-in**
  (interrupt it mid-sentence) without push-to-talk.
- Espressif's **ESP-SR** runs on the S3's vector unit:
  - **WakeNet**: offline wake word ("Hi ESP" and other stock words; custom words through
    Espressif's training service). For custom phrases we plan **microWakeWord** instead
    (free to train, proven on the S3); see [roadmap M4](roadmap.md#m4-hands-free-always-listening).
  - **MultiNet**: around 200 offline voice commands ("volume up", "switch to Nova") with no
    server round trip.
  - **AFE**: AEC, noise suppression, VAD and beamforming in one pipeline.
- Plan: push-to-talk now, then always listening: the audio front end, VAD, a wake word,
  barge-in and a follow-up window. See [roadmap M4](roadmap.md#m4-hands-free-always-listening).

### 3. The IMU gives the face a body sense
The QMI8658 (accelerometer + gyro) enables cheap, delightful interactions:
- **Shake** it: the persona gets dizzy (`[surprised]`, eyes wobble), or shake to switch persona.
- **Pick it up** to wake it from screensaver.
- **Tilt**: the eyes counter-rotate to stay level, like a real head.
- **Tap** gestures (double-tap to talk).
- **Orientation** (done): the face turns with the board, a quarter turn at a time, once it's clearly on
  a new edge. LVGL draws it turned and each strip is turned before it's sent; the CO5300's own
  MADCTL turn can't be undone once set. `POST /api/device {"rotation": "auto" | 0 | 90 | 180 | 270}`.

Read today: `GET /api/sensors` (open, no PIN) gives the IMU's tilt (`pitch`, `roll`), raw
`accel_g` and `gyro_dps` (the gyro's bias is measured at start), `turning_dps` and its
temperature, beside the PMU's (`power`: battery or USB, the USB, system and battery voltages,
percent, the chip's temperature) and the microphone's level (`sound.dbfs`). A SenseBot that
belongs to the board shows them on its dashboard.

### 4. Built-in battery management
The AXP2101 PMU plus a Li-ion connector makes it **portable**, a face you can carry around
the house. Battery percentage and charging state are readable, so a persona can complain:
*"My power cell is at nine percent. Do attend to it."*

### 5. Two radios for two jobs
- **Wi-Fi** to omlx (the brain).
- **ESP-NOW** (Espressif's connectionless protocol on the same radio) to C3 nodes: about
  1 ms latency, no router, peer-to-peer, up to about 250 bytes per message. Ideal for motor commands.
- **BLE 5**: phone pairing, Wi-Fi provisioning, a remote control. The S3 has **no
  Classic Bluetooth**, so it can't stream audio to Bluetooth speakers or headsets (that's
  Classic A2DP); sound stays on the onboard speaker.
- **Catch: Wi-Fi and ESP-NOW share one radio, so they share one channel.** While the face is
  on your Wi-Fi, ESP-NOW runs on the router's channel. Nodes must follow it: they scan for
  the face on each channel at boot, and the face re-announces itself if the router changes
  channel. Nodes that never join Wi-Fi themselves don't care which channel it is.

### 6. Room to grow
- **8 MB PSRAM**: 20 s audio ring buffer, framebuffers, face bitmaps, HTTP buffers.
- **16 MB flash**: two OTA slots (it can update itself over Wi-Fi), plus about 9 MB of
  storage for persona packs and images.
- **TF card**: big persona packs, cached greetings (instant playback, no TTS call), logs.
- **RTC**: keeps time through deep sleep, for alarms and reminders ("Facet reminds you…").

## What it's not for
- **Running an LLM or neural TTS on-device.** Not realistically. That's omlx's job.
- **A camera.** There's no camera connector. **qwen4 on omlx is a vision model**, and the
  web face already lets personas look through the webcam
  ([architecture](architecture.md#camera-web-and-desktop)). For the board, the plan is an
  ESP32-S3 camera board (OV3660/OV2640, 8 MB PSRAM) as a **camera node**: it serves a JPEG
  snapshot over Wi-Fi for `look` (pictures are far too big for ESP-NOW's ~250 bytes), and finds
  faces itself, sending only their position over ESP-NOW so the board's eyes can follow you.
- **Driving motors directly.** Its GPIOs are mostly used by the board, and motor noise near
  the audio codec is a bad idea. Offload motors to C3 nodes.
- **A loud speaker.** Expect a small speaker. For a real Facet body, add an I2S
  amplifier and a bigger driver on the C3 side, or use the board's speaker output into a
  small amp.

## The C3 Super Minis: body nodes

ESP32-C3 Super Mini: RISC-V at 160 MHz, Wi-Fi + BLE, about 11 usable GPIOs, USB-C, and very
small. Each one becomes a **body node** that obeys the face.

```mermaid
flowchart LR
  F[Face<br/>S3 AMOLED] -- ESP-NOW --> W[C3: wheels<br/>DRV8833 / TB6612 + 2 DC motors]
  F -- ESP-NOW --> H[C3: head/neck<br/>2 servos pan/tilt]
  F -- ESP-NOW --> L[C3: lights<br/>WS2812 strip via RMT]
  F -- ESP-NOW --> S[C3: senses<br/>ultrasonic, PIR, bump]
  S -- ESP-NOW events --> F
```

**How the brain moves the body.** Extend the tag idea that already drives expressions:
the persona emits action tags such as `[nod]`, `[turn:left]` or `[lights:red]`, the chunker
extracts them, and the face sends them over ESP-NOW. Later, use proper LLM tool calling
(omlx supports `tools`) for structured commands like `drive(distance_cm=50)`.

**The link is built in already** (untested until the hardware is here):
- Protocol: [`firmware/common/facet_link.h`](../firmware/common/facet_link.h), shared
  by both firmwares. Each frame has a small binary header (magic, version, type, role,
  sequence number, channel), then a payload. Commands and events are compact JSON, so adding
  a command never breaks older nodes:
  ```json
  {"do":"drive","l":0.6,"r":0.6,"ms":800}
  ```
- Face side: [`firmware/main/link.c`](../firmware/main/link.c). It beacons every second,
  answers node probes at once, re-announces the moment its Wi-Fi channel changes, and
  broadcasts `{"do":"state",...}` and `{"do":"persona",...}` so nodes can follow along. It
  also runs with no Wi-Fi configured (channel 1).
- Node template: [`firmware-node/`](../firmware-node/) (C3 Super Mini). It sweeps channels
  until the face answers (~2 s), **pairs with that face** and remembers it (hold BOOT 3 s to
  forget), sends a keepalive every 2 s, and drops back to searching if the face goes quiet
  for 3.5 s. With no wiring, the onboard LED shows the link and lights while the face talks.
- **Safety:** anything that moves takes `"ms"` and stops by itself when the time runs out.
  Every node also stops its outputs whenever it loses the face, so a dropped link or a router
  changing channel can't leave a runaway robot.

**A C3 as a sensor station:** a SenseBot ([architecture](architecture.md#sensebot-sensor-stations),
[wiring](wiring.md#sensebot-esp32-c3-super-mini)) is a C3 with a radar, a laser rangefinder, a
DHT22 and a GPS. It reports over Wi-Fi to the tool server and uses this link (as a `senses`
node) only when Wi-Fi is down.

**Hardware notes for C3 nodes:**
- Power motors from their own supply, never through the C3's 3.3 V regulator. Share ground.
- Servos: 50 Hz PWM via LEDC, with a separate 5–6 V supply (a stalled servo can pull 1 A or more).
- DC motors: a DRV8833 or TB6612FNG H-bridge. PWM from LEDC.
- C3 Super Mini strapping pins (GPIO2, 8, 9) affect boot. Avoid driving them at reset.

**Facet body sketch.** The fiction's single big wheel is hard to balance. A remaster
could use a **two-wheel differential base** (one C3, the IMU on the face board for
attitude), a **neck tilt servo** under the screen (one C3), and **LED accents** (one C3).
Three C3s give a full body.

## When to bring in a Raspberry Pi

Reach for a Pi when you need any of these:
- a **camera with vision** (feed frames to qwen4/gemma4 on omlx: "who's at the door?");
- **mapping and navigation** (lidar, SLAM, ROS 2);
- a **persistent hub**: long-term memory across devices, home automation (Home Assistant),
  scheduling, logs;
- **multiple bodies coordinated** as one character.

The Pi would sit between the faces and omlx as an optional hub. Everything here keeps
working without it.

## Idea backlog

- **Wake word per persona** ("Hey Nova"), with the persona that's named answering.
- **Persona-aware idle behaviour**: a persona's own idle motions (a glance, a whistle, a
  bounce) to go with its idle lines.
- **Time-aware greetings** from the RTC: "Burning the midnight oil, my friend?"
- **Proactive lines**: a reminder or weather check spoken unprompted at a set time.
- **Audio cache on the TF card**: pre-synthesized greetings and stock lines for zero latency.
- **Sound effects**: CRT power-on hum, relay clicks on persona switch (play from flash).
- **Per-expression voice clips**: a calmer and an angrier reference clip per persona,
  picked by the sentence's `[expression]` tag.
- **Multiple faces, one character**: the web kiosk and the device in sync, like a security
  console and a patrol unit.
- **Battery-aware persona**: dims, slows down and complains as the cell drains.
