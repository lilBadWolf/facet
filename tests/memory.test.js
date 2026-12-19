import { test } from "node:test";
import assert from "node:assert/strict";
import { worthChecking, parseFacts, extractMessages, recalledFacts, AUTO_SAVE_NOTE } from "../web/memory.js";
import { Brain } from "../web/brain.js";

test("only turns about the user are worth a check", () => {
  for (const t of ["my sister is vegan", "I hate cilantro", "remember the wifi is on the fridge", "we're off to Lisbon", "I'm a nurse"])
    assert.ok(worthChecking(t), t);
  for (const t of ["what time is it?", "what's the capital of Peru", "tell a joke", ""])
    assert.ok(!worthChecking(t), t);
});

test("facts come out of the model's JSON, junk doesn't", () => {
  assert.deepEqual(parseFacts('{"facts": ["The user hates cilantro."]}'), ["The user hates cilantro."]);
  assert.deepEqual(parseFacts('Sure! ```json\n{"facts": ["The user  is a nurse."]}\n```'), ["The user is a nurse."]);
  assert.deepEqual(parseFacts('{"facts": []}'), []);
  assert.deepEqual(parseFacts("nothing here"), []);
  assert.deepEqual(parseFacts('{"facts": "The user x"}'), []);
  assert.deepEqual(parseFacts('{"facts": [42, "hi", "Paris is in France.", "The user hates cilantro.", "the user hates cilantro."]}'),
    ["The user hates cilantro."], "not about the user, too short, or twice");
});

test("the model sees today's date and what's already known", () => {
  const [sys, user] = extractMessages("my sister is vegan", "Noted.", ["The user's sister is named Dana."], "Today is Friday, December 18, 2026.");
  assert.match(sys.content, /Today is Friday, December 18, 2026\./);
  assert.match(sys.content, /Already known:\n- The user's sister is named Dana\./);
  assert.equal(user.content, "User: my sister is vegan\nAssistant: Noted.");
  assert.match(extractMessages("x", "y", [], "")[0].content, /Already known:\n\(nothing yet\)/);
});

test("recall lines become facts", () => {
  assert.deepEqual(recalledFacts("#3: The user hates cilantro.\n#1: The user is a nurse."), ["The user hates cilantro.", "The user is a nurse."]);
  assert.deepEqual(recalledFacts("Nothing is in long-term memory yet."), []);
});

// ---- through the brain, with a fake model server and a fake tool server ----------------------
function sse(events) {
  return new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""));
}

function makeBrain(memory = {}) {
  const pack = {
    personas: [{ id: "facet", name: "Facet", system_prompt: "You are Facet." }],
    settings: {
      default_persona: "facet", expressions: ["neutral"], style_rules: "Speak.",
      llm: { api: "chat", model: "qwen4", max_tokens: 50, history_turns: 12 },
      tts: {}, stt: {}, tools: { url: "x", max_rounds: 3 }, memory,
    },
  };
  const brain = new Brain(pack, { servers: [{ url: "http://mac/v1" }], routes: {} });
  brain.servers.state.set("http://mac/v1", { ok: true, models: [{ id: "qwen4", kind: "chat" }] });
  brain.servers.checked = true;
  brain.synth = async () => new Int16Array(4);
  brain.tools = async () => [{ type: "function", function: { name: "memory_recall", parameters: {} } }];
  brain.toolNames = new Set(["memory_recall", "memory_remember", "memory_forget"]);
  const calls = [];
  brain.mcp = {
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "memory_recall") return args.query ? "#1: The user's sister is named Dana." : "Nothing is in long-term memory yet.";
      return `Remembered (#2): ${args.fact}`;
    },
  };
  return { brain, calls };
}

function fakeModel(extractReply) {
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (body.stream === false) return Response.json({ choices: [{ message: { content: extractReply } }] });
    return sse([{ choices: [{ delta: { content: "How about a chickpea curry?" } }] }, "[DONE]"]);
  };
  return bodies;
}

const settle = () => new Promise((r) => setTimeout(r, 30));

