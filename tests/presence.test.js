import { test } from "node:test";
import assert from "node:assert/strict";
import { Presence, arrivalText, span } from "../web/presence.js";

const T0 = 1_000_000;

test("steady movement means someone came in; a flicker doesn't", () => {
  const p = new Presence();
  assert.equal(p.frame(true, T0), null, "one frame of movement is a flicker");
  assert.equal(p.frame(false, T0 + 250), null);
  assert.equal(p.frame(true, T0 + 500), null);
  assert.equal(p.frame(true, T0 + 750), null);
  assert.deepEqual(p.frame(true, T0 + 1000), { type: "arrive" });
  assert.ok(p.here);
});

test("a face says who, once per stay, and welcome back after they've been away", () => {
  const p = new Presence();
  for (let i = 0; i < 5; i++) p.frame(true, T0 + i * 250);
  assert.deepEqual(p.faces(["Sam"], 0, T0 + 2000), { type: "arrive", people: ["Sam"], strangers: 0, alone: true, back: {} });
  assert.equal(p.faces(["Sam"], 0, T0 + 90000), null, "already greeted");
  assert.equal(p.note(T0 + 40 * 60000), "In the room with you: Sam (for 40 minutes). Nobody else is in view now, even if you saw them earlier.");
  const gone = p.frame(false, T0 + 90000 + 3 * 60000 + 1);
  assert.equal(gone.type, "leave");
  assert.deepEqual(gone.people, ["Sam"]);
  // Two hours later: back.
  const back = p.faces(["Sam"], 0, T0 + 2 * 3600000);
  assert.equal(back.people[0], "Sam");
  assert.ok(back.back.Sam > 3600000);
  assert.match(arrivalText(back), /Sam \(back after 2 hours\) just came into the room/);
});

test("sitting still: faces keep them here; nothing at all for a few minutes and they've left", () => {
  const p = new Presence();
  p.faces(["Sam"], 0, T0);
  let t = T0;
  for (let k = 0; k < 10; k++) {          // 15 minutes of no movement, a look every 90 s sees them
    for (let i = 0; i < 360; i++) { t += 250; const e = p.frame(false, t); assert.notEqual(e?.type, "leave"); if (e?.type === "look") p.faces(["Sam"], 0, t); }
  }
  assert.ok(p.here);
  let left = null;
  for (let i = 0; i < 800 && !left; i++) { t += 250; const e = p.frame(false, t); if (e?.type === "leave") left = e; }
  assert.ok(left, "no faces and no movement: gone");
  assert.ok(t - T0 > 16 * 60000, "3 minutes after the last face, not sooner");
});

test("someone new is greeted, and asked who they are only when nobody else is there", () => {
  const p = new Presence();
  p.faces(["Sam"], 0, T0);
  const e = p.faces(["Sam"], 1, T0 + 5000);
  assert.deepEqual(e, { type: "arrive", people: [], strangers: 1, alone: false, back: {} });
  assert.match(arrivalText(e), /Someone you don't recognize just came in; don't ask who they are/);
  const one = new Presence().faces([], 1, T0);
  assert.equal(one.alone, true);
  assert.match(arrivalText(one), /Someone you don't recognize just came in; you may ask who they are/);
  assert.equal(new Presence().faces([], 2, T0).alone, false);
  assert.equal(p.note(T0 + 6000), "In the room with you: Sam, someone you don't know (for a moment). Nobody else is in view now, even if you saw them earlier. Don't ask who anyone is: new faces are kept on the People page, to be named later.");
  assert.equal(span(90 * 60000), "2 hours");
});

test("whoever isn't in the latest picture isn't here", () => {
  const p = new Presence();
  p.faces(["Sam", "Ana", "Bo"], 0, T0);
  assert.equal(p.faces([], 0, T0 + 60000, true), null, "a face nobody can place: probably one of them");
  assert.deepEqual(p.inView, ["Sam", "Ana", "Bo"]);
  assert.equal(p.faces(["Sam"], 0, T0 + 90000), null, "Sam isn't greeted again");
  assert.deepEqual(p.inView, ["Sam"]);
  assert.match(p.note(T0 + 90000), /^In the room with you: Sam \(/);
  assert.equal(p.faces(["Sam", "Ana"], 0, T0 + 180000), null, "Ana was only out of view: no new welcome");
  assert.deepEqual(p.inView, ["Sam", "Ana"]);
  assert.equal(p.faces([], 0, T0 + 270000), null);
  assert.deepEqual(p.inView, [], "an empty picture: nobody");
  assert.match(p.note(T0 + 270000), /^Nobody is in view/);
  assert.equal(p.faces(["Sam"], 0, T0 + 360000), null, "back from looking away: no new welcome");
});

test("a stay that never ended (movement all night): the morning's first face is greeted", () => {
  const p = new Presence();
  p.faces(["Sam"], 0, T0);                                   // last night
  assert.equal(p.faces(["Sam"], 0, T0 + 20 * 60000), null, "seen again soon: same visit");
  const e = p.faces(["Sam"], 0, T0 + 20 * 60000 + 9 * 3600000);   // next morning, same stay
  assert.equal(e?.type, "arrive");
  assert.deepEqual(e.people, ["Sam"]);
  assert.ok(e.back.Sam >= 9 * 3600000);
  assert.match(arrivalText(e), /Sam \(back after 9 hours\)/);
});

test("someone comes in after the others left: told who has gone, and that they're alone", () => {
  const p = new Presence();
  p.faces(["Ana", "Bo"], 0, T0);
  const e = p.faces(["Sam"], 0, T0 + 5 * 60000);               // the same stay: movement never stopped
  assert.deepEqual(e.gone, ["Ana", "Bo"]);
  assert.match(arrivalText(e), /^\[Not said aloud: Sam just came into the room\. They're the only one here now: whoever you talked with earlier has left\. Ana and Bo were here earlier but not any more/);
  assert.match(p.note(T0 + 5 * 60000), /with you: Sam .*Ana and Bo were here earlier but not any more/);
  p.leave(T0 + 10 * 60000);
  assert.deepEqual(p.faces(["Bo"], 0, T0 + 20 * 60000).gone, ["Ana", "Sam"], "after an empty room too");
  assert.equal(p.faces(["Bo", "Ana", "Sam"], 0, T0 + 21 * 60000).gone, undefined, "all back");
  p.leave(T0 + 30 * 60000);
  assert.equal(p.faces(["Bo"], 0, T0 + 4 * 3600000).gone, undefined, "hours ago: not worth saying");
});

test("a greeting isn't told that whoever spoke last is speaking now", async () => {
  const { Brain } = await import("../web/brain.js");
  for (const say of [(b) => b.notice("[Sam came in]"), (b) => b.relay("Ada", "Dinner")]) {
    let speaker = "unset";
    const b = { speaker: "Ana", abort() {}, fail(e) { throw e; }, async answer() { speaker = this.speaker; } };
    b.notice = Brain.prototype.notice; b.relay = Brain.prototype.relay;
    await say(b);
    assert.equal(speaker, null);
  }
});
