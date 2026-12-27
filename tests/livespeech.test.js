import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveSpeech, WavFeed, enough } from "../web/livespeech.js";

function wav(samples, { rate = 24000, extra = false, size = 0xffffffff } = {}) {
  const list = extra ? [..."LIST", 3, 0, 0, 0, 1, 2, 3, 0].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c)) : [];
  const b = new Uint8Array(44 + list.length + samples.length * 2), v = new DataView(b.buffer);
  const put = (i, s) => [...s].forEach((c, k) => { b[i + k] = c.charCodeAt(0); });
  put(0, "RIFF"); put(8, "WAVE"); put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  b.set(list, 36); const d = 36 + list.length; put(d, "data"); v.setUint32(d + 4, size, true);
  samples.forEach((s, i) => v.setInt16(d + 8 + i * 2, s, true));
  return b;
}
const cut = (b, n) => { const out = []; for (let i = 0; i < b.length; i += n) out.push(b.slice(i, i + n)); return out; };
const reader = (parts) => ({ read: async () => (parts.length ? { value: parts.shift() } : { done: true }) });
const ramp = (n) => Array.from({ length: n }, (_, i) => (i % 2000) - 1000);

test("a WAV in pieces of any size gives the same samples", () => {
  const s = ramp(500);
  for (const n of [1, 3, 7, 44, 45, 5000]) for (const extra of [false, true]) {
    const f = new WavFeed(), got = cut(wav(s, { extra }), n).flatMap((p) => [...f.feed(p)]);
    assert.deepEqual(got, s, `pieces of ${n}`);
    assert.equal(f.rate, 24000);
  }
});

test("something else than a WAV is noticed", () => {
  const f = new WavFeed();
  f.feed(new TextEncoder().encode("data: {\"type\":\"speech\"}"));
  assert.ok(f.bad && !f.rate);
});

test("when to start", () => {
  assert.equal(enough({ have: 0.2, first: 0.2, took: 0, letters: 100 }), false);
  assert.equal(enough({ have: 0.5, first: 0.2, took: 0.1, letters: 200 }), true);        // made faster than said
  assert.equal(enough({ have: 1, first: 0.2, took: 1.5, letters: 180 }), false);         // slower: it would run dry
  assert.equal(enough({ have: 7, first: 0.2, took: 12, letters: 180 }), true);           // the rest comes in time
});

test("it's read as it comes, all of it, in order", async () => {
  const s = ramp(24000 * 2), f = new WavFeed();
  const live = new LiveSpeech(reader(cut(wav(s), 999)), f, { letters: 30 });
  const got = [];
  for (let p; (p = await live.read());) got.push(...p);
  assert.deepEqual(got, s);
  assert.equal(live.whole().length, s.length);
});

test("cut off part way, it says what came; with nothing, it's an error", async () => {
  const parts = cut(wav(ramp(24000)), 9000);
  const broken = (ps) => ({ read: async () => { if (ps.length) return { value: ps.shift() }; throw new Error("gone"); } });
  const live = new LiveSpeech(broken(parts.slice(0, 3)), new WavFeed(), { letters: 30 });
  let n = 0;
  for (let p; (p = await live.read());) n += p.length;
  assert.equal(n, (27000 - 44) / 2);
  await assert.rejects(new LiveSpeech(broken([]), new WavFeed(), { letters: 30 }).read(), /gone/);
});
