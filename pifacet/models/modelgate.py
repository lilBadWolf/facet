#!/usr/bin/env python3
"""modelgate: keeps the Pi's own models out of memory until they're needed. It answers on :1234 in
place of modelhub (which moves to 127.0.0.1:1235), lists the same models, and starts the services
behind it when

  - the main model server (--primary) has been unreachable for --down seconds, before anyone asks; or
  - a request comes for them anyway (it waits here while they load).

They stop once the main server has been back, and nobody has used them, for --idle seconds.
Embeddings go to the main server while it's up (the same model), else to the Pi's own.

So they come back quickly: the model files are read into the system's spare memory (which it takes back
whenever something needs it), and what the chat model has read of its instructions is saved after it's
used and restored when it loads (a second instead of a minute or more).

The main servers' addresses are the house's own: ~/.config/pifacet/servers.json, addresses in the order to
try them. Without it there are none, and this Pi's own models are the only ones.
  {"models": ["http://models.local:1234"], "tools": ["http://tools.local:8282"]}

The Pi's tool server (facet-mcp) always runs: it syncs with the main one (--tools) every minute, so when that goes
away its memories, people and reminders are as they were a minute before. The voiceprint model beside
it only runs while the main tool server is away.

  /v1/*        as modelhub's
  GET /health  {"ok", "models": "asleep" | "loading" | "awake", "primary": {...}, "load", "jobs": {...},
                "tools": {"state", "voice", "url": the tool server to use now, "ok"}}

~/.config/pifacet/models.json {"load": "needed" | "always"} (the dashboard's Models tab writes it).
"""
import argparse
import asyncio
import json
import logging
import time
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, web

log = logging.getLogger("modelgate")
HOME = Path.home()
SETTINGS = HOME / ".config/pifacet/models.json"
SERVERS = HOME / ".config/pifacet/servers.json"
LISTED = HOME / ".local/share/pistats/models-list.json"     # /v1/models as modelhub last gave it
JOBS = {"/v1/chat/completions": "chat", "/v1/embeddings": "embed",
        "/v1/audio/transcriptions": "stt", "/v1/audio/speech": "tts"}
