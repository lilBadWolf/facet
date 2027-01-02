"""What's going on, from the sensors together: python tests/test_deduce.py"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "pifacet"))
from deduce import World, the  # noqa: E402


def thing(i, name, x, y, w=500, votes=3, **k):
    return {"id": i, "name": "", "guess": name, "settled": votes >= 2, "kind": "furniture", "state": "", "part": 0, "stood": 99, "x": x, "y": y, "w": w,
            "here": True, "moving": False, "pts": [[x - w / 2, y], [x, y], [x + w / 2, y]], **k}


class Scene:
    def __init__(self, *things):
        self.things, self.who, self.present, self.t, self.echo = list(things), [], True, 0.0, False
        self.w = World(lambda: self.who, lambda: {"moved": False, "things": self.things + self.bodies()}, lambda: self.present)

    def bodies(self):
        """Whoever walks, as the lidar has them: a thing on the move, unless it's only an echo."""
        return [] if self.echo else [thing(900 + p["key"], "", p["x"], p["y"], moving=True) for p in self.who if p["moving"]]

    def go(self, seconds, *who):
        """who: (key, name, x, y), or with x and y to walk to."""
        n = round(seconds / 0.5)
        for i in range(1, n + 1):
            self.t += 0.5
            self.who = [{"key": k, "id": k, "name": name, "x": x + (to[0] - x) * i / n if to else x + (i % 3) * 40, "y": y + (to[1] - y) * i / n if to else y, "moving": bool(to)}
                        for k, name, x, y, *to in who]
            self.w.step(self.t)
        return self

    doing = property(lambda s: [(p["name"], p["doing"]) for p in s.w.json(s.t)["now"]])
    lately = property(lambda s: [e["text"] for e in s.w.json(s.t)["lately"]][::-1])


DOOR = lambda state: thing(-5, "door", 0, 3500, 800, kind="door", state=state, pts=[], line=[-400, 3500, 400, 3500])


def test_sits_in_the_chair():
    s = Scene(thing(1, "office chair", 100, 800), thing(2, "chair", 2000, 2000), thing(3, "desk", 100, 300, 1200))
    s.go(3, (1, "Sam", 1500, 1500, 130, 700))
    assert s.doing == [], "walking past isn't sitting"
    s.go(6, (1, "Sam", 130, 700))
    assert s.doing == [("Sam", "sitting in the office chair at the desk")] and s.lately == ["Sam sat down in the office chair"]
    s.things.pop(0)                                          # their body hides the chair from the lidar
    s.go(120)                                                # sits still: the radar loses them
    now = s.w.json(s.t)["now"][0]
    assert now["id"] is None and now["thing"] is None and now["sits"] == "office chair" and 120 < now["since_s"] < 130
    s.go(3, (7, None, 200, 750))                             # stirs, and the radar takes them for somebody new
    assert s.doing == [("Sam", "sitting in the office chair at the desk")] and len(s.lately) == 1
    s.go(3, (7, "Sam", 200, 750, 1800, 2900)).go(12, (7, "Sam", 1800, 2900))
    assert s.doing == [] and s.lately[-1] == "Sam got up from the office chair"


def test_a_seat_that_stood_there():
    s = Scene()
    s.w.room = lambda: {"moved": False, "things": [], "places": [{"name": "chair", "kind": "furniture", "x": 0, "y": 900, "w": 500}]}
    assert s.go(10, (1, "Sam", 100, 1100)).doing == [("Sam", "sitting in the chair")]


def test_the_camera_settles_it():
    import time
    seats = []

    def scene(got, *things):
        s = Scene(*things)
        s.w.look, s.w.seat = lambda: got, lambda *a: seats.append(a[0])
        s.go(5, (1, "Sam", 0, 1000))
        time.sleep(0.05)
        return s.go(3, (1, "Sam", 0, 1000)).doing
    assert scene(("sitting", "office chair")) == [("Sam", "sitting in the office chair")] and seats == ["office chair"]      # the map had no chair
    assert scene(("standing", ""), thing(1, "chair", 0, 1000)) == [("Sam", "by the chair")]
    assert scene(None, thing(1, "chair", 0, 1000)) == [("Sam", "sitting in the chair")]


