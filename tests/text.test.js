import { test } from "node:test";
import assert from "node:assert/strict";
import { SentenceChunker, stripThinking, extractTags, cleanForSpeech, matchPersonaSwitch, splitPersonaSwitch } from "../web/text.js";

const EXPR = ["neutral", "happy", "angry", "smug", "thinking", "surprised", "sad", "wink"];
const feedAll = (deltas) => {
  const c = new SentenceChunker(EXPR);
  const out = deltas.flatMap((d) => c.feed(d));
  return [...out, ...c.flush()];
};

test("first sentence is released eagerly, later short ones are merged", () => {
  const c = new SentenceChunker(EXPR);
  assert.deepEqual(c.feed("Hm. "), [{ text: "Hm.", expr: null }]);
  assert.deepEqual(c.feed("Yes. "), []);                    // too short after the first
  const rest = [...c.feed("I suppose that is a reasonable request after all. "), ...c.flush()];
  assert.equal(rest.length, 1);
  assert.match(rest[0].text, /^Yes\. I suppose/);
});

test("streams split mid-word still produce whole sentences", () => {
  const segs = feedAll(["Wel", "l, part", "ner. That there is the fines", "t hat in the Mojave! Heh."]);
  assert.deepEqual(segs.map((s) => s.text), ["Well, partner.", "That there is the finest hat in the Mojave!", "Heh."]);
});

test("does not split on Mr. or decimals", () => {
  const segs = feedAll(["Mr. Hale owns 3.5 percent of nothing at all, my friend. Good day."]);
  assert.equal(segs[0].text, "Mr. Hale owns 3.5 percent of nothing at all, my friend.");
});

test("expression tags are extracted and stripped", () => {
  const segs = feedAll(["[smug] Of course I knew that. [angry] Now leave."]);
  assert.deepEqual(segs, [{ text: "Of course I knew that.", expr: "smug" }, { text: "Now leave.", expr: "angry" }]);
  assert.deepEqual(extractTags("[laughs] [happy] hi", EXPR), { text: "hi", expr: "happy" });
});

test("think blocks are dropped even when the tags are split across deltas", () => {
  const segs = feedAll(["<thi", "nk>planning the answer.</th", "ink>Hello there, my friend."]);
  assert.deepEqual(segs.map((s) => s.text), ["Hello there, my friend."]);
});

// firmware/main/text.c answers these the same way.
test("thinking with another tag, or a broken one, is dropped too, however it's cut up", () => {
  const cases = [
    ["<thinking>The user wants a joke. Let me think.</thinking>Hello there, my friend.", "Hello there, my friend."],
    ["<Thought>Hm. Well.</thought> Hello there.", "Hello there."],
    ["<thinking The user wants two sentences. I should be brief.</thinking> Hello there.", "Hello there."],
    ["<thinking> The user wants two. I'm Viktor. It never ends.", ""],
    ["Hello there.</think> I'm fine.", "Hello there. I'm fine."],
    ["Two < three, and <b>bold</b> is <thin> ice.", "Two < three, and <bbold</b is <thin ice."],
    ["Hello there. <thinking", "Hello there."],
  ];
  for (const [raw, want] of cases) for (const n of [1, 2, 5, 9, 500]) {
    const parts = []; for (let i = 0; i < raw.length; i += n) parts.push(raw.slice(i, i + n));
    assert.equal(feedAll(parts).map((s) => s.text).join(" "), want, `${raw} in ${n}s`);
  }
  assert.equal(stripThinking("Hi. <thinking>x</thinking> Bye."), "Hi.  Bye.");
});

test("thinking that never ended doesn't swallow what follows a tool lookup", () => {
  const c = new SentenceChunker(EXPR);
  assert.deepEqual([...c.feed("<thinking>I'll look it up."), ...c.flush()], []);
  assert.deepEqual([...c.feed("It's sunny."), ...c.flush()].map((s) => s.text), ["It's sunny."]);
});

test("markdown and emoji are removed for speech", () => {
  assert.equal(cleanForSpeech("**Bold** _move_ 🤖 `code`"), "Bold move code");
});

test("persona switching by voice", () => {
  const personas = [
    { id: "hale", name: "Dr. Hale", aliases: ["hale", "doctor hale"] },
    { id: "zoe", name: "Zoe", aliases: ["zoey", "zo"] },
    { id: "nightowl", name: "Night Owl", aliases: ["night owl"] },
  ];
  assert.equal(matchPersonaSwitch("Switch to Zoe.", personas)?.id, "zoe");
  assert.equal(matchPersonaSwitch("let me talk to doctor hale please", personas)?.id, "hale");
  assert.equal(matchPersonaSwitch("Put Night Owl on", personas)?.id, "nightowl");
  assert.equal(matchPersonaSwitch("Put zoey on now", personas)?.id, "zoe");
  assert.equal(matchPersonaSwitch("I want a sandwich", personas), null);
  assert.equal(matchPersonaSwitch("What do you think of Zoe?", personas), null);
});

