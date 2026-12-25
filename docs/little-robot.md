# Little robot

A desk body for the [Waveshare board](hardware.md): the little sibling of piFacet's
[robot](robot.md), with the same TV head, wide shoulders and ribbed arms. The cased
ESP32-S3-Touch-AMOLED-2.16 is its face, ears and voice. It doesn't move: the wheel is fixed, and
the USB-C cable runs down through it and out at the back of the base.

**Status: designed, not built.** The figures are calculated or simulated, and nothing has been
test-fitted. [Measure your unit](#measure-before-ordering) first.

![The little robot from the front, at an angle: a screen for a face, a sound scoop on each side of the head, ribbed arms, one fat wheel on a wide base](img/little-robot-front.png)

| | |
|---|---|
| Size | 128 mm wide, 112 mm deep, 168 mm tall |
| Weight | about 960 g: 320 g of printed parts, 565 g of steel in the base, and a guessed 60 g for the unit |
| Power | the unit's own USB-C, always plugged in |
| Spare room | a 75 × 40 × 22 mm bay in the base, for a battery later |

![Back and front views](img/little-robot-front-back.png)

## Files

In [`printables/little-robot/`](../printables/little-robot/), all STEP, in mm:

| File | For |
|---|---|
| [`little-facet-robot.step`](../printables/little-robot/little-facet-robot.step) | The whole assembly, bought parts included. Use this one to change or measure the design |
| [`print/`](../printables/little-robot/print/) | One file per printed part, to send to a print service. Order two of the arm and two of the hand, one of everything else |

## Hardware list

| Part | Qty | Job |
|---|---|---|
| Waveshare ESP32-S3-Touch-AMOLED-2.16, in its case | 1 | face, ears and voice |
| USB-C cable, 1.5 to 2 m, thin and flexible, straight plug | 1 | the plug's body must be under 14 × 12 mm |
| USB power supply, 5 V, 2 A or more | 1 | |
| Steel flat bar, 40 × 10 mm, cut to 90 mm, edges filed | 2 | keeps it from tipping |
| Self-tapping screw for plastic, pan head, 3 × 10 mm | 14 | all the joints |
| Self-adhesive rubber foot, 10 mm across, 2.5 mm high | 4 | |
| Cable tie, 2.5 × 100 mm | 2 | holds the cable in the base |
| Thin double-sided foam tape | | holds the steel bars |
| Two-part epoxy that lists nylon | | arms and hands; ordinary super glue grips nylon poorly |

### Printed parts

To ask for a quote before sharing the design, send [Print requirements](print-requirements.md).

Made for a print service, not a home printer: SLS or MJF in PA12 nylon, dyed or painted. Upload the
STEP files in millimeters, and ask them to clear loose powder from the wheel, the shoulders and the
small holes. If they smooth the parts, ask whether sizes change: the screw holes must stay 2.7 mm.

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

### Measure before ordering

- **Unit**: the case, and the starred positions above. The head leaves about 0.3 mm on each side.
- **USB-C plug**: its body must be under 14 × 12 mm to pass through the wheel.
- **Weight of the unit**: 60 g is a guess, and it's up high.

Then order the head alone and try the unit in it before ordering the rest.

### Order of assembly

1. Screw the waist to the head, then the fork to the waist. Do both before the wheel goes in: it
   hides these screws.
2. Glue the hands into the arms and the arms into the shoulders. Leave it upside down to set.
3. Screw the wheel to the base with the two inner screws, then the base to the fork with the two
   outer ones.
4. Push the USB-C plug up through the base, wheel, fork and waist. Plug in the unit, check that it
   lights, slide it in and screw on the frame.
5. Coil about 80 mm of spare cable in the base, tie it to the rib, and lead it out of the notch at
   the back.
6. Tape both steel bars into the front of the cover. **Don't leave them out.**
7. Hook the cover in at the back, screw it shut and add the feet.

## Tipping

In a simulation with no battery fitted, it stays up under a steady 2 N push (about 200 g) at the top
of the head from the front, side and back. A 2.5 N push from the front knocks it over. A tug on the
cable wasn't simulated. It weighs almost a kilogram, so keep it back from table edges, and away from
small children, because of the small screws and feet.

## Still to do

- [ ] Measure a real unit and a USB-C plug, and correct the model
- [ ] Order the head as a test piece
- [ ] Have someone qualified look over the design
- [ ] Compare how well it hears with and without the scoops
- [ ] Battery (optional): none is designed yet. It needs a protected cell, and the unit's battery
      connector is inside its case. [Check the polarity](hardware.md#verify-when-it-arrives) first
