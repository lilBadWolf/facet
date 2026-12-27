#!/bin/bash
# Lets a SenseBot's GPS pulse set this Pi's clock (pulseclock.py). Asks for sudo; safe to run again.
#   bash ~/pifacet/gpsclock.sh         on: chrony prefers the pulse, and uses the internet without one
#   bash ~/pifacet/gpsclock.sh off     back to how it was
set -euo pipefail
conf=/etc/chrony/conf.d/sensebot.conf
unit=/etc/systemd/system/chrony.service.d/sensebot.conf
sock=/run/chrony.sensebot.sock
[ -x /usr/sbin/chronyd ] || { echo "chrony isn't installed: sudo apt install chrony"; exit 1; }
if [ "${1:-on}" = off ]; then
  sudo rm -f "$conf" "$unit"
else
  sudo mkdir -p "$(dirname "$unit")"
  sudo tee "$conf" >/dev/null <<C
# The GPS pulse of a SenseBot on the USB cable, passed on by pieye. Set up by pifacet/gpsclock.sh
refclock SOCK $sock refid GPS poll 4 precision 1e-4 delay 0.001 prefer
C
  # chrony makes the socket for root alone: hand it to the user pieye runs as
  sudo tee "$unit" >/dev/null <<C
[Service]
ExecStartPost=+/bin/chown $(id -un) $sock
C
fi
sudo systemctl daemon-reload
sudo systemctl restart chrony
if [ "${1:-on}" = off ]; then echo "Off: the clock is set from the internet."
elif [ -w "$sock" ]; then echo "On: the clock follows the SenseBot's GPS pulse whenever it has one, and the internet otherwise."
else echo "Something's wrong: $sock isn't there for $(id -un)"; exit 1; fi
