"""Whose name goes on whom: python tests/test_whois.py"""
import math
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "pifacet"))
from roomeyes import POSE, project  # noqa: E402
from whois import Who, bearing, match  # noqa: E402

LOOK = {**POSE, "yaw": -4.0, "pitch": 28.0}
W, H = 1280, 720


def face(name, x, y):
    """Someone's face in the picture, standing there, their head at the camera's height and a little above."""
    px, py = project((x, y), {**LOOK, "z": -200}, W, H)
    return {"name": name, "box": [px / W - 0.03, py / H - 0.05, 0.06, 0.1]}


def test_which_way_a_face_is():
    for x, y in ((0, 2000), (900, 1500), (-1200, 1800)):
        b = face("", x, y)["box"]
        assert abs(bearing(b[0] + 0.03, b[1] + 0.05, LOOK, W, H) - math.degrees(math.atan2(x, y))) < 0.5
        assert abs(bearing(1 - b[0] - 0.03, b[1] + 0.05, LOOK, W, H, True) - math.degrees(math.atan2(x, y))) < 0.5


def test_each_gets_their_own_name():
    people = {1: (-900, 1800), 2: (800, 2000)}
    assert match([face("Ana", 800, 2000), face("Sam", -900, 1800)], people, LOOK, W, H) == {1: "Sam", 2: "Ana"}
    assert match([face(None, 800, 2000), face("Sam", -900, 1800)], people, LOOK, W, H) == {1: "Sam", 2: None}
    assert match([face("Sam", -900, 1800)], {2: (800, 2000)}, LOOK, W, H) == {}            # the radar hasn't got them


def test_an_echo_does_not_keep_the_name():
    at = [(0, 1500)]
    w = Who(lambda: [{"id": i + 1, "x_cm": x / 10, "y_cm": y / 10} for i, (x, y) in enumerate(at)], lambda: b"jpg", lambda: {"ok": True, "size": (W, H), "mirrored": False},
            lambda: {"pose": LOOK, "aligned": True, "faces": True}, lambda j: [])
    w.step(0)
    w.tracks[1]["name"] = "Sam"
    at[:] = [(300, 500), (-100, 1700)]                       # the echo is nearer to where they were
    w.step(1)
    at[:] = [(300, 500)]
    for s in range(2, 6):
        w.step(s)
    assert [t["name"] for t in w.tracks.values() if t["seen"] == 5] == ["Sam"]


def test_a_name_goes_when_they_do():
    at, speed = [(0, 1500)], [0]
    w = Who(lambda: [{"id": 1, "x_cm": x / 10, "y_cm": y / 10, "speed_cms": speed[0]} for x, y in at], lambda: None, lambda: {"ok": False},
            lambda: {"pose": LOOK, "aligned": True, "faces": True}, lambda j: [])
    now = lambda s: [t["name"] for t in w.tracks.values() if t["seen"] == s]

    def lost(s, how, key=None):
        at[:], speed[0] = [(0, 1500)], how
        w.step(s)
        next(t for t in w.tracks.values() if t["seen"] == s)["name"] = "Ana"
        at[:] = []
        w.step(s + 1)
        if key:
            w.left(max(w.tracks))
    lost(0, 40)                                              # on their feet when the radar lost them
    at[:] = [(0, 1600)]
    w.step(20)
    assert now(20) == [None]
    lost(100, 0)                                             # sat still
    at[:] = [(0, 1600)]
    w.step(200)
    assert now(200) == ["Ana"]
    lost(300, 0, key=True)                                   # seen going out by the door
    at[:] = [(0, 1600)]
    w.step(303)
    assert now(303) == [None]


def test_close_by_the_radar_is_well_off():
    assert match([face("Sam", 450, 550)], {1: (70, 500), 2: (0, 2230)}, LOOK, W, H) == {1: "Sam"}


def test_a_name_stays_with_them():
    at, faces, asked, how = [(0, 1500)], [], [], {"pose": LOOK, "aligned": True, "faces": True}
    radar = lambda: [{"id": i + 1, "x_cm": x / 10, "y_cm": y / 10} for i, (x, y) in enumerate(at)]
    w = Who(radar, lambda: b"jpg", lambda: {"ok": True, "size": (W, H), "mirrored": False}, lambda: how, lambda j: asked.append(1) or list(faces))
    names = lambda: sorted((t["id"], t["name"]) for t in w.tracks.values() if t["name"])
    w.step(0)
    assert names() == [] and len(asked) == 1
    w.step(1)
    assert len(asked) == 1                                   # not all the time
    faces[:] = [face("Sam", 0, 1500)]
    w.step(7)
    assert names() == [(1, "Sam")]
    faces[:] = []
    for s in range(8, 60):                                   # walks off, turned away; another comes in and takes the radar's first place
        at[:] = [(0, 1500 + (s - 8) * 20)] if s < 30 else [(-1500, 1000), (0, 1940)]
        w.step(s)
    assert names() == [(2, "Sam")]
    at[:] = []                                               # sits still: the radar loses them, then has them again
    w.step(60)
    at[:] = [(100, 1900)]
    w.step(500)
    assert names() == [(1, "Sam")]
    at[:] = [(1900, 300)]                                    # elsewhere: somebody else
    w.step(501)
    assert not any(t["name"] for t in w.tracks.values() if t["seen"] == 501)
    at[:] = [(100, 1900)]
    how["faces"] = False
    w.step(502)
    assert names() == []


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
