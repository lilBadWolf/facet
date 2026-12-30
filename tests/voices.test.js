import { test } from "node:test";
import assert from "node:assert/strict";
import { speechBody, modelFor, clones } from "../web/voices.js";
import { kindOf } from "../web/servers.js";
import { Brain } from "../web/brain.js";

const MODELS = ["Qwen3-TTS-12Hz-0.6B-Base-8bit", "Qwen3-TTS-12Hz-1.7B-Base-8bit", "Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"];
const voice = { id: "voice", speed: 1, qwen: { ref_audio: "UklGRg==", ref_text: "words" } };

test("clones from the persona's clip with the biggest Base model", () => {
  const b = speechBody(voice, "hi", MODELS);
  assert.deepEqual(b, { model: "Qwen3-TTS-12Hz-1.7B-Base-8bit", input: "hi", speed: 1, response_format: "pcm",
    temperature: 0.3, ref_audio: "UklGRg==", ref_text: "words" });
});

test("no clip: Base's default voice, never CustomVoice", () => {
  const b = speechBody({ speed: 0.9 }, "hi", MODELS);
  assert.equal(b.model, "Qwen3-TTS-12Hz-1.7B-Base-8bit");
  assert.equal(b.speed, 0.9);
  assert.equal(b.ref_audio, undefined);
});

test("no Base model, or the list unknown, is an error (no other engine to fall back to)", () => {
  assert.throws(() => speechBody(voice, "hi", ["Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"]), /isn't on the model server/);
  assert.throws(() => speechBody(voice, "hi", null), /Couldn't check/);
  assert.equal(modelFor(null), null);
  assert.equal(modelFor(["Qwen3-TTS-12Hz-0.6B-Base-8bit"]), "Qwen3-TTS-12Hz-0.6B-Base-8bit");
});

test("synth retries the same model once", async () => {
  const pack = { personas: [voice], settings: { default_persona: "voice", tts: {} } };
  const brain = new Brain(pack, { servers: [{ url: "http://x/v1", key: "" }] });
  brain.servers.state.set("http://x/v1", { ok: true, models: MODELS.map((id) => ({ id, kind: "tts" })) });
  brain.servers.checked = true;
  const sent = [];
  const real = globalThis.fetch, warn = console.warn;
  let fail = 1;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body).model);
    return fail-- > 0 ? new Response("Insufficient Memory", { status: 500 }) : new Response(new Uint8Array(8));
  };
  console.warn = () => {};
  try {
    assert.equal((await brain.synth("hello")).length, 4);
    assert.deepEqual(sent, ["Qwen3-TTS-12Hz-1.7B-Base-8bit", "Qwen3-TTS-12Hz-1.7B-Base-8bit"]);
    fail = 2; sent.length = 0;
    await assert.rejects(brain.synth("hello"), /TTS 500/);
    assert.deepEqual(sent, ["Qwen3-TTS-12Hz-1.7B-Base-8bit", "Qwen3-TTS-12Hz-1.7B-Base-8bit"]);
  } finally {
    globalThis.fetch = real;
    console.warn = warn;
  }
});

test("a picked speech model that doesn't clone gets a voice name and no clip", () => {
  const all = [...MODELS, "kokoro", "tts-1"];
  const named = { ...voice, voice: "af_heart" };
  assert.deepEqual(speechBody(named, "hi", all, { model: "kokoro", voice: "nova" }),
    { model: "kokoro", input: "hi", speed: 1, response_format: "pcm", voice: "af_heart" });
  assert.equal(speechBody(voice, "hi", all, { model: "tts-1", voice: "nova" }).voice, "nova");   // the pack's
  assert.equal(speechBody(voice, "hi", all, { model: "tts-1" }).voice, "alloy");                // the default
  // Picking a Qwen Base model still clones, and never sends a voice name.
  const q = speechBody(named, "hi", all, { model: "Qwen3-TTS-12Hz-0.6B-Base-8bit" });
  assert.equal(q.ref_audio, "UklGRg==");
  assert.equal(q.voice, undefined);
});

test("a picked model that's missing is an error, never a switch to another", () => {
  assert.throws(() => speechBody(voice, "hi", MODELS, { model: "kokoro" }), /kokoro isn't on the model server/);
  assert.equal(modelFor(MODELS, "kokoro"), null);
  assert.equal(modelFor(null, "kokoro"), "kokoro");          // not checked yet: try the pick
  assert.ok(clones("Qwen3-TTS-12Hz-1.7B-Base-8bit"));
  assert.ok(!clones("Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit") && !clones("kokoro") && !clones(""));
});

test("Pocket TTS clones from the clip when picked, but is never the default", () => {
  const all = [...MODELS, "pocket-tts", "pocket-tts-fast"];
  assert.ok(clones("pocket-tts") && clones("pocket-tts-fast"));
  const p = speechBody({ ...voice, voice: "af_heart" }, "hi", all, { model: "pocket-tts" });
  assert.equal(p.model, "pocket-tts");
  assert.equal(p.ref_audio, "UklGRg==");
  assert.equal(p.voice, undefined);
  assert.equal(modelFor(["pocket-tts", "pocket-tts-fast"]), null);           // not picked: no default
  assert.match(modelFor(all), /Qwen3-TTS.*Base/);                             // Qwen stays the default
});

test("Kokoro-FastAPI's untagged models count as speech", () => {
  for (const id of ["kokoro", "tts-1", "tts-1-hd", "gpt-4o-mini-tts"]) assert.equal(kindOf({ id }), "tts", id);
  assert.equal(kindOf({ id: "qwen4" }), "chat");
});

test("a server that refuses extra_body by name gets the chat again without it, and from then on", async () => {
  const pack = { personas: [voice], settings: { default_persona: "voice", tts: {},
    llm: { model: "gpt", temperature: 0.8, max_tokens: 10, extra_body: { chat_template_kwargs: { enable_thinking: false } } } } };
  const brain = new Brain(pack, { servers: [{ url: "http://x/v1", key: "" }] });
  const sent = [];
  const real = globalThis.fetch, info = console.info;
  console.info = () => {};
  let refuse = true;
  globalThis.fetch = async (url, init) => {
    const b = JSON.parse(init.body);
    sent.push("chat_template_kwargs" in b);
    if (refuse && "chat_template_kwargs" in b)
      return new Response('{"error":{"message":"Unrecognized request argument supplied: chat_template_kwargs"}}', { status: 400 });
    return new Response("data: [DONE]\n\n");
  };
  try {
    const drain = async () => { const it = brain.chat([{ role: "user", content: "hi" }]); while (!(await it.next()).done); };
    await drain();
    await drain();
    assert.deepEqual(sent, [true, false, false]);
    // A 400 for something else is just an error, and the extras stay on.
    refuse = false;
    const other = new Brain(pack, { servers: [{ url: "http://y/v1", key: "" }] });
    globalThis.fetch = async () => new Response("context too long", { status: 400 });
    const it = other.chat([{ role: "user", content: "hi" }]);
    await assert.rejects(it.next(), /LLM 400: context too long/);
    assert.equal(other.noExtraBody.size, 0);
  } finally { globalThis.fetch = real; console.info = info; }
});
