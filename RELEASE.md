# Facet 0.1.4

- **Updates over Wi-Fi**: when the app carries newer firmware, *Send to device* has an **Update over Wi-Fi** button. The board shows *UPDATING*, restarts into the new firmware and keeps everything. If the new one doesn't come up properly, it goes back to the old one.
- **Device PIN**: set one in *Send to device* so nobody else on your network can change the board. Studio remembers it for each board. Forgot it? Hold BOOT and the side button together for 5 seconds.
- **Fade between personas**: *Persona change* can be *Swipe* or *Fade*. Fade dims to dark and brings the new persona up, at the pace of the sleep breathing; power up and waking fade up too. It's in the app's Settings for the face on the computer, and in *Send to device* for the board.
- **BOOT listens hands-free**: hold BOOT a moment and let go; the persona listens until you go quiet, however long you talk (up to about half a minute). Press BOOT again to cancel. Tapping it still goes to the next persona.
- **Sleeping in the app**: asleep, the app shows the sleeping persona instead of the Power on screen. Tap the face, *Talk* or Space to wake it.
- **Breathing light**: asleep, the board's screen dims further and its light rises and falls with each breath.
- **Morning wake**: put to sleep by quiet hours, the persona wakes and greets you when they end.
- **Faster bedtime**: in quiet hours the wait before it dozes off is halved.

**Flash the board by USB once** from the app's flasher to get this firmware there; after that it updates over Wi-Fi. From this version the flasher keeps the board's Wi-Fi, name and settings when *erase* is left unticked. (The notes for 0.1.2 and 0.1.3 said that too, but their flasher wrote one image over the settings, so a board flashed with them had to be set up again.)
