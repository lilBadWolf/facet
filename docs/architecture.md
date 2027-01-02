# Architecture

## Principle: the model server is the only server

Every face carries its own brain and calls the model server (here omlx) directly over its
OpenAI-compatible API. There's no middle server to install, keep running, or keep in sync.
"The model server" may be several machines (`web/servers.js`). Each server in **⚙ Settings →
Model servers** has its own chat, speech-to-text and voice picks. Each device (this computer,
and each board on the **Devices** page) picks one server, and optionally falls back to others
in an order it keeps: everything goes to the first that answers, and back to the primary once it
answers again. A board keeps its list in NVS (`POST /api/device {"servers": […]}`); with none,
it uses the pack's main server, as before. Tool servers work the same way (`web/toolservers.js`,
`firmware/main/mcp.c`): a list in **⚙ Settings → Tool servers**, each device's choice and optional
fallback on **Devices**, a board's own list in NVS (`POST /api/device {"tools": […]}`), and with
none, the pack's `tools.url`. Each tool server keeps its own memories, reminders and people.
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
    F->>O: POST /v1/audio/speech (Qwen3-TTS + the persona's clip, streamed wav) for sentence N
    Note over F,O: sentence N+1 synthesizes while N plays
    O-->>F: 24 kHz PCM
    F->>F: play + measure envelope -> mouth
  end
  F->>F: audio drained -> state=idle
```

Key behaviours, in both brains:

- **Sentence streaming.** The first sentence is sent to TTS as soon as it completes,
  which minimizes time to first audio. Speech requests go **one at a time**, in order (the
  board's single TTS task already did): omlx shares the GPU between requests it gets together,
  so on the M5 Air a first sentence took ~3.7 s when the second was sent alongside it, ~2.2 s
  alone, and the second still finished at the same time.
- **Sound while it's made.** A sentence is asked for as a streamed WAV and starts playing once there's
  enough of it not to run dry: on the M5 Air a 178-letter sentence starts after ~0.4 s, where all of it
  took ~3.7 s. A server that refuses streaming is asked for whole sentences from then on.
  See `web/livespeech.js` and `speak_on` in `firmware/main/brain.c`. If the sound runs dry anyway, it pauses once
  until there's half a second or more again, and a board keeps a bigger reserve for a while (`voice_gaps` in `/api/info` counts these).
- **The voice's clip goes small.** It's sent with every sentence, as IMA ADPCM, a quarter of the size
  (`web/clip.js`, `firmware/common/ima.c`). A server that refuses that gets it as it is.
- **Ready-made lines (web).** Greetings, idle lines and lookup lines are recorded once, while
  the face is idle, and played from the browser's Cache Storage after that (0.2 s instead of
  1.5–4 s); the Studio's *Ready-made lines* panel plays each one and records it again on request.
  A tool lookup with no words first gets a recorded lookup line. The board can play the
  greetings and idle lines from a microSD card, sent from the Studio as recorded there. See
  [personas](personas.md#ready-made-lines-web-and-desktop). Later short sentences get merged (at least 40
  characters) so speech doesn't sound choppy. See `web/text.js` and `firmware/main/text.c`,
  tested in `tests/text.test.js`.
- **Expression tags.** The style rules let the model start a sentence with `[happy]`,
  `[smug]`, and so on. The tag is stripped before TTS and sent to the face.
- **Think blocks.** qwen4 is a reasoning model. We disable thinking
  (`chat_template_kwargs.enable_thinking=false`, from the pack's `llm.extra_body`). Strict
  servers such as OpenAI's refuse unknown fields. When a server refuses one by name (400 or
  422), the app and the board send that chat again without `extra_body`, and keep leaving it
  out for that server. The chunker also drops any
  thinking that still comes through (`<think>`, but also `<thinking>`, `<thought>` or a tag without
  its `>`), even when the tags are split across stream deltas, and it's kept out of the
  conversation and memory. A reply that was nothing but thinking gets "Sorry, I lost my train of thought."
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
- **Today's date.** The web brain puts "Today is Friday, December 18, 2026." in the system
  prompt and "It's 3:15 PM." in the turn's note (below), so "tomorrow" means the right day and
  `get_current_datetime` isn't needed (it isn't offered). The device still puts the whole line,
  time included, into its system prompt.
- **A system prompt that stays put (prompt cache).** omlx reuses what it has already read when a
  request starts the same way: qwen4's template puts the tools first, then the system prompt,
  then the conversation. So the web brain keeps the system prompt the same turn after turn, and
  what changes every turn (the time, and the facts from memory) goes in a note ahead of the newest
  message only (`[For you, not said aloud: …]`); earlier messages go without theirs. Measured on
  the M5 Air: each later turn reads only its new 100–200 tokens; a system prompt that changed
  every turn made omlx re-read the whole conversation (about 1.4 s against 0.4–0.7 s by the
  fifth turn, growing with the conversation). Trimming the tool list per turn was tried and
  dropped for the same reason: a changing list misses the cache (about 2 s to first token
  instead of 0.2 s). The device
  sets its clock over SNTP and takes its time zone from the pack (`settings.time_zone`, a
  POSIX TZ string that Send to device works out from the computer's zone; `web/clock.js`).

## Camera (web and desktop)

`web/camera.js`, set up on the **Integrations** page (Settings → Admin → Integrations; saved as
`facet.camera`). Its first section, *This computer's camera*, has three switches:

- **Enable Look (allow camera)**: personas may look through this computer's webcams (below).
  The list has each webcam with a name, an on/off box and a test picture. With two or more on,
  `look` takes a `camera` argument (an enum of their names; the first faces the user and is
  the default) and the picture is labeled with the camera's name. The tool list changes only
  when the cameras do, so the prompt cache holds.
- **Always On (notice people)**: the camera watches the room even while the face sleeps, and
  notices people coming and going ([Always On](#always-on-noticing-people)). With several
  webcams, *Always On uses* picks one.
- **Share Camera (with the other Facets)**: the app's camera joins the house's cameras, so a
  persona on another Facet can look through it. The tool server asks for a picture over the
  app's waiting request (`GET /facets/wait` answers `{look}`; the app posts one JPEG to
  `/facets/picture`). Only a face with a real webcam offers one: a piFacet's ribbon camera is
  `pieye`'s, listed by itself.

The other sections:

- **The house's cameras** live on the tool server, so every Facet (app, browser, board) shares
  them: `camera_list`, `camera_look` (a picture as MCP image content), and, for the Integrations
  page only, `camera_register` and `camera_forget` (personas never get those two: a camera
  address points the tool server at any URL). The page lists them with a test picture and
  Remove, and adds one by name, room and an address that answers with one JPEG (such as an
  ESP32 camera's `/capture`). Camera boards that announce themselves on `_facet._tcp`
  (`kind=camera`) show up without being added.
- **Remember this room**, a tick per camera there, off by default: the tool server's room memory
  (`RoomMemory`) looks through it every half hour (`mcp.rooms`: `vision-url`, `vision-model`,
  `every-minutes`) and keeps a description and a list of things, never the picture; people are left
  out. A look waits while someone is talking, and is skipped when it's dark. The vision model marks
  each thing's box in the picture, and that is how the same thing is known again, since it's worded
  differently each time; most of them changing place at once means the camera was moved. Personas ask with
  `describe_room` and `find_object`. Servers that sync (`mcp.sync`) share the room memory and
  its switches; the one a camera was switched on at does the looking while it's online, else the other.
- **Home Assistant**: the admin key, Home Assistant's address and a long-lived token, then
  ticks for which of its cameras the Facets may use (each with a room: they show up in
  `camera_list` as `ha:<entity>`) and which motion sensors mark a room as occupied (each needs
  a room). The tool server keeps these (`/integrations`, admin key needed) and fetches pictures
  through Home Assistant's camera proxy. See [tools](tools.md#optional-server-extras).
- **A picture in any tool result** (MCP image content) goes to the model the same way as a
  look's: the text result says "The picture follows.", then a user message carries the picture.
  The board does the same (`mcp_call_seen`), when Studio says the chat model takes pictures
  (`vision.pictures`).
- **How a look works.** When the chat model takes pictures (omlx tags it `vlm`; a server that
  doesn't say gets the benefit of the doubt), each turn also offers a `look` tool, and
  `vision.rules` from the pack goes into the prompt. When the model calls it, the face goes
  wide-eyed (state `looking`, status "Looking…"), takes one webcam frame (JPEG, at most 768 px),
  and answers the call with a short text. The picture follows as a **user message** in the same
  round, since a tool result can only be text: `input_image` on `/v1/responses`, `image_url` on
  chat completions. The local history keeps only what was said, never the picture. The camera
  opens for a look (about 0.7 s for its exposure to settle) and closes right after, unless
  Always On has it open. Against qwen4 on the M5 Air the look adds about 1 s. Every look also
  goes through the face catalog ([People](#people-faces-voices-and-what-the-facets-remember)), so
  the result says who's there.
- The desktop app asks for the camera like the mic (`NSCameraUsageDescription` on macOS).
  A shared page (Share on network) can use its own device's camera, since it's HTTPS.

### Always On: noticing people

`web/presence.js`. It finds **movement** in a small grayscale frame a few times a second
(nothing of this leaves the computer). When someone comes in, and every 90 s while someone is
there, one picture goes to the face catalog (`POST /faces/identify`) to learn who.

- **Coming in:** the face wakes (not in quiet hours) and greets them by name, or "someone you
  don't know"; the same person isn't greeted twice within 20 minutes (back after a long while,
  it says so).
- **While they're here**, each turn's note says who's in the room ("In the room with you: Sam
  (for 40 minutes)."), and their memories come first.
- **Leaving:** after 10 minutes with nobody in view, the face goes to sleep, and the tool server
  hears who left (`POST /people/left`), so `people_where` ("where's Sam?") knows.
- Every change goes to the tool server's room watch too ([Rooms](#rooms-and-arrivals)), so the
  other Facets in the room hear it.

## Rooms and arrivals

Every Facet has a room: the board's is set in Studio, the app's and browser's in Settings →
Identity (with the Facet's name and Home, the town it's in). Each turn's note says where the
face is ("You're in the Office, on the desktop computer. Home is Springfield.").

The tool server's **room watch** (`RoomWatch`) joins what each camera and motion sensor notices,
room by room, so only the Facets in that room respond:

- A source reports `arrived`, `here` or `empty` for its room: the app's Always On camera
  (`POST /presence?client=&room=` `{event, names, strangers}`), an EyeBot's motion (`"look": true`:
  the server looks through it to see who), a SenseBot's radar (`"sensor": true`: the server looks
  through a camera in that room), or a Home Assistant motion sensor ticked on the Integrations
  page (polled every 3 s; empty after 10 minutes off).
- A report with `"facet"` (an EyeBot or SenseBot that belongs to one) goes to that Facet only.
  `facet` may name a camera: the server follows each device's `facet` up to three hops to a
  Facet, and looks through the EyeBot on the way.
- **Arrived:** every Facet in that room wakes (not in quiet hours). One of them greets: the one
  whose camera saw it, or, for a sensor, the first awake Facet there. A sensor's arrival also
  looks through a Home Assistant camera in the same room to learn who it is. The room keeps one
  count of who was greeted, so two Facets don't both greet the same person (the answer to an
  `arrived` report lists whom to greet). A Facet asks a stranger who they are only when they're
  the only one there (`alone`); in a group it doesn't ask, and their faces wait on the People page.
- **Empty:** only once no source in the room still sees anyone (a source that stops reporting
  counts as gone after 15 minutes); the room's idle Facets go to sleep.
- The board hears it at `POST /api/presence`, the app through its waiting request
  (`{presence}`). On the board, the people who came in go into each turn's note for 10 minutes.
- **Who's still here** is whoever the latest picture shows: someone seen before who isn't in it has left, and an
  empty picture means nobody. Someone another camera in the room saw over 2 minutes ago has left too, once a
  picture shows somebody else there. A face that can't be placed changes nothing: it's probably one of them.

## Talking in the same room

Every Facet (`web/room.js`, `firmware/main/room.c`) tells the tool server when it listens, thinks, speaks or
goes quiet, with the words it's saying, and the server passes that on at once to the others awake in the
room: the web face in its waiting request, a board at `POST /api/room` (its `caps` have `room`).
Knowing that, a Facet

- waits for the other to finish before a reminder, a passed-on message, a greeting for someone who came
  in, or the radio host's line; what you ask it yourself is answered right away
- says no idle lines while another talks or plays music, and hushes one when you talk to the other
- stops listening for the answer to its own question when another Facet starts to talk, and doesn't
  take its name in the other's words for a call
- turns its music down while another listens or talks
- leaves out the voice check when another's voice may be in the recording, so a Facet isn't kept as an
  unknown person
- has what was said in the last two minutes in each turn's note, or the last 15 when what you ask may be
  about it: a longer note takes a little of the reply's time ("do you agree with Viktor?")

What's told in confidence isn't passed on: the others learn that it's talking, not what it says. One not
heard from for 25 seconds while talking counts as quiet.

## People: faces, voices and what the Facets remember

The tool server keeps one catalog of the people the Facets know, reviewed on the **People** page
(Settings → Admin → People). A person can be known by face, by voice or both, joined by name.

- **Faces.** OpenCV's YuNet finds faces and SFace gives each a 128-number fingerprint (models in
  `faces/` in the tool server's data folder). Every picture a Facet looks at goes through it:
  someone known adds to them, and a new face starts an unnamed entry to be named later. A new
  face has to be 40 px or more; one that's small or unclear and nearly matches someone is left out
  (it's mostly them at a bad angle), except when someone asked who is here. Then anyone only
  another camera in the room can see is kept too. Each fingerprint is kept
  with a small cropped picture of that face, and a new one only when it's unlike their pictures
  so far (a new angle or light), up to 20. Unnamed faces not seen for 30 days are dropped.
  Whole pictures are never kept.
- **Voices.** Each turn's recording (app and board) goes to `POST /voices/identify` while the words
  are transcribed. The voiceprint helper ([what we run](stack.md#the-tool-server)) turns it into a
  192-number ECAPA fingerprint, matched against the voices so far: a clear match is that person,
  a clear stranger with enough speech (1.5 s) starts an unnamed voice, anything in between is
  left alone. A known voice keeps a new sample only when it sounds unlike its samples so far, up
  to 10, each with its recording (10 s at most). An unnamed voice heard three times while a
  camera in the room saw exactly one known person, the same one each time, becomes theirs.
  When the voice is known, the turn's note says so ("Sam is the one speaking to you now"), their
  memories come first, and facts learned in that turn are saved about them. The wait is 1.5 s
  at most once the words are in; without the helper, nothing changes.
- **Naming.** On the People page: type a name (a name another entry has merges the two, and
  their memories and voice follow a rename), move a wrong picture to the right person, remove a
  picture or a voice sample, or forget someone. Or by voice: "remember me, I'm Sam" calls
  `face_remember` on the face just seen.
- **Adding by hand.** *Take picture* (the webcam), *Upload* and *Record voice* on the People page
  are matched first: someone known gets "That's Sam" (kept only when it adds something new), and
  nobody known asks for a name.
- **Not a face.** The finder sometimes takes a picture or a lamp for a face. *Not a face* on the People page
  keeps its fingerprint (`not_faces`, synced between servers), and a find this like one (0.5) and more than
  like anyone known isn't a face from then on: not in who's here, not greeted, not catalogued. The page lists
  what was marked, to take it back.
- **What the Facets remember about each person.** Memories carry who they're about (`about`):
  facts saved while one person is known to be there (by voice, or the only one in view) are
  theirs, and the server also finds a known name in a fact. Before each reply, the people here
  get their facts first, then the facts closest to what was said. The People page lists each
  person's facts, and adds, edits or removes them.
- **What each character remembers for itself.** On top of what they all share, every persona has
  memories of its own, on whichever device it's on; the others never see them.
  - *Its diary.* When a conversation has been quiet for five minutes (or the face goes to sleep),
    the chat model, as that persona, writes at most two lines of what it will remember: a joke, an
    argument, a promise, with who and which room (`web/memory.js` `DIARY_PROMPT`; `POST /diary`).
    Questions in passing get none. Small moments fade after 60 days, big ones stay. Each turn's note
    has the latest line, and up to three more that fit what was said.
  - *Told in confidence.* "Just between us", "don't tell anyone" or "keep that to yourself" keeps the
    facts to that persona, and it isn't reminded of them while someone else is known to be here. That
    conversation stays out of its diary.
  - The People page lists them by persona, to read, edit, remove, or add one by hand; the pin keeps a small
    moment for good. The boards recall them, but don't write
    a diary or keep secrets yet.
- **Facts that change.** "We moved to Denver" replaces the old address, when the model says which fact
  it replaces and the two are about the same thing. The old one is kept on the People page, crossed
  out, for 90 days and never recalled. Facts come with when they were learned.
- **Access.** Everything on the People page needs the tool server's admin key (Bearer, or `?key=`
  for the pictures and recordings the page shows); only the two calls each Facet makes,
  `POST /faces/identify` and `POST /voices/identify`, are open, and they only answer who is in a
  picture or a recording. The page reads the key from Integrations.

HTTP (all on the tool server): `GET /faces`, `GET /faces/<id>.jpg`, `GET /faces/<id>/<file>.jpg`,
`POST /faces/<id>` `{"name"}`, `DELETE /faces/<id>`, `DELETE /faces/<id>/<file>`,
`POST /faces/<id>[/<file>]/notface`, `GET /faces/not`, `DELETE /faces/not/<n>`,
`POST /faces/<id>/<file>/move` `{"name"}` or `{"to"}`, `POST /faces/enroll?name=` (a JPEG);
`GET /voices`, `GET /voices/clips/<clip>.wav`, `POST /voices/<id>` `{"name"}`, `DELETE /voices/<id>`,
`DELETE /voices/clips/<clip>`, `POST /voices/enroll?name=` (a WAV); `GET /memories?about=`,
`POST /memories` `{"text", "about"}` (with `"persona"`: a line in its diary), `POST /memories/<id>`
`{"text", "keep", "was"}`, `DELETE /memories/<id>`, `GET /memories/own` (each persona's
own). `POST /diary` `{"persona", "text", "about", "place", "keep"}` is open like the identify calls:
every Facet writes its diary with it.

### The tool server's database

One SQLite file, `facet.db`, in the tool server's data folder (owner-only, since it holds the
Home Assistant token): memories and their vectors, the people with their face fingerprints and
pictures, the voices with their fingerprints and recordings, and one JSON document each for the
small lists (reminders, kept messages, cameras, integrations). The JSON files older versions kept
are moved in the first time they're read and renamed `*.migrated`. Notes and the call log stay
plain files.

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

## EyeBot cameras

`firmware-eyebot/` is the firmware for ESP32-CAM boards (AI-Thinker pinout: ESP32, OV3660 or
OV2640, 4 MB PSRAM, 4 MB flash). Build with ESP-IDF 5.5 (`idf.py set-target esp32 && idf.py build`) or `tools/release_firmware.sh`; flash from
`web/flash.html` (its own manifest, `firmware/eyebot-manifest.json`) or `flash.py eyebot`.
The same firmware runs on the Waveshare ESP32-S3-CAM, which also has a speaker and microphones: `board.h` has what
differs, [below](#eyebots-that-hear-and-speak) what it adds.

- **Network**: up to 8 known Wi-Fi networks (NVS), set over USB by the web flasher (Improv on
  UART0), from the dashboard, or built in from `firmware-eyebot/sdkconfig.local`. Unnamed it is
  "EyeBot XXXX" at `eyebot-xxxx.local` (last MAC bytes); named "Kitchen", `kitchen.local`.
- **Announces** `_facet._tcp` with `kind=camera`, `room`, `desc`, `snap=/capture` and `caps`
  (`camera,stream,rtsp[,motion]`), so the tool server's `camera_list` / `camera_look` pick it up
  with no registering. Also `_http._tcp` and `_rtsp._tcp`.
- **Serves** `/` (dashboard: live view, settings drawer), `/capture` (one JPEG; `?light=1` turns the LED on for just that one), `/stream` (MJPEG,
  3 viewers), `rtsp://<it>/` (Motion JPEG over RTP, RFC 2435, UDP or TCP, 3 viewers) and
  `/api/info`. Changes (`/api/camera`, `/api/device`, `/api/wifi`, `/api/pin`, `/api/restart`) take
  the `X-Facet-Pin` header when a PIN is set; watching stays open on the LAN.
- **Frames**: one grabber task runs while anyone watches (or motion is on) and hands every viewer
  the same reference-counted JPEG, so viewers never wait on each other.
- **Motion** runs on the board: a few frames a second decoded at 1/8 scale into a 32x24 grid of
  brightness, compared with a slow background. Movement two checks in a row POSTs the tool
  server's `/presence?client=<name>&room=<room>` with `{"event": "arrived", "look": true}`, then
  `here` each minute it goes on and `empty` after the quiet minutes. `look` has the server look
  through this camera with face recognition (`RoomWatch.reportLooking`) to greet by name.
  A whole-picture change (a light switched on) resets the background instead of counting.
- The camera sometimes misses register writes at 20 MHz on these modules: setup retries with a
  power cycle (PWDN) at 10 MHz.
- **Belongs to** a Facet (dashboard setting `facet`, in its `_facet._tcp` TXT as `facet=`): its
  motion reports then carry `"facet"`, and only that Facet hears them. Left empty, the camera's
  room decides, as above.
- **Updates over Wi-Fi**: `POST /api/ota` with the new app image as the body (and the PIN). It
  checks the image is EyeBot firmware (the project name in its header) before writing the other
  OTA slot, so another device's image is refused ("that isn't firmware for this device"), then
  restarts into it. Shared by every device's firmware: `firmware/common/facet_ota.h`.

### EyeBots that hear and speak

The Waveshare ESP32-S3-CAM (ESP32-S3, 16 MB flash, 8 MB PSRAM, OV5640, ES8311 speaker, ES7210 microphones) builds with
target `esp32s3` into `eyebot-s3.bin`. It announces `speaker,mic` in its `caps`.

- **Speaking** (`sound.c`, `play.c`): `POST /api/say` `{"text", "voice"?}` (made into speech by the server under
  Announcement voice on its dashboard) or `{"url"}` (MP3, WAV); `POST /api/music` `{"action", "query"?}` plays the tool server's
  music. A voice turns the music down under it. Both are open on the LAN, like passing a message to a Facet.
- **Facets through it** (`talk.c`): a WebSocket, `ws://<it>:81/audio`, 24 kHz 16-bit mono both ways; the messages are at the
  top of that file. A Facet sends its voice; the EyeBot sends what someone near it says, found by the same voice detector as a
  board's (`firmware/common/vad.c`). It doesn't listen while it speaks.
- **Listening is off until it's switched on** (Sound on its dashboard, with the PIN), and the board's small light is lit while it's on.
  The PIN is also needed to connect as a listener. Holding the talk button (BOOT) sends that one utterance even while
  listening is off, to one Facet: the one it belongs to, else the last that spoke there. PWR tapped: music on or off.
- **On the Facet** (`web/eyebot.js`; `firmware/main/remote.c` on a board): Devices → **Through an EyeBot**. Every Facet
  that listens there makes the words out itself and answers only when they're said to it: its persona's name or its own begins
  the sentence, or ends it after a comma (`calledBy`, `called_by`; the same cases test both, `tests/called.json`), or it asked a question there in
  the last 10 seconds. Called by the EyeBot's own name, the Facet it belongs to answers. While it's asleep a Facet doesn't listen there.
- **The tool server** offers `eyebot_use` (answers with a resource, `facet:eyebot`, that the Facet takes as its setting),
  `eyebot_say` and `eyebot_music`. A check-in's `eyebots` says there is one, and then these three are on the short list of tools too.

## SenseBot sensor stations

`firmware-sensebot/` is the firmware for an ESP32-C3 Super Mini with a DHT22 (temperature and
humidity), a VL53L1X laser rangefinder (or a VL53L7CX, 8×8 distances), an LD2410C mmWave radar (presence, moving or still, and
how far; or an LD2450 on the same pins, which follows up to three people) and an ATGM336H GPS with its PPS pulse. How to wire it: [wiring](wiring.md#sensebot-esp32-c3-super-mini).
Build like the EyeBot (`idf.py set-target esp32c3 && idf.py build`); flash with `flash.py sensebot`.

- **Network and names** as on an EyeBot: known Wi-Fi networks in NVS (set over USB by the web
  flasher, from the dashboard, or built in from `firmware-sensebot/sdkconfig.local`); unnamed it's
  "SenseBot XXXX" at `sensebot-xxxx.local`. The Super Mini's antenna can't take full power: the
  firmware caps Wi-Fi TX at 8.5 dBm, without which it fails to authenticate.
- **Announces** `_facet._tcp` with `kind=sensor`, `room`, `facet` and `caps`: `climate`,
  `presence`, `distance`, `location`, only for the sensors that answer.
- **Serves** `/` (the dashboard: radar scope, gate energy, presence timeline, laser gauge, climate
  ring and 3 hours of history, the GPS sky and signal bars, the PPS heartbeat and GPS clock),
  `/api/live` (everything, polled 4 times a second), `/api/history`, and one path per sensor:
  `/api/climate` (the same shape as piFacet's), `/api/radar`, `/api/distance`, `/api/location`.
  Changes (`/api/settings`, `/api/device`, `/api/wifi`, `/api/pin`, `/api/link`, `/api/ota`) take
  the PIN.
- **Presence**: the radar decides. Someone there sends `arrived`, then `here` each minute, and
  `empty` after the quiet minutes (`POST /presence?client=&room=` with `{"event", "sensor": true,
  "facet"}`). A SenseBot that belongs to no Facet reports nothing. An arrival that couldn't be sent
  is sent again every 15 s until it is, and choosing a Facet while someone's there sends one.
- **Belongs to** a Facet, or to an EyeBot (`facet` names either). Through an EyeBot it reaches the
  EyeBot's Facet, and the tool server looks through that EyeBot to see who arrived, so a case
  with a Facet board, an EyeBot and a SenseBot works as one: the SenseBot notices, the EyeBot
  sees who, the Facet greets them. Only that Facet hears it; other Facets in the room don't.
- **ESP-NOW, only as a fallback**: while the tool server answers, the SenseBot sends nothing over
  ESP-NOW. When it can't (no Wi-Fi), presence goes straight to its Facet board as a `senses`
  node (`{"presence": "arrived" | "empty"}`, which the board's `link.c` hands to the brain like
  a camera's arrival). A board beacons its hostname (the first 15 characters), not its Facet name, so the SenseBot looks the
  name up over mDNS (and follows an EyeBot's `facet` one hop) and keeps the answer in NVS; offline
  for 45 s, it sweeps the Wi-Fi channels to find the board.
- **GPS**: the clock is set from it, and 60 good fixes averaged are kept as the place (NVS).
  The town comes from its tool server's `GET /town` (asked once, again only if the place moves
  more than 2 km, kept in NVS); plain HTTP, since a C3 hasn't the memory for TLS.
- **Its Facet board's own sensors**: while someone has the dashboard open, the SenseBot asks the
  board it belongs to (found over mDNS, through an EyeBot if need be) for `GET /api/sensors`
  once a second and shows it as the **Facet board** card: tilt (a horizon), battery or USB,
  the power chip's and IMU's temperatures, the microphone's level and how fast it's turning.
- **Radar views**: a scope of the radar's own view (±60°) with its range bands glowing by energy, the
  laser's narrow beam to what it hits, and fading arcs where things were; and **Range over time**, a
  waterfall (distance across, two minutes down) of what the radar felt, moving or still, with the
  laser's hits. The LD2410C knows how far, not which way, so nothing is drawn at an angle.
  With an LD2450, a **People** card (`dashboards/people.js`, shared with piFacet's Sensors tab) takes the scope's
  and the gates' place: a view from above of where each person is and has just been. Its `/api/radar` has
  the same fields for the nearest person, and `tracker.people`: `[{"id", "x_cm", "y_cm", "cm", "speed_cms"}]`
  (y straight out from the sensor, x to its side, speed + going away).
- **Cards** on the dashboard fold by their heading and move by their grip (⋮⋮); the browser
  remembers both, and **Reset layout** puts them back. Folded, a card keeps one line per heading
  with what it says now ("OCCUPIED · for 26s"). Every device dashboard works this way.
- **Updates over Wi-Fi**: `POST /api/ota`, as on an EyeBot.
- The console is on USB-Serial-JTAG (UART0 is the GPS's), so the web flasher's Wi-Fi setup
  (Improv) talks over the USB port.

### A Facet that moves around

With *It moves around* on, a board finds its room by Bluetooth. Devices that stay put do the sending: it costs
them almost nothing, and only the one that moves pays for listening.

- **The signal** is a 15-byte BLE advertisement about three times a second, without connections or pairing
  (`firmware/common/facet_near.h` on SenseBots and EyeBots, `pifacet/near.py` through BlueZ on a Pi). It carries
  a number made from the device's name (FNV-1a) and how loud it is a metre away: no name, no room.
- **The board** listens a sixth of the time, and not while it talks or listens, smooths how much each signal
  has lost since a metre away, and every 5 s sends that to the tool server (`POST /facets/near`).
- **The tool server** (`Near.java`) knows the names and rooms, so renaming a device or moving it to another
  room needs nothing else. The loudest room wins when it's within 26 dB, 6 dB louder than the present
  one, for 8 s; with nothing nearer than 36 dB for 30 s, the room is unknown. A room it was told stands until
  some signal has come 10 dB closer than when it was told.
- **Bluetooth and Wi-Fi share the radio**, so Wi-Fi dozes between beacons (modem sleep) once Bluetooth is on.
  It starts only on devices that use it, when there's enough internal RAM; else the room can still be told. A
  board that stays put gives Bluetooth's memory back at startup, so switching *It moves around* on restarts it once.
- The board writes its room to flash once it has stayed 30 s, not at every doorway.
- **Hellos** (`nomad.c`) go by distance. Every face board already sends an ESP-NOW beacon each second; it now
  carries the whole name, the persona, and whether it moves and may be greeted, and how loud it arrives tells how
  close it is. So a board that stays put needs no Bluetooth. Those that move also send the Bluetooth signal, and
  hear a piFacet's: the tool server says which of what's near is a Facet (`face` in `near`). Close is -45 dBm for 3 s.
  The one that moves begins; when it hasn't after 10 s more, the other does. The words travel as small talk does
  (`POST /facets/room`), which reaches the one it's for (`to`) in any room.
- **Lifted to look at** (`lift.h`): 25 degrees or more from how it has rested lately, tilted between hanging and
  lying flat, and steady for 0.8 s. Just moving isn't enough, or a necklace would never sleep.

## piFacet: a Raspberry Pi as a Facet and an EyeBot

`pifacet/` turns a Raspberry Pi with a screen and a camera (Pi OS Lite) into a Facet face plus an
EyeBot. `pifacet/deploy.sh user@host` copies `web/` (without the firmware images), the files here
and the EyeBot dashboard, then runs `install.sh` there. `models/` goes to `~/models`: the Pi's
dashboard, and its offline models and wake word, which a script of their own sets up once
([setup](setup.md#pifacet)).

- **The dashboard** (`models/pistats.py`, user service `pistats`, `http://<the Pi>/`): the Pi's health and
  services; the Face tab (settings for the face on the screen, through that browser's DevTools port);
  Sensors; People (the web app's own page, its calls passed on to the tool server); and Models (what's
  on the card, downloads, when they load).
- **Its offline models** (`models/modelhub.py`): one OpenAI-style `/v1` for chat (Gemma 4 E2B on llama.cpp),
  listening (Parakeet), voice (Pocket TTS) and memory search (Qwen3 Embedding).
- **The face**: `pifacet-kiosk` (a system service on tty1) runs `cage` with Chromium in kiosk mode
  on `http://127.0.0.1:8080/index.html?kiosk=1`. `webserve.py` (user service `pifacet-web`) serves
  `web/` with `Cache-Control: no-cache`, so a deploy shows at the next reload. The face keeps its
  settings in that Chromium's localStorage like any web face; the browser's DevTools port
  (127.0.0.1:9222, local only) lets a dashboard on the Pi change them. No cursor: cage ignores
  `XCURSOR_THEME` and loads the theme named "default" from `XCURSOR_PATH`, so `invisible_cursor.py`
  writes a transparent theme by that name in a folder of its own (without one, wlroots draws its
  built-in arrow). Each start clears Chromium's profile lock, which a
  crash or a new hostname leaves behind (Chromium exits 21, "profile in use").
- **Watchdog**: `kiosk_watchdog.py` (system service `pifacet-watchdog`) asks the page to evaluate `1`
  over the DevTools port each minute; two misses restart the kiosk. Seen once: overnight the GPU
  process wedged and the page waited on it forever (a white screen).
- **People**: `people.html` takes `?embed=1` (no link back to the face) and `?snap=<url>` ("Picture
  from the camera" instead of this computer's webcam), so the Pi's dashboard can run it against the
  Pi's tool server.
- **Music** (`web/music.js`): `play_music` is a tool of the face's own, like `show_picture`; the songs
  come from the tool server ([tools](tools.md#music)). `Music` keeps the queue, `Deck` plays through the
  page's AudioContext: silent while it listens, low under the voice. The host's line (`brain.hostLine`)
  is written and spoken ahead in the song's last minute, outside the conversation.
- **Wake word**: "Hey Viktor" (`web/wakeword.js`), off until `facet.wake` in the page's storage turns
  it on. The page sends its microphone to a listener on the same computer
  (`ws://127.0.0.1:8292/listen`, 16 kHz int16; `models/wakeword.py`) and gets back which persona was
  called. A question said with the name is answered; the name alone gets the greeting, then the
  face listens. Nothing leaves the Pi until a name is heard.
- **Its own models sleep** while the main ones answer (`models/modelgate.py`, on :1234 in
  place of the model server; `~/.config/pifacet/servers.json` names the main ones, and with none named
  the Pi's own stay loaded). They load when the main one has been away for 15
  seconds, or when somebody asks for them, and unload 5 minutes after it's back. Its tool
  server stays on and syncs with the main one every minute, so it can take over with memories,
  people and reminders up to date. `GET :1234/health` says which tool server to use now (`tools.url`): `pieye.py` sends presence and asks for town
  names there. Without a modelgate it uses the Pi's own.
- **A SenseBot on the USB cable**: its radar, distance, climate and GPS count as the Pi's own, ahead of
  anything on the header (`senseusb.py`, inside `pieye`): `/api/radar`, `/api/distance`,
  `/api/climate`, `/api/location`. The Pi sends `SENSE` every 5 seconds and the SenseBot
  streams while it's asked (`firmware-sensebot/main/usb.c`): one line a reading,
  `@<what> <uptime ms> <json> *<crc16>`, radar and distance 10 times a second.
  Plugged in it isn't a station of its own any more: the Pi also sends `MINE`, and the SenseBot turns its Wi-Fi
  and Bluetooth off. The Pi announces the readings as its own, and tells the tool server who comes
  and goes for its own face, by the radar and the LD2450 together (`RadarWatch`). The radios come back by
  themselves a minute after the Pi stops asking (30 seconds after a start), so one that's unplugged and
  powered elsewhere is an ordinary SenseBot again. For its page, its settings or an update, *Wi-Fi
  on for 10 minutes* on the dashboard's Sensors tab (`POST :8081/api/usb {"wifi": minutes}`, 0 to 60).
  Its GPS pulse can set the Pi's clock (`pulseclock.py`): the SenseBot says when each pulse came by its own
  counter, and the two counters are compared both ways over the cable. `bash ~/pifacet/gpsclock.sh`
  on the Pi (once, asks for sudo) has chrony take it, check it against the internet's servers, and use
  those when there's no pulse; `gpsclock.sh off` undoes it.
- **An LD19 lidar on USB** (`lidar.py`, inside `pieye`): `GET /api/lidar` gives its last turn as 360 distances
  in mm (`mm`, clockwise from its front mark, 0 = nothing seen) and the nearest. `roommap.py`
  learns the room from it (`?room`): for each degree the farthest it has seen for a while, so once a chair has
  moved, the wall behind it is known and the chair is a thing in the room. Walls are its long straight pieces;
  things have a place, a width, whether they're moving, and a name (`POST /api/room` `{"id", "name"}`, or
  `{"forget": true}`). Kept in `~/.config/pieye/room.json`. It only holds while the lidar stays put.
  **Names from the camera** (`roomeyes.py`): once the Sensors page's **Line up the camera** has told it how the
  camera stands by the lidar, each thing on the map has its place in the picture. Those are numbered on a still, with
  their measured width and distance, and the vision model of the house's model server (`servers.json`; `"vision"` names
  the model, else it picks one) says what each is. A second question finds the doors and windows, which to a lidar
  are just wall. The answers are guesses kept by place: shown with a question mark, settled when given twice,
  and replaced by any name given by hand. People are left out, what something nearer hides isn't
  believed, and no picture is kept. It looks when asked (**Name things**), or by itself when something new has stood
  in view for 90 s, every 10 minutes at most and not while someone fills the view. A door is *open* when the
  lidar sees well past it. `GET /api/eyes`; `POST` `{"pose": {...}}`, `{"auto": bool}` or `{"look": true}`, and
  `/api/room` `{"id", "wrong": true}` turns a guess down.
  **People** are the LD2450 radar's, whose front is the lidar's too: what stands where it has someone is marked
  `person`, drawn as one, and never named. With only the LD2410C's word for it, the map says someone's near.
  **Who they are** (`whois.py`): while the radar has someone without a name, a still goes to this Pi's own tool server
  (`POST /faces/peek`, which keeps nothing) every 6 s, less often after a while, and a face it knows names whoever the radar
  has that way. The name stays with them as they move, is checked every minute, lives only in memory, and comes as
  `name` on `/api/radar`'s people. `/api/eyes` `{"faces": false}` turns it off.
  **What's going on** (`deduce.py`) is worked out from all of it together, each conclusion only with its proof: who
  sits in which chair (kept while the presence radar has somebody, though the LD2450 loses whoever sits still), stands at
  the desk, came in or went out through the door, that a door was opened, or a thing moved. `now` and `lately` beside the
  map in `/api/lidar?room`, only in memory; the tool servers say them in `people_where` and `describe_room`. A new
  conclusion is a rule there and a test in `tests/test_deduce.py`.
  **The picture** (`models/room3d.js`, WebGL) gives a named thing that thing's shape, at its measured place and width but a
  usual height; one without a name is drawn only as measured. It draws a world: rooms and the device each have their own
  place in it (`at`: x, y, turn). For now `at` is always the middle, since the map holds only while the lidar stays put.
  The tool servers read the map every 30 s (`lidar` in the `caps`) and keep it, so `find_object` and `describe_room`
  tell every Facet where the named things are; things without a name stay on the piFacet.
- **An LD2450 on the Pi's own pins** (`tracker.py`, inside `pieye`): where up to three people are. With a
  SenseBot's LD2410C on USB too, `/api/radar` is both: either can say someone's there, `tracker` says where.
- **Its pack**: `~/pifacet/pack.json` on the Pi, when there, goes over `web/pack.json` at each deploy.
  In kiosk mode, arrows in the face's bottom corners step through the available personas (when
  there's more than one); which are available is the pack's `available` flag.
- **Listening**: hold the face to talk. PipeWire (with pipewire-pulse and WirePlumber, user
  services) makes a USB microphone the default as soon as it's plugged in, and Chromium
  (`--use-fake-ui-for-media-stream`, no permission prompt) records from that default; an unplugged
  mic is let go, so the next hold opens whichever is there. `enumerateDevices()` hangs in this
  Chromium (the Pi's many V4L2 nodes), so nothing on the screen should rely on it.
- **The camera**: `pieye.py` (user service `pieye`) serves the EyeBot API on :8081 (the same
  dashboard, `/capture`, `/stream`, `/api/*`, PIN) and RTSP on :554, announces `_facet._tcp`
  `kind=camera` through an avahi service file it rewrites, and runs EyeBot's motion check on the
  camera's small "lores" picture (no JPEG decoding). JPEGs are made only while someone watches.
  With an IMX708 it adds focus, HDR and the lens's tuning to the settings, always reads the sensor's whole width,
  and lets a picture wait up to 1.5 s for the focus ([camera](wiring.md#camera)).
  Wi-Fi stays NetworkManager's: the dashboard shows it but has no Wi-Fi controls there.
- **Sensors** wired to the header ([wiring](wiring.md#pifacet-raspberry-pi-5)): a DHT22 that
  `pieye.py` serves at `/api/climate` (and adds `climate` to its `caps`), an optional small SSD1306
  OLED that `oled.py` (user service `oled`) fills with what the face is doing, and an ATGM336H GPS.
- **Battery**: `ups.py` reads the UPS Module 3S under it, and `pieye.py` serves it at `/api/ups` (and in
  `/api/info`). The Pi's dashboard shows it; the face tells the persona when it's asked about it, and says
  once, awake and outside quiet hours, that it's down to 15%.
- **GPS, time and place**: gpsd reads the GPS; chrony takes the time from it (`refclock SHM 0`,
  the NMEA sentences, only to number the seconds) and locks to its pulse (`refclock PPS
  /dev/pps0 lock NMEA prefer`), which makes the Pi a stratum 1 clock, within about a microsecond,
  that can serve the LAN (`allow`). `pieye.py` averages two minutes of good fixes, keeps them
  (`~/.config/pieye/location.json`), looks up the town once (the local tool server's `/town`,
  or else OpenStreetMap's Nominatim, sent rounded to about a kilometre), and serves `/api/location` (with the satellites and the clock's
  lock) and `caps` `location`. Facets get the town from the tool server's `/place`.
- **Our Pi's dashboard** (port 80; it isn't in this repo): tabs for the Pi, the face's
  settings, People, models, **Sensors** (only the sensors wired to this Pi, drawn like a
  SenseBot's: climate, the GPS sky and signal, the GPS-locked clock; a radar or rangefinder
  appears once `pieye.py` reports one) and the camera.

## Facets in the house

Each board announces itself over mDNS as `_facet._tcp` (port 80), with TXT records: `kind`
(`face`; a camera board says `camera`), `room` (set in Studio, kept in NVS `dev`/`room`),
`persona` and `pname` (the persona on screen, updated when it changes), `caps` (`speak`,
`listen`, `screen`, `sd`) and `api`. `/api/info` says the same. The tool server browses for
them, so any persona can use:

- `facets_list`: who is where ("Atlas, on the Facet "Office", in the Office"). Each turn's
  note says it too ("Other Facets on now: Ada, in the Kitchen."), so "where's Ada?" needs
  no lookup;
- `facet_tell(to, message, from, urgent)`: finds the Facet by persona, room or device name and
  POSTs `/api/relay` (the app and browsers collect theirs at their next check-in); its persona
  says the message to whoever is there, in its own words, with no tools (so it can't send it
  on again). ("I'll have Ada let them know.") `to: "everyone"` tells every Facet but the
  sender's own.
- **For Home Assistant:** `POST <tool server>/facets/announce` with
  `{"message": "…", "to": "kitchen", "from": "The doorbell", "urgent": true}` (`to` left out:
  every Facet). A `rest_command` in Home Assistant, called from an automation:

  ```yaml
  rest_command:
    facet_announce:
      url: http://<tool server>:8282/facets/announce
      method: POST
      content_type: application/json
      payload: '{"message": "{{ message }}", "from": "{{ from }}", "urgent": {{ urgent | default(false) | tojson }}}'
  ```
- **Reminders for a place:** `reminder_set` takes `where` (a room, persona or Facet name):
  only that Facet says it. If no Facet there is on at all, whichever asks gets it after two
  minutes, saying where it was meant for.
- **Kept messages.** When nobody is showing that persona, or that Facet is asleep, the tool
  server keeps the message (a day at most, `facet-messages.json`) and passes it on, saying
  when it was left, as soon as they're on. `urgent` (something that can't wait) goes through
  to a sleeping Facet and wakes it.
- **Checking in.** Every Facet POSTs `<tool server origin>/facets/claim?client=<its name>` every
  20 seconds and at once when it comes on, wakes or changes persona. The app and browsers add
  `persona`, `pname`, `room` and `asleep` (Devices → This computer: *Facet name* and *Room*), and
  so count as Facets for 90 seconds after each; a board is known from its announcement. The
  answer: `{messages: [{from, message, urgent}], others: ["Ada, in the Kitchen", …]}`. The
  server hears each `_facet._tcp` announcement too, and checks every 15 seconds while messages
  wait. An urgent message wakes the app as a tap does (once it has been started). `/api/info`
  says `asleep`.

**What's on the network** (plain HTTP on the tool server):

- `GET /facets`: the Facets that are on (`name`, `kind: face`, `room`, `persona`, `board`), then
  the cameras and sensors (`kind`, `room`, `facet`: whom each belongs to). Device dashboards use it
  for their "Belongs to" list.
- `GET /sensors`: every sensor device's readings now (`radar`, `distance`, `climate`,
  `location`, as each has them; coordinates left out).
- `GET /place`: where the house is, from the first device with `location` in its `caps`:
  `{"place": "Town, ST", "from": its name}`, or `{}`.
- `GET /town?lat=&lon=`: the town at a point, `{"place": "Town, ST"}`. It answers offline from
  GeoNames' list of places with 1000 people or more (`cities1000.txt` and
  `admin1CodesASCII.txt` in `<data dir>/geonames/`, about 31 MB): the nearest place within
  30 km, leaving out abandoned and historical ones. Without the list, or with nothing near, it
  asks Nominatim and keeps the answer.

The room is typed in for now. Later a camera could suggest it: one picture to the vision model,
"which room is this?", and the person confirms it in Studio. What each room's cameras and
sensors notice is in [Rooms and arrivals](#rooms-and-arrivals).

## Send to device

The device runs a small HTTP API on port 80 (`firmware/main/server.c`):

| Endpoint | Does |
|---|---|
| `GET /api/info` | `{device: "facet", name, host, firmware, volume, idle_volume, idle, captions, follow_up, small_talk, last_voice, brightness, transition, pin, servers, server, …}` (`last_voice`: the last streamed sentence, `wait_ms` until its sound began), including the personas it has, `servers` (its model server list, keys left out: `key` is true when one is set; `[]` = the pack's) and `server` (the one in use, -1 for the pack's), `tools` and `tool` (the same for its tool servers), `tools_mode`, `location` (`place`, and `source`: `set` by hand or `ip`, looked up), `ram` (internal free, lowest, largest block, PSRAM free) and `sd` (`card`, `free`, `total`; `unreadable` for a card that isn't FAT32). Always open (`idle`: the idle lines schedule in effect, `own` when the board has its own; `captions`, `follow_up`: in effect). The desktop app's **Find** scans the LAN for it |
| `POST /api/name` | `{"name": "Kitchen"}` (`""` clears it): renames the device at once (mDNS host `kitchen-facet`, Home Assistant, boot screen); kept in NVS `dev`/`name` |
| `POST /api/progress` | `pct upto` as plain text (no CORS preflight), `-1` to end: the screen shows RECEIVING with a progress bar during a send |
| `POST /api/wipe` | clears what was sent before (and the remembered persona, and the card's ready-made lines) |
| `PUT /api/files/<path>` | writes a file to the LittleFS `storage` partition (9.9 MB); `sd/speech/<8 hex>.pcm` goes to the microSD card (a ready-made line) |
| `DELETE /api/files/<path>` | deletes one such file (not folders) |
| `POST /api/ask` | `{"text": "…"}`: a turn as if it had been said (it wakes the board; the reply is spoken) |
| `POST /api/relay` | `{"from": "Atlas", "message": "…"}`: another Facet asks this one to pass a message on; its persona says it in its own words. Open (no PIN, like a doorbell), one every 3 s, 400 characters at most. Answers `{ok, persona}` |
| `POST /api/sd/format` | erases the microSD card and makes it FAT32 (Studio asks first); up to a minute or so on a big card |
| `POST /api/restart` | restarts with the new files |
| `GET`/`PUT /api/wifi`, `POST /api/wifi/forget` | the known Wi-Fi networks (names only come back) |
| `POST /api/check` | tests the board's model servers ([setup](setup.md#servers-over-https-over-the-internet)) |
| `POST /api/device` | `{"volume": 0..100, "idle_volume": 0..100 (idle lines, % of volume), "brightness": 10..100, "transition": "swipe" \| "fade", "room": "Kitchen", "location": "Springfield, IL" (`""`: looked up again, see [tools](tools.md#where-a-facet-is)), "gifs": "g" \| "pg" \| "pg-13" \| "r" \| "off", "idle": {"enabled", "min_minutes", "max_minutes", "quiet_hours": {"enabled", "start": "HH:MM", "end"}}, "captions": bool, "follow_up": bool, "small_talk": bool, "servers": [{"url", "key", "chat", "stt", "tts"}, …] (up to 4, primary first; `[]` for the pack's), "tools": [{"url", "key"}, …] (its tool servers, the same way), "tools_mode": "all" \| "few" \| "none" (what its chat model is offered: [tools](tools.md#fewer-tools-on-a-slow-model-server))}`, any of them; applied at once, no restart, kept in NVS `dev`. Idle, captions and follow-up, once set, win over what Send personas brings |
| `POST /api/ota` | the app image (`facet-app.bin`) as the body: checked (Facet, ESP32-S3, every segment inside what was sent, then its hash), written to the spare OTA slot, then it restarts into it. The new firmware marks itself good once its server is up (or after 60 s); if it never does, the bootloader goes back to the old one |
| `POST /api/pin` | `{"pin": "1234"}` (4–8 digits) sets the PIN, `""` removes it; kept in NVS `dev`/`pin` |

**PIN.** With one set, every endpoint but `/api/info` and `/api/progress` wants it in an
`X-Facet-Pin` header (else `401`, `{"pin": true}`). Five wrong in a row and the board refuses
everyone for a minute (`429`). Holding BOOT and the side button together for 5 s clears it. Studio keeps the
PIN per device in this computer's storage (`facet.devpins`), never in a pack or an export.
The Wyoming port for Home Assistant (10700) is not behind it.

The Devices page's **Send personas** (`web/devices.js`, `web/device.js`) sends the personas
ticked for that board (kept per board in `facet.sendPicks`; at first the ones shown in the app,
since hidden ones would just take flash). Studio's Send to device button opens that page. For each persona it draws the face with the app's own engine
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
| `web/camera.js` | this computer's webcams: the `look` tool's picture, movement for Always On; reading `camera_list` |
| `web/presence.js` | Always On: who came in, who's here, who left, whom to greet |
| `web/memory.js` | facts from memory for each turn, the facts saved after a reply, the conversation summary |
| `web/ears.js` | whether people are talking in the room, by loudness alone, so small talk waits (`firmware/common/ears.c` is the same) |
| `web/livespeech.js` | plays a sentence while its voice is still being made (a streamed WAV; `firmware/main/brain.c` does the same) |
| `web/speechcache.js` | ready-made lines (greetings, idle and lookup lines) kept in Cache Storage |
| `web/people.*` | the People page: faces, voices and each person's memories |
| `web/integrations.*` | the Integrations page: this computer's camera, the house's cameras, Home Assistant |
| `firmware/main/*.c` | the same roles on the ESP32-S3; `link.c` is the ESP-NOW side |
| `firmware/main/server.c`, `pack.c`, `sprites.c` | the device's HTTP API, the persona pack, the sent faces |
| `firmware/main/mcp.c` | MCP client (streamable HTTP) for the device's tools; the voice check (`mcp_voice`) |
| `firmware/main/ready.c` | ready-made lines on the microSD card |
| `firmware/main/wyoming.c` | Home Assistant Assist satellite (announcements) |
| `firmware/main/pmu.c` | AXP2101 power chip: USB input limit, why it last powered off |
| `firmware/common/facet_link.h` | the ESP-NOW protocol, shared with the nodes |
| `firmware/common/facet_near.h`, `firmware/main/near.c` | Bluetooth: which room a Facet that moves around is in |
| `firmware/common/facet_ota.h` | updating over Wi-Fi (`POST /api/ota`), shared by the device firmwares |
| `firmware-node/` | ESP32-C3 body node template |
| `firmware-eyebot/` | EyeBot camera (ESP32-CAM; ESP32-S3-CAM, with sound) |
| `firmware-sensebot/` | SenseBot sensor station (ESP32-C3 Super Mini) |
| `pifacet/` | piFacet: the kiosk face, `pieye.py` (camera, climate, GPS), `ups.py` (battery), `oled.py`, the services |
| `pifacet/models/` | piFacet's dashboard (`pistats.py`), its offline models (`modelgate.py`, `modelhub.py`, `setup.sh`) and wake word |
