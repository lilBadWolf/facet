# Robot

A body for [piFacet](architecture.md#pifacet-a-raspberry-pi-as-a-facet-and-an-eyebot): a TV-headed
robot that balances on two wheels set so close together that they read as one. The Raspberry Pi 5
is its face, ears, voice and eyes. One ESP32-C3 Super Mini balances and drives it, and another
reads its sensors.

**Status: designed, not built.** The figures here are calculated or simulated. Several parts were
drawn from photos, so [measure yours](#measure-before-printing) before printing. The firmware for
both C3 boards isn't written yet ([still to do](#still-to-do)).

![The robot from the front, at an angle: TV head with a face on its screen, camera above the screen, room scanner on the roof, speaker shoulders, ribbed arms, two wheels and four landing arms](img/robot-front.png)

| | |
|---|---|
| Size | 29 cm across the shoulders, 28 cm front to back over the landing arms, 34 cm tall |
| Weight | about 1.8 kg |
| Drive | two 65 mm wheels, each on its own N20 gear motor; it steers by driving them at different speeds |
| Power | three 18650 cells: 5 V for the electronics, 9 to 12.6 V straight to the motors |
| Landing arms | four, 8 mm off the floor when it stands upright |

![Back and front views](img/robot-front-back.png)

## Files

In [`printables/robot/`](../printables/robot/):

| File | For |
|---|---|
| [`pifacet-robot.step`](../printables/robot/pifacet-robot.step) | The whole assembly as exact CAD solids, in mm, bought parts included. Opens in Fusion, FreeCAD, SolidWorks and Onshape. Use this one to change or measure the design |
| `pifacet-robot-print-plate-1-petg.3mf` to `-6-petg.3mf` | The printed parts, laid out on a 256 × 256 mm bed, ready to slice |

STEP carries the shapes and where they go, but not the joints' motion or the print settings. The
3MF files are the ones to print.

## Hardware list

### Electronics

| Part | Qty | Job |
|---|---|---|
| Raspberry Pi 5 (8 GB) with active cooler and microSD card | 1 | the face, brain, camera and sound |
| 4.3" DSI touchscreen, 800×480, bare (from the Freenove Pi 5 kit) | 1 | the face |
| Arducam IMX708 camera, wide (120°), autofocus | 1 | its eye |
| ESP32-C3 Super Mini | 2 | one balances and drives, one reads the sensors |
| INMP441 I2S microphone board, round, 14 mm | 2 | ears, high on each side of the head |
| MAX98357A I2S amplifier board, 3 W | 2 | one per speaker |
| Gikfun EK1794 speaker, 40 mm, 4 Ω, 3 W | 2 | one in each shoulder |

### Sensors

| Part | Qty | Job |
|---|---|---|
| MPU-6050 (GY-521) | 1 | tilt and turning, for balance |
| LD19 lidar (LDROBOT D300 kit), with its USB board and cable | 1 | maps the room all round, up to 12 m |
| VL53L7CX laser board, 25 × 10 mm | 1 | distance in 8×8 zones, swept by the servo; sees low things that the lidar looks over |
| HLK-LD2450 radar | 1 | tracks where people are |
| HLK-LD2410C radar | 1 | presence, even when someone sits still |
| DHT22 | 1 | temperature and humidity |
| ATGM336H GPS with 25 × 25 mm ceramic antenna | 1 | place and time |

### Drive

| Part | Qty | Job |
|---|---|---|
| N20 gear motor, 12 V, 200 RPM, with encoder, 3 mm D shaft | 2 | one per wheel |
| TB6612FNG motor driver | 1 | drives both motors |
| Wheel, 65 × 26 mm, sponge-filled rubber, 12 mm hex hub | 2 | |
| Clamp coupling, 3 mm bore to 12 mm hex | 2 | joins motor and wheel |
| 683 open bearing, 3 × 7 × 2 mm | 2 | carries the shaft in each leg |
| MG90S micro servo with horn | 1 | sweeps the laser 40° each way |

### Power and cables

| Part | Qty | Job |
|---|---|---|
| Waveshare UPS Module 3S, with its button and charge socket | 1 | 5 V 5 A, and the battery output for the motors |
| 18650 lithium-ion cell, flat top, under 67 mm long | 3 | matched, from a known brand |
| 12.6 V 2 A lithium-ion charger, 5.5 × 2.1 mm plug | 1 | |
| Latching stop button, 16 mm, 5 A | 1 | cuts the motors |
| In-line fuse holder with 5 A fuse | 1 | in the motor supply |
| Capacitor, 470 µF 25 V | 1 | across the motor supply |
| Camera ribbon for the Pi 5, 15 to 22 pin, 300 mm | 1 | |
| Display ribbon for the Pi 5, 300 mm | 1 | 22-pin at the Pi; check whether your screen's end is 15 or 22 |
| USB-A to USB-C data cable, right-angled USB-A plug | 2 | 20 cm and 40 cm, Pi to the C3 boards |
| Right-angled USB-A adapter | 1 | for the lidar's own cable, if its plug is straight |
| Stranded wire, 18 AWG (power) and 26 AWG (signals) | | about 1 m of the 18 AWG in each color |

### Printing and fasteners

For a print service, send [Print requirements](print-requirements.md) first. The figures below are
for filament.

About 1.1 kg of PETG, plus supports. The colors are Bambu PETG Basic:

| Color | Needs | 1 kg spools | Parts |
|---|---|---|---|
| Misty Blue (30108) | about 780 g | 2 | head, shoulders, body, forearms, legs, landing arms |
| Gray (30107) | about 180 g | 1 | ribbed waist and arms |
| Dark Beige (30403) | about 140 g | 1 | screen frame, shoulder plates, top plate, claws, small parts |

On a printer with two nozzles, supports made of PLA should peel off PETG cleanly.

| Fastener | Qty | Where |
|---|---|---|
| M4 heat-set insert, 8 mm | 24 | legs, neck, shoulders |
| M3 heat-set insert, 5 mm | 18 | waist, shoulders, battery sled |
| M5 × 55 button head bolt and locknut | 2 | arm pivots |
| M4 × 12 cap screw | 12 | fork top plate, landing arms |
| M4 × 10 button head | 12 | neck, shoulders |
| M3 × 20 cap screw | 4 | waist, through the board tray |
| M3 × 16 cap screw | 2 | wrists |
| M3 × 12 countersunk | 8 | shoulder base plates |
| M3 × 10 button head | 19 | head, back cover, screen clips, claws |
| M3 × 8 button head | 18 | the other M3 holes |
| M3 × 6 button head | 6 | power module, laser |
| M3 × 6 countersunk | 4 | bezel |
| M2.5 × 10 cap screw | 6 | motor caps |
| M2.5 × 8 pan head | 4 | Raspberry Pi |
| M2 × 8 pan head, heads under 4.4 mm | 3 | lidar |
| M2 × 4 pan head | 10 | camera, amplifiers |

Also heat-shrink tube, thin double-sided foam tape and cable ties.

## Where things sit

![A cut through the middle, from the side: lidar under the roof, camera above the screen, Pi in the waist, power module in the drum below it, the laser at the front](img/robot-inside.png)

From the bottom up:

- **Fork**: a motor on the outer side of each wheel, closed inside the leg, with its wires running
  up through the leg. The MPU-6050 is in the neck.
- **Drum**: the power module on a sled that slides out of the back. The laser looks out of the
  front slot, about 13 cm above the floor. The DHT22 is behind the air slots.
- **Waist**: the balance C3 and motor driver on a tray, with the Pi above them.
- **Head**: the screen, with the camera above it, tilted 10° up. The LD2410C is beside the camera
  and the LD2450 behind the chin. The microphones, the GPS and its antenna, and the sensor C3 are
  in here too. The stop button is on the back.
- **Roof**: the lidar hangs under it with only its dome outside. It scans a flat slice 33 cm above
  the floor, just clearing the shoulders.
- **Shoulders**: a speaker in a closed cup, with its amplifier behind it.

The arms are posed by hand and don't move on their own.

## Wiring

### Power

![Power: the UPS module feeds the Pi by USB-C, the Pi feeds both C3 boards by USB, and the battery output runs through a fuse and the stop button to the motor driver](img/robot-power.svg)

- The motors run from the module's **battery** output, never from its 5 V.
- The stop button is meant to cut only the motors, so the Pi keeps running. The main switch turns
  off everything.
- Charge only with the 12.6 V charger. A 5 V supply can't charge the cells.

### ESP32-C3 boards

![The balance C3 and the sensor C3, pin by pin](img/robot-c3-wiring.svg)

**Balance C3**

| GPIO | Wired to |
|---|---|
| 0, 1, 21 | TB6612FNG AIN1, AIN2, PWMA (left motor) |
| 3, 4, 20 | TB6612FNG BIN1, BIN2, PWMB (right motor) |
| 5, 6 | left encoder A, B |
| 7, 10 | right encoder A, B |
| 8, 9 | MPU-6050 SDA, SCL |
| 3V3 | TB6612FNG VCC and STBY, both encoders, MPU-6050 |

Power the encoders from 3.3 V, not 5 V: the C3's pins aren't made for 5 V signals. On the driver,
AO1 and AO2 go to the left motor, BO1 and BO2 to the right.

**Sensor C3**

| GPIO | Wired to |
|---|---|
| 4, 5 | VL53L7CX SDA, SCL |
| 6, 7 | LD2410C TX, RX |
| 20, 21 | LD2450 TX, RX |
| 10 | servo signal |
| 3V3 | VL53L7CX VIN and LPn (INT stays free) |
| 5V | both radars |

The pins for the laser and the LD2410C are the same as on a [SenseBot](wiring.md#sensebot-esp32-c3-super-mini).

### Raspberry Pi 5

![The Pi's 40-pin header in the robot](img/robot-pi-wiring.svg)

| Pin | Pi | Wired to |
|---|---|---|
| 1 | 3V3 | DHT22 VCC |
| 2 | 5V | both amplifiers' VIN |
| 3, 5 | GPIO2, 3 | power module SDA, SCL |
| 4 | 5V | servo + |
| 6 | GND | power module |
| 7 | GPIO4 | DHT22 DATA |
| 8, 10 | GPIO14, 15 | GPS RX, TX |
| 9 | GND | DHT22 |
| 11 | GPIO17 | GPS PPS |
| 12 | GPIO18 | amplifiers' BCLK, microphones' SCK |
| 14 | GND | GPS |
| 17 | 3V3 | GPS VCC, microphones' VDD |
| 20 | GND | servo |
| 25 | GND | both amplifiers |
| 35 | GPIO19 | amplifiers' LRC, microphones' WS |
| 38 | GPIO20 | both microphones' SD |
| 39 | GND | both microphones |
| 40 | GPIO21 | both amplifiers' DIN |

- The microphones take **3.3 V only**. They share one data pin: tie L/R to ground on one and to
  3.3 V on the other.
- Keep pin 36 (GPIO16) empty: the sound driver uses it. What the amplifiers' SD and GAIN pins do is in
  [Wiring](wiring.md#sound-inmp441-and-max98357a).
- The LD2450 can also go on the Pi, on pins 32 and 33, where `pieye` reads it today, instead of the sensor C3.
- The screen plugs into CAM/DISP 0 and the camera into CAM/DISP 1. Both C3 boards and the lidar's
  USB board plug into USB, which leaves one port free.
- This replaces the header in [Wiring](wiring.md#pifacet-raspberry-pi-5), which is piFacet
  without a body. The DHT22 and the GPS data pins stay the same, and there's no OLED.

## Building it

### Measure before printing

- **Screen**: outline (about 106 × 68 mm), thickness, and the picture (95 × 54 mm).
- **Laser board**: the spacing of its two big holes, estimated at 19.4 mm.
- **Motors**: the fit of motor, plug, coupling and wheel together.
- **Power module**: height, which way its sockets face, and the holes for its button and charge
  socket.
- **Microphones**: 14 mm round, with two edge notches.
- **Lidar**: the three ears (46.8 mm and 31.9 mm apart on the maker's drawing), the height of its
  square body (22.2 mm), and the USB board, whose size is a guess from photos.

Then print one fork leg first, and check that the bearing presses in and the motor slides in.

### Order of assembly

1. Melt in the heat-set inserts, and solder leads to every small board: 400 mm for anything that
   reaches the head, 200 mm for the rest.
2. Legs: bearing, motor, cap, coupling, wheel. Then join them with the top plate, with the
   MPU-6050 screwed firmly to it.
3. Drum: the DHT22, then the power module on its sled, **without cells**.
4. Board tray: servo and laser, balance C3, motor driver. Wire the motors and the power, then
   screw the Pi above them and wire its header.
5. Waist over the tray, then the four landing arms.
6. Head: bezel, camera and its ring, lidar, radars, microphones, GPS antenna. Then the shoulders with their
   speakers and amplifiers.
7. Set the head on the waist. Fit the screen and its four clips **before** the sensor deck, which
   blocks one of them.
8. Wire the sensor C3, hang the arms, and fit the stop button and the back cover.

### First power-up

1. With no cells in, check with a meter that no supply is shorted to ground.
2. Put the cells in the way the module marks. Stop if its reverse light comes on.
3. Check for 5 V at the USB-C cable before it goes into the Pi.
4. Test the motors with the wheels off the floor. A forward lean should turn both wheels forward,
   and the stop button should cut them.
5. For the first balancing, hold it by the shoulders on a soft floor, away from stairs.

Lithium cells can start a fire if they're shorted or charged wrongly. Have someone who knows them
check the wiring before the first charge, and don't leave it charging unattended.

## How it should behave

From a physics simulation with perfect sensors, on smooth floorboards. The motor strength is an
assumption (0.118 N·m stall), not a measurement.

| | Simulated |
|---|---|
| Turning on the spot | a full turn in about 6 s, drifting about 2.5 cm over 2½ turns |
| Motor effort while turning | up to about 80% of the assumed strength |
| Lean while driving or turning | up to 3.5° |
| A short push | recovers from 8 N, falls at 10 N |
| Landing arms touch the floor | at 3.4° forward or back, 4.8° sideways |

- **Balance comes before steering.** When steering could take motor power away from balancing, the
  robot got stuck leaning on its landing arms. The firmware needs the same rule.
- **It needs about 36 cm of clear floor to turn around.**
- **Carpet wasn't tested**, and will make turning harder. If the motors turn out weak, change to
  100 RPM N20s before changing the wheels.
- **The lidar tilts with the robot.** At 3.5° of lean its beam meets the floor about 5½ m ahead, so
  the software has to use the tilt sensor. It also looks over anything lower than 33 cm.
- **It doesn't avoid obstacles yet.** In one run it drove into a book and stayed there.

## Still to do

- [ ] Measure the real parts and correct the model
- [ ] Before ordering it in nylon: powder printing makes the parts solid, about 230 g heavier than
      filament, much of it high up in the arms and forearms. Hollow the thick parts, then test the balance
      and the insert holes again
- [ ] Balance C3 firmware: balancing, driving, steering, encoders
- [ ] Sensor C3 firmware: both radars, the VL53L7CX and the servo sweep
- [ ] Read the lidar on the Pi (USB serial, 230400 baud) and correct it for tilt
- [ ] Try two INMP441 and two MAX98357A together on the Pi 5 with the `googlevoicehat-soundcard` overlay ([how](wiring.md#sound-inmp441-and-max98357a))
- [ ] Let piFacet pick the I2S speakers: it prefers USB ones now
- [ ] Try the IMX708 with `pieye.py`, which now has its autofocus, HDR and whole wide view ([camera](wiring.md#camera))

## Parts status

As of 24 December 2026:

- **On hand**: Raspberry Pi 5, 4.3" screen, ESP32-C3 Super Minis, TB6612FNG, DHT22, ATGM336H, LD2410C, MPU-6050, motors, speakers, amplifiers, microphones, camera and its ribbon, LD2450, servo
- **Due about 30 December**: VL53L7CX
- **Due about 31 December**: LD19 lidar
- **To buy**: display ribbon, two USB cables, right-angled USB adapter, 5 A fuse and holder, 18 AWG wire, filament
- **To check**: wheels and couplings, UPS module, cells and charger, stop button, bearings, capacitor, fasteners
