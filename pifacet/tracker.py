"""An LD2450 radar on the Pi's own pins: where up to three people are, ten times a second.

Its TX goes to GPIO13 and its RX to GPIO12 (/dev/ttyAMA4, dtoverlay=uart4-pi5), at 256000 baud.
A report is 30 bytes: AA FF 03 00, three people of 8 bytes, 55 CC. Each person is x, y (mm),
speed (cm/s, + going away) and a distance step, 16 bits little-endian; the top bit set means
positive (not two's complement). Its x grows to its left with the lettering upright, so it's turned
round here: x_cm grows to the radar's right, looking out. All zeros: nobody in that place. The firmware's radar.c reads the
same radar on a SenseBot.
"""
import logging
import math
import os
import struct
import threading
import time

import serial

log = logging.getLogger("tracker")
PORT = "/dev/ttyAMA4"
HEAD, TAIL, SIZE = b"\xaa\xff\x03\x00", b"\x55\xcc", 30
# enable configuration, track several people (not one), end configuration
SEVERAL = [bytes.fromhex(h) for h in ("fdfcfbfa0400ff00010004030201", "fdfcfbfa0200900004030201", "fdfcfbfa0200fe0004030201")]


def signed(v):
    return v & 0x7FFF if v & 0x8000 else -v


def people(frame):
    """Who's in one report: [{"id" (1-3), "x_cm", "y_cm", "cm", "speed_cms"}]."""
    out = []
    for i in range(3):
        x, y, v = (signed(n) for n in struct.unpack_from("<3H", frame, 4 + 8 * i))
        if x or y:
            out.append({"id": i + 1, "x_cm": round(-x / 10), "y_cm": round(y / 10), "cm": round(math.hypot(x, y) / 10), "speed_cms": v})
    return out


def split(buf):
    """(the whole reports in buf, what's left over)."""
    out = []
    while True:
        i = buf.find(HEAD)
        if i < 0:
            return out, buf[-3:]
        if len(buf) < i + SIZE:
            return out, buf[i:]
        if buf[i + SIZE - 2:i + SIZE] == TAIL:
            out.append(buf[i:i + SIZE])
            buf = buf[i + SIZE:]
        else:
            buf = buf[i + 1:]


def merged(usb, own):
    """One radar reading from the SenseBot's on USB and the tracker's: either can say someone's
    there. The SenseBot's LD2410C notices people sitting still, which the tracker loses."""
    if not own:
        return usb
    if not usb:
        return own
    if not usb.get("ok") or (own["present"] and not usb.get("present")):
        return {**usb, **own}
    return {**usb, "tracker": own["tracker"]}


class Tracker:
    def __init__(self, port=PORT, wait=10):
        self.port, self.wait = port, wait
        self.at, self.frames, self.who = 0.0, 0, []
        self.on_change = lambda: None
        threading.Thread(target=self._run, daemon=True, name="tracker").start()

    @property
    def ok(self):
        return bool(self.at) and time.monotonic() - self.at < 3

    def json(self):
        """The same shape as /api/radar on a SenseBot, or None when no radar has ever answered."""
        if not self.at:
            return None
        ok = self.ok
        who = self.who if ok else []
        move, still = [p["cm"] for p in who if p["speed_cms"]], [p["cm"] for p in who if not p["speed_cms"]]
        r = {"ok": ok, "present": bool(who), "tracker": {"ok": ok, "frames": self.frames, "people": who}}
        if ok:
            r["state"] = " and ".join([n for n, l in (("moving", move), ("still", still)) if l]) or "nobody"
        if move:
            r["move_cm"] = min(move)
        if still:
            r["still_cm"] = min(still)
        if who:
            r["detect_cm"] = min(move + still)
        return r

    def _run(self):
        while True:
            if os.path.exists(self.port):
                try:
                    self._read()
                except (OSError, serial.SerialException) as e:
                    log.warning("%s: %s", self.port, e)
            time.sleep(self.wait)

    def _read(self):
        with serial.Serial(self.port, 256000, timeout=0.5) as s:
            buf, was = b"", False
            while True:
                got, buf = split(buf + s.read(max(1, s.in_waiting)))
                if got:
                    self.who, self.at = people(got[-1]), time.monotonic()
                    self.frames += len(got)
                if self.ok != was:
                    was = self.ok
                    if was:
                        for c in SEVERAL:
                            s.write(c)
                            time.sleep(0.1)
                    log.info("LD2450 %s", "reporting" if was else "went quiet")
                    self.on_change()
