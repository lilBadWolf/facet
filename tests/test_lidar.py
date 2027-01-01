"""python tests/test_lidar.py (or pytest), on Linux: the LD19 reader."""
import os
import pathlib
import struct
import sys
import tempfile
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet")]

# The example packet in the maker's manual.
MANUAL = bytes.fromhex("542c6808ab7ee000e4dc00e2d900e5d500e3d300e4d000e9cd00e4ca00e2c700e9c500e5c200e5c000e5be823a1a50")


def packet(first, mm, strength=200, step=80):
    from lidar import crc8
    b = b"\x54\x2c" + struct.pack("<HH", 3600, first % 36000) + struct.pack("<HB", mm, strength) * 12 + struct.pack("<HH", (first + 11 * step) % 36000, 0)
    return b + bytes([crc8(b)])


def test_the_manuals_packet():
    from lidar import points, split
    assert split(MANUAL) == ([MANUAL], b"", 0)
    speed, pts = points(MANUAL)
    assert round(speed, 2) == 5.98 and pts[0] == (324.27, 224, 228) and pts[11][1:] == (192, 229) and abs(pts[11][0] - 334.7) < 0.01


def test_split_survives_damage():
    from lidar import split
    a, b = packet(0, 1000), packet(960, 1000)
    hurt = a[:20] + b"\xff" + a[21:]
    assert split(b"\x01\x54" + a + b[:9]) == ([a], b[:9], 0)
    assert split(hurt + b) == ([b], b"", 1)
    got, left, _ = split(a[:30])
    assert split(left + a[30:] + b)[0] == [a, b]


def test_angles_cross_the_front():
    from lidar import points
    degs = [round(p[0], 1) for p in points(packet(35600, 500))[1]]
    assert degs[:6] == [356.0, 356.8, 357.6, 358.4, 359.2, 0.0] and degs[11] == 4.8


def turns(n, mm=lambda deg: 2000):
    return b"".join(packet(a, mm(a // 100 % 360)) for a in range(0, 36000 * n, 960))


def test_whole_turns_only():
    from lidar import Turn, points, split
    t, done = Turn(), []
    for p in split(turns(3)[47 * 30:])[0]:                 # first heard most of the way round
        done += [d for d in (t.add(*pt) for pt in points(p)[1]) if d]
    assert done == [[2000] * 360] * 2                       # not the piece it began in


def test_nearest_and_weak():
    from lidar import Turn
    t = Turn()
    for mm, s in ((900, 200), (700, 200), (300, 5), (0, 200)):
        t.add(10.4, mm, s)
    assert t.mm[10] == 700


def run(feed, seconds):
    """A Lidar on a made-up port that's fed by feed(write)."""
    import pty
    from lidar import Lidar
    a, b = pty.openpty()                                    # its defaults echo, as a real port's do
    d = tempfile.mkdtemp()
    os.symlink(os.ttyname(b), d + "/CP210x")
    l = Lidar(d + "/*CP210*", wait=0.2)
    threading.Thread(target=feed, args=(lambda x: os.write(a, x),), daemon=True).start()
    time.sleep(seconds)
    return l


def test_reads_a_port():
    def feed(write):
        while True:
            for i in range(0, len(t), 470):
                write(t[i:i + 470])
                time.sleep(0.02)
    t = turns(1, lambda deg: 800 if 90 <= deg < 100 else 3000)
    l = run(feed, 2)
    j = l.json()
    assert j["ok"] and j["turns_s"] == 10 and j["nearest_mm"] == 800 and j["nearest_deg"] == 96 and len(j["mm"]) == 360
    assert j["damaged"] <= 1


def test_something_else_is_left_alone():
    l = run(lambda write: [write(b"hello\n") or time.sleep(0.2) for _ in range(40)], 6)
    assert l.json() is None and len(l.not_it) == 1


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
