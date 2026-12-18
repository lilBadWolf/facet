# Face engine

The remaster's core idea: **a face is a handful of continuous parameters, each chasing a
target through a damped spring.** Expressions, states, blinks and lip-sync only move
*targets*. Motion is always fluid, overlapping and interruptible, with no keyframes and no
sprite sheets.

Reference implementation: `web/face.js` (plus `puppet.js` for pictures).
Device port: `firmware/main/face.c`.

## Rig parameters

| Param | Range | Spring (stiffness, damping) | Meaning |
|---|---|---|---|
| `eyeOpenL/R` | 0–1.2 | 900, 0.8 | lids; fast so blinks snap |
| `lookX/Y` | −1–1 | 260, 0.75 | gaze (pupils, and the iris in a picture) |
| `pupil` | ~0.6–1.2 | 120, 0.7 | dilation |
| `squint`, `cheek` | 0–1 | 160 / 140 | lower lid raise (happy ^^ eyes) |
| `browY`, `browTilt`, `browSkew` | −1–1 | 160, 0.65–0.7 | raise, angry/sad tilt, one-brow-up |
| `mouthOpen` | 0–1.2 | 520, 0.55 | jaw; slightly underdamped so it bounces with syllables |
| `smile`, `mouthWidth`, `mouthSkew` | | 120–200 | shape; skew gives a smirk |
| `tilt`, `bob`, `scale` | | 40–90 | head roll, breathing/speech bob, "pop" on events |
| `glow` | 0–1.5 | 60 | bloom intensity |

Damping below 1 gives a little overshoot, which reads as alive. Critically damped motion
looks robotic in the bad way.

## Layers of motion

1. **Expression** (`neutral happy angry smug thinking surprised sad wink`): a partial set of
   targets. It comes from `[tag]`s in the LLM output, holds about 4 s, then relaxes to neutral.
2. **State overlay** (`idle listening thinking speaking offline asleep`):
   - *listening*: eyes widen, brows lift with mic level, a rotating ring reacts to your voice
   - *thinking*: gaze drifts up and to the side, three pulsing dots
   - *speaking*: lip-sync drives the mouth; the head bobs with loudness
   - *offline*: half-closed eyes, dimmed glow, "NO SIGNAL"
   - *asleep*: eyes shut (no blinks), slow deep breaths that lift the face and part the mouth,
     z's rising, the picture dimmed; the board does the same, drifting so the AMOLED never
     holds one picture
3. **Life**: blinks every 2.2–6 s (15% are double blinks), saccades (quick small glances,
   sometimes in bursts), breathing bob with a 4.5 s period, slow head-roll drift.
4. **Impulses**: kicking a spring's velocity (`p.scale.v += 0.6`) gives a pop on
   *surprised*, on starting to listen, or on persona switches.

## Lip-sync without phonemes

- **Envelope**: RMS of the audio actually playing, mapped from dB to 0–1, with fast attack
  and slower release. It drives `mouthOpen`. The underdamped jaw spring adds syllable bounce for free.
- **Brightness**: the high- vs low-frequency energy ratio (web: analyser FFT; device:
  zero-crossing rate). It drives `mouthWidth`: wide for "ee" and "s", round for "oo" and "o".

