"""python tests/test_pulseclock.py (or pytest), on Linux: the SenseBot's GPS pulse told to a pretend chrony."""
import os
import pathlib
import random
import socket
import sys
import tempfile
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet")]
import pulseclock  # noqa: E402

UTC0 = 1_798_000_000


class World:
    """True time t. This computer's clock is `behind`; the SenseBot's counter started 100 s ago and drifts by ppm."""

    def __init__(self, path, behind=0.0123, ppm=15, slow=0.0):
        self.t, self.behind, self.ppm, self.slow, self.rnd = 0.0, behind, ppm, slow, random.Random(4)
        self.c = pulseclock.PulseClock(path, mono=lambda: 5000 + self.t, real=lambda: UTC0 + self.t - self.behind)
        self.asked, self.got, self.second = 0, [], 0

    def us(self, t):
        return int((100 + t * (1 + self.ppm / 1e6)) * 1e6)

    def lag(self):                      # mostly quick, now and then held up
        return 0.0002 + self.slow + (self.rnd.random() * 0.03 if self.rnd.random() < 0.5 else self.rnd.random() * 0.0002)

    def run(self, seconds, utc_wrong=0, glitch=None):
        first, self.second = self.second, self.second + seconds
        for k in range(first * 10, (first + seconds) * 10):
            t = k / 10
            if k % 10 == 0:
                self.t = t
                self.c.ask(5000 + t)
                self.asked = self.us(t + self.lag())
            if k % 2 == 1:
                came = t + self.lag()
                self.t = came
                self.c.tick(5000 + came, {"us": self.us(t), "asked_us": self.asked})
            if k % 10 == 4:             # the pulse at the second, told 0.4 s later
                s = int(t)
                self.t = t + 0.01
                time.sleep(0.001)
                self.got.append(self.c.pulse({"at_us": self.us(s) + (glitch if glitch and s == first + seconds - 1 else 0), "utc": UTC0 + s + utc_wrong}))


def chrony(d):
    """Takes the samples as chrony would; the list they land in."""
    s, got = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM), []
    s.bind(d + "/s")

    def take():
        while True:
            got.append(s.recv(200))
    threading.Thread(target=take, daemon=True).start()
    return got


def test_the_offset_is_right():
    with tempfile.TemporaryDirectory() as d:
        s = chrony(d)
        for behind in (0.0123, -0.4, 3.5):
            w = World(d + "/s", behind)
            w.run(40)
            assert not any(w.got[:2]) and all(w.got[12:]), "quiet until it's sure, then every second"
            assert abs(w.c.offset - behind) < 0.0004 and w.c.error < 0.0006, (behind, w.c.offset, w.c.error)
            time.sleep(0.2)
            sec, usec, off, pulse, leap, _, magic = pulseclock.SAMPLE.unpack(s[-1])
            assert len(s[-1]) == 40 and len(s) == sum(w.got) and magic == 0x534F434B and pulse == 0 and leap == 0
            assert abs(off - behind) < 0.0004 and abs(sec + usec / 1e6 + off - round(sec + usec / 1e6 + off)) < 1e-5
            s.clear()


def test_says_nothing_when_unsure():
    with tempfile.TemporaryDirectory() as d:
        chrony(d)
        w = World(d + "/s", slow=0.004)              # a cable that's always slow: it can't tell the directions apart
        w.run(30)
        assert not any(w.got)
        w = World(d + "/s")
        w.run(30, glitch=2000)                       # a pulse 2 ms off the last
        assert w.got[-2] and not w.got[-1]
        w = World(d + "/nobody")
        w.run(30)
        assert not any(w.got) and w.c.told_at is None


def test_a_restart_starts_over():
    with tempfile.TemporaryDirectory() as d:
        chrony(d)
        w = World(d + "/s")
        w.run(30)
        w.us = lambda t: int((t - 29) * 1e6)         # its counter began again
        n = len(w.got)
        w.run(30)
        assert not any(w.got[n:n + 2]) and all(w.got[n + 14:]) and abs(w.c.offset - 0.0123) < 0.0004


if __name__ == "__main__":
    for n, f in list(globals().items()):
        if n.startswith("test_"):
            f()
            print("ok", n, flush=True)
