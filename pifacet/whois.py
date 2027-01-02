"""Who the people on the radar are: the camera's picture goes to the tool server now and then, and a face it knows
gives its name to whoever the radar has in that direction. The name stays with them while the radar can follow
them (and a while after when they kept still: it loses people who sit), goes when they do, and is checked again every minute.

Names are only ever in memory, no picture is kept, here or by the tool server (POST /faces/peek), and a face
nobody knows stays "someone". The camera has to be lined up with the lidar (roomeyes.py), whose front is the
radar's too. Pure Python: tests/test_whois.py.
"""
import json
import logging
import math
import os
import threading
import time
import urllib.request

log = logging.getLogger("whois")
STEP, LOST, GONE = 900, 600, 8     # mm one person moves between two steps at most; seconds someone lost is remembered: sitting still, and when they walked
SOON, LATER, AGAIN = 6, 25, 60     # seconds between looks: someone new, after TRIES without luck, and to be sure it's still them
TRIES = 8


def bearing(cx, cy, pose, w, h, mirrored=False):
    """Which way (degrees clockwise from the front) a spot of the picture is; cx and cy as shares of it."""
    f = w / 2 / math.tan(math.radians(pose["fov"] / 2))
    right, up, p = (cx - 0.5) * w / f * (-1 if mirrored else 1), (0.5 - cy) * h / f, math.radians(pose["pitch"])
    return pose["yaw"] + math.degrees(math.atan2(right, math.cos(p) - up * math.sin(p)))


def match(faces, people, pose, w, h, mirrored=False):
    """Whose face is whose: {person's key: name or None}, for [{"name", "box": [x, y, w, h]}] and {key: (x, y)}."""
    pairs = []
    for i, face in enumerate(faces):
        x, y, fw, fh = face["box"]
        way = bearing(x + fw / 2, y + fh / 2, pose, w, h, mirrored)
        for k, (px, py) in people.items():
            dx, dy = px - pose["x"], py - pose["y"]
            off = abs((math.degrees(math.atan2(dx, dy)) - way + 180) % 360 - 180)
            if off < max(12, math.degrees(math.atan2(600, math.hypot(dx, dy)))):      # close by, a head is well off where the radar has the body
                pairs.append((off, i, k))
    out, used = {}, set()
    for _, i, k in sorted(pairs):
        if i not in used and k not in out:
            used.add(i)
            out[k] = faces[i].get("name")
    return out


class Who:
    """people() -> [{"id", "x_cm", "y_cm", ...}] from the radar; picture() -> JPEG; camera() -> how it looks (pieye's App.view);
    eyes() -> {"pose", "aligned", "faces"}; ask(jpeg) -> faces."""

    def __init__(self, people, picture, camera, eyes, ask=None):
        self.people, self.picture, self.camera, self.eyes, self.ask = people, picture, camera, eyes, ask or peek
        self.tracks, self.next, self.at, self.lock = {}, 1, -1e9, threading.Lock()

    def start(self):
        threading.Thread(target=self._run, daemon=True, name="whois").start()
        return self

    def _run(self):
        while True:
            time.sleep(0.5)
            try:
                self.step(time.monotonic())
            except Exception as e:
                self.at = time.monotonic() + LATER      # the tool server's away: no hurry
                log.info("no names: %s", e)

    def follow(self, now):
        """Keeps up with who's who on the radar, whatever number it gives them."""
        seen = self.people()
        with self.lock:
            # lost on their feet, they've left: the next one there is somebody else
            self.tracks = {k: t for k, t in self.tracks.items() if now - t["seen"] < (LOST if t["name"] and t["seen"] - t.get("walked", -1e9) > 3 else GONE if t["name"] else 5)}
            pairs = sorted((math.dist((p["x_cm"] * 10, p["y_cm"] * 10), t["at"]), k, i) for i, p in enumerate(seen) for k, t in self.tracks.items())
            mine, taken = {}, set()
            for far, k, i in pairs:
                if i not in mine and k not in taken and far < STEP:
                    mine[i] = k
                    taken.add(k)
            for i, p in enumerate(seen):
                k = mine.get(i)
                if k is None:
                    k, self.next = self.next, self.next + 1
                    self.tracks[k] = {"name": None, "tries": 0, "asked": -1e9, "born": now}
                self.tracks[k].update(at=(p["x_cm"] * 10, p["y_cm"] * 10), seen=now, id=p["id"], moving=bool(p.get("speed_cms")))
                if p.get("speed_cms"):
                    self.tracks[k]["walked"] = now
            if len(seen) == 1:                        # an echo off a wall had their name, and it's gone: the one who's left is them
                one = next(t for t in self.tracks.values() if t["seen"] == now)
                was = next((t for t in self.tracks.values() if t["name"] and 2 <= now - t["seen"] < 60 and t["seen"] - one["born"] < 6 and math.dist(t["at"], one["at"]) < 2000), None)
                if was and not one["name"]:
                    one.update(name=was["name"], asked=-1e9)
                    was["name"] = None
            return {k: t for k, t in self.tracks.items() if t["seen"] == now}

    def step(self, now):
        here, how = self.follow(now), self.eyes()
        if not (how["aligned"] and how["faces"]):
            for t in here.values():
                t["name"] = None
            return
        if now - self.at < SOON or not any(now - t["asked"] >= (AGAIN if t["name"] else SOON if t["tries"] < TRIES else LATER) for t in here.values()):
            return
        cam = self.camera()
        jpeg = self.picture() if cam["ok"] else None
        self.at = now
        if not jpeg:
            return
        faces = self.ask(jpeg)
        found = match(faces, {k: t["at"] for k, t in here.items()}, how["pose"], *cam["size"], cam["mirrored"])
        with self.lock:
            for k, t in here.items():
                t["asked"] = now
                if found.get(k):
                    for o in self.tracks.values():      # nobody's in two places
                        if o["name"] == found[k]:
                            o["name"] = None
                    t.update(name=found[k], tries=0)
                else:
                    t["tries"] += 1                     # turned away, or nobody it knows: keeps the name it had

    def left(self, key):
        """They went out: whoever the radar has there next isn't them."""
        with self.lock:
            self.tracks.pop(key, None)

    def here(self):
        """Everybody the radar has right now, each with a key that stays theirs: [{"key", "id", "name", "x", "y", "moving"}] (mm)."""
        with self.lock:
            return [{"key": k, "id": t["id"], "name": t["name"], "x": t["at"][0], "y": t["at"][1], "moving": t["moving"]} for k, t in self.tracks.items() if time.monotonic() - t["seen"] < 1.2]

    def named(self, people):
        """The radar's people, with "name" on those it knows."""
        with self.lock:
            names = {t["id"]: t["name"] for t in sorted(self.tracks.values(), key=lambda t: t["seen"]) if t["name"] and time.monotonic() - t["seen"] < 3}
        return [{**p, "name": names[p["id"]]} if p["id"] in names else p for p in people]


def peek(jpeg, url="http://127.0.0.1:8282"):
    """The faces in a picture, from this Pi's own tool server, which keeps nothing of it."""
    head = {"Content-Type": "image/jpeg"}
    for name in ("facet-mcp", "mcp-server"):
        try:
            with open(os.path.expanduser(f"~/.config/{name}/admin-key")) as f:
                head["Authorization"] = "Bearer " + f.read().strip()
            break
        except OSError:
            pass
    with urllib.request.urlopen(urllib.request.Request(url + "/faces/peek", jpeg, head), timeout=15) as r:
        return [f for f in json.load(r)["faces"] if f.get("box")]
