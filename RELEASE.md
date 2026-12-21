# Facet 0.1.6

**EyeBot cameras**
- **New: EyeBot firmware for ESP32-CAM boards** (OV3660 or OV2640). Flash it from the flasher page (*Install EyeBot firmware*) and give it your Wi-Fi over USB. Its red light blinks until it joins.
- Every Facet can look through it right away: the tool server finds it on the network, with nothing to register.
- **Dashboard** at its address: a live view, a picture button, and settings in a drawer like the app's (camera, name, room, Wi-Fi, PIN).
- **RTSP**: `rtsp://<its address>/` plays in VLC, Home Assistant and most NVRs. The dashboard and the raw MJPEG stream work too.
- **Motion runs on the camera itself.** When someone comes into its room, the Facets there hear about it: the tool server looks through the camera to greet them by name, and the room counts as empty again after a quiet spell you choose.

**Servers**
- **Several model servers and tool servers.** Each keeps its own chat, speech-to-text and voice picks. Each device (this computer, each board) picks the one it uses, and can fall back to the others in an order you set (off unless you turn it on).
- **Tools per device**: each device chooses which tools its chat model gets: all of them, a short list, or none. Slow model servers answer far faster with the short list.
- Each tool server's card shows how many tools it has, even before it's in use.
- A warm-up before the first question: the model server reads the persona and its tools ahead of time, so the first answer comes in seconds instead of minutes on a slow server.

**Where a Facet is**
- Each Facet knows the town it's in, so tools like the weather work without asking. Set it on the Devices page, or leave it blank and it's looked up from the internet connection.

**Devices**
- A board's card now has its own idle lines (on or off, how often, quiet hours), captions and *listen for my answer*, applied at once. There's an idle-lines volume too, for this computer as well.

**Smaller things**
- Boards keep more connections open, so a long turn no longer runs out of them.
- On a slow model server, the board waits up to 3 minutes for a warm-up, memory or summary request instead of cutting it off.
- Pocket TTS copies the persona's voice clip, like Qwen3-TTS Base.

Cameras, rooms, people and motion need an MCP tool server that offers them; see [Tools](docs/tools.md) and [What we run locally](docs/stack.md). Without one, everything else works as before. Boards update over Wi-Fi from the Devices page.
