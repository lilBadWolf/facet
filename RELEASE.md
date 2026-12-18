# Facet 0.1.3

- **Sleeping faces**: asleep, the persona dozes off instead of showing a banner: eyes shut, slow deep breaths, z's drifting up, on a dimmed screen. In the app and on the board.
- **"Go to sleep"**: say "Go to sleep" or "Sleep now" (just that, maybe with *please* or the persona's name) and it goes to sleep without a reply.
- **Bedtime**: in quiet hours, when an idle line would be due, the persona goes to sleep instead. Wake it and it answers as usual, then dozes off again later.
- **Name your boards**: give each Facet a name in the Persona Studio's *Send to device* dialog. Studio remembers every board you've used and lists them by name, Home Assistant shows the name, and the board shows it under its boot bar. A board named *Kitchen* answers at `kitchen-facet.local`; an unnamed one stays *Facet* at `facet.local`.
- **BOOT button**: on the 2.16" board, tap it for the next persona and hold it to talk.
- **Volume and brightness**: sliders in *Send to device*; the board keeps them.
- **Firmware version**: *Send to device* shows which firmware the board runs and says when the app carries a newer one.
- **Progress on the board**: while you send personas, its screen shows *RECEIVING* with a progress bar.

**Flash the board again** from the app's flasher to get all of this there (leave *erase* unticked to keep its Wi-Fi, name and settings).