def test_gone_from_the_seat_without_the_radar_seeing():
    s = Scene(thing(1, "couch", 0, 1500, 1800)).go(8, (1, "Ana", 300, 1400)).go(20)
    assert s.doing == [("Ana", "sitting on the couch")]
    s.present = False
    s.go(25)
    assert s.doing == [] and s.lately[-1] == "Ana got up from the couch"


def test_only_what_is_sure():
    assert Scene(thing(1, "chair", 0, 1000, votes=1)).go(20, (1, "Sam", 0, 1000)).doing == []        # the camera said chair once
    assert Scene(thing(1, "chair", 0, 1000)).go(20, (1, None, 0, 1000)).doing == []                  # may be no person: it never moved
    s = Scene(thing(1, "chair", 0, 1000, moving=True))
    for k in range(20):                                      # never walked, but the radar and the lidar both see them stir
        s.t += 0.5
        s.who = [{"key": 1, "id": 1, "name": None, "x": 0, "y": 1000, "moving": k % 3 == 0}]
        s.w.step(s.t)
    assert s.doing == [("", "sitting in the chair")]
    assert Scene(thing(1, "chair", 0, 1000)).go(20, (1, "Sam", 0, 2000)).doing == []
    assert Scene(thing(1, "jacket", 0, 1000)).go(20, (1, "Sam", 0, 1000)).doing == []
    assert Scene(thing(1, "drum kit", 0, 1000)).go(20, (1, "Sam", 0, 1000)).doing == [("Sam", "at the drum kit")]
    assert [the(n) for n in ("chair", "Bob's chair", "my desk", "the sofa")] == ["the chair", "Bob's chair", "my desk", "the sofa"]


def test_in_and_out_by_the_door():
    s = Scene(DOOR("open")).go(3, (1, None, 0, 3200, 800, 1500))
    assert s.lately == ["someone came in through the door"]
    s.go(1, (1, "Sam", 800, 1500))                           # recognized once inside
    assert s.lately == ["Sam came in through the door"]
    s.go(3, (1, "Sam", 800, 1500, 100, 3300)).go(6)
    assert s.lately[-1] == "Sam went out through the door"
    s.go(30).go(3, (1, "Sam", 0, 3200, 800, 1500))
    assert s.lately[-1] == "Sam came in through the door" and len(s.lately) == 3
    echo = Scene(DOOR("open"), thing(1, "chair", 800, 1500))
    echo.echo = True                                         # the radar has someone walk in, the lidar has nobody
    assert echo.go(3, (1, None, 0, 3200, 800, 1500)).go(10, (1, None, 800, 1500)).lately == [] == echo.doing
    shut = Scene(DOOR("closed")).go(3, (1, None, 0, 3200, 800, 1500))
    assert shut.lately == [], "nobody comes through a closed door"


def test_the_next_one_is_not_who_left():
    left = []
    s = Scene(DOOR("open"), thing(1, "chair", 100, 2600))
    s.w.left = left.append
    s.go(5, (1, "Ana", 800, 1500, 100, 3300)).go(6)
    assert left == [1] and s.lately[-1] == "Ana went out through the door"
    s.go(3, (2, None, 300, 1500, 100, 2600)).go(8, (2, None, 100, 2600))
    assert s.doing == [("", "sitting in the chair")]


def test_nobody_is_in_two_places():
    s = Scene(thing(1, "chair", 0, 1000), thing(2, "couch", 2500, 1000)).go(8, (1, "Sam", 0, 1000)).go(3)
    s.go(8, (2, "Sam", 2500, 1000))                          # a wrong name, or they got there unseen: either way not in both
    assert s.doing == [("Sam", "sitting on the couch")]


def test_doors_and_moved_things():
    s = Scene(DOOR("closed"), thing(1, "chair", 1500, 1500)).go(5)
    s.things[0]["state"] = "open"
    s.go(2)
    assert s.lately == [], "somebody walking by it isn't a door opening"
    s.go(4)
    assert s.lately == ["the door was opened"]
    s.things[1] = thing(1, "chair", 300, 1500, 1400)         # only run together with something beside it
    s.go(3)
    assert len(s.lately) == 1
    s.things[1] = thing(1, "chair", 1500, 1500)
    s.go(3)
    s.things[1] = thing(1, "chair", 300, 1500)
    s.go(3)
    assert "the chair was moved" in s.lately


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
