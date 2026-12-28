import { test } from "node:test";
import assert from "node:assert/strict";
import { gazeFrom, Motion, LOOK_TOOL, SEEN_TEXT, lookTool, cleanCameras } from "../web/camera.js";
import { ModelServers, visionOf } from "../web/servers.js";
import { Brain } from "../web/brain.js";

test("the eyes go toward you: mirrored left-right, up when you're high in the picture", () => {
  const center = gazeFrom(0.5, 0.45);
  assert.equal(center.x, 0); assert.equal(center.y, 0);
  assert.ok(gazeFrom(0.2, 0.45).x > 0, "on the camera's left = on the face's right");
  assert.ok(gazeFrom(0.8, 0.45).x < 0);
  assert.ok(gazeFrom(0.5, 0.1).y < 0, "high in the picture = look up");
  assert.deepEqual(gazeFrom(-5, 9), { x: 0.6, y: 0.4 }, "never past the range");
});

// A w×h gray frame with a bright block (a "person") at x0..x1, y0..y1.
function frame(w, h, box) {
  const f = new Uint8Array(w * h).fill(40);
  if (box) for (let y = box[2]; y < box[3]; y++) for (let x = box[0]; x < box[1]; x++) f[y * w + x] = 200;
  return f;
}

test("motion: finds the top middle of what moved", () => {
  const m = new Motion(64, 48);
  assert.equal(m.feed(frame(64, 48)), null, "the first frame is the background");
  const at = m.feed(frame(64, 48, [10, 20, 12, 48]));     // a figure from y=12 down, x 10..20
  assert.ok(at, "found");
  assert.ok(Math.abs(at.x - 15 / 64) < 0.03, `x ${at.x}`);
  assert.ok(at.y > 12 / 48 && at.y < 20 / 48, `y ${at.y}: near the top, not the middle`);
});

test("motion: ignores noise, and a whole-picture change (exposure, a light)", () => {
  const m = new Motion(64, 48);
  m.feed(frame(64, 48));
  assert.equal(m.feed(frame(64, 48, [30, 31, 30, 31])), null, "one pixel is noise");
  assert.equal(m.feed(frame(64, 48, [0, 64, 0, 48])), null, "everything changed");
  assert.equal(m.feed(frame(64, 48, [0, 64, 0, 48])), null, "...and that became the background");
});

test("a vision model is known by omlx's vlm tag; untagged servers don't say", () => {
  assert.equal(visionOf({ id: "qwen4", model_type: "vlm" }), true);
  assert.equal(visionOf({ id: "x", model_type: "llm" }), false);
  assert.equal(visionOf({ id: "gpt-4o" }), null);
  const s = new ModelServers({ servers: [{ url: "http://mac/v1" }] });
  s.state.set("http://mac/v1", { ok: true, models: [{ id: "qwen4", kind: "chat", vision: true }, { id: "tiny", kind: "chat", vision: false }] });
  assert.equal(s.vision("qwen4"), true);
  assert.equal(s.vision("tiny"), false);
  assert.equal(s.vision("elsewhere"), null);
});

// ---- the look tool through the brain, against a fake model server -------------------------
const PIC = "data:image/jpeg;base64,AAAA";

