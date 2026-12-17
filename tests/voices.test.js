import { test } from "node:test";
import assert from "node:assert/strict";
import { speechBody, modelFor } from "../web/voices.js";
import { Brain } from "../web/brain.js";

const MODELS = ["Qwen3-TTS-12Hz-0.6B-Base-8bit", "Qwen3-TTS-12Hz-1.7B-Base-8bit", "Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"];
const voice = { id: "voice", speed: 1, qwen: { ref_audio: "UklGRg==", ref_text: "words" } };

test("clones from the persona's clip with the biggest Base model", () => {
  const b = speechBody(voice, "hi", MODELS);
  assert.deepEqual(b, { model: "Qwen3-TTS-12Hz-1.7B-Base-8bit", input: "hi", speed: 1, response_format: "pcm",
    ref_audio: "UklGRg==", ref_text: "words" });
});

test("no clip: Base's default voice, never CustomVoice", () => {
  const b = speechBody({ speed: 0.9 }, "hi", MODELS);
  assert.equal(b.model, "Qwen3-TTS-12Hz-1.7B-Base-8bit");
  assert.equal(b.speed, 0.9);
  assert.equal(b.ref_audio, undefined);
});

test("no Base model, or the list unknown, is an error (no other engine to fall back to)", () => {
  assert.throws(() => speechBody(voice, "hi", ["Qwen3-TTS-12Hz-0.6B-CustomVoice-8bit"]), /isn't on any model server/);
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
