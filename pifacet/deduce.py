"""What's going on in the room, worked out from everything piFacet senses together: the radar's people with their
names (whois.py), the lidar's things with theirs (roommap.py, roomeyes.py), its doors, and the presence radar.

Each conclusion needs its proof, or it isn't made:
  sitting in the chair   keeps still for SETTLE seconds, and the camera sees them sit (when it can't tell: a chair stands there); until they're well away from there.
                         The radar loses people who sit still: they stay while the presence radar still has somebody.
  at the desk, by the …  the same, standing, at a thing like that
  came in, went out      first seen at an open door and then walked on, by the lidar too; last seen at one
  the door was opened    the lidar sees past it, or no longer does, a few seconds long
  the chair was moved    it stands somewhere else, as wide as before, with nobody at it
Things count once they're named by hand, or twice by the camera. A spot on the radar may be no person at all: nothing is
said of it until it has a name, or the lidar sees it walk or keep stirring there too (a wall can throw back somebody's
echo, which walks as they do). To add one, write a rule like those below. All of it is only in
memory. Pure Python: tests/test_deduce.py.
"""
import logging
import math
import re
import threading
import time
from collections import deque

log = logging.getLogger("deduce")
LOOK, WAIT = 60, 25                      # seconds between looks at how somebody sits, and for one at most
SETTLE, UP, GHOST = 4, 1.5, 600          # seconds: still before it counts, away before they're up, and kept though the radar lost them
REACH, AWAY, DOORSTEP = 550, 850, 900    # mm: from a thing, from where they sat, from a door
SEAT = re.compile(r"chair|stool|seat|throne|recliner")
ON = re.compile(r"sofa|couch|loveseat|bench|stool|\bbed\b|mattress")
AT = re.compile(r"desk|table|workbench|drum|piano|keyboard|synth|counter|stove|sink|easel")
NOT_BY = re.compile(r"wall|jacket|coat|shirt|clothes|curtain|rug|door|cable|drum stand")


def the(name):
    """Bob's chair, the chair."""
    n = re.sub(r"^(the|a|an) ", "", name.strip(), flags=re.I)
    return n if re.match(r"(my|our|\w+['’]s)\b", n, re.I) else "the " + n


def off_line(p, line):
    (x1, y1), (x2, y2) = line[:2], line[2:]
    dx, dy = x2 - x1, y2 - y1
    k = max(0, min(1, ((p[0] - x1) * dx + (p[1] - y1) * dy) / ((dx * dx + dy * dy) or 1)))
    return math.dist(p, (x1 + k * dx, y1 + k * dy))


def things_of(room):
    """The things that are surely something: [{"id", "name", "kind", "state", "x", "y", "w", "pts", "line", "still"}], whole."""
    out = []
    for t in room["things"]:
        name = t["name"] or (t["guess"] if t["settled"] else "")
        if name and t["here"] and not t["part"]:
            out.append({"id": t["id"], "name": name, "kind": t["kind"], "state": t["state"], "x": t["x"], "y": t["y"], "w": t["w"], "line": t.get("line"),
                        "still": not t["moving"] and t["stood"] >= 10 or bool(t.get("line")),
                        "pts": [p for o in room["things"] if o is t or o["part"] == t["id"] for p in o["pts"]] or [[t["x"], t["y"]]]})
    # a seat with somebody in it hardly looks like one to the lidar: where one stood and hasn't been seen gone counts
    for g in room.get("places", []):
        if (SEAT.search(g["name"].lower()) or ON.search(g["name"].lower())) and not any(math.dist((g["x"], g["y"]), (t["x"], t["y"])) < 900 for t in out if t["name"] == g["name"]):
            out.append({"id": None, "name": g["name"], "kind": g["kind"], "state": "", "x": g["x"], "y": g["y"], "w": g["w"], "line": None, "still": False,
                        "pts": [[g["x"] + dx, g["y"] + dy] for dx, dy in ((0, 0), (200, 0), (-200, 0), (0, 200), (0, -200))]})
    return out


def how_far(p, t):
    return off_line(p, t["line"]) if t["line"] else min(math.dist(p, q) for q in t["pts"])


