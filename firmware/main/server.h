#pragma once
#include "esp_err.h"

// The device's little HTTP API on port 80, for Studio's "Send to device" (LAN only):
//   GET  /api/info              {"device":"facet","personas":[...],"used":n,"total":n}
//   POST /api/wipe              delete the sent pack, voices and faces (back to the built-in pack)
//   PUT  /api/files/<path>      write one file under /storage (pack.json, voices/…, faces/…)
//   POST /api/restart           reboot, to load what was sent
esp_err_t server_start(void);
