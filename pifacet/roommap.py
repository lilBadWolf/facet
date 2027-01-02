"""What a lidar that stays put learns of its room: how far it is to the room's own edges each way, the
walls in that, and the things that stand in front of them, each with a place, a width and a name if
someone gave it one.

It's fed a turn a second (360 distances in mm, 0 = nothing seen; clockwise from the front mark). For
each degree it keeps the farthest distance it has seen for a while: once a chair has moved, what was
behind it is the room, and the chair, wherever it goes, is a thing in it. Everything is one flat slice
at the lidar's height: how tall anything is, it can't know. What a camera makes of them (roomeyes.py) is
kept by place, as guesses; a door's place also tells if it's open. x is mm to the right of the front mark, y
mm ahead. Where the device itself is on the map goes along with it ("at"): in the middle, facing the front
mark, as long as it stays put; one that drives will be somewhere else. Pure Python, no lidar needed: tests/test_roommap.py.
"""
import json
import logging
import math
import os
import re
import threading

log = logging.getLogger("roommap")
BIN, BINS = 50, 260
ENOUGH = 15                # seconds something must be seen before it's the room's
WALL = 700                 # mm: a straight piece this long is a wall (or something as good as one)
HEIGHT = 900               # mm from the floor to the lidar, about: on a desk
FIXED = ("wall", "door", "window")
SINCOS = [(math.sin(math.radians(d + 0.5)), math.cos(math.radians(d + 0.5))) for d in range(360)]


def tol(mm):
    """How far apart two readings of the same spot can be."""
    return max(120, mm * 0.05)


def xy(deg, mm):
    s, c = SINCOS[deg % 360]
    return s * mm, c * mm


