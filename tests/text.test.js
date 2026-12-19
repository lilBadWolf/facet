import { test } from "node:test";
import assert from "node:assert/strict";
import { SentenceChunker, extractTags, cleanForSpeech, matchPersonaSwitch, splitPersonaSwitch } from "../web/text.js";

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

test("delivery notes are never spoken", () => {
  assert.deepEqual(extractTags("[HAPPY, UPBEAT] Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: "happy" });
  assert.deepEqual(extractTags("(happy, upbeat) Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: null });
  assert.deepEqual(extractTags("HAPPY, UPBEAT: Oh, I love the hat!", EXPR), { text: "Oh, I love the hat!", expr: null });
  assert.deepEqual(extractTags("It's a hat (a nice one).", EXPR), { text: "It's a hat (a nice one).", expr: null });
});
