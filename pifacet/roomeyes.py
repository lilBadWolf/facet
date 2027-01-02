"""Names for what a lidar measures, from the camera beside it: where each thing on the room map (roommap.py)
falls in the picture is worked out from how the camera stands, the vision model is asked what's there, and
its answers go on the map as guesses until someone accepts them. Walls, doors and windows too.

How the camera stands (the "pose") is from the lidar: yaw in degrees clockwise from the front mark, pitch up,
x, y and z in mm (right, ahead, up), fov the picture's width in degrees. The Sensors page lines them up.
People are never named or kept, and neither are the pictures. Pure Python and Pillow: tests/test_roomeyes.py.
"""
import base64
import io
import json
import logging
import math
import os
import re
import threading
import time
import urllib.request

log = logging.getLogger("roomeyes")
POSE = {"yaw": 0.0, "pitch": 0.0, "fov": 102.0, "x": 0.0, "y": 0.0, "z": 0.0}
LIMITS = {"yaw": (-180, 180), "pitch": (-60, 60), "fov": (30, 130), "x": (-1000, 1000), "y": (-1000, 1000), "z": (-1000, 1000)}
KINDS = ("wall", "door", "window", "furniture", "object")
DARK = 10                          # average brightness (0 to 255) not worth a look
SETTLED = 90                       # seconds a thing stands before it's worth a look
GAP, BACKOFF = 600, 3600           # between looks of its own: after one that taught it something, and after one that didn't
MOST = 18                          # marks in one picture
PEOPLE = re.compile(r"\b(person|people|man|woman|boy|girl|child|kid|baby|human|face|someone|somebody|guy|lady)\b", re.I)
SEATS = re.compile(r"\b(chair|sofa|couch|recliner|stool|bed)\b")      # named with somebody in it too: it only stirs because of them
NOT_EYES = re.compile(r"embed|tts|stt|speech|whisper|parakeet|kokoro|rerank|markitdown", re.I)

# One question each: asked both at once, the model names the things noticeably worse.
ASK = """A distance scanner beside this camera measured the things in front of it. In the picture each has a number on a yellow \
bracket, which covers the thing's width at the scanner's height. What is each one? Use the picture and the measured width and \
distance; when two things are at the same place in the picture, the distance says which one is meant.
{rows}
Answer with JSON only: [{{"n": number, "name": "short everyday name", "kind": "wall" | "door" | "window" | "furniture" | "object" | \
"person" | "unknown", "sure": 0 to 100}}], one for each number. Use unknown rather than guessing."""
ASK_WAYS = """This is a picture from a camera in a room. Where are the room's own doors, doorways and windows? Answer with JSON only: \
[{"name": "door" | "window", "box": [left, top, right, bottom] in thousandths of the picture}], or [] if there are none."""
ASK_SITS = """This is a picture from a camera in a room, with one person in it. Is the person sitting, standing or lying, and on what? A chair's \
back or arms behind or beside them tell too, when only a part of them is in the picture. Answer with JSON only: \
{"posture": "sitting" | "standing" | "lying" | "unknown", "on": "chair, office chair, couch... or nothing", "sure": 0 to 100}. Say nothing else about them."""
WIDTHS = {"door": (450, 1700), "window": (300, 3500)}      # mm: anything else isn't one


def project(p, pose, w, h, mirrored=False):
    """Where a point of the lidar's slice (mm) is in a picture of w x h, or None behind the camera."""
    yaw, pitch = math.radians(pose["yaw"]), math.radians(pose["pitch"])
    f = w / 2 / math.tan(math.radians(pose["fov"] / 2))
    dx, dy, up = p[0] - pose["x"], p[1] - pose["y"], -pose["z"]
    right, ahead = dx * math.cos(yaw) - dy * math.sin(yaw), dx * math.sin(yaw) + dy * math.cos(yaw)
    deep = ahead * math.cos(pitch) + up * math.sin(pitch)
    if deep < 50:
        return None
    x = f * right / deep
    return w / 2 + (-x if mirrored else x), h / 2 - f * (up * math.cos(pitch) - ahead * math.sin(pitch)) / deep


