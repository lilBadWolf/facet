"""An LD19 (or LD06, D300, D500) spinning lidar on a USB port: how far everything is, all the way round,
ten times a second.

Its USB board is a CP210x at 230400 baud; it talks by itself and is never written to. A packet is 47
bytes: 54 2C, speed (degrees/s), first angle (0.01 degree), 12 points of distance (mm) and strength,
last angle, time, CRC-8; numbers are little-endian. Angles grow clockwise seen from above, from its
front mark. A turn is given as 360 distances, one a degree: the nearest thing seen there, 0 for nothing.

The port is opened with echo off in the same breath: Linux echoes what it gets back out by default, and
the lidar never pauses, so anything that waits for the port to go quiet (stty, tty.setraw) hangs.
"""
import glob
import logging
import os
import select
import struct
import termios
import threading
import time
from collections import deque

from roommap import RoomMap, middle

log = logging.getLogger("lidar")
PORTS = "/dev/serial/by-id/*CP210*"
HEAD, SIZE = b"\x54\x2c", 47
WEAK = 15              # a point with less light back than this is a guess


def _table():
    out = []
    for n in range(256):
        for _ in range(8):
            n = ((n << 1) ^ 0x4D) & 0xFF if n & 0x80 else n << 1
        out.append(n)
    return bytes(out)


CRC = _table()


def crc8(b):
    c = 0
    for x in b:
        c = CRC[c ^ x]
    return c


def split(buf):
    """(the good packets in buf, what's left over, how many were damaged)."""
    out, bad = [], 0
    while True:
        i = buf.find(HEAD)
        if i < 0:
            return out, buf[-1:], bad
        if len(buf) < i + SIZE:
            return out, buf[i:], bad
        p = buf[i:i + SIZE]
        if crc8(p[:-1]) == p[-1]:
            out.append(p)
            buf = buf[i + SIZE:]
        else:
            bad += 1
            buf = buf[i + 1:]


def points(packet):
    """(turns a second, [(degrees, mm, strength)] x 12)."""
    speed, first = struct.unpack_from("<HH", packet, 2)
    last, = struct.unpack_from("<H", packet, 42)
    step = (last - first) % 36000 / 11
    return speed / 360, [((first + step * i) / 100 % 360, *struct.unpack_from("<HB", packet, 6 + 3 * i)) for i in range(12)]


class Turn:
    """Gathers points into whole turns."""

    def __init__(self):
        self.mm, self.was, self.count = [0] * 360, None, 0

    def add(self, deg, mm, strength):
        """The turn that just ended, as 360 distances, or None while it's still going round."""
        done = None
        if self.was is not None and deg < self.was - 180:
            if self.count > 200:               # not the piece it was first heard in
                done = self.mm
            self.mm, self.count = [0] * 360, 0
        self.was = deg
        self.count += 1
        if mm and strength >= WEAK:
            i = int(deg) % 360
            if not self.mm[i] or mm < self.mm[i]:
                self.mm[i] = mm
        return done


class Lidar:
    def __init__(self, ports=PORTS, wait=3, keep=None):
        self.ports, self.wait = ports, wait
        self.room, self.recent = RoomMap(keep), deque(maxlen=5)
        self.on_change = lambda: None                 # the first turn: there is a lidar
        self.at, self.mm, self.turns, self.speed, self.damaged = 0.0, [], 0, 0.0, 0
        self.not_it = {}                       # port -> which plugging-in of it turned out to be something else
        threading.Thread(target=self._run, daemon=True, name="lidar").start()

    @property
    def ok(self):
        return bool(self.at) and time.monotonic() - self.at < 2

    def json(self):
        """What /api/lidar answers, or None when no lidar has ever been heard."""
        if not self.at:
            return None
        if not self.ok:
            return {"ok": False, "turns": self.turns}
        mm = self.mm
        r = {"ok": True, "turns": self.turns, "turns_s": round(self.speed, 1), "damaged": self.damaged, "mm": mm}
        seen = [(d, i) for i, d in enumerate(mm) if d]
        if seen:
            r["nearest_mm"], r["nearest_deg"] = min(seen)
        return r

    def _run(self):
        while True:
            for port in sorted(glob.glob(self.ports)):
                try:
                    plugged = os.stat(port).st_ctime_ns
                    if self.not_it.get(port) == plugged:
                        continue
                    if not self._read(port):
                        self.not_it[port] = plugged      # opening a port can restart what's on it: once is enough
                        log.info("%s isn't a lidar", port)
                except (OSError, termios.error) as e:
                    log.warning("%s: %s", port, e)
            time.sleep(self.wait)

    def _read(self, port):
        """Reads until it goes quiet. False when it never sent a good packet: not a lidar."""
        fd = os.open(port, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            a = termios.tcgetattr(fd)
            a[0] = a[1] = a[3] = 0
            a[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
            a[4] = a[5] = termios.B230400
            a[6][termios.VMIN], a[6][termios.VTIME] = 0, 0
            termios.tcsetattr(fd, termios.TCSANOW, a)
            termios.tcflush(fd, termios.TCIFLUSH)
            buf, turn, heard, known = b"", Turn(), time.monotonic(), False
            while time.monotonic() - heard < 5:
                if not select.select([fd], [], [], 1)[0]:
                    continue
                chunk = os.read(fd, 8192)
                if not chunk:
                    break
                got, buf, bad = split(buf + chunk)
                if known:
                    self.damaged += bad
                if got:
                    heard = time.monotonic()
                    if not known:
                        known = True
                        log.info("lidar on %s", port)
                for p in got:
                    self.speed, pts = points(p)
                    for pt in pts:
                        done = turn.add(*pt)
                        if done:
                            new = not self.at
                            self.mm, self.at = done, time.monotonic()
                            if new:
                                self.on_change()
                            self.turns += 1
                            self.recent.append(done)
                            if self.turns % 10 == 0:         # about once a second
                                try:
                                    self.room.step(middle(self.recent), time.monotonic())
                                except Exception:
                                    log.exception("the room map")
                time.sleep(0.02)               # a few packets at a time, not each byte as it comes
            if known:
                log.info("lidar went quiet")
            return known
        finally:
            os.close(fd)
