# Wiring

Every setup we have, and how each part connects. The firmware and `pieye.py` expect exactly these pins.

| Setup | What it is | State |
|---|---|---|
| [SenseBot](#sensebot-esp32-c3-super-mini) | a sensor station on Wi-Fi, or on a Pi's USB port | in use |
| [piFacet on the desk](#pifacet-raspberry-pi-5) | the Pi with its screen, camera and any of the parts below | in use |
| &nbsp;&nbsp;+ [LD2450](#people-ld2450) | where people are | read by `pieye` |
| &nbsp;&nbsp;+ [microphones and speakers](#sound-inmp441-and-max98357a) | in place of the USB ones | wiring settled, not tried yet |
| &nbsp;&nbsp;+ [MPU-6050](#tilt-mpu-6050) | tilt and turning | nothing reads it yet; it's for the robot |
| &nbsp;&nbsp;+ [IMX708 camera](#camera) | wide, with autofocus | read by `pieye` |
| [EyeBot](#eyebot-esp32-cam) | a camera on Wi-Fi | in use |
| [Facet board](#facet-board-and-camera-station) | the Waveshare AMOLED unit | in use |
| [Robot](robot.md#wiring) | the Pi and two C3 boards in a balancing body | planned |

## Before you wire

- **Power off and unplugged** first, always. On a Pi: shut it down, wait for the red light, pull the plug.
- **Go by the labels on the module**, not by the order of its pins: clones move them around.
- **TX and RX cross over**: a module's TX goes to the board's RX, its RX to the board's TX. SDA and SCL don't.
- **All grounds join.** Any GND pin will do.
- When several parts share a pin (power, I2C, sound), join them on a small breadboard and run one wire from it to the pin.

| Part | Power | Talks over | Signals |
|---|---|---|---|
| **Temperature and humidity**: DHT22 | 3.3 V | one data wire | 1 |
| **Laser distance**: VL53L1X (TOF400C) | 3.3 V | I2C, 0x29 | SDA, SCL |
| **Laser distance, 8×8 zones**: VL53L7CX | 3.3 V | I2C, 0x29 | SDA, SCL, LPn |
| **Mini screen** (OLED): SSD1306 | 3.3 V | I2C, 0x3C | SDA, SCL |
| **Battery**: Waveshare UPS Module 3S | its own | I2C, 0x41 (INA219) | SDA, SCL, GND only |
| **Tilt sensor**: MPU-6050 (GY-521) | 3.3 V | I2C, 0x68 (0x69 with AD0 on 3.3 V) | SDA, SCL |
| **Presence radar**: LD2410C; **people radar**: LD2450 | **5 V** | serial, 256000 baud | TX, RX |
| **GPS**: ATGM336H | 5 V | serial, 9600 baud | TX, RX, PPS |
| **Microphone**: INMP441 | **3.3 V only** | I2S | SCK, WS, SD, and L/R |
| **Speaker amp**: MAX98357A | 5 V | I2S | BCLK, LRC, DIN |

The signals are 3.3 V on every board here. Never put 5 V on a Pi or ESP32 signal pin.

## SenseBot: ESP32-C3 Super Mini

![SenseBot wiring: the DHT22, VL53L1X, LD2410C and ATGM336H on an ESP32-C3 Super Mini](img/sensebot-wiring.svg)

| Module | Module pin | Super Mini pin | Notes |
|---|---|---|---|
| **Temperature** (DHT22 / AM2302) | VCC (+) | 3V3 | |
| | OUT | GPIO3 | bit-banged, read every 5 s |
| | GND (−) | GND | |
| **Laser distance** (VL53L1X / TOF400C) | VIN | 3V3 | I2C address 0x29 |
| | GND | GND | |
| | SDA | GPIO4 | |
| | SCL | GPIO5 | |
| | XSHUT, IRQ | — | leave unconnected |
| *or* **8×8 laser** (VL53L7CX) | VIN | 3V3 | in its place: same address, so not both |
| | GND | GND | and I2C_RST, if it has that pin and doesn't ground it itself |
| | SDA | GPIO4 | |
| | SCL | GPIO5 | |
| | LPn | 3V3 | only if the sensor isn't found: many boards hold it high themselves |
| | INT | — | leave unconnected |
| **Radar** (LD2410C or LD2450) | VCC (5V) | 5V | needs 5 V |
| | GND | GND | |
| | TX | GPIO6 | UART1 RX, 256000 baud |
| | RX | GPIO7 | UART1 TX |
| | OUT; the LD2450's 3.3V, PA9, DP, DM | — | leave unconnected |
| **GPS** (ATGM336H) | VCC | 5V | |
| | GND | GND | |
| | TX | GPIO20 | UART0 RX, 9600 baud |
| | RX | GPIO21 | UART0 TX |
| | PPS | GPIO10 | a 3.3 V pulse each second with a fix |

- One radar per SenseBot: the firmware tells an LD2410C (someone's there, even sitting still, and how far)
  from an LD2450 (where up to three people are, mostly while they move) by what it sends.
- One laser too, told apart the same way. The VL53L7CX gives an 8×8 picture of distances on the dashboard
  (click it to turn it the way the sensor is mounted); its middle is the one distance everything else uses.
- UART0 belongs to the GPS, so the SenseBot's console (logs, and setting Wi-Fi from the web
  flasher) is on the USB port itself (USB-Serial-JTAG).
- Keep GPIO2, 8 and 9 free: they're strapping pins, and GPIO8 is the onboard LED (it blinks the
  SenseBot's state).
- Some Super Mini clones swap the two rows. Go by the labels printed on the board.
- A sensor that isn't fitted is simply left out: the SenseBot announces only the sensors that
  answer (`caps`).

- **On a Pi's USB port** it's wired just the same: a USB data cable is all it adds. The Pi then uses its
  readings as its own (see [architecture](architecture.md#pifacet-a-raspberry-pi-as-a-facet-and-an-eyebot)).
- Both of the C3's serial ports are taken, by the radar and the GPS. For two radars, use two SenseBots, or
  leave out the GPS as the [robot](robot.md#esp32-c3-boards) does (that firmware isn't written yet).

## piFacet: Raspberry Pi 5

![The Pi 5's header with everything that can go on it: OLED, DHT22, GPS, LD2450, MPU-6050, microphones and amplifiers](img/pifacet-wiring.svg)

Every part is optional, and they all fit at once.

| Pin | Pi | Wired to |
|---|---|---|
| 1 | 3V3 | mini screen VCC, tilt sensor VCC |
| 2 | 5V | GPS VCC, both amplifiers' VIN |
| 3 | GPIO2 (SDA) | UPS SDA, mini screen SDA, tilt sensor SDA |
| 4 | 5V | people radar 5V |
| 5 | GPIO3 (SCL) | UPS SCL, mini screen SCL, tilt sensor SCL |
| 6 | GND | GPS GND |
| 7 | GPIO4 | temperature DATA |
| 8 | GPIO14 (TXD0) | GPS RX |
| 9 | GND | UPS GND, mini screen GND |
| 10 | GPIO15 (RXD0) | GPS TX |
| 11 | GPIO17 | GPS PPS |
| 12 | GPIO18 (I2S clock) | both amplifiers' BCLK, both microphones' SCK |
| 14 | GND | people radar GND |
| 17 | 3V3 | temperature VCC, both microphones' VDD |
| 20 | GND | temperature GND |
| 25 | GND | tilt sensor GND |
| 32 | GPIO12 (TXD4) | people radar RX |
| 33 | GPIO13 (RXD4) | people radar TX |
| 34 | GND | both amplifiers' GND |
| 35 | GPIO19 (I2S left/right) | both amplifiers' LRC, both microphones' WS |
| 36 | GPIO16 | keep empty: the sound driver uses it |
| 38 | GPIO20 (I2S in) | both microphones' SD |
| 39 | GND | both microphones' GND |
| 40 | GPIO21 (I2S out) | both amplifiers' DIN |

Still free: GPIO5 to 11 and 22 to 27 (pins 13, 15, 16, 18, 19, 21 to 24, 26, 29, 31, 37), and ground on pin 30.
In the [robot body](robot.md#raspberry-pi-5) the header is wired differently.

`/boot/firmware/config.txt` (needs `sudo`, takes effect at the next start). Leave out the lines for parts you
don't have:

```ini
dtparam=i2c_arm=on
dtparam=i2c_arm_baudrate=400000     # the OLED's animations at 20 fps
dtoverlay=dht11,gpiopin=4           # the DHT22 (the dht11 overlay reads both)
dtparam=uart0=on                    # the GPS on /dev/ttyAMA0
dtoverlay=pps-gpio,gpiopin=17       # its pulse on /dev/pps0
dtoverlay=uart4-pi5                 # the LD2450 radar on /dev/ttyAMA4
dtoverlay=googlevoicehat-soundcard  # only with the I2S microphones and amplifiers
```

- **OLED**: a 128×64 SSD1306 on I2C bus 1 at 0x3C (`oled.py`). `install.sh` runs it only when the screen answers.
- **UPS**: the Waveshare UPS Module 3S under the Pi. Its 2×4 header, from the BOOT button toward the nearest
  corner: 5V, GND, 3V3, then SDA (the outer pin) and SCL (the inner one). Wire only GND, SDA and SCL, leave 5V
  and 3V3 empty, and keep the board's I2C setting at 3.3 V. `ups.py` reads it, and `pieye.py` serves it at
  `/api/ups`. The percentage comes from the voltage, so it's approximate. It charges only through its own
  12.6 V round socket.
- **DHT22**: the kernel's IIO driver reads it; `pieye.py` serves it at `/api/climate`.
- **GPS**: gpsd reads it read-only (`GPSD_OPTIONS="-n -b"`: it mistakes the ATGM336H for a
  u-blox otherwise). chrony takes the time from it and locks to the pulse (see
  [architecture](architecture.md#pifacet-a-raspberry-pi-as-a-facet-and-an-eyebot)).
- **A laser or an LD2410C**: put them on a [SenseBot](#sensebot-esp32-c3-super-mini) in one of the Pi's USB
  ports. Its climate sensor and GPS then stand in for the Pi's too.

### People: LD2450

| LD2450 | Pi pin |
|---|---|
| 5V | 4 |
| GND | 14 |
| RX | 32 (GPIO12) |
| TX | 33 (GPIO13) |

Leave its 3.3V, PA9, DP and DM empty. `tracker.py` (inside `pieye`) reads it. Mount it about 1.5 m up,
standing on edge like a picture on a wall (not lying flat), its antenna side to the room. Its long side
goes across, with the "HLK-LD2450" lettering the right way up. To check: face it and step to your left, and the
dot on the People card goes right (the map looks out from the radar). Thin plastic in front is fine, metal isn't. It sees movement through thin
walls. It goes well with a SenseBot's LD2410C: that one notices people sitting still, which this one loses.

### Room map: LD19 lidar

An LD19 (also sold as FHL-LD19 or D300; the LD06 and D500 talk the same way) goes on any USB port by the small
USB board in its kit. Nothing to set: `lidar.py` (inside `pieye`) finds it, and the Sensors page shows the room
in 3D, with the things in it (click one to name it). It learns the room from where it stands: after moving the
lidar, press **Start over**. With the camera fixed beside it, press **Line up the camera** once, and it can name things,
doors and windows by itself; line it up again if either gets bumped. It can't tell how tall anything is. Keep it level, with nothing around its spinning top; it sees one flat slice at its own height. It
turns whenever it has power.

### Sound: INMP441 and MAX98357A

Two microphones and two amplifiers share one set of I2S pins: the clocks go to all four boards, and sound goes
in on one pin and out on another. One of each works too:

![One microphone, one amplifier and one speaker on the Pi 5: pins 12 and 35 go to both boards](img/pifacet-sound-wiring.svg)

With one microphone its L/R goes to GND (pin 30 is free), and its VDD can use pin 1. Split pins 12 and 35 on a
small breadboard. For two of each:

| INMP441 | Left microphone | Right microphone |
|---|---|---|
| VDD | 17 (**3.3 V only**: 5 V can destroy it) | the same |
| GND | 39 | the same |
| SCK | 12 (GPIO18) | the same |
| WS | 35 (GPIO19) | the same |
| SD | 38 (GPIO20) | the same |
| L/R | GND | 3.3 V |

| MAX98357A | Both amplifiers |
|---|---|
| VIN | 2 (5 V) |
| GND | 34 |
| BCLK | 12 (GPIO18) |
| LRC | 35 (GPIO19) |
| DIN | 40 (GPIO21) |
| GAIN | leave empty (9 dB) |
| SD | leave empty: each plays left and right mixed, which is right for a voice |
| + and − | one speaker, 4 to 8 Ω |

- An amplifier's **SD** isn't a microphone's SD. On the amplifier it means shutdown, and it also picks the side:
  straight to 3.3 V plays the left, through 330 kΩ to 3.3 V the right (worked out for boards with the usual
  1 MΩ pull-up). If an amplifier stays silent with SD empty, its board has no pull-up: put SD on 3.3 V.
- **Never ground a speaker wire** or join two amplifiers' outputs: both wires of a speaker are driven.
- Keep the clock wires short, under about 15 cm, and the microphones away from the speakers.
- Two amplifiers at full volume draw over 1 A from the Pi's 5 V. Use the Pi 5's own 27 W supply.
- The driver is made for a board with these same amplifiers and near-identical microphones, on these
  pins. **It hasn't been tried with ours.** To try it, after a restart:

  ```bash
  speaker-test -D plughw:CARD=sndrpigooglevoi -c2 -t wav -l1
  arecord -D plughw:CARD=sndrpigooglevoi -c2 -r48000 -f S32_LE -d5 /tmp/mic.wav
  ```

- The face keeps using the USB speaker and microphone while they're plugged in.

### Tilt: MPU-6050

| MPU-6050 | On the Pi | On the robot's balance C3 |
|---|---|---|
| VCC | 1 (3.3 V) | 3V3 |
| GND | 25 | GND |
| SDA | 3 (GPIO2) | GPIO8 |
| SCL | 5 (GPIO3) | GPIO9 |
| AD0, INT, XDA, XCL | leave empty | leave empty |

It shares the OLED's two I2C wires without trouble (0x68 and 0x3C). On the robot it belongs on the balance C3:
balancing needs a steady loop, faster than Linux promises. On the desk nothing uses it yet.

### Camera

The camera takes one ribbon, in **CAM/DISP 1**; the screen has CAM/DISP 0. Change it with the power off. The
ribbon's narrow, 22-pin end goes in the Pi, and its contacts face the same way as on the ribbon that comes out.

| Camera | View | Focus | Settings it adds |
|---|---|---|---|
| OV5647, 5 MP | normal | fixed | HDR |
| IMX708, 12 MP, wide | 120° | by itself, or fixed at a distance | focus, HDR in the sensor, night, 2304×1296 |

- `pieye` sees which one is there and shows its settings on the camera's page. A picture taken while the lens
  is still moving waits up to 1.5 s for it, so something just held up comes out sharp.
- An IMX708 always uses its whole width: its fast mode, which small pictures would get, sees only the middle.
  Choose a **wide** resolution, since the 4:3 ones cut off the sides.
- **Upside down?** Its ribbon may leave from the other side than the old camera's: tick both flips on its page.
- **Wide (120°) lens**: tick it for a board that calls itself plain `imx708`. (An Arducam 120° said `imx708_wide`.)
- **Focus distances that are off**: Arducam's lens can sit differently from Raspberry Pi's, so 1 m comes out
  blurred and autofocus can't reach close things. `focus_zero` puts it right: where the lens is, in 1/metres,
  when the far side of a room is sharp. Ours needed 9:
  `curl -X POST http://<the Pi>:8081/api/camera -d '{"focus_zero": 9}'` (with `X-Facet-Pin` when it has a PIN).
- It should be found by itself (`camera_auto_detect=1`). If it isn't, Arducam's way is these two lines in
  `config.txt`. With them the OV5647 won't be found, so undo them to go back:

  ```ini
  camera_auto_detect=0
  dtoverlay=imx708
  ```

## EyeBot: ESP32-CAM

The camera is on the board, so it only needs power: its USB-C programmer board, or 5 V and GND. To flash one
without the programmer board, use a USB-to-serial adapter:

| Adapter | ESP32-CAM |
|---|---|
| 5V | 5V |
| GND | GND |
| TX | U0R (GPIO3) |
| RX | U0T (GPIO1) |
| — | IO0 to GND while it starts, to flash; take it off to run |

The adapter's signals must be 3.3 V. The white light is on GPIO4 and the red one on GPIO33, both on the board.

## EyeBot with sound: Waveshare ESP32-S3-CAM

Everything is on the board, so it only needs USB-C (either flashes it) and its speaker plugged in. BOOT is the talk button (hold it);
PWR switches the music on or off with a tap, and the board off when held. **Check a battery's polarity before plugging it in**:
only boards marked V1.1 survive a reversed one.

## Facet board, and camera station

The Waveshare AMOLED unit needs only USB-C: its screen, microphones, speaker, motion sensor and card slot are
built in ([pin map](hardware.md#pin-map-from-the-wiki)). [Check the polarity](hardware.md#verify-when-it-arrives)
before plugging in a battery.

**Camera station** (planned): one Waveshare UPS Module 3S gives 5 V to a Facet board and a camera board, so both
ride through a power cut. Power is all they share; they talk over Wi-Fi.