def marks(room, pose, w, h, mirrored=False):
    """What of the map is in the picture: [{"id" | "wall", "left", "right", "y", "mm", "wide"}], left to right."""
    out = []

    def add(pts, wide, mm, **who):
        got = [q for q in (project(p, pose, w, h, mirrored) for p in pts) if q and 0 <= q[0] < w]
        if len(got) >= max(2, len(pts) / 2):
            xs = [x for x, _ in got]
            out.append({**who, "left": max(0, min(xs) - 6), "right": min(w, max(xs) + 6), "mm": mm, "wide": wide,
                        "y": max(30, min(h - 30, sum(y for _, y in got) / len(got)))})
    for t in room["things"]:
        if t["here"] and len(t["pts"]) >= 3:
            add(t["pts"], t["w"], math.hypot(t["x"], t["y"]), id=t["id"], moving=t["moving"] or t["person"])
    for x1, y1, x2, y2 in room["walls"]:
        if math.dist((x1, y1), (x2, y2)) >= 500:
            add([(x1 + (x2 - x1) * i / 12, y1 + (y2 - y1) * i / 12) for i in range(13)], math.dist((x1, y1), (x2, y2)),
                math.hypot((x1 + x2) / 2, (y1 + y2) / 2), wall=[x1, y1, x2, y2])
    out = sorted(out, key=lambda m: m["mm"] / (m["wide"] + 100))[:MOST]      # the ones that fill most of the view
    return sorted(out, key=lambda m: m["left"])


def drawn(jpeg, room, pose, mirrored=False, only=None):
    """(the picture with its marks as base64 JPEG, the marks, the picture without them), or (None, why not, None)."""
    from PIL import Image, ImageDraw, ImageFont, ImageStat
    im = Image.open(io.BytesIO(jpeg)).convert("RGB")
    if ImageStat.Stat(im.convert("L")).mean[0] < DARK:
        return None, "It's too dark to see.", None
    im.thumbnail((1280, 1280))
    plain = io.BytesIO()
    im.save(plain, "JPEG", quality=85)
    found = marks(room, pose, *im.size, mirrored)
    if only is not None and not any(only(m) for m in found):
        found = []
    if not found:
        return None, "Nothing on the map is in the camera's view.", None
    d, font = ImageDraw.Draw(im), ImageFont.load_default(20)
    for n, m in enumerate(found, 1):
        y = m["y"] - n % 3 * 26
        for line in ((m["left"], y, m["right"], y), (m["left"], y - 8, m["left"], y + 8), (m["right"], y - 8, m["right"], y + 8)):
            d.line(line, fill="yellow", width=3)
        x = (m["left"] + m["right"]) / 2
        d.rectangle((x - 14, y - 12, x + 14, y + 12), fill="black")
        d.text((x, y), str(n), fill="yellow", font=font, anchor="mm")
    b = io.BytesIO()
    im.save(b, "JPEG", quality=88)
    return base64.b64encode(b.getvalue()).decode(), found, base64.b64encode(plain.getvalue()).decode()


def question(found):
    return ASK.format(rows="\n".join(f"{n}: {m['wide'] / 10:.0f} cm wide, {m['mm'] / 1000:.1f} m away" for n, m in enumerate(found, 1)))


def sits(text):
    """The model's words -> ("sitting" | "standing" | "lying", what on or ""), or None when it isn't sure."""
    m = re.search(r'"posture"\s*:\s*"(sitting|standing|lying)"\s*,\s*"on"\s*:\s*"([^"]*)"\s*,\s*"sure"\s*:\s*(\d+)', text)
    if not m or int(m[3]) < 70:
        return None
    on = " ".join(m[2].lower().split())[:40]
    return m[1], re.sub(r"^(the|a|an) ", "", on) if SEATS.search(on) else ""


def muddled(text, found):
    """One answer for nearly everything: something's in front of the camera, and it's only guessing."""
    said = re.findall(r'"name"\s*:\s*"([^"]*)"', text)
    return len(found) >= 6 and max((said.count(n) for n in set(said) if n != "unknown"), default=0) > 0.5 * len(found)


def answers(text, found):
    """The model's words -> [(mark, name, kind)]: the sure ones, without people or what something nearer hides."""
    got = {}
    for n, name, kind, sure in re.findall(r'"n"\s*:\s*(\d+)\s*,\s*"name"\s*:\s*"([^"]*)"\s*,\s*"kind"\s*:\s*"([^"]*)"\s*,\s*"sure"\s*:\s*(\d+)', text):
        name = " ".join(name.lower().split())[:40]
        if 1 <= int(n) <= len(found) and name and int(sure) >= 60:
            got[int(n) - 1] = (name, "person" if PEOPLE.search(name) or kind == "person" else kind)
    out = []
    for i, (name, kind) in sorted(got.items()):
        m = found[i]

        def hides(o, other):                          # the same thing, at the same place in the picture, well in front of it
            return other[0] == name and o["mm"] < m["mm"] - 500 and o["left"] - 90 < m["right"] and m["left"] < o["right"] + 90
        if kind in KINDS and name != "unknown" and (not m.get("moving") or SEATS.search(name)) and not any(hides(found[j], g) for j, g in got.items() if j != i):
            out.append((m, name, kind))
    return out


