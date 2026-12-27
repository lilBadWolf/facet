import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechCache, readyLines } from "../web/speechcache.js";
import { Brain } from "../web/brain.js";

// Cache Storage, enough of it: open(name) -> { match, put, keys, delete }.
function fakeStore() {
  const caches = new Map();
  return {
    async open(name) {
      if (!caches.has(name)) {
        const m = new Map();
        caches.set(name, {
          m,
          async match(url) { const r = m.get(url); return r ? r.clone() : undefined; },
          async put(url, r) { m.set(url, r); },
          async keys() { return [...m.keys()].map((url) => ({ url })); },
          async delete(req) { return m.delete(req.url); },
        });
      }
      return caches.get(name);
    },
    entries(name = "facet-speech") { return caches.get(name)?.m.size || 0; },
  };
}

const BODY = { model: "Qwen3-TTS-12Hz-0.6B-Base-8bit", input: "Hello.", speed: 1, response_format: "pcm", ref_audio: "AAAA", ref_text: "hi" };

test("a recording is found again by the same request, and only by it", async () => {
  const c = new SpeechCache(fakeStore());
  assert.equal(await c.get(BODY), null);
  await c.put(BODY, new Int16Array([1, 2, 3]));
  assert.deepEqual([...(await c.get({ ...BODY }))], [1, 2, 3]);
  assert.equal(await c.get({ ...BODY, ref_audio: "BBBB" }), null, "another voice clip");
  assert.equal(await c.get({ ...BODY, speed: 1.1 }), null, "another speed");
  assert.equal(await c.get({ ...BODY, input: "Hello!" }), null, "other words");
});

test("lines nobody has any more are cleared", async () => {
  const store = fakeStore(), c = new SpeechCache(store);
  await c.put(BODY, new Int16Array([1]));
  await c.put({ ...BODY, input: "Bye." }, new Int16Array([2]));
  assert.equal(await c.keepOnly(new Set([await c.key(BODY)])), 1);
  assert.equal(store.entries(), 1);
  assert.ok(await c.get(BODY));
});

test("without Cache Storage (an insecure page) nothing is kept, and nothing breaks", async () => {
  const c = new SpeechCache(null);
  assert.equal(c.ok, false);
  await c.put(BODY, new Int16Array([1]));
  assert.equal(await c.get(BODY), null);
});

test("ready lines: greeting, idle lines, lookup lines (the persona's own, else the pack's), once each", () => {
  const p = { greeting: "Hi.", idle_lines: ["Quiet.", "Hi."] };
  assert.deepEqual(readyLines(p, ["One moment."]), ["Hi.", "Quiet.", "One moment."]);
  assert.deepEqual(readyLines({ ...p, lookup_lines: ["Hold on."] }, ["One moment."]), ["Hi.", "Quiet.", "Hold on."]);
  assert.deepEqual(readyLines({}, []), []);
});

