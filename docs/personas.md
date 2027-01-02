# Personas

There are two ways to make one:

1. **Persona Studio** (`/studio.html`): a form with a live talking preview, saved in the
   browser. Use it to experiment.
2. **YAML file** in `personas/`: the canonical, built-in set. It gets committed and is
   embedded in the device firmware.

Move between them with **Export this persona** / **Export pack.json** in the Studio, or
**Import JSON** to bring files in.

## YAML format

```yaml
id: nova                        # optional; defaults to the file name
name: Nova
aliases: [nova, miss nova]      # what "switch to ___" and "put ___ on" will match (anywhere in a sentence)
speed: 1.0                      # speaking speed, 0.7–1.3
greeting: "Well howdy, partner!"
idle_lines:                     # optional: said now and then while nobody's talking (below)
  - "Quiet as a church on Monday out here."
lookup_lines:                   # optional: said while a tool lookup runs (below); default: the pack's
  - "Hold your horses."
model: qwen4                    # optional per-persona LLM override
temperature: 0.8                # optional
tools: false                    # optional: this persona never uses MCP tools (see tools.md)
available: false                # optional: keep it (and in the Studio) but don't offer it in the face
face:
  rig: facet                    # facet | executive | cowpoke | starlet | grinner | image
  rest: smug                    # resting mood (any expression); default neutral
  crt: false                    # true = monochrome phosphor screen in the primary color
  palette: {primary: "#E8473C", accent: "#FFFFFF", glow: "#7A1A12", bg: "#000000"}
  scanlines: 0.12               # 0–0.7
system_prompt: |
  You are Nova, ...
```

