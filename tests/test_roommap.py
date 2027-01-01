"""python tests/test_roommap.py (or pytest): the lidar's memory of a room, in a made-up one."""
import math
import pathlib
import random
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "pifacet")]
from roommap import RoomMap, middle, shapes  # noqa: E402

WALLS = [(-1500, -2000, 2500, -2000), (2500, -2000, 2500, 3000), (2500, 3000, -1500, 3000), (-1500, 3000, -1500, -2000)]


def box(x, y, s):
    a, b, c, d = x - s / 2, y - s / 2, x + s / 2, y + s / 2
    return [(a, b, c, b), (c, b, c, d), (c, d, a, d), (a, d, a, b)]


def scan(*boxes, turn=0, noise=8, seed=1):
    """What a lidar at 0,0 sees of the room with those boxes in it."""
    rnd, out = random.Random(seed), []
    for deg in range(360):
        a = math.radians(deg + 0.5 + turn)
        dx, dy, best = math.sin(a), math.cos(a), 0
        for x1, y1, x2, y2 in [*WALLS, *(s for b in boxes for s in b)]:
            ex, ey = x2 - x1, y2 - y1
            det = ex * dy - ey * dx
            if abs(det) < 1e-9:
                continue
            r, u = (ex * y1 - ey * x1) / det, (dx * y1 - dy * x1) / det
            if r > 0 and 0 <= u <= 1 and (not best or r < best):
                best = r
        out.append(max(1, round(best + rnd.gauss(0, noise))))
    return out


def watch(m, n, t0, *boxes, **k):
    for i in range(n):
        m.step(scan(*boxes, seed=t0 + i, **k), t0 + i)
    return t0 + n


def near(t, x, y, d=250):
    return math.dist((t["x"], t["y"]), (x, y)) < d


CHAIR, BIN_ = box(900, 300, 450), box(-1000, 1200, 300)


def test_walls_and_a_thing():
    walls, things = shapes(scan(BIN_))
    assert sum(math.dist(*w) for w in walls) > 15000 and len(things) == 1
    m = RoomMap()
    watch(m, 20, 0, BIN_)
    t = m.json()["things"]
    assert len(t) == 1 and near(t[0], -1000, 1200) and not t[0]["loose"] and not t[0]["moving"] and 200 < t[0]["w"] < 500


def test_a_chair_moves_and_the_room_fills_in():
    m = RoomMap()
    now = watch(m, 40, 0, CHAIR)
    behind = scan()[71]
    j = m.json()
    chair = next(t for t in j["things"] if near(t, 900, 300))
    assert j["mm"][71] < behind - 500                       # all it has ever seen there is the chair
    m.name(chair["id"], "  my   chair ")
    for k in range(10):                                     # wheeled off to the right and back
        now = watch(m, 1, now, box(900 + 20 * k, 300 - 110 * k, 450))
    now = watch(m, 20, now, box(1080, -690, 450))
    j = m.json()
    t = [t for t in j["things"] if t["name"] == "my chair"]
    assert len(t) == 1 and near(t[0], 1080, -690) and t[0]["loose"] and not t[0]["moving"] and t[0]["id"] == chair["id"]
    assert abs(j["mm"][71] - behind) < 120                  # and now the wall behind it
    assert len(j["things"]) == 1
    now = watch(m, 3, now, box(1080, -300, 450))
    assert next(t for t in m.json()["things"] if t["name"])["moving"]
    watch(m, 20, now)                                       # taken away
    t = m.json()["things"]
    assert len(t) == 1 and not t[0]["here"]


def test_someone_walking_past_isnt_the_room():
    m = RoomMap()
    now = watch(m, 60, 0)
    before = m.json()["mm"]
    for k in range(25):
        now = watch(m, 1, now, box(-1200 + 130 * k, 1500, 350))
        if k == 12:
            t = m.json()["things"]
            assert len(t) == 1 and t[0]["moving"]
    now = watch(m, 6, now)
    j = m.json()
    assert j["things"] == [] and max(abs(a - b) for a, b in zip(before, j["mm"])) < 60


def test_strays_never_add_up():
    m, rnd = RoomMap(), random.Random(4)
    m.step(scan(CHAIR), 0)
    for i in range(1, 1200):
        s = scan(CHAIR)
        if i % 40 == 0:
            s[71] = 5000 + rnd.randrange(200)
        m.step(s, i)
    assert m.json()["mm"][71] < 1500


def test_the_lidar_moved():
    m = RoomMap()
    now = watch(m, 90, 0, CHAIR)
    room = m.json()["mm"]
    now = watch(m, 40, now, CHAIR, turn=90)
    j = m.json()
    assert j["moved"] and j["mm"] == room                   # it says so, and keeps what it knew
    now = watch(m, 2, now, CHAIR)
    assert not m.json()["moved"]
    m.forget()
    j = m.json()
    assert j["seconds"] == 0 and not any(j["mm"]) and j["things"] == []


def test_kept_over_a_restart():
    path = tempfile.mkdtemp() + "/a/room.json"
    m = RoomMap(path)
    now = watch(m, 30, 0, CHAIR)
    chair = m.json()["things"][0]
    m.name(chair["id"], "chair")
    again = RoomMap(path)
    assert again.json()["things"][0]["name"] == "chair" and again.json()["mm"] == m.json()["mm"]
    watch(again, 5, 5000, CHAIR)
    t = again.json()["things"]
    assert len(t) == 1 and t[0]["id"] == chair["id"] and t[0]["here"]


def test_middle():
    assert middle([[100, 0, 5], [110, 0, 0], [900, 7, 0]]) == [110, 0, 0]


if __name__ == "__main__":
    for name, f in list(globals().items()):
        if name.startswith("test_"):
            f()
            print("ok", name)
