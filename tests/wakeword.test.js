import { test } from "node:test";
import assert from "node:assert/strict";
import { Resampler, afterName, saysName, wakeSettings } from "../web/wakeword.js";
import { Vad, FRAME_MS } from "../web/vad.js";

test("48 kHz blocks come out as 100 ms pieces at 16 kHz, in time", () => {
  for (const rate of [48000, 44100]) {
    const r = new Resampler(rate), out = [];
    const tone = Float32Array.from({ length: rate }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / rate));
    for (let i = 0; i < rate; i += 128) r.push(tone.subarray(i, i + 128), (p) => out.push(...p));
    assert.ok(out.length >= 14400 && out.length <= 16000, `${rate}: ${out.length}`);
    let ups = 0;
    for (let i = 1; i < out.length; i++) if (out[i - 1] < 0 && out[i] >= 0) ups++;
    assert.ok(Math.abs(ups / (out.length / 16000) - 440) < 5, `${rate}: ${ups}`);
    assert.ok(Math.max(...out) > 15000 && Math.max(...out) < 16800);
  }
});

test("the persona's own mention of its name isn't a call", () => {
  assert.ok(saysName("Hello, Viktor here.", "viktor"));
  assert.ok(saysName("They call me MISTER House!", "mister house"));
  assert.ok(!saysName("Victory is ours.", "victor"));
  assert.ok(!saysName("", "viktor"));
  assert.ok(!saysName("anything", ""));
});

test("what follows the name is the question; the name alone leaves nothing", () => {
  const v = ["viktor", "Viktor"], h = ["mister house", "Mr. House"];
  assert.equal(afterName("Hey Viktor, what time is it?", v), "what time is it?");
  assert.equal(afterName("tor, what color is grass?", v), "what color is grass?");
  assert.equal(afterName("What color is grass?", v), "What color is grass?");
  assert.equal(afterName("Hey, Mr. House. Turn on the house lights.", h), "Turn on the house lights.");
  assert.equal(afterName("House, who are you?", h), "who are you?");
  assert.equal(afterName("Stop.", v), "Stop.");
  assert.equal(afterName("Okay Victor, what color is grass?", v), "what color is grass?");
  for (const t of ["Hey Viktor.", "Hey, Victor.", "Viktor!", "tor.", "Yeah.", "", "Hey Viktor. Um."]) assert.equal(afterName(t, v), "", t);
  assert.equal(afterName("Hey Mister House.", h), "");
});

test("off until it's turned on; asleep counts unless it's turned off", () => {
  const store = (v) => ({ getItem: () => v });
  assert.deepEqual(wakeSettings(store(null)), { enabled: false, asleep: true });
  assert.deepEqual(wakeSettings(store("not json")), { enabled: false, asleep: true });
  assert.deepEqual(wakeSettings(store('{"enabled":true,"asleep":false}')), { enabled: true, asleep: false });
});

test("music well below your voice doesn't keep it listening; a softer word does", () => {
  const run = (drop, after) => {
    const v = new Vad({ silenceMs: 550, floor: -90, drop });
    for (let t = 0; t < 6000; t += FRAME_MS) if (v.feed(t < 1500 ? -22 : after) === "end") return t;
    return null;
  };
  assert.equal(run(undefined, -50), null);
  assert.ok(run(25, -50) < 2100);
  assert.equal(run(25, -42), null);
});

test("after a name, talking from the first frame is heard as speech", () => {
  const v = new Vad({ silenceMs: 800, floor: -60 }), ev = [];
  for (let t = 0; t < 2500; t += FRAME_MS) { const e = v.feed(t < 1000 ? -30 : -60); if (e) ev.push([e, t]); }
  assert.deepEqual(ev.map((e) => e[0]), ["start", "end"]);
  assert.ok(ev[0][1] <= 120);
});
