# Wiring

How the sensors are wired to a SenseBot (an ESP32-C3 Super Mini) and to piFacet (a
Raspberry Pi 5). The firmware and `pieye.py` expect exactly these pins.

## SenseBot: ESP32-C3 Super Mini

![SenseBot wiring: the DHT22, VL53L1X, LD2410C and ATGM336H on an ESP32-C3 Super Mini](img/sensebot-wiring.svg)

| Module | Module pin | Super Mini pin | Notes |
|---|---|---|---|
| DHT22 / AM2302 | VCC (+) | 3V3 | |
| | OUT | GPIO3 | bit-banged, read every 5 s |
| | GND (−) | GND | |
| TOF400C / VL53L1X | VIN | 3V3 | I2C address 0x29 |
| | GND | GND | |
| | SDA | GPIO4 | |
| | SCL | GPIO5 | |
| | XSHUT, IRQ | — | leave unconnected |
| LD2410C radar | VCC | 5V | needs 5 V |
| | GND | GND | |
| | TX | GPIO6 | UART1 RX, 256000 baud |
| | RX | GPIO7 | UART1 TX |
| | OUT | — | leave unconnected |
| ATGM336H GPS | VCC | 5V | |
| | GND | GND | |
| | TX | GPIO20 | UART0 RX, 9600 baud |
| | RX | GPIO21 | UART0 TX |
| | PPS | GPIO10 | a 3.3 V pulse each second with a fix |

- TX and RX cross over: the module's TX goes to a board RX pin, its RX to a board TX pin.
- UART0 belongs to the GPS, so the SenseBot's console (logs, and setting Wi-Fi from the web
  flasher) is on the USB port itself (USB-Serial-JTAG).
- Keep GPIO2, 8 and 9 free: they're strapping pins, and GPIO8 is the onboard LED (it blinks the
  SenseBot's state).
- Some Super Mini clones swap the two rows. Go by the labels printed on the board.
- A sensor that isn't fitted is simply left out: the SenseBot announces only the sensors that
  answer (`caps`).

## piFacet: Raspberry Pi 5

![piFacet wiring: the OLED, DHT22 and GPS on the Pi 5's header, with the lidar and radar planned](img/pifacet-wiring.svg)

| Pin | Pi | Wired to |
|---|---|---|
| 1 | 3V3 | OLED VCC, VL53L1X VIN *(planned)* |
| 2 | 5V | GPS VCC |
| 3 | GPIO2 (SDA) | OLED SDA, VL53L1X SDA *(planned)* |
| 4 | 5V | LD2410C VCC *(planned)* |
| 5 | GPIO3 (SCL) | OLED SCL, VL53L1X SCL *(planned)* |
| 6 | GND | GPS GND |
| 7 | GPIO4 | DHT22 DATA |
| 8 | GPIO14 (TXD0) | GPS RX |
| 9 | GND | OLED GND |
| 10 | GPIO15 (RXD0) | GPS TX |
| 11 | GPIO17 | GPS PPS |
| 14 | GND | LD2410C GND *(planned)* |
| 17 | 3V3 | DHT22 VCC |
| 20 | GND | DHT22 GND |
| 25 | GND | VL53L1X GND *(planned)* |
| 32 | GPIO12 (TXD4) | LD2410C RX *(planned)* |
| 33 | GPIO13 (RXD4) | LD2410C TX *(planned)* |

The DSI screen and the camera use their own ribbon connectors, not the header. In the
[robot body](robot.md#wiring) the header is wired differently.

`/boot/firmware/config.txt`:

```ini
dtparam=i2c_arm=on
dtparam=i2c_arm_baudrate=400000   # the OLED's animations at 20 fps
dtoverlay=dht11,gpiopin=4         # the DHT22 (the dht11 overlay reads both)
dtparam=uart0=on                  # the GPS on /dev/ttyAMA0
dtoverlay=pps-gpio,gpiopin=17     # its pulse on /dev/pps0
# dtoverlay=uart4-pi5             # the radar on /dev/ttyAMA4, once it's wired
```

- **OLED**: a 128×64 SSD1306 on I2C bus 1 at 0x3C (`oled.py`).
- **DHT22**: the kernel's IIO driver reads it; `pieye.py` serves it at `/api/climate`.
- **GPS**: gpsd reads it read-only (`GPSD_OPTIONS="-n -b"`: it mistakes the ATGM336H for a
  u-blox otherwise). chrony takes the time from it and locks to the pulse (see
  [architecture](architecture.md#pifacet-a-raspberry-pi-as-a-facet-and-an-eyebot)).
- **Lidar and radar (planned)**: the same modules as a SenseBot's. The VL53L1X shares the OLED's
  I2C pins (0x29 doesn't clash with 0x3C) and 3.3 V; the LD2410C goes on the Pi 5's UART4
  (GPIO12/13), since the GPS has UART0, and takes 5 V from pin 4. `pieye.py` doesn't read them
  yet: once it serves `/api/radar` and `/api/distance` in the SenseBot's format and adds
  `presence`/`distance` to its `caps`, the dashboard's Sensors tab and `room_sensors` pick them up.
