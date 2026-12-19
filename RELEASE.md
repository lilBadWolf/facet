# Facet 0.1.5

**Faster answers**
- **Ready-made lines**: greetings, idle lines and lookup lines are recorded while the face is idle and play at once. Studio's *Ready-made lines* panel lets you hear each one and record it again. With a microSD card in the board, *Send personas* copies them over (*Send ready-made lines*).
- Speech is asked for one sentence at a time, so the first sentence starts about 1.5 s sooner.

**Memory**
- Before each reply, the persona is told the facts closest in meaning to what you just said. After the reply, new facts about you are saved on their own, and repeats are skipped. The board does this too.
- Long chats keep their thread: when the conversation starts over, a short summary of it carries on.
- A fresh conversation after bedtime or three hours asleep; a nap keeps it.

**Pictures and GIFs**
- **Pictures on the face**: personas show pictures on their own ("what does a platypus look like?"): people, places and things, from Wikipedia, a web address, or what the camera last saw. On the app and the board.
- **GIFs**: personas find and show GIFs from GIPHY ("show me a happy dog"). Each Facet has its own rating (G, PG, PG-13, R) or none.
- **GIF faces**: a persona's face can be animated GIFs, one or more per state and mood, uploaded in Studio. The board plays them too.
- When someone new comes in, the face shows their picture while it asks who they are. One picture with several people in it is sorted out face by face.

**Seeing**
- **Look**: with a vision chat model, personas can look through this computer's webcam when you ask "what am I holding?". The house's cameras live on the tool server, so every Facet can use them, and the board passes their pictures to the model too.
- **Always On**: the webcam notices people coming in, even while the face sleeps. It wakes and greets them by name, and goes back to sleep when the room has been empty for a while.
- **Rooms**: give each Facet a room (on the Devices page). Only the Facets in the room where someone arrives respond, and just one of them greets. Home Assistant motion sensors can mark a room as occupied too.
- **Share Camera**: other Facets can look through this computer's camera.

**People**
- **People page** (Settings → Admin): the faces and voices the Facets know. Name them, check their pictures, and fix a wrong one. Add someone with *Take picture*, *Upload* or *Record voice*: it says "That's Sam" when it already knows them, and asks for a name when it doesn't.
- **Who's speaking**: the Facets recognize voices. The persona knows who is talking to it, and what it learns is remembered about that person.
- **Memories about each person**, listed and edited on the People page.

**Devices**
- **Devices page** (Settings → Admin): every Facet, this computer included, with its own settings: name, room and home, sound and display, which GIFs it shows, and for a board its PIN, firmware, Wi-Fi and microSD card.
- **Send personas** is there now: pick the board and tick the personas it should have (kept for each board). Studio's *Send to device* opens it.

**The house**
- **Facets talk to each other**: "tell Ada dinner's ready" has the Facet in the kitchen say it. Messages wait for a sleeping Facet, and urgent ones wake it. Home Assistant can make them announce things (the doorbell, the washer). Reminders can be set for a room.
- **Integrations page** (Settings → Admin): this computer's camera, the house's cameras, and Home Assistant's cameras and motion sensors.

**Smaller things**
- Settings now starts with *Admin* (Persona Studio, People, Integrations, Devices), and those pages open over the face, so its camera and listening keep running. The persona knows where it is.
- The app starts asleep instead of on a *Power on* screen, and the window opens where it was closed.
- Someone not seen for half an hour is greeted again, even when the room never emptied.
- Personas no longer read stage directions aloud ("HAPPY, UPBEAT: …").
- Eyes-follow is gone: the camera isn't where the face is on screen, so the eyes looked off.

Cameras, rooms, people, voices and memory need an MCP tool server that offers them; see [Tools](docs/tools.md) and [What we run locally](docs/stack.md). Without one, everything else works as before. The board updates over Wi-Fi from the Devices page.
