"""The dashboard's Models tab: the models piFacet expects, which are on disk, a download for any that
are missing, what's serving now, and the other model files lying about (with a delete).

  GET  /api/models               the expected models, other files, disk space, services, what's served
  POST /api/models/download {id} fetch a missing model in the background (progress in GET)
  POST /api/models/delete {file} remove a model file from ~/models/gguf that nothing expects or uses
  POST /api/models/load {load}   "needed" (only while the main server is away) or "always"
  POST /api/models/restart {service}  restart the service a model belongs to, after a download

Downloads go to a .part file first and are renamed when complete, so a cut connection never leaves
a half model where a service would load it. One at a time: the Pi's SD card and power both prefer it.

    .venv/bin/python models.py    fetch every one that's missing (setup.sh does)
"""
import asyncio
import json
import os
import shutil
import sys
import tarfile
import time
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, web

import modelgate

HOME = Path.home()
MODELS = HOME / "models"
GGUF = MODELS / "gguf"
HF = Path(os.environ.get("HF_HOME", HOME / ".cache" / "huggingface")) / "hub"
SERVICES = ("modelgate", "llama-chat", "llama-embed", "modelhub", "voiceprint", "mcp-server", "wakeword")
HFURL = "https://huggingface.co/{repo}/resolve/main/{file}"

# What a new piFacet needs. size is the download, in bytes (shown before it starts, and for progress).
EXPECTED = [
    {"id": "chat", "role": "Chat", "name": "Gemma 4 E2B, Q4_0", "service": "llama-chat",
     "kind": "file", "path": "gguf/gemma-4-E2B-it-Q4_0.gguf", "size": 3041378400,
     "url": HFURL.format(repo="unsloth/gemma-4-E2B-it-GGUF", file="gemma-4-E2B-it-Q4_0.gguf"),
     "note": "Answers and picks tools. Pictures go to a bigger server when one answers."},
    {"id": "embed", "role": "Memory search", "name": "Qwen3 Embedding 0.6B, Q8_0", "service": "llama-embed",
     "kind": "file", "path": "gguf/Qwen3-Embedding-0.6B-Q8_0.gguf", "size": 639150592,
     "url": HFURL.format(repo="Qwen/Qwen3-Embedding-0.6B-GGUF", file="Qwen3-Embedding-0.6B-Q8_0.gguf"),
     "note": "Finds memories by meaning for the tool server."},
    {"id": "stt", "role": "Listening", "name": "Parakeet TDT 0.6B v3, int8", "service": "modelhub",
     "kind": "tar", "path": "stt/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8", "size": 488251891,
     "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
            "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
     "note": "Speech to text, 25 languages."},
    {"id": "tts", "role": "Voice", "name": "Pocket TTS, 18M English", "service": "modelhub",
     "kind": "hf", "files": [("kyutai/pocket-tts", "languages/english_18m_2026-10/model.safetensors"),
                             ("kyutai/pocket-tts-without-voice-cloning", "languages/english_18m_2026-10/tokenizer.model"),
                             ("kyutai/pocket-tts-without-voice-cloning",
                              "languages/english_18m_2026-10/embeddings/alba.safetensors")],
     "size": 0, "note": "Text to speech, about twice real time on the Pi, with voice cloning."},
    {"id": "voiceprint", "role": "Who's speaking", "name": "ECAPA speaker embeddings (SpeechBrain)",
     "service": "voiceprint", "kind": "hf",
     "files": [("speechbrain/spkrec-ecapa-voxceleb", f) for f in
               ("hyperparams.yaml", "embedding_model.ckpt", "mean_var_norm_emb.ckpt", "classifier.ckpt",
                "label_encoder.txt")],
     "size": 0, "note": "Knows voices it has been taught on the People tab."},
    {"id": "wake", "role": "Wake word", "name": "Keyword spotter, Zipformer 3.3M English", "service": "wakeword",
     "kind": "tar", "path": "kws/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01", "size": 17626723,
     "url": "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/"
            "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2",
     "note": "Hears a persona's name, as in \"Hey Viktor\". Turn it on under Wake word on the Face tab."},
]
BY_ID = {m["id"]: m for m in EXPECTED}


def gated(e, m):
    """What to do about a model whose makers want their terms accepted first."""
    if type(e).__name__ != "GatedRepoError":
        return ""
    return (f"Its makers want you to accept their terms first, once: sign in at https://huggingface.co/{m['files'][0][0]} "
            "and accept them, make a read token at https://huggingface.co/settings/tokens, then on the Pi run "
            "~/models/.venv/bin/hf auth login and try again.")