test("after the reply, new facts are saved and announced", async () => {
  const { brain, calls } = makeBrain();
  const bodies = fakeModel('{"facts": ["The user\'s sister Dana is vegan."]}');
  const told = [];
  brain.addEventListener("remembered", (e) => told.push(...e.detail));
  await brain.textTurn("my sister Dana is coming saturday, she's vegan");
  await settle();
  // The reply's prompt had the closest facts, found with what was said, and the auto-save note.
  assert.deepEqual(calls[0], { name: "memory_recall", args: { persona: "facet", limit: 10, query: "my sister Dana is coming saturday, she's vegan" } });
  const sent = bodies[0].messages.at(-1).content;
  assert.match(sent, /^\[For you, not said aloud: It's \d+:\d\d [AP]M\.\n\nWhat you remember[\s\S]*#1: The user's sister is named Dana\.\]\n\nmy sister Dana/);
  assert.doesNotMatch(bodies[0].messages[0].content, /Dana/, "facts aren't in the system prompt");
  assert.ok(bodies[0].messages[0].content.includes(AUTO_SAVE_NOTE));
  assert.equal(bodies[0].tools, undefined, "memory_recall isn't offered: its facts are in the prompt");
  // Then the check: already-known facts listed, and the new one saved.
  const check = bodies.find((b) => b.stream === false);
  assert.equal(check.temperature, 0);
  assert.match(check.messages[0].content, /Already known:\n- The user's sister is named Dana\./);
  assert.deepEqual(calls.at(-1), { name: "memory_remember", args: { fact: "The user's sister Dana is vegan." } });
  assert.deepEqual(told, ["The user's sister Dana is vegan."]);
});

test("no check for turns that aren't about the user, or with auto_save off", async () => {
  for (const [memory, text] of [[{}, "what time is it?"], [{ auto_save: false }, "my sister is vegan"]]) {
    const { brain, calls } = makeBrain(memory);
    const bodies = fakeModel('{"facts": ["The user x y z w."]}');
    await brain.textTurn(text);
    await settle();
    assert.equal(bodies.filter((b) => b.stream === false).length, 0, text);
    assert.ok(!calls.some((c) => c.name === "memory_remember"));
    if (memory.auto_save === false) assert.ok(!bodies[0].messages[0].content.includes(AUTO_SAVE_NOTE));
  }
});

test("a new turn cancels a check that hasn't run yet", async () => {
  const { brain, calls } = makeBrain();
  let playing = true;
  brain.isPlaying = () => playing;               // the reply is still being said
  const bodies = fakeModel('{"facts": ["The user hates cilantro."]}');
  await brain.textTurn("I hate cilantro");
  brain.abort();                                 // the user talks again before it finished
  playing = false;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(bodies.filter((b) => b.stream === false).length, 0);
  assert.ok(!calls.some((c) => c.name === "memory_remember"));
});

test("when nothing matches by words, the latest facts come instead", async () => {
  const { brain, calls } = makeBrain();
  brain.mcp.callTool = async (name, args) => {
    calls.push({ name, args });
    return args.query ? "Nothing in memory matches 'x'." : "#4: The user is a nurse.";
  };
  fakeModel('{"facts": []}');
  const text = await brain.memory(brain.persona, "how was my day");
  assert.match(text, /#4: The user is a nurse\./);
  assert.deepEqual(calls.map((c) => c.args.query), ["how was my day", undefined]);
});

test("the system prompt stays the same from turn to turn; only the newest message has the note", async () => {
  const { brain } = makeBrain();
  let n = 0;
  brain.mcp.callTool = async (name, args) => (name === "memory_recall" ? `#${++n}: The user fact ${n}.` : "Remembered (#9): x");
  const bodies = fakeModel('{"facts": []}');
  await brain.textTurn("what's new");
  await brain.textTurn("and now?");
  const replies = bodies.filter((b) => b.stream !== false);
  assert.equal(replies[0].messages[0].content, replies[1].messages[0].content, "same system prompt: the server's cache holds");
  assert.match(replies[0].messages[0].content, /Today is \w+day, \w+ \d+, \d{4}\./);
  const second = replies[1].messages;
  assert.equal(second[1].content, "what's new", "earlier messages go without their note");
  assert.match(second.at(-1).content, /#2: The user fact 2\.\]\n\nand now\?$/);
  assert.deepEqual(brain.histories.facet.map((m) => m.content).filter((c, i) => i % 2 === 0), ["what's new", "and now?"]);
});

test("get_current_datetime and memory_recall aren't offered: the turn tells the model already", async () => {
  const { brain } = makeBrain();
  brain.tools = async () => ["memory_recall", "get_current_datetime", "web_search"].map((name) => ({ type: "function", function: { name, parameters: {} } }));
  const bodies = fakeModel('{"facts": []}');
  await brain.textTurn("hello");
  assert.deepEqual(bodies[0].tools.map((t) => t.function.name), ["web_search"]);
});

test("a long conversation: the older half becomes a summary in the system prompt", async () => {
  const { cutPoint } = await import("../web/memory.js");
  const h = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${i}` }));
  assert.equal(cutPoint(h(8), 8), 0, "fits: nothing cut");
  assert.equal(cutPoint(h(10), 8), 6, "cut down to half of keep");
  const odd = [{ role: "user", content: "a" }, { role: "user", content: "b" }, ...h(8)];   // a turn with no reply
  assert.equal(odd[cutPoint(odd, 8)].role, "user", "always starts at a user message");

  const { brain } = makeBrain({ auto_save: false });
  brain.pack.settings.llm.history_turns = 2;                  // keep 4 messages
  const bodies = fakeModel("The user asked about dinner; I suggested a curry.");
  for (const t of ["what's for dinner", "something warm", "no meat"]) { await brain.textTurn(t); await settle(); }
  const sum = bodies.find((b) => b.stream === false && /running summary/.test(b.messages[0].content));
  assert.ok(sum, "a summary was asked for");
  assert.match(sum.messages[1].content, /User: what's for dinner\nAssistant: How about a chickpea curry\?/);
  assert.equal(brain.histories.facet.length, 2, "cut to half of keep");
  await brain.textTurn("thanks");
  const last = bodies.filter((b) => b.stream !== false).at(-1);
  assert.match(last.messages[0].content, /Earlier in this conversation[^\n]*\nThe user asked about dinner; I suggested a curry\./);
});
