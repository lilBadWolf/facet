"""python test_modelgate.py (or pytest): the gate against a pretend main server, models and systemctl."""
import asyncio
import json
import pathlib
import sys

from aiohttp import ClientSession, web

sys.path[:0] = [str(pathlib.Path(__file__).resolve().parents[1] / "pifacet/models")]
import modelgate as G  # noqa: E402


class Box:
    """A server that can be switched off."""
    def __init__(self, name): self.name, self.on, self.hits = name, False, []
    async def run(self):
        async def h(r):
            if not self.on: raise web.HTTPServiceUnavailable()
            if r.path == "/health": return web.json_response({"ok": True})
            if r.path == "/actuator/health": return web.json_response({"status": "UP"})
            if r.path.startswith("/slots/"):
                self.hits.append(r.query["action"]); return web.json_response({"n_saved": 5})
            if r.path == "/v1/models": return web.json_response({"data": [{"id": "qwen3-embed"}]})
            self.hits.append(r.path)
            if r.path.endswith("speech"):
                s = web.StreamResponse(); await s.prepare(r)
                for i in range(3): await s.write(b"pcm%d" % i)
                return s
            return web.json_response({"by": self.name, "got": (await r.read()).decode()})
        app = web.Application(); app.router.add_route("*", "/{t:.*}", h)
        self.r = web.AppRunner(app); await self.r.setup(); s = web.TCPSite(self.r, "127.0.0.1", 0); await s.start()
        self.url = "http://127.0.0.1:%d" % s._server.sockets[0].getsockname()[1]


def scenario(fn):
    async def go(tmp):
        G.LISTED = tmp / "list.json"
        main, hub, chat, embed, tools, own, voice = [Box(n) for n in ("main", "hub", "chat", "embed", "tools", "own", "voice")]
        for b in (main, hub, chat, embed): await b.run()
        await tools.run(); await own.run(); await voice.run(); tools.on = own.on = True
        a = G.parser().parse_args(["--primary", main.url, "--hub", hub.url, "--chat", chat.url, "--embed", embed.url, "--tools", tools.url, "--own-tools", own.url, "--own-voice", voice.url, "--every", "9999", "--wait", "3"])
        t, calls, mode = [1000.0], [], ["needed"]
        async def control(verb, *units):
            calls.append((verb, *units))
            for u in units: {"modelhub": hub, "llama-chat": chat, "llama-embed": embed, "mcp-server": own, "voiceprint": voice}[u].on = verb == "start"
        class C:
            def __call__(self): return t[0]
        async def cache(): g.reads = getattr(g, "reads", 0) + 1
        g = G.Gate(a, control, C(), lambda: mode[0], cache)
        g.boxes = (tools, own, voice)
        r = web.AppRunner(G.make_app(g)); await r.setup(); s = web.TCPSite(r, "127.0.0.1", 0); await s.start()
        async with ClientSession("http://127.0.0.1:%d" % s._server.sockets[0].getsockname()[1]) as c:
            await asyncio.sleep(0.2)
            async def later(secs): t[0] += secs; await g.tend(); await asyncio.sleep(0.01)
            await fn(g, c, later, calls, mode, main, hub, chat, embed)
        for b in (main, hub, chat, embed, tools, own, voice): await b.r.cleanup()
        await r.cleanup()
    return lambda tmp_path: asyncio.run(go(tmp_path))


