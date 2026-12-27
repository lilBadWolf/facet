"""wakeword: hears "Hey <persona>" for the Facet on the Pi's screen. All on the Pi: nothing is recorded or sent.

The face page (web/wakeword.js) sends its microphone here, already cleared of its own voice, and is told
which persona was called. Only the personas on the screen ("available" in the pack) are listened for, less
the ones turned off here: with several Pis, each can answer to its own.

  WS  /listen   16 kHz mono int16 in; {"type": "wake", "id", "phrase"} out. Pages on this Pi only.
  GET /status   model here?, phrases, listening?, the last name heard
  GET /health

Settings: ~/.config/pifacet/wake.json (the dashboard's Wake word card writes it):
  {"enabled": true, "sensitivity": 1..3, "asleep": true, "names": {"<persona id>": "how it's said, or, another way"},
   "off": ["<persona id>"]}
The settings, the pack and the model are looked at every second, so changes need no restart.
"""
import argparse
import asyncio
import json
import re
import time
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit

HOME = Path.home()
MODEL = HOME / "models/kws/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
PACK = HOME / "pifacet/web/pack.json"
SETTINGS = HOME / ".config/pifacet/wake.json"
PORT = 8292
LEVELS = {1: (1.0, 0.25), 2: (2.0, 0.1), 3: (3.0, 0.05)}      # sensitivity -> (boost, threshold)
WORDS = {"mr": "mister", "mrs": "missus", "ms": "miss", "dr": "doctor", "st": "saint", "mk": "mark", "jr": "junior",
         "1": "one", "2": "two", "3": "three", "4": "four", "5": "five", "6": "six", "7": "seven", "8": "eight",
         "9": "nine", "10": "ten", "ii": "two", "iii": "three", "iv": "four"}


def words(text):
    """What's said, as the model spells it: letters only, short forms and numbers as words."""
    text = unicodedata.normalize("NFKD", str(text)).encode("ascii", "ignore").decode().lower().replace("'", "")
    w = re.findall(r"[a-z]+|\d+", text)
    if len(w) > 1 and w[-1] == "i":                           # "Mk I"
        w[-1] = "one"
    return " ".join(x for x in (WORDS.get(x, x) for x in w) if x.isalpha())


def ways(name, own=""):
    """The ways a persona's name may be spelled for the model: the user's own, else worked out."""
    out = [words(x) for x in str(own or "").split(",")]
    out = [re.sub(r"^hey ", "", x) for x in out if x]
    if not out and (w := words(name)):
        out = list(dict.fromkeys([w, w.replace("kt", "ct")]))  # Viktor sounds as Victor does
    return out


def load_settings():
    try:
        s = json.loads(SETTINGS.read_text(encoding="utf-8"))
        s = s if isinstance(s, dict) else {}
    except (OSError, ValueError):
        s = {}
    level, names, off = s.get("sensitivity"), s.get("names"), s.get("off")
    return {"enabled": bool(s.get("enabled")), "sensitivity": level if level in LEVELS else 2,
            "asleep": s.get("asleep") is not False, "names": names if isinstance(names, dict) else {},
            "off": [x for x in off if isinstance(x, str)] if isinstance(off, list) else []}


def on_screen():
    try:
        p = json.loads(PACK.read_text(encoding="utf-8"))
        return [{"id": x["id"], "name": x.get("name") or x["id"]} for x in p["personas"] if x.get("available") is not False]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def phrases(settings=None):
    s = settings or load_settings()
    return [{**p, "say": ways(p["name"], s["names"].get(p["id"]))} for p in on_screen() if p["id"] not in s["off"]]


def model_here():
    return (MODEL / "tokens.txt").exists() and (MODEL / "bpe.model").exists()


