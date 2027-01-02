#!/bin/bash
# Copies piFacet to a Raspberry Pi and sets it up: the web face (web/, without the firmware images),
# pieye and its dashboard (the EyeBot one), the Pi's dashboard and offline models' programs (models/,
# to ~/models), the services. Run from anywhere in the repo:
#   pifacet/deploy.sh admin@pifacet.local          (then it runs install.sh there, asking for sudo)
#   pifacet/deploy.sh admin@pifacet.local --copy   (copy only)
# The offline models and the wake word are a step of their own, once: bash ~/models/setup.sh on the Pi.
# Its own persona pack: put it at ~/pifacet/pack.json on the Pi; each deploy puts it over web/pack.json.
set -euo pipefail
host=${1:?usage: deploy.sh user@host [--copy]}
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
tar -cz --exclude=web/firmware --exclude=__pycache__ \
  web \
  -C pifacet pieye.py near.py senseusb.py pulseclock.py gpsclock.sh tracker.py lidar.py roommap.py roomeyes.py whois.py deduce.py ups.py oled.py webserve.py invisible_cursor.py kiosk_watchdog.py \
    pieye.service oled.service pifacet-web.service pifacet-kiosk.service pifacet-watchdog.service install.sh boot \
    51-pifacet-speakers.conf speakers.sh models \
  -C "$root/firmware-eyebot/main" dashboard.html |
  ssh "$host" 'mkdir -p ~/pifacet && rm -rf ~/pifacet/web && tar -xz -C ~/pifacet &&
    mkdir -p ~/models && cp -r ~/pifacet/models/. ~/models/ && rm -r ~/pifacet/models &&
    if [ -f ~/pifacet/pack.json ]; then cp ~/pifacet/pack.json ~/pifacet/web/pack.json; fi'
echo "copied to $host:~/pifacet"
[ "${2:-}" = "--copy" ] && exit 0
ssh -t "$host" 'bash ~/pifacet/install.sh'
