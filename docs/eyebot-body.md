# EyeBot body

A ball on a pole for an [EyeBot camera](architecture.md#eyebot-cameras), for a shelf, a desk or a
wall. You aim the ball by hand while the base stays put, the cable runs down inside the pole, and
the sign clicks out so you can make your own. The thin antennas are only for looks.

**Status: designed, not built. Don't print or order the whole set yet:** several board sizes were read
off shop photos. [Measure your boards](#measure-before-printing) first.

![The EyeBot from the front, at an angle: a blue ball with a beige grille and a big black lens ring, long thin antennas swept back, on a pole with a sign that says EYEBOT and a round base](img/eyebot-body-front.png)

| | |
|---|---|
| Size on the desk stand | 142 mm wide, 219 mm deep, 322 mm tall, antennas included. The ball is 104 mm across |
| Weight | about 1.15 kg on the desk stand, 750 g of it the steel disc in the base |
| Aim | 45° to each side, 20° up and 25° down. Friction holds it |
| Power | the camera board's own USB-C, always plugged in |
| Camera board | either of two, [below](#pick-a-camera-board) |
| Stand | desk pole, short wall arm or long wall arm, [below](#pick-a-stand) |

![Back view, with the vents, the cable slot and the clips that hold the sign](img/eyebot-body-back.png)

## Files

In [`printables/eyebot/`](../printables/eyebot/):

| File | For |
|---|---|
| [`eyebot.step`](../printables/eyebot/eyebot.step) | The whole assembly as STEP, in mm, bought parts included. It's shown on the desk stand, with the other camera set, the blank sign and both wall arms beside it. Use this one to change or measure the design |
| [`petg/`](../printables/eyebot/petg/) | Printing at home in PETG: one `.3mf` per part, the right way up, with walls, infill and supports set. See [Print it at home](#print-it-at-home) |
| [`print/`](../printables/eyebot/print/) | One STEP file per printed part, in mm, to send to a print service |

Print or order only the parts for your camera board and stand.

## Pick a camera board

Only the parts that hold the board change.

| | ESP32-CAM | Waveshare ESP32-S3-CAM |
|---|---|---|
| Board | with its USB-C programmer board and clip-on antenna, 26.9 × 39.8 mm | ESP32-S3-CAM-OVxxxx, 37 × 37 mm |
| Print | `carrier-esp32-cam`, `lens-ring-esp32-cam` | `carrier-waveshare`, `lens-ring-waveshare` |
| Held by | clips | four M2 screws |
| USB-C plug | angled 90° sideways, up to 23.7 × 10.9 × 6.5 mm | angled up or down, up to 22 × 12 × 11 mm |

The Waveshare board's speaker has no holder yet.

## Pick a stand

| | Desk stand | Short wall arm | Long wall arm |
|---|---|---|---|
| Print | `pole`, `base`, a sign | `wall-arm-short` | `wall-arm-long` |
| Wall to the ball's middle | | 135 mm | 186 mm |
| Fixed with | its own weight | screws, or 3M tape on a smooth, solid wall | screws only |
| Antenna rods | full length | trimmed, or they hit the wall | full length |

![The ball on the long wall arm, with four screws through the wall plate](img/eyebot-body-wall.png)

The wall arms have no sign.

## Hardware list

| Part | Qty | Job |
|---|---|---|
| Camera board, one of the two above | 1 | |
| USB-C cable with an angled plug, as above | 1 | the plug at the other end must pass a 13.4 mm hole |
| USB power supply, 5 V, 2 A or more | 1 | |
| M3 × 12 socket head screw | 8 | 4 for the camera carrier, 4 to close the ball |
| M4 × 14 socket head screw | 2 | tilt |
| M4 × 16 socket head screw | 1 | turning friction |
| M4 locknut, nylon insert | 3 | for the three M4 screws |
| M4 × 6 set screw, flat point | 1 | stops the ball from turning too far |
| Solid fiberglass rod, 2 mm, not metal or carbon | 1.2 m | antennas: 6 at 120 mm, 4 at 85 mm, 4 at 25 mm |
| Soft vinyl end cap for 2 mm rod, about 4 × 8 mm | 14 | rod tips |
| Clear 5-minute epoxy | | rods, tips, coil mount and lens ring |
| **Waveshare board:** M2 × 8 socket head screw | 4 | |
| **Desk:** mild steel disc, 110 × 10 mm, deburred | 1 | keeps it from tipping |
| **Desk:** M3 × 10 socket head screw | 3 | pole to base |
| **Desk:** self-adhesive rubber foot, 8 × 2.5 mm | 8 | |
| **Desk:** thin double-sided foam tape | | holds the disc |
| **Wall:** 4 × 40 mm countersunk screw | 4 | with anchors for your wall, each rated to pull at least 15 kg |
| **Wall:** stick-on cable clip | 4 | takes the cable's weight off the arm |
| **Short arm, taped:** 3M VHB 5952 strip, 25 × 118 mm | 4 | in place of the screws |

The rods and tips are ordinary hobby parts. Search for "2 mm solid fiberglass rod" at kite-making
shops ([Fly Market](https://www.flymarketkites.com/economy-carbon-fiberglass/fiberglass-solid-rod),
[Prism](https://prismkites.com/products/solid-fiberglass-rods)), eBay or Amazon, and "2 mm vinyl end
cap" for the tips. Get solid rod, not tube, and not carbon: carbon blocks Wi-Fi.

### Printed parts

Print them at home in PETG, or have a print service make them in nylon. The files are the same shapes.

| Part | Size (mm) | Color |
|---|---|---|
| `back-shell` | 110 × 69 × 107 | Misty Blue |
| `front-shell` | 110 × 43 × 107 | Misty Blue |
| `grille` | 76 × 38 × 61 | Dark Beige |
| `neck-joint` | 33 × 38 × 36 | Dark Beige |
| `coil-mount` | 14 × 14 × 37 | Black |
| `lens-ring-esp32-cam` or `lens-ring-waveshare` | 36 × 18 × 36 or 36 × 21 × 36 | Black |
| `carrier-esp32-cam` or `carrier-waveshare` | 76 × 22 × 62 or 76 × 14 × 58 | Gray |
| `pole` (desk) | 111 × 48 × 186 | Gray |
| `base` (desk) | 134 × 134 × 17 | Gray |
| `sign-eyebot`, `sign-blank` (desk) | 105 × 52 × 6, 105 × 52 × 4 | Misty Blue, with Dark Beige letters |
| `wall-arm-short` or `wall-arm-long` | 120 × 147 × 173 or 120 × 198 × 173 | Gray |

The colors match the [two](robot.md) [robots](little-robot.md) and are named after Bambu PETG Basic:
Misty Blue `#688197`, Gray `#7F7E82`, Dark Beige `#DBC8B7`, and black.

One of each.

## Print it at home

Every part fits a 256 × 256 mm bed, such as a Bambu Lab P3C's. The largest is the base, 134 mm across.
**Nobody has printed this yet**, so start with [the front](#print-the-front-first).

| Color | Desk stand, ESP32-CAM parts | PETG |
|---|---|---|
| Misty Blue | both shells, `sign-eyebot` | about 129 g |
| Gray | base, pole, carrier | about 170 g |
| Dark Beige | grille, neck joint, sign letters | about 30 g |
| Black | lens ring, coil mount | about 10 g |

That's about 340 g, plus supports. For a wall, swap the base, pole and sign for an arm: about 264 g for
the long one, or 232 g for the short one.

### Settings

The files carry the walls, infill and supports. Some slicers drop them, so check.

| Part | Walls | Infill | Supports | On the bed |
|---|---|---|---|---|
| `back-shell`, `front-shell` | 3 | 20% | **on** | the open side |
| `grille` | 3 | 40% | **on** | its back |
| `neck-joint` | 5 | 60% | **on** | the bottom of its ring |
| `pole` | 6 | 70% | **on** | its foot, standing up |
| `wall-arm-long`, `wall-arm-short` | 6 | 50% | **on** | the wall plate |
| `base` | 4 | 20% | off | its top, so upside down |
| `carrier-*` | 4 | 50% | off | its back |
| `lens-ring-*` | 3 | 30% | off | the wide front rim |
| `coil-mount` | 4 | 40% | off | its top, so upside down |
| `sign-*` | 3 | 30% | off | its back, letters up |

- **Material:** PETG, dried first. PLA softens in heat, and the ball gets warm.
- **Layers:** 0.2 mm, with a 0.4 mm nozzle, on a textured plate.
- **Supports:** if your printer can switch filaments, use PLA just for the layers that touch the part,
  with no gap. PLA lifts off PETG cleanly. Set this in the slicer, as the files don't carry it.
- **Brim:** add one to the pole and the coil mount, which stand tall.
- **Sign:** `sign-eyebot` prints in two colors at once. Pick the filament for the plate and the letters
  in the slicer.

### Print the front first

1. Print the front shell, the grille, the lens ring and your carrier.
2. The grille should drop into the window, and the ring into the grille. The board should go into its
   carrier without force.
3. Drive one M3 × 12 screw into a post. It should cut its thread without splitting the plastic. If it's
   very stiff, turn a 2.5 mm drill through by hand.
4. Then print the rest. Click a sign into the clips early on, as PETG clips may feel stiff.

### Clean up

- Take out all the supports, above all inside the shells and the arm's cable way. Pass the cable's
  straight plug through the pole or arm.
- Sand the top of the pole or arm until the neck joint turns on it.
- Turn a 2.2 mm drill through each rod hole by hand, and roughen every spot you'll glue. Pick an epoxy
  that lists PETG.

## Or use a print service

Ask for PA12 nylon by SLS or MJF, and upload the STEP files in millimeters.
[Print requirements](print-requirements.md) has the material, accuracy and finish to ask for. It lists
this model without the wall arms, so give the service their sizes too.

If the parts are painted, leave the neck joint, coil mount and carrier bare, since paint would jam them.
On the others, keep paint off the rod holes, the sign clips, the seam, and the top of the pole or arm.

## Measure before printing

If a figure is off by more than 0.3 mm, correct the model first.

**ESP32-CAM**

| | In the model (mm) |
|---|---|
| Board | 26.9 × 39.8 |
| Both boards stacked, front face to back face | 13.2 (room for up to 16.2, but the pads must match) |
| Lens center to the USB-C edge | 29.5 |
| Lens tip above the board | 8.0 |
| Lens barrel, across | 8.0 |
| Flash from the lens center | 11.4 sideways, 19.2 up |
| Thick end of the antenna | 5.5 |

**Waveshare ESP32-S3-CAM** (outline and hole spacing are from Waveshare's drawing)

| | In the model (mm) |
|---|---|
| Lens center to the USB-C edge | 27.1 |
| Lens tip above the board | 8.7 |
| Tallest part on the back | must be under 9.9 |
| Around each mounting hole, on the back | nothing within 2.4 of its middle |

**Cable:** check both plugs against the sizes above. For a wall arm, also see that the straight plug
passes the corner inside it.

## Building it

![A cut through the middle, from the side: the boards behind the lens ring, the neck joint on top of the hollow pole, the cable running down it, and the steel disc in the base](img/eyebot-body-inside.png)

Run the camera on the desk for an hour with the cable you'll use before you start.

1. Cut the rods damp, with a mask, gloves and eye protection: fiberglass dust irritates. Round the
   ends. For the short wall arm, trim the five plain 120 mm rods to 90 mm, and both rods for the coil
   mount to 60 mm.
2. Press the three locknuts into the neck joint and start the M4 × 16 screw. Put the joint in the
   back shell with the two M4 × 14 screws, tight enough that it moves stiffly.
3. Push the real antenna into the upper right socket (seen from the front), lead first. The Waveshare
   board uses its built-in antenna, so there it's only for looks.
4. Set the joint on the pole or wall arm. Lock it with the M4 × 6 set screw, then check that it still
   turns 45° each way.
5. Feed the cable's straight plug down through the joint and out at the bottom, leaving about 200 mm
   in the ball.
   - **Desk:** lay it in the base's groove, screw the base on with the M3 × 10 screws, tape in the
     steel disc and add the feet. **Don't leave the disc out.**
   - **Wall:** feed the plug back up into the arm through the same opening, and out by the plate.
6. Tighten the M4 × 16 screw through the hole in the back shell's side until the ball stays where you
   point it.
7. Glue the lens ring into the grille and set the grille in the front shell. Clip or screw the board
   to its carrier, USB-C at the top, and screw the carrier in with four M3 × 12 screws.
8. Plug in the cable and the antenna, and check the picture. It comes in upside down: flip it on the
   EyeBot's dashboard.
9. Close the ball with four M3 × 12 screws. Snug is enough, as they cut their own thread. If it won't
   close by hand, something is pinched.
10. Glue a 120 mm and an 85 mm rod into the coil mount, and the mount into the socket beside the real
    antenna. Then glue in the other rods and put a soft tip on all 14.
11. Click a sign in: lower corners first, then press the top back.

Turn and tilt it to each end and see that the cable never pulls tight. After an hour's running, the
ball should feel warm at most, not hot.

### On a wall

- Keep it out of children's reach, and not above a bed, a cot or a seat. Check for pipes and wires
  before drilling.
- **Screws** are the better choice: into a stud, or with anchors rated for that wall.
- **Tape** is for the short arm only, on tile, glass, metal or sealed wood. Paint can peel off with
  it. Clean the wall and the plate with alcohol, stick the four strips upright, press hard, and leave
  it 3 days before hanging the ball. Look for lifting edges every month.
- Clip the cable just below the plate, so a tug doesn't pull on the arm. Hold the arm still when you
  aim the ball.

## What was checked

Calculated or simulated, never built:

- **Rod clearance on a wall arm**, at every degree of turn and tilt: the closest rod passes the long arm
  itself by about 6 mm. With trimmed rods, the short arm's come within about 8 mm of the wall.
  Full-length rods on the short arm hit the wall.
- **A hard knock, printed in PETG** (30 N sideways at the ball, plus 50 N down on the wall arms). The aim
  was to hold twice that:

  | | Holds | The end moves |
  |---|---|---|
  | Pole | 2.4 times | about 3 mm |
  | Long wall arm | 2.35 times | about 4 mm |
  | Short wall arm | 3.3 times | about 2 mm |

  That's for a good print. **A poor one could break below the knock itself**, because layers pull apart,
  so don't cut the walls or infill on the pole and arms.
- **Not checked:** the 3MF files in a slicer, the joint, clips, screws, anchors and tape, sagging over
  the years, wear in the joint, and heat inside the ball.

## Still to do

- [ ] Measure the real boards and cables, and correct the model
- [ ] Add the wall arms to the [print requirements](print-requirements.md)
- [ ] Print the front shell, grille, lens ring and carrier as a test piece
- [ ] Have someone qualified look over the design, the wall arms above all
- [ ] A holder for the Waveshare board's speaker, once it's measured
