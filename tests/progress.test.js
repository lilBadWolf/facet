import test from "node:test";
import assert from "node:assert/strict";
import { progressReporter } from "../web/device.js";

test("send progress: posted when the whole percent changes, with how far it may creep", async () => {
  const bodies = [];
  const tell = progressReporter("", async (b) => { bodies.push(b); return { ok: true }; });
  await tell(0, 0.1);
  await tell(0.004, 0.1);          // still 0%: not posted again
  await tell(0.25, 0.3);
  await tell(1);
  await tell.end();
  assert.deepEqual(bodies, ["0 10", "25 30", "100 100", "-1"]);
});

test("send progress: a device without the endpoint stops being told, and never fails the send", async () => {
  let calls = 0;
  const tell = progressReporter("", async () => { calls++; return { ok: false, status: 404 }; });
  await tell(0.1); await tell(0.5); await tell.end();
  assert.equal(calls, 1);
  const down = progressReporter("", async () => { throw new Error("timeout"); });
  await down(0.2);                  // resolves
});
