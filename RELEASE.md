# Facet 0.1.5

**Faster answers**
- **Ready-made lines**: greetings, idle lines and lookup lines are recorded while the face is idle and play at once. Studio's *Ready-made lines* panel lets you hear each one and record it again. With a microSD card in the board, *Send to device* copies them over (*Send ready-made lines*).
- Speech is asked for one sentence at a time, so the first sentence starts about 1.5 s sooner.

**Memory**
- Before each reply, the persona is told the facts closest in meaning to what you just said. After the reply, new facts about you are saved on their own, and repeats are skipped. The board does this too.
- Long chats keep their thread: when the conversation starts over, a short summary of it carries on.

**Seeing**
- **Look**: with a vision chat model, personas can look through this computer's webcam when you ask "what am I holding?". The house's cameras live on the tool server, so every Facet can use them, and the board passes their pictures to the model too.
- **Always On**: the webcam notices people coming in, even while the face sleeps. It wakes and greets them by name, and goes back to sleep when the room has been empty for a while.
- **Rooms**: give each Facet a room (Settings → Identity). Only the Facets in the room where someone arrives respond, and just one of them greets. Home Assistant motion sensors can mark a room as occupied too.
- **Share Camera**: other Facets can look through this computer's camera.

**People**
- **People page** (Settings → Admin): the faces and voices the Facets know. Name them, check their pictures, and fix a wrong one. Add someone with *Take picture*, *Upload* or *Record voice*: it says "That's Sam" when it already knows them, and asks for a name when it doesn't.
- **Who's speaking**: the Facets recognize voices. The persona knows who is talking to it, and what it learns is remembered about that person.
- **Memories about each person**, listed and edited on the People page.

**The house**
- **Facets talk to each other**: "tell Ada dinner's ready" has the Facet in the kitchen say it. Messages wait for a sleeping Facet, and urgent ones wake it. Home Assistant can make them announce things (the doorbell, the washer). Reminders can be set for a room.
- **Integrations page** (Settings → Admin): this computer's camera, the house's cameras, and Home Assistant's cameras and motion sensors.

**Smaller things**
- Settings now starts with *Admin* (Persona Studio, Integrations, People) and *Identity* (the Facet's name, room and home). The persona knows where it is.
- Personas no longer read stage directions aloud ("HAPPY, UPBEAT: …").
- Eyes-follow is gone: the camera isn't where the face is on screen, so the eyes looked off.

Cameras, rooms, people, voices and memory need an MCP tool server that offers them; see [Tools](docs/tools.md) and [What we run locally](docs/stack.md). Without one, everything else works as before. The board updates over Wi-Fi from *Send to device*.