@scenario
async def test_loads_when_main_goes_and_unloads_when_back(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True
    await later(100)
    assert calls == [] and g.state() == "asleep"
    main.on = False
    await later(5); await later(10)
    assert calls == []                                  # a blip isn't an outage
    await later(5)
    assert {x[1] for x in calls} == {"modelhub", "llama-embed"} and {x[0] for x in calls} == {"start"}
    await later(5); assert g.state() == "awake"
    await later(5000); assert hub.on                    # as long as it's gone
    main.on = True; calls.clear()
    await later(5); await later(290); assert calls == []
    main.on = False; await later(5); main.on = True; await later(5); await later(290); assert calls == []   # patchy: counts anew
    await later(10); assert {x[0] for x in calls} == {"stop"} and not hub.on and not embed.on


@scenario
async def test_boot_waits_for_wifi(g, c, later, calls, mode, main, hub, chat, embed):
    await later(30); assert calls == []
    await later(31); assert calls


@scenario
async def test_a_request_wakes_them_and_streams(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True; await later(100)
    r = await c.post("/v1/chat/completions", json={"x": 1}); j = await r.json()
    assert j["by"] == "hub" and json.loads(j["got"]) == {"x": 1} and calls[0] == ("start", "modelhub", "llama-chat")
    r = await c.post("/v1/audio/speech", json={}); assert await r.read() == b"pcm0pcm1pcm2" and r.headers["Access-Control-Allow-Origin"] == "*"
    assert not embed.on
    await later(200); await later(50); assert hub.on
    await later(100); assert not hub.on
    h = await (await c.get("/health")).json(); assert h["jobs"]["chat"]["requests"] == 1 and h["jobs"]["tts"]["errors"] == 0


@scenario
async def test_embeddings_use_main_else_own(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True; await later(100)
    assert (await (await c.post("/v1/embeddings", json={})).json())["by"] == "main" and calls == []
    main.on = False                                     # gone since the last look
    assert (await (await c.post("/v1/embeddings", json={})).json())["by"] == "embed" and calls == [("start", "llama-embed")]


@scenario
async def test_asleep_it_still_lists_models_and_always_keeps_them(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True; await later(100)
    assert len((await (await c.get("/v1/models")).json())["data"]) == 4
    mode[0] = "always"; await later(5); await later(5000); assert hub.on and chat.on and embed.on
    mode[0] = "needed"; await later(5); await later(300); assert not hub.on


@scenario
async def test_what_chat_has_read_is_saved_and_restored(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True; await later(100); assert g.reads == 1
    await c.post("/v1/chat/completions", json={})
    assert chat.hits == ["restore", "restore"]           # before the request went on
    await later(5); await later(5); assert chat.hits == ["restore"] * 2 + ["save"] * 2
    await later(400); assert not chat.on
    await later(70); await later(5); assert g.reads == 2


@scenario
async def test_own_tools_always_run_and_voiceprints_while_the_main_ones_are_away(g, c, later, calls, mode, main, hub, chat, embed):
    main.on = True; tools, own, voice = g.boxes
    async def state(): return (await (await c.get("/health")).json())["tools"]
    await later(100); assert calls == [] and (await state())["url"] == tools.url
    await later(9000); assert calls == [] and own.on and (await state())["voice"] == "asleep"     # on standby, syncing
    own.on = False; await later(5); assert calls == [("start", "mcp-server")] and own.on          # stopped by something: back up
    tools.on = False; await later(5); await later(16)
    assert calls[1:] == [("start", "voiceprint")] and voice.on and not hub.on
    await later(5); assert (await state())["url"] == own.url and (await state())["voice"] == "awake"
    tools.on = True; await later(5); await later(250); assert voice.on
    await later(60); await later(5); assert not voice.on and own.on
    await later(9000); assert own.on and not voice.on


@scenario
async def test_models_that_never_load(g, c, later, calls, mode, main, hub, chat, embed):
    async def nothing(*x): pass
    g.control = nothing; clock = iter(range(1000, 9000)); g.clock = lambda: next(clock)
    assert (await c.post("/v1/chat/completions", json={})).status == 503


def test_the_houses_servers_come_from_the_settings_file(tmp_path, monkeypatch):
    monkeypatch.setattr(G, "SERVERS", tmp_path / "servers.json")
    a = G.parser().parse_args([])
    assert a.primary == [] and a.tools == [], "none unless they're named"
    G.SERVERS.write_text('{"models": ["http://a:1/", " http://b:2 "], "tools": "http://c:3"}')
    a = G.parser().parse_args([])
    assert a.primary == ["http://a:1", "http://b:2"] and a.tools == ["http://c:3"]
    for bad in ("not json", "[]", '{"models": 5}'):
        G.SERVERS.write_text(bad)
        assert G.servers("models") == []


def test_units_by_the_name_they_were_installed_under(tmp_path, monkeypatch):
    monkeypatch.setattr(G, "UNIT_DIR", tmp_path)
    assert G.unit("mcp-server") == "mcp-server"
    (tmp_path / "facet-mcp.service").touch()
    assert G.unit("mcp-server") == "facet-mcp" and G.unit("voiceprint") == "voiceprint" and G.unit("modelhub") == "modelhub"


@scenario
async def test_on_its_own_it_loads_and_stays(g, c, later, calls, mode, main, hub, chat, embed):
    g.a.primary, g.a.tools = [], []
    await later(100)
    await later(20)
    await later(5)
    assert g.state() == "awake" and hub.on and chat.on and embed.on
    calls.clear()
    await later(5000)
    assert hub.on and not [x for x in calls if x[0] == "stop"]
    h = await (await c.get("/health")).json()
    assert h["primary"] == {"ok": False, "url": None, "for": h["primary"]["for"]} and h["tools"]["url"] == g.a.own_tools

if __name__ == "__main__":
    import pathlib
    import tempfile
    for name, fn in [(n, f) for n, f in list(globals().items()) if n.startswith("test_")]:
        with tempfile.TemporaryDirectory() as d:
            fn(pathlib.Path(d))
        print("ok", name, flush=True)