HUB_UNITS, EMBED_UNIT = ("modelhub", "llama-chat"), "llama-embed"
TOOL_UNIT, VOICE_UNIT = "mcp-server", "voiceprint"          # as the dashboard knows them
# facet-mcp's installer names its services so; a Pi set up by hand before it has them by the names above.
INSTALLED = {TOOL_UNIT: "facet-mcp", VOICE_UNIT: "facet-voiceprint"}
UNIT_DIR = HOME / ".config/systemd/user"
OWN_TOOLS = "http://127.0.0.1:8282"
FILES = ("gguf/gemma-4-E2B-it-Q4_0.gguf", "gguf/Qwen3-Embedding-0.6B-Q8_0.gguf", "stt/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/*.onnx")
HOP = {"connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "host", "content-length"}
FAILED = (ClientError, OSError, asyncio.TimeoutError, ValueError)


def load_mode():
    try:
        return "always" if json.loads(SETTINGS.read_text(encoding="utf-8")).get("load") == "always" else "needed"
    except (OSError, ValueError, AttributeError):
        return "needed"


def servers(what):
    """The house's main servers: what is "models" or "tools"."""
    try:
        got = json.loads(SERVERS.read_text(encoding="utf-8")).get(what) or []
        return [str(u).strip().rstrip("/") for u in ([got] if isinstance(got, str) else got) if str(u).strip()]
    except FileNotFoundError:
        return []
    except (OSError, ValueError, AttributeError, TypeError) as e:
        log.warning("%s: %s", SERVERS, e)
        return []


def unit(name):
    """The systemd unit a service goes by on this Pi."""
    other = INSTALLED.get(name)
    return other if other and (UNIT_DIR / (other + ".service")).exists() else name


async def systemctl(verb, *units):
    p = await asyncio.create_subprocess_exec("systemctl", "--user", "--no-block", verb, *map(unit, units))
    await p.wait()


async def read_files():
    """The model files into the page cache, at the lowest priority."""
    paths = [str(p) for f in FILES for p in sorted((HOME / "models").glob(f))]
    if paths:
        p = await asyncio.create_subprocess_exec("nice", "-n", "19", "ionice", "-c", "3", "cat", *paths, stdout=asyncio.subprocess.DEVNULL)
        await p.wait()


class Gate:
    def __init__(self, a, control=systemctl, clock=time.monotonic, mode=load_mode, cache=read_files):
        self.a, self.control, self.clock, self.mode = a, control, clock, mode
        self.cache, self.cached, self.reading = cache, False, None
        self.http = None
        self.started = time.time()
        now = clock()
        self.up_since, self.down_since = None, now          # the main server's; one of them is None
        self.primary, self.primary_models = None, set()     # its address while it answers, what it holds
        self.grace = now + a.boot                           # Wi-Fi may still be joining
        self.used = {"hub": now, "embed": now, "chat": -1e9}         # last needed
        self.busy = {"hub": 0, "embed": 0}
        self.up = {"hub": False, "chat": False, "embed": False}
        self.asked = {"hub": -1e9, "embed": -1e9, "tools": -1e9, "voice": -1e9}    # last told to start
        self.primed, self.priming, self.saved = False, asyncio.Lock(), now     # what the chat model has read
        self.tools, self.tools_up, self.tools_down = None, None, now           # the main tool server, as primary
        self.own_tools, self.own_voice = False, False
        self.jobs = {j: {"requests": 0, "errors": 0, "busy": 0, "seconds": 0.0, "last": None} for j in JOBS.values()}

    # ---- watching
    async def json(self, url, timeout=3):
        try:
            async with self.http.get(url, headers={"Accept-Encoding": "identity"}, timeout=ClientTimeout(total=timeout)) as r:
                return await r.json(content_type=None) if r.status == 200 else None
        except FAILED:
            return None

    async def look(self):
        async def main():
            for url in self.a.primary:
                m = await self.json(url + "/v1/models", 4)
                if isinstance(m, dict) and m.get("data"):
                    return url, {x.get("id") for x in m["data"]}
            return None, set()
        async def tools():
            for url in self.a.tools:
                if (await self.json(url + "/actuator/health", 4) or {}).get("status") == "UP":
                    return url
        (url, models), hub, chat, embed, tools_url, own, voice = await asyncio.gather(
            main(), self.json(self.a.hub + "/health"), self.json(self.a.chat + "/health"), self.json(self.a.embed + "/health"),
            tools(), self.json(self.a.own_tools + "/actuator/health"),
            self.json(self.a.own_voice + "/health"))
        now = self.clock()
        self.primary, self.primary_models = url, models
        if url:
            if self.up_since is None:
                log.info("main server answers: %s", url)
                self.up_since, self.down_since = now, None
        elif self.down_since is None:
            log.info("main server stopped answering")
            self.up_since, self.down_since = None, now
        self.up = {"hub": bool(hub and hub.get("ok")), "chat": bool(chat), "embed": bool(embed)}
        if not chat:
            self.primed = False
        self.tools, self.own_tools, self.own_voice = tools_url, bool(own), bool(voice)
        if tools_url and self.tools_up is None:
            self.tools_up, self.tools_down = now, None
            log.info("main tool server answers: %s", tools_url)
        elif not tools_url and self.tools_down is None:
            self.tools_up, self.tools_down = None, now
            log.info("main tool server stopped answering")

    def wanted(self):
        """Whether the models should be loaded now, whoever asks."""
        now = self.clock()
        return self.mode() == "always" or (self.down_since is not None and now >= self.grace
                                           and now - self.down_since >= self.a.down)

    async def start(self, what):
        now = self.clock()
        if now - self.asked[what] < 5:
            return
        self.asked[what] = now
        await self.control("start", *{"hub": HUB_UNITS, "embed": (EMBED_UNIT,), "tools": (TOOL_UNIT,), "voice": (VOICE_UNIT,)}[what])

    # ---- what the chat model has read: one file a slot (llama.cpp's)
    async def slots(self, action):
        n = 0
        for i in range(2):
            try:
                async with self.http.post(f"{self.a.chat}/slots/{i}?action={action}", json={"filename": f"slot{i}.bin"},
                                          headers={"Accept-Encoding": "identity"}, timeout=ClientTimeout(total=20)) as r:
                    j = await r.json(content_type=None)
                    n += (j.get("n_saved") or j.get("n_restored") or 0) if r.status == 200 else 0
            except FAILED:
                pass
        return n

    async def prime(self):
        async with self.priming:
            if not self.primed:
                self.primed = True
                log.info("chat model: %d tokens it had read restored", await self.slots("restore"))

    async def tend_tools(self):
        now = self.clock()
        if not self.own_tools and now >= self.grace:         # always there: it syncs with the main one every minute
            await self.start("tools")
        away = self.tools_down is not None and now >= self.grace and now - self.tools_down >= self.a.down
        if self.mode() == "always" or away:
            if not self.own_voice:
                await self.start("voice")
        elif self.own_voice and self.tools_up is not None and now - self.tools_up >= self.a.idle:
            log.info("stopping the Pi's voiceprints")
            await self.control("stop", VOICE_UNIT)

    async def tend(self):
        """One round: start what's wanted, stop what isn't."""
        await self.look()
        await self.tend_tools()
        now, want = self.clock(), self.wanted()
        if self.up["chat"]:
            await self.prime()
            if self.used["chat"] > self.saved and not self.busy["hub"]:      # used since: save what it has read
                self.saved = now
                await self.slots("save")
        self.cached = self.cached and not self.up["chat"]
        if not (self.cached or self.up["chat"] or want or now < self.grace or now - self.asked["hub"] < 60):
            self.cached = True                                               # asleep: files at hand
            self.reading = asyncio.create_task(self.cache())
        for what, ready in (("hub", self.up["hub"] and self.up["chat"]), ("embed", self.up["embed"])):
            if want:
                self.used[what] = now
                if not ready:
                    if now - self.asked[what] > 60:
                        log.info("loading %s", what)
                    await self.start(what)
            elif (self.up["hub"] or self.up["chat"] if what == "hub" else ready) and not self.busy[what] \
                    and self.up_since is not None \
                    and now - max(self.used[what], self.up_since) >= self.a.idle:
                log.info("unloading %s", what)
                await self.control("stop", *(HUB_UNITS if what == "hub" else (EMBED_UNIT,)))
        if self.up["hub"]:
            m = await self.json(self.a.hub + "/v1/models")
            if m and m.get("data"):
                try:
                    LISTED.parent.mkdir(parents=True, exist_ok=True)
                    LISTED.write_text(json.dumps(m))
                except OSError:
                    pass

    async def ready(self, job):
        """Waits until this job's models answer, starting them if need be."""
        what = "embed" if job == "embed" else "hub"
        urls = {"embed": [self.a.embed], "chat": [self.a.hub, self.a.chat]}.get(job, [self.a.hub])
        end = self.clock() + self.a.wait
        while True:
            got = await asyncio.gather(*[self.json(u + "/health") for u in urls])
            if all(g and g.get("ok", True) for g in got):
                if job == "chat":
                    await self.prime()
                return True
            if self.clock() > end:
                return False
            await self.start(what)
            await asyncio.sleep(0.5)

    # ---- answering
    async def handle(self, request):
        job = JOBS.get(request.path) if request.method == "POST" else None
        if not job:
            if self.up["hub"]:
                return await self.forward(request, self.a.hub, await request.read())
            raise web.HTTPNotFound(text="Not while the models are asleep")
        c, what, t = self.jobs[job], "embed" if job == "embed" else "hub", time.time()
        c["requests"] += 1
        c["busy"] += 1
        self.busy[what] += 1
        ok = False
        try:
            body = await request.read()
            if job == "embed" and self.primary and self.a.embed_id in self.primary_models and self.mode() != "always":
                try:
                    r = await self.forward(request, self.primary, body, ClientTimeout(total=8))
                    if r.status == 200:
                        ok = True
                        return r
                except FAILED:
                    pass                                   # the Pi's own, then
            if not await self.ready(job):
                return web.json_response({"error": {"message": "This Pi's models didn't load in time", "type": "server_error"}}, status=503)
            try:
                r = await self.forward(request, self.a.embed if job == "embed" else self.a.hub, body)
            except FAILED as e:
                return web.json_response({"error": {"message": f"This Pi's models: {e or type(e).__name__}", "type": "server_error"}}, status=502)
            ok = r.status < 400
            return r
        finally:
            self.used[what] = self.clock()
            if job == "chat":
                self.used["chat"] = self.used[what]
            self.busy[what] -= 1
            c["busy"] -= 1
            c["seconds"] += time.time() - t
            c["last"] = t
            c["errors"] += not ok

    async def forward(self, request, base, body, timeout=ClientTimeout(total=None, sock_connect=5)):
        headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP}
        async with self.http.request(request.method, base + request.path_qs, data=body, headers=headers, timeout=timeout) as r:
            out = {k: v for k, v in r.headers.items() if k.lower() not in HOP and not k.lower().startswith("access-control-")}
            if "text/event-stream" not in r.content_type and r.content_length is not None:
                return web.Response(status=r.status, body=await r.read(), headers={**out, **CORS})
            resp = web.StreamResponse(status=r.status, headers={**out, **CORS})      # speech and chat as they're made
            await resp.prepare(request)
            try:
                async for part in r.content.iter_any():
                    await resp.write(part)
                await resp.write_eof()
            except FAILED:                                 # begun already: all there is to do is end it
                if request.transport:
                    request.transport.close()
            return resp

    async def models(self, request):
        if self.up["hub"] and (m := await self.json(self.a.hub + "/v1/models")):
            return web.json_response(m)
        try:
            m = json.loads(LISTED.read_text())
        except (OSError, ValueError):
            m = {"object": "list", "data": [{"id": i, "object": "model", "owned_by": "piFacet", "model_type": t, "type": t}
                 for i, t in (("gemma-4-e2b", "llm"), ("qwen3-embed", "embedding"), ("parakeet-tdt-0.6b-v3", "audio_stt"),
                              ("pocket-tts-fast", "audio_tts"))]}
        return web.json_response(m)

    def state(self):
        if self.up["hub"] and self.up["chat"]:
            return "awake"
        return "loading" if self.up["hub"] or self.up["chat"] or self.wanted() or self.clock() - self.asked["hub"] < 60 else "asleep"

    async def health(self, request):
        now, st = self.clock(), self.state()
        return web.json_response({
            "ok": True, "gate": True, "models": st, "load": self.mode(), "since": self.started, "jobs": self.jobs,
            "embed": "awake" if self.up["embed"] else "asleep",
            "tools": {"state": "awake" if self.own_tools else "loading" if now - self.asked["tools"] < 60 else "asleep",
                      "voice": "awake" if self.own_voice else "loading" if now - self.asked["voice"] < 60 else "asleep",
                      "ok": self.tools is not None, "url": self.tools or self.a.own_tools},
            "primary": {"ok": self.up_since is not None, "url": self.primary or next(iter(self.a.primary), None),
                        "for": round(now - (self.up_since if self.up_since is not None else self.down_since))}})


CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS"}


@web.middleware
async def cors(request, handler):
    try:
        resp = web.Response() if request.method == "OPTIONS" else await handler(request)
    except web.HTTPException as e:
        e.headers.update(CORS)
        raise
    if not resp.prepared:
        resp.headers.update(CORS)
    return resp


def make_app(gate):
    async def life(app):
        gate.http = ClientSession(auto_decompress=False)

        async def loop():
            while True:
                try:
                    await gate.tend()
                except Exception:
                    log.exception("round failed")
                await asyncio.sleep(gate.a.every)
        t = asyncio.create_task(loop())
        yield
        t.cancel()
        await gate.http.close()
    app = web.Application(client_max_size=25 * 1024 * 1024, middlewares=[cors])
    app.cleanup_ctx.append(life)
    app.add_routes([web.get("/v1/models", gate.models), web.get("/health", gate.health), web.route("*", "/{tail:.*}", gate.handle)])
    return app


def parser():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--port", type=int, default=1234)
    p.add_argument("--primary", type=lambda s: [u.strip().rstrip("/") for u in s.split(",") if u.strip()],
                   default=servers("models"), help="the main server's addresses, comma-separated (servers.json)")
    p.add_argument("--tools", type=lambda s: [u.strip().rstrip("/") for u in s.split(",") if u.strip()],
                   default=servers("tools"), help="the main tool server's addresses (servers.json)")
    p.add_argument("--own-tools", default=OWN_TOOLS)
    p.add_argument("--own-voice", default="http://127.0.0.1:8291")
    p.add_argument("--hub", default="http://127.0.0.1:1235")
    p.add_argument("--chat", default="http://127.0.0.1:8090")
    p.add_argument("--embed", default="http://127.0.0.1:8091")
    p.add_argument("--embed-id", default="qwen3-embed")
    p.add_argument("--down", type=float, default=15, help="seconds without the main server before loading")
    p.add_argument("--boot", type=float, default=60, help="seconds after starting before that counts")
    p.add_argument("--idle", type=float, default=300, help="seconds unused, with the main server back, before unloading")
    p.add_argument("--wait", type=float, default=150, help="longest a request waits for the models")
    p.add_argument("--every", type=float, default=5)
    return p


if __name__ == "__main__":
    a = parser().parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    web.run_app(make_app(Gate(a)), host="0.0.0.0", port=a.port, access_log=None, print=None)
