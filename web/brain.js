// The browser brain: talks straight to the model servers (OpenAI-compatible) for STT, chat and
// TTS, all to the active server with its own model picks (servers.js); with fallback on, a
// request that server fails moves everything to the next one and is sent again there, once.
// The firmware implements the same flow in C (firmware/main/brain.c).

import { LiveSpeech, WavFeed } from "./livespeech.js";
import { smallClip } from "./clip.js";
import { SentenceChunker, stripThinking, splitPersonaSwitch, isSleepCommand } from "./text.js";
import { McpClient, toOpenAiTools } from "./mcp.js";
import { nowLine, dateLine, timeLine } from "./clock.js";
import { speechBody, modelFor } from "./voices.js";
import { ModelServers, toolsFor, toolsMode } from "./servers.js";
import { fixLocation } from "./place.js";
import { ToolServers } from "./toolservers.js";
import { LOOK_TOOL, lookTool, seenText, VISION_RULES } from "./camera.js";
import { SHOW_TOOL } from "./picture.js";
import { MUSIC_TOOL } from "./music.js";
import { authHeaders } from "./auth.js";
import { SpeechCache, readyLines } from "./speechcache.js";
import { EXTRACT_PROMPT, AUTO_SAVE_NOTE, worthChecking, extractMessages, parseFacts, parseReplaces, recalledFacts,
  isPrivate, worthDiary, diaryMessages, parseDiary,
  cutPoint, summaryMessages, summaryNote } from "./memory.js";

const LOST_LINE = "Sorry, I lost my train of thought. Say that again?";

