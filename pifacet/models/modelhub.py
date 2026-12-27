#!/usr/bin/env python3
"""piFacet's model server: one OpenAI-style /v1 for every local model, shaped like omlx's
so Facet can list it next to omlx (Settings → servers) and use it when the main one isn't there.

    .venv/bin/python modelhub.py --port 1234

  GET  /v1/models                 every model, tagged like omlx's (model_type: vlm, audio_stt, audio_tts, embedding)
  POST /v1/chat/completions       -> llama.cpp server (--chat), streamed or not, tool calls and pictures included
  POST /v1/embeddings             -> llama.cpp server (--embed)
  POST /v1/audio/transcriptions   Parakeet TDT 0.6B v3 (sherpa-onnx, int8): multipart "file" -> {"text": ...}
  POST /v1/audio/speech           Kyutai Pocket TTS: {"input", "voice" | "ref_audio" (base64 WAV), "speed",
                                  "response_format": pcm (24 kHz s16le mono) | wav | mp3 | flac | opus}
  GET  /v1/audio/voices           Pocket's built-in voices
  GET  /health

One speech model, int8, loaded at start: pocket-tts-fast (18M, ~2x real time on the Pi, first
audio in ~0.14 s; clones a ref_audio clip loosely, ECAPA 0.32 to the House clip). Another model
id is refused (404), never swapped. --tts-id pocket-tts --tts-language "" serves the 100M one
instead (closer clones, 0.55, but ~0.85x real time here). pcm at speed 1 is streamed as it's made.
A ref_audio clip is turned into a voice once and kept (voices/<model>/<sha1>.safetensors);
ref_text is accepted and not needed. Voice names Pocket doesn't have (OpenAI's
"alloy"…) speak in --default-voice. Each model does one request at a time; others wait.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import io
import json
import logging
import re
import struct
import subprocess
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np
import soundfile as sf
from aiohttp import ClientSession, ClientTimeout, web

import modelgate

log = logging.getLogger("modelhub")
LAST_CHAT = Path("/tmp/modelhub-last-chat.json")

BUILTIN_VOICES = ["alba", "anna", "azelma", "bill_boerst", "caro_davy", "charles", "cosette", "eponine",
                  "eve", "fantine", "george", "jane", "jean", "javert", "marius", "mary", "michael", "paul",
                  "peter_yearsley", "stuart_bell", "vera", "giovanni", "lola", "juergen", "rafael", "estelle"]
MAX_UPLOAD = 25 * 1024 * 1024


def error(status: int, message: str) -> web.Response:
    return web.json_response({"error": {"message": message, "type": "invalid_request_error" if status < 500
                                        else "server_error"}}, status=status)


def decode_audio(data: bytes) -> tuple[np.ndarray, int]:
    """Any audio -> mono float32 and its rate (WAV/FLAC/OGG directly, anything else through ffmpeg at 16 kHz)."""
    try:
        y, sr = sf.read(io.BytesIO(data), dtype="float32", always_2d=True)
        return y.mean(axis=1), sr
    except Exception:
        out = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1",
                              "-ar", "16000", "-f", "f32le", "-"], input=data, check=True,
                             capture_output=True, timeout=60).stdout
        return np.frombuffer(out, dtype=np.float32).copy(), 16000


def wav_bytes(pcm16: bytes, rate: int) -> bytes:
    n = len(pcm16)
    return (b"RIFF" + struct.pack("<I", 36 + n) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
            + b"data" + struct.pack("<I", n) + pcm16)


def ffmpeg_pcm(pcm16: bytes, rate: int, args: list[str], fmt: str) -> bytes:
    return subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "s16le", "-ar", str(rate), "-ac", "1",
                           "-i", "pipe:0", *args, "-f", fmt, "-"], input=pcm16, check=True,
                          capture_output=True, timeout=120).stdout


class Stt:
    def __init__(self, model_dir: Path, threads: int):
        import sherpa_onnx
        d = model_dir
        self.rec = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=str(d / "encoder.int8.onnx"), decoder=str(d / "decoder.int8.onnx"),
            joiner=str(d / "joiner.int8.onnx"), tokens=str(d / "tokens.txt"),
            num_threads=threads, model_type="nemo_transducer", decoding_method="greedy_search")
        self.lock = threading.Lock()

    def transcribe(self, samples: np.ndarray, rate: int) -> str:
        with self.lock:
            s = self.rec.create_stream()
            s.accept_waveform(rate, samples)
            self.rec.decode_stream(s)
            return s.result.text.strip()


class Tts:
    """One Pocket TTS model, int8 (about 2.7x faster on the Pi's CPU, same sound)."""

    def __init__(self, voices_dir: Path, default_voice: str, language: str | None):
        import torch
        from pocket_tts import TTSModel
        torch.set_num_threads(4)
        self.model = TTSModel.load_model(language=language, quantize=True)
        self.rate = int(self.model.sample_rate)
        self.dir = voices_dir / (language or "default")    # a voice state belongs to one model
        self.dir.mkdir(parents=True, exist_ok=True)
        self.default = default_voice
        self.states: OrderedDict[str, dict] = OrderedDict()   # most recently used last
        self.lock = threading.Lock()
        self._state(default_voice)                           # warm: the first request needn't load it

    def _state(self, key: str, clip: bytes | None = None):
        if key in self.states:
            self.states.move_to_end(key)
            return self.states[key]
        if clip is None:
            state = self.model.get_state_for_audio_prompt(key)
        else:
            saved = self.dir / f"{key}.safetensors"
            if saved.exists():
                state = self.model.get_state_for_audio_prompt(str(saved))
            else:
                from pocket_tts import export_model_state
                with tempfile.NamedTemporaryFile(suffix=".wav") as f:
                    f.write(clip)
                    f.flush()
                    t = time.time()
                    state = self.model.get_state_for_audio_prompt(f.name)
                export_model_state(state, str(saved))
                log.info("new cloned voice %s (%.1f s)", key[:10], time.time() - t)
        self.states[key] = state
        while len(self.states) > 24:
            self.states.popitem(last=False)
        return state

    def _voice(self, voice: str | None, ref_audio: str | None):
        if ref_audio:
            clip = base64.b64decode(ref_audio.split(",", 1)[-1], validate=False)
            return self._state(hashlib.sha1(clip).hexdigest(), clip)
        v = (voice or "").lower()
        return self._state(v if v in BUILTIN_VOICES else self.default)

    @staticmethod
    def pcm16(audio) -> bytes:
        y = audio.detach().cpu().numpy().astype(np.float32)
        return (np.clip(y, -1, 1) * 32767).astype("<i2").tobytes()

    def speak(self, text: str, voice: str | None, ref_audio: str | None) -> bytes:
        with self.lock:
            return self.pcm16(self.model.generate_audio(self._voice(voice, ref_audio), text))

    def stream(self, text: str, voice: str | None, ref_audio: str | None, put):
        """Calls put(bytes) for each piece as it's made, then put(None)."""
        try:
            with self.lock:
                for chunk in self.model.generate_audio_stream(self._voice(voice, ref_audio), text):
                    put(self.pcm16(chunk))
        finally:
            put(None)


class Hub:
    def __init__(self, a):
        self.a = a
        self.stt: Stt | None = None
        # One speech model per server (Facet's rule): Pocket's 18M English by default, which keeps
        # ahead of real time on the Pi. --tts-id pocket-tts --tts-language "" for the 100M one
        # (clones closer, but slower than real time here).
        self.tts_variants = {a.tts_id: a.tts_language or None}
        self.tts: dict[str, Tts] = {}
        self.tts_loading = asyncio.Lock()
        self.http: ClientSession | None = None
        self.started = time.time()
        self.seer: dict | None = None         # a vision model elsewhere that's answering: {"url", "model"}
        self.jobs = {"/v1/chat/completions": "chat", "/v1/embeddings": "embed",
                     "/v1/audio/transcriptions": "stt", "/v1/audio/speech": "tts"}
        self.counts = {j: {"requests": 0, "errors": 0, "busy": 0, "seconds": 0.0, "last": None}
                       for j in self.jobs.values()}
        self.models = [
            {"id": a.chat_id, "type": a.chat_type, "upstream": a.chat},
            {"id": a.embed_id, "type": "embedding", "upstream": a.embed},
            {"id": a.stt_id, "type": "audio_stt"},
            {"id": a.tts_id, "type": "audio_tts"},
        ]

    async def start(self, app):
        self.http = ClientSession(timeout=ClientTimeout(total=None, sock_connect=5))
        loop = asyncio.get_running_loop()
        t = time.time()
        self.stt = await loop.run_in_executor(None, Stt, Path(self.a.stt_dir), self.a.stt_threads)
        log.info("Parakeet ready (%.1f s)", time.time() - t)
        await self.speaker(self.a.tts_id)               # the default one, warm
        if self.a.vision and self.a.chat_type == "llm":
            asyncio.create_task(self.watch_vision())

    async def speaker(self, model_id: str | None) -> Tts:
        """The Pocket model asked for (an unknown id means the default), loaded on first use."""
        if model_id and model_id not in self.tts_variants:
            raise LookupError(f"'{model_id}' isn't on this server; its speech model is '{self.a.tts_id}'.")
        mid = self.a.tts_id
        async with self.tts_loading:
            if mid not in self.tts:
                t = time.time()
                self.tts[mid] = await asyncio.get_running_loop().run_in_executor(
                    None, Tts, Path(self.a.voices), self.a.default_voice, self.tts_variants[mid])
                log.info("%s ready (%.1f s)", mid, time.time() - t)
        return self.tts[mid]

    async def stop(self, app):
        if self.http:
            await self.http.close()

    async def list_models(self, request):
        now = int(time.time())
        return web.json_response({"object": "list", "data": [
            {"id": m["id"], "object": "model", "created": now, "owned_by": "piFacet",
             "model_type": self.type_of(m), "type": self.type_of(m)}
            for m in self.models]})

    def type_of(self, m: dict) -> str:
        """A text-only chat model counts as seeing while a vision model elsewhere answers (it
        describes the pictures), so a Facet offers its look tool then."""
        return "vlm" if m["type"] == "llm" and m["id"] == self.a.chat_id and self.seer else m["type"]

    # ---- seeing through another server -------------------------------------------------------
    # This server's chat model reads text only. While one of --vision answers with a vision model
    # (omlx's model_type "vlm"), each picture in a request is described there and the words go to
    # the chat model in its place; with none, the picture becomes a note that it couldn't be seen.
    async def watch_vision(self):
        urls = [u.strip().rstrip("/") for u in self.a.vision.split(",") if u.strip()]
        while True:
            found = None
            for url in urls:
                try:
                    async with self.http.get(url + "/v1/models", timeout=ClientTimeout(total=4)) as r:
                        data = (await r.json()).get("data") or []
                    vlm = [m["id"] for m in data if (m.get("model_type") or m.get("type")) == "vlm"]
                    if vlm:
                        found = {"url": url, "model": vlm[0]}
                        break
                except Exception:              # noqa: BLE001 — not there now
                    continue
            if found != self.seer:
                log.info("pictures: %s", f"seen by {found['model']} at {found['url']}" if found else "no vision model reachable")
            self.seer = found
            await asyncio.sleep(60)

    @staticmethod
    def has_pictures(req: dict) -> bool:
        return any(isinstance(m.get("content"), list) and any(p.get("type") == "image_url" for p in m["content"])
                   for m in req.get("messages") or [])

    async def describe(self, url: str, question: str) -> str:
        seer = self.seer
        if not seer:
            return "(A picture came, but nothing here can see pictures right now.)"
        ask = ("Describe this picture for someone who can't see it, in a few plain sentences: who and what is in it, "
               "what they're doing, any writing, and anything that bears on this: " + (question or "what's there"))
        body = {"model": seer["model"], "temperature": 0.2, "max_tokens": 220, "stream": False,
                "chat_template_kwargs": {"enable_thinking": False},
                "messages": [{"role": "user", "content": [{"type": "text", "text": ask},
                                                          {"type": "image_url", "image_url": {"url": url}}]}]}
        t = time.time()
        try:
            async with self.http.post(seer["url"] + "/v1/chat/completions", json=body, timeout=ClientTimeout(total=90)) as r:
                text = ((await r.json())["choices"][0]["message"].get("content") or "").strip()
        except Exception as e:                 # noqa: BLE001
            log.warning("describing a picture at %s failed: %s", seer["url"], e)
            return "(A picture came, but it couldn't be looked at just now.)"
        text = re.sub(r"(?s)<think>.*?</think>", "", text).strip()
        log.info("picture described by %s in %.1f s (%d chars)", seer["model"], time.time() - t, len(text))
        return f"(What the picture shows: {text})"

    async def see_for(self, req: dict):
        """Each picture in the request as words (in place), for a chat model that reads text only."""
        msgs = req.get("messages") or []
        question = next((self.text_of(m) for m in reversed(msgs) if m.get("role") == "user"), "")
        for m in msgs:
            if not isinstance(m.get("content"), list):
                continue
            parts = []
            for part in m["content"]:
                if part.get("type") == "image_url":
                    parts.append(await self.describe((part.get("image_url") or {}).get("url", ""), question[-400:]))
                elif part.get("type") == "text":
                    parts.append(part.get("text") or "")
            m["content"] = "\n".join(p for p in parts if p)

    @staticmethod
    def text_of(m: dict) -> str:
        c = m.get("content")
        if isinstance(c, list):
            return "\n".join(p.get("text") or "" for p in c if p.get("type") == "text")
        return c or ""

    # ---- choosing a tool first ---------------------------------------------------------------
    # A small model told to stay in character answers a request for a tool in character instead
    # ("The lights are now on.") nearly every time, yet picks the right tool every time when asked
    # only that (Gemma 4 E2B on the Pi: 11 of 11, against 1 of 9 with the persona's prompt). So
    # with --route, a new message first goes to a plain routing prompt with the tools, at
    # temperature 0: a call goes back to the client as the answer; "CHAT" means the persona
    # answers, without the tools. After a tool's result the persona answers, without the tools.
    ROUTER = ("You route requests for a voice assistant in a home. Act on the last message only; the earlier ones are "
              "context. If answering needs current or outside information (weather, news, facts, prices, anything looked "
              "up) or an action (a reminder, remembering a fact, a device, a calculation), call the right tool with the "
              "right arguments. If it's just conversation, reply with the single word: CHAT.")
    # Facet's note with each message ("[For you, not said aloud: It's 6:40 PM. You're in the Office.]")
    # reads to the router as "don't act" (the weather went unasked); as plain context it doesn't.
    NOTE = re.compile(r"^\[For you, not said aloud:\s*(.*?)\]\s*", re.S)

    @classmethod
    def as_context(cls, text: str) -> str:
        def plain(m):
            inner = " ".join(m.group(1).split()).replace("You're", "The user is").replace("you're", "the user is")
            return f"[Context: {inner}]\n\n"
        return cls.NOTE.sub(plain, text, count=1)

    def routing(self, req: dict, max_tokens: int = 150) -> dict:
        ctx = []
        for m in (req.get("messages") or [])[1:]:
            role = m.get("role")
            if role == "user" or (role == "assistant" and not m.get("tool_calls")):
                text = self.text_of(m).strip()
                if text:
                    ctx.append({"role": role, "content": (self.as_context(text) if role == "user" else text)[-1500:]})
        ctx = ctx[-6:]
        while ctx and ctx[0]["role"] != "user":
            ctx.pop(0)
        return {"messages": [{"role": "system", "content": self.ROUTER}, *ctx], "tools": req["tools"],
                "temperature": 0, "max_tokens": max_tokens, "stream": False,
                "chat_template_kwargs": {"enable_thinking": False}}

    async def route(self, req: dict) -> list | None:
        """The tool calls the last message needs ([] for conversation), or None if routing failed."""
        names = {(t.get("function") or {}).get("name") for t in req.get("tools") or []}
        t = time.time()
        try:
            async with self.http.post(self.a.chat + "/v1/chat/completions", json=self.routing(req)) as r:
                m = (await r.json())["choices"][0]["message"]
        except Exception as e:                 # noqa: BLE001 — then the old way
            log.warning("routing failed: %s", e)
            return None
        calls = [c for c in m.get("tool_calls") or [] if (c.get("function") or {}).get("name") in names]
        log.info("routed in %.1f s: %s", time.time() - t, ", ".join(c["function"]["name"] for c in calls) or "chat")
        return [{"id": c.get("id") or f"call_{i}", "type": "function",
                 "function": {"name": c["function"]["name"], "arguments": c["function"].get("arguments") or "{}"}}
                for i, c in enumerate(calls)]

    def calls_reply(self, req: dict, calls: list):
        base = {"id": f"chatcmpl-route{int(time.time() * 1000)}", "created": int(time.time()),
                "model": req.get("model") or self.a.chat_id}
        if not req.get("stream"):
            return web.json_response({**base, "object": "chat.completion", "choices": [{"index": 0, "finish_reason": "tool_calls",
                                      "message": {"role": "assistant", "content": "", "tool_calls": calls}}]})
        ev = lambda delta, finish=None: "data: " + json.dumps({**base, "object": "chat.completion.chunk", "choices": [
            {"index": 0, "delta": delta, "finish_reason": finish}]}) + "\n\n"
        body = ev({"role": "assistant", "content": None,
                   "tool_calls": [{"index": i, **c} for i, c in enumerate(calls)]}) + ev({}, "tool_calls") + "data: [DONE]\n\n"
        return web.Response(body=body.encode(), content_type="text/event-stream", headers={"Cache-Control": "no-cache"})

    @staticmethod
    def without_tools(req: dict) -> dict:
        return {k: v for k, v in req.items() if k not in ("tools", "tool_choice")}

    async def routed(self, request, req: dict):
        """--route: the routing pass, then the call or the persona's answer (no tools)."""
        msgs = req.get("messages") or []
        last = msgs[-1] if msgs else {}
        if last.get("role") == "user" and int(req.get("max_tokens") or 0) == 1:
            # A warm-up (Facet sends one on waking): warm both prompts, each in its own slot.
            try:
                async with self.http.post(self.a.chat + "/v1/chat/completions", json=self.routing(req, 1)) as r:
                    await r.read()
            except Exception:                  # noqa: BLE001
                pass
            return await self.proxy(request, self.a.chat, json.dumps(self.without_tools(req)).encode())
        if last.get("role") == "user":
            calls = await self.route(req)
            if calls is None:
                return None
            if calls:
                return self.calls_reply(req, calls)
        return await self.proxy(request, self.a.chat, json.dumps(self.without_tools(req)).encode())

    async def health(self, request):
        return web.json_response({"ok": bool(self.stt and self.tts), "speech_loaded": sorted(self.tts),
                                  "stt_loaded": self.stt is not None, "since": self.started,
                                  "jobs": self.counts})

    @web.middleware
    async def count(self, request, handler):
        """Requests, errors, time and what is running now, per job, for the dashboard."""
        job = self.jobs.get(request.path) if request.method == "POST" else None
        if not job:
            return await handler(request)
        c = self.counts[job]
        c["requests"] += 1
        c["busy"] += 1
        t = time.time()
        ok = False
        try:
            resp = await handler(request)
            ok = resp.status < 400
            return resp
        finally:
            c["busy"] -= 1
            c["seconds"] += time.time() - t
            c["last"] = t
            if not ok:
                c["errors"] += 1

    async def proxy(self, request, upstream: str, body: bytes | None = None):
        body = body if body is not None else await request.read()
        headers = {"Content-Type": request.headers.get("Content-Type", "application/json")}
        try:
            async with self.http.post(upstream + request.path, data=body, headers=headers) as r:
                ctype = r.headers.get("Content-Type", "application/json")
                if "text/event-stream" not in ctype:
                    return web.Response(body=await r.read(), status=r.status, content_type=ctype.split(";")[0])
                out = web.StreamResponse(status=r.status, headers={"Content-Type": ctype, "Cache-Control": "no-cache"})
                await out.prepare(request)
                async for chunk in r.content.iter_any():
                    await out.write(chunk)
                await out.write_eof()
                return out
        except OSError as e:
            return error(503, f"The model behind {request.path} isn't running ({e}).")

    # A small model often answers a question that needs a tool with just its "one moment" line
    # ("I'll check the weather for you.") and stops, so the client hears the promise and nothing
    # more. When tools were offered for the user's message, none was called and the text
    # promises a lookup, ask again with a tool call required, and hand the client the call as
    # part of the same answer (after the words it already has), streamed or not.
    # Also a picture promised but not shown, and show_picture's own choice written as an
    # expression tag ("[find] Canada goose.", "[gif] A happy dance.") instead of called.
    PROMISE = re.compile(r"\b(i'?ll|i will|let me|i'?m going to|going to|i need to)\b[^.?!]*"
                         r"\b(check|look|find|get|search|see|fetch|pull|grab)\b"
                         r"|\b(one moment|just a moment|a moment|hang on|hold on|checking)\b", re.I)
    SHOW_PROMISE = re.compile(r"\b(i'?ll|i will|let me|i'?m going to|going to|i can|here'?s|here is)\b[^.?!]*"
                              r"\b(show|display|bring up)\b|^\s*\[(find|gif|web|last)\]", re.I)

    def unpromised(self, msgs: list) -> list:
        """The history without past exchanges answered only by a promise (no tool call): they say
        nothing, and a small model copies them, promising again instead of calling."""
        out = []
        for m in msgs[:-1]:
            c = m.get("content")
            if m.get("role") == "assistant" and not m.get("tool_calls") and isinstance(c, str) and len(c) < 240 \
                    and (self.PROMISE.search(c) or self.SHOW_PROMISE.search(c)) and out and out[-1].get("role") == "user":
                out.pop()
                continue
            out.append(m)
        return out + msgs[-1:]

    def promised(self, req: dict, text: str) -> bool:
        msgs = req.get("messages") or []
        shows = any((t.get("function") or {}).get("name") == "show_picture" for t in req.get("tools") or [])
        return bool(req.get("tools")) and req.get("tool_choice") in (None, "auto") and bool(msgs) \
            and msgs[-1].get("role") == "user" \
            and bool(self.PROMISE.search(text or "") or (shows and self.SHOW_PROMISE.search(text or "")))

    async def follow_through(self, req: dict, text: str):
        # The same question again, not the promise as a reply to go on from (the model then keeps
        # talking and may never call), at temperature 0, where this model calls reliably.
        again = {**req, "stream": False, "tool_choice": "required", "temperature": 0,
                 "max_tokens": max(int(req.get("max_tokens") or 0), 256)}
        try:
            async with self.http.post(self.a.chat + "/v1/chat/completions", json=again) as r:
                calls = (await r.json())["choices"][0]["message"].get("tool_calls") or []
        except Exception as e:                 # noqa: BLE001 — then the answer stays as it was
            log.warning("follow-through failed: %s", e)
            return []
        log.info("follow-through: %s after %r", ", ".join(c["function"]["name"] for c in calls) or "no call", text[:60])
        return calls

    # Some small models, given a tool's result, call the same tool again instead of answering
    # (until the client's rounds run out). A call that repeats one already answered since the
    # user's message: ask for the answer instead, with no tools.
    @staticmethod
    def _key(name, args):
        try:
            args = json.dumps(json.loads(args or "{}"), sort_keys=True)
        except (ValueError, TypeError):
            pass
        return f"{name}:{args}"

    def repeats(self, req: dict, calls: list) -> bool:
        msgs = req.get("messages") or []
        last_user = max((i for i, m in enumerate(msgs) if m.get("role") == "user"), default=-1)
        done = {self._key(c["function"]["name"], c["function"].get("arguments"))
                for m in msgs[last_user + 1:] if m.get("role") == "assistant" for c in m.get("tool_calls") or []}
        return bool(calls) and bool(done) and all(self._key(c["function"]["name"], c["function"].get("arguments")) in done for c in calls)

    async def answer_now(self, req: dict) -> str:
        again = {k: v for k, v in req.items() if k not in ("tools", "tool_choice")} | {"stream": False}
        try:
            async with self.http.post(self.a.chat + "/v1/chat/completions", json=again) as r:
                text = (await r.json())["choices"][0]["message"].get("content") or ""
        except Exception as e:                 # noqa: BLE001
            log.warning("answer without tools failed: %s", e)
            return ""
        log.info("repeated a call: answered without tools (%d chars)", len(text))
        return text

    async def chat(self, request):
        raw = await request.read()
        try:
            req = json.loads(raw)
        except ValueError:
            req = {}
        drop = {t for t in self.a.drop_tools.split(",") if t}
        if drop and req.get("tools"):           # tools this server's model doesn't get
            kept = [t for t in req["tools"] if (t.get("function") or {}).get("name") not in drop]
            if len(kept) != len(req["tools"]):
                if kept: req["tools"] = kept
                else: req.pop("tools"); req.pop("tool_choice", None)
                sysm = (req.get("messages") or [{}])[0]
                if "show_picture" in drop and sysm.get("role") == "system" and isinstance(sysm.get("content"), str):
                    sysm["content"] += "\n\nYou can't show pictures or GIFs here: if asked, say so in a few words, in character."
                raw = json.dumps(req).encode()
        # Gemma 4 and Qwen3 think first unless told not to, and a Facet doesn't say: a short spoken
        # answer then goes on hidden reasoning (all of max_tokens on the Pi, and nothing said).
        if not self.a.think and "chat_template_kwargs" not in req:
            req["chat_template_kwargs"] = {"enable_thinking": False}
            raw = json.dumps(req).encode()
        if self.a.chat_type == "llm" and self.has_pictures(req):
            await self.see_for(req)
            raw = json.dumps(req).encode()
        if not req.get("tools"):
            return await self.proxy(request, self.a.chat, raw)
        LAST_CHAT.write_bytes(raw)
        if self.a.route and req.get("tool_choice") in (None, "auto"):
            out = await self.routed(request, req)
            if out is not None:
                return out            # the last request with tools, for looking into a bad answer
        msgs = self.unpromised(req.get("messages") or [])
        if len(msgs) != len(req.get("messages") or []):
            log.info("left out %d promise-only exchanges", (len(req["messages"]) - len(msgs)) // 2)
            req["messages"] = msgs
            raw = json.dumps(req).encode()
        try:
            async with self.http.post(self.a.chat + request.path, data=raw, headers={"Content-Type": "application/json"}) as r:
                ctype = r.headers.get("Content-Type", "application/json")
                if r.status != 200:
                    return web.Response(body=await r.read(), status=r.status, content_type=ctype.split(";")[0])
                if "text/event-stream" not in ctype:
                    data = await r.json()
                    m = data["choices"][0]["message"]
                    if m.get("tool_calls") and self.repeats(req, m["tool_calls"]):
                        text = await self.answer_now(req)
                        if text:
                            m.pop("tool_calls")
                            m["content"] = (m.get("content") or "") + text
                            data["choices"][0]["finish_reason"] = "stop"
                    elif not m.get("tool_calls") and self.promised(req, m.get("content")):
                        calls = await self.follow_through(req, m.get("content"))
                        if calls:
                            m["tool_calls"] = calls
                            data["choices"][0]["finish_reason"] = "tool_calls"
                    return web.json_response(data)
                # Streamed: words go through as they come; tool calls and the end (the finish
                # chunk and [DONE]) are held until it's clear whether to add a call, or to answer
                # instead of a repeated one.
                out = web.StreamResponse(status=200, headers={"Content-Type": ctype, "Cache-Control": "no-cache"})
                await out.prepare(request)
                text, called, held, buf, last = "", False, [], b"", None
                call_lines, got = [], {}               # the calls' chunks, and the calls by index
                async for chunk in r.content.iter_any():
                    buf += chunk
                    *lines, buf = buf.split(b"\n")
                    for line in lines:
                        s = line.strip()
                        if s.startswith(b"data: {"):
                            ev = json.loads(s[6:])
                            ch = (ev.get("choices") or [{}])[0]
                            d = ch.get("delta") or {}
                            text += d.get("content") or ""
                            last = ev
                            if d.get("tool_calls"):
                                called = True
                                for tc in d["tool_calls"]:
                                    g = got.setdefault(tc.get("index", 0), {"function": {"name": "", "arguments": ""}})
                                    f = tc.get("function") or {}
                                    g["function"]["name"] += f.get("name") or ""
                                    g["function"]["arguments"] += f.get("arguments") or ""
                                call_lines.append(line + b"\n")
                                continue
                            if ch.get("finish_reason"):
                                held.append(line + b"\n"); continue
                        elif s == b"data: [DONE]":
                            held.append(line + b"\n"); continue
                        elif held and not s:
                            held.append(b"\n"); continue
                        await out.write(line + b"\n")
                if buf:
                    held.append(buf)
                base = {k: last[k] for k in ("id", "created", "model", "object") if k in (last or {})}

                def chunk(delta, finish=None):
                    return f"data: {json.dumps({**base, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': finish}]})}\n\n".encode()
                if called and self.repeats(req, list(got.values())):
                    answer = await self.answer_now(req)
                    if answer:
                        call_lines, held = [chunk({"content": answer}), chunk({}, "stop"), b"data: [DONE]\n\n"], []
                for c in call_lines:
                    await out.write(c)
                if not called and last and self.promised(req, text):
                    calls = await self.follow_through(req, text)
                    if calls:
                        base = {k: last[k] for k in ("id", "created", "model", "object") if k in last}
                        delta = {"tool_calls": [{"index": i, "id": c.get("id") or f"call_{i}", "type": "function",
                                                 "function": c["function"]} for i, c in enumerate(calls)]}
                        held = [f"data: {json.dumps({**base, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]})}\n\n".encode(),
                                f"data: {json.dumps({**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}]})}\n\n".encode(),
                                b"data: [DONE]\n\n"]
                for h in held:
                    await out.write(h)
                await out.write_eof()
                return out
        except OSError as e:
            return error(503, f"The model behind {request.path} isn't running ({e}).")

    async def embeddings(self, request):
        return await self.proxy(request, self.a.embed)

    async def transcribe(self, request):
        if not request.content_type.startswith("multipart/"):
            return error(400, "Send multipart/form-data with the audio in 'file'.")
        fields, data = {}, None
        async for part in await request.multipart():
            if part.name == "file":
                data = await part.read(decode=False)
            elif part.name:
                fields[part.name] = (await part.text()).strip()
        if not data:
            return error(400, "No audio in 'file'.")
        loop = asyncio.get_running_loop()
        try:
            samples, rate = await loop.run_in_executor(None, decode_audio, data)
        except Exception as e:
            return error(400, f"Couldn't read that audio: {e}")
        t = time.time()
        text = await loop.run_in_executor(None, self.stt.transcribe, samples, rate)
        secs = len(samples) / rate
        log.info("stt %.1f s audio in %.2f s", secs, time.time() - t)
        fmt = fields.get("response_format", "json")
        if fmt == "text":
            return web.Response(text=text)
        if fmt == "verbose_json":
            return web.json_response({"text": text, "duration": secs, "language": fields.get("language", "en"),
                                      "segments": None})
        return web.json_response({"text": text})

    async def speech(self, request):
        try:
            req = await request.json()
        except Exception:
            return error(400, "The body must be JSON.")
        text = str(req.get("input") or "").strip()
        if not text:
            return error(400, "'input' is empty.")
        fmt = req.get("response_format") or "mp3"
        speed = float(req.get("speed") or 1)
        loop = asyncio.get_running_loop()
        try:
            tts = await self.speaker(req.get("model"))
        except LookupError as e:
            return error(404, str(e))           # never a quiet switch to another speech model
        voice, ref = req.get("voice"), req.get("ref_audio")
        t = time.time()
        if fmt == "pcm" and abs(speed - 1) <= 0.02:
            return await self.speech_stream(request, tts, text, voice, ref, t)
        try:
            pcm = await loop.run_in_executor(None, tts.speak, text, voice, ref)
        except Exception as e:
            log.exception("tts failed")
            return error(500, f"Speech failed: {e}")
        rate = tts.rate
        log.info("tts %d chars -> %.1f s audio in %.2f s", len(text), len(pcm) / 2 / rate, time.time() - t)
        if abs(speed - 1) > 0.02:
            pcm = await loop.run_in_executor(None, ffmpeg_pcm, pcm, rate,
                                             ["-filter:a", f"atempo={min(2.0, max(0.5, speed))}", "-ar", str(rate)], "s16le")
        if fmt == "pcm":
            return web.Response(body=pcm, content_type="audio/pcm")
        if fmt == "wav":
            return web.Response(body=wav_bytes(pcm, rate), content_type="audio/wav")
        enc = {"mp3": (["-b:a", "96k"], "mp3", "audio/mpeg"), "flac": ([], "flac", "audio/flac"),
               "opus": (["-c:a", "libopus", "-b:a", "48k"], "ogg", "audio/ogg"),
               "aac": (["-b:a", "96k"], "adts", "audio/aac")}.get(fmt)
        if not enc:
            return error(400, f"response_format {fmt!r}: use pcm, wav, mp3, flac, opus or aac.")
        out = await loop.run_in_executor(None, ffmpeg_pcm, pcm, rate, enc[0], enc[1])
        return web.Response(body=out, content_type=enc[2])

    async def speech_stream(self, request, tts: Tts, text, voice, ref, t0):
        """Raw PCM sent as it's made: a client that reads the whole body still gets it all, one that
        plays as it reads starts in a fraction of a second."""
        loop = asyncio.get_running_loop()
        q: asyncio.Queue = asyncio.Queue()
        job = loop.run_in_executor(None, tts.stream, text, voice, ref, lambda b: loop.call_soon_threadsafe(q.put_nowait, b))
        first = await q.get()
        if first is None:                                 # nothing made: say why
            try:
                await job
                return error(500, "Speech failed: no audio.")
            except Exception as e:
                log.exception("tts failed")
                return error(500, f"Speech failed: {e}")
        out = web.StreamResponse(headers={"Content-Type": "audio/pcm", "X-Sample-Rate": str(tts.rate)})
        await out.prepare(request)
        n, chunk = 0, first
        while chunk is not None:
            await out.write(chunk)
            n += len(chunk)
            chunk = await q.get()
        await job
        await out.write_eof()
        log.info("tts %d chars -> %.1f s audio in %.2f s (streamed)", len(text), n / 2 / tts.rate, time.time() - t0)
        return out

    async def voices(self, request):
        return web.json_response({"voices": BUILTIN_VOICES, "default": self.a.default_voice})


@web.middleware
async def cors(request, handler):
    if request.method == "OPTIONS":
        resp = web.Response()
    else:
        resp = await handler(request)
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Headers"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return resp


def main():
    home = Path.home() / "models"
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="0.0.0.0")
    p.add_argument("--port", type=int, default=1234)
    p.add_argument("--chat", default="http://127.0.0.1:8090")
    p.add_argument("--drop-tools", default="show_picture",
                   help="tools never offered to the chat model here, comma-separated (default: show_picture: "
                        "the small models on a Pi don't call it reliably)")
    p.add_argument("--chat-id", default="gemma-4-e2b")
    p.add_argument("--chat-type", default="llm", choices=["llm", "vlm"],
                   help="llm: the chat model reads text only (pictures go to --vision); vlm: it sees them itself")
    p.add_argument("--think", action="store_true", help="let the chat model think before answering (off: faster, short answers)")
    p.add_argument("--route", action=argparse.BooleanOptionalAction, default=True,
                   help="choose tools with a plain routing prompt first, then answer in persona without them")
    p.add_argument("--vision", default=",".join(modelgate.servers("models")),
                   help="comma-separated servers (omlx-shaped) whose vision model describes pictures for an llm chat model "
                        "(the main ones in ~/.config/pifacet/servers.json)")
    p.add_argument("--embed", default="http://127.0.0.1:8091")
    p.add_argument("--embed-id", default="qwen3-embed")
    p.add_argument("--stt-dir", default=str(home / "stt/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8"))
    p.add_argument("--stt-id", default="parakeet-tdt-0.6b-v3")
    p.add_argument("--stt-threads", type=int, default=4)
    p.add_argument("--tts-id", default="pocket-tts-fast")
    p.add_argument("--tts-language", default="english_18m_2026-10", help='a Pocket config name; "" = its 100M English')
    p.add_argument("--default-voice", default="alba")
    p.add_argument("--voices", default=str(home / "voices"))
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    hub = Hub(a)
    app = web.Application(client_max_size=MAX_UPLOAD, middlewares=[cors, hub.count])
    app.on_startup.append(hub.start)
    app.on_cleanup.append(hub.stop)
    app.add_routes([
        web.get("/v1/models", hub.list_models), web.get("/health", hub.health),
        web.post("/v1/chat/completions", hub.chat), web.post("/v1/embeddings", hub.embeddings),
        web.post("/v1/audio/transcriptions", hub.transcribe), web.post("/v1/audio/speech", hub.speech),
        web.get("/v1/audio/voices", hub.voices),
        web.route("OPTIONS", "/{tail:.*}", lambda r: web.Response()),
    ])
    web.run_app(app, host=a.host, port=a.port, access_log=None)


if __name__ == "__main__":
    main()
