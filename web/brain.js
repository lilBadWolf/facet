// The browser brain: talks straight to the model servers (OpenAI-compatible) for STT, chat and
// TTS, each request to whichever server holds its model (servers.js).
// The firmware implements the same flow in C (firmware/main/brain.c).

import { SentenceChunker, splitPersonaSwitch, isSleepCommand } from "./text.js";
import { McpClient, toOpenAiTools } from "./mcp.js";
import { nowLine } from "./clock.js";
import { speechBody, modelFor } from "./voices.js";
import { ModelServers } from "./servers.js";

export class Brain extends EventTarget {
  constructor(pack, settings) {
    super();
    this.pack = pack;
    this.settings = settings;          // { servers, routes, llmModel, sttModel, mcpUrl }
    this.servers = new ModelServers(settings);
    this.personas = pack.personas;
    this.persona = this.personas.find((p) => p.id === pack.settings.default_persona) || this.personas[0];
    this.histories = {};
    this.abortCtl = null;
    this.ttsQueue = Promise.resolve();
    this.lastTts = 0;
    this.noExtraBody = new Set();      // chat servers that refused llm.extra_body
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // Speech models on all the servers, once checked (voices.js picks from them); null before.
  get ttsModels() { return this.servers.ids("tts"); }
  // The one speech model every persona uses (Settings' pick, else Qwen3-TTS Base), or null.
  ttsModel() { return modelFor(this.ttsModels, this.settings.ttsModel); }
  sttModel() { return this.settings.sttModel || this.pack.settings.stt.model; }
  chatModel() { return this.persona.model || this.settings.llmModel || this.pack.settings.llm.model; }
  // Where a request for this model goes, and its key.
  url(model, path, role) { return this.servers.url(model, path, role); }
  headers(model, role, extra = {}) { return this.servers.headers(this.servers.serverFor(model, role), extra); }

  setPersona(id) {
    const p = this.personas.find((x) => x.id === id);
    if (!p) return null;
    this.persona = p;
    this.emit("persona", p);
    return p;
  }

  abort() {
    if (this.abortCtl) { this.abortCtl.abort(); this.abortCtl = null; }
  }

  // ---- tools (MCP) ----------------------------------------------------------
  // Resolves to OpenAI tool definitions for the allowed MCP tools, or [] when tools are off
  // or the server is unreachable (the persona then just answers without them).
  tools() {
    const cfg = this.pack.settings.tools || {};
    const url = this.settings.mcpUrl ?? cfg.url;
    const key = this.settings.mcpKey || "";
    if (!url) return Promise.resolve([]);
    if (this.toolsFor?.url === url && this.toolsFor.key === key) return this.toolsFor.list;
    this.mcp?.close();
    this.mcp = new McpClient(url, { key });
    const allow = new Set(cfg.allow || []);
    const list = this.mcp.listTools()
      .then((all) => {
        const picked = all.filter((t) => !allow.size || allow.has(t.name));
        this.toolNames = new Set(picked.map((t) => t.name));
        this.emit("tools", { ok: true, count: picked.length, url });
        return toOpenAiTools(picked);
      })
      .catch((e) => {
        console.warn("MCP tools unavailable:", e);
        this.emit("tools", { ok: false, error: e.message, url });
        this.toolsFor = null;          // try again next turn
        return [];
      });
    this.toolsFor = { url, key, list };
    return list;
  }

  async runTool(call, signal) {
    const cfg = this.pack.settings.tools || {};
    const name = call.function?.name;
    let args = {};
    try { args = JSON.parse(call.function?.arguments || "{}"); } catch { /* model sent junk */ }
    this.emit("tool", { name, args });
    try {
      const out = await this.mcp.callTool(name, args, signal);
      console.debug(`MCP ${name}`, args, "->", out);
      if (/^memory_(remember|forget)$/.test(name)) this.memo = null;   // re-read before the next turn
      const max = cfg.max_result_chars || 20000;
      return out.length > max ? out.slice(0, max) + "\n[truncated]" : out;
    } catch (e) {
      if (e.name === "AbortError") throw e;
      return `Tool error: ${e.message}`;
    }
  }

  // ---- services -----------------------------------------------------------
  async transcribe(wavBlob, signal) {
    const fd = new FormData();
    fd.append("file", wavBlob, "speech.wav");
    const model = this.sttModel();
    fd.append("model", model);
    fd.append("response_format", "json");
    if (this.pack.settings.stt.language) fd.append("language", this.pack.settings.stt.language);
    const r = await fetch(this.url(model, "/audio/transcriptions", "stt"), { method: "POST", body: fd, headers: this.headers(model, "stt"), signal });
    if (!r.ok) throw new Error(`STT ${r.status}: ${(await r.text()).slice(0, 200)}`);
    this.lastStt = performance.now();
    return ((await r.json()).text || "").trim();
  }

  // Streams the reply: yields text deltas, and returns any tool calls the model made.
  async *chat(messages, signal, tools = []) {
    const s = this.pack.settings.llm, p = this.persona, model = this.chatModel();
    const body = {
      model, messages, stream: true,
      temperature: p.temperature ?? s.temperature,
      max_tokens: s.max_tokens,
      ...(tools.length ? { tools } : {}),
    };
    const calls = [];
    const r = await this.postChat(model, "/chat/completions", body, signal);
    if (!r.ok) throw new Error(`LLM ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") return calls;
        let delta;
        try { delta = JSON.parse(data).choices?.[0]?.delta; } catch { continue; }   // keep-alive / partial
        if (delta?.content) yield delta.content;
        for (const tc of delta?.tool_calls || []) {        // arguments may arrive in pieces
          const c = (calls[tc.index ?? calls.length] ||= { id: "", type: "function", function: { name: "", arguments: "" } });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.function.name += tc.function.name;
          if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
        }
      }
    }
    return calls;
  }

  // POSTs a chat request with the pack's llm.extra_body merged in (chat_template_kwargs and
  // the like: understood by omlx and vLLM, refused by strict servers such as OpenAI's). A
  // server that refuses it by name (400/422) gets the request again without, and never again.
  async postChat(model, path, body, signal) {
    const extra = this.pack.settings.llm.extra_body || {};
    const server = this.servers.serverFor(model, "chat")?.url || "";
    const send = (b) => fetch(this.url(model, path, "chat"), {
      method: "POST", body: JSON.stringify(b), signal,
      headers: this.headers(model, "chat", { "Content-Type": "application/json" }),
    });
    const keys = Object.keys(extra);
    if (!keys.length || this.noExtraBody.has(server)) return send(body);
    const r = await send({ ...body, ...extra });
    if (r.status !== 400 && r.status !== 422) return r;
    const text = await r.text();
    if (!keys.some((k) => text.includes(k))) return new Response(text, { status: r.status });
    console.info(`${server} refuses ${keys.join(", ")}: sending chat without it from now on.`);
    this.noExtraBody.add(server);
    return send(body);
  }

  async synth(text, signal) {
    const req = speechBody(this.persona, text, this.ttsModels,
      { model: this.settings.ttsModel, voice: this.pack.settings.tts?.voice });
    const body = JSON.stringify(req);
    const post = () => fetch(this.url(req.model, "/audio/speech", "tts"), {
      method: "POST", signal, headers: this.headers(req.model, "tts", { "Content-Type": "application/json" }), body,
    });
    let r = await post();
    // A busy Mac can run out of GPU memory for a moment: try the same model once more.
    if (r.status >= 500) {
      console.warn(`TTS ${r.status}: ${(await r.text()).slice(0, 200)}`);
      r = await post();
    }
    if (!r.ok) throw new Error(`TTS ${r.status}: ${(await r.text()).slice(0, 200)}`);
    this.lastTts = performance.now();
    return new Int16Array(await r.arrayBuffer());
  }

  // omlx unloads idle models: a cold speech model costs ~8 s, cold speech-to-text ~2 s.
  // Keep both warm while the page is open (STT only once a model has been confirmed).
  startKeepalive(periodMs = 120000, stt = false) {
    const warm = () => {
      if (document.visibilityState !== "visible") return;
      const now = performance.now();
      if (now - this.lastTts > periodMs) this.synth("ok").catch(() => {});
      if (stt && now - (this.lastStt || 0) > periodMs) this.transcribe(silentWav()).catch(() => {});
    };
    if (stt) this.transcribe(silentWav()).catch(() => {});   // load it now, before the first question
    this.stopKeepalive();                                     // waking again must not stack timers
    this.keepTimer = setInterval(warm, periodMs / 2);
  }

  // Asleep: let omlx unload the models instead of keeping them warm.
  stopKeepalive() { clearInterval(this.keepTimer); this.keepTimer = null; }

  // ---- turns --------------------------------------------------------------
  // Emits: state(idle|thinking|speaking), stt(text), face(expr), say(text), audio(Int16Array), error(msg),
  // sleep (the whole utterance was "go to sleep": the app puts the face to sleep)
  async voiceTurn(wavBlob) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    this.emit("state", "thinking");
    try {
      const text = await this.transcribe(wavBlob, ctl.signal);
      this.emit("stt", text);
      if (!text) { this.emit("face", "thinking"); this.emit("state", "idle"); return; }
      await this.run(text, ctl);
    } catch (e) { this.fail(e); }
  }

  async textTurn(text) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    try { await this.run(text, ctl); } catch (e) { this.fail(e); }
  }

  fail(e) {
    if (e.name === "AbortError") return;
    console.error(e);
    this.emit("error", e.message);
    this.emit("face", "sad");
    this.emit("state", "idle");
  }

  // Handles an utterance in the order it was said: "What time is it? Switch to Victor."
  // gets an answer from the current persona, then the switch; "Switch to Victor, what
  // time is it?" switches first and Victor answers (instead of greeting).
  async run(text, ctl) {
    text = text.trim();
    if (!text) return;
    if (isSleepCommand(text, this.personas)) { this.emit("state", "idle"); this.emit("sleep"); return; }
    const sw = splitPersonaSwitch(text, this.personas);
    if (!sw) return this.answer(text, ctl);
    if (sw.before) {
      await this.answer(sw.before, ctl);
      await this.drained(ctl);                  // let them finish talking before the swipe
      if (ctl.signal.aborted) return;
    }
    if (sw.after && sw.persona.id !== this.persona.id) this.setPersona(sw.persona.id);
    if (sw.after) return this.answer(sw.after, ctl);
    return this.greet(sw.persona.id, ctl);
  }

  // Resolves once queued speech has finished playing. The app supplies isPlaying().
  async drained(ctl) {
    while (this.isPlaying?.() && !ctl.signal.aborted) await new Promise((r) => setTimeout(r, 80));
  }

  async answer(text, ctl) {
    this.emit("state", "thinking");
    const p = this.persona;
    const cfg = this.pack.settings.tools || {};
    const tools = p.tools === false ? [] : await this.tools();
    const history = (this.histories[p.id] ||= []);
    history.push({ role: "user", content: text });
    // The date and time first, so "tomorrow" and "Friday" never need a lookup (or a guess).
    let system = `${p.system_prompt.trim()}\n\n${nowLine()}\n\n${this.pack.settings.style_rules}`;
    if (tools.length && cfg.rules) system += `\n\n${cfg.rules.trim()}`;
    const memory = tools.length ? await this.memory(p) : "";
    if (memory) system += `\n\n${memory}`;
    const chunker = new SentenceChunker(this.pack.settings.expressions);
    const speech = [];        // ordered TTS promises: sentence N+1 synthesizes while N plays
    const turn = {
      system, tools, history, ctl, reply: "",
      rounds: cfg.max_rounds ?? 3,
      // Text streams straight to the chunker, and into `reply` as it arrives, so an
      // interrupted reply is still remembered.
      say: (delta) => {
        turn.reply += delta;
        for (const seg of chunker.feed(delta)) speech.push(this.segment(seg, ctl));
      },
      // Before a tool lookup: speak any "one moment" line now, show the thinking face.
      lookup: () => {
        for (const seg of chunker.flush()) speech.push(this.segment(seg, ctl));
        this.emit("state", "thinking");
      },
    };
    const player = this.play(speech, ctl);
    try {
      if (this.api() === "responses") {
        try { await this.responsesTurn(turn); } catch (e) {
          if (!e.noResponsesApi) throw e;
          console.info("Model server has no Responses API; using chat completions.");
          this.apiFallback = "chat";
          await this.chatTurn(turn);
        }
      } else await this.chatTurn(turn);
      for (const seg of chunker.flush()) speech.push(this.segment(seg, ctl));
      speech.push(null);
      await player;
    } finally {
      if (turn.reply.trim()) history.push({ role: "assistant", content: turn.reply.trim() });
      const keep = this.pack.settings.llm.history_turns * 2;
      history.splice(0, Math.max(0, history.length - keep));
    }
  }

  // "responses" (default): the server keeps the conversation; each turn sends only what's new.
  // "chat": classic chat completions; the whole history goes with every request.
  api() { return this.apiFallback || this.pack.settings.llm.api || "chat"; }

  // Chat completions: the history plus this turn's tool calls go with every request.
  async chatTurn(turn) {
    // Tool calls and results live only in this turn's messages; history keeps the spoken reply.
    const messages = [{ role: "system", content: turn.system }, ...turn.history];
    for (let round = 0; ; round++) {
      // On the last round, offer no tools so the model has to answer.
      const stream = this.chat(messages, turn.ctl.signal, round < turn.rounds ? turn.tools : []);
      let said = "", next;
      while (!(next = await stream.next()).done) { said += next.value; turn.say(next.value); }
      const calls = (next.value || []).filter((c) => c.function.name);
      if (!calls.length) return;
      turn.lookup();
      messages.push({ role: "assistant", content: said || null, tool_calls: calls });
      const results = await Promise.all(calls.map((c) => this.runTool(c, turn.ctl.signal)));
      calls.forEach((c, i) => messages.push({ role: "tool", tool_call_id: c.id, content: results[i] }));
    }
  }

  // Responses API: one server-side thread per persona, chained by previous_response_id.
  // The local history stays the source of truth: when the server has lost the thread
  // (restart, eviction), or after history_turns exchanges (to bound the context), a fresh
  // thread is seeded from it. A turn that didn't finish is resent with the next one.
  async responsesTurn(turn) {
    const p = this.persona;
    const thread = ((this.threads ||= {})[p.id] ||= { id: null, unsynced: [], turns: 0 });
    const user = turn.history[turn.history.length - 1];
    const tools = turn.tools.map((t) => ({ type: "function", ...t.function }));   // flat format
    if (thread.turns >= this.pack.settings.llm.history_turns) thread.id = null;   // reseed
    const seed = () => turn.history.map(({ role, content }) => ({ role, content }));
    let prev = thread.id;
    let input = prev ? [...thread.unsynced, user] : seed();
    let reseeded = !prev;
    try {
      for (let round = 0; ; round++) {
        let result;
        try {
          result = await this.respond({ instructions: turn.system, input, prev, tools: round < turn.rounds ? tools : [] }, turn);
        } catch (e) {
          if (!e.threadLost || reseeded) throw e;
          console.info("Server lost the conversation thread; rebuilding it from local history.");
          prev = null; input = seed(); reseeded = true; round--;
          continue;
        }
        prev = result.id;
        if (!result.calls.length) break;
        turn.lookup();
        const outputs = await Promise.all(result.calls.map((c) =>
          this.runTool({ id: c.call_id, function: { name: c.name, arguments: c.arguments } }, turn.ctl.signal)));
        input = result.calls.map((c, i) => ({ type: "function_call_output", call_id: c.call_id, output: outputs[i] }));
      }
      thread.id = prev;
      thread.unsynced = [];
      thread.turns = reseeded ? 1 : thread.turns + 1;
    } catch (e) {
      // Not on the server yet: send it ahead of the next message (thread.id stays as it was).
      thread.unsynced.push(user);
      if (turn.reply.trim()) thread.unsynced.push({ role: "assistant", content: turn.reply.trim() });
      throw e;
    }
  }

  // One streamed /responses call. Feeds text to turn.say; returns { id, calls }.
  async respond({ instructions, input, prev, tools }, turn) {
    const s = this.pack.settings.llm, p = this.persona, model = this.chatModel();
    const body = {
      model, instructions, input, stream: true, store: true,
      temperature: p.temperature ?? s.temperature,
      max_output_tokens: s.max_tokens,
      ...(prev ? { previous_response_id: prev } : {}),
      ...(tools.length ? { tools } : {}),
    };
    const r = await this.postChat(model, "/responses", body, turn.ctl.signal);
    if (!r.ok) {
      const msg = (await r.text()).slice(0, 300);
      const err = new Error(`LLM ${r.status}: ${msg}`);
      if (prev && /not.?found|previous_response_id/i.test(msg)) err.threadLost = true;
      else if (r.status === 404 || r.status === 405 || r.status === 501) err.noResponsesApi = true;
      throw err;
    }
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "", done = null;
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5)); } catch { continue; }
        if (ev.type === "response.output_text.delta" && ev.delta) turn.say(ev.delta);
        else if (ev.type === "response.completed") done = ev.response;
        else if (ev.type === "response.failed" || ev.type === "error")
          throw new Error(`LLM: ${ev.response?.error?.message || ev.message || "response failed"}`);
      }
    }
    if (!done) throw new Error("LLM: the response stream ended early");
    const calls = (done.output || []).filter((o) => o.type === "function_call" && o.name);
    return { id: done.id, calls };
  }

  // Long-term memory (the tool server's memory_* tools), added to the system prompt so every
  // persona knows what the user told any of them, without a lookup. Re-read at most once a
  // minute, and right after a memory changes. Empty when the server has no memory tools.
  async memory(p) {
    if (!this.toolNames?.has("memory_recall")) return "";
    if (this.memo && this.memo.persona === p.id && Date.now() - this.memo.at < 60000) return this.memo.text;
    let text = "";
    try {
      const out = await this.mcp.callTool("memory_recall", { persona: p.id, limit: 25 });
      if (out && !/^Nothing/.test(out)) {
        text = "What you remember about the user from earlier conversations (use memory_forget with the " +
          `number to remove one):\n${out}`;
      }
    } catch (e) {
      console.warn("Couldn't read long-term memory:", e.message);
    }
    this.memo = { persona: p.id, at: Date.now(), text };
    return text;
  }

  // Reminders that came due (app.js asks the tool server). Spoken in the current persona's
  // voice and kept in the conversation, so "remind me again in ten minutes" makes sense.
  async remind(texts) {
    const line = texts.length === 1 ? `Reminder: ${texts[0]}.` : `Reminders: ${texts.join("; ")}.`;
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    const p = this.persona;
    (this.histories[p.id] ||= []).push({ role: "assistant", content: line });
    const thread = this.threads?.[p.id];
    if (thread?.id) thread.unsynced.push({ role: "assistant", content: line });   // Responses API
    try {
      await this.play([this.segment({ text: line, expr: "surprised" }, ctl), null], ctl);
    } catch (e) {
      // It was handed to us alone, so never drop it: show it if it can't be spoken.
      if (e.name !== "AbortError") e.message = `${line} (couldn't say it: ${e.message})`;
      this.fail(e);
    }
  }

  // An idle line (idle.js): said in the persona's voice, but not part of the conversation.
  async idle(line) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    try {
      await this.play([this.segment({ text: line, expr: this.persona.face?.rest || "neutral" }, ctl), null], ctl);
    } catch (e) { if (e.name !== "AbortError") console.warn("idle line:", e.message); this.emit("state", "idle"); }
  }

