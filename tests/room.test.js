import { test } from "node:test";
import assert from "node:assert/strict";
import { Room, chatHeard, chatPrompt, chatOk } from "../web/room.js";

const at = (rand = () => 0.9) => { const c = { t: 1e9 }; return [c, new Room({ now: () => c.t, rand })]; };
const MIN = 60000;

test("another one talking holds the floor, and a moment after", () => {
  const [c, r] = at();
  assert.equal(r.busy, false);
  r.hear({ client: "Pi", name: "Viktor", state: "speaking", text: "Hello." });
  assert.ok(r.busy && r.speaking && r.taken);
  assert.equal(r.words, "Hello.");
  r.hear({ client: "Pi", name: "Viktor", state: "idle", text: "Hello.", asked: "hi" });
  assert.ok(r.busy && !r.taken && !r.speaking);
  c.t += 1500;
  assert.equal(r.busy, false);
  assert.ok(r.spokeWithin(3000) && !r.spokeWithin(1000));
});

test("one that went away without a word doesn't hold it forever", () => {
  const [c, r] = at();
  r.hear({ client: "Pi", state: "speaking", music: true });
  c.t += 26000;
  assert.equal(r.busy, false);
  assert.equal(r.music, false);
});

test("the note says what was said, for a while", () => {
  const [c, r] = at();
  assert.equal(r.line(), "");
  r.note({ who: "Ada", text: "Mine.", me: true });
  assert.equal(r.line(), "");                          // only its own words: nothing heard
  r.hear({ client: "Pi", name: "Viktor", state: "idle", text: "Dogs are best.", asked: "cats or dogs?" });
  assert.match(r.line(), /Viktor, just now, answering "cats or dogs\?": "Dogs are best\."/);
  c.t += 5 * MIN;                                      // not news any more: only when it may be about that
  assert.equal(r.line("What's the weather?"), "");
  assert.match(r.line("Do you agree with him?"), /5 min ago/);
  assert.match(r.line("Is viktor right?"), /Dogs are best/);
  c.t += 11 * MIN;
  assert.equal(r.line("Is Viktor right?"), "");
});

test("it tells the others about changes, and keeps saying so while at it", () => {
  const [c, r] = at();
  const idle = { state: "idle", text: "", music: false, name: "Ada", open: true }, talk = { ...idle, state: "speaking", text: "Hi." };
  assert.ok(r.tell(idle));
  assert.equal(r.tell(idle), null);
  assert.ok(r.tell(talk));
  assert.equal(r.tell(talk), null);
  c.t += 10000;
  assert.ok(r.tell(talk));
  assert.ok(r.tell(idle));
  c.t += 60000;
  assert.equal(r.tell(idle), null);
  c.t += 60000;
  assert.ok(r.tell(idle));                             // one that restarted meanwhile hears it too
  r.setMates([{ client: "Pi", name: "Viktor" }]);      // someone new hears where it stands
  assert.ok(r.tell(idle));
  r.setMates(undefined);                               // an older tool server
  assert.deepEqual(r.mates, []);
});

test("small talk: with one who does, now and then, and not over music", () => {
  const [c, r] = at();
  r.setMates([{ client: "Pi", name: "Viktor" }]);
  c.t += 21 * MIN;
  assert.equal(r.partner(), null);                     // hasn't said it makes small talk
  r.hear({ client: "Pi", state: "idle", open: true });
  assert.equal(r.partner().name, "Viktor");
  r.chatAt = c.t - 5 * MIN;
  assert.equal(r.partner(), null);                     // too soon after the last
  r.chatAt = 0;
  r.hear({ client: "Pi", state: "idle", open: true, music: true });
  assert.equal(r.partner(), null);
  const [d, shy] = at(() => 0.2);
  shy.setMates([{ client: "Pi" }]); shy.hear({ client: "Pi", state: "idle", open: true }); d.t += 21 * MIN;
  assert.equal(shy.partner(), null);                   // an ordinary idle line this time
  assert.ok(shy.turns() >= 3 && shy.turns() <= 5);
});

test("a line of small talk is heard as it begins, and once it's said: one line, one answer", () => {
  const e = { client: "Pi", name: "Viktor", chat: "a1", turn: 1, turns: 3, text: "Legs or a face?" };
  let { chat, turn } = chatHeard(null, { ...e, state: "speaking" });
  assert.equal(turn, 2);
  assert.deepEqual(chat.to, { client: "Pi", name: "Viktor" });
  ({ chat, turn } = chatHeard(chat, { ...e, state: "idle" }));
  assert.equal(turn, 2);
  assert.deepEqual(chat.lines.map((l) => l.text), ["Legs or a face?"]);
  chat.lines.push({ me: true, text: "A face." });
  ({ chat, turn } = chatHeard(chat, { ...e, turn: 3, text: "Fair.", state: "idle" }));   // an older one: only once
  assert.equal(turn, 0);                               // that was the last
  assert.equal(chat.lines.length, 3);
  assert.equal(chatHeard(chat, { ...e, chat: "b2" }).chat.lines.length, 1);              // another round
});

test("the words asked for", () => {
  const first = chatPrompt({ to: "Viktor", room: "the Office", time: "It's Monday.", before: ["Old one."], rand: () => 0 });
  assert.match(first, /in the Office/); assert.match(first, /You start/); assert.match(first, /Old one\./);
  const last = chatPrompt({ to: "Viktor", time: "", lines: [{ who: "Viktor", text: "Hm." }, { me: true, text: "Ha." }], turn: 3, turns: 3 });
  assert.match(last, /Viktor: Hm\.\nYou: Ha\./); assert.match(last, /last line/);
  assert.ok(chatOk("Nice screen you have.", "Viktor"));
  assert.ok(!chatOk("", "Viktor") && !chatOk("Hi.\nViktor: hello", "Viktor") && !chatOk("x".repeat(500), "Viktor"));
});
