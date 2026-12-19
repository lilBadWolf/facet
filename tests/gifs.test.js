import { test } from "node:test";
import assert from "node:assert/strict";
import { gifSlot, gifIds } from "../web/gifs.js";

test("a GIF face shows the GIF for what it's doing, else its default", () => {
  const all = { default: ["d"], listening: ["l"], thinking: ["t"], speaking: ["s"], asleep: ["z"], happy: ["h"] };
  assert.equal(gifSlot("idle", "neutral", all), "default");
  assert.equal(gifSlot("listening", "happy", all), "listening", "states come before moods");
  assert.equal(gifSlot("looking", "neutral", all), "thinking");
  assert.equal(gifSlot("asleep", "happy", all), "asleep");
  assert.equal(gifSlot("speaking", "happy", all), "happy", "a mood while talking shows");
  assert.equal(gifSlot("speaking", "sad", all), "speaking", "no GIF for that mood: the talking one");
  assert.equal(gifSlot("idle", "happy", all), "happy");
  assert.equal(gifSlot("idle", "angry", all), "default");
  const few = { default: ["d"], happy: [] };
  assert.equal(gifSlot("listening", "neutral", few), "default");
  assert.equal(gifSlot("idle", "happy", few), "default", "an emptied slot is no slot");
});

test("every GIF a face uses, once", () => {
  assert.deepEqual(gifIds({ gifs: { default: ["a", "b"], happy: ["b", "c"] } }), ["a", "b", "c"]);
  assert.deepEqual(gifIds({}), []);
});
