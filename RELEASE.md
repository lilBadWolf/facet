# Facet 0.1.13

> **⚠️ Most of the 3D models aren't proven.** We've printed and built one little robot, and its parts fit, though its arms need glue. The piFacet robot, the EyeBot body and the new Command Center haven't been printed or test-fitted yet, and some sizes were read off photos. They will change. **Print any of them at your own risk.**

**A piFacet that knows its room**
- Plug an LD19 lidar into a piFacet and its Sensors page draws the room in 3D.
- Line up the camera once, and a vision model names what the lidar sees: furniture, walls, doors, windows. They stay guesses until you accept them.
- It works out what's going on, like who's sitting in the chair or who came in through the door, and only says so when more than one sensor agrees. People it recognizes are on the map by name. None of that is saved, and no picture is kept. You can turn the names and the camera's looks off on the page.
- For your Facets to be told about the room, they need a newer facet-mcp than 0.1.2, which comes out separately.

**Facets on the move**
- Set a Facet to "It moves around" and it says hello when it comes near another one.
- On battery it dims first, then sleeps after 5, 10 or 15 minutes. Lifting it to look at it wakes it.
- The round board charges faster, shows a battery ring, and tells you when it's down to 15%.
- A piFacet on a UPS Module 3S shows its battery, and its character can tell you how much is left.

**Better talking**
- Cloned voices stay steadier from one sentence to the next, and sound comes through with fewer gaps.
- Small talk waits while people are talking in the room.

**Sensors**
- A SenseBot plugged into a piFacet by USB becomes its own set of sensors, with its Wi-Fi and Bluetooth off.
- SenseBots can read a VL53L7CX, a laser that sees an 8 × 8 grid of distances.

**To print**
- The little robot's guide is corrected: its wheel does need a little support. There's also an optional two-color plate for printers with more than one print head.
- New: print files for the Command Center, a desk display for the square Waveshare board. Untested.

**Updating**
- Update Facet boards and SenseBots from the Devices page. A SenseBot that's plugged into a piFacet has its Wi-Fi off: turn it on from the Sensors page first.
- On a piFacet, deploy it and run its install script again.
