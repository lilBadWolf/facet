# Setup

## omlx

Any OpenAI-compatible model server works; these notes are for omlx
on an Apple Silicon Mac, which serves everything Facet needs. Use its IP rather than a
`.local` name: Windows can stall for seconds resolving those. A setup that works well:

| Model id | Type | Used for |
|---|---|---|
| `qwen4` | VLM | chat (default). Run with thinking disabled |
| `gemma4-e2b` | VLM | lighter alternative chat model |
| `Qwen3-TTS-12Hz-0.6B-Base-8bit` | TTS | every persona's voice, cloned from its clip ([personas](personas.md#voices-qwen3-tts-cloning)). The app uses the biggest Base model a server has, unless that server's Voice pick in Settings → Model servers is another speech model |

**Speech-to-text: Parakeet.** omlx serves `/v1/audio/transcriptions` (mlx-audio). The
default is `parakeet-ultra-mlx` (Parakeet TDT 0.6B v3): ~0.2 s for a 5-second clip warm,
~2 s cold, and it takes 16 kHz (browser) and 24 kHz (device) WAV alike. Whisper works too,
but only MLX conversions (`mlx-community/...`) with their Hugging Face processor files;
`whisper-large-v3-turbo` without them fails to load with "missing the HuggingFace
processor / feature-extractor". To use a different model, put its id in:
- web: ⚙ Settings → *Speech-to-text model*
- default for everything: `personas/_settings.yaml` → `stt.model`

Until then, typing works and voice input shows a hint.

If your server needs an API key, set it next to the server's address in ⚙ Settings, or as
`omlx.api_key` in `personas/_settings.local.yaml`. A plain key goes out as
`Authorization: Bearer <key>`, the OpenAI convention. For a server that wants another header,
type the whole header instead, e.g. `X-API-Key: abc123` (a name, a colon and a space). Studio's
**Send** gives the board each server's key, and the tool server's key too. **Export** leaves keys out,
because a pack file gets passed around.

**Your own setup goes in `personas/_settings.local.yaml`** (git-ignored), merged over
`_settings.yaml` by `tools/build_pack.py`: server addresses, the MCP tools URL, your own tool
rules. For example:

```yaml
omlx:
  base_url: http://192.168.1.50:1234/v1
tools:
  url: http://192.168.1.60:8282/sse
```

## Tool server (optional)