def middle(turns):
    """One steady turn from several: the middle distance at each degree, if most of them saw something."""
    out = []
    for seen in zip(*turns):
        v = sorted(d for d in seen if d)
        out.append(v[len(v) // 2] if 2 * len(v) > len(seen) else 0)
    return out


def off_line(p, a, b):
    """How far p is from the endless line through a and b."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    n = math.hypot(dx, dy)
    return abs(dx * (p[1] - a[1]) - dy * (p[0] - a[0])) / n if n else math.dist(p, a)


def runs(mm):
    """The turn cut where it jumps from one thing to another: lists of points, in order round."""
    pts = [(xy(d, r), r) if r else None for d, r in enumerate(mm)]

    def joined(a, b):
        return a and b and math.dist(a[0], b[0]) < 80 + 0.06 * min(a[1], b[1])
    start = next((d for d in range(360) if not joined(pts[d - 1], pts[d])), 0)
    out, cur = [], []
    for k in range(360):
        d = (start + k) % 360
        if cur and not joined(pts[d - 1], pts[d]):
            out.append(cur)
            cur = []
        if pts[d]:
            cur.append(pts[d][0])
    if cur:
        out.append(cur)
    return out


def straight(pts):
    """A run of points cut into straight pieces: (first, last) places in it."""
    out, todo = [], [(0, len(pts) - 1)]
    while todo:
        a, b = todo.pop()
        far, at = max(((off_line(pts[i], pts[a], pts[b]), i) for i in range(a + 1, b)), default=(0, 0))
        if far > 45 + 0.012 * math.hypot(*pts[at]):
            todo += [(at, b), (a, at)]
        else:
            out.append((a, b))
    return sorted(out)


def shapes(mm):
    """(walls as (end, end), everything else as lists of points) in one turn."""
    cut = [[run[a:b + 1] for a, b in straight(run)] for run in runs(mm)]
    walls = [(p[0], p[-1]) for run in cut for p in run if len(p) >= 5 and math.dist(p[0], p[-1]) >= WALL]
    bits = [(p[0], p[-1]) for run in cut for p in run if len(p) >= 4 and math.dist(p[0], p[-1]) >= 150 and (p[0], p[-1]) not in walls]
    for i, a in enumerate(bits):                      # bits of one wall, seen past the things in front of it
        for b in bits[i + 1:]:
            line = max(((p, q) for p in a for q in b), key=lambda l: math.dist(*l))
            if math.dist(*line) < 900 or math.dist(*a) + math.dist(*b) < 0.3 * math.dist(*line):
                continue
            if all(off_line(p, *line) < 60 for p in (*a, *b)):
                walls += [w for w in (a, b) if w not in walls]
    long, things = list(walls), []
    for run in cut:
        left = []
        for p in run + [None]:
            # a bit of wall seen past a thing is still wall: it's on the line of a long piece
            on = p and len(p) > 1 and any(off_line(p[0], *w) < 90 and off_line(p[-1], *w) < 90 for w in long)
            if p and not on:
                left += p[1:] if left else p
                continue
            if on and (p[0], p[-1]) not in long:
                walls.append((p[0], p[-1]))
            if len(left) >= 3:
                things.append(left)
            left = []
    return walls, things


def clumps(pts, near=250):
    """Points gathered into things: whatever is within reach of another point of it."""
    out = []
    for p in pts:
        mine = [c for c in out if any(math.dist(p, q) < near for q in c)]
        for c in mine:
            out.remove(c)
        out.append([q for c in mine for q in c] + [p])
    return out


def wide(pts):
    return max((math.dist(a, b) for a in pts for b in pts[::max(1, len(pts) // 12)]), default=0)


def ends(pts):
    """The two points farthest apart: the line a flat thing stands on."""
    return max(((a, b) for a in pts for b in pts), key=lambda l: math.dist(*l), default=((0, 0), (0, 0)))


def alike(a, b):
    """chair and office chair: the same thing, one name only tells more."""
    a, b = set(a.split()), set(b.split())
    return bool(a) and (a <= b or b <= a)


def kind_of(name):
    """What a name given by hand says about the thing."""
    words = name.lower().replace("-", " ").split()
    return next((k for k in FIXED if words and words[-1] == k), "")


KITS = re.compile(r"drum (kit|set)")
KIT_PIECE = re.compile(r"drum|cymbal|snare|hi.?hat|\btom\b")


def words(t):
    return (t["name"] or t["guess"]).lower().split()


def belongs(t, whole):
    """Whether what t is called can be a piece of the other: the same thing, in the same or fewer words, or a kit's."""
    a, b = words(t), words(whole)
    return set(a) <= set(b) or bool(KITS.search(" ".join(b)) and KIT_PIECE.search(" ".join(a)))


class RoomMap:
    def __init__(self, path=None):
        self.path, self.lock = path, threading.Lock()
        self.people = list                            # () -> [(x, y)]: where a radar has people right now
        self._fresh()
        try:
            with open(path or "") as f:
                k = json.load(f)
            if len(k["room"]) == 360:
                self.room, self.seconds, self.next = [float(v) for v in k["room"]], k["seconds"], k["next"]
                self.tracks = [{**self._track(t["id"], t["x"], t["y"], t["w"]), "name": t["name"]} for t in k["things"]]
                self.guesses = [g for g in k.get("guesses", []) if {"x", "y", "w", "name", "kind", "votes", "line", "no", "key"} <= set(g)]
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def _fresh(self):
        self.room, self.count = [0.0] * 360, [bytearray(BINS) for _ in range(360)]
        self.seconds, self.next, self.tracks, self.walls = 0, 1, [], []
        self.now, self.odd, self.mm = 0.0, 0, [0] * 360
        self.guesses = []                             # by place: {"x", "y", "w", "name", "kind", "votes", "line", "no": names turned down}
        self.free = [False] * 360                     # the room's edge here is a thing that has been seen to move

    @staticmethod
    def _track(i, x, y, w):
        return {"id": i, "name": "", "x": x, "y": y, "w": w, "from": (x, y), "moved": -1e9, "seen": -1e9, "first": 0.0, "loose": False, "pts": []}

    def step(self, mm, now):
        """A turn, once a second; now in seconds, only ever growing."""
        with self.lock:
            self.now, self.mm = now, mm
            both = [(r, c) for r, c in zip(self.room, mm) if r and c]
            same = sum(abs(r - c) < tol(r) for r, c in both)
            # Hardly anything where it was: it's the lidar that moved. Nothing is learned from that.
            self.odd = self.odd + 1 if self.seconds > 60 and len(both) > 60 and same < 0.35 * len(both) else 0
            if not self.odd:
                self._learn(mm)
            self._things(mm)
            if self.seconds % 300 == 20 and not self.odd:
                self._save()

    def _learn(self, mm):
        self.seconds += 1
        for d, v in enumerate(mm):
            if not v or v >= BIN * (BINS - 1):
                continue
            r = self.room[d]
            if r and abs(v - r) < tol(r):
                self.room[d] += (v - r) * 0.05
            elif v > r:
                c, b = self.count[d], v // BIN
                c[b] = min(255, c[b] + 1)
                if c[b - 1] + c[b] + c[b + 1] >= ENOUGH:
                    self.room[d], self.free[d] = float(v), False
                    self.count[d] = bytearray(BINS)
        if self.seconds % 60 == 0:                    # a stray reading now and then never adds up
            for c in self.count:
                if any(c):
                    c[:] = bytes(x - 1 if x else 0 for x in c)

    def _things(self, mm):
        # What it can see through now isn't there any more, though the room hasn't caught up yet. When
        # that's a good part of a thing, the thing has moved: the rest of it goes along.
        gone = [bool(r) and c > r + tol(r) + 80 for r, c in zip(self.room, mm)]
        for p in shapes([0 if f else r for r, f in zip(self.room, self.free)])[1]:
            at = [int(math.degrees(math.atan2(x, y)) % 360) for x, y in p]
            if sum(gone[d] for d in at) > max(2, 0.3 * len(at)):
                for d in at:
                    self.free[d] = True
        self.walls, fixed = shapes([0 if g or f else r for r, g, f in zip(self.room, gone, self.free)])
        front = [xy(d, c) for d, (r, c) in enumerate(zip(self.room, mm)) if r and c and not gone[d] and (self.free[d] or r - c > tol(r) + 80)]
        found = [(p, True) for p in clumps(front) if len(p) >= 3] + [(p, False) for p in clumps([q for p in fixed for q in p], 180)]
        spots = [(sum(x for x, _ in p) / len(p), sum(y for _, y in p) / len(p), wide(p), loose, p) for p, loose in found]
        pairs = sorted((not t["name"], math.dist((t["x"], t["y"]), s[:2]), i, j) for i, t in enumerate(self.tracks) for j, s in enumerate(spots))
        mine, taken = {}, set()
        for _, far, i, j in pairs:                    # one with a name has first claim
            t = self.tracks[i]
            if self.now - t["seen"] > 5 and not 0.5 < (spots[j][2] + 50) / (t["w"] + 50) < 2:
                continue                              # gone a while: it comes back about the same size, or it's something else
            reach = 1000 if t["name"] and spots[j][3] else 500 if spots[j][3] or t["loose"] else 250
            if i not in mine and j not in taken and far < reach:
                mine[i] = j
                taken.add(j)
        for j, s in enumerate(spots):
            if j not in taken:
                t = self._track(self.next, *s[:3])
                t["first"] = self.now
                self.next += 1
                self.tracks.append(t)
                mine[len(self.tracks) - 1] = j
        for i, j in mine.items():
            t, (x, y, w, loose, p) = self.tracks[i], spots[j]
            if loose and math.dist(t["from"], (x, y)) > 150:
                if t["seen"] > -1e9:
                    t["moved"] = self.now
                t["from"] = (x, y)
            t.update(x=x, y=y, w=w, loose=loose, pts=p, seen=self.now)
        self.tracks = [t for t in self.tracks if t["name"] or self.now - t["seen"] < 5]
        for g in self.guesses:                        # seen through for a minute, it isn't there any more
            if g["name"] and not g["line"]:
                v, r = mm[int(math.degrees(math.atan2(g["x"], g["y"])) % 360)], math.hypot(g["x"], g["y"])
                g["through"] = g.get("through", 0) + 1 if v > r + tol(r) + 300 else 0 if v else g.get("through", 0)
                if g["through"] > 60:
                    g["gone"] = 1

    def json(self):
        with self.lock:
            things, people = [], self.people()
            for t in self.tracks:
                here = self.now - t["seen"] < 5
                if not here and not t["name"] or here and not t["name"] and self.now - t["first"] < 2:
                    continue                          # gone, or only just there: a flicker
                g = self._guess_at(t["x"], t["y"], t["w"]) or {}
                kind = kind_of(t["name"]) if t["name"] else g.get("kind", "")
                things.append({"id": t["id"], "name": t["name"], "guess": "" if t["name"] else g.get("name", ""), "votes": g.get("votes", 0) if not t["loose"] or g.get("id") == t["id"] else 0, "kind": kind,
                               "settled": bool(t["name"]) or g.get("votes", 0) >= 2,       # what stands in this place, also while someone stirs it
                               "state": self._door(g["line"]) if kind == "door" and g.get("line") else "", "part": 0,
                               "stood": round(self.now - max(t["first"], t["moved"])), "x": round(t["x"]), "y": round(t["y"]), "w": round(t["w"]), "here": here,
                               "loose": t["loose"], "moving": here and self.now - t["moved"] < 6,
                               "person": here and not t["name"] and g.get("votes", 0) < 2 and any(math.dist(p, q) < 300 for p in people for q in t["pts"]), "pts": [[round(a), round(b)] for a, b in t["pts"]] if here else []})
            # doors and windows in a wall aren't things to the lidar: they're on the map because the camera saw them
            for g in self.guesses:
                if g["name"] and g["kind"] in ("door", "window") and g["line"] and not any(
                        t["kind"] == g["kind"] and math.dist((t["x"], t["y"]), (g["x"], g["y"])) < (t["w"] + g["w"]) / 2 for t in things):
                    things.append({"id": -g["key"], "name": g["name"] if g.get("sure") else "", "guess": "" if g.get("sure") else g["name"],
                                   "votes": g["votes"], "settled": bool(g.get("sure")) or g["votes"] >= 2, "kind": g["kind"], "state": self._door(g["line"]) if g["kind"] == "door" else "", "part": 0,
                                   "stood": 0, "x": g["x"], "y": g["y"], "w": g["w"], "here": True, "loose": False, "moving": False, "person": False, "pts": [], "line": g["line"]})
            self._parts(things)
            walls = [(w, self._guess_at((w[0][0] + w[1][0]) / 2, (w[0][1] + w[1][1]) / 2, math.dist(*w)) or {}) for w in self.walls]
            places = [{k: g[k] for k in ("name", "kind", "x", "y", "w")} for g in self.guesses if g["name"] and g["votes"] >= 2 and not g["line"] and not g.get("gone")]
            return {"places": places, "at": {"x": 0, "y": 0, "turn": 0}, "height": HEIGHT, "wall_kinds": [{"name": g.get("name", ""), "kind": g.get("kind", "")} for _, g in walls], "seconds": self.seconds, "moved": self.odd > 30, "mm": [round(r) for r in self.room],
                    "walls": [[round(v) for p in w for v in p] for w in self.walls], "things": things}

    @staticmethod
    def _parts(things):
        """Pieces of one thing (both sides of a chair, the drums of a drum kit, an open door beside its doorway): they
        say which they belong to, the one with the fullest name. A name given by hand is never taken for a piece."""
        told = sorted((t for t in things if t["guess"] or t["name"]), key=lambda t: (not t.get("line"), not t["name"], -len(words(t)), -t["w"]))
        whole = []                                    # [thing, its points and its pieces']
        for t in told:
            pts = t["pts"] or ([t["line"][:2], t["line"][2:]] if t.get("line") else [])
            near = [] if t["name"] or not pts else sorted((min(math.dist(a, b) for a in pts for b in have), i) for i, (o, have) in enumerate(whole) if have and belongs(t, o))
            if near and near[0][0] < (1000 if KITS.search(" ".join(words(whole[near[0][1]][0]))) else 700):
                t["part"] = whole[near[0][1]][0]["id"]
                whole[near[0][1]][1].extend(pts)
            else:
                whole.append([t, list(pts)])

    def _guess_at(self, x, y, w, named=True):
        near = [(math.dist((g["x"], g["y"]), (x, y)), i) for i, g in enumerate(self.guesses)
                if (g["name"] or not named) and 0.4 < (g["w"] + 80) / (w + 80) < 2.5]
        far, i = min(near, default=(1e9, 0))
        return self.guesses[i] if far < 200 + w / 4 else None

    def _door(self, line):
        """open when it sees well past where the door stands, closed when it's there, "" when something's in the way."""
        (x1, y1), (x2, y2) = line[:2], line[2:]
        past = there = all_ = 0
        for k in range(1, 20):                        # not the very ends: that's the frame
            x, y = x1 + (x2 - x1) * k / 20, y1 + (y2 - y1) * k / 20
            v, r = self.mm[int(math.degrees(math.atan2(x, y)) % 360)], math.hypot(x, y)
            all_ += 1
            past += v > r + 300
            there += bool(v) and abs(v - r) < tol(r) + 60
        return "open" if past > 0.5 * all_ else "closed" if there > 0.5 * all_ else ""

    def _noted(self):
        g = {"key": self.next, "name": "", "kind": "", "votes": 0, "no": []}
        self.next += 1
        self.guesses = self.guesses[-199:] + [g]
        return g

    def guess(self, name, kind, i=None, wall=None):
        """What the camera makes of a thing (by its id) or a piece of wall (x1, y1, x2, y2). Said twice, it's settled."""
        with self.lock:
            if wall:
                x, y, w, line = (wall[0] + wall[2]) / 2, (wall[1] + wall[3]) / 2, math.dist(wall[:2], wall[2:]), list(wall)
            else:
                t = next((t for t in self.tracks if t["id"] == i), None)
                if not t or not t["pts"]:
                    return
                x, y, w = t["x"], t["y"], t["w"]
                line = [round(v) for p in ends(t["pts"]) for v in p] if kind in FIXED else []
            g = self._guess_at(x, y, w, named=False)
            if not wall and kind not in FIXED and (g is None or g["votes"] < 2 and not g["no"]):       # a chair rolled along a bit is still that chair
                near = [o for o in self.guesses if o is not g and o["name"] and not o["line"] and alike(o["name"], name) and math.dist((o["x"], o["y"]), (x, y)) < 1000
                        and not any(k is not t and math.dist((k["x"], k["y"]), (o["x"], o["y"])) < 300 for k in self.tracks)]
                g = max(near, key=lambda o: o["votes"], default=g)
            if g is None:
                g = self._noted()
            g["gone"] = g["through"] = 0
            if name in g["no"] or g.get("sure"):
                return
            if alike(g["name"], name):              # "guitar", then "bass guitar": agreed, and the longer one tells more
                g["votes"] = min(5, g["votes"] + 1)
                name = max(name, g["name"], key=len)
            elif g["votes"] > 1:
                g["votes"] -= 1                       # one odd answer doesn't change a settled one
                return
            else:
                g["votes"] = 1
            g.update(id=i, name=name, kind=kind, x=round(x), y=round(y), w=round(w), line=line)

    def seat(self, name, x, y):
        """Somebody was seen sitting there, in that: so it stands there, whatever the lidar makes of the two of them."""
        with self.lock:
            g = next((g for g in self.guesses if alike(g["name"], name) and math.dist((g["x"], g["y"]), (x, y)) < 1000), None)
            if g is None:
                g = self._noted()
            g.update(name=max(name, g["name"], key=len), kind="furniture", votes=max(2, g["votes"]), x=round(x), y=round(y), w=g.get("w", 550), line=[], gone=0, through=0)

    def refuse(self, i):
        """That isn't what it is."""
        with self.lock:
            t = next((t for t in self.tracks if t["id"] == i), None)
            g = t and self._guess_at(t["x"], t["y"], t["w"]) or next((g for g in self.guesses if g["key"] == -i), None)
            if not g:
                raise ValueError("that isn't on the map any more")
            g.update(no=[*g["no"], g["name"]][-10:], name="", kind="", votes=0, sure=False)
            self._save()

    def keep(self):
        with self.lock:
            self._save()

    def name(self, i, name):
        name = " ".join(str(name).split())[:40]
        with self.lock:
            g = next((g for g in self.guesses if g["key"] == -i), None)
            if g:                                     # a door or window of the camera's
                g.update(name=name or g["name"], sure=bool(name), votes=5 if name else 1)
                self._save()
                return
            t = next((t for t in self.tracks if t["id"] == i), None)
            if not t:
                raise ValueError("that isn't on the map any more")
            t["name"] = name
            if kind_of(name) and t["pts"]:            # a door's place is kept: it's the way out, open or not
                g = self._guess_at(t["x"], t["y"], t["w"], named=False)
                if g is None:
                    g = self._noted()
                g.update(name=name.lower(), sure=True, kind=kind_of(name), votes=5, x=round(t["x"]), y=round(t["y"]), w=round(t["w"]),
                         line=[round(v) for p in ends(t["pts"]) for v in p])
            self._save()

    def forget(self):
        with self.lock:
            self._fresh()
            self._save()

    def _save(self):
        if not self.path:
            return
        try:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            with open(self.path + ".new", "w") as f:
                json.dump({"room": [round(r) for r in self.room], "seconds": self.seconds, "next": self.next, "guesses": self.guesses,
                           "things": [{k: t[k] for k in ("id", "name", "x", "y", "w")} for t in self.tracks if t["name"]]}, f)
            os.replace(self.path + ".new", self.path)
        except OSError as e:
            log.warning("the room map isn't saved: %s", e)
