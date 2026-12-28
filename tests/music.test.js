import { test } from "node:test";
import assert from "node:assert/strict";
import { findSongs, quickCommand, hostPrompt, hostOk, plainHost, musicSettings, musicGain, Music, songFrom, songsFrom } from "../web/music.js";
import { Brain } from "../web/brain.js";

const S = [["Bing Crosby & The Andrews Sisters", "Ac-Cent-Tchu-Ate the Positive"], ["Sheldon Allman", "Big Brother"],
  ["Sheldon Allman", "Crawl Out Through the Fallout"], ["Perry Como", "It's a Good Day"], ["Marty Robbins", "Big Iron"],
  ["Perry Como", "Round and Round"], ["Danny Kaye & The Andrews Sisters", "Civilization (Bongo, Bongo, Bongo)"],
  ["Dion", "The Wanderer"], ["Elton Britt", "Uranium Fever"], ["Warren Smith", "Uranium Rock"],
  ["The Ink Spots", "I Don't Want to Set the World on Fire"], ["The Chordettes", "Mr. Sandman"]]
  .map(([artist, title], i) => ({ id: String(i), artist, title, folder: "Fallout" }));
const titles = (q) => findSongs(S, q)?.songs.map((s) => s.title).sort();

test("songs by artist, title, folder, or anything", () => {
  assert.deepEqual(titles("play some Perry Como"), ["It's a Good Day", "Round and Round"]);
  assert.equal(findSongs(S, "Perry Como").kind, "artist");
  assert.deepEqual(titles("Big Iron"), ["Big Iron"]);
  assert.deepEqual(titles("Big Iron by Marty Robbins"), ["Big Iron"]);
  assert.deepEqual(titles("the wanderer"), ["The Wanderer"]);
  assert.deepEqual(titles("uranium"), ["Uranium Fever", "Uranium Rock"]);
  assert.equal(titles("the andrews sisters").length, 2);
  assert.equal(titles("mr sandman").length, 1);
  assert.equal(titles("I don't want to set the world on fire").length, 1);
  assert.deepEqual([findSongs(S, "fallout music").kind, findSongs(S, "some Fallout").songs.length], ["folder", S.length]);
  for (const any of ["", undefined, "some music", "the radio", "something"]) assert.equal(findSongs(S, any).kind, "all", String(any));
});

test("names as speech-to-text may write them; nothing for what isn't there", () => {
  assert.equal(titles("Perry Komo").length, 2);
  for (const said of ["perikumo", "Peri Kumo", "Pericomo", "Perry Cuomo"]) assert.equal(titles(said)?.length, 2, said);
  for (const [said, title] of [["the inkspots", "I Don't Want to Set the World on Fire"], ["Martie Robbens", "Big Iron"], ["Biggiron", "Big Iron"],
    ["the cordettes", "Mr. Sandman"], ["deon", "The Wanderer"], ["Mister Sandman", "Mr. Sandman"]]) assert.deepEqual(titles(said), [title], said);
  assert.deepEqual(titles("Marty Robins"), ["Big Iron"]);
  assert.deepEqual(titles("Inkspots world on fire"), ["I Don't Want to Set the World on Fire"]);
  for (const no of ["Metallica", "Pearl Jam", "Pantera", "Marilyn Manson", "Iron Maiden", "Johnny Cash", "Taylor Swift", "Enter Sandman by Metallica live"]) assert.equal(findSongs(S, no), null, no);
});

test("quick commands are whole requests, not words in a sentence", () => {
  const is = { stop: ["Stop.", "Stop the music.", "Turn it off.", "turn off the radio please", "Stop playing music."],
    next: ["Next.", "Skip this song.", "next song please", "Skip it.", "Play the next song."], pause: ["Pause the music.", "Pause."],
    resume: ["Resume.", "Keep playing."], quieter: ["Turn it down.", "Turn the music down a little.", "quieter please", "Turn down the music."],
    louder: ["Turn it up!", "Louder.", "Turn that up a bit"], previous: ["Previous song.", "Go back."] };
  for (const [want, says] of Object.entries(is)) for (const s of says) assert.equal(quickCommand(s), want, s);
  for (const s of ["Stop the car story there", "What's the next train?", "turn off the lights", "turn the lights down", "play some Perry Como", "who stopped by?", ""])
    assert.equal(quickCommand(s), null, s);
});

test("the host is told both songs, and checked for them", () => {
  const p = hostPrompt(S[4], S[7], { before: ["Hello again."], rand: () => 0 });
  for (const t of ["Big Iron", "Marty Robbins", "The Wanderer", "Dion", "Hello again."]) assert.ok(p.includes(t), t);
  assert.ok(hostOk("That was Big Iron by Marty Robbins. Now, Dion and The Wanderer.", S[4], S[7]));
  assert.ok(hostOk(plainHost(S[6], S[0]), S[6], S[0]));
  assert.ok(!hostOk("What a tune! Stay with me.", S[4], S[7]));
});

