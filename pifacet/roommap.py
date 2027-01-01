"""What a lidar that stays put learns of its room: how far it is to the room's own edges each way, the
walls in that, and the things that stand in front of them, each with a place, a width and a name if
someone gave it one.

It's fed a turn a second (360 distances in mm, 0 = nothing seen; clockwise from the front mark). For
each degree it keeps the farthest distance it has seen for a while: once a chair has moved, what was
behind it is the room, and the chair, wherever it goes, is a thing in it. Everything is one flat slice
at the lidar's height: how tall anything is, it can't know. x is mm to the right of the front mark, y
mm ahead. Pure Python, no lidar needed: tests/test_roommap.py.
"""
import json
import logging
import math
import os
import threading

log = logging.getLogger("roommap")
BIN, BINS = 50, 260
ENOUGH = 15                # seconds something must be seen before it's the room's
WALL = 700                 # mm: a straight piece this long is a wall (or something as good as one)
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


class RoomMap:
    def __init__(self, path=None):
        self.path, self.lock = path, threading.Lock()
        self._fresh()
        try:
            with open(path or "") as f:
                k = json.load(f)
            if len(k["room"]) == 360:
                self.room, self.seconds, self.next = [float(v) for v in k["room"]], k["seconds"], k["next"]
                self.tracks = [{**self._track(t["id"], t["x"], t["y"], t["w"]), "name": t["name"]} for t in k["things"]]
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def _fresh(self):
        self.room, self.count = [0.0] * 360, [bytearray(BINS) for _ in range(360)]
        self.seconds, self.next, self.tracks, self.walls = 0, 1, [], []
        self.now, self.odd = 0.0, 0
        self.free = [False] * 360                     # the room's edge here is a thing that has been seen to move

    @staticmethod
    def _track(i, x, y, w):
        return {"id": i, "name": "", "x": x, "y": y, "w": w, "from": (x, y), "moved": -1e9, "seen": -1e9, "first": 0.0, "loose": False, "pts": []}

    def step(self, mm, now):
        """A turn, once a second; now in seconds, only ever growing."""
        with self.lock:
            self.now = now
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

    def json(self):
        with self.lock:
            things = []
            for t in self.tracks:
                here = self.now - t["seen"] < 5
                if not here and not t["name"] or here and not t["name"] and self.now - t["first"] < 2:
                    continue                          # gone, or only just there: a flicker
                things.append({"id": t["id"], "name": t["name"], "x": round(t["x"]), "y": round(t["y"]), "w": round(t["w"]), "here": here,
                               "loose": t["loose"], "moving": here and self.now - t["moved"] < 6, "pts": [[round(a), round(b)] for a, b in t["pts"]] if here else []})
            return {"seconds": self.seconds, "moved": self.odd > 30, "mm": [round(r) for r in self.room],
                    "walls": [[round(v) for p in w for v in p] for w in self.walls], "things": things}

    def name(self, i, name):
        name = " ".join(str(name).split())[:40]
        with self.lock:
            t = next((t for t in self.tracks if t["id"] == i), None)
            if not t:
                raise ValueError("that isn't on the map any more")
            t["name"] = name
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
                json.dump({"room": [round(r) for r in self.room], "seconds": self.seconds, "next": self.next,
                           "things": [{k: t[k] for k in ("id", "name", "x", "y", "w")} for t in self.tracks if t["name"]]}, f)
            os.replace(self.path + ".new", self.path)
        except OSError as e:
            log.warning("the room map isn't saved: %s", e)
