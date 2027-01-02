# Little robot

A desk body for the [Waveshare board](hardware.md): the little sibling of piFacet's
[robot](robot.md), with the same TV head, wide shoulders and ribbed arms. The cased
ESP32-S3-Touch-AMOLED-2.16 is its face, ears and voice. It doesn't move: the wheel is fixed, and
the USB-C cable runs down through it and out at the back of the base.

**Status: designed, not built.** The figures are calculated or simulated, and nothing has been
test-fitted. [Measure your unit](#measure-before-printing) first.

![The little robot from the front, at an angle: a screen for a face, a sound scoop on each side of the head, ribbed arms, one fat wheel on a wide base](img/little-robot-front.png)

| | |
|---|---|
| Size | 128 mm wide, 112 mm deep, 168 mm tall |
| Weight | about 925 g: 290 g of printed PETG, 565 g of steel in the base, and a guessed 60 g for the unit |
| Power | the unit's own USB-C, always plugged in |
| Spare room | a 75 × 40 × 22 mm bay in the base, for a battery later |

![Back and front views](img/little-robot-front-back.png)

## Files

In [`printables/little-robot/`](../printables/little-robot/):

| File | For |
|---|---|
| `little-robot-plate-1` to `-5` (`.3mf`) | Printing at home in PETG, one color to a plate, already laid out with walls and infill set. See [Print it at home](#print-it-at-home) |
| `little-robot-plates-4-and-5` (`.3mf`) | Optional: plates 4 and 5 as one two-color plate, for printers with more than one print head |
| [`little-facet-robot.step`](../printables/little-robot/little-facet-robot.step) | The whole assembly, bought parts included. Use this one to change or measure the design |
| [`print/`](../printables/little-robot/print/) | One STEP file per printed part, in mm, to send to a print service or lay out yourself. Order two of the arm and two of the hand, one of everything else |

## Hardware list

| Part | Qty | Job |
|---|---|---|
| Waveshare ESP32-S3-Touch-AMOLED-2.16, in its case | 1 | face, ears and voice |
| USB-C cable, 1.5 to 2 m, thin and flexible, straight plug | 1 | the plug's body must be under 14 × 12 mm |
| USB power supply, 5 V, 2 A or more | 1 | |
| Steel flat bar, 40 × 10 mm, cut to 90 mm, edges filed | 2 | keeps it from tipping. 3/8 × 1-1/2 inch bar cut to 3-1/2 inches also fits, about 10% lighter |
| Self-tapping screw for plastic, pan head, 3 × 10 mm | 14 | all the joints. Heads must be 6 mm across or less, so not truss or washer heads |
| Self-adhesive rubber foot, 10 mm across, 2.5 to 4 mm high | 4 | |
| Cable tie, 2.5 × 100 mm | 2 | holds the cable in the base |
| Double-sided foam tape, 1 mm thick or less | | holds the steel bars |
| Two-part epoxy for plastics | | arms and hands; pick one that lists what you printed in |

### Printed parts

Print them at home in PETG, or have a print service make them in nylon. The files are the same shapes.

| Part | Qty | Size (mm) | Color |
|---|---|---|---|
| Head and shoulders | 1 | 122 × 38 × 63 | Misty Blue |
| Screen frame (`bezel`) | 1 | 60 × 5 × 78 | Dark Beige |
| Waist | 1 | 50 × 35 × 18 | Gray |
| Fork | 1 | 54 × 35 × 57 | Misty Blue |
| Wheel | 1 | 30 × 60 × 53 | Black |
| Base | 1 | 120 × 112 × 26 | Misty Blue |
| Cover | 1 | 120 × 112 × 11 | Misty Blue |
| Arm | 2 | 21 × 21 × 52 | Gray |
| Hand | 2 | 25 × 11 × 40 | Dark Beige |

The colors are named after Bambu PETG Basic, and match the [big robot](robot.md): Misty Blue `#688197`,
Gray `#7F7E82`, Dark Beige `#DBC8B7`, and black.

## Print it at home

Any filament printer with a 0.4 mm nozzle and a bed of about 220 × 220 mm or larger should do. **Only
the wheel needs any support**, and little of it. We've printed every part (the wheel in PLA), and haven't put a whole one
together yet, so start with the head.

| Plate | Parts | Color | PETG |
|---|---|---|---|
| [1](../printables/little-robot/little-robot-plate-1-misty-blue-base-cover-fork.3mf) | Base, cover, fork | Misty Blue | about 135 g |
| [2](../printables/little-robot/little-robot-plate-2-misty-blue-head.3mf) | Head and shoulders | Misty Blue | about 74 g |
| [3](../printables/little-robot/little-robot-plate-3-black-wheel.3mf) | Wheel | Black | about 33 g |
| [4](../printables/little-robot/little-robot-plate-4-gray-waist-arms.3mf) | Waist, two arms | Gray | about 32 g |
| [5](../printables/little-robot/little-robot-plate-5-dark-beige-frame-hands.3mf) | Screen frame, two hands | Dark Beige | about 18 g |

That's about 290 g in all. The plates are arranged for a 256 mm bed. On a 220 mm
bed, plate 1 is too big: print the base and the cover separately. Keep each part the same way up.

**Optional, for a printer with more than one print head:**
[plates 4 and 5 together](../printables/little-robot/little-robot-plates-4-and-5-gray-and-dark-beige.3mf),
both colors in one go, instead of those two plates. It's sliced for a Bambu Lab P3C with 0.4 mm nozzles
and the textured plate, so for any other printer pick yours and slice it again. It saves a trip to the
printer, not time: about 2 h 25 min and 52 g, against 2 h 10 min and 48 g for the two apart. With a
single nozzle, print them apart: every color change would waste time and plastic. Ours came
out well (2027-01-02).

### Settings

The files carry the walls and infill. Some slicers drop them, so check.

| | |
|---|---|
| Material | PETG, dried first. PLA softens in heat, and the unit gets warm |
| Layers | 0.2 mm |
| Walls | 4 on every part, because screws cut their threads into them |
| Infill | 15% base, head and wheel; 25% cover and waist; 30% fork and arms; 40% screen frame and hands |
| Supports | off, except for the wheel: six tread blocks low on its sides start in the air. Use normal supports from the build plate only, at a 15° threshold, and block them in the two screw holes |
| Bed | textured, or a smooth one with glue stick, since PETG can stick too hard |

If you lay out the STEP files yourself, put these on the bed:

| Part | On the bed |
|---|---|
| Head | its back |
| Screen frame | its back, keypad up |
| Waist, fork, base | their top, so upside down |
| Wheel | the flat it stands on |
| Cover | its underside, fences up |
| Arm | the wide cuff end, peg up |
| Hand | its flat side, the one without the raised pad |

### Print the head first

1. Slide the unit in. It should go without force. If it's tight, sand the pocket or widen the gap in
   the design; the head leaves 0.3 mm on each side.
2. Drive one screw into a front hole. It should cut its thread without splitting the plastic. The
   holes are 2.7 mm; if the screw is very stiff, run a 2.7 mm drill through by hand.
3. Then print the rest.

Roughen the arm pegs and their sockets with sandpaper before gluing, and the hands' too if yours are
loose enough to need glue.

## Or use a print service

Ask for SLS or MJF in PA12 nylon, dyed or painted, and upload the STEP files in millimeters. To get a
quote before sharing the design, send [Print requirements](print-requirements.md). Ask them to clear
loose powder from the wheel, the shoulders and the small holes. If they smooth the parts, ask whether
sizes change: the screw holes must stay 2.7 mm. The parts weigh a little more in solid nylon.

## How the unit fits

![A cut through the middle, from the side: the unit in the head, the hollow wheel, the two steel bars at the front of the base and the empty bay behind them](img/little-robot-inside.png)

- **In and out**: it slides in from the front, buttons up, and the screen frame holds it by the rim
  of its case, not the glass. To take it out, remove the frame's four screws and push from the
  round hole in the back.
- **Microphones**: the case has a tiny hole on each side. A scoop on each side of the head faces
  forward and narrows to that hole. How much it helps isn't tested.
- **Speaker**: on the right as you face it, sounding through the slots in that shoulder. The right
  scoop has its own channel, but some speaker sound will still reach that microphone.
- **microSD**: a window on the left side of the head reaches the slot. It's 6.6 × 15.3 mm, so it
  may take a fingernail.
- **Buttons**: through the opening on top.

## Where the openings are

From Waveshare's own drawing (`dimensions/` in the
[example repo](https://github.com/waveshareteam/ESP32-S3-Touch-AMOLED-2.16)). Depths are from the
glass face; left and right are as you look at the screen.

| | Position (mm) |
|---|---|
| Case | 46.0 × 46.0 × 22.5, corners R5.8 |
| Buttons (top) | three, 5.3 across, 10.0 apart, 9.6 deep |
| USB-C (bottom) | centered, 8.6 deep |
| microSD (left) | 8.3 deep, 16 to 29 below the top * |
| Microphones (both sides) | about 8.4 deep, 10.1 below the top * |
| Speaker slots (right) | 12 to 19.5 deep, 17.4 to 28.6 below the top * |

\* Scaled off the drawing, not printed on it: good to about 0.3 mm.

## Building it

### Measure before printing

- **Unit**: the case, and the starred positions above. The head leaves about 0.3 mm on each side.
  Ours measures 45.8 mm wide, 22.4 mm deep, and 46.5 mm tall with the buttons, and it fits the printed head well.
- **USB-C plug**: its body must be under 14 × 12 mm to pass through the wheel. Ours is 11 mm wide and 16.4 mm
  long, so it goes through end first.
- **Weight of the unit**: 60 g is a guess, and it's up high.

Then print or order the head alone, and try the unit in it before the rest.

### Order of assembly

1. Screw the waist to the head, then the fork to the waist. Do both before the wheel goes in: it
   hides these screws.
2. Push the hands into the arms: ours are snug enough to stay without glue. Glue the arms into the
   shoulders, and leave it upside down to set.
3. Screw the wheel to the base with the two inner screws, then the base to the fork with the two
   outer ones.
4. Push the USB-C plug up through the base, wheel, fork and waist. Plug in the unit, check that it
   lights, slide it in and screw on the frame.
5. Coil about 80 mm of spare cable in the base, tie it to the rib, and lead it out of the notch at
   the back.
6. Tape both steel bars into the front of the cover, one on the other, with a single layer of tape
   under each. **Don't leave them out.**
7. Hook the cover in at the back, screw it shut and add the feet.

## Tipping

In a simulation with no battery fitted, it stays up under a steady 2 N push (about 200 g) at the top
of the head from the front, side and back. A 2.5 N push from the front knocks it over. A tug on the
cable wasn't simulated. It weighs almost a kilogram, so keep it back from table edges, and away from
small children, because of the small screws and feet.

## Still to do

- [x] Measure a real unit: it matches the drawing to about 0.2 mm, so the model stays as it is
- [x] Measure a USB-C plug: 11 mm wide, 16.4 mm long
- [x] Print the head as a test piece: the unit fits (2027-01-01)
- [ ] Have someone qualified look over the design
- [ ] Compare how well it hears with and without the scoops
- [ ] Battery (optional): none is designed yet. It needs a protected cell, and the unit's battery
      connector is inside its case. [Check the polarity](hardware.md#verify-when-it-arrives) first
