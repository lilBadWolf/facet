// A Facet listening and speaking through an EyeBot (web/eyebot.js). CASES is also run against the
// board's C version (firmware/main/text.c called_by) by tests/called.c.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EyeBotLink, audioUrl, calledBy, eyebotSettings, setEyebot } from "../web/eyebot.js";
import CASES from "./called.json" with { type: "json" };

test("only what's said to it counts", () => {
  for (const [names, text, want] of CASES) assert.equal(calledBy(text, names), want, `${names}: ${text}`);
});

const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
test("settings: a change keeps the rest, and the PIN stays with its EyeBot", () => {
  const s = store();
  assert.equal(eyebotSettings(s), null);
  setEyebot({ name: "ED-E", url: "http://a.local", pin: "1234", listen: true }, s);
  assert.deepEqual(eyebotSettings(s), { name: "ED-E", url: "http://a.local", pin: "1234", listen: true, speak: "heard" });
  assert.equal(setEyebot({ speak: "always" }, s).pin, "1234");
  assert.equal(setEyebot({ name: "Rex", url: "http://b.local", listen: true }, s).pin, "");
  assert.equal(setEyebot(null, s), null);
});

class Fake {
  constructor(url) { this.url = url; this.sent = []; Fake.last = this; }
  send(d) { this.sent.push(d); }
  close() { this.onclose?.(); }
}
const link = (more = {}) => {
  const got = { heard: [], starts: [], t: 100 };
  const l = new EyeBotLink({ name: () => "Desk", onHeard: (h) => got.heard.push(h), onStart: (b) => got.starts.push(b), Socket: Fake, now: () => got.t, ...more });
  l.use({ name: "ED-E", url: "http://ed-e.local", pin: "1234", listen: true, speak: "heard" });
  Fake.last.onopen();
  Fake.last.onmessage({ data: '{"name":"ED-E","room":"Office","listen":true,"main":true}' });
  return { l, got, ws: Fake.last };
};

test("it says who it is, with the PIN, and collects what's heard", () => {
  assert.equal(audioUrl("http://ed-e.local"), "ws://ed-e.local:81/audio");
  const { l, got, ws } = link();
  assert.deepEqual(JSON.parse(ws.sent[0]), { name: "Desk", listen: true, pin: "1234" });
  assert.ok(l.connected);
  ws.onmessage({ data: '{"heard":"start","button":true}' });
  for (let i = 0; i < 20; i++) ws.onmessage({ data: new Int16Array(480).fill(i).buffer });
  ws.onmessage({ data: '{"heard":"end"}' });
  assert.equal(got.heard.length, 1);
  assert.equal(got.heard[0].pcm.length, 9600);
  assert.equal(got.heard[0].pcm[9599], 19);
  assert.ok(got.heard[0].button && got.heard[0].main);
  ws.onmessage({ data: '{"heard":"start","button":false}' });
  ws.onmessage({ data: new Int16Array(9600).buffer });
  ws.onmessage({ data: '{"heard":"drop"}' });
  assert.equal(got.heard.length, 1, "a dropped one isn't passed on");
  l.use(null);
});

test("a voice goes out about as fast as it plays, and is cut off at once", () => {
  const { l, got, ws } = link();
  ws.sent = [];
  l.say(new Int16Array(24000 * 5));
  const secs = () => ws.sent.filter((d) => typeof d !== "string").reduce((n, d) => n + d.byteLength / 48000, 0);
  assert.ok(secs() >= 1.2 && secs() < 1.6, `${secs()} s ahead`);
  got.t += 1; l.pump();
  assert.ok(secs() >= 2.1 && secs() < 2.6);
  l.quiet();
  assert.equal(ws.sent.at(-1), '{"hush":true}');
  const n = ws.sent.length;
  got.t += 5; l.pump(); l.quiet();
  assert.equal(ws.sent.length, n, "nothing more, and no second hush");
  l.use(null);
});

test("the state says why it can't listen", () => {
  const { l, ws } = link();
  ws.onmessage({ data: '{"name":"ED-E","room":"","listen":false,"why":"pin"}' });
  assert.equal(l.why, "pin");
  l.use(null);
  assert.equal(l.state, "off");
});

test("the Devices page lists EyeBots with sound, and says what stands in the way", async () => {
  const { soundEyebots, eyebotTrouble, steadyUrl } = await import("../web/eyebotpick.js");
  const all = [{ kind: "face", name: "Desk" }, { kind: "camera", name: "8008", caps: ["camera"], url: "http://1.1.1.1:80" },
    { kind: "camera", name: "ED-E", room: "Office", caps: ["camera", "speaker", "mic"], url: "http://1.1.1.2:80" }];
  const facets = async () => ({ ok: true, json: async () => all });
  assert.deepEqual(await soundEyebots("http://t", null, facets), [{ name: "ED-E", room: "Office", url: "http://1.1.1.2" }]);
  assert.equal((await soundEyebots("http://t", { name: "Rex", url: "http://rex.local" }, facets))[1].away, true);
  assert.equal((await soundEyebots("http://t", { name: "ED-E", url: "http://ed-e.local" }, facets)).length, 1);
  assert.deepEqual(await soundEyebots("", null, async () => { throw new Error("no"); }), []);
  const bot = (listen) => async (u, o) => o?.method ? { status: o.headers["X-Facet-Pin"] === "1234" ? 200 : 401 } : { json: async () => ({ pin: true, sound: { listen } }) };
  const ask = { url: "http://x", listen: true };
  assert.equal(await eyebotTrouble({ ...ask, pin: "" }, bot(true)), "pin");
  assert.equal(await eyebotTrouble({ ...ask, pin: "9999" }, bot(true)), "pin");
  assert.equal(await eyebotTrouble({ ...ask, pin: "1234" }, bot(true)), "");
  assert.equal(await eyebotTrouble({ ...ask, pin: "1234" }, bot(false)), "off");
  assert.equal(await eyebotTrouble({ ...ask, pin: undefined }, bot(true)), "", "a board says itself whether its PIN is right");
  assert.equal(await eyebotTrouble({ ...ask, listen: false, pin: "" }, bot(false)), "");
  assert.equal(await eyebotTrouble(ask, async () => { throw new Error("no"); }), "away");
  const named = (ok) => async (u) => { if (u.includes(".local") && !ok) throw new Error("no"); return { json: async () => ({ host: "ed-e", name: "ED-E" }) }; };
  assert.equal(await steadyUrl("http://1.1.1.2", named(true)), "http://ed-e.local");
  assert.equal(await steadyUrl("http://1.1.1.2", named(false)), "http://1.1.1.2");
});