test("settings: sensible when missing or broken", () => {
  const store = (v) => ({ getItem: () => v });
  for (const v of [null, "nope", "null", '{"host":"x","volume":9}']) assert.deepEqual(musicSettings(store(v)), { host: "every", volume: 0.6 });
  assert.deepEqual(musicSettings(store('{"host":"off","volume":0}')), { host: "off", volume: 0 });
});

const tick = () => new Promise((r) => setTimeout(r, 0));
function player(over = {}) {
  const log = [], deck = { play: async (b) => { log.push(`play ${b}`); }, stop: () => {}, level: () => {} };
  const m = new Music({ list: async () => S, load: async (s) => s.title, deck, on: (e) => log.push(e), ...over });
  return { m, log };
}

test("an artist's songs each play once, then it ends", async () => {
  const { m } = player();
  const got = await m.ask("perry como");
  assert.equal(got.count, 2);
  const heard = [];
  while (m.pending) { await m.start(); heard.push(m.now.title); if (!m.advance()) break; }
  assert.deepEqual(heard.sort(), ["It's a Good Day", "Round and Round"]);
  assert.equal(m.on, false);
});

test("a station keeps going, everything once before a repeat, never the same twice running", async () => {
  const { m } = player();
  await m.ask("fallout");
  const heard = [];
  for (let i = 0; i < S.length * 4; i++) { await m.start(); heard.push(m.now.id); assert.ok(m.advance()); }
  assert.equal(new Set(heard.slice(0, S.length)).size, S.length);
  heard.forEach((id, i) => i && assert.notEqual(id, heard[i - 1]));
  assert.ok(m.ready.size <= 3, "only this song and the next are kept");
});

test("back, pause, stop, and a request in the middle of another", async () => {
  const { m } = player();
  await m.ask("fallout"); await m.start(); const first = m.now;
  m.advance(); await m.start(); const second = m.now;
  assert.ok(m.back()); assert.equal(m.pending, first); await m.start(); assert.equal(m.queue[0], second);
  m.pause(); assert.ok(m.paused && !m.wanted()); m.resume(); assert.ok(m.wanted());
  assert.ok(!m.wanted(Date.now() + 2 * 3600000));
  assert.equal(await m.ask("metallica"), null); assert.equal(m.now, first, "nothing found: what's on stays on");
  await m.ask("big iron"); assert.equal(m.now, null); assert.equal(m.pending.title, "Big Iron");
  m.stop(); assert.equal(m.on, false);
});

test("a song that won't load is passed over; when none do, it stops and says so", async () => {
  let bad = null;
  const { m } = player({ load: async (s) => { bad ??= s; if (s === bad) throw new Error("gone"); return s.title; } });
  await m.ask("fallout"); await m.start();
  assert.ok(m.pending && !m.now); await m.start(); assert.ok(m.now);
  const all = player({ load: async () => { throw new Error("gone"); } });
  await all.m.ask("fallout");
  for (let i = 0; i < 5 && all.m.pending; i++) await all.m.start();
  await tick();
  assert.equal(all.m.on, false); assert.ok(all.log.includes("problem"));
});

test("stopped while a song is still loading: it doesn't start", async () => {
  let go; const { m, log } = player({ load: () => new Promise((r) => { go = r; }) });
  await m.ask("big iron"); const s = m.start(); m.stop(); go("x"); await s;
  assert.ok(!log.some((l) => l.startsWith("play"))); assert.equal(m.on, false);
});

// ---- through the brain, against a fake model server --------------------------------------
function brainFor(api) {
  const b = new Brain({ personas: [{ id: "facet", name: "Facet", system_prompt: "You are Facet." }],
    settings: { default_persona: "facet", expressions: ["neutral", "happy"], style_rules: "Speak.",
      llm: { api, model: "m", max_tokens: 50, history_turns: 12 }, tts: {}, stt: {}, tools: { url: "", max_rounds: 3 } } },
  { servers: [{ url: "http://mac/v1" }], routes: {} });
  b.servers.state.set("http://mac/v1", { ok: true, models: [{ id: "m", kind: "chat" }] });
  b.servers.checked = true;
  b.synth = b.speech = async () => new Int16Array(4);
  return b;
}
const sse = (events) => new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });

for (const api of ["responses", "chat"]) test(`the persona starts music with its tool (${api})`, async () => {
  const b = brainFor(api), asked = [], bodies = [];
  b.music = async (a) => { asked.push(a); return "Ready."; };
  const args = '{"action":"play","query":"Perry Como"}';
  const replies = api === "responses" ? [
    [{ type: "response.completed", response: { id: "r1", output: [{ type: "function_call", name: "play_music", call_id: "c1", arguments: args }] } }],
    [{ type: "response.output_text.delta", delta: "Here's Perry." }, { type: "response.completed", response: { id: "r2", output: [] } }],
  ] : [
    [{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "play_music", arguments: args } }] } }] }, "[DONE]"],
    [{ choices: [{ delta: { content: "Here's Perry." } }] }, "[DONE]"],
  ];
  globalThis.fetch = async (url, o) => { bodies.push(JSON.parse(o.body)); return sse(replies[bodies.length - 1]); };
  await b.textTurn("play some Perry Como");
  assert.deepEqual(asked, [{ action: "play", query: "Perry Como" }]);
  assert.ok(JSON.stringify(bodies[0].tools).includes("play_music"));
  assert.equal(b.histories.facet.at(-1).content, "Here's Perry.");
});

