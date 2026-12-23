#!/bin/bash
# piFacet: finds the speakers. Lists the USB sound devices, every output PipeWire sees and which one
# is the default; with "test", says a beep through the default output.
#   bash ~/pifacet/speakers.sh [test]
set -uo pipefail
echo "USB sound devices:"
found=0
for c in /proc/asound/card*; do
  [ -e "$c/usbid" ] || continue
  found=1
  n=${c##*card}
  echo "  card $n, USB id $(cat "$c/usbid"): $(sed -n "s/^ *$n \[.*\]: //p" /proc/asound/cards)"
done
((found)) || echo "  none (cheap 'USB' speakers may take only power from USB and sound from a 3.5 mm plug, which the Pi 5 doesn't have)"
echo
echo "Outputs (* = default):"
wpctl status 2>/dev/null | sed -n '/^Audio/,/^Video/p' | sed -n '/Sinks:/,/Sources:/p' | sed '1d;$d'
echo
def=$(wpctl inspect @DEFAULT_AUDIO_SINK@ 2>/dev/null | sed -n 's/.*node.description = "\(.*\)"/\1/p' | head -1)
echo "Default: ${def:-none} $(wpctl get-volume @DEFAULT_AUDIO_SINK@ 2>/dev/null)"
if [ "${1:-}" = "test" ]; then
  f=/usr/share/sounds/alsa/Front_Center.wav
  if [ -f "$f" ]; then pw-play "$f"; else
    python3 -c "
import math,struct,sys,wave
w=wave.open('/tmp/beep.wav','wb');w.setparams((1,2,48000,0,'NONE',''))
w.writeframes(b''.join(struct.pack('<h',int(8000*math.sin(2*math.pi*660*i/48000))) for i in range(24000)))"
    pw-play /tmp/beep.wav
  fi
fi
