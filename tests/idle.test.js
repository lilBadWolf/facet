import { test } from "node:test";
import assert from "node:assert/strict";
import { IdleTimer, inQuietHours, pickLine, idleConfig, IDLE_DEFAULTS } from "../web/idle.js";

const MIN = 60000;
const at = (h, m = 0) => new Date(2026, 11, 17, h, m);
const noQuiet = idleConfig({}, { quiet_hours: { enabled: false } });

test("a line comes after a gap between min and max", () => {
  const t = new IdleTimer(noQuiet, 0, () => 0.5);      // 5 + 0.5 * 10 = 10 minutes
  assert.equal(t.due(9 * MIN), false);
  assert.equal(t.due(10 * MIN), true);
});

test("not soon after a conversation", () => {
  const t = new IdleTimer(noQuiet, 0, () => 0);        // gap: 5 minutes
  t.activity(4 * MIN);
  assert.equal(t.due(6 * MIN), false);                 // only 2 minutes after talking
  assert.equal(t.due(7 * MIN), true);                  // 3 minutes after
});

test("after a line, the next gap starts over", () => {
  const t = new IdleTimer(noQuiet, 0, () => 0);
  assert.equal(t.due(5 * MIN), true);
  t.line(5 * MIN);
  assert.equal(t.due(9 * MIN), false);
  assert.equal(t.due(10 * MIN), true);
});

test("turned off: never", () => {
  const t = new IdleTimer(idleConfig({}, { enabled: false }), 0, () => 0);
  assert.equal(t.due(600 * MIN), false);
});

test("quiet hours, across midnight and not", () => {
  const night = { enabled: true, start: "22:00", end: "08:00" };
  assert.ok(inQuietHours(night, at(23)));
  assert.ok(inQuietHours(night, at(3)));
  assert.ok(!inQuietHours(night, at(8)));
  assert.ok(!inQuietHours(night, at(12)));
  assert.ok(inQuietHours(night, at(22)));
  const lunch = { enabled: true, start: "12:00", end: "13:30" };
  assert.ok(inQuietHours(lunch, at(13, 15)));
  assert.ok(!inQuietHours(lunch, at(13, 30)));
  assert.ok(!inQuietHours({ ...night, enabled: false }, at(23)));
});

test("quiet hours hold a due line back", () => {
  const t = new IdleTimer(idleConfig(), 0, () => 0);
  assert.equal(t.due(10 * MIN, at(23)), false);
  assert.equal(t.due(10 * MIN, at(9)), true);
});

test("the app's choices go over the pack's", () => {
  const c = idleConfig({ min_minutes: 2, quiet_hours: { start: "21:00" } }, { quiet_hours: { enabled: false } });
  assert.equal(c.min_minutes, 2);
  assert.equal(c.max_minutes, IDLE_DEFAULTS.max_minutes);
  assert.deepEqual(c.quiet_hours, { enabled: false, start: "21:00", end: "08:00" });
});

test("pickLine never repeats the last line", () => {
  const lines = ["a", "b"];
  for (const r of [0, 0.4, 0.99]) assert.equal(pickLine(lines, "a", () => r), "b");
  assert.equal(pickLine(["only"], "only"), "only");
  assert.equal(pickLine([], null), null);
  assert.equal(pickLine(["  ", ""], null), null);
});

test("quiet hours: bedtime instead of a line, when one would be due", () => {
  const cfg = idleConfig({}, { quiet_hours: { enabled: true, start: "22:00", end: "08:00" } });
  const t = new IdleTimer(cfg, 0, () => 0);              // gap: 5 minutes, 2.5 in quiet hours
  assert.equal(t.bedtime(2 * MIN, at(23)), false);      // not due yet
  assert.equal(t.bedtime(2.5 * MIN, at(23)), true);
  assert.equal(t.due(2.5 * MIN, at(23)), false);        // and no line
  assert.equal(t.bedtime(5 * MIN, at(12)), false);      // daytime: a line instead, after the whole gap
  assert.equal(t.due(4 * MIN, at(12)), false);
  assert.equal(t.due(5 * MIN, at(12)), true);
  t.activity(5 * MIN);                                   // woken and talked to: half of after_talk (1.5 min)
  assert.equal(t.bedtime(6 * MIN, at(23)), false);
  assert.equal(t.bedtime(6.5 * MIN, at(23)), true);
  const off = new IdleTimer(idleConfig({}, { quiet_hours: { enabled: false } }), 0, () => 0);
  assert.equal(off.bedtime(600 * MIN, at(23)), false);  // quiet hours off: never
  const noIdle = new IdleTimer(idleConfig({}, { enabled: false }), 0, () => 0);
  assert.equal(noIdle.bedtime(600 * MIN, at(23)), false);
});