test("persona switch mid-utterance keeps the order", () => {
  const personas = [
    { id: "hale", name: "Dr. Hale", aliases: ["hale", "doctor hale"] },
    { id: "zoe", name: "Zoey", aliases: ["zoe", "zo"] },
    { id: "nightowl", name: "Night Owl", aliases: ["night owl"] },
  ];
  const split = (t) => {
    const r = splitPersonaSwitch(t, personas);
    return r && [r.before, r.persona.id, r.after];
  };
  // question, then switch: answer first
  assert.deepEqual(split("Hey Hale, what time is it? Also, switch to Zoe."), ["Hey Hale, what time is it?", "zoe", ""]);
  assert.deepEqual(split("What's the weather like and then switch to Night Owl"), ["What's the weather like", "nightowl", ""]);
  // switch, then question: switch first
  assert.deepEqual(split("Switch to Zoe, what time is it?"), ["", "zoe", "what time is it?"]);
  assert.deepEqual(split("Let me talk to Doctor Hale. Who runs this city?"), ["", "hale", "Who runs this city?"]);
  assert.deepEqual(split("put zo on and tell me a joke"), ["", "zoe", "tell me a joke"]);
  // both sides
  assert.deepEqual(split("Thanks. Switch to Night Owl please. How are you?"), ["Thanks.", "nightowl", "How are you?"]);
  // plain switches
  assert.deepEqual(split("Switch to Zoe."), ["", "zoe", ""]);
  assert.deepEqual(split("okay, switch to zoey now"), ["", "zoe", ""]);
  // not switches
  assert.equal(split("Can you talk to Zoe about hats?"), null);
  assert.equal(split("Put Zoella on the list"), null);
  assert.equal(split("I want a sandwich"), null);
});


test("sleep by voice: the whole utterance is the command", async () => {
  const { isSleepCommand } = await import("../web/text.js");
  const personas = [{ id: "atlas", name: "Atlas" }, { id: "zoe", name: "Zoe" }, { id: "juniper", name: "Juniper" }];
  for (const said of ["Go to sleep.", "Sleep now!", "go to sleep now please", "Okay, go to sleep.", "Sleep now, Zoe.",
    "Atlas, go to sleep", "Hey Facet, go to sleep.", "Juniper, sleep now", "Please go to sleep"])
    assert.equal(isSleepCommand(said, personas), true, said);
  for (const said of ["I couldn't go to sleep last night", "Goodnight, Zoe", "sleep", "Don't go to sleep",
    "go to sleep and tell me a story", "", "time for bed", "Zoe"])
    assert.equal(isSleepCommand(said, personas), false, said);
});

test("told its room: only when a room is named", async () => {
  const { toldRoom } = await import("../web/text.js");
  const cases = { "You're in the kitchen now.": "Kitchen", "you are in the living room": "Living Room", "We're in the den, turn on the lights": "Den",
    "Okay Facet, you\u2019re in Sam's room now": "Sam's Room", "Hey, now you're back in the office!": "Office", "Ada, we are now in the laundry room please": "Laundry Room",
    "You're in the Bat Cave": "Bat Cave", "What time is it? You're in the garage.": "Garage", "we're on the porch": "Porch" };
  for (const [said, room] of Object.entries(cases)) assert.equal(toldRoom(said, ["Office", "Bat Cave"]), room, said);
  for (const said of ["You're in the way", "You're in the dark", "You're in the kitchen?", "Are you in the kitchen?", "we were in the kitchen",
    "Were in the kitchen", "You're in the wrong room", "you're in the same room", "If you're in the kitchen, say so", "You're in a good room",
    "I'm in the kitchen", "you're in room", "You're in the middle of the kitchen", "The kitchen", "", "You're in trouble", "You're not in the kitchen"])
    assert.equal(toldRoom(said, ["Office", "Bat Cave"]), "", said);
});

test("delivery notes are never spoken", () => {
  assert.deepEqual(extractTags("[HAPPY, UPBEAT] Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: "happy" });
  assert.deepEqual(extractTags("(happy, upbeat) Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: null });
  assert.deepEqual(extractTags("HAPPY, UPBEAT: Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: null });
  assert.deepEqual(extractTags("It's a hat (a nice one).", EXPR), { text: "It's a hat (a nice one).", expr: null });
});