function sse(events) {
  return new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

function makeBrain(api, model = { id: "qwen4", kind: "chat", vision: true }) {
  const pack = {
    personas: [{ id: "facet", name: "Facet", system_prompt: "You are Facet." }],
    settings: {
      default_persona: "facet", expressions: ["neutral"], style_rules: "Speak.",
      llm: { api, model: "qwen4", max_tokens: 50, history_turns: 12 },
      tts: {}, stt: {}, tools: { url: "", max_rounds: 3 },
      vision: { rules: "You have a camera." },
    },
  };
  const brain = new Brain(pack, { servers: [{ url: "http://mac/v1" }], routes: {} });
  brain.servers.state.set("http://mac/v1", { ok: true, models: [model] });
  brain.servers.checked = true;
  brain.synth = brain.speech = async () => new Int16Array(4);      // no speech server in these tests
  return brain;
}

function fakeServer(replies) {
  const bodies = [];
  globalThis.fetch = async (url, opts) => {
    bodies.push({ url, body: JSON.parse(opts.body) });
    return replies[bodies.length - 1]();
  };
  return bodies;
}

test("Responses API: the model calls look, the picture follows the tool result", async () => {
  const brain = makeBrain("responses");
  let shots = 0;
  brain.eyes = async () => { shots++; return PIC; };
  const states = [];
  brain.addEventListener("state", (e) => states.push(e.detail));
  const bodies = fakeServer([
    () => sse([{ type: "response.completed", response: { id: "r1", output: [{ type: "function_call", name: "look", call_id: "c1", arguments: "{}" }] } }]),
    () => sse([{ type: "response.output_text.delta", delta: "Nice hat." },
      { type: "response.completed", response: { id: "r2", output: [] } }]),
  ]);
  await brain.textTurn("What's on my head?");
  assert.equal(shots, 1);
  assert.ok(bodies[0].body.tools.some((t) => t.name === "look"), "look offered (flat Responses format)");
  assert.match(bodies[0].body.instructions, /You have a camera\./);
  const input = bodies[1].body.input;
  assert.equal(bodies[1].body.previous_response_id, "r1");
  assert.deepEqual(input[0], { type: "function_call_output", call_id: "c1", output: "Done: the picture follows." });
  assert.deepEqual(input[1], { role: "user", content: [{ type: "input_text", text: SEEN_TEXT }, { type: "input_image", image_url: PIC }] });
  assert.ok(states.includes("looking"));
  // The picture never goes into the local history (only what was said).
  assert.deepEqual(brain.histories.facet.map((m) => m.content), ["What's on my head?", "Nice hat."]);
});

test("chat completions: same, as an image_url user message after the tool message", async () => {
  const brain = makeBrain("chat");
  brain.eyes = async () => PIC;
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: "{}" } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "A mug." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("What am I holding?");
  const msgs = bodies[1].body.messages;
  assert.equal(msgs.at(-2).role, "tool");
  assert.deepEqual(msgs.at(-1), { role: "user", content: [{ type: "text", text: SEEN_TEXT }, { type: "image_url", image_url: { url: PIC } }] });
});

test("no look tool when the camera is off, or the chat model can't see", async () => {
  for (const brain of [makeBrain("chat"), makeBrain("chat", { id: "qwen4", kind: "chat", vision: false })]) {
    if (brain.servers.vision("qwen4") === false) brain.eyes = async () => PIC;
    const bodies = fakeServer([() => sse([{ choices: [{ delta: { content: "Hi." } }] }, "[DONE]"])]);
    await brain.textTurn("Hello");
    assert.equal(bodies[0].body.tools, undefined);
    assert.doesNotMatch(bodies[0].body.messages[0].content, /camera/);
  }
});

test("a camera that fails tells the model instead of sending a picture", async () => {
  const brain = makeBrain("chat");
  brain.eyes = async () => { throw new Error("permission refused"); };
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: "{}" } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "I can't see right now." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("Look at this");
  const msgs = bodies[1].body.messages;
  assert.equal(msgs.at(-1).role, "tool");
  assert.match(msgs.at(-1).content, /camera isn't working \(permission refused\)/);
});

test("the look tool is a plain function with no arguments", () => {
  assert.equal(LOOK_TOOL.function.name, "look");
  assert.deepEqual(LOOK_TOOL.function.parameters, { type: "object", properties: {} });
});

test("several cameras: look offers a choice by name; the picture says which camera", async () => {
  const brain = makeBrain("chat");
  const asked = [];
  brain.eyeNames = ["This computer", "Kitchen"];
  brain.eyes = async (name) => { asked.push(name); return PIC; };
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: '{"camera":"Kitchen"}' } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "The kettle's on." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("Is the kettle on in the kitchen?");
  const look = bodies[0].body.tools.find((t) => t.function?.name === "look");
  assert.deepEqual(look.function.parameters.properties.camera.enum, ["This computer", "Kitchen"]);
  assert.deepEqual(asked, ["Kitchen"]);
  assert.deepEqual(bodies[1].body.messages.at(-1).content[0], { type: "text", text: '(What you see right now, from "Kitchen".)' });
});

