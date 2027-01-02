"""python tests/test_ups.py (or pytest): the UPS's battery."""
import pathlib
import sys

sys.path[:0] = [str(pathlib.Path(__file__).resolve().parents[1] / "pifacet")]
from ups import Ups, decode, percent  # noqa: E402


def test_registers():
    v, a = decode(3075 << 3, 65536 - 218)                    # read on the Pi: 12.30 V, -2.18 mV
    assert round(v, 2) == 12.30 and round(a, 2) == -0.22


def test_percent_rises_with_the_voltage():
    ps = [percent(v / 100) for v in range(850, 1270)]
    assert ps == sorted(ps) and ps[0] == 0 and ps[-1] == 100
    assert 90 <= percent(12.30) <= 97


def test_states_and_the_warning():
    now = [(12.3, -.9)]
    u = Ups(read=lambda: now[0])
    assert u.json(0) is None
    u.step(1)
    assert u.json(1)["state"] == "battery" and not u.json(1)["low"]
    now[0] = (10.5, -.9)
    for t in range(2, 60):
        u.step(t)
    assert u.json(60)["low"]
    now[0] = (10.5, -.08)                                    # plugged in, and only just held: still worth saying
    for t in range(60, 90):
        u.step(t)
    assert u.json(90)["state"] == "held" and u.json(90)["low"]
    now[0] = (10.9, 1.5)
    for t in range(90, 100):
        u.step(t)
    assert u.json(100)["state"] == "charging" and not u.json(100)["low"]
    assert u.json(200) is None                               # its wires came off


def test_a_trickle_is_charging():
    now = [(12.1, .04)]
    u = Ups(read=lambda: now[0])
    for t in range(60):
        now[0] = (12.1, .04 + (.1 if t % 2 else -.1))        # the sensor's own jitter
        u.step(t)
        if t > 20:
            assert u.json(t)["state"] == "charging"
    now[0] = (12.0, -.95)                                    # pulled out: seen within 20 seconds
    for t in range(60, 64):
        u.step(t)
    assert u.json(64)["state"] == "battery"


def test_something_else_at_that_address():
    u = Ups(read=lambda: (0.0, 0.0))
    u.step(1)
    assert u.json(1) is None


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