def openings(text, room, pose, w, h, mirrored=False):
    """The doors and windows in the model's words, where the room's own edge is behind them: [(kind, [x1, y1, x2, y2])]."""
    at = []
    for d, mm in enumerate(room["mm"]):
        if mm:
            a = math.radians(d + 0.5)
            p = (math.sin(a) * mm, math.cos(a) * mm)
            q = project(p, pose, w, h, mirrored)
            if q and 0 <= q[0] < w:
                at.append((q[0] * 1000 / w, p, mm))
    out = []
    for kind, left, right in re.findall(r'"name"\s*:\s*"(door|window)(?:way)?"\s*,\s*"box"\s*:\s*\[\s*(\d+)\s*,\s*\d+\s*,\s*(\d+)', text):
        got = [(p, mm) for x, p, mm in sorted(at) if int(left) <= x <= int(right)]
        if len(got) < 3:
            continue
        mid = sorted(mm for _, mm in got)[len(got) // 2]                 # something in front of a part of it
        flat = [p for p, mm in got if abs(mm - mid) < 0.15 * mid + 100]
        line = (flat[0], flat[-1]) if len(flat) >= 3 and len(flat) >= len(got) / 2 else ((0, 0), (0, 0))
        (ax, ay), (bx, by) = line
        across = abs(ax * by - ay * bx) / (math.dist(*line) * math.hypot((ax + bx) / 2, (ay + by) / 2) or 1)
        if WIDTHS[kind][0] <= math.dist(*line) <= WIDTHS[kind][1] and across > 0.4:      # one seen edge-on is a mistake
            out.append((kind, [round(v) for p in line for v in p]))
    return out


class Eyes:
    """Looks when asked, and by itself when something new has come to stand in view."""

    def __init__(self, room, picture, camera, path, servers):
        self.room, self.picture, self.camera, self.path, self.servers = room, picture, camera, path, servers
        self.cfg = {"pose": dict(POSE), "aligned": False, "auto": True, "faces": True}
        self.busy, self.last, self.at, self.wait = False, "", 0.0, 0.0
        self.tried = {}                               # thing -> when it was last asked about
        self.lock, self.go = threading.Lock(), threading.Event()
        try:
            with open(path) as f:
                was = json.load(f)
            self.cfg = {"pose": {**POSE, **{k: float(was["pose"][k]) for k in POSE if k in was["pose"]}},
                        "aligned": bool(was.get("aligned")), "auto": bool(was.get("auto", True)), "faces": bool(was.get("faces", True))}
        except (OSError, ValueError, KeyError, TypeError):
            pass

    def start(self):
        threading.Thread(target=self._run, daemon=True, name="roomeyes").start()
        return self

    def json(self):
        return {**self.cfg, "busy": self.busy, "last": self.last, "last_s": round(time.monotonic() - self.at) if self.at else None,
                "mirrored": self.camera()["mirrored"]}

    def set(self, b):
        """{"pose": {...}} lines the camera up, {"auto": bool}, {"faces": bool}: the names of people on
        the radar (whois.py), {"look": true}."""
        pose = b.get("pose")
        if pose is not None:
            if not isinstance(pose, dict) or any(k not in POSE or isinstance(v, bool) or not isinstance(v, (int, float))
                                                 or not LIMITS[k][0] <= v <= LIMITS[k][1] for k, v in pose.items()):
                raise ValueError("the pose is yaw, pitch, fov, x, y and z")
            self.cfg = {**self.cfg, "pose": {**self.cfg["pose"], **pose}, "aligned": True}
            self.tried = {}
        for k in ("auto", "faces"):
            if isinstance(b.get(k), bool):
                self.cfg = {**self.cfg, k: b[k]}
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path + ".new", "w") as f:
            json.dump(self.cfg, f)
        os.replace(self.path + ".new", self.path)
        if b.get("look") is True:
            if not self.cfg["aligned"]:
                raise ValueError("line the camera up with the map first")
            self.busy = True
            self.go.set()
        return self.json()

    def _run(self):
        while True:
            asked = self.go.wait(20)
            self.go.clear()
            try:
                if asked or self._due():
                    self.busy = True
                    self.look(everything=asked)
            except Exception as e:                    # the camera or the model is away: another time
                self.last, self.at, self.wait = "The vision model didn't answer.", time.monotonic(), GAP
                log.warning("look: %s", e)
            finally:
                self.busy = False

    def _new(self, room):
        """Things worth asking about: nobody named them, no settled guess, been there a while, not asked lately."""
        now = time.monotonic()
        return {t["id"] for t in room["things"] if t["here"] and not t["moving"] and not t["person"] and not t["name"] and t["votes"] < 2 and t["stood"] >= SETTLED
                and now - self.tried.get(t["id"], -1e9) > BACKOFF}

    def _due(self):
        if not (self.cfg["auto"] and self.cfg["aligned"]) or self.at and time.monotonic() - self.at < self.wait:
            return False
        room, cam = self.room.json(), self.camera()
        if room["moved"] or room["seconds"] < 120 or not cam["ok"]:
            return False
        new = self._new(room)
        found = marks(room, self.cfg["pose"], *cam["size"], cam["mirrored"])
        if sum(m["right"] - m["left"] for m in found if m.get("moving") and m["mm"] < 2000) > cam["size"][0] / 4:
            return False                              # somebody's in the way
        return any(m.get("id") in new for m in found)

    def look(self, everything=False):
        """One look. everything: also what it has settled on already."""
        with self.lock:
            room, cam = self.room.json(), self.camera()
            if room["moved"]:
                self.last, self.at = "The lidar seems to have been moved.", time.monotonic()
                return
            jpeg = self.picture()
            new = self._new(room)
            named = {t["id"] for t in room["things"] if t["name"]}
            picture, found, plain = drawn(jpeg, room, self.cfg["pose"], cam["mirrored"],
                                   lambda m: "wall" in m or m["id"] not in named if everything else m.get("id") in new) if jpeg else (None, "The camera didn't answer.", None)
            if not picture:
                self.last, self.at, self.wait = found, time.monotonic(), GAP
                return
            said = self._ask(question(found), picture)
            if muddled(said, found):
                self.last, self.at, self.wait = "Something's in the way of the camera.", time.monotonic(), GAP
                return
            got = answers(said, found)
            ways = openings(self._ask(ASK_WAYS, plain), room, self.cfg["pose"], *cam["size"], cam["mirrored"])
            now = time.monotonic()
            for m in found:
                if "id" in m:
                    self.tried[m["id"]] = now if everything else now - BACKOFF + GAP
            self.tried = {i: t for i, t in self.tried.items() if now - t < BACKOFF}
            for m, name, kind in got:
                self.room.guess(name, kind, i=m.get("id"), wall=m.get("wall"))
            for kind, line in ways:
                self.room.guess(kind, kind, wall=line)
            self.room.keep()
            self.last, self.at, self.wait = f"Made out {len(got)} of {len(found)} things" + (f", and {len(ways)} {'door or window' if len(ways) == 1 else 'doors and windows'}." if ways else "."), now, GAP if got else BACKOFF
            log.info("looked: %d of %d things", len(got), len(found))

    def posture(self):
        """Whether the one person in view sits, and on what (see sits()); None when it can't tell. Nothing of it is kept."""
        from PIL import Image, ImageStat
        if not (self.cfg["auto"] and self.cfg["aligned"]) or not self.camera()["ok"] or self.busy:
            return None
        jpeg = self.picture()
        if not jpeg:
            return None
        im = Image.open(io.BytesIO(jpeg)).convert("RGB")
        if ImageStat.Stat(im.convert("L")).mean[0] < DARK:
            return None
        im.thumbnail((1024, 1024))
        b = io.BytesIO()
        im.save(b, "JPEG", quality=85)
        return sits(self._ask(ASK_SITS, base64.b64encode(b.getvalue()).decode()))

    def _ask(self, text, picture):
        bad = None
        for base, model in self.servers():
            try:
                if not model:
                    with urllib.request.urlopen(base + "/v1/models", timeout=4) as r:
                        model = next(m["id"] for m in json.load(r)["data"] if not NOT_EYES.search(m["id"]))
                body = {"model": model, "temperature": 0.1, "max_tokens": 1200, "chat_template_kwargs": {"enable_thinking": False},
                        "messages": [{"role": "user", "content": [{"type": "text", "text": text},
                                     {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + picture}}]}]}
                req = urllib.request.Request(base + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
                with urllib.request.urlopen(req, timeout=120) as r:
                    return json.load(r)["choices"][0]["message"]["content"] or ""
            except (OSError, ValueError, KeyError, StopIteration, IndexError) as e:
                bad = e
        raise OSError(f"no vision model answered ({bad})")


def house_servers(path="~/.config/pifacet/servers.json"):
    """The house's model servers with a vision model: {"models": [...], "vision": "its name"} (the name is optional)."""
    try:
        with open(os.path.expanduser(path)) as f:
            j = json.load(f)
        got = j.get("models") or []
        return [(str(u).rstrip("/"), str(j.get("vision") or "")) for u in ([got] if isinstance(got, str) else got)]
    except (OSError, ValueError, AttributeError):
        return []
