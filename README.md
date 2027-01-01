# Facet

A robot face for your local AI models. Hold to talk, and it answers out loud with a fluidly
animated face. It ships with one persona, **Facet**; make your own in the Persona Studio (a
personality, a cloned voice, a face style or your own picture) and share them as persona packs.

It runs in two places, with the same personas and the same face engine:

| | Web face | Waveshare device |
|---|---|---|
| Hardware | any computer or tablet with a browser | ESP32-S3-Touch-AMOLED-2.16, or the round 1.75C |
| Install | the desktop app, or open a page | flash once from the app, then send personas over Wi-Fi |
| Talk | hold Space, the button, or the face | hold the screen |
| Fullscreen | kiosk mode (press F) | always |

**The only server you need is a model server** on your network: for example
[omlx](docs/setup.md#omlx) on a Mac, but any OpenAI-compatible server works. It does speech-to-text (Parakeet), chat (qwen4, gemma4…) and speech
(Qwen3-TTS, which clones each persona's voice from a short clip).
Each face talks to it directly; there is no extra backend to run. Several servers work too
(say omlx on the Mac and a Raspberry Pi with offline models): each server has its own model
picks, and each device uses one, optionally falling back to the next when it doesn't answer. Optionally, personas can look things
up through an [MCP tool server](docs/tools.md) on the LAN. Ours is [facet-mcp](https://github.com/lilBadWolf/facet-mcp): one
download for a Raspberry Pi or a Linux machine, which also keeps the house's cameras, the people the
Facets know by face and voice, their memories, reminders and music. [What we run locally](docs/stack.md)
lists the whole setup.

```mermaid
flowchart LR
  subgraph Faces
    W[Web face<br/>browser]
    D[Waveshare AMOLED<br/>ESP32-S3]
  end
  O[(model server, e.g. omlx<br/>Parakeet · LLM · Qwen3-TTS)]
  M[(MCP tools, optional)]
  W -- HTTP --> O
  D -- HTTP over Wi-Fi --> O
  W -. tools .-> M
  D -. tools .-> M
  W -- Send to device --> D
  H[(Home Assistant)] -. announcements .-> D
  P[personas/*.yaml] -- build --> J[web/pack.json]
  J -. loaded by .-> W
  J -. embedded in .-> D
  D -. ESP-NOW .-> C3[ESP32-C3 nodes<br/>firmware-node/: motors · servos · LEDs]
```

## Download

Installers for Windows, macOS (Apple Silicon) and Linux are on the
[Releases](https://github.com/lilBadWolf/facet/releases/latest) page. The app updates itself:
it checks at startup and asks before installing. Each release also carries the board's
firmware (`facet-esp32s3-v….bin`), and the app's flasher has it built in.

The macOS build isn't notarized: the first time, right-click Facet.app → **Open**.

## Quick start (web, from source)

```bash
python -m venv .venv && .venv/Scripts/pip install pyyaml   # macOS/Linux: .venv/bin/pip
.venv/Scripts/python tools/serve.py
```

Open http://localhost:8765, then click **Power on**. Type to talk right away. Voice input
needs a speech-to-text model loaded in omlx (Parakeet) ([setup](docs/setup.md#omlx)).

- Press **F** for fullscreen kiosk mode, so the face takes over the screen.
- **⚙ Settings** lists the **model servers** (add one, or **Scan network** in the desktop app),
  picks the chat, speech-to-text and voice models from what they hold, and sets the MCP tools URL,
  plus a **volume** slider and display toggles:
  captions, a **Device frame** that shows the face as the square 2.16" screen, and a round mask.
  Keys 1–8 still trigger expressions; the gallery and the Studio preview them too.
- **Devices → This computer** names this Facet and says which room it's in, and where home is.
- **⚙ Settings → Admin** opens three pages:
  - **Persona Studio**, where you create personas (below).
  - **Integrations**: this computer's camera (*Enable Look*, so a vision chat model such as
    qwen4 can look when you ask "what am I holding?"; *Always On*, so it notices people coming
    in, wakes and greets them by name; *Share Camera* with the other Facets), the house's
    cameras on the tool server, and Home Assistant's cameras and motion sensors.
  - **People**: the faces and voices the Facets know, to name and check, and what they remember
    about each person and for themselves, to read, change, pin or delete. Add someone with *Take picture*, *Upload* or *Record voice*.
  These need a tool server that offers them, such as [facet-mcp](https://github.com/lilBadWolf/facet-mcp). See
  [architecture](docs/architecture.md#camera-web-and-desktop).
- The **gallery** (`/gallery.html`) shows every face animating side by side.
- The **Persona Studio** (`/studio.html`, or Settings → Admin) is where you create personas: voice, face style,
  colors, or your own picture animated as a puppet.

**Desktop app.** The same face as a standalone window (Tauri). To build it yourself,
`npm run desktop:build` gives `Facet.exe` and an installer. See
[docs/setup.md](docs/setup.md#desktop-app). It can share the face with other devices on
your network or tailnet (⚙ Settings → Share on network), with a QR code to open it.

## Device

The board runs the same personas on its own over Wi-Fi: hold the screen to talk, swipe to
change persona, tap the side button to replay, hold it to sleep. It looks things up with
the same MCP tools, and Home Assistant can add it as an Assist satellite to play
announcements. **Devices → Send personas** puts the personas you pick on it (faces, cloned
voices and personalities) with no reflashing; the Devices page also holds each board's own
settings, and this computer's.

**Flash it from the desktop app** (Windows, or Chrome/Edge on the web face): ⚙ Settings →
Device → flasher, plug the board in over USB-C and click Install. When it's done, the flasher
asks for your Wi-Fi network and sends it to the board over USB. Nothing to compile.

See [docs/setup.md](docs/setup.md#device) to build it yourself with ESP-IDF, and
[using the device](docs/setup.md#using-the-device) for the rest.

## Layout

```
personas/        persona definitions (YAML) + shared settings -> built into web/pack.json
web/             the web face: face engine, browser brain, Persona Studio, flasher page
desktop/         Tauri wrapper that ships web/ as a standalone desktop app
firmware/        ESP-IDF project for the Waveshare board (embeds web/pack.json)
                 common/facet_link.h: the ESP-NOW protocol shared with body nodes
firmware-node/   ESP-IDF template for ESP32-C3 body nodes (wheels, head, lights, senses)
tools/           build_pack.py, serve.py, release_firmware.sh
.github/         publish.yml: tests, firmware and desktop builds, the GitHub Release
tests/           node + pytest tests (npm test)
docs/            what we run, architecture, hardware, wiring, capabilities, face engine, personas, tools, setup, roadmap
```

## Docs

- [What we run locally](docs/stack.md): the model server, the tool server and the rest of the setup Facet is built with
- [Architecture](docs/architecture.md): how the pieces fit, cameras, rooms, people and voices, and the latency budget
- [Hardware](docs/hardware.md): the board, its pin map, and what to verify on arrival
- [Wiring](docs/wiring.md): the sensors on a SenseBot (ESP32-C3 Super Mini) and on piFacet's Raspberry Pi
- [Robot](docs/robot.md): a balancing body for piFacet: CAD and print files, hardware list, wiring and assembly (designed, not built yet)
- [Little robot](docs/little-robot.md): a desk body for the Waveshare board that doesn't move: CAD and print files, hardware list and assembly (designed, not built yet)
- [EyeBot body](docs/eyebot-body.md): a ball on a pole or a wall arm for an EyeBot camera, aimed by hand: CAD and print files, hardware list and assembly (designed, not built yet)
- [Print requirements](docs/print-requirements.md): material, accuracy and finish for all the printed bodies, to send to a print service for a quote ([PDF](docs/print-requirements.pdf))
- [Capabilities & ideas](docs/capabilities.md): the board's sweet spots, and the C3 Super Mini and Pi plan
- [Tools (MCP)](docs/tools.md): personas look things up (time, web, Wikipedia, math) via an MCP server on the LAN, and what Facet uses from it
- [Face engine](docs/face-engine.md): rigs, springs, lip-sync, and the device rendering plan
- [Personas](docs/personas.md): file format, voices, the Studio, and writing good personas
- [Setup](docs/setup.md): omlx, web, ESP-IDF, flashing, using the device, Home Assistant, troubleshooting
- [Roadmap](docs/roadmap.md): milestones and the first-boot checklist
- [Releasing](docs/setup.md#releasing): how a push to `main` becomes a release

Public domain ([Unlicense](LICENSE)). The SenseBot's VL53L7CX driver is STMicroelectronics'
[BSD 3-Clause](firmware-sensebot/components/vl53l7cx/LICENSE) code.

*All artwork in this repo is original and drawn procedurally. Personas you make, with their
pictures and voice clips, live in your own persona packs, not in the app.*
