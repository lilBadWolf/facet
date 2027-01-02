"""piFacet dashboard: the Pi's health and what its services and models are doing.

Serves a page at / and the numbers at /api/stats. Reads /proc, /sys and vcgencmd
directly (no psutil), asks each local service for its health, and keeps the last
30 minutes of CPU, memory and temperature for the charts.

    ~/models/.venv/bin/python pistats.py --port 80 --port 8000

Port 80 (plain http://piFacet.local) needs net.ipv4.ip_unprivileged_port_start <= 80 (install.sh).
"""
import argparse
import asyncio
import json
import os
import re
import time
from collections import deque
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, web

from face import Face
from modelgate import unit as real
from models import Models
from people import People

HERE = Path(__file__).resolve().parent
BASELINE = Path.home() / ".local/share/pistats/baseline.json"   # the CLEAR button's starting point
PAGE = os.sysconf("SC_PAGE_SIZE")
TICK = 2.0                      # seconds between samples
KEEP = int(30 * 60 / TICK)      # 30 minutes of history

SERVICES = [
    # unit, label, health url, what it serves
    ("mcp-server", "MCP tools", "http://127.0.0.1:8282/actuator/health", ":8282"),
    ("modelgate", "Model server", "http://127.0.0.1:1234/health", ":1234"),
    ("modelhub", "Speech models", "http://127.0.0.1:1235/health", "127.0.0.1:1235"),
    ("llama-chat", "Chat model", "http://127.0.0.1:8090/health", "llama.cpp"),
    ("llama-embed", "Embeddings", "http://127.0.0.1:8091/health", "llama.cpp"),
    ("voiceprint", "Voice fingerprints", "http://127.0.0.1:8291/health", ":8291"),
    ("wakeword", "Wake word", "http://127.0.0.1:8292/health", "127.0.0.1:8292"),
    ("pieye", "Camera (EyeBot)", "http://127.0.0.1:8081/api/info", ":8081, RTSP :554"),
    ("pifacet-web", "Face page", "http://127.0.0.1:8080/health", "127.0.0.1:8080"),
]

# vcgencmd get_throttled bits
THROTTLE = {0: "under-voltage", 1: "clock capped", 2: "throttled", 3: "soft temperature limit"}


def read(path, default=""):
    try:
        return Path(path).read_text()
    except OSError:
        return default


def cpu_times():
    """Per line of /proc/stat: (busy, total) jiffies; index 0 is all cores."""
    out = []
    for line in read("/proc/stat").splitlines():
        if not line.startswith("cpu"):
            break
        v = [int(x) for x in line.split()[1:]]
        idle = v[3] + v[4]
        total = sum(v[:8])
        out.append((total - idle, total))
    return out


def meminfo():
    m = {}
    for line in read("/proc/meminfo").splitlines():
        k, _, rest = line.partition(":")
        m[k] = int(rest.split()[0]) * 1024
    return m


def zram():
    f = read("/sys/block/zram0/mm_stat").split()
    if len(f) < 3:
        return None
    return {"stored": int(f[0]), "compressed": int(f[1]), "used": int(f[2]),
            "size": int(read("/sys/block/zram0/disksize", "0") or 0)}


def net_bytes():
    out = {}
    for line in read("/proc/net/dev").splitlines()[2:]:
        name, _, rest = line.partition(":")
        name = name.strip()
        if name == "lo":
            continue
        v = rest.split()
        out[name] = (int(v[0]), int(v[8]))
    return out


def processes():
    """pid -> (parent, rss bytes) for every process we can read."""
    out = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            stat = Path(f"/proc/{d}/stat").read_text()
            rss = int(Path(f"/proc/{d}/statm").read_text().split()[1]) * PAGE
        except (OSError, IndexError, ValueError):
            continue
        ppid = int(stat[stat.rindex(")") + 2:].split()[1])
        out[int(d)] = (ppid, rss)
    return out


CLK = os.sysconf("SC_CLK_TCK")
NCPU = os.cpu_count() or 1
SCRIPTS = {"pieye.py": "pieye (camera)", "pistats.py": "Dashboard", "modelhub.py": "Speech models", "modelgate.py": "Model server",
           "webserve.py": "Face page server", "wakeword.py": "Wake word", "kiosk_watchdog.py": "Kiosk watchdog"}