test("an unknown or missing camera name looks through the first one", async () => {
  const brain = makeBrain("chat");
  const asked = [];
  brain.eyeNames = ["This computer", "Kitchen"];
  brain.eyes = async (name) => { asked.push(name); return PIC; };
  fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: '{"camera":"Garage"}' } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "Hi." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("Look at me");
  assert.deepEqual(asked, ["This computer"]);
});

test("a camera in the room that sees better: its picture, and who everyone is", async () => {
  const brain = makeBrain("chat"), asked = [];
  brain.eyes = async () => PIC;
  brain.identify = async (url, around) => { asked.push([url, around]); return { text: "People you see: Sam. Also in the room, seen from another side: Ana.", url: "data:image/jpeg;base64,BBBB" }; };
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "look", arguments: "{}" } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "Sam and Ana." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("Do you recognize everyone in this room?");
  const msgs = bodies[1].body.messages;
  assert.deepEqual(asked, [[PIC, true]]);
  assert.match(msgs.at(-2).content, /Sam.*Ana/);
  assert.equal(msgs.at(-1).content[1].image_url.url, "data:image/jpeg;base64,BBBB");
});

test("camera_look says who's asking and where; the model can't set that", async () => {
  const brain = makeBrain("chat"), calls = [];
  brain.facetName = () => "Desk";
  brain.here = () => ({ room: "Office" });
  brain.mcp = { callToolParts: async (name, args) => { calls.push(args); return { text: "ok", images: [] }; } };
  await brain.runTool({ function: { name: "camera_look", arguments: '{"room":"Kids","facet":"x"}' } }, new AbortController().signal);
  assert.deepEqual(calls, [{ room: "Office", facet: "Desk" }]);
});

test("one camera: the plain look tool, the same every turn (prompt cache)", () => {
  assert.equal(lookTool([]), LOOK_TOOL);
  assert.equal(lookTool(["This computer"]), LOOK_TOOL);
  assert.deepEqual(lookTool(["A", "B"]), lookTool(["A", "B"]));
});

test("the camera list: unique names, valid network addresses only", () => {
  const list = cleanCameras([
    { kind: "local", deviceId: "", name: "Desk" },
    { kind: "url", url: "http://10.0.0.5/capture", name: "desk" },
    { kind: "url", url: "javascript:alert(1)", name: "Bad" },
    { kind: "url", url: "http://10.0.0.6/capture", name: ' "Porch"\n' },
    { kind: "other", name: "?" },
  ]);
  assert.deepEqual(list.map((c) => c.name), ["Desk", "desk 2", "Porch"]);
  assert.equal(list[1].url, "http://10.0.0.5/capture");
  assert.ok(list.every((c) => c.id && c.on));
});

test("a picture from the tool server (camera_look) follows the tool result", async () => {
  const brain = makeBrain("chat");
  brain.tools = async () => [{ type: "function", function: { name: "camera_look", parameters: {} } }];
  brain.mcp = { callToolParts: async () => ({ text: '(This is what the "Porch" camera sees right now.)', images: ["data:image/jpeg;base64,BBBB"] }) };
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "camera_look", arguments: '{"camera":"Porch"}' } }] } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "Nobody's there." } }] }, "[DONE]"]),
  ]);
  await brain.textTurn("Is anyone at the door?");
  const msgs = bodies[1].body.messages;
  assert.match(msgs.at(-2).content, /Porch[\s\S]*The picture follows\./);
  assert.deepEqual(msgs.at(-1).content[1], { type: "image_url", image_url: { url: "data:image/jpeg;base64,BBBB" } });
});

test("the house's cameras read from camera_list", async () => {
  const { parseCameraList } = await import("../web/camera.js");
  assert.deepEqual(parseCameraList('- "Kitchen", in the Kitchen: the stove\n- "Porch"'), [
    { name: "Kitchen", room: "Kitchen", about: "the stove" }, { name: "Porch", room: "", about: "" }]);
  assert.deepEqual(parseCameraList("No cameras are set up yet."), []);
});

