"""python tests/test_roomeyes.py (or pytest): names for the lidar's things from a camera."""
import json
import math
import pathlib
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet"), str(ROOT / "tests")]
import roomeyes  # noqa: E402
from roomeyes import POSE, Eyes, answers, marks, muddled, openings, project, question, sits  # noqa: E402
from roommap import RoomMap  # noqa: E402
from test_roommap import box, scan, watch  # noqa: E402

LOOKING = {**POSE, "fov": 100}


def test_where_things_are_in_the_picture():
    near = lambda a, b: math.dist(a, b) < 1
    assert near(project((0, 2000), LOOKING, 1280, 720), (640, 360))
    assert project((0, -2000), LOOKING, 1280, 720) is None
    assert project((500, 2000), LOOKING, 1280, 720)[0] > 640 > project((500, 2000), LOOKING, 1280, 720, True)[0]
    assert near(project((2000, 0), {**LOOKING, "yaw": 90}, 1280, 720), (640, 360))          # turned right: what's right is ahead
    assert project((0, 2000), {**LOOKING, "pitch": 20}, 1280, 720)[1] > 400                 # looking up: lower in the picture
    assert project((0, 2000), {**LOOKING, "z": 300}, 1280, 720)[1] > 400                    # the camera's higher: so too
    assert project((0, 1000), {**LOOKING, "x": 200}, 1280, 720)[0] < 640                    # it's to the right: things are to its left


def room_with(*boxes, n=200):
    m = RoomMap()
    watch(m, 60, 0)
    watch(m, n, 60, *boxes)
    return m


def test_marks_answers_and_guesses():
    m = room_with(box(0, 1500, 400), box(-1000, -1500, 300))
    got = marks(m.json(), LOOKING, 1280, 720)
    ids = [g for g in got if "id" in g]
    assert len(ids) == 1 and abs((ids[0]["left"] + ids[0]["right"]) / 2 - 640) < 30      # the one behind isn't in the picture
    assert any("wall" in g for g in got) and "15" not in question(ids)[:0]
    k = got.index(ids[0]) + 1
    said = answers(f'[{{"n": {k}, "name": "Office Chair", "kind": "furniture", "sure": 90}}]', got)
    assert said == [(ids[0], "office chair", "furniture")]
    for s, name, kind in said * 2:
        m.guess(name, kind, i=s["id"])
    t = next(t for t in m.json()["things"] if t["id"] == ids[0]["id"])
    assert (t["guess"], t["name"], t["kind"], t["votes"]) == ("office chair", "", "furniture", 2)
    m.guess("chair", "furniture", i=t["id"])                 # says the same, in fewer words
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["votes"] == 3
    m.guess("table", "furniture", i=t["id"])                 # one odd answer
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["guess"] == "office chair"
    m.refuse(t["id"])
    m.guess("office chair", "furniture", i=t["id"])
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["guess"] == ""
    m.name(t["id"], "Bob's chair")
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["name"] == "Bob's chair"


def test_people_and_hidden_things_are_left_out():
    at = lambda l, r, mm: {"id": mm, "left": l, "right": r, "mm": mm, "wide": 300, "y": 300}
    found = [at(100, 300, 800), at(250, 350, 3000), at(600, 700, 900), at(900, 950, 2000), at(1000, 1100, 2000)]
    said = answers("```json\n" + json.dumps([dict(zip(("n", "name", "kind", "sure"), v)) for v in (
        (1, "chair", "furniture", 95), (2, "chair", "furniture", 95), (3, "person", "person", 99), (4, "man in a shirt", "object", 90),
        (5, "lamp", "object", 30), (9, "x", "object", 99))], indent=1) + "```", found)
    assert [(f["id"], n) for f, n, _ in said] == [(800, "chair")]


def test_a_person_on_the_radar_is_not_a_thing():
    m = room_with(box(0, 1500, 400))
    one = lambda: next(t for t in m.json()["things"] if math.dist((t["x"], t["y"]), (0, 1500)) < 400)
    t = one()
    assert not t["person"]
    m.people = lambda: [(t["x"], t["y"] + 100)]
    assert one()["person"]
    assert next(k for k in marks(m.json(), LOOKING, 1280, 720) if k.get("id") == t["id"])["moving"]       # so it's never named
    m.name(t["id"], "my chair")
    assert not one()["person"], "someone in a chair: it's still the chair"


def test_a_name_follows_a_thing_that_shifts():
    m = room_with(box(0, 1500, 400))
    one = lambda: next(t for t in m.json()["things"] if t["y"] > 0 and t["w"] < 900)
    for _ in range(2):
        m.guess("chair", "furniture", i=one()["id"])
    assert one()["settled"] and [p["name"] for p in m.json()["places"]] == ["chair"]
    watch(m, 30, 300, box(650, 1500, 400))
    m.guess("office chair", "furniture", i=one()["id"])
    assert one()["settled"] and one()["guess"] == "office chair" and len(m.json()["places"]) == 1
    watch(m, 90, 400)                                        # taken away: seen through
    assert m.json()["places"] == []


