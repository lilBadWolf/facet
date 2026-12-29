import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ears } from "../web/ears.js";

// [[dB, frames], ...] rounds of a scene -> did it hear talking? tests/test_ears_clip.py runs them on the board's.
const scenes = JSON.parse(readFileSync(new URL("./ears.json", import.meta.url)));
for (const { what, frames, talking } of scenes) {
  test(`${talking ? "talking" : "not talking"}: ${what}`, () => {
    const e = new Ears();
    let heard = false;
    for (const [db, n] of frames) for (let i = 0; i < n; i++) heard = e.feed(db) || heard;
    assert.equal(heard, talking);
  });
}
