# Architecture

## Principle: the model server is the only server

Every face carries its own brain and calls the model server (here omlx) directly over its
OpenAI-compatible API. There's no middle server to install, keep running, or keep in sync.
"The model server" may be several machines: each request goes to the one holding its model
(`web/servers.js`; the device takes a `base_url` per job from the pack).
Two optional extras keep to the same rule: personas can call an **MCP tool server** on the
LAN directly ([tools](tools.md)), and the device talks to **body nodes** over ESP-NOW with
no router involved ([capabilities](capabilities.md#the-c3-super-minis-body-nodes)).

- **Web face**: the brain is JavaScript (`web/brain.js`). omlx sends
  `Access-Control-Allow-Origin: *`, so the browser can call it directly.
- **Device**: the brain is C (`firmware/main/brain.c`), the same flow ported.
- **Personas**: `personas/*.yaml` is the single source of truth. `tools/build_pack.py`
  builds `web/pack.json`. The browser fetches it, and the firmware embeds the same file at
  build time (`EMBED_TXTFILES`) as its fallback. **Studio → Send to device** replaces it over
  Wi-Fi with the app's own personas, so a new persona never needs a reflash
  ([below](#send-to-device)).

We tried a Python WebSocket hub first and dropped it. It meant a third copy of the brain
and one more thing to run, and the device can talk to omlx directly anyway. Tool use turned
out not to need one either: the brains call the MCP server themselves. If a hub is ever
needed (long-term memory, coordinating several bodies), see the
[roadmap](roadmap.md#later-a-hub).

## One conversational turn

```mermaid
sequenceDiagram
  participant U as You
  participant F as Face (web or device)
  participant O as omlx
  participant M as MCP server
  U->>F: hold to talk
  F->>F: state=listening, record mic
  U->>F: release
  F->>O: POST /v1/audio/transcriptions (WAV)
  O-->>F: "what do you think of the robots?"
  F->>F: switch phrase anywhere? ("…, switch to Nova") -> handle in spoken order:<br/>text before it answered by the current persona, then switch,<br/>then text after it answered by the new one (or a greeting)
  F->>O: POST /v1/responses (stream, previous_response_id, tools=[…] if an MCP server is set)
  opt the model calls a tool (up to 3 rounds)
    F->>F: state=thinking, "Looking it up…"
    F->>M: MCP tools/call (e.g. get_current_datetime)
    M-->>F: result
    F->>O: chat again with the result
  end
  loop SSE deltas
    O-->>F: "[smug] My robots are..."
    F->>F: chunker: complete sentence? strip [tag] -> face expression
    F->>O: POST /v1/audio/speech (Qwen3-TTS + the persona's clip, pcm) for sentence N
    Note over F,O: sentence N+1 synthesizes while N plays
    O-->>F: 24 kHz PCM
    F->>F: play + measure envelope -> mouth
  end
  F->>F: audio drained -> state=idle
```

Key behaviours, in both brains:

- **Sentence streaming.** The first sentence is sent to TTS as soon as it completes,
  which minimizes time to first audio. Later short sentences get merged (at least 40
  characters) so speech doesn't sound choppy. See `web/text.js` and `firmware/main/text.c`,
  tested in `tests/text.test.js`.
- **Expression tags.** The style rules let the model start a sentence with `[happy]`,
  `[smug]`, and so on. The tag is stripped before TTS and sent to the face.
- **Think blocks.** qwen4 is a reasoning model. We disable thinking
  (`chat_template_kwargs.enable_thinking=false`, from the pack's `llm.extra_body`). Strict
  servers such as OpenAI's refuse unknown fields. When a server refuses one by name (400 or
  422), the app and the board send that chat again without `extra_body`, and keep leaving it
  out for that server. The chunker also drops any
  `<think>…</think>` that still comes through, even when the tags are split across stream deltas.
- **Barge-in.** Starting to talk aborts the current turn (`AbortController` / generation
  counter) and flushes queued audio.
- **Conversations (Responses API).** The web brain uses `/v1/responses` (`llm.api: responses`),
  one server-side thread per persona: each turn sends only the new message plus
  `previous_response_id`, and the server reuses its prompt cache. The brain still keeps its
  own copy of the last 12 exchanges. It rebuilds the thread from that copy if the server lost
  it ("Response state not found": omlx restarted or evicted it), and starts a fresh, seeded
  thread every 12 exchanges so the context stays bounded. A turn cut off mid-reply is resent
  with the next message. Servers without `/v1/responses` fall back to chat completions
  (`llm.api: chat`), which sends the whole history every time.
- **History.** The last 12 exchanges per persona, in memory. The web keeps one history per
  persona; the device resets history on a persona switch to save RAM. The device still uses
  chat completions.
- **Today's date.** Both brains put a line like "Today is Friday, December 18, 2026, and it's
  3:15 PM." into the system prompt each turn, so "tomorrow" means the right day. The device
  sets its clock over SNTP and takes its time zone from the pack (`settings.time_zone`, a
  POSIX TZ string that Send to device works out from the computer's zone; `web/clock.js`).

## Audio formats

| Path | Format |
|---|---|
| Mic → STT (web) | browser rate → downsampled to 16 kHz mono WAV |
| Mic → STT (device) | 24 kHz stereo I2S → mono WAV (the STT model resamples itself) |
| Qwen3-TTS → speaker | `response_format=pcm`: 24 kHz s16le mono |
| Home Assistant announcement → speaker (device) | 22050 Hz s16 mono, resampled to 24 kHz on the device |

On the board, the ES8311 speaker codec and the ES7210 mic codec **share one I2S clock**,
so both directions must run at the same rate. Using the TTS model's native 24 kHz means
replies play with no resampling. The codec's volume curve tops out at 0 dB, so the device
adds up to 2× gain in software, with a limiter so loud peaks don't clip.

## Latency budget (measured against omlx on an M5 MacBook Air, Dec 2026)

| Step | Warm | Notes |
|---|---|---|
| qwen4 first token | ~0.25 s | 34–47 tok/s with thinking disabled |
| Qwen3-TTS 0.6B, a 7-second sentence | ~3.5–5 s | cloned voice; ~2× faster than real time, and the next sentence synthesizes while one plays |
| A cold model | several seconds | omlx unloads idle models. Both brains send a keepalive (every 2 min on the web) |
| Parakeet (`parakeet-ultra-mlx`), 5-second clip | ~0.2–0.3 s warm, ~2 s cold | the web face keeps it warm with a silent clip every 2 min |
| A tool lookup (MCP) | adds ~1–2 s | one extra chat round plus the tool itself |

The expected time from releasing the button to hearing a voice is about 1 s plus STT time.

## Send to device

The device runs a small HTTP API on port 80 (`firmware/main/server.c`):

| Endpoint | Does |
|---|---|
| `GET /api/info` | `{device: "facet", name, host, firmware, volume, brightness, transition, pin, …}`, including the personas it has. Always open. The desktop app's **Find** scans the LAN for it |
| `POST /api/name` | `{"name": "Kitchen"}` (`""` clears it): renames the device at once (mDNS host `kitchen-facet`, Home Assistant, boot screen); kept in NVS `dev`/`name` |
| `POST /api/progress` | `pct upto` as plain text (no CORS preflight), `-1` to end: the screen shows RECEIVING with a progress bar during a send |
| `POST /api/wipe` | clears what was sent before (and the remembered persona) |
| `PUT /api/files/<path>` | writes a file to the LittleFS `storage` partition (9.9 MB) |
| `POST /api/restart` | restarts with the new files |
| `GET`/`PUT /api/wifi`, `POST /api/wifi/forget` | the known Wi-Fi networks (names only come back) |
| `POST /api/check` | tests the board's model servers ([setup](setup.md#servers-over-https-over-the-internet)) |
| `POST /api/device` | `{"volume": 0..100, "brightness": 10..100, "transition": "swipe" \| "fade"}`, any of them; applied at once, kept in NVS `dev` |
| `POST /api/ota` | the app image (`facet-app.bin`) as the body: checked (Facet, ESP32-S3, every segment inside what was sent, then its hash), written to the spare OTA slot, then it restarts into it. The new firmware marks itself good once its server is up (or after 60 s); if it never does, the bootloader goes back to the old one |
| `POST /api/pin` | `{"pin": "1234"}` (4–8 digits) sets the PIN, `""` removes it; kept in NVS `dev`/`pin` |

**PIN.** With one set, every endpoint but `/api/info` and `/api/progress` wants it in an
`X-Facet-Pin` header (else `401`, `{"pin": true}`). Five wrong in a row and the board refuses
everyone for a minute (`429`). Holding BOOT and the side button together for 5 s clears it. Studio keeps the
PIN per device in this computer's storage (`facet.devpins`), never in a pack or an export.
The Wyoming port for Home Assistant (10700) is not behind it.

Studio's **Send to device** (`web/device.js`) sends only the personas shown in the app (hidden
ones would just take flash). For each persona it draws the face with the app's own engine
(`web/render.js`: a 480×480 base picture plus small eye and mouth frames per expression, as
QOI) and sends it with the voice clip (`voices/<id>.wav`). The pack goes last, with the app's
model servers, captions choice, current persona and time zone, so a send that fails halfway
leaves the device on its built-in pack. The device then draws those sprites
(`firmware/main/sprites.c`); a persona with none falls back to simple procedural eyes and mouth.

The device remembers the last persona used (NVS) and starts on it after a power cycle.

## Tools on the device

`firmware/main/mcp.c` is an MCP client over **streamable HTTP** (plain POSTs, easier on the
ESP32 than holding an SSE stream open). A tools URL ending in `/sse` is rewritten to `/mcp`,
which the server must offer next to its SSE endpoint. The tool list (about 23 KB of
definitions for 45 tools) is cached for 5 minutes. The C brain parses
`delta.tool_calls` from the chat stream, calls the tools and sends another round, up to
`tools.max_rounds`, exactly like the web brain. Long-term memory goes into the system prompt.

## Home Assistant (Assist satellite)

`firmware/main/wyoming.c` speaks the Wyoming protocol on TCP port 10700 and announces itself
over mDNS (`_wyoming._tcp`), so Home Assistant discovers it and adds it as an **Assist
satellite**. Talking stays with the personas: the device never asks HA to listen. HA uses it
to **play announcements** (the `assist_satellite.announce` action), in HA's own voice. An
announcement cuts off whatever the persona was saying. See
[setup](setup.md#home-assistant).

## Face pipeline

The face is a set of continuous rig parameters (eye openness, gaze, brow tilt, mouth open
and smile, and so on). Each one chases a target through a damped spring. Expressions and
states only set targets, which is why every motion is fluid and interruptible. Details are
in [face-engine.md](face-engine.md).

## Files

| File | Role |
|---|---|
| `web/face.js` | face engine: springs, expressions, states, rigs, CRT compositing |
| `web/puppet.js` | "image" rig: animates an uploaded picture |
| `web/brain.js` | browser brain (STT, LLM stream, tool calls, TTS, turns, barge-in, keepalive) |
| `web/mcp.js` | MCP client (SSE and streamable HTTP) for tools |
| `web/text.js` | sentence chunker, tag extraction, persona-switch matcher |
| `web/audio.js` | mic capture, WAV encoding, gapless playback, lip-sync envelope |
| `web/app.js` | wires everything together. Kiosk/fullscreen mode |
| `web/studio.*` | Persona Studio |
| `web/store.js` | built-in and custom personas (localStorage), import/export |
| `web/device.js`, `web/render.js` | Send to device; drawing each face as device sprites |
| `web/clock.js` | the date line for prompts, and the POSIX time zone for the device |
| `firmware/main/*.c` | the same roles on the ESP32-S3; `link.c` is the ESP-NOW side |
| `firmware/main/server.c`, `pack.c`, `sprites.c` | the device's HTTP API, the persona pack, the sent faces |
| `firmware/main/mcp.c` | MCP client (streamable HTTP) for the device's tools |
| `firmware/main/wyoming.c` | Home Assistant Assist satellite (announcements) |
| `firmware/main/pmu.c` | AXP2101 power chip: USB input limit, why it last powered off |
| `firmware/common/facet_link.h` | the ESP-NOW protocol, shared with the nodes |
| `firmware-node/` | ESP32-C3 body node template |
