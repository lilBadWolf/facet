"""A SenseBot plugged into this computer by USB: its readings as they come (firmware-sensebot/main/
usb.c). It streams only while asked, so this asks every 5 seconds: every second while its GPS
pulse is there to set the clock by (pulseclock.py). It also says MINE: these are this Pi's own sensors
now, so the SenseBot turns its Wi-Fi and Bluetooth off; pieye announces them and tells who comes and
goes. FREE gives it its radios back, for a while (free()): its page, its settings, an update.

    @<what> <uptime ms> <json> *<crc>        crc: CRC-16/CCITT-FALSE from @ to the }

Every ESP32 with its own USB port looks alike from here, so each is asked in turn and the first
that answers is used; one that doesn't is left alone for a minute (it may be being flashed).
"""
import binascii
import glob
import json
import logging
import os
import re
import select
import termios
import threading
import time
import tty

from pulseclock import PulseClock

log = logging.getLogger("senseusb")
PORTS = "/dev/serial/by-id/usb-Espressif_USB_JTAG_serial_debug_unit_*"
LINE = re.compile(rb"^(@(\w+) (\d+) (\{.*\})) \*([0-9a-f]{4})\s*$")
FRESH = {"radar": 3, "distance": 3, "climate": 30, "gps": 10, "info": 20, "pps": 30}      # seconds a reading counts


def parse(line):
    """(what, uptime ms, reading), or None for a log line or a damaged one."""
    m = LINE.match(line)
    if not m or binascii.crc_hqx(m[1], 0xFFFF) != int(m[5], 16):
        return None
    try:
        return m[2].decode(), int(m[3]), json.loads(m[4])
    except ValueError:
        return None


class SenseUsb:
    def __init__(self, ports=PORTS, retry=60):
        self.ports, self.retry = ports, retry
        self.last = {}                       # what -> (when it came, uptime ms, reading)
        self.port, self.damaged = "", 0
        self.on_change = lambda: None
        self.clock = PulseClock()
        self.free_until = 0.0
        self._sig = None                     # what the network is told about it
        self.left = {}                       # port -> when it may be asked again
        threading.Thread(target=self._run, daemon=True, name="senseusb").start()

    def get(self, what):
        """The latest reading, or None when there's none lately."""
        at, _, r = self.last.get(what, (0, 0, None))
        return r if r is not None and time.monotonic() - at < FRESH.get(what, 5) else None

    def free(self, minutes):
        """Its Wi-Fi on for so many minutes (0: off again)."""
        self.free_until = time.monotonic() + minutes * 60

    @property
    def free_s(self):
        return max(0, round(self.free_until - time.monotonic()))

    def _run(self):
        while True:
            for port in sorted(glob.glob(self.ports)):
                if time.monotonic() < self.left.get(port, 0):
                    continue
                try:
                    if not self._read(port):
                        self.left[port] = time.monotonic() + self.retry
                except OSError as e:
                    log.info("%s: %s", port, e)
                if self.port:
                    log.info("SenseBot gone from USB")
                    self.port, self.last, self._sig, self.free_until = "", {}, None, 0.0
                    self.on_change()
            time.sleep(2)

    def _read(self, port):
        """Reads until it goes quiet or away. False when it never answered: not a SenseBot."""
        fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            tty.setraw(fd)
            a = termios.tcgetattr(fd)
            a[2] = (a[2] | termios.CLOCAL) & ~termios.HUPCL      # leave its control lines alone: they can reset it
            termios.tcsetattr(fd, termios.TCSANOW, a)
            buf, asked, heard = b"", 0.0, time.monotonic()
            self.clock.reset()
            while time.monotonic() - heard < 12:
                if time.monotonic() - asked > (1 if self.get("pps") else 5):
                    asked = time.monotonic()
                    self.clock.ask(asked)
                    try:
                        os.write(fd, b"SENSE\n" + (b"FREE\n" if self.free_s else b"MINE\n"))
                    except BlockingIOError:
                        pass
                if not select.select([fd], [], [], 1)[0]:
                    continue
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                came = time.monotonic()
                buf += chunk
                *lines, buf = buf.split(b"\n")
                buf = buf[-16384:]
                for line in lines:
                    got = parse(line)
                    if got:
                        heard = time.monotonic()
                        self.last[got[0]] = (heard, got[1], got[2])
                        if got[0] == "tick":
                            self.clock.tick(came, got[2])
                        elif got[0] == "pps":
                            self.clock.pulse(got[2])
                        if got[0] == "info" and self.port != port:
                            self.port = port
                            log.info("%s on USB", got[2].get("name", "a SenseBot"))
                        if self.port == port:
                            sig = (bool((self.get("info") or {}).get("ip")), *(w in self.last for w in ("radar", "distance", "climate", "gps")))
                            if sig != self._sig:
                                self._sig = sig
                                self.on_change()
                    elif line.startswith(b"@"):
                        self.damaged += 1
            return bool(self.port)
        finally:
            os.close(fd)


class RadarWatch:
    """Who comes and goes, by the radar on the USB cable and the tracker on the pins: what a SenseBot
    on Wi-Fi tells the tool server itself (report.c), for the face on this Pi alone."""

    def __init__(self, tell):
        self.tell, self.on, self.seen, self.here_at = tell, None, 0.0, 0.0

    def step(self, now, info, radar):
        if not info or info.get("ip") or not info.get("report", True):
            self.on = None                               # it tells them itself, or nobody does
            return
        if not radar or not radar.get("ok"):
            return
        if self.on is None:                              # taking over: what it has told already stands
            self.on, self.seen, self.here_at = bool(info.get("occupied")), now, now
        if radar.get("present"):
            self.seen = now
            if not self.on or now - self.here_at > 60:
                event, self.on, self.here_at = "here" if self.on else "arrived", True, now
                self.tell(event)
        elif self.on and now - self.seen > info.get("quiet_min", 5) * 60:
            self.on = False
            self.tell("empty")
