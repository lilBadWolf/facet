# Tools (MCP)

Personas can look things up and do things while they talk (the time, the weather, a web
search, the smart home) through any **MCP server** on your network. The brain calls it
directly, just as it calls the model server; there's still no server of our own.

```
  question ──▶ model server (chat model, with tool definitions)
                 │ tool call: get_current_datetime {timezone: America/Los_Angeles}
                 ▼
               MCP server ──▶ result
                 │
  spoken reply ◀─ model server (second round, with the result)
```

## Configuration

Add servers in **⚙ Settings → Tool servers** (none = no tools), or `?mcp=<url>` for one visit.
With more than one, the **Devices** page picks which one each device uses (this computer, each
board), and whether it falls back to the others in order when it stops answering, coming back
once the first answers again. Each server keeps its own memories, reminders and people, so a
device on a fallback server sees that server's. Defaults live in `personas/_settings.yaml` (put your own in
`personas/_settings.local.yaml`, which is git-ignored):

```yaml
tools:
  url: ""                  # SSE endpoint (ends in /sse) or streamable HTTP; "" = off
  allow: []                # optional filter; empty = everything the endpoint offers
  max_rounds: 3            # tool rounds per reply; the last round offers no tools, forcing an answer
  max_result_chars: 20000  # tool output is trimmed before it goes back to the model
  rules: |                 # appended to the system prompt when tools are available
    ...
```

- **Pick a short list.** A small model chooses far better from a few dozen clearly described
  tools than from hundreds. If your server can offer a curated endpoint for voice, use it;
  otherwise narrow it with `allow`.
- **Tailor `rules`** to your tools (which one to use for the weather, how to treat the smart
  home). Your version belongs in `_settings.local.yaml`.
- A persona can opt out with `tools: false`.

## Behaviour

- At power-on, the face connects and lists the tools. If the server can't be reached, the
  status line says so and personas answer without tools. Nothing hangs.
- During a lookup the face switches to its thinking look and the status line says what it's
  doing ("Looking it up: web search…"). If the model says a short line before the lookup,
  that line is spoken right away.
- Tool calls and results live only in that turn's messages. Conversation history keeps just
  the spoken reply, so lookups don't fill up the context.