def proc_ticks():
    """pid -> CPU ticks so far (user + system) for every process we can read."""
    out = {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            stat = Path(f"/proc/{d}/stat").read_text()
        except OSError:
            continue
        f = stat[stat.rindex(")") + 2:].split()
        out[int(d)] = int(f[11]) + int(f[12])
    return out


def proc_name(pid):
    """A name a person knows: "Chromium: page", "pieye (camera)", "llama.cpp :8090"."""
    try:
        args = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
        args = [a.decode(errors="replace") for a in args if a]
        if len(args) == 1:
            args = args[0].split()  # Chromium rewrites its argv into one string
        comm = Path(f"/proc/{pid}/comm").read_text().strip()
    except OSError:
        return str(pid)
    joined = " ".join(args)
    if "chromium" in comm or (args and args[0].endswith("chromium")):
        kind = next((a.split("=", 1)[1] for a in args if a.startswith("--type=")), "")
        if kind == "renderer":
            return "Chromium: browser UI" if "--top-chrome-webui" in args else "Chromium: page"
        if kind == "utility":
            sub = next((a.split("=", 1)[1] for a in args if a.startswith("--utility-sub-type=")), "")
            return "Chromium: " + (sub.split(".")[0] or "utility")
        return {"gpu-process": "Chromium: GPU", "zygote": "Chromium: zygote", "": "Chromium: browser"}.get(kind, "Chromium: " + kind)
    if "llama-server" in joined:
        port = next((args[i + 1] for i, a in enumerate(args[:-1]) if a == "--port"), "")
        return f"llama.cpp :{port}" if port else "llama.cpp"
    if comm == "java" or "mcp-1.0.0.jar" in joined:
        return "MCP tool server"
    for a in args[1:3]:
        base = os.path.basename(a)
        if base in SCRIPTS:
            return SCRIPTS[base]
        if base.endswith(".py"):
            return base
    if "voiceprint" in joined:
        return "Voice fingerprints"
    return comm


def tree_rss(root, procs):
    if root not in procs:
        return 0
    kids = {}
    for pid, (ppid, _) in procs.items():
        kids.setdefault(ppid, []).append(pid)
    total, todo = 0, [root]
    while todo:
        p = todo.pop()
        total += procs.get(p, (0, 0))[1]
        todo += kids.get(p, [])
    return total


async def run(*cmd):
    try:
        p = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(p.communicate(), 5)
        return out.decode()
    except (OSError, asyncio.TimeoutError):
        return ""


def _when(iso):
    """An ISO time ("2026-12-20T18:58:13.877890419Z") as epoch seconds; 0 when it isn't one."""
    try:
        from datetime import datetime
        return datetime.fromisoformat(re.sub(r"(\.\d{6})\d+", r"\1", iso).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return 0


def fan_rpm():
    for p in Path("/sys/devices/platform/cooling_fan").glob("hwmon/*/fan1_input"):
        try:
            return int(p.read_text())
        except (OSError, ValueError):
            pass
    return None


def mcp_key():
    """The tool server's admin key: its /stats needs it. Only this machine's server is sent it."""
    for name in ("facet-mcp", "mcp-server"):
        try:
            return (Path.home() / ".config" / name / "admin-key").read_text().strip()
        except OSError:
            pass
    return ""


class Stats:
    def __init__(self):
        self.history = deque(maxlen=KEEP)   # [t, cpu %, mem %, temp °C]
        self.now = {}
        self.slow = {}                      # refreshed every few ticks
        self.prev_cpu = cpu_times()
        self.prev_ticks = (time.time(), proc_ticks())
        self.prev_net = (time.time(), net_bytes())
        self.http = None
        # CLEAR: tool calls and model requests count from here (the MCP server and modelhub keep
        # their own totals since they started; neither can be reset without a restart).
        try:
            self.base = json.loads(BASELINE.read_text())
        except (OSError, ValueError):
            self.base = {}
        self.raw_mcp = self.raw_hub = None

    async def start(self, app):
        self.http = ClientSession(timeout=ClientTimeout(total=3))
        self.task = asyncio.create_task(self.loop())

    async def stop(self, app):
        self.task.cancel()
        await self.http.close()

    async def loop(self):
        n = 0
        while True:
            try:
                await self.sample(full=(n % 3 == 0))
            except Exception as e:          # keep sampling whatever one reading does
                self.now["error"] = repr(e)
            n += 1
            await asyncio.sleep(TICK)

    async def sample(self, full):
        t = time.time()
        cur = cpu_times()
        cores = []
        for (b0, t0), (b1, t1) in zip(self.prev_cpu, cur):
            cores.append(round(100 * (b1 - b0) / (t1 - t0), 1) if t1 > t0 else 0.0)
        self.prev_cpu = cur

        m = meminfo()
        used = m["MemTotal"] - m["MemAvailable"]
        temp = int(read("/sys/class/thermal/thermal_zone0/temp", "0") or 0) / 1000

        nt, nb = time.time(), net_bytes()
        pt, pb = self.prev_net
        rates = {k: {"rx": (v[0] - pb[k][0]) / (nt - pt), "tx": (v[1] - pb[k][1]) / (nt - pt)}
                 for k, v in nb.items() if k in pb and nt > pt}
        self.prev_net = (nt, nb)

        # The busiest processes since the last tick: % of the whole Pi (all cores), like the CPU tile.
        tt, ticks = time.time(), proc_ticks()
        pt0, prev = self.prev_ticks
        self.prev_ticks = (tt, ticks)
        span = max(0.1, tt - pt0) * CLK * NCPU
        busy = sorted(((t - prev[pid], pid) for pid, t in ticks.items() if pid in prev), reverse=True)[:8]
        top = []
        for d, pid in busy:
            if d <= 0:
                break
            try:
                rss = int(Path(f"/proc/{pid}/statm").read_text().split()[1]) * PAGE
            except (OSError, IndexError, ValueError):
                rss = 0
            top.append({"pid": pid, "name": proc_name(pid), "cpu": round(100 * d / span, 1), "rss": rss})

        disk = os.statvfs("/")
        self.now = {
            "time": t,
            "cpu": cores[0], "cores": cores[1:],
            "load": [float(x) for x in read("/proc/loadavg").split()[:3]],
            "memory": {"total": m["MemTotal"], "used": used, "available": m["MemAvailable"],
                       "cached": m.get("Cached", 0) + m.get("Buffers", 0)},
            "swap": {"total": m["SwapTotal"], "used": m["SwapTotal"] - m["SwapFree"]},
            "zram": zram(),
            "temp": temp,
            "fan": fan_rpm(),
            "disk": {"total": disk.f_blocks * disk.f_frsize, "free": disk.f_bavail * disk.f_frsize},
            "net": rates,
            "uptime": float(read("/proc/uptime", "0").split()[0]),
            "top": top,
        }
        self.history.append([round(t), cores[0], round(100 * used / m["MemTotal"], 1), round(temp, 1)])
        if full:
            await self.refresh()

    async def refresh(self):
        throttled, clock, services, hub, chat, mcp, models, ups = await asyncio.gather(
            run("vcgencmd", "get_throttled"), run("vcgencmd", "measure_clock", "arm"),
            self.services(), self.json("http://127.0.0.1:1234/health"),
            self.json("http://127.0.0.1:8090/slots"), self.json("http://127.0.0.1:8282/stats", mcp_key()),
            self.json("http://127.0.0.1:1234/v1/models"), self.json("http://127.0.0.1:8081/api/ups"))
        bits = int(throttled.split("=")[-1], 16) if "=" in throttled else 0
        hz = int(clock.split("=")[-1]) if "=" in clock else 0
        self.slow = {
            "power": {"now": [THROTTLE[b] for b in THROTTLE if bits >> b & 1],
                      "since_boot": [THROTTLE[b] for b in THROTTLE if bits >> (b + 16) & 1]},
            "clock_mhz": round(hz / 1e6),
            "ups": ups if ups and "percent" in ups else None,
            "services": services,
            "models": self.models(models, self.since_clear_hub(hub), chat),
            "mcp": self.mcp(self.since_clear_mcp(mcp)),
            "cleared": self.base.get("at"),
            "host": os.uname().nodename,
            "kernel": os.uname().release,
        }

    async def json(self, url, key=""):
        try:
            async with self.http.get(url, headers={"Authorization": "Bearer " + key} if key else None) as r:
                return await r.json(content_type=None) if r.status == 200 else None
        except Exception:
            return None

    async def services(self):
        names = [s[0] for s in SERVICES]
        out = await run("systemctl", "--user", "show", "-p",
                        "Id,LoadState,ActiveState,SubState,MainPID,ActiveEnterTimestampMonotonic,NRestarts",
                        *[real(n) + ".service" for n in names])
        info = {}
        for block in out.strip().split("\n\n"):
            d = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
            info[d.get("Id", "").removesuffix(".service")] = d
        procs = processes()
        uptime = float(read("/proc/uptime", "0").split()[0])
        health = await asyncio.gather(*[self.json(s[2]) for s in SERVICES])
        rows = []
        gate = health[[s[0] for s in SERVICES].index("modelgate")] or {}
        for (unit, label, _, serves), h in zip(SERVICES, health):
            d = info.get(real(unit), {})
            if d.get("LoadState") == "not-found":        # not set up on this Pi
                continue
            pid = int(d.get("MainPID", 0) or 0)
            rows.append({
                "unit": unit, "label": label, "serves": serves,
                # Stopped on purpose, until modelgate needs it
                "asleep": d.get("ActiveState") == "inactive"
                and (gate.get("tools", {}).get("voice" if unit == "voiceprint" else "state") if unit in ("mcp-server", "voiceprint")
                     else gate.get("embed" if unit == "llama-embed" else "models")) == "asleep"
                and unit in ("modelhub", "llama-chat", "llama-embed", "mcp-server", "voiceprint"),
                "state": d.get("ActiveState", "unknown"), "sub": d.get("SubState", ""),
                "up_for": max(0.0, uptime - int(d.get("ActiveEnterTimestampMonotonic", 0) or 0) / 1e6),
                "restarts": int(d.get("NRestarts", 0) or 0),
                "memory": tree_rss(pid, procs) if pid else 0,
                "healthy": h is not None and h.get("status", "UP") in ("UP", "ok") and h.get("ok", True),
            })
        return rows

    def since_clear_hub(self, hub):
        """modelhub's per-job counts since CLEAR (all of them when it restarted since)."""
        self.raw_hub = hub
        b = self.base.get("hub")
        if not hub or not b or b.get("since") != hub.get("since"):
            return hub
        jobs = {}
        for name, j in hub.get("jobs", {}).items():
            o = b["jobs"].get(name, {})
            jobs[name] = {**j, "requests": j["requests"] - o.get("requests", 0), "errors": j["errors"] - o.get("errors", 0),
                          "seconds": j["seconds"] - o.get("seconds", 0.0),
                          "last": j["last"] if (j.get("last") or 0) > self.base["at"] else None}
        return {**hub, "jobs": jobs}

    def since_clear_mcp(self, s):
        """The MCP server's tool calls since CLEAR (all of them when it restarted since)."""
        self.raw_mcp = s
        b = self.base.get("mcp")
        if not s or not b or b.get("since") != s.get("since"):
            return s
        at = self.base["at"]
        tools = []
        for t in s.get("tools", []):
            o = b["tools"].get(t["tool"], {})
            calls = t.get("calls", 0) - o.get("calls", 0)
            if calls <= 0:
                continue
            spent = t.get("avgMs", 0) * t.get("calls", 0) - o.get("avgMs", 0) * o.get("calls", 0)
            tools.append({**t, "calls": calls, "errors": t.get("errors", 0) - o.get("errors", 0),
                          "avgMs": round(spent / calls)})
        recent = [r for r in s.get("recent", []) if _when(r.get("at")) > at]
        return {**s, "since": at, "tools": tools, "recent": recent}

    def clear(self):
        """CLEAR: counts and charts start again from now."""
        self.base = {"at": time.time(),
                     "hub": self.raw_hub and {"since": self.raw_hub.get("since"), "jobs": self.raw_hub.get("jobs", {})},
                     "mcp": self.raw_mcp and {"since": self.raw_mcp.get("since"),
                                              "tools": {t["tool"]: t for t in self.raw_mcp.get("tools", [])}}}
        self.history.clear()
        BASELINE.parent.mkdir(parents=True, exist_ok=True)
        BASELINE.write_text(json.dumps(self.base))

    def models(self, listed, hub, slots):
        hub = hub or {}
        loaded_tts = set(hub.get("speech_loaded", []))
        jobs = hub.get("jobs", {})
        busy_chat = any(s.get("is_processing") for s in (slots or []))
        out = []
        for m in (listed or {}).get("data", []):
            kind = m.get("model_type")
            job = {"vlm": "chat", "embedding": "embed", "audio_stt": "stt", "audio_tts": "tts"}.get(kind)
            if kind == "audio_tts":
                loaded = m["id"] in loaded_tts
            elif kind == "audio_stt":
                loaded = bool(hub.get("stt_loaded"))
            else:                               # llama.cpp servers keep their model loaded
                loaded = hub.get("models") != "asleep"     # modelgate stops them while the main server answers
            out.append({"id": m["id"], "kind": kind, "loaded": loaded,
                        "busy": busy_chat if job == "chat" else bool(jobs.get(job, {}).get("busy")),
                        "job": job})
        return {"list": out, "jobs": jobs, "since": hub.get("since"), "up": bool(listed)}

    def mcp(self, s):
        if not s:
            return None
        if isinstance(s.get("since"), (int, float)):      # since CLEAR: show it as a date
            s = {**s, "since": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(s["since"]))}
        tools = sorted(s.get("tools", []), key=lambda x: -x.get("calls", 0))
        return {
            "since": s.get("since"),
            "calls": sum(x.get("calls", 0) for x in tools),
            "errors": sum(x.get("errors", 0) for x in tools),
            "tools": [{k: x.get(k) for k in ("tool", "calls", "errors", "avgMs", "last")} for x in tools[:8]],
            # tool, profile and timing only: the arguments can hold what people said
            "recent": [{k: x.get(k) for k in ("at", "profile", "tool", "ms", "error")}
                       for x in s.get("recent", [])[:8]],
        }

    async def music_copy(self, request):
        """The Music card's copies of the other server's songs: this Pi's tool server keeps them (/music/copy)."""
        try:
            body = None
            if request.method == "POST":
                b = await request.json()
                body = {k: b[k] for k in ("on", "gb") if k in b}
            async with self.http.request(request.method, "http://127.0.0.1:8282/music/copy", json=body,
                                         headers={"Authorization": "Bearer " + mcp_key()}) as r:
                got = await r.json(content_type=None)
                if r.status != 200:
                    return web.json_response({"error": got.get("said") or f"the tool server answered {r.status}"}, status=502)
                return web.json_response(got)
        except (ValueError, AttributeError, TypeError):
            return web.json_response({"error": "expected a JSON object"}, status=400)
        except Exception:
            return web.json_response({"error": "This Pi's tool server isn't answering."}, status=503)

    async def api_clear(self, request):
        await self.refresh()                # the totals as they are right now
        self.clear()
        await self.refresh()
        return web.json_response({"cleared": self.base["at"]})

    async def api(self, request):
        return web.json_response({**self.now, **self.slow, "history": list(self.history),
                                  "tick": TICK})


# The Sensors tab: the sensors wired to this Pi only, through pieye (:8081): its /api/info caps say
# which it has, and each answers at its own path (the same as a SenseBot's: /api/climate,
# /api/location, and /api/radar and /api/distance if a radar or rangefinder is added).
PIEYE = "http://127.0.0.1:8081"
CLIMATE_HIST = deque(maxlen=180)          # (minute, temp_c, humidity): 3 hours, one a minute
SENSE_PATHS = {"presence": ("radar", "/api/radar"), "distance": ("distance", "/api/distance"),
               "climate": ("climate", "/api/climate"), "location": ("location", "/api/location"), "lidar": ("lidar", "/api/lidar?room")}


# Whether anyone's in the room, from the radar, and when they were over the last 3 hours. The same
# rule as a SenseBot's: empty after 5 quiet minutes. This and the climate survive a restart of this
# service (kept in memory-backed /run), not of the Pi.
KEPT = Path(os.environ.get("XDG_RUNTIME_DIR") or "/tmp") / "pistats-sensors.json"


class Occupied:
    QUIET, SPAN = 300, 3 * 3600

    def __init__(self):
        self.spells = []                  # [from, last seen], newest last
        self.since = None                 # when it became empty or occupied
        self.on = False

    def saw(self, present, now):
        if present:
            if not self.on:
                self.on, self.since = True, now
                self.spells.append([now, now])
            self.spells[-1][1] = now
        elif self.on and now - self.spells[-1][1] > self.QUIET:
            self.on, self.since = False, self.spells[-1][1]
        self.spells = [s for s in self.spells if now - s[1] < self.SPAN]

    def json(self):
        now = time.time()
        return {"occupied": self.on, "since_s": None if self.since is None else int(now - self.since),
                "seen_s": int(now - self.spells[-1][1]) if self.spells else None, "quiet_min": self.QUIET // 60,
                "spells": [[int(now - a), 0 if self.on and i == len(self.spells) - 1 else int(now - b)] for i, (a, b) in enumerate(self.spells)]}


OCCUPIED = Occupied()


async def presence_sampler():
    try:
        k = json.loads(KEPT.read_text())
        OCCUPIED.spells, OCCUPIED.since, OCCUPIED.on = k["spells"], k["since"], k["on"] and bool(k["spells"])
        CLIMATE_HIST.extend(tuple(x) for x in k["climate"] if time.time() / 60 - x[0] < 180)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    n = 0
    async with ClientSession(timeout=ClientTimeout(total=4)) as s:
        while True:
            try:
                async with s.get(PIEYE + "/api/radar") as r:
                    ok = r.status == 200
                    OCCUPIED.saw(ok and bool((await r.json(content_type=None)).get("present")), time.time())
            except Exception:
                ok = False
            n += 1
            if n % 15 == 0:
                try:
                    KEPT.write_text(json.dumps({"spells": OCCUPIED.spells, "since": OCCUPIED.since, "on": OCCUPIED.on, "climate": list(CLIMATE_HIST)}))
                except OSError:
                    pass
            await asyncio.sleep(2 if ok else 10)


async def sensors(request):
    if "fast" in request.query:              # the page asks for these several times a second
        out = {}
        try:
            async with ClientSession(timeout=ClientTimeout(total=2)) as s:
                for key in ("radar", "distance", *(["lidar"] if "lidar" in request.query else [])):
                    async with s.get(f"{PIEYE}/api/{key}") as r:
                        out[key] = await r.json(content_type=None) if r.status == 200 else None
        except Exception:
            return web.json_response({"error": "the Pi's sensor service isn't answering"}, status=502)
        return web.json_response(out)
    try:
        async with ClientSession(timeout=ClientTimeout(total=8)) as s:
            async with s.get(PIEYE + "/api/info") as r:
                info = await r.json(content_type=None)
            caps = info.get("caps") or []
            if isinstance(caps, str):
                caps = [c for c in caps.split(",") if c]
            out = {"name": info.get("name") or "piFacet", "room": info.get("room", ""), "caps": caps}
            if info.get("usb"):
                out["usb"] = info["usb"]
            if "presence" in caps:
                out["presence"] = OCCUPIED.json()

            async def one(cap):
                key, path = SENSE_PATHS[cap]
                try:
                    async with s.get(PIEYE + path) as r:
                        out[key] = await r.json(content_type=None) if r.status == 200 else None
                except Exception:
                    out[key] = None
            await asyncio.gather(*(one(c) for c in caps if c in SENSE_PATHS))
            c = out.get("climate")
            minute = int(time.time() // 60)
            if isinstance(c, dict) and c.get("temperature_c") is not None and (not CLIMATE_HIST or CLIMATE_HIST[-1][0] != minute):
                CLIMATE_HIST.append((minute, c["temperature_c"], c.get("humidity")))
            if "climate" in out:
                out["history"] = {"temp_c": [x[1] for x in CLIMATE_HIST], "humidity": [x[2] for x in CLIMATE_HIST]}
            out["now"] = time.time()
            loc = out.get("location")
            if isinstance(loc, dict):            # the page never shows coordinates
                loc.pop("here", None)
                if loc.get("saved"):
                    loc["saved"] = True
            return web.json_response(out)
    except Exception as e:
        return web.json_response({"error": f"the Pi's sensor service isn't answering ({type(e).__name__})"}, status=502)


async def sensors_wifi(request):
    """The sensor board's own Wi-Fi on for a while (its page, settings, updates), or off again."""
    try:
        async with ClientSession(timeout=ClientTimeout(total=5)) as s:
            async with s.post(PIEYE + "/api/usb", json={"wifi": (await request.json()).get("wifi")}) as r:
                return web.json_response(await r.json(content_type=None), status=r.status)
    except Exception as e:
        return web.json_response({"error": f"the Pi's sensor service isn't answering ({type(e).__name__})"}, status=502)


async def sensors_eyes(request):
    """How the camera stands by the lidar, a look through it, or what it's lined up with."""
    try:
        async with ClientSession(timeout=ClientTimeout(total=8)) as s:
            if request.method == "POST":
                async with s.post(PIEYE + "/api/eyes", json=await request.json()) as r:
                    return web.json_response(await r.json(content_type=None), status=r.status)
            async with s.get(PIEYE + ("/capture" if "picture" in request.query else "/api/eyes")) as r:
                return web.Response(body=await r.read(), status=r.status, content_type=r.content_type, headers={"Cache-Control": "no-store"})
    except Exception as e:
        return web.json_response({"error": f"the Pi's sensor service isn't answering ({type(e).__name__})"}, status=502)


async def sensors_room(request):
    """A name for a thing on the lidar's map, or the map begun again."""
    try:
        async with ClientSession(timeout=ClientTimeout(total=5)) as s:
            async with s.post(PIEYE + "/api/room", json=await request.json()) as r:
                return web.json_response(await r.json(content_type=None), status=r.status)
    except Exception as e:
        return web.json_response({"error": f"the Pi's sensor service isn't answering ({type(e).__name__})"}, status=502)


async def page(request):
    return web.FileResponse(HERE / "pistats.html", headers={"Cache-Control": "no-cache"})


# One climate reading a minute into CLIMATE_HIST, whether or not the page is open.
async def climate_sampler():
    while True:
        try:
            async with ClientSession(timeout=ClientTimeout(total=8)) as s:
                async with s.get(PIEYE + "/api/climate") as r:
                    c = await r.json(content_type=None) if r.status == 200 else None
            minute = int(time.time() // 60)
            if c and c.get("temperature_c") is not None and (not CLIMATE_HIST or CLIMATE_HIST[-1][0] != minute):
                CLIMATE_HIST.append((minute, c["temperature_c"], c.get("humidity")))
        except Exception:
            pass
        await asyncio.sleep(60)


async def start_sampler(app):
    app["presence_sampler"] = asyncio.create_task(presence_sampler())
    app["climate_sampler"] = asyncio.create_task(climate_sampler())


async def room3d(request):
    return web.FileResponse(HERE / "room3d.js", headers={"Cache-Control": "no-cache"})


async def sensors_page(request):
    return web.FileResponse(HERE / "pisensors.html", headers={"Cache-Control": "no-cache"})


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, action="append", help="repeat for more than one (default 8000)")
    a = p.parse_args()
    s = Stats()
    app = web.Application(client_max_size=32 * 2 ** 20)   # persona packs are a few MB
    app.on_startup.append(s.start)
    app.on_cleanup.append(s.stop)
    app.on_startup.append(start_sampler)
    app.add_routes([web.get("/", page), web.get("/api/sensors", sensors), web.post("/api/sensors/wifi", sensors_wifi), web.post("/api/sensors/room", sensors_room), web.get("/api/sensors/eyes", sensors_eyes), web.post("/api/sensors/eyes", sensors_eyes), web.get("/sensors", sensors_page), web.get("/room3d.js", room3d), web.get("/api/stats", s.api), web.post("/api/clear", s.api_clear), web.get("/api/music/copy", s.music_copy), web.post("/api/music/copy", s.music_copy), *Face().routes(), *People().routes(), *Models().routes()])
    asyncio.run(serve(app, a.host, a.port or [8000]))


async def serve(app, host, ports):
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    for port in ports:
        try:
            await web.TCPSite(runner, host, port).start()
            print(f"dashboard on :{port}", flush=True)
        except OSError as e:          # e.g. port 80 not allowed yet: the others still serve
            print(f"can't listen on :{port}: {e}", flush=True)
    await asyncio.Event().wait()


if __name__ == "__main__":
    main()