class Spotter:
    def __init__(self):
        self.kws, self.generation, self.seen = None, 0, None
        self.phrases, self.error, self.last = [], "", None
        self.audio_at = 0.0

    @staticmethod
    def stamp():
        def at(p):
            try:
                return p.stat().st_mtime_ns
            except OSError:
                return 0
        return at(SETTINGS), at(PACK), model_here()

    def refresh(self):
        now = self.stamp()
        if now == self.seen:
            return
        self.seen = now
        self.generation += 1
        self.kws, self.error = None, ""
        s = load_settings()
        self.phrases = phrases(s)
        if not s["enabled"] or not now[2] or not self.phrases:
            return
        try:
            self.build(*LEVELS[s["sensitivity"]])
        except Exception as e:                                # the card shows it; the next change tries again
            self.error = str(e) or type(e).__name__

    def build(self, boost, threshold):
        import sentencepiece
        import sherpa_onnx
        sp = sentencepiece.SentencePieceProcessor(str(MODEL / "bpe.model"))
        self.ids = [p["id"] for p in self.phrases]            # a tag holds no spaces, so the persona's place in the list
        lines = [" ".join(sp.encode(f"HEY {w.upper()}", out_type=str)) + f" :{boost} #{threshold} @{i}"
                 for i, p in enumerate(self.phrases) for w in p["say"]]
        if not lines:
            raise ValueError("no persona on the screen has a name it can listen for")
        path = SETTINGS.parent / "wake-keywords.txt"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        part = lambda q: str(MODEL / f"{q}-epoch-12-avg-2-chunk-16-left-64.int8.onnx")
        self.kws = sherpa_onnx.KeywordSpotter(tokens=str(MODEL / "tokens.txt"), encoder=part("encoder"),
                                              decoder=part("decoder"), joiner=part("joiner"),
                                              keywords_file=str(path), num_threads=1)

    def feed(self, stream, samples):
        """The persona called in this piece of sound, or None."""
        stream.accept_waveform(16000, samples)
        hit = None
        while self.kws.is_ready(stream):
            self.kws.decode_stream(stream)
            tag = self.kws.get_result(stream)
            if tag:
                self.kws.reset_stream(stream)
                hit = self.phrases[int(tag)]
        if hit:
            self.last = {"id": hit["id"], "name": hit["name"], "at": time.time()}
        return hit


class Ear:
    """One page's microphone. The model hears a name best from a fresh start: after some silence it goes
    deaf to the next one. So silence isn't fed to it, and it starts anew when sound does, with the last
    0.3 s from before. Sound that never stops (music) keeps the one stream."""
    QUIET, HOLD, BEFORE = 1e-5, 10, 3        # power (-50 dB); 0.1 s pieces of it that end a stream; pieces kept

    def __init__(self, spot):
        self.spot, self.stream, self.generation, self.quiet, self.before = spot, None, -1, self.HOLD, []

    def hear(self, x):                                        # x: 0.1 s of sound
        import numpy as np
        if self.spot.kws is None or not len(x):
            self.stream = None
            return None
        self.quiet = self.quiet + 1 if float((x * x).mean()) < self.QUIET else 0
        if self.quiet >= self.HOLD or self.generation != self.spot.generation:
            self.stream = None
        if self.stream is None:
            self.before = (self.before + [x])[-self.BEFORE - 1:]
            if self.quiet:
                return None
            self.stream, self.generation = self.spot.kws.create_stream(), self.spot.generation
            x, self.before = np.concatenate(self.before), []
        return self.spot.feed(self.stream, x)


def main():
    import numpy as np
    from aiohttp import WSMsgType, web
    a = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    a.add_argument("--port", type=int, default=PORT)
    a = a.parse_args()
    spot = Spotter()

    async def listen(request):
        # Any page can open a socket to this port: only the ones this Pi serves may.
        if urlsplit(request.headers.get("Origin", "")).hostname not in ("127.0.0.1", "localhost"):
            raise web.HTTPForbidden(text="pages on this Pi only")
        ws = web.WebSocketResponse(max_msg_size=1 << 18, heartbeat=20)
        await ws.prepare(request)
        ear = Ear(spot)
        async for m in ws:
            if m.type != WSMsgType.BINARY:
                continue
            spot.audio_at = time.time()
            hit = ear.hear(np.frombuffer(m.data[:len(m.data) // 2 * 2], np.int16).astype(np.float32) / 32768)
            if hit:
                print(f"heard: hey {hit['name']}", flush=True)
                await ws.send_json({"type": "wake", "id": hit["id"], "phrase": hit["say"][0]})
        return ws

    async def status(request):
        return web.json_response({"model": model_here(), "ready": spot.kws is not None, "error": spot.error,
                                  "listening": spot.kws is not None and time.time() - spot.audio_at < 2,
                                  "phrases": spot.phrases, "last": spot.last, "now": time.time()})

    async def watch(app):
        async def loop():
            while True:
                spot.refresh()
                await asyncio.sleep(1)
        app["watch"] = asyncio.create_task(loop())

    app = web.Application()
    app.on_startup.append(watch)
    app.add_routes([web.get("/listen", listen), web.get("/status", status),
                    web.get("/health", lambda r: web.json_response({"ok": True}))])
    web.run_app(app, host="127.0.0.1", port=a.port, access_log=None, print=None)


if __name__ == "__main__":
    main()
