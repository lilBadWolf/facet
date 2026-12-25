# Facet 0.1.8

> **⚠️ The 3D models aren't ready to print.** The robot, little robot and EyeBot body designs in `printables/` are still in pre-planning. None of them has been printed, built or test-fitted, and some sizes were read off photos. They're there to look at, and they will change. **Print at your own risk.**

**Seeing the room**
- Ask *"What am I holding?"* or *"Do you recognize everyone here?"* on the boards too. A Facet uses the cameras in its own room and picks the best view.
- **Who's here is whoever the latest picture shows.** Someone who has left is no longer greeted as if they were still there.
- **New faces wait on the People page** to be named. A persona only asks a stranger who they are when they're alone.
- The app takes a sharper webcam picture, so it can recognize faces across the room.
- An EyeBot can light up a dark room for one picture.
- **Integrations** has a *Remember this room* switch for each camera, so personas can tell you what a room looks like and where things are. Every camera starts off.

**SenseBots**
- **New: the LD2450 radar**, which follows up to three people and shows where each one is. It's been tried on a Raspberry Pi's own pins, but not on a SenseBot yet.
- Plug a SenseBot into a Raspberry Pi by USB and its sensors become the Pi's own.
- The direct link (ESP-NOW) now pairs with a board that has its own name.

**piFacet (Raspberry Pi)**
- **A wake word for each persona.** "Hey *persona*" brings that one to the screen and listens. You choose which ones listen.
- The Pi's own models sleep until the main servers are away.
- **The IMX708 autofocus camera** (Camera Module 3, wide ones too): autofocus or a fixed distance, HDR, and a setting for modules whose lens sits differently.
- Any USB speaker becomes the output, and the small OLED screen has a GPS sky map.

**Dashboards and the app**
- One card design everywhere: device dashboards, Devices, Integrations, People, Persona Studio and the Flasher. Drag cards to move them, pull the corner to resize, click to fold. **Reset layout** puts them back.
- The camera page shows a still picture while it's paused.
- A Raspberry Pi's camera is no longer listed twice.

**Docs**
- [Wiring](https://github.com/lilBadWolf/facet/blob/main/docs/wiring.md) covers every sensor, microphone, speaker and camera option, with plain names in the diagrams.

What a Facet sees and remembers comes from a tool server ([what Facet expects of one](https://github.com/lilBadWolf/facet/blob/main/docs/tools.md)). Facet works without one.

Facet boards, EyeBots and SenseBots update over Wi-Fi from the Devices page.
