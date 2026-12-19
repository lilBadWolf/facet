import { test } from "node:test";
import assert from "node:assert/strict";
import { readyFile, deviceReadyLines } from "../web/device.js";

// The same names firmware/main/ready.c gives (checked against the C function compiled on a PC).
test("ready-made line files are named as the device names them", () => {
  assert.equal(readyFile("atlas", "Hello. I am Atlas."), "sd/speech/9b771ac2.pcm");
  assert.equal(readyFile("juniper", "  Well, hey there, sugar! \u263a "), "sd/speech/e3303d0b.pcm");
  assert.notEqual(readyFile("atlas", "Hi."), readyFile("zoe", "Hi."));   // per persona: per voice
  assert.match(readyFile("x", "y"), /^sd\/speech\/[0-9a-f]{8}\.pcm$/);    // 8.3, for FAT
});

test("the device gets the greeting, idle and lookup lines, once each", () => {
  const p = { greeting: " Hello. ", idle_lines: ["Hm.", "Hello.", "", "Still here."], lookup_lines: ["One moment."] };
  assert.deepEqual(deviceReadyLines(p, ["Let me check."]), ["Hello.", "Hm.", "Still here.", "One moment."]);
  assert.deepEqual(deviceReadyLines({ greeting: "Hi." }, ["Let me check."]), ["Hi.", "Let me check."]);   // the pack's
  assert.deepEqual(deviceReadyLines({ greeting: "" }), []);
});
