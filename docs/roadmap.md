# Roadmap

## M0: Web face ✅ (Dec 16, 2026)
- [x] Face engine: springs, expressions, states, blinks, saccades, lip-sync, CRT compositing
- [x] Drawn face styles (facet, executive, cowpoke, starlet, grinner) and the picture puppet rig
- [x] Browser brain straight to omlx: streaming chat, per-sentence TTS, barge-in
- [x] Persona switching by voice ("switch to Nova") and by UI
- [x] Kiosk fullscreen mode
- [x] Persona Studio: create, edit, voice preview, picture upload, import/export
- [x] Tests for the text pipeline and the pack build
- [x] MCP tools in the web brain (time, web search, Wikipedia, math, units, dictionary) via an MCP server ([tools](tools.md))
- [x] Speech-to-text in omlx: Parakeet TDT 0.6B v3 (`parakeet-ultra-mlx`), ~0.2 s warm
- [x] One speech engine: Qwen3-TTS Base, each persona's voice cloned from a clip made in the Studio (Kokoro removed)
- [x] Today's date and time in every prompt
- [ ] Test voice input end to end with a real mic (push-to-talk in the browser)
- [x] Resting moods, phosphor-screen toggle, gallery page

## M1: First boot ✅ (Dec 17, 2026)
- [x] compiles against BSP 2.x / LVGL 9 / IDF 5.5 (Docker, IDF 5.5.2)
- [x] face renders and animates on the panel; boot progress screen
- [x] Wi-Fi connects and reaches the model server
- [x] TTS plays from the speaker (with up to 2× software gain and a limiter); the mouth moves
- [x] push-to-talk round trip (hold the screen)
- [x] swipe to switch persona (a moving touch is a swipe, never talking)
- [x] Key3: tap to replay, hold to sleep (SLEEP banner); NO SIGNAL banner when offline
- [x] the last persona used survives a power cycle (NVS)
- [ ] log shows `ESP-NOW up on channel N` with a body node listening (untested without a node)

