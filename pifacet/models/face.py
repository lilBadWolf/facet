"""The dashboard's Face tab: settings for the Facet on the Pi's screen.

The face keeps its settings where every Facet web face does, in its browser's localStorage. Here
that browser is the kiosk's Chromium, so this reads and writes them through its DevTools port
(127.0.0.1:9222, local only) and reloads the page to apply them. The room can go to the camera
(pieye, :8081) too, and a persona pack replaces ~/pifacet/pack.json (deploys keep it).
"""
import json
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

from aiohttp import ClientError, ClientSession, ClientTimeout, web

import wakeword

CDP = "http://127.0.0.1:9222"
FACE = "127.0.0.1:8080"
EYE = "http://127.0.0.1:8081"
WAKE = f"http://127.0.0.1:{wakeword.PORT}"
PIFACET = Path.home() / "pifacet"

# This device's own settings (the face app's Devices page, "This computer"): kept in the kiosk's
# localStorage, applied by the page as they change (its storage event).
LOCAL_KEYS = ["facet.volume", "facet.idleVolume", "facet.captions", "facet.followup", "facet.idle",
              "facet.switch", "facet.gifs", "facet.toolsMode", "facet.wake", "facet.music", "facet.smalltalk"]
BACKLIGHT = Path("/sys/class/backlight")
DISPLAY_FILE = Path.home() / ".config/pifacet/display.json"

STATE_JS = """(() => ({
  local: Object.fromEntries(%s.map((k) => [k, localStorage.getItem(k)])),
  settings: JSON.parse(localStorage.getItem('facet.settings') || '{}'),
  persona: localStorage.getItem('facet.persona') || '',
  awake: !document.getElementById('sleep').hidden,
  status: document.getElementById('status').textContent,
}))()""" % json.dumps(LOCAL_KEYS)


def backlight():
    """The screen's backlight: (brightness file, max), or None without one."""
    for d in sorted(BACKLIGHT.glob("*")):
        try:
            return d / "brightness", int((d / "max_brightness").read_text())
        except (OSError, ValueError):
            continue
    return None


def brightness() -> int | None:
    """The backlight as a percentage."""
    b = backlight()
    if not b:
        return None
    try:
        return round(int(b[0].read_text()) * 100 / b[1])
    except (OSError, ValueError):
        return None


def set_brightness(pct: int, keep: bool = True):
    b = backlight()
    if not b:
        raise FaceError("this screen has no backlight to set")
    pct = max(5, min(100, int(pct)))
    try:
        b[0].write_text(str(max(1, round(pct * b[1] / 100))))
    except OSError as e:
        raise FaceError(f"can't set the backlight ({e.strerror})")
    if keep:
        DISPLAY_FILE.parent.mkdir(parents=True, exist_ok=True)
        DISPLAY_FILE.write_text(json.dumps({"brightness": pct}))


def restore_brightness():
    """The brightness saved here, set again (the backlight starts at full after a reboot)."""
    try:
        set_brightness(json.loads(DISPLAY_FILE.read_text())["brightness"], keep=False)
    except (OSError, ValueError, KeyError, FaceError):
        pass


class FaceError(Exception):
    pass


def fail(status, msg):
    return web.json_response({"error": msg}, status=status)


def urls(value, what):
    """One URL a line (or a list) -> a clean list; raises FaceError on one that isn't http(s)."""
    items = value if isinstance(value, list) else str(value or "").splitlines()
    out = []
    for u in (str(x).strip().rstrip("/") for x in items):
        if not u:
            continue
        p = urlsplit(u)
        if p.scheme not in ("http", "https") or not p.netloc or " " in u:
            raise FaceError(f"{what}: {u!r} isn't an http:// address")
        out.append(u)
    return out


