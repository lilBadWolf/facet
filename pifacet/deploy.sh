#!/bin/bash
# Copies piFacet to a Raspberry Pi and sets it up: the web face (web/, without the firmware images),
# pieye and its dashboard (the EyeBot one), the services. Run from anywhere in the repo:
#   pifacet/deploy.sh admin@pifacet.local          (then it runs install.sh there, asking for sudo)
#   pifacet/deploy.sh admin@pifacet.local --copy   (copy only)
# Its own persona pack: put it at ~/pifacet/pack.json on the Pi; each deploy puts it over web/pack.json.
set -euo pipefail
host=${1:?usage: deploy.sh user@host [--copy]}
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
tar -cz --exclude=web/firmware \
  web \
  -C pifacet pieye.py senseusb.py pulseclock.py gpsclock.sh tracker.py oled.py webserve.py invisible_cursor.py kiosk_watchdog.py \
    pieye.service oled.service pifacet-web.service pifacet-kiosk.service pifacet-watchdog.service install.sh boot \
    51-pifacet-speakers.conf speakers.sh \
  -C "$root/firmware-eyebot/main" dashboard.html |
  ssh "$host" 'mkdir -p ~/pifacet && rm -rf ~/pifacet/web && tar -xz -C ~/pifacet &&
    if [ -f ~/pifacet/pack.json ]; then cp ~/pifacet/pack.json ~/pifacet/web/pack.json; fi'
echo "copied to $host:~/pifacet"
[ "${2:-}" = "--copy" ] && exit 0
ssh -t "$host" 'bash ~/pifacet/install.sh'
