#!/bin/bash
# piFacet: sets up a Raspberry Pi (Pi OS Lite, Bookworm or later) as a Facet face on its screen plus
# an EyeBot camera. Run on the Pi from ~/pifacet, where deploy.sh puts this folder and web/.
# Asks for sudo for the system parts. Safe to run again after each deploy.
set -euo pipefail
cd "$(dirname "$0")"
U=$(id -un)
# With SUDO_ASKPASS set (no terminal), sudo asks that program for the password.
sudo() { command sudo ${SUDO_ASKPASS:+-A} "$@"; }

need=()
for p in python3-picamera2 python3-serial python3-simplejpeg python3-aiohttp python3-pil python3-numpy python3-dbus python3-gi i2c-tools cage chromium curl iw pipewire pipewire-pulse wireplumber pipewire-alsa; do
  dpkg -s "$p" >/dev/null 2>&1 || need+=("$p")
done
if ((${#need[@]})); then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${need[@]}"
fi
# The OLED (oled.py): I2C's /dev/i2c-N at every boot (config.txt needs dtparam=i2c_arm=on, and
# dtparam=i2c_arm_baudrate=400000 for smooth animation; the DHT22: dtoverlay=dht11,gpiopin=4).
[ -f /etc/modules-load.d/i2c-dev.conf ] || echo i2c-dev | sudo tee /etc/modules-load.d/i2c-dev.conf >/dev/null

# mDNS: pieye keeps its own avahi service file up to date (name, room, caps).
[ -f /etc/avahi/services/pieye.service ] || sudo install -m 644 /dev/null /etc/avahi/services/pieye.service
sudo chown "$U" /etc/avahi/services/pieye.service

# RTSP on 554 and the dashboard on 80 without root.
if (( $(cat /proc/sys/net/ipv4/ip_unprivileged_port_start) > 80 )); then
  echo "net.ipv4.ip_unprivileged_port_start=80" | sudo tee /etc/sysctl.d/60-pifacet-ports.conf >/dev/null
  sudo /usr/sbin/sysctl -q -p /etc/sysctl.d/60-pifacet-ports.conf
fi

# Sound through PipeWire: a USB microphone plugged in becomes the default by itself, and any USB
# speaker becomes the default output, ahead of HDMI (51-pifacet-speakers.conf); Chromium finds
# them through pipewire-pulse. bash ~/pifacet/speakers.sh [test] shows what it found.
mkdir -p ~/.config/wireplumber/wireplumber.conf.d
if ! cmp -s 51-pifacet-speakers.conf ~/.config/wireplumber/wireplumber.conf.d/51-pifacet-speakers.conf; then
  cp 51-pifacet-speakers.conf ~/.config/wireplumber/wireplumber.conf.d/
  systemctl --user restart wireplumber 2>/dev/null || true
fi
systemctl --user enable --now pipewire pipewire-pulse wireplumber

# The camera, the face's page server and the dashboard (http://<this Pi>/): user services, running without a login.
mkdir -p ~/.config/systemd/user
cp pieye.service oled.service pifacet-web.service ~/models/pistats.service ~/.config/systemd/user/
sudo loginctl enable-linger "$U"
systemctl --user daemon-reload
systemctl --user enable pieye pifacet-web pistats
systemctl --user restart pieye pifacet-web pistats
# The OLED is optional: its program runs only when one answers at 0x3C.
if python3 -c 'import fcntl, os; f = os.open("/dev/i2c-1", os.O_RDWR); fcntl.ioctl(f, 0x0703, 0x3C); os.read(f, 1)' 2>/dev/null; then
  systemctl --user enable oled; systemctl --user restart oled
else
  systemctl --user disable --now oled 2>/dev/null || true
fi

# No cursor on the screen.
python3 invisible_cursor.py ~/.local/share/pifacet-cursor >/dev/null
rm -rf ~/.local/share/icons/invisible   # the first try, under a name cage never loads

# The face on the screen: a system service on tty1.
# The DSI panel's DRM device, whichever port it's on; with none (HDMI only) drop that line.
DSI=$(ls /dev/dri/by-path/*dsi-card 2>/dev/null | head -1)
if [ -n "$DSI" ]; then KEEP="s|DSICARD|$DSI|"; else KEEP="/WLR_DRM_DEVICES=DSICARD/d"; fi
sed -e "s/USER/$U/g" -e "s/HOSTNAME/$(hostname)/" -e "$KEEP" pifacet-kiosk.service | sudo tee /etc/systemd/system/pifacet-kiosk.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable pifacet-kiosk
sudo systemctl restart pifacet-kiosk

# A hung page (a white screen) gets the kiosk restarted.
sed "s/USER/$U/g" pifacet-watchdog.service | sudo tee /etc/systemd/system/pifacet-watchdog.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable pifacet-watchdog
sudo systemctl restart pifacet-watchdog

systemctl --user is-active pieye pifacet-web pistats
systemctl is-active pifacet-kiosk pifacet-watchdog