That's enough to read as speech. Viseme-accurate sync would need phoneme timings from TTS
(Qwen3-TTS doesn't return them); that's a possible later upgrade.

## Rigs

| Rig | Used by | Look |
|---|---|---|
| `facet` | Facet (the default) | tall screen-panel eyes with inner scan cuts, slim brows, a simple mouth |
| `executive` | (spare) | screen-panel eyes with inner scan cuts, mustache, combed hair lines |
| `cowpoke` | (spare) | round eyes with pupils, hat silhouette, wide grin |
| `starlet` | (spare) | almond eyes with lashes, cupid's-bow lips, optional beauty mark |
| `grinner` | (spare) | dot eyes, huge toothy smile, no brows |
| `toon` | your own personas | a full-color cartoon in ink outlines; `face.character` picks one (see below) |
| `image` | your own personas | any picture (held in the persona), animated as a cutout puppet |

All artwork is original and drawn procedurally. Rigs mark references (eyes, brows, mouth)
on one shared superellipse eye model (`eyePath`), with independent top-lid tilt and
lower-lid (cheek) raise, so every rig gets squints, happy eyes and angry lids for free.

Per-persona options on every rig: `rest` (resting mood) and `crt` (monochrome phosphor tint
applied at composite time).

### `toon` (cartoon)
Each character in `web/toon.js` is a static base (head, hair, hat, clothes), drawn once and
cached, plus eyes, brows and a lip-synced mouth drawn every frame from the springs.
Characters: `yesman` (smiley screen), `mk2` (soldier with a cigar), `victor` (cowboy with a cigarette), `jane` (brunette
starlet), `marilyn` (blonde starlet), `clock` (a round orange wall clock with lashes, hands parked at ten past ten). A persona naming a character that isn't drawn falls
back to the `facet` face. Like every style, cartoons reach the board as sprites the app
draws when it sends the persona (`web/render.js`), so they look the same there.

**Any other face art belongs to the persona, not the app.** Past the drawn styles above,
a character's own look (a portrait, a photo) is a picture inside its persona (`face.image`, with `face.anchors` marking the eyes and mouth), so it travels in
persona packs.

### `image` (puppet)
The creator marks the eyes and mouth in the Studio (marking both eyes sizes the eyes and
mouth from the distance between them). Small triangle meshes over the mouth and each eye
then bend the picture itself:

- **Mouth:** the chin drops with `mouthOpen` and stretches the skin below it; the lips widen
  or narrow with `mouthWidth` (ee / oo), lift at the corners with `smile` and tilt with
  `mouthSkew`. A shaded mouth with a hint of teeth and tongue shows between the parted lips.
- **Eyes:** the upper lid's skin slides down for blinks and `squint`, the lower lid rises
  with `cheek`, and the iris follows `lookX` / `lookY`.
- **Brows:** the band above each eye lifts with `browY`, tilts with `browTilt` (inner end
  down when angry) and skews with `browSkew`.

Cells that don't move are skipped, so a resting face costs one image draw.
`face.screen` picks the look: `clean` (the picture as is), `phosphor` (tinted to the
palette; older personas' `tint: true` means this) or `vintage` (warm, soft contrast,
flicker and a rolling bar). Bloom, scanlines and glass come from the shared compositor.

## Compositing (CRT look)

1. Draw the face on a 480×480 layer.
2. Bloom: two blurred passes (14 px and 4 px), scaled by `glow` and the rig's `bloom`.
3. Sharp pass, plus RGB-split "glitch" passes on errors and persona switches.
4. Screen-space overlays across the whole canvas, so kiosk mode looks like one big tube:
   scrolling scanlines, a rolling refresh band, phosphor flicker, vignette.
5. **Persona switch**: a horizontal swipe (0.45 s, eased). The outgoing face is frozen and
   slides off one side while the new one slides in from the other. Moving to the next persona
   swipes left, going back swipes right. Arrow keys and device finger swipes set the direction;
   chips and voice switches take the shorter way around the list. Switching to the persona
   that's already showing (as power-on does) doesn't animate. On the device, the face springs
   in from the screen edge (`SLIDE` spring in `face.c`).

## Device rendering plan

| Stage | Approach | Status |
|---|---|---|
| procedural | LVGL objects (rounded-rect eyes, polyline brows and mouth), same springs and logic; for personas with no sprites | done |
| sprites | Send to device draws every persona's face in the app (`web/render.js`, any rig, pictures included) as a base picture plus eye and mouth frames per expression; the device swaps them (`sprites.c`) | done |

The device never needs a port of the drawing code: one artwork source (the app), two renderers.

Budget: a 480×480 RGB565 frame is 450 KB in PSRAM. Eyes and mouth together are under 10%
of the screen, so partial flushes stay well within QSPI bandwidth at 30–60 fps.
