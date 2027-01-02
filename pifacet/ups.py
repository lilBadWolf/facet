"""The UPS under a piFacet: a Waveshare UPS Module 3S (three 18650 cells in series) with its SDA, SCL and GND
on the Pi's pins 3, 5 and 9. Its INA219 (I2C address 0x41) gives the battery's voltage, and the current
over a 0.01 ohm resistor: into the battery is positive, out of it negative. The charge is worked out from
the voltage, so it's about right, a little high while charging. Without a UPS nothing is read.
"""
import os
import threading
import time

LOW = 15                 # percent: say so, like a battery board (firmware/main/pmu.h)
OHMS = 0.01
# volts of one cell under a light load -> percent
CURVE = [(3.00, 0), (3.30, 4), (3.45, 8), (3.55, 14), (3.62, 22), (3.68, 32), (3.73, 42), (3.78, 52),
         (3.85, 62), (3.93, 72), (4.02, 84), (4.10, 95), (4.15, 100)]


def percent(volts):
    """Of the whole pack, from its voltage."""
    v = volts / 3
    if v <= CURVE[0][0]:
        return 0
    for (a, p), (b, q) in zip(CURVE, CURVE[1:]):
        if v <= b:
            return round(p + (q - p) * (v - a) / (b - a))
    return 100


def decode(bus, shunt):
    """The INA219's two registers -> (volts, amps)."""
    return (bus >> 3) * 0.004, (shunt - 65536 if shunt > 32767 else shunt) * 1e-5 / OHMS


class Ups:
    EVERY, STALE = 5, 60

    def __init__(self, bus=1, addr=0x41, read=None):
        self.path, self.addr, self.fd = f"/dev/i2c-{bus}", addr, None
        self.read = read or self._read
        self.volts = self.amps = None
        self.filling = False
        self.at = 0.0

    def _reg(self, n):
        os.write(self.fd, bytes([n]))
        return int.from_bytes(os.read(self.fd, 2), "big")

    def _read(self):
        if self.fd is None:
            import fcntl
            fd = os.open(self.path, os.O_RDWR)
            try:
                fcntl.ioctl(fd, 0x0703, self.addr)           # I2C_SLAVE
            except OSError:
                os.close(fd)
                raise
            self.fd = fd
        return decode(self._reg(2), self._reg(1))

    def step(self, now):
        v, a = self.read()
        if not 6 <= v <= 13.5:                               # not three cells: something else at that address
            return
        fresh = self.volts is None or now - self.at > self.STALE
        self.volts = v if fresh else self.volts + (v - self.volts) * .2     # a busy moment pulls it down: smoothed
        # One reading jumps about 0.1 A either way: averaged over a minute or so, but quick to see a plug
        self.amps = a if fresh else self.amps + (a - self.amps) * (.5 if abs(a - self.amps) > .3 else .08)
        self.filling = self.amps > (-.02 if self.filling else .01)      # doesn't flip back and forth at the balance
        self.at = now

    def json(self, now=None):
        """{"percent", "volts", "amps", "state": charging | battery (not plugged in) | full | held
        (plugged in, the charger just carrying the Pi), "low"}, or None: no UPS."""
        now = time.monotonic() if now is None else now
        if self.volts is None or now - self.at > self.STALE:
            return None
        # This is the battery's own current. A piFacet takes 0.6 to 1 A from it alone, so a small one
        # means the charger is carrying most of that, without much left to charge with.
        p = percent(self.volts)
        state = "charging" if self.filling else "battery" if self.amps < -.3 else "full" if p >= 97 else "held"
        return {"percent": p, "volts": round(self.volts, 2), "amps": round(self.amps, 2), "state": state,
                "low": state != "charging" and p <= LOW}

    def run(self):
        while True:
            try:
                self.step(time.monotonic())
                wait = self.EVERY
            except OSError:                                  # no UPS, or its wires came off
                if self.fd is not None:
                    os.close(self.fd)
                    self.fd = None
                wait = self.EVERY if self.volts is not None else 60
            time.sleep(wait)

    def start(self):
        threading.Thread(target=self.run, name="ups", daemon=True).start()
        return self
