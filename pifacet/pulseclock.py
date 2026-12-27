"""A SenseBot's GPS pulse as this computer's clock (chrony, by its SOCK refclock).

The pulse goes into the SenseBot, which stamps it with its own microsecond counter and says which
second it was. Two kinds of line tie that counter to this computer's clock:

    @tick  {"us", "asked_us"}      sent 5 times a second: when it left, and when it last got "SENSE"
    @pps   {"at_us", "utc"}        once a second with a fix: when the pulse came, and its second

A tick can't have come before it left, and a SENSE can't have arrived before it was sent. So each tick
puts an upper limit on the difference between the clocks and each SENSE a lower one; the tightest of
the last few seconds are taken, and the middle between them is the difference, give or take half
the gap. When that's more than MAX_ERR nothing is said: chrony goes on with the internet.

chrony's side, in /etc/chrony/conf.d/ (it makes the socket):
    refclock SOCK /run/chrony.sensebot.sock refid GPS poll 4 precision 1e-4 delay 0.001 prefer
"""
import socket
import struct
import time

SOCK = "/run/chrony.sensebot.sock"
WINDOW, MAX_ERR = 10.0, 0.001        # seconds
SAMPLE = struct.Struct("@lldiiii")   # chrony's struct sock_sample
MAGIC = 0x534F434B


class PulseClock:
    def __init__(self, path=SOCK, mono=time.monotonic, real=time.time):
        self.path, self.mono, self.real = path, mono, real
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.sock.setblocking(False)
        self.told_at = self.error = None      # the last pulse passed on, and how sure it was (s)
        self.offset = None                    # how far this computer's clock was behind it (s)
        self.reset()

    def reset(self):
        self.upper, self.lower = [], []       # (when, difference in s)
        self.last_us, self.last_ask, self.last_pulse, self.asks = 0, 0, None, []

    def ask(self, at):
        """SENSE is about to be sent."""
        self.asks = [*self.asks, at][-20:]

    def tick(self, came, r):
        us, asked = r["us"], r.get("asked_us", 0)
        if us < self.last_us:                 # it restarted
            asks = self.asks
            self.reset()
            self.asks = asks
        self.last_us = us
        self.upper.append((came, came - us / 1e6))
        if asked and asked != self.last_ask:
            self.last_ask = asked
            # which SENSE that was: the latest one sent before it can have arrived
            latest = min(d for _, d in self.upper) + asked / 1e6
            sent = [a for a in self.asks if a <= latest]
            if sent:
                self.lower.append((came, sent[-1] - asked / 1e6))
        for q in (self.upper, self.lower):
            while q and came - q[0][0] > WINDOW:
                q.pop(0)

    def difference(self):
        """(this computer's monotonic clock - the SenseBot's counter, give or take), or None."""
        if len(self.upper) < 10 or len(self.lower) < 3:
            return None
        hi, lo = min(d for _, d in self.upper), max(d for _, d in self.lower)
        # The two crystals drift apart a little over the window: that can cross the limits by this much.
        if lo - hi > 0.0005:
            return None
        return (hi + lo) / 2, abs(hi - lo) / 2

    def pulse(self, r):
        """A pulse: told to chrony when it's good. Returns whether it was."""
        at, before = r["at_us"], self.last_pulse
        self.last_pulse = at
        d = self.difference()
        if before is None or abs(at - before - 1e6) > 500 or d is None or d[1] > MAX_ERR:
            return False
        mono, real = self.mono(), self.real()
        when = real - (mono - (at / 1e6 + d[0]))         # what this computer's clock said at the pulse
        if not 0 <= real - when < 3:
            return False
        self.offset, self.error = r["utc"] - when, d[1]
        try:
            self.sock.sendto(SAMPLE.pack(int(when), int(when % 1 * 1e6), self.offset, 0, 0, 0, MAGIC), self.path)
        except OSError:                                  # chrony isn't set up for it, or is restarting
            return False
        self.told_at = mono
        return True
