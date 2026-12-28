# Facet 0.1.11

> **⚠️ The 3D models aren't ready to print.** The robot, little robot and EyeBot body designs in `printables/` are still in pre-planning. None of them has been printed, built or test-fitted, and some sizes were read off photos. They're there to look at, and they will change. **Print at your own risk.**

**EyeBots that hear and speak**
- The EyeBot firmware now also runs on the Waveshare ESP32-S3-CAM, which has a speaker and microphones. It's a camera like the others, and it can also say announcements and play music.
- A Facet, in the app or on a board, can listen and speak through one, so you can talk with it from another room. Choose the EyeBot on the Devices page under *Through an EyeBot*. It answers when you call it by name, while you hold the EyeBot's talk button, or just after it asked you something.
- **Listening is off until you switch it on** from the EyeBot's own dashboard, with its PIN if it has one. The talk button works either way.
- This part is new: we've tested the conversations with recorded speech, but not yet with the board's own microphones.

**A round Facet**
- The same firmware runs on Waveshare's round ESP32-S3-Touch-AMOLED-1.75C. Its face turns smoothly to stay upright at any angle.
- Asleep on battery, it switches itself off after 10 seconds. Hold BOOT to talk.

**Facets that move around**
- A Facet without a steady room can be told "you're in the kitchen now". Facet boards can also work out the room from nearby SenseBots, EyeBots and piFacets over Bluetooth.

**Quicker and steadier**
- Facets chatting with each other answer almost at once. The gap was 4 to 5 seconds.
- Boards start in seconds, and on slow moments the eyelids no longer flutter.
- A board whose face gets stuck restarts itself.
- EyeBot cameras start more reliably, and a stuck picture comes back by itself.

**Good to know**
- An EyeBot you've named is now at `<name>.local`, without `-eyebot` on the end. Update any bookmark or camera app that uses the old address.
- Asking a Facet to use an EyeBot, and finding rooms by Bluetooth, need [facet-mcp](https://github.com/lilBadWolf/facet-mcp/releases/latest) 0.1.2.
- To update a Facet board, use the Devices page. EyeBots and SenseBots need their new firmware for the Bluetooth part.
