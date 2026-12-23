# Facet 0.1.7

**SenseBot sensor stations**
- **New: SenseBot firmware for the ESP32-C3 Super Mini**, with any of a DHT22 (temperature and humidity), a VL53L1X laser rangefinder, an LD2410C radar and an ATGM336H GPS. Flash it from the flasher page (*Install SenseBot firmware*) and give it your Wi-Fi over USB. How to wire it: [wiring](docs/wiring.md).
- It notices people with its radar and tells the Facet it belongs to, so that Facet greets them. A SenseBot can belong to an EyeBot instead: one case with a Facet board, an EyeBot and a SenseBot works as one (the SenseBot notices, the EyeBot sees who, the Facet greets them).
- **Dashboard** at its address: a radar scope, gate energy, a range-over-time waterfall, the laser's distance, climate with 3 hours of history, the GPS sky and signal, a GPS-locked clock, and the town it's in.
- It also shows its Facet board's own sensors: tilt, power, the microphone's level and how fast it's turning.
- With no Wi-Fi it sends presence straight to its board over ESP-NOW. It updates over Wi-Fi.

**Facet boards**
- **The face turns with the board.** Stand it on any edge and the face turns to stay upright, and taps follow. Set a fixed turn instead in `/api/device` (`rotation`: `auto`, 0, 90, 180 or 270).
- `GET /api/sensors`: the board's tilt, power (USB or battery, voltages, temperature) and microphone level.
- Its town comes from the tool server first (a GPS's, exact), then from the internet connection.

**EyeBot cameras**
- Each one can belong to a Facet, and updates over Wi-Fi.

**The app**
- **Devices** has tabs: Facets, EyeBots and SenseBots, each with its dashboard a click away, and a button to the Flasher. The app finds them on your Wi-Fi.
- A boot animation while the face loads.
- Device dashboards' cards fold and move, and the browser remembers both (**Reset layout** puts them back). Folded, a card still shows what it says now, on one line.

**Tool server** (if you run one that offers them)
- `GET /town`: the town at a point, answered offline from GeoNames' list of places when it's installed, else looked up online. `GET /sensors` and the `room_sensors` tool read every SenseBot.

Facet boards update over Wi-Fi from the Devices page; EyeBots and SenseBots over Wi-Fi too.
