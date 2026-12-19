import { test } from "node:test";
import assert from "node:assert/strict";
import { nowLine, dateLine, timeLine, posixTZ } from "../web/clock.js";

test("POSIX TZ strings for common zones", () => {
  assert.equal(posixTZ("America/New_York", 2026), "<-05>5<-04>4,M3.2.0/2,M11.1.0/2");
  assert.equal(posixTZ("America/Los_Angeles", 2026), "<-08>8<-07>7,M3.2.0/2,M11.1.0/2");
  assert.equal(posixTZ("Europe/London", 2026), "<+00>0<+01>-1,M3.5.0/1,M10.5.0/2");
  assert.equal(posixTZ("Europe/Berlin", 2026), "<+01>-1<+02>-2,M3.5.0/2,M10.5.0/3");
  assert.equal(posixTZ("Australia/Sydney", 2026), "<+10>-10<+11>-11,M10.1.0/2,M4.1.0/3");
  assert.equal(posixTZ("America/Phoenix", 2026), "<-07>7");
  assert.equal(posixTZ("Asia/Kolkata", 2026), "<+0530>-5:30");
  assert.equal(posixTZ("UTC", 2026), "<+00>0");
});

test("the date line", () => {
  const d = new Date("2026-12-18T20:15:00Z");
  assert.equal(nowLine(d, "America/New_York"), "Today is Friday, December 18, 2026, and it's 3:15 PM.");
  assert.equal(dateLine(d, "America/New_York"), "Today is Friday, December 18, 2026.");
  assert.equal(timeLine(d, "America/New_York"), "It's 3:15 PM.");
});
