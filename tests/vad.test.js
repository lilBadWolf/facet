import { test } from "node:test";
import assert from "node:assert/strict";
import { Vad, FRAME_MS, frameDb } from "../web/vad.js";
import { endsWithQuestion } from "../web/text.js";

// Runs a script of [dB, milliseconds] pieces; returns each event with when it happened.
function run(vad, script) {
  const events = [];
  let t = 0;
  for (const [db, ms] of script)
    for (let i = 0; i < ms / FRAME_MS; i++) {
      t += FRAME_MS;
      const e = vad.feed(db);
      if (e) events.push([e, t]);
    }
  return events;
}

test("hears an answer and stops after the silence", () => {
  const ev = run(new Vad({ silenceMs: 800 }), [[-60, 1000], [-30, 1500], [-60, 2000]]);
  assert.deepEqual(ev.map((e) => e[0]), ["start", "end"]);
  assert.equal(ev[0][1], 1120);              // 120 ms of speech to count as talking
  assert.equal(ev[1][1], 2500 + 800);        // 800 ms after the speech stopped
});

test("short pauses between words don't end it", () => {
  const ev = run(new Vad({ silenceMs: 800 }), [[-60, 500], [-30, 600], [-60, 500], [-30, 600], [-60, 1500]]);
  assert.deepEqual(ev.map((e) => e[0]), ["start", "end"]);
  assert.equal(ev[1][1], 500 + 600 + 500 + 600 + 800);
});

test("nobody answers: timeout", () => {
  const ev = run(new Vad({ waitMs: 5000 }), [[-60, 6000]]);
  assert.deepEqual(ev, [["timeout", 5000]]);
});

test("a click is not speech", () => {
  const ev = run(new Vad({ waitMs: 3000 }), [[-60, 1000], [-20, 60], [-60, 3000]]);
  assert.deepEqual(ev.map((e) => e[0]), ["timeout"]);
});

test("learns a noisy room's floor", () => {
  // A fan at -40 dB is not speech; talking 12+ dB over it is.
  const ev = run(new Vad(), [[-40, 1500], [-22, 1000], [-40, 1500]]);
  assert.deepEqual(ev.map((e) => e[0]), ["start", "end"]);
});

test("the speaker's fading tail at the start isn't taken for speech", () => {
  const ev = run(new Vad({ waitMs: 2000 }), [[-35, 100], [-60, 3000]]);
  assert.deepEqual(ev.map((e) => e[0]), ["timeout"]);
});

test("a long answer is cut at maxMs", () => {
  const ev = run(new Vad({ maxMs: 3000 }), [[-60, 500], [-30, 10000]]);
  assert.deepEqual(ev.map((e) => e[0]), ["start", "end"]);
});

test("frameDb", () => {
  assert.ok(Math.abs(frameDb(new Float32Array(480).fill(0.5)) - -6.02) < 0.01);
  assert.ok(Math.abs(frameDb(new Int16Array(480).fill(16384), 32768) - -6.02) < 0.01);
  assert.ok(frameDb(new Float32Array(480)) < -90);
});

test("endsWithQuestion", () => {
  assert.ok(endsWithQuestion("What can I do for you, partner?"));
  assert.ok(endsWithQuestion("You said \"Tuesday?\" "));
  assert.ok(endsWithQuestion("Shall we begin?)"));
  assert.ok(!endsWithQuestion("Shall I? Very well."));
  assert.ok(!endsWithQuestion("Done."));
  assert.ok(!endsWithQuestion(""));
});