test("no music here: the tool isn't offered; a quick command never reaches the model", async () => {
  const b = brainFor("chat"); let calls = 0, body;
  globalThis.fetch = async (url, o) => { calls++; body = JSON.parse(o.body); return sse([{ choices: [{ delta: { content: "Hi." } }] }, "[DONE]"]); };
  await b.textTurn("play some music");
  assert.ok(!JSON.stringify(body).includes("play_music"));
  b.quick = (t) => quickCommand(t) === "next";
  await b.textTurn("next song");
  assert.equal(calls, 1);
});

test("the host line: the model's words when they name both songs, else the plain ones; never in the conversation", async () => {
  const b = brainFor("chat"), run = (content) => {
    globalThis.fetch = async () => content === null ? new Response("", { status: 500 }) : Response.json({ choices: [{ message: { content } }] });
    return b.hostLine("x", { ok: (t) => hostOk(t, S[4], S[7]), fallback: plainHost(S[4], S[7]), signal: new AbortController().signal });
  };
  const good = await run("[happy] That was Big Iron by Marty Robbins. Now The Wanderer, by Dion.");
  assert.equal(good[0].expr, "happy"); assert.ok(good.every((s) => s.pcm.length));
  for (const bad of ["What a song!", "", null]) assert.match((await run(bad)).map((s) => s.text).join(" "), /That was Big Iron, by Marty Robbins\. Next up, The Wanderer, by Dion\./);
  assert.deepEqual(b.histories.facet || [], []);
});

test("a line made live is ready once its first sound is on the way; ready-made speech gives way to it", async () => {
  const b = brainFor("chat");
  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "One thing. Another thing." } }] });
  let end; const asked = [];
  b.speech = (t) => { asked.push(t); return asked.length === 1 ? Promise.resolve(new Int16Array(9)) : new Promise((r) => { end = r; }); };
  b.warmCtl = new AbortController();
  const segs = await b.hostLine("x", { fallback: "", signal: new AbortController().signal, live: true });
  assert.ok(segs.length === 2 && asked.length === 2 && end);      // the second isn't made yet
  assert.ok(b.warmCtl.signal.aborted);
  b.speech = () => Promise.reject(new Error("no speech"));
  await assert.rejects(b.hostLine("x", { fallback: "", signal: new AbortController().signal, live: true }));
});

test("music volume: every step is heard, silent at 0, never past the song's own level", () => {
  for (const main of [0.3, 0.5]) for (let v = 5; v <= 100; v += 5) assert.ok(musicGain(v / 100, main) > musicGain((v - 5) / 100, main));
  assert.equal(musicGain(0, 1), 0); assert.equal(musicGain(1, 1), 1);
});

test("a song comes from the server that lists it, else from one that keeps a copy", async () => {
  const asked = [];
  const servers = { "http://a": "gone", "http://b": 404, "http://c": "blob" };
  const get = (url, { signal }) => {
    asked.push(url);
    const is = servers[new URL(url).origin];
    if (is === "gone") return new Promise((_, no) => signal.addEventListener("abort", () => no(new Error("aborted"))));   // never answers
    return Promise.resolve(is === "blob" ? { ok: true, blob: async () => "sound" } : { ok: false, status: is });
  };
  const from = (...bases) => songFrom(bases, "1f", {}, { get, wait: 20 });
  assert.deepEqual(await from("http://c", "http://a"), { base: "http://c", blob: "sound" });
  assert.deepEqual(asked, ["http://c/music/file/1f"], "the others aren't asked");
  assert.equal((await from("http://a", "", "http://b", "http://c")).base, "http://c");
  await assert.rejects(from("http://a", "http://b"), /404/);
  await assert.rejects(from(), /no tool server/);
});

test("the songs of every server, each once, without waiting long for one that's gone", async () => {
  const has = { "http://copy": ["a", "b"], "http://main": ["a", "b", "c"], "http://none": 404 };
  const get = async (url) => {
    const is = has[new URL(url).origin];
    if (!is) return new Promise(() => {});                    // gone: no answer
    return is === 404 ? { ok: false, status: 404 } : { ok: true, json: async () => is.map((id) => ({ id })) };
  };
  const from = async (...bases) => (await songsFrom(bases, {}, { get, more: 30 })).map((s) => s.id);
  assert.deepEqual(await from("http://copy", "http://main"), ["a", "b", "c"]);
  assert.deepEqual(await from("http://gone", "http://copy"), ["a", "b"]);
  assert.deepEqual(await from("http://none"), []);
  assert.deepEqual(await from(), []);
});