export class Brain extends EventTarget {
  constructor(pack, settings) {
    super();
    this.pack = pack;
    this.settings = settings;          // { servers, order, fallback, toolServers, … } (store.js)
    this.servers = new ModelServers(settings, { chat: pack.settings.llm?.model, stt: pack.settings.stt?.model });
    this.toolServers = new ToolServers(settings);
    this.personas = pack.personas;
    this.persona = this.personas.find((p) => p.id === pack.settings.default_persona) || this.personas[0];
    this.histories = {};
    this.summaries = {};               // per persona: the conversation before its history (memory.js)
    this.talks = {};                   // per persona: the conversation its diary is written from ({turns, who, room, at})
    this.abortCtl = null;
    this.noLive = new Set();           // "server model" that doesn't send speech while it's made
    this.wholeClip = new Set();        // "server model" that wants the voice clip as it is
    this.ttsQueue = Promise.resolve();  // speech requests go one at a time (fetchSpeech)
    this.lastTts = 0;
    this.noExtraBody = new Set();      // chat servers that refused llm.extra_body
    this.eyes = null;                  // (camera name?) => Promise<JPEG data URL>, when the camera may look
    this.eyeNames = [];                // the cameras by name, when there's a choice (Settings)
    this.identify = null;              // (picture data URL, look around the room) => { text: "People you see: Sam.", url: a better picture }, set by app.js
    this.show = null;                  // ({what, name, url, caption}) => Promise<text>: a picture on the screen (app.js)
    this.music = null;                 // ({action, query, volume}) => Promise<text>: music on this speaker, when there is some (app.js)
    this.quick = null;                 // (words) => true when that was a music command, done already (app.js)
    this.eyebots = [];                 // EyeBots with a speaker and microphones, from the tool server
    this.eyebotChange = null;          // (settings or null) => Promise<note>: eyebot_use chose what to speak and listen through (app.js)
    this.lastPicture = null;           // the last picture a look or a tool brought in
    this.others = [];                  // the other Facets on now ("Ada, in the Kitchen"), from the tool server
    this.speechCache = new SpeechCache();
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // A fresh start (woken after bedtime or a long sleep): every persona's conversation, its
  // summary and its server-side thread go. What memory saved about the user stays.
  forgetConversation() {
    this.histories = {};
    this.summaries = {};
    this.threads = {};
  }

  // Speech models on the active server, once checked (voices.js picks from them); null before.
  get ttsModels() { return this.servers.ids("tts"); }
  // The active server's speech pick ("" = its default).
  get ttsPick() { return this.servers.active?.tts || ""; }
  // The one speech model every persona uses (the server's pick, else Qwen3-TTS Base), or null.
  ttsModel() { return modelFor(this.ttsModels, this.ttsPick); }
  sttModel() { return this.servers.modelFor("stt") || this.pack.settings.stt.model; }
  // A persona's own chat model when the active server holds it (or isn't checked yet), else the server's.
  chatModel() {
    const own = this.persona.model;
    if (own && (!this.servers.checked || this.servers.has(own))) return own;
    return this.servers.modelFor("chat") || this.pack.settings.llm.model;
  }
  // Whether this turn can offer the look tool: the camera may look, and the chat model takes
  // pictures (or its server doesn't say).
  canSee() { return !!this.eyes && this.servers.vision(this.chatModel()) !== false; }
  // Where a request goes (the active server), and its key.
  url(path) { return this.servers.url(path); }
  headers(extra = {}) { return this.servers.headers(this.servers.active, extra); }

  // send() on the active server; when the server isn't there (no connection, or 502-504 from a
  // proxy in front of it) and fallback moves to another, send() once more, there. send() reads
  // the models anew, so the retry asks for the new server's.
  async onServer(send) {
    const was = this.servers.active?.url;
    let r, err;
    try {
      r = await send();
      if (r.status < 502 || r.status > 504) return r;
    } catch (e) {
      if (e.name === "AbortError") throw e;
      err = e;
    }
    if (await this.servers.failover(was)) {
      console.info(`${was} isn't answering: using ${this.servers.active.url}.`);
      this.emit("server", { from: was, to: this.servers.active.url });
      return send();
    }
    if (err) throw err;
    return r;
  }

  setPersona(id) {
    const p = this.personas.find((x) => x.id === id);
    if (!p) return null;
    this.persona = p;
    this.emit("persona", p);
    return p;
  }

  abort() {
    if (this.abortCtl) { this.abortCtl.abort(); this.abortCtl = null; }
    this.warmCtl?.abort();             // a turn has the speech model to itself
    this.diaryCtl?.abort();            // and the chat model: the diary is written later
  }

  // ---- tools (MCP) ----------------------------------------------------------
  // Resolves to OpenAI tool definitions for the allowed MCP tools, or [] when tools are off
  // or no tool server answers (the persona then just answers without them). From the tool
  // server in use (toolservers.js); one that doesn't answer moves everything to the next.
  tools(again = true) {
    const cfg = this.pack.settings.tools || {};
    const { url, key } = this.toolServers;
    if (!url) { this.toolNames = null; return Promise.resolve([]); }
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
      .catch(async (e) => {
        console.warn("MCP tools unavailable:", e);
        this.toolsFor = null;          // try again next turn
        this.toolNames = null;
        if (again && await this.toolServers.failover(url)) {
          this.emit("toolserver", { url: this.toolServers.url, from: url });
          return this.tools(false);
        }
        this.emit("tools", { ok: false, error: e.message, url });
        return [];
      });
    this.toolsFor = { url, key, list };
    return list;
  }

  // Runs this round's tool calls. Resolves to { outputs: [text per call], images: [data URL] }:
  // a look's picture can't go in a tool result (text only), so it follows as a user message.
  async runTools(calls, signal) {
    const images = [];
    const outputs = await Promise.all(calls.map(async (c) => {
      if (c.function?.name === SHOW_TOOL.function.name && this.show) return this.runShow(c);
      if (c.function?.name === MUSIC_TOOL.function.name && this.music) return this.runMusic(c);
      if (c.function?.name !== LOOK_TOOL.function.name || !this.eyes) return this.runTool(c, signal, images);
      let args = {};
      try { args = JSON.parse(c.function.arguments || "{}") || {}; } catch { /* no choice made */ }
      const many = this.eyeNames.length > 1;
      const name = many ? (this.eyeNames.includes(args.camera) ? args.camera : this.eyeNames[0]) : undefined;
      this.emit("tool", { name: c.function.name, args: name ? { camera: name } : {} });
      this.emit("state", "looking");
      try {
        const mine = await this.eyes(name);
        // Who's in it, from the tool server's face catalog (the model can't tell people apart). What's
        // in front of this face: who the room's other cameras see too, and the picture from one of
        // them when it sees better.
        const got = this.identify ? await this.identify(mine, !name || name === this.eyeNames[0]).catch(() => null) : null;
        const who = got?.text || "", url = got?.url || mine;
        images.push({ url, text: who ? `${seenText(name, many).replace(/\)$/, "")} ${who})` : seenText(name, many) });
        return who ? `Done: the picture follows. ${who}` : "Done: the picture follows.";
      } catch (e) {
        return `The camera isn't working (${e.message}). Say you can't see right now.`;
      } finally {
        if (!signal.aborted) this.emit("state", "thinking");
      }
    }));
    if (images.length) this.lastPicture = images[images.length - 1].url;
    return { outputs, images };
  }

  // show_picture: the app puts it on the screen and says what happened.
  async runShow(call) {
    let args = {};
    try { args = JSON.parse(call.function.arguments || "{}") || {}; } catch { /* nothing chosen */ }
    this.emit("tool", { name: call.function.name, args });
    try { return await this.show(args); } catch (e) { return `Couldn't show it (${e.message}).`; }
  }

  // play_music: the app's player does it and says what happened.
  async runMusic(call) {
    let args = {};
    try { args = JSON.parse(call.function.arguments || "{}") || {}; } catch { /* nothing chosen */ }
    this.emit("tool", { name: call.function.name, args });
    try { return await this.music(args); } catch (e) { return `The music isn't working (${e.message}).`; }
  }

  // A tool on the tool server. Pictures it answers with (camera_look) go into images, to follow
  // as a user message, when the chat model can see them.
  async runTool(call, signal, images = null) {
    const cfg = this.pack.settings.tools || {};
    const name = call.function?.name;
    let args = {};
    try { args = JSON.parse(call.function?.arguments || "{}"); } catch { /* model sent junk */ }
    // A place the user didn't name: where this face is, not the model's guess.
    const here = typeof this.here === "function" ? this.here() : this.here;
    const said = (this.histories[this.persona.id] || []).filter((m) => m.role === "user").slice(-3).map((m) => String(m.content));
    const fixed = fixLocation(args, here?.place, said);
    if (fixed !== args) { console.info(`location ${args.location} -> ${fixed.location} (not said)`); args = fixed; }
    this.emit("tool", { name, args });
    // Who's asking, and where: the server picks a camera in this room.
    // Only the persona's own secrets can be its own, whatever name the model wrote.
    if (name === "memory_forget" || (name === "memory_remember" && (args.persona || isPrivate(said.at(-1))))) args = { ...args, persona: this.persona.id };
    if (name === "camera_look" || name.startsWith("eyebot_")) args = { ...args, facet: this.facetName?.() || "", room: here?.room || "" };
    if (!this.mcp) return `Tool error: no tool server for ${name}`;
    try {
      const { text: out, images: pics, eyebot } = this.mcp.callToolParts
        ? await this.mcp.callToolParts(name, args, signal) : { text: await this.mcp.callTool(name, args, signal), images: [] };
      console.debug(`MCP ${name}`, args, "->", out, pics.length ? `+${pics.length} picture(s)` : "");
      const max = cfg.max_result_chars || 20000;
      let text = out.length > max ? out.slice(0, max) + "\n[truncated]" : out;
      if (eyebot !== undefined && this.eyebotChange) text = `${text} ${await this.eyebotChange(eyebot)}`.trim();
      if (pics.length && images && this.servers.vision(this.chatModel()) !== false) {
        for (const url of pics) images.push({ url, text: `(The picture from ${name}.)` });
        text += "\nThe picture follows.";
      } else if (pics.length) text += "\n(A picture came back, but this chat model can't see pictures.)";
      return text;
    } catch (e) {
      if (e.name === "AbortError") throw e;
      // No answer at all (not a tool's own error): the next turn goes to the next tool server.
      if (e instanceof TypeError && this.toolServers.inUse.length > 1) {
        const from = this.toolServers.url;
        this.toolServers.failover(from).then((moved) => moved && this.emit("toolserver", { url: this.toolServers.url, from }));
      }
      return `Tool error: ${e.message}`;
    }
  }

  // ---- services -----------------------------------------------------------
  async transcribe(wavBlob, signal) {
    const r = await this.onServer(() => {
      const fd = new FormData();
      fd.append("file", wavBlob, "speech.wav");
      fd.append("model", this.sttModel());
      fd.append("response_format", "json");
      if (this.pack.settings.stt.language) fd.append("language", this.pack.settings.stt.language);
      return fetch(this.url("/audio/transcriptions"), { method: "POST", body: fd, headers: this.headers(), signal });
    });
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
  // On another server after a fallback, a request for this persona's chat model asks for that
  // server's instead.
  async postChat(model, path, body, signal) {
    const first = this.servers.active?.url;
    return this.onServer(() => {
      const moved = this.servers.active?.url !== first && body.model === model;
      return this.postChatOnce(path, moved ? { ...body, model: this.chatModel() } : body, signal);
    });
  }

  async postChatOnce(path, body, signal) {
    const extra = this.pack.settings.llm.extra_body || {};
    const server = this.servers.active?.url || "";
    const send = (b) => fetch(this.url(path), {
      method: "POST", body: JSON.stringify(b), signal,
      headers: this.headers({ "Content-Type": "application/json" }),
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

  // The /audio/speech request for a line in a persona's voice. Throws when there's no speech model.
  speechReq(persona, text) {
    return speechBody(persona, text, this.ttsModels, { model: this.ttsPick, voice: this.pack.settings.tts?.voice });
  }

  // cache: a line known ahead (greeting, idle line): played from the speech cache when it's
  // there, and kept there once made.
  async synth(text, signal, { cache = false } = {}) {
    const req = this.speechReq(this.persona, text);
    if (cache) {
      const hit = await this.speechCache.get(req);
      if (hit) return hit;
    }
    const pcm = await this.fetchSpeech(req, signal, () => this.speechReq(this.persona, text));
    if (cache) this.speechCache.put(req, pcm);
    return pcm;
  }

  // A line to be said now: its sound as it's made (LiveSpeech) where the server can, else all of it.
  async speech(text, signal, { cache = false } = {}) {
    const req = this.speechReq(this.persona, text);
    if (cache) {
      const hit = await this.speechCache.get(req);
      if (hit) return hit;
    }
    const live = await this.liveSpeech(req, signal, () => this.speechReq(this.persona, text));
    if (!live) return this.synth(text, signal, { cache });
    if (cache) live.finished.then(() => this.speechCache.put(req, live.whole())).catch(() => {});
    return live;
  }

  // POST /audio/speech, with the voice's clip made small (clip.js). A server that refuses that is asked
  // again with the clip as it is, and remembered when that was why.
  async askSpeech(req, signal) {
    const key = `${this.servers.active?.url} ${req.model}`, small = req.ref_audio && !this.wholeClip.has(key) ? smallClip(req.ref_audio) : req.ref_audio;
    const post = (body) => fetch(this.url("/audio/speech"), {
      method: "POST", signal, headers: this.headers({ "Content-Type": "application/json" }), body: JSON.stringify(body),
    });
    if (small === req.ref_audio) return post(req);
    const r = await post({ ...req, ref_audio: small });
    if (r.ok || [502, 503, 504].includes(r.status)) return r;
    r.body?.cancel?.().catch(() => {});
    const whole = await post(req);
    if (whole.ok) this.wholeClip.add(key);
    return whole;
  }

  // In turn with the other speech requests, like fetchSpeech; the next one goes when all of this one
  // is here. Null when this server doesn't stream it: remembered, and asked the usual way.
  liveSpeech(req, signal, again = () => req) {
    const was = this.servers.active?.url;
    const key = () => `${this.servers.active?.url} ${req.model}`;
    if (this.noLive.has(key())) return Promise.resolve(null);
    let begun;
    const started = new Promise((ok, no) => { begun = { ok, no }; });
    const run = this.ttsQueue.then(async () => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      const r = await this.onServer(() => this.askSpeech(
        { ...(this.servers.active?.url === was ? req : again()), response_format: "wav", stream: true, streaming_interval: 0.3 }, signal));
      const refused = [400, 404, 415, 422, 501].includes(r.status);
      if (!r.ok || !r.body) { if (refused) this.noLive.add(key()); r.body?.cancel().catch(() => {}); return begun.ok(null); }
      const reader = r.body.getReader(), feed = new WavFeed();
      let first = new Int16Array(0);
      while (!feed.rate && !feed.bad) {
        const { done, value } = await reader.read();
        if (done) break;
        first = feed.feed(value);
      }
      if (feed.rate !== (this.pack.settings.tts?.sample_rate || 24000)) {     // not a WAV we can play as it comes
        this.noLive.add(key()); reader.cancel().catch(() => {});
        return begun.ok(null);
      }
      const live = new LiveSpeech(reader, feed, { letters: req.input.length, speed: req.speed || 1, firstBytes: first });
      begun.ok(live);
      await live.finished;
      this.lastTts = performance.now();
    });
    // Couldn't be asked: the usual way, which says what's wrong.
    this.ttsQueue = run.catch((e) => { if (e.name === "AbortError") begun.no(e); else begun.ok(null); });
    return started;
  }

  // A line from the speech cache only, never made now: null when it isn't there.
  async cachedSpeech(text) {
    try { return await this.speechCache.get(this.speechReq(this.persona, text)); } catch { return null; }
  }

  // One speech request at a time, in the order asked. omlx shares the GPU between requests it
  // gets together, so sending sentence 2 while sentence 1 is being made delays sentence 1: on
  // the M5 Air the first sentence of a reply was ready after ~3.7 s that way, ~2.2 s in turn
  // (sentence 2 still finished at the same time, and it's made while sentence 1 plays).
  // again(): the request made anew, for another server after a fallback.
  fetchSpeech(req, signal, again = () => req) {
    const run = this.ttsQueue.then(() => {
      if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
      return this.postSpeech(req, signal, again);
    });
    this.ttsQueue = run.catch(() => {});
    return run;
  }

  async postSpeech(req, signal, again = () => req) {
    const first = this.servers.active?.url;
    const post = () => this.askSpeech(this.servers.active?.url === first ? req : again(), signal);
    let r = await this.onServer(post);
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
  // after: what's left of the words once a wake word is taken off; with nothing left this answers
  // nobody and resolves "name". words: what it says, when that's known already.
  async voiceTurn(wavBlob, { after, words } = {}) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    this.emit("state", "thinking");
    try {
      // Who's speaking, by voice (the app's identifyVoice), alongside the speech-to-text: waited
      // for at most VOICE_WAIT once the words are in, so it never holds up the reply for long.
      const who = this.identifyVoice ? this.identifyVoice(wavBlob).catch(() => null) : Promise.resolve(null);
      let text = words ?? await this.transcribe(wavBlob, ctl.signal);
      if (after && !(text = after(text)) && !ctl.signal.aborted) { this.emit("state", "idle"); return "name"; }
      const speaker = text ? await Promise.race([who, new Promise((r) => setTimeout(() => r(null), VOICE_WAIT))]) : null;
      if (ctl.signal.aborted) return;             // another turn has begun: its speaker stays
      this.speaker = speaker;
      if (this.speaker) this.emit("speaker", this.speaker);
      this.emit("stt", text);
      if (!text) { this.emit("face", "thinking"); this.emit("state", "idle"); return; }
      await this.run(text, ctl);
    } catch (e) { this.fail(e); }
  }

  async textTurn(text) {
    this.abort();
    this.speaker = null;                          // typed: nobody's voice to go by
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

  // Handles an utterance in the order it was said: "What time is it? Switch to Ada."
  // gets an answer from the current persona, then the switch; "Switch to Ada, what
  // time is it?" switches first and Ada answers (instead of greeting).
  async run(text, ctl) {
    text = text.trim();
    if (!text) return;
    if (isSleepCommand(text, this.personas)) { this.emit("state", "idle"); this.emit("sleep"); return; }
    this.heard?.(text);                         // "you're in the kitchen now" (app.js)
    if (this.quick?.(text)) { this.emit("state", "idle"); return; }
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

  // A turn's system prompt and tools: the start of every request in it, the same turn after turn
  // (the date changes once a day), so the model server reuses its cache of them. warmChat sends
  // just this, so a slow server has read it before the first question.
  async turnPrompt(p, relayed = false) {
    const cfg = this.pack.settings.tools || {};
    // A relayed message gets no tools: asked to pass it on, a persona with tools passes it on again.
    let tools = p.tools === false || relayed ? [] : await this.tools();
    // The facts from memory and the date and time come with every turn (below): offered
    // memory_recall or get_current_datetime as well, the model spends a tool round looking up
    // what it was just told, and often still doesn't use it.
    tools = tools.filter((t) => !TOLD_ALREADY.has(t.function.name));
    let see = p.tools !== false && !relayed && this.canSee();
    if (see) tools = [...tools, lookTool(this.eyeNames)];
    if (p.tools !== false && !relayed && this.show) tools = [...tools, SHOW_TOOL];
    if (p.tools !== false && !relayed && this.music) tools = [...tools, MUSIC_TOOL];
    // All of them, the short list, or none: as this device is set (Devices page, servers.js).
    // Looking is on the short list too, for a chat model that takes pictures.
    const few = cfg.few?.length && this.servers.vision(this.chatModel()) !== false ? [...cfg.few, "look", "camera_look"] : [...(cfg.few || [])];
    if (few.length && !few.includes(MUSIC_TOOL.function.name)) few.push(MUSIC_TOOL.function.name);
    if (few.length && this.eyebots.length) few.push("eyebot_use", "eyebot_say", "eyebot_music");   // there's one to use
    tools = toolsFor(toolsMode(this.pack.settings), tools, few);
    see &&= tools.some((t) => t.function.name === "look");
    // What changes every turn, the time and the facts from memory, comes as a note with the new
    // message. The date is here, so "tomorrow" and "Friday" never need a lookup (or a guess).
    let system = `${p.system_prompt.trim()}\n\n${dateLine()}\n\n${this.pack.settings.style_rules}`;
    if (tools.length && cfg.rules) system += `\n\n${cfg.rules.trim()}`;
    if (see) system += `\n\n${(this.pack.settings.vision?.rules || VISION_RULES).trim()}`;
    if (this.autoSave()) system += `\n\n${AUTO_SAVE_NOTE}`;
    if (this.summaries[p.id]) system += `\n\n${summaryNote(this.summaries[p.id])}`;
    return { system, tools };
  }

  // Has the model server read this persona's system prompt and tools now, with a one-token
  // answer, so the first question only costs its own words. On a Pi that's most of the wait.
  // Once per persona, server, model and prompt; never during a turn.
  async warmChat() {
    if (this.api() !== "chat" || this.answering) return;
    const p = this.persona;
    try {
      const { system, tools } = await this.turnPrompt(p);
      const model = this.chatModel();
      const key = JSON.stringify([this.servers.active?.url, model, system, tools.map((t) => t.function.name)]);
      if (key === this.warmedChat || this.answering) return;
      this.warmedChat = key;
      const body = { model, messages: [{ role: "system", content: system }, { role: "user", content: "." }],
        max_tokens: 1, stream: false, ...(tools.length ? { tools } : {}) };
      const t = performance.now();
      const r = await this.postChat(model, "/chat/completions", body);
      await r.text();
      console.info(`Chat warmed (${tools.length} tools) in ${((performance.now() - t) / 1000).toFixed(1)} s`);
    } catch (e) {
      this.warmedChat = null;
      console.info("Chat warm-up failed:", e.message || e);
    }
  }

  async answer(text, ctl, { relayed = false } = {}) {
    this.emit("state", "thinking");
    const p = this.persona;
    this.answering = true;
    try { await this.answerAs(p, text, ctl, relayed); } finally { this.answering = false; }
  }

  async answerAs(p, text, ctl, relayed) {
    const cfg = this.pack.settings.tools || {};
    const { system, tools } = await this.turnPrompt(p, relayed);
    const history = (this.histories[p.id] ||= []);
    history.push({ role: "user", content: text });
    const memory = p.tools === false ? "" : await this.memory(p, text);
    const note = [timeLine(), hereLine(typeof this.here === "function" ? this.here() : this.here), othersLine(this.others), speakerLine(this.speaker), ...(this.extraNotes?.(relayed ? "" : text) || []), memory].filter(Boolean).join("\n\n");
    // For the other Facets in the room (app.js): what this answers, and whether it's a secret.
    this.emit("turn", { asked: relayed ? "" : text, secret: isPrivate(text) || !!this.talks[p.id]?.secret || /\(just between you and them/.test(memory) });
    const chunker = new SentenceChunker(this.pack.settings.expressions);
    const speech = [];        // ordered TTS promises: sentence N+1 synthesizes while N plays
    const turn = {
      system, note, tools, history, ctl, reply: "",
      rounds: cfg.max_rounds ?? 3,
      // Text streams straight to the chunker, and into `reply` as it arrives, so an
      // interrupted reply is still remembered.
      say: (delta) => {
        turn.reply += delta;
        turn.round += delta;
        for (const seg of chunker.feed(delta)) speech.push(this.segment(seg, ctl));
      },
      round: "",
      // Before a tool lookup: speak any "one moment" line now, show the thinking face. When the
      // model said nothing first, a ready-made lookup line fills the wait, but only one that's
      // in the speech cache: it must never hold up the answer behind it. Not part of the reply.
      // fill: false for music, which is there at once.
      lookup: (fill = true) => {
        for (const seg of chunker.flush()) speech.push(this.segment(seg, ctl));
        turn.reply = stripThinking(turn.reply);
        if (fill && !stripThinking(turn.round).trim() && !turn.filled) {
          turn.filled = true;
          const line = this.lookupLine();
          if (line) speech.push({ text: line, expr: null, pcm: this.cachedSpeech(line) });
        }
        turn.round = "";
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
      turn.reply = stripThinking(turn.reply);
      // Nothing but thinking: better than no answer at all. Not part of the reply.
      if (chunker.thought && !turn.reply.trim()) speech.push(this.segment({ text: LOST_LINE, expr: null }, ctl));
      speech.push(null);
      await player;
      if (!ctl.signal.aborted) this.noteFacts(text, turn.reply, ctl, history);   // in the background, once it's said
    } finally {
      turn.reply = stripThinking(turn.reply);      // one that was cut off
      if (!relayed && turn.reply.trim()) this.noteTalk(p, text, turn.reply.trim());
      if (turn.reply.trim()) history.push({ role: "assistant", content: turn.reply.trim() });
      const cut = cutPoint(history, this.pack.settings.llm.history_turns * 2);
      if (cut) this.summarize(p, history.splice(0, cut));
    }
  }

  // "responses" (default): the server keeps the conversation; each turn sends only what's new.
  // "chat": classic chat completions; the whole history goes with every request.
  api() { return this.apiFallback || this.pack.settings.llm.api || "chat"; }

  // Chat completions: the history plus this turn's tool calls go with every request.
  async chatTurn(turn) {
    // Tool calls and results live only in this turn's messages; history keeps the spoken reply.
    const last = turn.history[turn.history.length - 1];
    const messages = [{ role: "system", content: turn.system }, ...turn.history.slice(0, -1),
      { role: "user", content: withNote(turn.note, last.content) }];
    for (let round = 0; ; round++) {
      // On the last round, offer no tools so the model has to answer.
      const stream = this.chat(messages, turn.ctl.signal, round < turn.rounds ? turn.tools : []);
      let said = "", next;
      while (!(next = await stream.next()).done) { said += next.value; turn.say(next.value); }
      const calls = (next.value || []).filter((c) => c.function.name);
      if (!calls.length) return;
      turn.lookup(calls.some((c) => (c.function?.name || c.name) !== MUSIC_TOOL.function.name));
      messages.push({ role: "assistant", content: stripThinking(said) || null, tool_calls: calls });
      const { outputs, images } = await this.runTools(calls, turn.ctl.signal);
      calls.forEach((c, i) => messages.push({ role: "tool", tool_call_id: c.id, content: outputs[i] }));
      if (images.length) messages.push({ role: "user", content: images.flatMap(({ url, text }) =>
        [{ type: "text", text }, { type: "image_url", image_url: { url } }]) });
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
    const now = { role: "user", content: withNote(turn.note, user.content) };   // only this turn has the note
    const tools = turn.tools.map((t) => ({ type: "function", ...t.function }));   // flat format
    if (thread.turns >= this.pack.settings.llm.history_turns) thread.id = null;   // reseed
    const seed = () => [...turn.history.slice(0, -1).map(({ role, content }) => ({ role, content })), now];
    let prev = thread.id;
    let input = prev ? [...thread.unsynced, now] : seed();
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
        turn.lookup(result.calls.some((c) => (c.function?.name || c.name) !== MUSIC_TOOL.function.name));
        const { outputs, images } = await this.runTools(result.calls.map((c) =>
          ({ id: c.call_id, function: { name: c.name, arguments: c.arguments } })), turn.ctl.signal);
        input = result.calls.map((c, i) => ({ type: "function_call_output", call_id: c.call_id, output: outputs[i] }));
        if (images.length) input.push({ role: "user", content: images.flatMap(({ url, text }) =>
          [{ type: "input_text", text }, { type: "input_image", image_url: url }]) });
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
  // persona knows what the user told any of them, without a lookup: the facts closest in meaning
  // to what was just said (the server ranks them; one without an embedding model matches words,
  // and when nothing matches, the latest facts come instead). A slow or missing server never
  // holds up the reply: after 2.5 s it answers with what it had last time.
  // Who's here, by name: whoever is speaking (known by voice) first, then the camera's people.
  whoIsHere() {
    const names = [...(this.speaker ? [this.speaker] : []), ...(this.present?.() || [])];
    return names.filter((n, i) => names.findIndex((m) => m.toLowerCase() === n.toLowerCase()) === i);
  }

  async memory(p, query) {
    if (!this.toolNames?.has("memory_recall")) return "";
    // The people in the room (this.present, from the app's camera): their facts come first.
    const about = this.whoIsHere().join(", ");
    const recall = (args) => this.mcp.callTool("memory_recall", { persona: p.id, limit: 10, ...(about ? { about } : {}), ...args },
      AbortSignal.timeout(2500));
    let out;
    try {
      out = await recall({ query });
      if (/^Nothing in memory matches/.test(out)) out = await recall({});
    } catch (e) {
      console.warn("Couldn't read long-term memory:", e.message);
      return this.memo?.persona === p.id ? this.memo.text : "";
    }
    const facts = /^Nothing/.test(out || "") ? [] : recalledFacts(out);
    const own = /^#\d+ \(your own memory/m.test(out || "");
    const text = facts.length || own ? "What you remember from earlier conversations, about the people here first, then the facts closest to " +
      `what they just said (use memory_forget with the number to remove one):\n${out.trim()}` +
      (own ? "\nYour own memories are things you lived: bring one up only when it fits what they said, never as a list." : "") +
      (/\(just between you and them/.test(out) ? "\nWhat's just between you and them: never tell anyone else, or pass it on." : "") : "";
    this.memo = { persona: p.id, text, facts };
    return text;
  }

  // The older half of a long conversation, folded into its summary (in the background; the
  // summary goes into the system prompt from the next turn). Until it's done, or if it fails,
  // those messages are simply gone, as they were before summaries.
  async summarize(p, dropped) {
    if (this.threads?.[p.id]) this.threads[p.id].id = null;   // reseed with the shorter history
    try {
      const model = this.chatModel();
      const body = { model, stream: false, temperature: 0, max_tokens: 250,
        messages: summaryMessages(this.summaries[p.id], dropped, this.pack.settings.llm.summary_prompt || undefined) };
      const r = await this.postChat(model, "/chat/completions", body, AbortSignal.timeout(30000));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const text = stripThinking(String((await r.json()).choices?.[0]?.message?.content || "")).trim();
      if (text) this.summaries[p.id] = text.slice(0, 1200);
    } catch (e) { console.warn("Couldn't summarize the conversation:", e.message); }
  }

  // Memory saves itself (memory.auto_save in the pack, on unless false) when the tool server has it.
  autoSave() {
    return this.pack.settings.memory?.auto_save !== false && !!this.toolNames?.has("memory_remember");
  }

  // After a reply has been said: ask the chat model for any lasting facts in that exchange and
  // save them. Skipped for turns that aren't about the user; a new turn (ctl) cancels it.
  // "Just between us" keeps them to this persona (with the exchange before, which it may be about).
  async noteFacts(userText, reply, ctl, history = []) {
    const secret = isPrivate(userText), p = this.persona;
    if (!this.autoSave() || !reply.trim() || !(secret || worthChecking(userText))) return;
    const before = secret ? history.slice(0, -1).slice(-2).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n") : "";
    const speaker = this.speaker;             // this turn's, before the next one changes it
    await this.drained(ctl);                 // never competing with the reply's own speech
    if (ctl.signal.aborted) return;
    try {
      const model = this.chatModel(), cfg = this.pack.settings.memory || {};
      const body = {
        model, stream: false, temperature: 0, max_tokens: 200,
        // A secret about something just saved for everyone has to come up again, to be moved.
        messages: extractMessages(userText, reply, secret ? [] : this.memo?.facts || [], nowLine(), cfg.extract_prompt || EXTRACT_PROMPT, before),
      };
      const r = await this.postChat(model, "/chat/completions", body, ctl.signal);
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`);
      const saved = [];
      const answer = stripThinking(String((await r.json()).choices?.[0]?.message?.content || ""));
      const replaces = secret ? 0 : parseReplaces(answer, this.memo?.facts || []);
      for (const fact of parseFacts(answer)) {
        // About whoever said it (known by voice), else the one person known to be here, when there
        // is just one (else the server finds a name in it).
        const here = this.present?.() || [], by = speaker || (here.length === 1 ? here[0] : "");
        const out = await this.mcp.callTool("memory_remember", { fact, ...(by ? { about: by } : {}),
          ...(secret ? { persona: p.id } : {}), ...(replaces ? { replaces } : {}) }, ctl.signal);
        if (/^Remembered/.test(out)) saved.push(fact);
      }
      if (saved.length) {
        console.info("Remembered:", saved);
        this.emit("remembered", saved);
      }
    } catch (e) {
      if (e.name !== "AbortError") console.warn("Couldn't save to memory:", e.message);
    }
  }

  // What was said, for the persona's diary: kept until the conversation has ended.
  noteTalk(p, user, reply) {
    if (!this.autoSave() || p.tools === false) return;
    const here = typeof this.here === "function" ? this.here() : this.here;
    const talk = (this.talks[p.id] ||= { turns: [], who: new Set(), room: "", at: 0 });
    // A secret, the exchange before it and the rest of that conversation stay out: the diary is
    // recalled with anyone in the room.
    if (isPrivate(user)) { talk.secret = true; talk.turns.pop(); }
    talk.at = Date.now();
    if (talk.secret) return;
    talk.turns.push({ user, reply, who: this.speaker || "" });
    if (talk.turns.length > 40) talk.turns.shift();
    for (const n of this.whoIsHere()) talk.who.add(n);
    talk.room = here?.room || talk.room;
  }

  // The conversations quiet for quietMs are over: each persona writes in its own diary what it will
  // remember of them (memory.js DIARY_PROMPT, in its own voice). In the background; a new turn stops
  // it, and it's written later. A tool server without a diary (404) isn't asked again.
  async writeDiaries(quietMs = 5 * 60000) {
    if (this.diaryCtl || this.answering) return;
    const base = this.toolServers.origin;
    if (!base || this.noDiary === base) return;
    const ctl = (this.diaryCtl = new AbortController());
    try {
      for (const [id, talk] of Object.entries(this.talks)) {
        if (Date.now() - talk.at < quietMs) continue;
        const p = this.personas.find((x) => x.id === id);
        if (!p || !worthDiary(talk.turns)) { delete this.talks[id]; continue; }
        const model = this.chatModel(), who = [...talk.who];
        const r = await this.postChat(model, "/chat/completions", { model, stream: false, temperature: 0.3, max_tokens: 250,
          messages: diaryMessages(p, talk.turns, who, nowLine(), this.pack.settings.memory?.diary_prompt || undefined) },
          AbortSignal.any([ctl.signal, AbortSignal.timeout(60000)]));
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const lines = parseDiary(stripThinking(String((await r.json()).choices?.[0]?.message?.content || "")));
        if (ctl.signal.aborted) return;
        if (this.talks[id] === talk) delete this.talks[id];       // written once, even if saving fails part way
        for (const { text, keep } of lines) {
          const saved = await fetch(`${base}/diary`, { method: "POST", signal: AbortSignal.timeout(8000),
            headers: { "Content-Type": "application/json", ...authHeaders(this.toolServers.key) },
            body: JSON.stringify({ persona: id, text, keep, about: who.length === 1 ? who[0] : "", place: talk.room }) });
          if (saved.status === 404) { this.noDiary = base; return; }
          if (saved.ok && (await saved.json()).ok) {
            console.info(`${p.name || id}'s diary:`, text);
            this.emit("diary", { persona: p, text });
          }
        }
      }
    } catch (e) {
      if (!ctl.signal.aborted) console.warn("Couldn't write the diary:", e.message);
    } finally { this.diaryCtl = null; }
  }

  // One of the lookup lines (the persona's own, else the pack's), never the same twice running.
  lookupLine() {
    const lines = readyLines({ lookup_lines: this.persona.lookup_lines }, this.pack.settings.lookup_lines);
    if (!lines.length) return null;
    const pick = lines.length > 1 ? lines.filter((l) => l !== this.lastLookup) : lines;
    return (this.lastLookup = pick[Math.floor(Math.random() * pick.length)]);
  }

  // Makes every persona's ready-made lines (readyLines) that aren't in the speech cache yet, the
  // current persona first, one at a time, and only while isIdle() says the face has nothing to
  // do. Any turn (abort()) stops it; call it again when things are quiet. After a full pass,
  // recordings of lines no persona has any more are cleared.
  async warmSpeech(isIdle) {
    if (this.warming || !this.speechCache.ok || !this.ttsModel()) return;
    this.warming = true;
    const ctl = (this.warmCtl = new AbortController());
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      const keep = new Set();
      let made = 0;
      for (const p of [this.persona, ...this.personas.filter((x) => x !== this.persona)]) {
        for (const text of readyLines(p, this.pack.settings.lookup_lines)) {
          const req = this.speechReq(p, text);
          keep.add(await this.speechCache.key(req));
          if (await this.speechCache.get(req)) continue;
          while (!isIdle()) { if (ctl.signal.aborted) return; await wait(1000); }
          if (ctl.signal.aborted) return;
          await this.speechCache.put(req, await this.fetchSpeech(req, ctl.signal));
          made++;
        }
      }
      const cleared = await this.speechCache.keepOnly(keep);
      if (made || cleared) console.info(`Ready-made speech: ${made} made, ${cleared} cleared, ${keep.size} kept.`);
    } catch (e) {
      if (e.name !== "AbortError") console.warn("Ready-made speech:", e.message);
    } finally {
      this.warming = false;
    }
  }

  // Reminders that came due (app.js asks the tool server). Spoken in the current persona's
  // voice and kept in the conversation, so "remind me again in ten minutes" makes sense.
  async remind(texts, said = "") {       // said: these very words, for what isn't a reminder
    const line = said || (texts.length === 1 ? `Reminder: ${texts[0]}.` : `Reminders: ${texts.join("; ")}.`);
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

  // Something the persona should say of its own accord (someone came in): a turn with no tools.
  async notice(text) {
    this.abort();
    this.speaker = null;                          // nobody asked: whoever spoke last may be long gone
    const ctl = (this.abortCtl = new AbortController());
    try { await this.answer(text, ctl, { relayed: true }); } catch (e) { this.fail(e); }
  }

  // A message another Facet's persona asked this one to pass on (the tool server's facet_tell,
  // collected by app.js): said by this persona, in its own words, as a turn of its own.
  async relay(from, message) {
    this.abort();
    this.speaker = null;
    const ctl = (this.abortCtl = new AbortController());
    try { await this.answer(relayText(from, message), ctl, { relayed: true }); } catch (e) { this.fail(e); }
  }

  // An idle line (idle.js): said in the persona's voice, but not part of the conversation.
  async idle(line) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    try {
      await this.play([this.segment({ text: line, expr: this.persona.face?.rest || "neutral" }, ctl, { cache: true }), null], ctl);
    } catch (e) { if (e.name !== "AbortError") console.warn("idle line:", e.message); this.emit("state", "idle"); }
  }

  // Between two songs: what the persona, as the radio host, says about them, written and spoken
  // ahead of time (nothing plays yet). Resolves to segments for hostSay; ok(text) says whether
  // the words will do, else fallback is said. live: resolves once the first sentence's sound is on its
  // way, not when all of it is made (small talk: it may be said at once). Not part of the conversation.
  async hostLine(prompt, { ok = () => true, fallback, signal, live = false }) {
    const p = this.persona, exprs = this.pack.settings.expressions;
    let text = "";
    try {
      const model = this.chatModel();
      const r = await this.postChat(model, "/chat/completions", { model, stream: false, temperature: p.temperature ?? 0.8, max_tokens: 140,
        messages: [{ role: "system", content: `${p.system_prompt.trim()}\n\n${this.pack.settings.style_rules}` }, { role: "user", content: prompt }] },
        AbortSignal.any([signal, AbortSignal.timeout(30000)]));
      if (r.ok) text = stripThinking(String((await r.json()).choices?.[0]?.message?.content || ""));
    } catch (e) { if (signal.aborted) throw e; console.warn("radio host:", e.message); }
    const cut = (t) => { const c = new SentenceChunker(exprs); return [...c.feed(t), ...c.flush()].filter((s) => s.text); };
    let segs = cut(text);
    if (!segs.length || !ok(segs.map((s) => s.text).join(" "))) segs = cut(fallback);
    if (live) {
      this.warmCtl?.abort();           // the ready-made lines wait (warmSpeech)
      for (const s of segs) { s.pcm = this.speech(s.text, signal); s.pcm.catch(() => {}); }   // surfaced in play()
      await segs[0]?.pcm;
      return segs;
    }
    for (const s of segs) s.pcm = await this.synth(s.text, signal);
    return segs;
  }

  async hostSay(segs) {
    this.abort();
    const ctl = (this.abortCtl = new AbortController());
    try { await this.play([...segs, null], ctl); }
    catch (e) { if (e.name !== "AbortError") console.warn("radio host:", e.message); this.emit("state", "idle"); }
  }

  async greet(id, ctl = null) {
    // Called on its own (chips, arrows, power-on) it starts a fresh turn. Called from run()
    // for a spoken "switch to …" it continues that turn: aborting would cancel the greeting.
    if (!ctl) { this.abort(); ctl = this.abortCtl = new AbortController(); }
    const p = this.setPersona(id);
    if (!p?.greeting) { this.emit("state", "idle"); return; }
    try {
      await this.play([this.segment({ text: p.greeting, expr: "happy" }, ctl, { cache: true }), null], ctl);
    } catch (e) { this.fail(e); }
  }

  segment(seg, ctl, opts) {
    const pcm = seg.text ? this.speech(seg.text, ctl.signal, opts) : Promise.resolve(null);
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
      let pcm = await seg.pcm;
      const live = pcm instanceof LiveSpeech ? pcm : null;
      if (live) pcm = await live.read();          // there's enough to start
      if (ctl.signal.aborted) return;
      if (seg.expr) this.emit("face", seg.expr);
      if (!pcm?.length) continue;
      started = true;
      this.emit("state", "speaking");   // every segment: a tool lookup may have switched to "thinking"
      this.emit("say", seg.text);
      this.emit("audio", pcm);
      while (live && (pcm = await live.read())) {
        if (ctl.signal.aborted) return;
        this.emit("audio", Object.assign(pcm, { more: true }));      // the rest of a line already begun
      }
    }
    this.emit("done", started);
  }
}

// Tools the brain makes unneeded by telling the model already (see answer()).
// And the ones for Settings, not personas: adding a camera points the tool server at any
// address, so only the person at Settings does that.
// Like firmware/main/brain.c brain_relay.
export function relayText(from, message) {
  return `[Not said aloud: ${from || "Someone"}, on another Facet in the house, asks you to pass this on to whoever is `
    + `with you: "${message}" It is for the person here with you. Say it to them now, briefly, in your own words and as yourself.]`;
}

// For each turn's note: where this face is, so "turn on the lights" or "what's the weather"
// needs no question back. here: { room, device, place, approx } (approx: looked up from the
// internet address, so "around" there). Like brain.c's.
// Who's speaking this turn, known by their voice (the tool server's voice catalog).
export function speakerLine(name) {
  return name ? `${name} is the one speaking to you now (you know their voice).` : "";
}

export function hereLine(here) {
  const { room, device, place, approx, moves, told } = here || {};
  const at = [room && `in the ${room.replace(/^the /i, "")}`, device && `on ${device}`,
    place && `${approx ? "around" : "in"} ${place}`].filter(Boolean).join(", ");
  // Like firmware/main/brain.c.
  const roams = !moves ? "" : !room ? "You move around the house, and don't know which room you're in now: when it matters (\"the lights in here\"), ask."
    : told ? "They've just told you which room you're in." : "You move around the house, so that room can change.";
  return [at && `You're ${at}.`, roams].filter(Boolean).join(" ");
}

// For each turn's note: who else is on, so "where's Ada?" needs no lookup.
export function othersLine(others) {
  return others?.length ? `Other Facets on now: ${others.join("; ")}.` : "";
}

const VOICE_WAIT = 1500;   // ms to wait for the voice check once the words are in
const TOLD_ALREADY = new Set(["memory_recall", "get_current_datetime", "camera_register", "camera_forget"]);

// The user's message with this turn's note (the time, facts from memory) ahead of it, marked
// so the model doesn't take it for something the user said.
export function withNote(note, text) {
  return note ? `[For you, not said aloud: ${note}]\n\n${text}` : text;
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