test("personas don't get the tools that add or remove cameras", async () => {
  const brain = makeBrain("chat");
  brain.tools = async () => ["camera_look", "camera_register", "camera_forget"].map((name) => ({ type: "function", function: { name, parameters: {} } }));
  const bodies = fakeServer([() => sse([{ choices: [{ delta: { content: "Hi." } }] }, "[DONE]"])]);
  await brain.textTurn("Hello");
  assert.deepEqual(bodies[0].body.tools.map((t) => t.function.name), ["camera_look"]);
});

test("a message from another Facet is said with no tools, and the note says who else is on", async () => {
  const { relayText, othersLine } = await import("../web/brain.js");
  assert.match(relayText("Ada", "Dinner is ready."), /Ada, on another Facet[\s\S]*"Dinner is ready\."/);
  assert.equal(othersLine([]), "");
  const brain = makeBrain("chat");
  brain.tools = async () => [{ type: "function", function: { name: "facet_tell", parameters: {} } }];
  brain.others = ["Ada, in the Kitchen", "Juniper, in the Bedroom (asleep)"];
  const bodies = fakeServer([
    () => sse([{ choices: [{ delta: { content: "Dinner's ready, friend." } }] }, "[DONE]"]),
    () => sse([{ choices: [{ delta: { content: "He's in the kitchen." } }] }, "[DONE]"]),
  ]);
  await brain.relay("Ada", "Dinner is ready.");
  assert.equal(bodies[0].body.tools, undefined, "no tools for a relayed message");
  await brain.textTurn("Where's Ada?");
  assert.ok(bodies[1].body.tools?.length, "tools again for a normal turn");
  assert.match(bodies[1].body.messages.at(-1).content, /Other Facets on now: Ada, in the Kitchen; Juniper, in the Bedroom \(asleep\)\./);
});

test("each turn's note says where this face is", async () => {
  const { hereLine } = await import("../web/brain.js");
  assert.equal(hereLine({ room: "the Office", device: "the desktop computer", place: "Springfield, IL" }),
    "You're in the Office, on the desktop computer, in Springfield, IL.");
  assert.equal(hereLine({ place: "Decatur, Illinois", approx: true }), "You're around Decatur, Illinois.");
  assert.equal(hereLine({ room: "Kitchen" }), "You're in the Kitchen.");
  assert.equal(hereLine({}), "");
  assert.match(hereLine({ room: "Kitchen", moves: true }), /^You're in the Kitchen\. You move around/);
  assert.match(hereLine({ moves: true, device: "a web browser" }), /^You're on a web browser\. .*don't know which room/);
});

test("the speaker known by voice comes first among who's here", async () => {
  const { speakerLine } = await import("../web/brain.js");
  assert.equal(speakerLine("Sam"), "Sam is the one speaking to you now (you know their voice).");
  assert.equal(speakerLine(null), "");
  const b = Object.create(Brain.prototype);
  b.present = () => ["Ana", "sam"];
  b.speaker = "Sam";
  assert.deepEqual(b.whoIsHere(), ["Sam", "Ana"]);
  b.speaker = null;
  assert.deepEqual(b.whoIsHere(), ["Ana", "sam"]);
});

test("a camera is offered only when there's a real webcam", async () => {
  const { webcamHere } = await import("../web/camera.js");
  const media = (...list) => ({ enumerateDevices: async () => list });
  const video = (label) => ({ kind: "videoinput", label });
  assert.equal(await webcamHere(media(video(""))), true, "no label until the page may use it");
  assert.equal(await webcamHere(media({ kind: "audioinput", label: "Mic" })), false);
  assert.equal(await webcamHere(media(video("rp1-cfe-csi2_ch0"), video("pispbe-input"))), false, "a Pi's ribbon camera");
  assert.equal(await webcamHere({ enumerateDevices: () => new Promise(() => {}) }, 20), false, "never answers");
  assert.equal(await webcamHere({ enumerateDevices: async () => { throw new Error("no"); } }), false);
  assert.equal(await webcamHere(null), false);
});
