#!/usr/bin/env python3
"""Serves the Facet web face to the screen's browser: static files with "Cache-Control: no-cache",
so a deploy shows at the next reload instead of whenever the browser's cache lets go, /health
for the Pi's dashboard, and /boot for the face's boot box: which of the Pi's own services are ready
(the box fills as they come up). Run: python3 webserve.py DIR [--port 8080] (binds 127.0.0.1 only)."""
import argparse
import functools
import json
import os
import subprocess
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

# What the face waits for at boot, heaviest first: (user unit, what the box says, weight, URL, ready?)
# A unit that isn't installed or enabled is left out, so a Pi without a camera still finishes.
# The Pi's own models only load when the main model server is away (modelgate), so they aren't enabled
# and don't count; a Pi that loads them at boot has them enabled.
STEPS = [
    ("modelgate", "model server", 1, "http://127.0.0.1:1234/health", lambda j: bool(j.get("ok"))),
    ("llama-chat", "chat model", 4, "http://127.0.0.1:8090/health", lambda j: j.get("status") == "ok"),
    ("modelhub", "voice and listening", 3, "http://127.0.0.1:1235/health",
     lambda j: bool(j.get("ok") and j.get("stt_loaded") and j.get("speech_loaded"))),
    ("mcp-server", "tool server", 3, "http://127.0.0.1:8282/actuator/health", lambda j: j.get("status") == "UP"),
    ("llama-embed", "memory search", 1, "http://127.0.0.1:8091/health", lambda j: j.get("status") == "ok"),
    ("voiceprint", "voiceprints", 1, "http://127.0.0.1:8291/health", lambda j: bool(j.get("ok"))),
    ("pieye", "camera", 1, "http://127.0.0.1:8081/api/info", lambda j: True),
]
_enabled = None
_pool = ThreadPoolExecutor(len(STEPS))


def enabled():
    global _enabled
    if _enabled is None:
        units = [u + ".service" for u, *_ in STEPS]
        r = subprocess.run(["systemctl", "--user", "is-enabled", *units], capture_output=True, text=True)
        states = r.stdout.split()
        _enabled = {u for (u, *_), st in zip(STEPS, states) if st == "enabled"} if len(states) == len(units) else set()
    return _enabled


def ready(step):
    _, _, _, url, ok = step
    try:
        with urllib.request.urlopen(url, timeout=1.5) as r:
            return r.status == 200 and ok(json.loads(r.read() or b"{}"))
    except Exception:          # not up yet, loading (503), or not JSON: not ready
        return False


# The face's boot box asking is the sign it's on the screen: the heavy services wait for this
# mark (ExecStartPre in their units) so they don't starve Chromium while it starts.
FACE_UP = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "pifacet-face-up")


def boot_status():
    if not os.path.exists(FACE_UP):
        open(FACE_UP, "w").close()
    steps = [s for s in STEPS if s[0] in enabled()]
    done = list(_pool.map(ready, steps))
    return {"steps": [{"id": s[0], "label": s[1], "weight": s[2], "ready": d} for s, d in zip(steps, done)],
            "share": (sum(s[2] for s, d in zip(steps, done) if d) / (sum(s[2] for s in steps) or 1))}


class Handler(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path in ("/health", "/boot"):
            body = b'{"ok": true}' if self.path == "/health" else json.dumps(boot_status()).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")   # revalidate: a 304 when nothing changed
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("dir")
    p.add_argument("--port", type=int, default=8080)
    a = p.parse_args()
    ThreadingHTTPServer(("127.0.0.1", a.port), functools.partial(Handler, directory=a.dir)).serve_forever()


if __name__ == "__main__":
    main()