Personas answer without one. With an [MCP tool server](tools.md) on the LAN they can look things
up, and with ours, [facet-mcp](https://github.com/lilBadWolf/facet-mcp), they also get memory, reminders,
music, the house's cameras, rooms, and the people they know by face and voice.

- **Install facet-mcp** on a 64-bit Raspberry Pi, or a Debian or Ubuntu machine: download
  `facet-mcp-<version>.tar.gz` from its [latest release](https://github.com/lilBadWolf/facet-mcp/releases/latest),
  unpack it and run `./install.sh`. It runs in Docker too. Then open `http://<that machine>.local:8282/`:
  its dashboard says what works and what to do about the rest.
- Add its address (`http://<that machine>.local:8282/voice/sse`) in **⚙ Settings → Tool servers** (and a key, if it wants one). With two (say
  a home server and a Pi), pick each device's on the **Devices** page, with fallback if you like.
- Give each Facet a name and a room on the **Devices** page (⚙ Settings → Admin → Devices: This
  computer, and each board), so rooms and arrivals know where each one is.
- **Integrations** and **People** (⚙ Settings → Admin) need the server's admin key (facet-mcp keeps it in
  `~/.config/facet-mcp/admin-key`): paste it into
  Integrations once. There, *This computer's camera* turns on Look, Always On and sharing, and
  *Home Assistant* takes its address and a long-lived token (made under your Home Assistant
  profile → Security), then the cameras and motion sensors to use, each with its room.
- facet-mcp fetches the face models and the list of towns by itself the first time it starts.
  Knowing people by voice needs its voice helper: `./install.sh --voices` (about 1.5 GB). Without
  either the rest works, and the People page says what's off.

## Web face

```bash
python -m venv .venv
.venv/Scripts/pip install pyyaml          # macOS/Linux: .venv/bin/pip
.venv/Scripts/python tools/serve.py       # http://localhost:8765
```

- **Use `http://localhost`.** Browsers only allow the microphone on `https://` or `localhost`.
- **Another device on your LAN** (a tablet as a dedicated face, for example) needs HTTPS:
  `tailscale serve 8765` is the easiest route. Any reverse proxy with a certificate works too.
- **`.local` names**: some browsers (and Playwright's Chromium) can't resolve mDNS. If the
  page says it can't reach omlx, use the IP (`http://192.168.1.50:1234/v1`) in ⚙ Settings,
  or open `http://localhost:8765/?server=http://192.168.1.50:1234/v1`.
- **Kiosk**: press **F** or ⛶, or open `/?kiosk=1`. It goes fullscreen, hides the UI, hides
  the cursor, and keeps the screen awake. **Esc** exits. Hold Space or hold anywhere to talk.
  Arrow keys switch personas; keys 1–8 trigger expressions. **R** (or the ↻ button at the
  face's bottom-right) replays the last thing said, from the audio already received.
  Fullscreen covers the whole monitor, including the browser's toolbar and the taskbar. That
  needs a real browser tab: embedded viewers (VS Code's Simple Browser, iframes, in-app
  browsers) can only fill their own pane, and the face says so when that happens. On a second
  monitor, drag the window there first, then press F.
- **Model servers** (Settings ⚙): a list, each with its models. Requests go to whichever server
  holds their model; when the same model is on two servers, the pick in
  **Models** says which. The desktop app's **Scan network** finds servers on ports 1234, 8000,
  8080, 8880 and 11434, and if a server stops answering at power-on it scans for the same models
  at a new address (DHCP) and follows them.
- URL parameters: `?persona=facet`, `?server=<url>` (just that model server, for this visit;
  `?omlx=` also works), `?mcp=<url>`, `?kiosk=1`.

## piFacet

A Raspberry Pi 5 with a screen as a Facet, its camera as an EyeBot ([how it works](architecture.md#pifacet-a-raspberry-pi-as-a-facet-and-an-eyebot),
[wiring](wiring.md#pifacet-raspberry-pi-5)). Start from Raspberry Pi OS Lite, 64-bit, with SSH on.

1. From this repo, on another computer (on Windows, in Git Bash):

   ```sh
   python tools/build_pack.py
   pifacet/deploy.sh admin@pifacet.local
   ```

   The face comes up on the screen, and the Pi's dashboard is at `http://pifacet.local/`: its **Face** tab has
   the face's settings, its servers included. Run it again to update.
2. Optional, on a Pi with 8 GB: its own models, so it goes on working with no other server, the wake
   word ("Hey" and the persona's name), and the [tool server](#tool-server-optional). On the Pi:

   ```sh
   bash ~/models/setup.sh
   ```

   It downloads about 4.5 GB and builds llama.cpp, so the first time takes an hour or more. The voice
   (Pocket TTS) needs its makers' terms accepted first, with a free Hugging Face account: accept them on
   [its page](https://huggingface.co/kyutai/pocket-tts), make a read token under Settings → Access Tokens, run
   `~/models/.venv/bin/hf auth login` on the Pi, then the script again. Then add
   `http://pifacet.local:1234/v1` as a server on the Face tab.
3. Optional, with a bigger model server or tool server in the house: name them in
   `~/.config/pifacet/servers.json` on the Pi, then `systemctl --user restart modelgate`. The Pi's own models
   then sleep, and take over when those go away.

   ```json
   {"models": ["http://models.local:1234"], "tools": ["http://tools.local:8282"]}
   ```

The small models that fit on a Pi are slower and simpler than a bigger server's: good for when that's away.

## Desktop app

`desktop/` wraps `web/` in a [Tauri 2](https://tauri.app) window: no browser, no
`serve.py`. It runs on the system webview, so on Windows it's the same Edge engine as the
browser version, in a ~4.5 MB app instead of the ~150 MB Electron would ship.

Needs Node and the Rust toolchain (`rustup`). Then, from the repo root:

```bash
npm --prefix desktop install                 # once: the Tauri CLI
npm run desktop                              # dev: a debug window on serve.py (port 8766)
npm run desktop:build                        # app + installer (~3 min the first time)
```

- **Output:** `desktop/src-tauri/target/release/facet.exe` runs as is. The installer is
  in `desktop/src-tauri/target/release/bundle/nsis/`.
- **Dev mode** (`npm run desktop`) loads the face from `serve.py`, which also rebuilds
  `pack.json`. Edit `web/` or `personas/`, then press Ctrl+R in the window; no rebuild.
  Only changes under `desktop/src-tauri/` recompile.
- **Release builds have the web files built in.** After changing `web/` or a persona,
  run `npm run desktop:build` again.
- **It serves the face at `http://localhost:47615`** inside the app, not Tauri's usual
  custom scheme. That keeps the microphone working (it needs a secure origin), matches the
  MCP server's CORS rules for `localhost`, and gives settings one fixed origin to live in.
  If another program holds that port, the app can't start; change `PORT` in
  `desktop/src-tauri/src/main.rs` and the URL in `capabilities/default.json`.
- **Settings are separate from the browser's.** The app is its own origin, so set the model
  server, MCP URL and volume again in ⚙ the first time. Custom personas made in the
  browser's Studio don't carry over either: export and import them.
- **Share on network** (⚙ Settings, desktop app only; off by default) lets phones, tablets
  and other computers use the face in their browser, voice included. Pick one:
  - **Local network (HTTPS):** `https://<this computer's LAN IP>:47616`, shown with a QR code.
    The certificate is self-signed, so each device warns once (Advanced → Proceed; Safari:
    Show Details → visit this website). Windows asks once whether to let Facet through the
    firewall on private networks: allow it, or other devices can't connect.
  - **Tailscale:** `https://<machine>.<tailnet>.ts.net`, with a real certificate, for devices
    signed in to your tailnet. It runs `tailscale serve` while sharing is on and removes it
    when you turn sharing off or quit. The first time, Tailscale Serve must be enabled for
    the tailnet: the **Enable Tailscale Serve…** button opens that page, and the link starts
    working as soon as it's on. (This is `serve`, tailnet only, never `funnel`.)

  Shared devices talk only to the app: it relays their model-server and MCP calls
  (`/_api/model`, `/_api/mcp`) to the servers in this app's Settings, adding this app's keys
  (model servers and MCP) if any are set. Phones never see the keys, but in **lan** mode anyone
  on your network who opens the link can use those servers through the app. HTTPS pages can't call plain-http servers, so this is what makes voice
  work; it also spares phones from resolving `.local` names. Each device keeps its own
  conversation, personas and display settings. The choice is remembered and resumes when
  the app starts.
- **Fullscreen** fills the monitor via the window itself: **F**, **F11** or ⛶ toggles it,
  **Esc** leaves it.
- **The flasher works in the app:** WebView2 has Web Serial. It loads ESP Web Tools from
  unpkg, so it needs internet, as in the browser.
- **macOS:** build on the Mac (`npm run desktop:build` gives a `.app` and `.dmg`). It runs
  on WKWebView, Safari's engine; the first talk asks for microphone permission.
- **Icon:** Facet, rendered by the face engine. `desktop/icon-source.png` is the 1024 px
  source; after replacing it, run `npm --prefix desktop run icon -- icon-source.png -o src-tauri/icons`.
- **Linux:** builds a `.deb` and AppImage on WebKitGTK. That engine's microphone support is
  the weakest of the three, so test voice input there before relying on it.

## Device

### First boot (the board just arrived)
1. **Look before plugging in a battery**: MX1.25 polarity varies between vendors
   ([hardware](hardware.md#verify-when-it-arrives)). USB-C alone powers it.
2. **Plug in USB-C** (a data cable, not a charge-only one). The factory demo should come up:
   that already shows the display, touch and mics work. A new COM port appears (Espressif's own
   USB, VID 303A); `esptool` and `idf.py` find it.
3. **Flash it**: the released firmware from the app's flasher (⚙ Settings → Device), or build
   your own (below).
4. **Wi-Fi**: right after flashing, the flasher offers **Connect to Wi-Fi** and sends the
   network over USB (the [Improv](https://www.improv-wifi.com/serial/) protocol; its menu has
   it later too). The board joins first and keeps the network only once it's in, so a typo
   changes nothing. Until it has one, it shows NO SIGNAL and waits.

   **More networks.** The board remembers up to 8 and joins the strongest one in range. If
   that fails it tries the next, and it moves to a known network that's at least 10 dB
   stronger when its own drops below −75 dBm (only while idle, so a reply is never cut
   off). Each network set up over USB is added to the list. The **Devices** page's
   **Wi-Fi networks** (pick the board) shows the list (names only: passwords never come back), adds one, forgets
   one, or loads a file of them:
   ```json
   { "networks": [ { "ssid": "Home", "password": "…" }, { "ssid": "Cafe", "password": "" } ] }
   ```
   Networks added this way are saved without being joined, so a typo only shows up as a
   network the board never manages to join. The file holds passwords in plain text, so
   delete it afterwards. Without a **PIN** ([below](#using-the-device)) anyone on your network
   could add a network to it, or change anything else Studio can.

   Building your own, you can also bake a network in with `firmware/sdkconfig.local`
   (git-ignored; read after `sdkconfig.defaults`); it joins the list as one more network:
   ```
   CONFIG_FACET_WIFI_SSID="…"
   CONFIG_FACET_WIFI_PASSWORD="…"
   ```
   Then watch the log. The screen shows a boot progress
   box while it starts. Expect `audio ready at 24000 Hz`, `got ip 192.168.1.x`,
   `wyoming: Assist satellite on port 10700`, then the persona's greeting.
5. **Send your personas** from the desktop app ([below](#using-the-device)).

If the port won't connect: hold **BOOT**, tap **RESET**, release BOOT, then flash again.
The full image (`facet.bin` at 0x0) also overwrites NVS; the app alone goes to 0x20000.

For the **round** 1.75C board: `FACET_BOARD=round idf.py -B build-round -D SDKCONFIG=build-round/sdkconfig build`
(the image is `build-round/facet-round.bin`; the released one is `facet-round.bin`).

### Build without installing ESP-IDF (Docker)
Espressif's image has everything (`espressif/idf:v5.5.2`, about 8 GB). From `firmware/`:
```bash
docker run --rm -v "$PWD/..:/work" -w /work/firmware espressif/idf:v5.5.2 \
  bash -c 'idf.py -D SDKCONFIG_DEFAULTS="sdkconfig.defaults;sdkconfig.local" build && idf.py merge-bin -o merged.bin'
python -m esptool --chip esp32s3 -p COM5 -b 921600 write-flash 0x0 build/merged.bin
```
(Drop `;sdkconfig.local` if there's no such file. Delete `sdkconfig` after changing either file.)

### Install ESP-IDF v5.5 (Windows)
1. Download the **ESP-IDF Windows installer** (online) from Espressif and choose **v5.5.x**.
   Install to a short path such as `C:\Espressif`.
2. It adds an **"ESP-IDF 5.5 PowerShell"** shortcut. Use that shell for `idf.py`.
3. Or install the **ESP-IDF VS Code extension** and pick v5.5 in its setup wizard.

### Build and flash
```powershell
cd D:\Projects\facet
python tools\build_pack.py            # refresh web\pack.json (embedded in firmware)
cd firmware
idf.py set-target esp32s3
idf.py menuconfig                     # Facet -> Wi-Fi SSID/password, model server URL, volume, ESP-NOW link
idf.py build
idf.py -p COM5 flash monitor          # your COM port; Ctrl+] exits the monitor
```
The first build downloads the Waveshare BSP, LVGL and mDNS through the component manager.

If the port won't connect: hold **BOOT**, tap **PWR/RESET**, release BOOT.

**Power it from a strong port.** With no battery fitted, the radio's start-up spike is more than an unpowered USB hub gives: the AXP2101 cuts power the moment Wi-Fi starts (screen goes dark, the COM port disappears). Use a port on the PC itself, a powered hub, or a 5 V 2.5 A+ supply such as a Raspberry Pi adapter. The boot log line `pmu: last power-off: ...` says why it last went off.

### Using the device

| Do | To |
|---|---|
| Hold the screen, talk, let go | talk to the persona (a touch that moves is a swipe, not talking) |
| Swipe left or right | change persona. It starts on the last one used after a power cycle |
| Tap the side button (Key3, GPIO18) | replay the last reply, from the audio already received |
| Tap the BOOT button | next persona (asleep: wakes it) |
| Hold the BOOT button a moment | listen, hands free: let go and talk; it answers when you go quiet. Press BOOT again to cancel |
| Say "Go to sleep" or "Sleep now" | sleep, as holding the side button (also in the app). Only when that's all you say: "please", the persona's name or a "hey" around it is fine |
| Hold BOOT and the side button together 5 s | clear the device PIN, if you forgot it |
| Hold the side button 1 s | sleep: the screen dims and the persona dozes off (eyes shut, slow deep breaths, drifting z's); the mic is off and reminders wait. A tap of the button or the screen wakes it and the persona greets you |

On the **round board** the buttons differ: tap PWR to sleep or wake, hold PWR 2 s and let go to switch it off,
hold BOOT while you talk and let go for the answer, tap BOOT to hear the last reply again, hold both 5 s to clear the PIN. Asleep on battery it
dims to almost nothing, and a touch or someone coming in still wakes it. After 10 minutes (or 5 or 15, in **Devices**) it
switches itself off to save power; press PWR to start it again.

When the persona ends on a question, it **listens for your answer** without a touch (the
screen's edges glow while it listens; it stops after you go quiet). Now and then it says an
**idle line** ([personas](personas.md#idle-lines)). Both follow the desktop app's Settings once
you Send to device.

The screen shows **NO SIGNAL** when it's offline. **Volume** and **brightness** are sliders on
the **Devices** page (⚙ Settings → Admin → Devices, then pick the board), under *Sound & display*;
the board keeps them (volume starts at `CONFIG_FACET_VOLUME`
in menuconfig, default 100, i.e. 0 dB; the firmware adds up to 2× gain on top, with a
limiter). **Idle lines volume** sets how loud idle lines are, as a share of that volume (100%
until you lower it), so idle chatter can sit quieter than answers. **Show captions**, **Listen for my answer** and
**Idle lines** (on or off, every so many minutes, quiet hours when it dozes off instead) start out
as sent with the personas (this computer's choices); change one on the board's card and that board
keeps its own, whatever is sent later. All of these apply at once, without a restart. **Persona change** picks how a switch looks on the board: *Swipe* slides the new
face across, *Fade* dims the screen to dark and brings the new one up (power up and waking fade
up too). **GIFs the personas may show** sets the board's GIPHY rating (G, PG, PG-13, R) or
turns GIFs off. *This computer* in the same list has the app's own sound and display: volume,
captions, idle lines, persona change, GIF rating, the device frame and round mask.

The same page shows the board's firmware version and says when the app carries a newer one.
From 0.1.4 on, **Update over Wi-Fi** sends it: the screen shows UPDATING, the board restarts
into it and keeps everything (Wi-Fi, name, settings, personas). If the new firmware doesn't
come up properly, the board goes back to the one it had. A board on 0.1.3 or older has to be
flashed by USB once. The app's flasher keeps the board's settings when *erase* is left
unticked (from 0.1.4: it writes the pieces at their own places, not one image over the lot).

**PIN.** Set one on the same page so nobody else on your network can change the board
(send personas, rename it, change its Wi-Fi, update it). Studio remembers it for that board;
another computer asks for it once. Forgot it? Hold BOOT and the side button together for 5 seconds.

**Send to device.** In the desktop app, open **Devices** (or the Studio's **Send to device**
button, which goes there). **Find** scans the network for Facets (or type the board's IP); pick
the board, tick the personas it should have under **Send personas** (at first the ones you show
in the app; **All** and **Shown ones** tick them in one go; the choice is kept per board), then
**Send** puts them on it: faces, cloned voices and personalities. It also sends the app's model servers, the captions setting, the persona showing now
and the computer's time zone, then the board restarts with them. Send again after changing a
persona. **Find** needs the desktop app; elsewhere, type the IP. While a send runs, the board's
screen shows **RECEIVING** with a progress bar.

**Several boards.** Give each one a name on the Devices page (**This Facet's name**, then
**Rename**): Studio lists the boards by name and remembers every one you've used, Home
Assistant shows the name, and the board shows it under its boot bar. On the network a board
named *Kitchen* answers at `kitchen-facet.local`; an unnamed one is *Facet* at `facet.local`,
so two unnamed boards clash there (Find still tells them apart by IP). Names are up to 24
letters, digits, spaces and `. _ ' -`. Send doesn't touch Wi-Fi:
the networks are managed in the same dialog's **Wi-Fi networks** section (see
[First boot](#first-boot-the-board-just-arrived)).

**Tools** work as on the web, through the same MCP server ([tools](tools.md)). The device
uses the server's streamable-HTTP endpoint (`/voice/mcp` for a `/voice/sse` URL).

### Servers over HTTPS (over the internet)

The board can reach model servers and the MCP server at `https://` addresses, e.g. your own
models published behind Caddy, a Cloudflare Tunnel or Tailscale Funnel. Put the `https://`
URL in the app's Settings and **Send**. The certificate must come from a public certificate
authority (Let's Encrypt, Cloudflare, Tailscale and the like all do). The board checks it
against Espressif's bundle of common root certificates and refuses self-signed certificates,
private CAs, expired certificates and certificates for another name. Use the server's real
host name, not an IP: the certificate names the host. On the internet, give the server a
key (Settings, next to its address) so nobody else can use your models.

**Check servers** in Studio's Send dialog asks the board to reach each of its model servers
and shows the result per job: how long it took, or why it failed (no answer, the host name
didn't resolve, the certificate isn't trusted, or the key was refused). Its API takes any
URL too: `POST /api/check {"base_url": "https://…/v1", "api_key": "…"}`.

The board looks up host names with the DNS server your router hands out, then Cloudflare's
`1.1.1.1` when that one doesn't answer (its log prints `DNS main: …` and `DNS fallback: …`
after `got ip`). A name your server fails on takes about 14 s the first time, while the board
gives up on your server; after that it's cached. If your DNS server is an ad blocker (Pi-hole,
AdGuard), lookups that fall back skip its filtering. To change or drop the fallback, set
`CONFIG_LWIP_FALLBACK_DNS_SERVER_ADDRESS` (or turn off `CONFIG_LWIP_FALLBACK_DNS_SERVER_SUPPORT`)
in `firmware/sdkconfig.local`. To see whether your DNS server is the problem, try the same name
from a computer: `nslookup <host> <dns server>`.

### Home Assistant

The board shows up in Home Assistant as an **Assist satellite** (Wyoming protocol, port
10700), so HA can make it **announce** things. Talking to it still goes to the personas; HA
never listens through it.

1. HA discovers it on its own (mDNS): **Settings → Devices & services** lists a discovered
   **Wyoming Protocol** device named Facet. Click **Add**. (If not: **Add integration → Wyoming Protocol**,
   host = the board's IP, port 10700.)
2. The **Voice Satellite setup** wizard asks how to process voice. Pick **Focused local
   processing**: HA only needs its own text-to-speech (Piper) for announcements. Skip any
   wake-word step; the board doesn't use one.
3. Test it: **Developer tools → Actions → Assist satellite: Announce**, pick the Facet and type
   a message. The board stops what it was saying and speaks it in HA's voice, then goes back
   to idle (or stays asleep, if it was).

Use the same action in automations ("the washer is done", "someone's at the door"). The
announcement uses HA's voice, not the persona's: HA sends finished audio.

### Body node (ESP32-C3 Super Mini)
The template in `firmware-node/` finds the face over ESP-NOW and pairs with it
([details](capabilities.md#the-c3-super-minis-body-nodes)). It needs no Wi-Fi settings.
```powershell
cd D:\Projects\facet\firmware-node
idf.py set-target esp32c3
idf.py menuconfig                     # Facet node -> role (wheels/head/lights/senses)
idf.py -p COM6 flash monitor
```
With the face running, the node's LED blinks fast while it searches, then pulses once it's
connected, and stays lit while the face is speaking. Hold **BOOT** for 3 s to make it
forget its face and pair with the next one it hears.

### SenseBot (ESP32-C3 Super Mini sensor station)
Wire the sensors as in [wiring](wiring.md#sensebot-esp32-c3-super-mini), then build and flash
(ESP-IDF 5.5, or the Docker build):
```powershell
cd D:\Projects\facet\firmware-sensebot
idf.py set-target esp32c3
idf.py build
idf.py -p COM8 flash monitor          # the Super Mini's own USB port
```
Wi-Fi: put `CONFIG_FACET_WIFI_SSID`/`PASSWORD` (and `CONFIG_FACET_TOOLS_URL`) in
`firmware-sensebot/sdkconfig.local` (git-ignored) before building, or add networks later from
its dashboard. Then open `http://sensebot-xxxx.local/` (the last four of its MAC), set a PIN,
its room, and **Belongs to**: the Facet (or the EyeBot in the same case) it reports to.

Later updates go over Wi-Fi, no USB:
```bash
curl -X POST -H "X-Facet-Pin: <pin>" --data-binary @build/sensebot.bin http://sensebot-xxxx.local/api/ota
```
The same works for an EyeBot (`build/eyebot.bin`, or `eyebot-s3.bin` for the one with sound, `/api/ota`); each refuses the other's image.
An EyeBot from before Wi-Fi updates needs one last USB flash (`flash.py eyebot --app` keeps its
Wi-Fi, PIN and name).

### Publish for the browser flasher
From an ESP-IDF shell (Git Bash works for the script): `./tools/release_firmware.sh`.
It builds, merges the image, and writes `web/firmware/facet.bin` plus
`manifest.json`. Then `/flash.html` can flash any board from Chrome or Edge.
The page loads ESP Web Tools from unpkg, so that page needs internet access.

## Releasing

A push to `main` on GitHub runs [.github/workflows/publish.yml](../.github/workflows/publish.yml):

1. the tests (node and pytest);
2. the firmware, in Espressif's ESP-IDF v5.5.2 action, with the default persona pack;
3. the desktop app for Windows, macOS (Apple Silicon) and Linux, with that firmware inside for
   its flasher, signed for the updater;
4. one `latest.json` for the updater, and the firmware image on the release.

The release is `app-v<version>`, from `desktop/src-tauri/tauri.conf.json`; `RELEASE.md` is its
notes. To release: bump the version there (and in `desktop/src-tauri/Cargo.toml`), rewrite
`RELEASE.md`, push to `main`. Pushing without a bump rebuilds the same release.

The updater key: the public half is in `tauri.conf.json` (`plugins.updater.pubkey`); the private
half goes in the repo secret `TAURI_SIGNING_PRIVATE_KEY` (and its password, if it has one, in
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`). Lose it and installed apps can't update any more: keep
a copy somewhere safe.

## Tests

```bash
npm test          # node tests for the chunker/tags/persona switch + pytest for the pack
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Can't reach omlx" | Is the server's machine awake? Try the IP instead of `.local`. Check the port (omlx: 1234). |
| First reply takes about 10 s | A model was cold (omlx unloads idle models). The keepalive prevents repeats. |
| Device: "Couldn't look for devices" or no Facet found | The board and the computer must be on the same network. Type its IP instead (the boot log prints `got ip`). |
| Device shows NO SIGNAL | It lost Wi-Fi (it reconnects on its own), or the chat server didn't answer the last turn (talk again once the server is up). |
| Device answers but gets the day wrong | Send to device again from the desktop app, so it gets the time zone. |
| HA announcement does nothing | Check the board's log for `wyoming:` lines; HA must reach port 10700 on the board. |
| Replies start with odd reasoning text | The model ignored `enable_thinking:false`. The chunker strips `<think>`, but switch models if it persists. |
| Voice input says no STT model | Load Parakeet (or another STT model) in omlx and check the id (see above). |
| Mic permission denied | Use `http://localhost` or HTTPS. Check browser site settings. |
| Studio picture save fails | localStorage is full (about 5 MB). Delete unused custom personas or use smaller images. |