def hf_cached(repo, file):
    snaps = HF / ("models--" + repo.replace("/", "--")) / "snapshots"
    return any((s / file).exists() for s in snaps.glob("*")) if snaps.is_dir() else False


def dir_size(p: Path):
    if p.is_file():
        return p.stat().st_size
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file() and not f.is_symlink())


def open_files():
    """Every file a process of ours holds open or was started with: those aren't deleted."""
    held = set()
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            for arg in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0"):
                if arg.startswith(b"/") or arg.endswith(b".gguf"):
                    held.add(os.path.realpath(arg.decode(errors="replace")))
            for fd in os.scandir(f"/proc/{pid}/fd"):
                try:
                    held.add(os.readlink(fd.path))
                except OSError:
                    pass
        except (OSError, PermissionError):
            continue
    return held


class Models:
    def __init__(self):
        self.session = None
        self.job = None              # {"id", "done", "total", "error", "started", "finished"}

    async def http(self):
        if self.session is None or self.session.closed:
            self.session = ClientSession(timeout=ClientTimeout(total=None, sock_read=60))
        return self.session

    def present(self, m):
        if m["kind"] == "hf":
            return all(hf_cached(r, f) for r, f in m["files"])
        return (MODELS / m["path"]).exists()

    async def services(self):
        p = await asyncio.create_subprocess_exec("systemctl", "--user", "is-active", *map(modelgate.unit, SERVICES),
                                                 stdout=asyncio.subprocess.PIPE)
        out, _ = await p.communicate()
        return dict(zip(SERVICES, out.decode().split()))

    async def served(self):
        try:
            s = await self.http()
            async with s.get("http://127.0.0.1:1234/v1/models", timeout=ClientTimeout(total=3)) as r:
                return [{"id": m["id"], "type": m.get("model_type")} for m in (await r.json())["data"]]
        except (ClientError, OSError, TimeoutError, ValueError, KeyError):
            return None

    def others(self):
        known = {(MODELS / m["path"]).resolve() for m in EXPECTED if m["kind"] != "hf"}
        held = open_files()
        out = []
        for p in sorted(GGUF.iterdir()) if GGUF.is_dir() else []:
            if p.name.startswith(".") or p.resolve() in known:
                continue
            rp = os.path.realpath(p)
            used = rp in held or (p.is_dir() and any(h.startswith(rp + "/") for h in held))
            out.append({"file": p.name, "size": dir_size(p), "dir": p.is_dir(), "used": used,
                        "partial": p.name.endswith(".part")})
        return out

    async def get(self, request):
        services, served, gate = await asyncio.gather(self.services(), self.served(), self.gate())
        expected = []
        for m in EXPECTED:
            item = {k: m[k] for k in ("id", "role", "name", "service", "size", "note")}
            item["present"] = self.present(m)
            if item["present"] and m["kind"] != "hf":
                item["disk"] = dir_size(MODELS / m["path"])
            expected.append(item)
        du = shutil.disk_usage(MODELS)
        job = self.job and {**self.job, "done": self.progress()}
        return web.json_response({"expected": expected, "others": await asyncio.to_thread(self.others),
                                  "free": du.free, "disk": du.total, "services": services,
                                  "served": served, "job": job, "gate": gate, "load": modelgate.load_mode()}, headers={"Cache-Control": "no-store"})

    def progress(self):
        j = self.job
        if not j:
            return 0
        if j.get("finished") or BY_ID[j["id"]]["kind"] != "hf":
            return j["done"]
        # huggingface_hub writes blobs/<hash>.incomplete while it fetches
        return j["done"] + sum(f.stat().st_size for f in HF.glob("models--*/blobs/*.incomplete"))

    async def download(self, request):
        body = await request.json()
        m = BY_ID.get(body.get("id"))
        if not m:
            raise web.HTTPNotFound(text="No such model")
        if self.job and not self.job.get("finished"):
            raise web.HTTPConflict(text=f"Already downloading {BY_ID[self.job['id']]['name']}")
        if self.present(m):
            return web.json_response({"ok": True, "note": "Already here."})
        need = m["size"] * (2 if m["kind"] == "tar" else 1) + 2 ** 30
        if shutil.disk_usage(MODELS).free < need:
            raise web.HTTPInsufficientStorage(text="Not enough free space on the SD card")
        self.job = {"id": m["id"], "done": 0, "total": m["size"], "error": None, "started": time.time()}
        asyncio.create_task(self.fetch(m))
        return web.json_response({"ok": True})

    async def fetch(self, m):
        j = self.job
        try:
            if m["kind"] == "hf":
                await asyncio.to_thread(self.fetch_hf, m)
            else:
                await self.fetch_url(m, j)
        except Exception as e:                 # the page shows it; the next try starts clean
            j["error"] = gated(e, m) or str(e) or type(e).__name__
        j["finished"] = time.time()

    def fetch_hf(self, m):
        from huggingface_hub import hf_hub_download
        for repo, file in m["files"]:
            if not hf_cached(repo, file):
                path = hf_hub_download(repo, file)
                self.job["done"] += os.path.getsize(path)

    async def fetch_url(self, m, j):
        dest = MODELS / m["path"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        part = dest.parent / (Path(m["url"]).name + ".part")
        s = await self.http()
        async with s.get(m["url"]) as r:
            r.raise_for_status()
            j["total"] = int(r.headers.get("Content-Length") or m["size"])
            with open(part, "wb") as f:
                async for chunk in r.content.iter_chunked(1 << 20):
                    await asyncio.to_thread(f.write, chunk)
                    j["done"] += len(chunk)
        if m["kind"] == "tar":
            j["unpacking"] = True
            await asyncio.to_thread(self.unpack, part, dest)
            part.unlink()
        else:
            part.rename(dest)

    @staticmethod
    def unpack(archive, dest):
        tmp = dest.parent / (dest.name + ".unpacking")
        shutil.rmtree(tmp, ignore_errors=True)
        with tarfile.open(archive) as t:
            t.extractall(tmp, filter="data")
        inner = tmp / dest.name                  # the archive holds one folder of that name
        (inner if inner.is_dir() else tmp).rename(dest)
        shutil.rmtree(tmp, ignore_errors=True)

    async def delete(self, request):
        name = (await request.json()).get("file", "")
        item = next((o for o in await asyncio.to_thread(self.others) if o["file"] == name), None)
        if not item or "/" in name:
            raise web.HTTPNotFound(text="Not a model file this page can remove")
        if item["used"]:
            raise web.HTTPConflict(text="A running service is using it")
        if self.job and not self.job.get("finished") and name.endswith(".part"):
            raise web.HTTPConflict(text="That download is still going")
        p = GGUF / name
        await asyncio.to_thread(shutil.rmtree if item["dir"] else os.remove, p)
        return web.json_response({"ok": True, "freed": item["size"]})

    async def restart(self, request):
        svc = (await request.json()).get("service")
        if svc not in SERVICES:
            raise web.HTTPNotFound(text="No such service")
        p = await asyncio.create_subprocess_exec("systemctl", "--user", "restart", modelgate.unit(svc))
        await p.wait()
        return web.json_response({"ok": p.returncode == 0})

    async def gate(self):
        try:
            s = await self.http()
            async with s.get("http://127.0.0.1:1234/health", timeout=ClientTimeout(total=3)) as r:
                return await r.json()
        except (ClientError, OSError, TimeoutError, ValueError):
            return None

    async def set_load(self, request):
        """When the Pi's own models are loaded: "needed" (the main server is away) or "always"."""
        load = (await request.json()).get("load")
        if load not in ("needed", "always"):
            raise web.HTTPBadRequest(text="load: needed or always")
        modelgate.SETTINGS.parent.mkdir(parents=True, exist_ok=True)
        tmp = modelgate.SETTINGS.with_suffix(".tmp")
        tmp.write_text(json.dumps({"load": load}), encoding="utf-8")
        os.replace(tmp, modelgate.SETTINGS)
        return web.json_response({"ok": True})

    def routes(self):
        return [web.get("/api/models", self.get), web.post("/api/models/download", self.download),
                web.post("/api/models/delete", self.delete), web.post("/api/models/restart", self.restart),
                web.post("/api/models/load", self.set_load)]


async def fetch_missing():
    """Downloads what isn't here, one after another. How many didn't come."""
    m, failed = Models(), 0
    MODELS.mkdir(parents=True, exist_ok=True)
    for want in EXPECTED:
        if m.present(want):
            print(f"here already: {want['name']}", flush=True)
            continue
        print(f"fetching {want['name']}" + (f" ({want['size'] / 1e9:.1f} GB)" if want["size"] > 1e8 else ""), flush=True)
        m.job = {"id": want["id"], "done": 0, "total": want["size"], "error": None, "started": time.time()}
        await m.fetch(want)
        if m.job["error"]:
            failed += 1
            print(f"  that didn't work: {m.job['error']}", flush=True)
    if m.session:
        await m.session.close()
    return failed


if __name__ == "__main__":
    sys.exit(1 if asyncio.run(fetch_missing()) else 0)