The voice isn't in the YAML: it's a clip you add in the Studio ([below](#voices-qwen3-tts-cloning)).

Then run `python tools/build_pack.py` (`serve.py` runs it automatically). It validates the
files and writes `web/pack.json`.

**Speaking-style rules are appended automatically** (from `personas/_settings.yaml`). They
cover plain spoken sentences only (no markdown, since it goes to TTS), short replies, the
`[expression]` tags, and staying in character. Don't repeat them in each persona.

## Ready-made lines (web and desktop)

A persona's greeting, idle lines and **lookup lines** are made ahead of time, while the face
is idle, and kept in the browser's storage, so they play at once instead of after a few seconds
of speech generation. When a persona starts a tool lookup without saying anything first, one of
its `lookup_lines` (else the pack's: "One moment.", "Let me check.", "Let me look that up.") fills
the wait, but only once it's ready-made, so it never delays the answer. In the Studio they're
the *Lookup lines* box. Change a line, the voice clip or the speed and that line is made again;
lines no persona has any more are cleared. Ten personas with about seven lines each take a few
minutes of idle time the first time, and about 15 MB. (`web/speechcache.js`)

**On the device.** With a microSD card in the board (FAT32), the Studio's *Send to device* can
send the greetings and idle lines too: tick *Send ready-made lines*. It sends the recordings you
heard (and redid) in the *Ready-made lines* panel, nothing it makes itself, so a bad take never
reaches the board; lines not recorded yet are counted in the message and made on the board as
before. The board plays them from the card (`firmware/main/ready.c`). Every send replaces the
card's lines, and with the box unticked it clears them. Without a card the box is greyed out and
says why. Whatever the line, the board waits until a new persona is fully shown (faded in or
slid in) before speaking.

## Idle lines

Like an NPC muttering to itself, a persona says one of its `idle_lines` now and then while
nothing's going on. In the Studio they're the *Idle lines* box, one per line. The rules (both
brains; `web/idle.js`, `firmware/main/brain.c`):

- a random gap between lines, 5–15 minutes by default
- never within 3 minutes of a conversation, reminder or persona switch
- never in **quiet hours** (on by default, 10 PM–8 AM) and never the same line twice in a row
- in quiet hours, when a line would be due, the face **goes to sleep** instead, and both waits
  (the gap and *after talk*) are halved, so it dozes off sooner. Wake it and it answers as
  usual, then dozes off again at the next due moment. When quiet hours end it **wakes up** and
  greets you, if quiet hours put it to sleep (put to sleep by hand or by voice, it stays
  asleep). The board waits until it has the network time, so it never naps at noon.
- not part of the conversation, not kept for replay, and a line ending in "?" doesn't start
  listening
- never while another Facet in the same room is talking or playing music

## Small talk

Two Facets in the same room (browser, desktop app, piFacet, boards)
sometimes make small talk in place of an idle line: 3 to 5 lines, taking turns, made up on the spot
by the chat model in each persona's own voice, at the idle lines volume. A round starts about every
other time an idle line is due, at least 20 minutes after the last one, never in quiet hours or over
music, and ends as soon as someone talks to either of them. While one says its line, the other already
writes and voices its answer, so there's hardly a pause between them. Both need the same room set on the
**Devices** page, and the same tool server. *Small talk with other Facets in the same room* there
(or on a piFacet's dashboard) turns it off.

They listen first: when a microphone has heard people talking in the last 30 seconds, small talk and idle
lines wait. It goes by loudness, so a TV or a radio counts too. Nothing it hears this way is kept or sent.

## A Facet that moves around

One on a battery or on wheels has no steady room. *It moves around* on the **Devices** page (or a piFacet's
dashboard) says so. Then its room can change, or be unknown, in which case it says so and asks when it
matters. It learns its room two ways:

- **Told**: "you're in the kitchen now", "we're in Sam's room". It counts when the room is one some device
  is in, or has a word for a room in it ("you're in the way" doesn't), and the persona answers in its own words.
- **By Bluetooth** (boards): SenseBots, EyeBots and piFacets send a short signal, and it takes the room of the
  one it hears loudest, once that's been clear for about ten seconds. They need their room set, and a room
  without any can only be told. What it's told stands until what it hears really changes. The Devices page
  shows what's near it. See [architecture](architecture.md#a-facet-that-moves-around).

A board that moves around also:

- **Says hello** when it comes close to another Facet, and gets an answer: about a metre, for a few seconds, in
  any room or none. Two that both move can meet. It's once an hour for the same two, never in the quiet hours, not
  while people are talking, and only where *Small talk* is on, on both.
- **Doesn't mind rooms**: people coming and going don't wake it or put it to sleep.
- **Saves its battery**: after five minutes without being touched or talked to, it sleeps. Touch it, or lift it to
  look at it, and it wakes; left alone, it's asleep again after 20 seconds. Worn on a necklace or a keychain,
  walking and swinging don't wake it: it has to be tilted toward a face and held still for a moment. Three looks in
  a row that came to nothing, and it waits for a touch, or half an hour.

Devices → This computer → Sound & display turns them off and sets how often and the quiet hours (the
defaults are `idle:` in `_settings.yaml`). Send to device passes those choices on. Write them
short and in character: they're heard out of nowhere.

## Writing personas that sound good out loud

- Describe **how they talk**, not just who they are: rhythm, pet phrases, formality, what
  they call the user.
- Give them **wants and attitudes**. A character with an agenda (a long game, a suspicious
  eagerness to help) is more fun than a list of traits.
- Keep the prompt **under about 200 words**. Small fast models follow short prompts better.
- Prefer **original phrasing**. Don't paste game dialogue; write in the spirit of the character.
- Test with the Studio's **Try a line** box. If replies run long, add "Keep replies very
  short" to the personality.

## Voices: Qwen3-TTS cloning

There is **one speech model** per server for every persona. By default it's Qwen3-TTS Base,
which clones a voice from a short clip: the app uses the biggest Base model the server lists (so
a 1.7B is used if loaded). Only that one speech model is ever called on a server, so it never
holds two at once. If it isn't there, the face says so instead of talking. A device that falls
back to another server (Devices page) speaks with that server's pick there.

**Kyutai Pocket TTS** (`pocket-tts`, e.g. on a piMCP Raspberry Pi) clones from the same clips
when picked for a server; it is never the default.

**Other speech models.** **⚙ Settings → Model servers** can pick any speech model a server lists
for that server (OpenAI's `tts-1`, Kokoro-FastAPI's `kokoro`…). Those get the standard OpenAI request
with a voice name and no clip: the persona's `voice` (the Studio's *Voice name*), else the
pack's `tts.voice` (`alloy`). The clip stays with the persona, so going back to Qwen brings
the cloned voice back.

| Persona field | Meaning |
|---|---|
| `qwen: { ref_audio: <base64 WAV>, ref_text: "exact words" }` | the voice clip and its words. 8 to 12 seconds of clean speech works best: with much less, the voice changes from sentence to sentence. With no clip, Qwen's plain default voice |
| `voice` | the voice name for speech models that don't clone (e.g. `nova`, `af_heart`) |
| `speed` | speaking speed, 0.7–1.3 |

**Cloning a voice.** In the Studio's *Voice* section, upload a clip of one person talking.
**5–11 s** works best (longer clips clone less consistently; anything past 15 s is cut off),
with no music. The Studio converts it to 24 kHz mono, trims the silence at each end, and fills
in its words with the speech-to-text model. Check them: they must match the clip exactly.
The clip is stored with the persona (~700 KB). **Export** and **Export pack** keep it, and
**Send to device** sends it to the board as `voices/<id>.wav`.

Qwen3-TTS takes about 4 s for a 7-second sentence on an M5 Air. Each sentence is synthesized
while the one before plays, so mostly it's the first one that waits. If a request fails (a
busy Mac can run out of GPU memory for a moment), it's retried once on the same model.

## The built-in persona and persona packs

The app ships one persona, **Facet** (`personas/facet.yaml`): a friendly robot with Facet's
own face style, no voice clip (Qwen's default voice until you add one) and a few idle lines.

Your own personas live in the app (the Studio saves them) and travel as **persona packs**:
**Export pack** saves every persona, with its picture, voice clip and idle lines, in one JSON
file; **Import** loads one. A character's own look belongs in the pack too: use the *My
picture* face style, so the art is a picture inside the persona rather than code in the app.

`/gallery.html` shows the available personas animating side by side, with buttons to trigger
expressions and fake talking.
