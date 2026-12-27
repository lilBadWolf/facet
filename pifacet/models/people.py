"""The dashboard's People tab: the web app's own People page (faces, voices, the catalog), run from
this dashboard so it works on the Pi's tool server without CORS or a second .local lookup.

  /app/...            the face's web files (~/pifacet/web), read-only: people.html and what it loads
  /faces..., /voices...  passed through to the tool server in use (modelgate says which: the main one, or
                      the Pi's own while that's away; they keep each other in step) as they come,
                      headers included: the admin key is still the browser's to give, never added here
  /eye/capture        the Pi camera's picture, for "Picture from the camera"
"""
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, web

TOOLS, GATE = "http://127.0.0.1:8282", "http://127.0.0.1:1234/health"
EYE = "http://127.0.0.1:8081"
WEB = Path.home() / "pifacet" / "web"
PASS_HEADERS = ("Authorization", "Content-Type", "X-Api-Key", "X-Admin-Key")


class People:
    def __init__(self):
        self.session = None

    async def http(self):
        if self.session is None or self.session.closed:
            self.session = ClientSession(timeout=ClientTimeout(total=60))
        return self.session

    async def relay(self, request, url):
        headers = {k: v for k, v in request.headers.items() if k.title() in PASS_HEADERS or k.lower().startswith("x-")}
        body = await request.read() if request.can_read_body else None
        try:
            s = await self.http()
            async with s.request(request.method, url, params=request.query, headers=headers, data=body,
                                 allow_redirects=False) as r:
                data = await r.read()
                out = {"Cache-Control": "no-store"}
                if "Content-Type" in r.headers:
                    out["Content-Type"] = r.headers["Content-Type"]
                return web.Response(status=r.status, body=data, headers=out)
        except (ClientError, OSError, TimeoutError):
            return web.json_response({"said": "The tool server isn't answering."}, status=502)

    async def tools(self, request):
        base = TOOLS
        try:
            s = await self.http()
            async with s.get(GATE, timeout=ClientTimeout(total=3)) as r:
                base = (await r.json())["tools"]["url"]
        except (ClientError, OSError, TimeoutError, ValueError, KeyError, TypeError):
            pass
        return await self.relay(request, base + request.path)

    async def capture(self, request):
        return await self.relay(request, EYE + "/capture")

    def routes(self):
        r = [web.get("/eye/capture", self.capture), web.static("/app", WEB, show_index=False, follow_symlinks=False)]
        for root in ("/faces", "/voices"):
            r += [web.route("*", root, self.tools), web.route("*", root + "/{tail:.*}", self.tools)]
        return r
