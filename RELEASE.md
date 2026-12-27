# Facet 0.1.9

> **⚠️ The 3D models aren't ready to print.** The robot, little robot and EyeBot body designs in `printables/` are still in pre-planning. None of them has been printed, built or test-fitted, and some sizes were read off photos. They're there to look at, and they will change. **Print at your own risk.**

**A tool server you can download**
- **[facet-mcp](https://github.com/lilBadWolf/facet-mcp/releases/latest)** is what lets personas remember, see the room, know who's in it, play music and look things up. It installs with one script on a Raspberry Pi or a Linux machine, and it has a dashboard that says what's working. [How to set it up](https://github.com/lilBadWolf/facet/blob/main/docs/setup.md#tool-server-optional). Facet still works without it.
- The new features marked ◆ below need it.

**Music ◆**
- Ask for an artist, a song, a folder or just *"play some music"*. The persona is the radio host: it introduces songs and says what's next. It plays your own files, in the app, a browser and on piFacet. The boards don't play music yet.
- Tap the face to talk over the music. *"Next song"*, *"pause"*, *"turn it down"* and *"stop the music"* work at once.

**Memories of their own ◆**
- Each persona keeps a diary of your conversations and what you tell it in confidence, and the others don't know it. It belongs to the persona, whichever device it's on. On the app, a browser and piFacet; the boards don't write a diary or keep secrets yet.
- Read, change, pin, add or delete any memory on the **People** page.

**Facets in the same room ◆**
- They know when another one is talking and what it said, and they take turns.
- When nobody's talking to them, they sometimes make small talk with each other. You can turn it off on the **Devices** page.

**Seeing people ◆**
- Someone who comes in alone is no longer greeted as if people who left were still there.
- **Not a face** on the People page: mark a picture on the wall or a lamp that gets taken for a face, and it's ignored from then on.

**Everything else**
- Answers start sooner: speech plays while it's still being made, when the model server can stream it.
- The persona picker hides when there's only one persona to pick.

Facet boards, EyeBots and SenseBots update over Wi-Fi from the Devices page.