class World:
    """who() -> [{"key", "id", "name", "x", "y", "moving"}], the people the radar has right now; room() -> RoomMap.json();
    present() -> whether the presence radar has anybody, None without one."""

    def __init__(self, who, room, present=lambda: None, look=None, seat=lambda name, x, y: None, left=lambda key: None):
        self.left = left                                        # told the key of whoever went out
        self.look, self.seat, self.looked = look, seat, -1e9    # look() -> ("sitting" | "standing" | "lying", on what) or None
        self.who, self.room, self.present, self.lock = who, room, present, threading.Lock()
        self.people, self.doors, self.stood, self.events, self.empty = {}, {}, {}, deque(maxlen=30), 0.0

    def start(self):
        threading.Thread(target=self._run, daemon=True, name="deduce").start()
        return self

    def _run(self):
        while True:
            time.sleep(0.7)
            try:
                self.step(time.monotonic())
            except Exception:
                log.exception("deducing")
                time.sleep(10)

    def tell(self, now, text, p=None):
        """Something that happened. {} in it is who did it, whose name may only be known later."""
        self.events.append({"at": now, "text": text, "key": p and p["key"], "name": p["name"] if p else None})

    def step(self, now):
        room, seen, present = self.room(), self.who(), self.present()
        with self.lock:
            if room["moved"]:                            # the lidar isn't where it was: nothing on the map holds
                self.people, self.doors, self.stood = {}, {}, {}
                return
            things = things_of(room)
            self.empty = self.empty or now if present is False else 0.0
            self._people(now, seen, things, [q for t in room["things"] if t["moving"] for q in t["pts"]])
            self._doors(now, things)
            self._moved(now, things)

    # ---- people ---------------------------------------------------------------------------------------------
    def _people(self, now, seen, things, stirs):
        doors = [t for t in things if t["kind"] == "door" and t["state"] != "closed"]
        at_door = lambda p: any(how_far(p, d) < DOORSTEP for d in doors)
        for s in seen:
            at, p = (s["x"], s["y"]), self.people.get(s["key"])
            if p is None:                                # somebody the radar lost where they sat, who stirred
                was = next((q for q in self.people.values() if q["spot"] and now - q["seen"] > 1 and math.dist(q["spot"]["at"], at) < AWAY
                            and (not s["name"] or not q["name"] or s["name"] == q["name"])), None)
                if was:
                    del self.people[was["key"]]
                    for e in self.events:
                        if e["key"] == was["key"]:
                            e["key"] = s["key"]
                    p = {**was, "key": s["key"]}
                else:
                    p = {"key": s["key"], "name": None, "from": at, "first": now, "real": False, "stirred": 0, "came": at_door(at), "spot": None, "up": None, "track": deque()}
                self.people[s["key"]] = p
            elif now - p["seen"] > 20 and not p["spot"]:    # back after a while: in by the door again?
                p.update({"from": at, "first": now, "came": at_door(at), "stirred": 0})
            p.update(at=at, seen=now, id=s["id"], name=s["name"] or p["name"])
            p["track"].append((now, at))
            while p["track"] and now - p["track"][0][0] > SETTLE:
                p["track"].popleft()
            p["stirred"] += any(math.dist(at, q) < 500 for q in stirs)
            p["real"] = p["real"] or bool(p["name"]) or p["stirred"] >= 5 or p["stirred"] >= 2 and math.dist(p["from"], at) > 600
            if p["came"] and p["stirred"] >= 2 and math.dist(p["from"], at) > 700:
                p["came"] = False
                self.tell(now, "{} came in through the door", p)
            elif now - p["first"] > 15:
                p["came"] = False
            self._spot(now, p, things)
            if s["name"]:                                # nobody's in two places: the other was them before, or never was
                for k, q in list(self.people.items()):
                    if q is not p and q["name"] == s["name"]:
                        q["name"] = None
                        if now - q["seen"] > 2:
                            del self.people[k]
            for e in self.events:
                if e["key"] == p["key"]:
                    e["name"] = p["name"] or e["name"]
        for k, p in list(self.people.items()):
            lost = now - p["seen"]
            if p["spot"] and p["spot"]["sits"]:
                if lost > GHOST or lost > 5 and self.empty and now - self.empty > 15:       # nobody there after all
                    self.tell(now, "{} got up from " + the(p["spot"]["name"]), p)
                    del self.people[k]
            elif lost > 4:
                if not p.get("out") and p["real"] and at_door(p["at"]):
                    self.tell(now, "{} went out through the door", p)
                    self.left(k)
                    del self.people[k]
                    continue
                p["out"], p["spot"] = True, None
                if lost > GHOST:
                    del self.people[k]
            else:
                p["out"] = False

    def _spot(self, now, p, things):
        """Where they've settled: in a seat, or at something."""
        at, spot = p["at"], p["spot"]
        if spot:
            if math.dist(spot["at"], at) < (AWAY if spot["sits"] else REACH + 100):
                spot["off"] = None
                return
            spot["off"] = spot["off"] or now
            if now - spot["off"] < UP:
                return
            p["spot"], p["up"] = None, (now, spot) if spot["sits"] else None
        if p["up"] and now - p["up"][0] > 8:            # not only rolled the chair along
            self.tell(p["up"][0], "{} got up from " + the(p["up"][1]["name"]), p)
            p["up"] = None
        where = [q for _, q in p["track"]]
        if not p["real"] or now - p["first"] < SETTLE or p["track"][-1][0] - p["track"][0][0] < SETTLE * 0.7 or max(math.dist(where[0], q) for q in where) > 350:
            return
        mid = tuple(sum(v) / len(where) for v in zip(*where))
        saw = self._saw(now, p, mid)
        if saw == "looking":
            return
        near = sorted(((how_far(mid, t), i, t) for i, t in enumerate(things)), key=lambda n: n[:2])
        near = [t for far, _, t in near if far < REACH]
        seat = next((t for t in near if SEAT.search(t["name"].lower()) or ON.search(t["name"].lower())), None)
        if saw and saw[0] == "standing":
            seat = None
        elif saw and saw[1]:
            seat = seat if seat and set(seat["name"].split()) & set(saw[1].split()) else {"name": saw[1]}
            self.seat(saw[1], *mid)
        by = next((t for t in near if t is not seat and AT.search(t["name"].lower())), None)
        if seat:
            on = ON.search(seat["name"].lower())
            doing = ("on " if on and "bed" in on[0] or on and "matt" in on[0] else "sitting on " if on else "sitting in ") + the(seat["name"]) + (" at " + the(by["name"]) if by else "")
            again = p["up"] and p["up"][1]["name"] == seat["name"]
            p["spot"] = {"sits": True, "name": seat["name"], "at": mid, "since": p["up"][1]["since"] if again else now - SETTLE, "doing": doing, "off": None}
            if not again:
                self.tell(now - SETTLE, "{} sat down " + ("on " if on else "in ") + the(seat["name"]), p)
            p["up"] = None
            return
        t = by or next((t for t in near if not NOT_BY.search(t["name"].lower())), None)
        if t:
            p["spot"] = {"sits": False, "name": t["name"], "at": mid, "since": now - SETTLE, "doing": ("at " if t is by else "by ") + the(t["name"]), "off": None}

    def _saw(self, now, p, mid):
        """What the camera saw of them here: "looking" while it's at it, None when it can't say."""
        s = p.get("saw")
        if s and math.dist(s["at"], mid) < 700 and now - s["t"] < 1800:
            return "looking" if s["busy"] and now - s["t"] < WAIT else s["got"]
        if not self.look or now - self.looked < LOOK or sum(now - q["seen"] < 1 for q in self.people.values()) != 1:
            return None
        self.looked, s = now, {"at": mid, "t": now, "busy": True, "got": None}
        p["saw"] = s

        def go():
            try:
                s["got"] = self.look()
            except Exception as e:
                log.info("no look: %s", e)
            s["busy"] = False
        threading.Thread(target=go, daemon=True, name="posture").start()
        return "looking"

    # ---- things ---------------------------------------------------------------------------------------------
    def _doors(self, now, things):
        for t in things:
            if t["kind"] != "door" or not t["state"]:
                continue
            d = self.doors.setdefault(t["id"], {"state": t["state"], "since": None, "next": t["state"], "at": now})
            if t["state"] != d["next"]:
                d["next"], d["at"] = t["state"], now
            elif d["state"] != d["next"] and now - d["at"] > 3:
                d["state"], d["since"] = d["next"], d["at"]
                self.tell(d["at"], f"{the(t['name'])} was {'opened' if d['state'] == 'open' else 'closed'}")

    def _moved(self, now, things):
        for t in things:
            if t["line"] or t["kind"] in ("wall", "door", "window") or not t["still"] or any(math.dist(p["at"], (t["x"], t["y"])) < 1200 and now - p["seen"] < GHOST for p in self.people.values()):
                continue
            was = self.stood.get(t["id"])
            if was and abs(was[2] - t["w"]) < 0.3 * was[2] + 50 and math.dist(was[:2], (t["x"], t["y"])) > 600:
                self.tell(now, f"{the(t['name'])} was moved")
            self.stood[t["id"]] = (t["x"], t["y"], t["w"])

    # ---- told -----------------------------------------------------------------------------------------------
    def json(self, now=None):
        """{"now": [{"id", "name", "x", "y", "doing", "sits", "thing", "since_s"}], "lately": [{"text", "ago_s"}], newest first}.
        id: the radar's number for them, null while it has lost them; thing: what's left of their seat on the map."""
        now = time.monotonic() if now is None else now
        things = things_of(self.room())
        with self.lock:
            out = []
            for p in self.people.values():
                s = p["spot"]
                if s:
                    left = next((t["id"] for t in things if s["sits"] and t["name"] == s["name"] and how_far(s["at"], t) < AWAY), None)
                    out.append({"id": p["id"] if now - p["seen"] < 2 else None, "name": p["name"] or "", "x": round(s["at"][0]), "y": round(s["at"][1]), "doing": s["doing"],
                                "sits": s["name"] if s["sits"] else "", "thing": left, "since_s": round(now - s["since"])})
            return {"now": out, "lately": [{"text": (e["text"].replace("{}", e["name"] or "someone", 1)), "ago_s": round(now - e["at"])}
                                          for e in sorted(self.events, key=lambda e: -e["at"]) if now - e["at"] < 6 * 3600][:12]}
