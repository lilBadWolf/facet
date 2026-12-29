import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { imaWav, smallClip } from "../web/clip.js";
import { Brain } from "../web/brain.js";

// The same sound as tests/test_ears_clip.py makes: whole numbers only, so both get it exactly.
export function sound(n) {
  const out = new Int16Array(n);
  for (let i = 0, x = 1; i < n; i++) {
    x = (x * 48271) % 2147483647;                          // stays below 2^53
    const tri = Math.abs((i * 7) % 400 - 200) * 100 - 10000;
    out[i] = Math.trunc(tri * (i % 5000) / 5000) + (x % 601) - 300;
  }
  return out;
}
function wav(pcm, rate = 24000) {
  const b = Buffer.alloc(44 + pcm.length * 2);
  b.write("RIFF", 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write("WAVEfmt ", 8); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(pcm.length * 2, 40);
  Buffer.from(pcm.buffer).copy(b, 44);
  return b.toString("base64");
}

test("a clip made small is a quarter of the size, and the board makes the very same one", () => {
  const w = imaWav(sound(30000), 24000);
  assert.ok(w.length < 30000 * 2 / 3.8);
  assert.equal(createHash("sha256").update(w).digest("hex"), "e3708292ebafc926b86e09f75b2d05e3da2e9fa7e92cdc071990ffb1eb1a732d");
});

test("what isn't a plain WAV is left alone", () => {
  const other = Buffer.from("fLaC and so on").toString("base64");
  assert.equal(smallClip(other), other);
  const s = wav(sound(5000));
  assert.ok(smallClip(s).length < s.length / 3);
});

test("a server that refuses the small clip gets it whole, and from then on", async () => {
  const clip = wav(sound(5000)), b = Object.create(Brain.prototype), sent = [];
  Object.assign(b, { servers: { active: { url: "u" } }, wholeClip: new Set(), url: (p) => p, headers: (h) => h });
  const was = globalThis.fetch;
  globalThis.fetch = async (_u, o) => { const whole = JSON.parse(o.body).ref_audio === clip; sent.push(whole); return { ok: whole, status: whole ? 200 : 500 }; };
  try {
    assert.ok((await b.askSpeech({ model: "m", ref_audio: clip })).ok);
    assert.ok((await b.askSpeech({ model: "m", ref_audio: clip })).ok);
  } finally { globalThis.fetch = was; }
  assert.deepEqual(sent, [false, true, true]);
});