def test_pieces_go_with_the_whole():
    def t(i, name, x, y, w=300, **k):
        return {"id": i, "name": "", "guess": name, "w": w, "part": 0, "pts": [[x - w / 2, y], [x + w / 2, y]], **k}
    things = [t(1, "drum", -900, 2500), t(2, "drum kit", -600, 2500), t(3, "cymbal", -1900, 2500), t(4, "chair", 900, 1000), t(5, "office chair", 1200, 1000),
              t(6, "drum", 2500, 3000), t(7, "door", 300, 3400), t(8, "door", 0, 0, pts=[], line=[500, 3500, 1300, 3500]), {**t(9, "", -700, 2400), "name": "snare drum"}]
    RoomMap._parts(things)
    assert {t["id"]: t["part"] for t in things} == {1: 2, 2: 0, 3: 2, 4: 5, 5: 0, 6: 0, 7: 8, 8: 0, 9: 0}


def test_a_chair_with_somebody_in_it_is_still_named():
    found = [{"id": 1, "left": 0, "right": 50, "mm": 900, "wide": 500, "moving": True}]
    said = lambda name: answers(json.dumps([{"n": 1, "name": name, "kind": "furniture", "sure": 90}]), found)
    assert [n for _, n, _ in said("office chair")] == ["office chair"] and said("jacket") == []


def test_how_somebody_sits():
    assert sits('{"posture": "sitting", "on": "an office chair", "sure": 90}') == ("sitting", "office chair")
    assert sits('{"posture": "standing", "on": "nothing", "sure": 90}') == ("standing", "")
    assert sits('{"posture": "sitting", "on": "chair", "sure": 40}') is None and sits("no idea") is None
    found = [{}] * 8
    assert muddled('"name": "drum" ' * 6 + '"name": "door" ' * 2, found) and not muddled('"name": "drum" ' * 3 + '"name": "door" ' * 5, found * 2)


def test_a_door_opens():
    m = room_with()                                          # a door flush with the wall: only the camera tells
    left, right = (round(project((x, 3000), LOOKING, 1280, 720)[0] / 1.28) for x in (-420, 420))
    said = json.dumps([{"name": n, "box": [a, 400, b, 990]} for n, a, b in (("door", left, right), ("door", 0, 999), ("window", 5, 6))])
    ways = openings(said, m.json(), LOOKING, 1280, 720)
    deep = {"mm": [0] * 360}
    for d, y in ((20, 2000), (21, 2100), (22, 2200), (23, 2300), (24, 2400), (25, 2500)):
        deep["mm"][d] = y
    edge_on = json.dumps([{"name": "door", "box": [0, 0, 999, 999]}])
    assert openings(edge_on, deep, LOOKING, 1280, 720) == []
    assert len(ways) == 1 and ways[0][0] == "door" and 650 < math.dist(ways[0][1][:2], ways[0][1][2:]) < 900, ways
    m.guess("door", "door", wall=ways[0][1])
    door = []
    t = next(t for t in m.json()["things"] if t["kind"] == "door")
    assert t["id"] < 0 and t["guess"] == "door" and not t["name"]
    m.name(t["id"], "hall door")
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["name"] == "hall door"
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["state"] == "closed"
    beyond = [v if not (d < 7 or d > 352) else 5000 for d, v in enumerate(scan(door))]
    for i in range(3):
        m.step(beyond, 400 + i)
    assert next(x for x in m.json()["things"] if x["id"] == t["id"])["state"] == "open"


def test_kept_over_a_restart_and_looks():
    from PIL import Image
    import io
    b = io.BytesIO()
    Image.new("RGB", (640, 360), "#777").save(b, "JPEG")
    with tempfile.TemporaryDirectory() as d:
        m = RoomMap(d + "/room.json")
        watch(m, 260, 0, box(0, 1500, 400))
        e = Eyes(m, b.getvalue, lambda: {"ok": True, "size": (640, 360), "mirrored": False}, d + "/eyes.json", lambda: [])
        try:
            e.set({"look": True})
            raise AssertionError("looked without being lined up")
        except ValueError:
            pass
        for bad in ({"yaw": 999}, {"up": 1}, {"yaw": True}):
            try:
                e.set({"pose": bad})
                raise AssertionError(bad)
            except ValueError:
                pass
        e.set({"pose": LOOKING})
        asked = []
        e._ask = lambda text, picture: asked.append(text) or json.dumps([{"n": n, "name": f"box {n}", "kind": "object", "sure": 90} for n in range(1, text.count(" m away") + 1)])
        e.look(everything=True)
        assert len(asked) == 2 and "Made out" in e.last
        assert any(t["guess"].startswith("box") for t in m.json()["things"])
        assert any(k["name"].startswith("box") for k in m.json()["wall_kinds"])
        assert RoomMap(d + "/room.json").guesses == m.guesses
        assert Eyes(m, None, None, d + "/eyes.json", None).cfg == e.cfg and e.cfg["aligned"]
        Image.new("RGB", (640, 360), "black").save(b := io.BytesIO(), "JPEG")
        assert roomeyes.drawn(b.getvalue(), m.json(), LOOKING) [:2] == (None, "It's too dark to see.")


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