- Results wrapped as `{"result": "…"}` (Home Assistant's MCP server does this) are unwrapped,
  so the model sees plain lines.
- The browser console logs each call and its result (`MCP web_search {...} -> ...`).

## Optional server extras

Facet uses these if your server has them, and works without them. Stock tool servers
don't have most of them. Ours does, and you can download it: [facet-mcp](https://github.com/lilBadWolf/facet-mcp)
([how to set it up](setup.md#tool-server-optional)).

- **Long-term memory:** `memory_recall` (arguments `query`, `persona`, `limit`, and `about`: the
  names of the people here, whose facts come first) and `memory_remember` (`fact`, and `about`:
  who it's about). Lines come back as `#3: The user …`, or `#3 (about Sam): …`.
  - **Before each reply** (web and desktop), the brain asks `memory_recall` with what was just
    said as the `query` and puts the 10 closest facts into the system prompt, so personas know
    them without a lookup. `memory_recall` itself isn't offered to the model: it only spent a tool
    round re-reading what was in its prompt. A recall that takes over 2.5 s is dropped for the
    previous one. When nothing matches, the latest facts come instead.
  - **After each reply has been said**, if the user talked about themselves (`memory.auto_save`,
    on by default), the chat model reads that exchange with the known facts and today's date and
    lists any new lasting facts as JSON; each goes to `memory_remember`, and the app shows
    "Remembered: …". It skips turns like "what time is it?", and a new turn cancels it. The
    prompt is `EXTRACT_PROMPT` in `web/memory.js` (`memory.extract_prompt` in the pack replaces it).
  - The server should find facts **by meaning** and refuse a fact that says the same as one it
    has. Ours does it with an embedding model on omlx (`qwen3-embed`, about 40 ms a lookup);
    a server that only matches words still works, less well.
  - **About whom:** a fact learned while one person is known to be there (by their voice, or the
    only one a camera sees) is saved about them, and their facts come first while they're
    around. The People page shows and edits each person's facts (`GET/POST /memories`,
    `POST` and `DELETE /memories/<id>`).
  - Each persona also has memories of its own, its diary and what it's told in confidence: see
    [architecture](architecture.md#people-faces-voices-and-what-the-facets-remember).
    `memory_remember` with `persona` keeps a fact to that persona, and with `replaces` (a fact's
    number) retires one that changed. `memory_recall` without a `persona` gives only shared facts.
    By meaning it keeps only the facts close to the best match, so fewer than `limit` often come.
  - The device does the same: recall by what was said, the people here first, and the facts
    from each reply saved after it.
- **The house's cameras:** `camera_list`, and `camera_look` (argument `camera`, a name or
  room) answering with a short text and the picture as MCP image content; the face passes the
  picture to a vision chat model. With no camera named it looks around the asking Facet's own
  room (each Facet adds its `facet` and `room` to the call): every camera there at once, its own
  first unless another sees someone's face clearly better, and it names everyone any of them
  knows. Never another room's camera unless one is asked for. Too dark, with no face in view: the
  room's EyeBots take one more picture with their light on. The app's own `look` does the same
  through `POST /cameras/look?client=&room=` (its webcam's JPEG). `camera_register` (`name`, `url`, optional `room` and
  `description`) and `camera_forget` (`name`) are for the Integrations page; personas aren't
  offered them. See [architecture](architecture.md#camera-web-and-desktop).
- **Where the named things are** (named by hand, or by its camera), and whether a door is open: the same two tools also answer from a piFacet's lidar map, by what a thing
  is near, and say when it was last there and where it was before it moved.
- **What the rooms look like:** `describe_room` (optional `room`) and `find_object` (`object`), from
  the room memory: every half hour each camera switched on for it takes a still, the vision model
  says what's in the room and where, and only the words are kept, with the time. Answers say when
  something was seen, and where it was before if it moved. All cameras are off until ticked on the
  Integrations page; unticking one forgets what it saw. Over HTTP, with the admin key: `GET /rooms`,
  `POST /rooms` (`camera`, `on`), `POST /rooms/look` (`camera`).
- **Faces:** `face_remember` (`name`, optional `where`: left, middle or right), `face_list`,
  `face_forget`; `camera_look` results name the people in view; `people_where` says who is in
  which room. Over HTTP: `POST /faces/identify` (a JPEG from the app's webcam: who's in it) and the
  People page's `/faces/…`. See [architecture](architecture.md#people-faces-voices-and-what-the-facets-remember).
- **Voices:** `POST /voices/identify?client=&room=&present=` (a turn's recording as a WAV) answers
  `{name, known, like, speech}`: who said it, by voice. The app and the board send each turn's
  recording while it's transcribed, and wait for the answer 1.5 s at most. The People page uses
  `/voices/…`. Needs the voiceprint helper beside the server.
- **Rooms:** `POST /presence?client=&room=` `{event: "arrived" | "here" | "empty", names, strangers}`
  from the app's Always On camera, EyeBots (`look`) and SenseBots (`sensor`), with `facet` for one
  that belongs to a Facet; the server tells the other Facets in that room (the board at
  `POST /api/presence`, the app in its waiting request) and answers an `arrived` with whom to
  greet, and whether they're `alone` (only then is a stranger asked who they are). See [architecture](architecture.md#rooms-and-arrivals).
- **Sensors:** `room_climate` (optional `room`): the temperature (°F) and humidity from every
  device with `climate` in its `caps` (piFacet's DHT22, SenseBots). `room_sensors` (optional
  `room`): what each sensor device picks up now: whether someone is there (radar, moving or still,
  how far), the rangefinder's distance, the climate, and whether a GPS has a fix and the town it
  found (never coordinates). Any Facet can ask either. `GET /sensors` gives the same readings as
  JSON, and `GET /place` the house's town. See [architecture](architecture.md#sensebot-sensor-stations).
- **Integrations:** `GET /integrations`, and `/integrations/homeassistant` (address and token),
  `…/cameras` and `…/sensors` (which ones, in which room), for the Integrations page.
- **The admin key:** the People page and Integrations need the server's admin key (put it in
  Integrations); a Facet's own calls don't. See [architecture](architecture.md#people-faces-voices-and-what-the-facets-remember).
- **Other Facets:** `facets_list`, and `facet_tell` (`to`: a persona, room or device name;
  `message`; `from`; `urgent` to wake a sleeping one) that has another Facet's persona pass a
  message on, or keeps it until they're on; `to: "everyone"` tells them all. `reminder_set`
  takes an optional `where`. `POST <server origin>/facets/claim` is where every Facet checks in,
  and `/facets/announce` is for Home Assistant. `GET /facets/wait?client=` is a request the app
  keeps open so the server can reach it (messages, a look through its shared camera, a room's
  news). `POST /facets/room?client=&room=` tells the other Facets in that room, at once, that this
  one is `listening`, `thinking`, `speaking` or `idle`, and what it said (in the waiting request,
  `room`); nothing is kept. Small talk also says who it's for (`to`, `chat`, `turn`, `turns`), as the line
  begins (`speaking`) and once it's said (`idle`). `to` names the one a line is for, which gets it in any room. `POST /facets/near?client=` is for one that moves around: the
  devices it hears over Bluetooth (`{"room", "told", "heard": [{"id", "loss"}]}`), answered with the `room` it's
  in, what's `near` and the `rooms` in the house. `/facets/claim` answers `mates`, the ones that hear it. See [architecture](architecture.md#facets-in-the-house).
- **Spoken reminders:** `POST <server origin>/reminders/claim?client=<name>` returning due
  reminders as `[{"text": "…"}]`, each handed out once. Every Facet that's on (desktop app,
  browser, the device) asks every 20 seconds while idle, so whichever asks first says it.

## Music

When the tool server has songs, the web face (browser, desktop app, piFacet) offers the persona
`play_music`, and the persona is the radio host: it introduces what you asked for, and between songs
says what just played and what's next. Ask for an artist ("play some Perry Como"), a song, a folder
as a station ("play some Fallout music"), or just music. While music is on, tap the face: the music
holds while it listens. "Next song", "pause", "turn it down" and "stop the music" work at once,
without the chat model. The boards don't play music yet.

- `GET <server origin>/music/songs` lists the songs: `[{"id", "artist", "title", "folder"}]`.
- `GET <server origin>/music/file/{id}` is one song (MP3, M4A, FLAC, Ogg; up to 60 MB).

In facet-mcp, `mcp.music.dir` is the folder and `mcp.music.folders` narrows it to some folders inside.
New files show up by themselves within about a minute. The names come from the MP3's tags, else from
a file name like `Artist - Title.mp3`. Volume and how often the host talks are on the **Devices** page.
With two facet-mcp servers, one can keep a copy of the other's songs and play them when it's away:
*Keep a copy of the music* on piFacet's dashboard or the server's own. A song keeps its id, so a list
that's playing goes on from the copy.
The host is told not to make up facts about songs, and a line that leaves out a song is replaced with
a plain one.

## Fewer tools on a slow model server

Every tool's description goes with every question: our 49 voice tools are about 6,000 tokens.
A Mac reads that in a second or two; a Raspberry Pi takes minutes, and a small model picks badly
from so many. Each device has a **Tools** choice on the **Devices** page, under Tool servers:
**All tools**, **Short list** (`tools.few` in `personas/_settings.yaml`: web search, weather,
calculator, Wikipedia, news, remember, reminders, lights on and off, showing a picture or a GIF, and music), or **None**. This computer
keeps its own; a board gets its choice at once (`tools_mode` in `POST /api/device`, kept in its
NVS). Until set, a device follows `tools.mode` in the pack. A board with a pack from before the
short list uses the same list, built in.

The app also has the model server read the persona's prompt and tools as soon as the face wakes,
the persona changes or the server in use changes (a one-token request), so the first question
only costs its own words. On the Pi with the short list: 40 s at waking, then about 5 to 9 s a
question instead of 4 minutes.

## Where a Facet is

Each Facet knows the town it's in, so "what's the weather?" needs no question back. On the
**Devices** page, **Where it is** sets it by hand (this computer and each board). Left blank, it
asks the tool server's `GET /place` first: the town a device with a GPS found (piFacet's), exact,
so it's said as "in" there; asked every 15 minutes until there is one, then kept for 6 hours.
Without one, it's looked up from the internet address (geojs.io, else ipwho.is; no key) when the
Facet comes online and every 6 hours. That lookup is city-level and often a town or two off, so it
counts as "around" there. One set by hand always wins. It changes at once, no restart.

Each turn's note says it ("You're in the Office, in Springfield, IL."), outside the cached
prompt start. And when a tool gets a `location` the user didn't name in their last three
messages, that's the model's guess (a small model often says New York): Facet puts its own
place there instead (`web/place.js`, `brain.c fix_location`).

## A key or passphrase

If a tool server needs one, set it with the key button on its card in **⚙ Settings → Tool servers**. It's read the same
way as a model server's key: a plain key goes out as `Authorization: Bearer <key>`, and
`Name: value` sends that header instead (`X-API-Key: abc123`). It goes with every MCP request
and with `/reminders/claim`, from the web face, through the desktop app's relay for shared
pages (phones never see it), and from the board once it has it (its own list from the Devices page, or `tools.api_key` in
the pack Studio sends). On SSE servers the web face reads the stream with `fetch`, because `EventSource`
can't send headers.

## The server must allow the page's origin (CORS)

Browsers only let the web face call the MCP server if the server allows the face's origin:
`http://localhost:8765` (served by `tools/serve.py`), `http://localhost:47615` (the desktop
app), or wherever you serve it. Allow only your own origins, so a random web page can't drive
tools on your network. The desktop app's **Share on network** relays MCP calls for the
devices it serves, so they need no CORS entry of their own. The device firmware doesn't go
through a browser, so CORS doesn't apply to it.

With a key set, the browser first asks the server whether it may send that header (a CORS
preflight), so the server must also list it in `Access-Control-Allow-Headers`
(`Authorization`, or your custom header's name). If tools fail only once a key is set, that
is the usual reason.

## Device

The device uses the same tools with the same loop (`firmware/main/mcp.c`, `brain.c`): it
parses `delta.tool_calls` from the chat stream, POSTs `tools/call` and sends another round,
up to `max_rounds`. It talks **streamable HTTP** (plain request and response, easier on the
ESP32 than holding an SSE stream open), so a URL ending in `/sse` is rewritten to `/mcp`: the
server must offer streamable HTTP there. The tool list is cached for 5 minutes, `allow` is
honoured, and remembered facts go into the system prompt as on the web.
