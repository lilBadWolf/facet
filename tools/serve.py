"""Serve the web face locally.

    python tools/serve.py            # http://localhost:8765

Browsers only allow microphone access on https:// or http://localhost, so open
the page via localhost on the machine you're using. To use it from a phone or
another computer, put it behind HTTPS (e.g. `tailscale serve 8765`).
The page talks to omlx directly; this script only serves files.
"""

from __future__ import annotations

import argparse
import functools
import http.server
import mimetypes
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"

# Windows' registry sometimes maps .js to text/plain, which breaks ES modules.
for ext, mime in {".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
                  ".wasm": "application/wasm", ".bin": "application/octet-stream"}.items():
    mimetypes.add_type(mime, ext)


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    args = ap.parse_args()
    subprocess.run([sys.executable, str(ROOT / "tools" / "build_pack.py")], check=True)
    handler = functools.partial(Handler, directory=str(WEB))
    with http.server.ThreadingHTTPServer((args.host, args.port), handler) as httpd:
        print(f"Facet web face: http://localhost:{args.port}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