// ---- through the brain ---------------------------------------------------------------------
function makeBrain() {
  const pack = {
    personas: [
      { id: "facet", name: "Facet", system_prompt: "x", greeting: "Hi, I'm Facet.", idle_lines: ["Still here."] },
      { id: "nova", name: "Nova", system_prompt: "y", greeting: "Howdy.", idle_lines: [], lookup_lines: ["Hold your horses."] },
    ],
    settings: {
      default_persona: "facet", expressions: ["neutral"], style_rules: "Speak.",
      llm: { api: "chat", model: "qwen4", max_tokens: 50, history_turns: 12 },
      tts: {}, stt: {}, tools: { url: "", max_rounds: 3 }, lookup_lines: ["One moment."],
    },
  };
  const brain = new Brain(pack, { servers: [{ url: "http://mac/v1" }], routes: {} });
  brain.servers.state.set("http://mac/v1", { ok: true, models: [{ id: "qwen4", kind: "chat" }, { id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", kind: "tts" }] });
  brain.servers.checked = true;
  const store = fakeStore();
  brain.speechCache = new SpeechCache(store);
  const spoken = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.stream && url.endsWith("/audio/speech")) return new Response("no", { status: 400 });   // whole sentences only
    if (url.endsWith("/audio/speech")) { spoken.push(body.input); return new Response(new Int16Array([7, 7]).buffer); }
    if (body.tools?.length) {}   // not used here
    return new Response("data: [DONE]\n\n");
  };
  return { brain, spoken, store };
}

test("a greeting is made once, then played from the cache", async () => {
  const { brain, spoken } = makeBrain();
  await brain.greet("facet");
  await new Promise((r) => setTimeout(r, 10));     // the cache write finishes
  await brain.greet("facet");
  assert.deepEqual(spoken, ["Hi, I'm Facet."]);
});

test("warming makes every persona's missing lines, current persona first, and skips what's there", async () => {
  const { brain, spoken, store } = makeBrain();
  await brain.warmSpeech(() => true);
  assert.deepEqual(spoken, ["Hi, I'm Facet.", "Still here.", "One moment.", "Howdy.", "Hold your horses."]);
  assert.equal(store.entries(), 5);
  spoken.length = 0;
  await brain.warmSpeech(() => true);
  assert.deepEqual(spoken, [], "all there already");
});

test("warming waits while the face is busy and stops when a turn starts", async () => {
  const { brain, spoken } = makeBrain();
  let idle = false;
  const run = brain.warmSpeech(() => idle);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(spoken, [], "busy: nothing made");
  brain.abort();                                   // a turn begins
  await run;
  idle = true;
  assert.deepEqual(spoken, []);
  assert.equal(brain.warming, false, "can start again later");
});

test("a lookup line plays only when it's ready-made, never making the answer wait", async () => {
  const { brain } = makeBrain();
  assert.equal(await brain.cachedSpeech("One moment."), null);
  await brain.warmSpeech(() => true);
  assert.ok(await brain.cachedSpeech("One moment."));
  assert.equal(brain.lookupLine(), "One moment.");
  brain.setPersona("nova");
  assert.equal(brain.lookupLine(), "Hold your horses.", "the persona's own");
});

test("an edited line is made again and the old recording cleared", async () => {
  const { brain, spoken, store } = makeBrain();
  await brain.warmSpeech(() => true);
  brain.personas[0].idle_lines = ["Still here, still listening."];
  spoken.length = 0;
  await brain.warmSpeech(() => true);
  assert.deepEqual(spoken, ["Still here, still listening."]);
  assert.equal(store.entries(), 5);
});

test("in a turn: a silent tool call gets the lookup line, kept out of the conversation", async () => {
  const { brain } = makeBrain();
  await brain.warmSpeech(() => true);
  brain.servers.state.get("http://mac/v1").models[0].vision = true;
  brain.eyes = async () => "data:image/jpeg;base64,AAAA";      // the look tool, as a tool to call
  let n = 0;
  const base = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (url.endsWith("/chat/completions")) {
      const sse = (o) => new Response(`data: ${JSON.stringify(o)}\n\ndata: [DONE]\n\n`);
      return ++n === 1
        ? sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: "{}" } }] } }] })
        : sse({ choices: [{ delta: { content: "Nice hat." } }] });
    }
    return base(url, opts);
  };
  const said = [];
  brain.addEventListener("say", (e) => said.push(e.detail));
  await brain.textTurn("what's on my head?");
  assert.deepEqual(said, ["One moment.", "Nice hat."]);
  assert.deepEqual(brain.histories.facet.map((m) => m.content), ["what's on my head?", "Nice hat."]);
});

test("speech requests go one at a time, in order; an aborted one is skipped", async () => {
  const { brain } = makeBrain();
  const log = [];
  let open = 0;
  globalThis.fetch = async (url, opts) => {
    const text = JSON.parse(opts.body).input;
    open++; log.push(`start ${text} (open ${open})`);
    await new Promise((r) => setTimeout(r, 20));
    open--; log.push(`end ${text}`);
    return new Response(new Int16Array([1]).buffer);
  };
  const ctl = new AbortController();
  const a = brain.synth("one", undefined), b = brain.synth("two", ctl.signal), c = brain.synth("three", undefined);
  ctl.abort();
  await a; await assert.rejects(b); await c;
  assert.deepEqual(log, ["start one (open 1)", "end one", "start three (open 1)", "end three"]);
});

// A server that streams a WAV: 1 s of sound, in pieces.
function streaming(brain, { fail } = {}) {
  const asked = [], base = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (!url.endsWith("/audio/speech")) return base(url, opts);
    asked.push([body.input, !!body.stream]);
    if (!body.stream) return new Response(new Int16Array([7, 7]).buffer);
    if (fail) return fail();
    const b = new Uint8Array(44 + 48000), v = new DataView(b.buffer);
    b.set(new TextEncoder().encode("RIFF....WAVEfmt ")); b.set(new TextEncoder().encode("data"), 36);
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 24000, true); v.setUint16(34, 16, true);
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < b.length; i += 7001) c.enqueue(b.slice(i, i + 7001)); c.close(); } }));
  };
  return asked;
}

test("a line is played in pieces as it's made, then kept whole in the cache", async () => {
  const { brain, store } = makeBrain(), asked = streaming(brain), pieces = [], said = [];
  brain.addEventListener("audio", (e) => pieces.push(e.detail.length));
  brain.addEventListener("say", (e) => said.push(e.detail));
  await brain.greet("facet");
  assert.ok(pieces.length > 1);
  assert.equal(pieces.reduce((a, b) => a + b), 24000);
  assert.deepEqual(said, ["Hi, I'm Facet."]);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(store.entries(), 1);
  pieces.length = 0;
  await brain.greet("facet");
  assert.deepEqual(pieces, [24000]);
  assert.deepEqual(asked, [["Hi, I'm Facet.", true]]);
});

test("a server that doesn't stream is asked once; a passing error doesn't settle it", async () => {
  for (const [status, tries] of [[400, 1], [500, 2]]) {
    const { brain } = makeBrain(), asked = streaming(brain, { fail: () => new Response("no", { status }) });
    for (const t of ["one", "two"]) assert.equal((await brain.speech(t)).length, 2);
    assert.equal(asked.filter(([, s]) => s).length, tries, `HTTP ${status}`);
  }
});