  async greet(id, ctl = null) {
    // Called on its own (chips, arrows, power-on) it starts a fresh turn. Called from run()
    // for a spoken "switch to …" it continues that turn: aborting would cancel the greeting.
    if (!ctl) { this.abort(); ctl = this.abortCtl = new AbortController(); }
    const p = this.setPersona(id);
    if (!p?.greeting) { this.emit("state", "idle"); return; }
    try {
      await this.play([this.segment({ text: p.greeting, expr: "happy" }, ctl), null], ctl);
    } catch (e) { this.fail(e); }
  }

  segment(seg, ctl) {
    const pcm = seg.text ? this.synth(seg.text, ctl.signal) : Promise.resolve(null);
    pcm.catch(() => {});      // surfaced when awaited in play()
    return { ...seg, pcm };
  }

  async play(queue, ctl) {
    let started = false;
    for (let i = 0; ; i++) {
      while (queue.length <= i) {                      // wait for the LLM to produce more
        if (ctl.signal.aborted) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      const seg = queue[i];
      if (seg === null) break;
      const pcm = await seg.pcm;
      if (ctl.signal.aborted) return;
      if (seg.expr) this.emit("face", seg.expr);
      if (!pcm?.length) continue;
      started = true;
      this.emit("state", "speaking");   // every segment: a tool lookup may have switched to "thinking"
      this.emit("say", seg.text);
      this.emit("audio", pcm);
    }
    this.emit("done", started);
  }
}

// A quarter second of 16 kHz silence: enough to make omlx load the speech-to-text model.
function silentWav(ms = 250) {
  const n = Math.round(16 * ms), buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  return new Blob([buf], { type: "audio/wav" });
}