class Face:
    async def run_js(self, expr, timeout=8):
        try:
            async with ClientSession(timeout=ClientTimeout(total=timeout)) as s:
                async with s.get(f"{CDP}/json") as r:
                    pages = await r.json(content_type=None)
                page = next((p for p in pages if p.get("type") == "page" and FACE in p.get("url", "")), None)
                if not page:
                    raise FaceError("the face isn't open on the screen")
                async with s.ws_connect(page["webSocketDebuggerUrl"], max_msg_size=0) as ws:
                    await ws.send_json({"id": 1, "method": "Runtime.evaluate",
                                        "params": {"expression": expr, "awaitPromise": True, "returnByValue": True}})
                    async for m in ws:
                        j = json.loads(m.data)
                        if j.get("id") == 1:
                            res = j.get("result", {})
                            if "exceptionDetails" in res:
                                raise FaceError(res["exceptionDetails"].get("text", "the page refused"))
                            return res.get("result", {}).get("value")
        except (ClientError, OSError, TimeoutError) as e:
            raise FaceError(f"can't reach the screen's browser ({e.__class__.__name__}): is pifacet-kiosk running?")
        raise FaceError("the screen's browser closed the connection")

    async def eye(self, method, path, body=None):
        try:
            async with ClientSession(timeout=ClientTimeout(total=5)) as s:
                async with s.request(method, EYE + path, json=body) as r:
                    j = await r.json(content_type=None)
                    if r.status != 200:
                        raise FaceError(f"the camera said: {j.get('error', r.status)}")
                    return j
        except (ClientError, OSError, TimeoutError, ValueError):
            raise FaceError("the camera (pieye) isn't answering")

    @staticmethod
    def pack():
        try:
            with open(PIFACET / "web" / "pack.json", encoding="utf-8") as f:
                p = json.load(f)
        except (OSError, ValueError):
            return {"personas": [], "servers": [], "tools": "", "default": ""}
        s = p.get("settings", {})
        servers = [x for x in {s.get(k, {}).get("base_url") for k in ("omlx", "llm", "stt", "tts")} if x]
        return {"personas": [{"id": x.get("id"), "name": x.get("name") or x.get("id"), "available": x.get("available") is not False}
                             for x in p.get("personas", [])],
                "servers": servers, "tools": s.get("tools", {}).get("url", ""),
                "default": s.get("default_persona", ""),
                "idle": s.get("idle") or {}, "toolsMode": (s.get("tools") or {}).get("mode", "all"),
                "custom": (PIFACET / "pack.json").exists()}

    # ---- routes --------------------------------------------------------------------------------
    async def get(self, request):
        out = {"pack": self.pack(), "brightness": brightness()}
        try:
            out["face"] = await self.run_js(STATE_JS)
        except FaceError as e:
            out["face_error"] = str(e)
        try:
            info = await self.eye("GET", "/api/info")
            out["camera"] = {"name": info.get("name"), "room": info.get("room"), "pin": info.get("pin"),
                             "ip": (info.get("wifi") or {}).get("ip", "")}   # .local doesn't resolve everywhere
        except FaceError as e:
            out["camera_error"] = str(e)
        return web.json_response(out)

    async def save(self, request):
        try:
            b = await request.json()
            change = {
                "facetName": str(b.get("facetName", "")).strip()[:40],
                "facetRoom": str(b.get("facetRoom", "")).strip()[:40],
                "moves": bool(b.get("moves")),
                "home": str(b.get("home", "")).strip()[:80],
                "servers": urls(b.get("servers"), "Model servers"),
                "fallback": bool(b.get("fallback")),
                "toolServers": urls(b.get("toolServers"), "Tool servers"),
            }
            persona = str(b.get("persona", ""))
            if persona and persona not in {p["id"] for p in self.pack()["personas"]}:
                raise FaceError(f"no persona {persona!r} in the pack")
            # Blank lists mean "the pack's own"; keys already saved for a server are kept.
            js = """(() => {
  const v = %s, s = JSON.parse(localStorage.getItem('facet.settings') || '{}');
  const keyed = (list, old) => list.map((url) => ({ url, key: (old || []).find((o) => o.url === url)?.key || '' }));
  for (const k of ['facetName', 'facetRoom', 'moves', 'home']) if (v[k]) s[k] = v[k]; else delete s[k];
  if (v.servers.length) { s.servers = keyed(v.servers, s.servers); s.fallback = v.fallback; } else { delete s.servers; delete s.fallback; }
  if (v.toolServers.length) s.toolServers = keyed(v.toolServers, s.toolServers); else delete s.toolServers;
  delete s.order; delete s.toolOrder;
  localStorage.setItem('facet.settings', JSON.stringify(s));
  if (v.persona) localStorage.setItem('facet.persona', v.persona);
  setTimeout(() => location.reload(), 100);
  return true;
})()""" % json.dumps({**change, "persona": persona})
            await self.run_js(js)
            note = ""
            if b.get("cameraRoom"):
                try:
                    await self.eye("POST", "/api/device", {"room": change["facetRoom"]})
                except FaceError as e:
                    note = f" (camera's room not changed: {e}; set it on the Camera tab)"
            return web.json_response({"ok": True, "note": note})
        except FaceError as e:
            return fail(400, str(e))
        except (ValueError, AttributeError):
            return fail(400, "expected a JSON object")

    async def power(self, request):
        try:
            on = bool((await request.json()).get("on"))
            js = ("(() => { const b = document.getElementById(%s); if (!b.hidden || %s) b.click(); return true; })()"
                  % (json.dumps("power" if on else "sleep"), "true" if on else "false"))
            await self.run_js(js)
            return web.json_response({"ok": True})
        except FaceError as e:
            return fail(503, str(e))

    async def reload(self, request):
        try:
            await self.run_js("setTimeout(() => location.reload(), 100), true")
            return web.json_response({"ok": True})
        except FaceError as e:
            return fail(503, str(e))

    async def upload_pack(self, request):
        try:
            raw = await request.read()
            p = json.loads(raw)
            ok = isinstance(p, dict) and isinstance(p.get("personas"), list) and p["personas"] \
                and all(isinstance(x, dict) and x.get("id") for x in p["personas"])
            if not ok:
                return fail(400, "that isn't a persona pack (no personas in it)")
        except ValueError:
            return fail(400, "that file isn't JSON")
        for path in (PIFACET / "pack.json", PIFACET / "web" / "pack.json"):
            tmp = path.with_suffix(".json.tmp")
            tmp.write_bytes(raw)
            os.replace(tmp, path)
        note = ""
        try:
            await self.run_js("setTimeout(() => location.reload(), 100), true")
        except FaceError as e:
            note = f" (the screen will show it when it next loads: {e})"
        return web.json_response({"ok": True, "personas": len(p["personas"]), "note": note})

    async def personas(self, request):
        """Which of the pack's personas the screen offers: {"hidden": [ids]}. Kept in the pack itself
        ("available": false, as the Studio's "Available in the face" does), so deploys keep it too."""
        try:
            hidden = set((await request.json()).get("hidden") or [])
            raw = (PIFACET / "web" / "pack.json").read_text(encoding="utf-8")
            p = json.loads(raw)
        except (OSError, ValueError, AttributeError, TypeError):
            return fail(400, "expected {\"hidden\": [persona ids]}")
        ids = [x.get("id") for x in p.get("personas", [])]
        if not set(ids) - hidden:
            return fail(400, "keep at least one persona showing")
        for x in p["personas"]:
            if x.get("id") in hidden:
                x["available"] = False
            else:
                x.pop("available", None)
        data = json.dumps(p, ensure_ascii=False).encode()
        for path in (PIFACET / "pack.json", PIFACET / "web" / "pack.json"):
            tmp = path.with_suffix(".json.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, path)
        note = ""
        try:
            await self.run_js("setTimeout(() => location.reload(), 100), true")
        except FaceError as e:
            note = f" (the screen will show it when it next loads: {e})"
        return web.json_response({"ok": True, "showing": len(ids) - len(hidden & set(ids)), "note": note})

    async def device(self, request):
        """This device's sound and display settings: each one given is applied at once (no reload)."""
        try:
            b = await request.json()
            local = {}
            pct = lambda k: str(max(0, min(100, int(b[k]))) / 100)
            if "volume" in b: local["facet.volume"] = pct("volume")
            if "idleVolume" in b: local["facet.idleVolume"] = pct("idleVolume")
            for k in ("captions", "followup", "smalltalk"):
                if k in b: local[f"facet.{k}"] = "1" if b[k] else "0"
            if "switch" in b: local["facet.switch"] = "fade" if b["switch"] == "fade" else "swipe"
            if "gifs" in b:
                if b["gifs"] not in ("g", "pg", "pg-13", "r", "off"): raise FaceError("GIFs: g, pg, pg-13, r or off")
                local["facet.gifs"] = b["gifs"]
            if "toolsMode" in b:
                if b["toolsMode"] not in ("all", "few", "none"): raise FaceError("tools: all, few or none")
                local["facet.toolsMode"] = b["toolsMode"]
            if "idle" in b:
                i = b["idle"] or {}
                lo = max(1, min(240, int(i.get("min_minutes") or 5)))
                hi = max(lo, min(240, int(i.get("max_minutes") or lo)))
                q = i.get("quiet_hours") or {}
                hm = lambda v, d: v if isinstance(v, str) and len(v) == 5 and v[2] == ":" else d
                local["facet.idle"] = json.dumps({"enabled": bool(i.get("enabled")), "min_minutes": lo, "max_minutes": hi,
                                                  "quiet_hours": {"enabled": bool(q.get("enabled")),
                                                                  "start": hm(q.get("start"), "22:00"), "end": hm(q.get("end"), "08:00")}})
            if "music" in b:
                m = b["music"] or {}
                if m.get("host") not in ("every", "some", "off"): raise FaceError("radio host: every, some or off")
                local["facet.music"] = json.dumps({"host": m["host"], "volume": max(0, min(100, int(m.get("volume", 60)))) / 100})
            if "brightness" in b:
                set_brightness(int(b["brightness"]))
            if local:
                await self.run_js("""(() => { const v = %s;
  for (const [k, x] of Object.entries(v)) { localStorage.setItem(k, x); dispatchEvent(new StorageEvent('storage', { key: k, newValue: x })); }
  return true; })()""" % json.dumps(local))
            return web.json_response({"ok": True, "brightness": brightness()})
        except FaceError as e:
            return fail(400, str(e))
        except (ValueError, TypeError, AttributeError):
            return fail(400, "expected a JSON object of settings")

    async def music(self, request):
        """The Music card: what's playing on the face (web/music.js there), and its buttons."""
        try:
            if request.method == "GET":
                return web.json_response(await self.run_js("window.facetMusic ? facetMusic() : null") or {})
            b = await request.json()
            action = b.get("action")
            if action not in ("play", "pause", "resume", "next", "previous", "stop"):
                raise FaceError("music: play, pause, resume, next, previous or stop")
            js = "facetMusicDo(%s, %s)" % (json.dumps(action), json.dumps(str(b.get("query") or "")[:100]))
            return web.json_response(await self.run_js(js, 15) or {})
        except FaceError as e:
            return fail(503, str(e))
        except (ValueError, AttributeError):
            return fail(400, "expected a JSON object")

    async def wake(self, request):
        """The Wake word card: its settings, the personas on the screen and how each name is said, and
        how the listener (wakeword.py) is doing."""
        s = wakeword.load_settings()
        out = {**{k: s[k] for k in ("enabled", "sensitivity", "asleep")}, "model": wakeword.model_here(),
               "personas": [{**p, "own": s["names"].get(p["id"], ""), "usual": ", ".join(wakeword.ways(p["name"])),
                             "on": p["id"] not in s["off"]}
                            for p in wakeword.on_screen()]}
        try:
            async with ClientSession(timeout=ClientTimeout(total=3)) as c:
                async with c.get(WAKE + "/status") as r:
                    st = await r.json()
            out.update(service=True, ready=st["ready"], listening=st["listening"], error=st["error"])
            if st["last"]:
                out["last"] = {"name": st["last"]["name"], "ago": max(0, round(time.time() - st["last"]["at"]))}
        except (ClientError, OSError, TimeoutError, ValueError, KeyError):
            out["service"] = False
        return web.json_response(out, headers={"Cache-Control": "no-store"})

    async def save_wake(self, request):
        try:
            b = await request.json()
            s = wakeword.load_settings()
            for k in ("enabled", "asleep"):
                if k in b:
                    s[k] = bool(b[k])
            if "sensitivity" in b:
                if b["sensitivity"] not in wakeword.LEVELS:
                    raise FaceError("sensitivity: 1, 2 or 3")
                s["sensitivity"] = b["sensitivity"]
            for pid, on in (b.get("listen") or {}).items():
                s["off"] = [x for x in s["off"] if x != pid] + ([] if on else [str(pid)[:60]])
            for pid, own in (b.get("names") or {}).items():    # one hidden for now keeps its spelling
                own = str(own).strip()[:80]
                if own and not any(wakeword.words(x) for x in own.split(",")):
                    raise FaceError(f"{own!r} has no words in it")
                if own:
                    s["names"][str(pid)[:60]] = own
                else:
                    s["names"].pop(pid, None)
            if s["enabled"] and not wakeword.model_here():
                raise FaceError("the wake word model isn't here yet: download it on the Models tab")
            wakeword.SETTINGS.parent.mkdir(parents=True, exist_ok=True)
            tmp = wakeword.SETTINGS.with_suffix(".tmp")
            tmp.write_text(json.dumps(s, ensure_ascii=False, indent=1), encoding="utf-8")
            os.replace(tmp, wakeword.SETTINGS)
            local = json.dumps({"enabled": s["enabled"], "asleep": s["asleep"]})
            await self.run_js("""(() => { const v = %s; localStorage.setItem('facet.wake', v);
  dispatchEvent(new StorageEvent('storage', { key: 'facet.wake', newValue: v })); return true; })()""" % json.dumps(local))
            return web.json_response({"ok": True})
        except FaceError as e:
            return fail(400, str(e))
        except (ValueError, TypeError, AttributeError):
            return fail(400, "expected a JSON object of settings")

    def routes(self):
        restore_brightness()                       # once, as the dashboard starts (at boot)
        return [web.get("/api/face", self.get), web.post("/api/face", self.save),
                web.post("/api/face/power", self.power), web.post("/api/face/reload", self.reload),
                web.post("/api/face/pack", self.upload_pack), web.post("/api/face/personas", self.personas),
                web.post("/api/face/device", self.device),
                web.get("/api/face/music", self.music), web.post("/api/face/music", self.music),
                web.get("/api/face/wake", self.wake), web.post("/api/face/wake", self.save_wake)]