## M2: Device polish
- [x] Every persona's face on the device: drawn by the app (`web/render.js`) and sent as sprites; eye and mouth frames swap over a base picture
- [ ] CRT effects on the device (pre-baked scanlines, glow sprites)
- [x] Sleep on Key3 hold (dimmed screen, the persona asleep: eyes shut, deep breaths, z's, drifting)
- [ ] Sleep on its own after inactivity (AMOLED burn-in); pick up to wake (IMU)
- [ ] Battery level in the UI; low-battery persona lines
- [ ] Volume control (long-press the button, or the IMU tilt)
- [x] MCP tools in the C brain over streamable HTTP (same loop as the web; see [tools](tools.md#device))
- [x] Home Assistant Assist satellite (Wyoming): HA announcements play on the device
- [x] Today's date in the device's prompts (SNTP, time zone sent from the app)
- [ ] Responses API in the C brain (server-side threads would save the device's RAM for history)

## M3: Setup without a toolchain
- [ ] Release pipeline → `web/firmware/` → `/flash.html` works end to end
- [ ] **Improv Wi-Fi over serial**: the web flasher asks for Wi-Fi right after flashing
- [ ] Device setup page (tiny HTTP server on the device, `http://facet.local`), saved in NVS:
  - Wi-Fi: change network, remember a second one
  - model server URL, chat / speech-to-text model ids, MCP tools URL (the C brain gets tools in M2)
  - volume, brightness, screen-off timeout (AMOLED burn-in), default persona, captions on/off
  - device name (mDNS hostname, so two faces don't clash)
- [ ] "Device" panel in the web app's Settings that reads/writes that page (needs CORS on the device)
- [ ] Optional: Improv over **BLE**, so a phone can set Wi-Fi without a USB cable
- [x] **Send personas from the Studio to the device** over Wi-Fi (LittleFS `/storage`: pack.json, voice clips, QOI face sprites), with a network scan to find it
- [x] **Updates over Wi-Fi** from Studio (two OTA slots, rollback if the new firmware doesn't come up)
- [x] **Device PIN** for everything that changes the board over the network

## M4: Hands-free (always listening)
Audio never leaves the device until the wake word is heard.
- [ ] **ESP-SR AFE** on the dual mics: echo cancellation (needs the speaker reference signal,
      see M1), noise suppression/beamforming, VAD. It must not wake itself while talking.
- [ ] **VAD end-of-speech**: stop recording ~0.7 s after you stop talking, no button
- [ ] **microWakeWord** on the device (TFLite Micro, models of tens of KB, proven on the S3 by
      Home Assistant). Port its detection code from ESPHome into our ESP-IDF firmware.
      Chosen over Espressif WakeNet: free stock words are mostly Chinese plus "Hi ESP", and
      custom words go through Espressif's restrictive customization process.
- [ ] Train a custom phrase ("Hey Facet") with the synthetic-sample Colab notebook;
      tune detection thresholds for false wakes vs. misses
- [ ] **Barge-in**: the wake word mid-reply stops it and starts listening
- [ ] **Follow-up window**: after a reply, listen ~5 s without the wake word
- [ ] Persona summoning already works in one breath ("Hey Facet, put Nova on, what
      time is it?"). Later: 2–3 persona-name wake words ("Hey Nova") as extra models
- [ ] Privacy: a visible listening look on the face; mute by laying it face-down (IMU)
- [ ] Web: the same in the browser (a VAD plus a browser-capable wake-word model)
- Skipped: streaming the mic nonstop to a server running openWakeWord (any phrase without
  training, but constant audio over Wi-Fi and the Mac working all day)

## M4½: Vision
- [x] Web and desktop: a `look` tool through the webcam for vision chat models (qwen4), on both
      the Responses API and chat completions ([architecture](architecture.md#camera-web-and-desktop))
- [x] ~~Web and desktop: eyes that follow you~~ (dropped: the camera isn't where the face is on screen, so the eyes looked off)
- [x] Web and desktop: several webcams; `look` picks one by name
- [x] The house's cameras on the tool server (`camera_list`, `camera_look`; Settings adds and removes them), for every Facet
- [x] EyeBot camera nodes (ESP32-CAM, `firmware-eyebot/`): `/capture` for `look`, live view, RTSP, motion reported to the room watch
- [x] EyeBots with sound (Waveshare ESP32-S3-CAM): announcements, music, and Facets that listen and speak through one ([how](architecture.md#eyebots-that-hear-and-speak))
- [x] piFacet (`pifacet/`): a Raspberry Pi as a Facet face on its screen (cage + Chromium kiosk) and an EyeBot camera (`pieye.py`)
- [x] piFacet's dashboard, wake word and offline models in this repo, with a setup script (`pifacet/models/`)
- [x] A SenseBot's GPS pulse sets piFacet's clock
- [ ] Camera node for the board: an ESP32-S3 camera board, `GET /capture` JPEG for `look`,
      face position over ESP-NOW for the eyes
- [x] Pictures in the C brain: `camera_look`'s picture goes to the vision model, like the web's
- [x] Facets find each other (`_facet._tcp`: room, persona, capabilities); `facets_list`, `facet_tell` relays a message to another Facet's persona
- [x] Messages kept for a persona who isn't on (or a sleeping Facet), passed on when they come on; `urgent` wakes it
- [x] The app and browsers are Facets too (check in with name and room; collect their messages)
- [x] "Tell everyone", and `/facets/announce` for Home Assistant (doorbell, washer)
- [x] Each turn's note says which other Facets are on, and where
- [x] Reminders for a room or persona (`reminder_set` `where`)
- [x] Faces: a catalog of the people the Facets see, named on the People page or by voice; every look says who's there
- [x] Always On: the webcam notices someone arriving, wakes and greets them by name, and sleeps when the room's empty
- [x] Rooms: only the Facets in the camera's room respond; one greets, the others wake; Home Assistant motion sensors count too
- [x] Integrations page: this computer's camera, the house's cameras, Home Assistant's cameras and motion sensors
- [x] Share the app's camera with the other Facets
- [x] Camera boards report arrivals for their room (`/presence`), like the app's camera
- [x] SenseBot sensor stations (ESP32-C3 Super Mini, `firmware-sensebot/`): radar presence, laser distance, climate, GPS + PPS; dashboard
- [x] Cameras and sensors belong to a Facet (or a SenseBot to an EyeBot, for one case holding all three): only that Facet hears them
- [x] Room memory: what each room looks like and where things are, from the cameras that are switched on for it (`describe_room`, `find_object`)
- [x] `room_climate` and `room_sensors` for every Facet; `GET /facets`, `/sensors`, `/place`
- [x] EyeBots and SenseBots update over Wi-Fi (`POST /api/ota`), refusing another device's firmware
- [x] piFacet's GPS: a stratum 1 clock locked to the pulse, and the house's town for every Facet (said as "in" there)
- [x] piFacet: read a lidar and a radar like a SenseBot's ([wiring](wiring.md#pifacet-raspberry-pi-5))
- [ ] piFacet's robot body: a balancing robot on two wheels ([design, parts and what's left](robot.md))
- [ ] A little robot body for the Waveshare board, for a desk ([design, parts and what's left](little-robot.md))
- [ ] A body for the EyeBots, for a desk or a wall ([design, parts and what's left](eyebot-body.md))
- [ ] Suggest a Facet's room from a camera picture (the person confirms it)
- [ ] Spots in a room ("on the couch", "at the desk"), named once, so a persona knows where someone is

## People
- [x] People page: faces and their pictures, named, merged, moved, removed; *Take picture* and *Upload*, matched first
- [x] Only new looks kept as a person's pictures (a new angle or light), up to 20
- [x] Memories about each person: saved about whoever is there, their facts first, listed and edited on the People page
- [x] Voices: who is speaking, by voice alone (ECAPA fingerprints on the tool server); the note says who, memories follow them
- [x] Unnamed voices named on the People page, by *Record voice*, or by themselves when heard with one known person in view
- [x] The tool server's data in one SQLite database
- [x] The People page and Integrations need the tool server's admin key

## Ready-made speech
- [x] Web and desktop: greetings, idle lines and lookup lines recorded while idle, played from Cache Storage
- [x] Lookup lines fill a silent tool lookup (only when already recorded)
- [x] Studio: *Ready-made lines* panel to hear each recording and record it again
- [x] Speech requests one at a time (first sentence ~1.5 s sooner on omlx)
- [x] Device: mounts a microSD card; *Send to device* copies the approved recordings (a toggle,
      greyed out without a card); the board plays them for its greetings and idle lines
- [x] Device: speech waits until a new persona is fully shown (fade or slide finished)
- [x] Device: a ready-made lookup line during a tool round when nothing was said first

## Memory
- [x] Recall by meaning before each reply (the query is what was said), on the tool server with qwen3-embed
- [x] Facts saved automatically after each reply (web and desktop); duplicates refused by meaning
- [x] `memory_recall` no longer offered as a tool (it cost a round and the facts were in the prompt already)
- [x] The same in the C brain (query recall; auto-save after the reply; the time and memory in a
      note with the message instead of the system prompt, so omlx's cache holds)
- [x] Each persona's own memories: a diary written after a conversation, and what it's told in confidence (web and desktop)
- [x] Changed facts replace the old ones; facts come with when they were learned
- [ ] The same on the boards (they recall a persona's own memories, but don't write them)
- [x] Facets in the same room know when another talks and what it said, take turns, and make small talk (web, desktop and boards)
- [ ] One persona asking another what they talked about
- [x] A Facet that moves around: told its room by voice, or by Bluetooth from the devices near it (boards)
- [ ] The same by Bluetooth on a piFacet, and by the robot's lidar map
- [x] piFacet's room map in 3D, from the lidar, the people radars and the camera
- [ ] A world map for a Facet that drives: where it is, kept by matching each lidar turn to the map (with the wheels'
      counts); rooms joined through their doors; the map kept as it's explored instead of as distances from one spot
- [x] A short summary of the conversation when the thread starts over, so long chats keep their thread

## M5: Body (ESP32-C3 Super Minis)
- [x] ESP-NOW link face ↔ node, written in from the start (untested): shared protocol header,
      channel following, pairing, stop-on-silence ([details](capabilities.md#the-c3-super-minis-body-nodes))
- [ ] Bring-up: face beacons visible, a C3 finds it, follows a router channel change
- [x] Node firmware template (`firmware-node/`): link, pairing, status LED
- [x] A `senses` node in use: a SenseBot sends presence to its board over ESP-NOW when Wi-Fi is down
- [x] Board sensors at `GET /api/sensors` (IMU, PMU, microphone level), shown on its SenseBot's dashboard
- [x] Towns offline: the tool server's `/town` answers from GeoNames, for SenseBots and the Pi
- [x] Device dashboards' cards fold and move, remembered per browser
- [x] The app's own pages (Devices, Integrations, People, Studio, Flasher) use the same cards
- [x] Turn the face with the board (IMU decides which way is down; `rotation` auto/0/90/180/270 in `/api/device`)
- [x] Devices page tabs: Facets, EyeBots, SenseBots, and a way to the Flasher
- [ ] SenseBot room map: the laser on a servo sweep, people's positions on it (the LD2450 is read, on a SenseBot or the Pi)
- [ ] Test the SenseBot's ESP-NOW fallback end to end (Wi-Fi off)
- [ ] Node profiles: servo / DC motor / WS2812
- [ ] Action tags in persona output (`[nod]`, `[turn:left]`) → ESP-NOW commands
- [ ] LLM tool calling for structured movement
- See [capabilities: C3 nodes](capabilities.md#the-c3-super-minis-body-nodes)

## Later: a hub
Only if needed (Pi or the Air): camera vision with qwen4, coordinating several bodies, logs. The faces would talk
to the hub instead of omlx directly, keeping the same personas and the same flow.
