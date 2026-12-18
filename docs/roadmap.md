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

## M5: Body (ESP32-C3 Super Minis)
- [x] ESP-NOW link face ↔ node, written in from the start (untested): shared protocol header,
      channel following, pairing, stop-on-silence ([details](capabilities.md#the-c3-super-minis-body-nodes))
- [ ] Bring-up: face beacons visible, a C3 finds it, follows a router channel change
- [x] Node firmware template (`firmware-node/`): link, pairing, status LED
- [ ] Node profiles: servo / DC motor / WS2812
- [ ] Action tags in persona output (`[nod]`, `[turn:left]`) → ESP-NOW commands
- [ ] LLM tool calling for structured movement
- See [capabilities: C3 nodes](capabilities.md#the-c3-super-minis-body-nodes)

## Later: a hub
Only if needed (Pi or the Air): camera vision with qwen4, coordinating several bodies, logs. The faces would talk
to the hub instead of omlx directly, keeping the same personas and the same flow.
