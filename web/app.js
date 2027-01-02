// Wires the face, the brain (model servers) and browser audio together.

import "./keys.js";   // first: moves saved data from older key names
import { Room, SMALLTALK_KEY, chatHeard, chatPrompt, chatOk } from "./room.js";
import { EYEBOT_KEY, EyeBotLink, calledBy, eyebotSettings, setEyebot } from "./eyebot.js";
import { WAKE_KEY, WakeWord, afterName, saysName, wakeSettings } from "./wakeword.js";
import { PLACE_KEY, LOOKUP_EVERY, lookUpPlace, placeFromTools, placeOf } from "./place.js";
import { Face, EXPRESSIONS } from "./face.js";
import { Brain } from "./brain.js";
import { toolLabel } from "./mcp.js";
import { AudioIO, encodeWav } from "./audio.js";
import { loadPack, onlyAvailable, loadSettings, saveSettings, adoptLegacyPicks } from "./store.js";
import { sharedServers } from "./share.js";
import { TTS_LABEL, modelFor, clones, noModelMessage } from "./voices.js";
import { kindOf, hostOf, movedTo, renameServer, serverEntry, defaultModel } from "./servers.js";
import { authHeaders } from "./auth.js";
import { toolEntry, originOf } from "./toolservers.js";
import { endsWithQuestion, toldRoom } from "./text.js";
import { IdleTimer, idleConfig, pickLine, inQuietHours } from "./idle.js";
import { Camera, Tracker, cleanCameras, DEFAULT_CAMERAS, webcamHere } from "./camera.js";
import { Presence, arrivalText } from "./presence.js";
import { faceCrop, webPictureOk, findPicture } from "./picture.js";
import { MUSIC_KEY, Music, Deck, musicSettings, findSongs, quickCommand, songName, hostPrompt, plainHost, hostOk, songFrom, songsFrom } from "./music.js";

const $ = (id) => document.getElementById(id);
const qs = new URLSearchParams(location.search);
// A Pi's kiosk (?boot=<its name>&from=<pct>): the boot box (boot.js, before anything else).
const boot = window.facetBoot || null;          // boot.js put it up before the first paint
const pack = onlyAvailable(await loadPack());   // built-in + Studio personas, minus hidden ones

// ---- settings (store.js; ?server=URL uses just that server for this visit) ---------------
const settings = loadSettings(pack);
// Opened from another device via the desktop app's "Share on network": use its relays.
const shared = await sharedServers();
const own = shared && { ...settings };          // this device's own choices, kept for saving
if (shared) Object.assign(settings, shared, { order: undefined, legacy: undefined, toolOrder: undefined, toolFallback: false });   // the relay adds keys
// Remembered as soon as they change. A shared page saves nothing of the servers: the app
// sharing it decides them, picks included.
function persist() {
  saveSettings(shared ? own : settings, pack);
  shareRefresh?.();
}

const face = new Face($("face"));
// ?fps=N caps the drawing while awake (a Pi's kiosk asks for 30); asleep it's capped anyway.
face.maxFps = Math.max(0, Number(qs.get("fps")) || 0);
const brain = new Brain(pack, settings);
const audio = new AudioIO();
const startId = qs.get("persona") || localStorage.getItem("facet.persona") || pack.settings.default_persona;
brain.setPersona(startId) || brain.setPersona(pack.settings.default_persona) || brain.setPersona(pack.personas[0].id);
face.setPersona(brain.persona, false);
// It starts asleep (breathing, z's): a tap on the face, Talk or Space wakes it, and that tap is
// what lets a browser play sound. The desktop app may play sound without one, so someone coming
// in (Always On) can wake it and be greeted before anyone has tapped.
face.setState("asleep");
// The first tap or key press anywhere lets the browser play sound from then on.
for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => audio.ctx?.resume(), { capture: true, passive: true });

// ---- the other Facets in this room (room.js) ----
const room = new Room();
let autoHearing = false;               // listening on its own, after a question (not because someone tapped or called)
let chat = null;                       // the small talk going on: { id, to: {client, name}, turns, lines, ahead: its next line, being made ready }
let chatCtl = null;                    // while it thinks of its next line
let roomSays = { text: [], asked: "", secret: false, chat: null };   // this turn's, for the others

// ---- status & captions --------------------------------------------------------
let captionTimer;
function caption(text, ms = 5000) {
  $("caption").textContent = text;
  $("caption").classList.add("show");
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => $("caption").classList.remove("show"), ms);
}
// A tool lookup's line ("Looking it up: …") is temporary: once the answer starts, or the
// turn ends, the line it covered comes back (normally "You: …").
let covered = null;
function status(text, err = false) {
  covered = null;
  $("status").textContent = text;
  $("status").classList.toggle("err", err);
}
function lookupStatus(text) {
  const prev = covered ?? { text: $("status").textContent, err: $("status").classList.contains("err") };
  status(text);
  covered = prev;
}
function endLookup() {
  if (covered) status(covered.text, covered.err);
}

// ---- personas ---------------------------------------------------------------
function renderPersonas() {
  $("personas").hidden = pack.personas.length < 2;   // nothing to pick
  $("personas").replaceChildren(...pack.personas.map((p) => {
    const b = document.createElement("button");
    b.textContent = p.name;
    b.setAttribute("aria-pressed", String(p.id === brain.persona.id));
    b.onclick = () => powered && (audio.stopPlayback(), brain.greet(p.id));
    return b;
  }));
  document.documentElement.style.setProperty("--accent", brain.persona.face?.palette?.primary || "#7fe07a");
}
renderPersonas();

// ---- brain events -------------------------------------------------------------
// Swipe direction for persona switches: arrow keys say it outright; chips and voice
// switches go by list order, taking the shorter way around the (wrapping) list.
let swipeDir = 0;
function dirTo(id) {
  const ids = pack.personas.map((p) => p.id), n = ids.length;
  const d = ((ids.indexOf(id) - ids.indexOf(face.look?.id)) % n + n) % n;
  return d === 0 || d <= n / 2 ? 1 : -1;
}
brain.addEventListener("persona", (e) => {
  face.setPersona(e.detail, true, swipeDir || dirTo(e.detail.id));
  swipeDir = 0;
  localStorage.setItem("facet.persona", e.detail.id);
  studioLink();
  renderPersonas();
});
// The Studio opens on whichever persona the face is showing.
function studioLink() { $("studio-link").href = `studio.html?persona=${encodeURIComponent(brain.persona.id)}`; }
studioLink();
brain.addEventListener("state", (e) => {
  if (!powered) return;
  if (e.detail !== "thinking" && e.detail !== "looking") endLookup();
  if (e.detail !== "listening") audio.cancelListen();   // the persona talks again: stop waiting for an answer
  face.setState(e.detail);
});
brain.isPlaying = () => audio.playing;   // lets "answer, then switch" wait for the answer to finish
brain.addEventListener("tools", (e) => {
  // Success stays quiet (it would cover the power-on hints); failures are worth a line.
  if (e.detail.ok) { console.info(`MCP: ${e.detail.count} tools from ${e.detail.url}`); renderTools(); }
  else status(`Tools unavailable (${e.detail.error}). Answering without them.`, true);
});
brain.addEventListener("tool", (e) => {
  if (e.detail.name === "look") return lookupStatus("Looking…");
  if (e.detail.name === "show_picture" || e.detail.name === "play_music") return;
  lookupStatus(`Looking it up: ${toolLabel(e.detail.name)}…`);
  face.setExpression("thinking", 3);
});
brain.addEventListener("face", (e) => face.setExpression(e.detail));
// Facts memory saved by itself after a reply: shown, so it's never a secret what it keeps.
brain.addEventListener("remembered", (e) => status(`Remembered: ${e.detail.join(" ")}`));
// A line in the persona's own diary, once a conversation has ended: shown too.
brain.addEventListener("diary", (e) => { if (powered) status(`${e.detail.persona.name || "Facet"}'s diary: ${e.detail.text}`); });
setInterval(() => { if (["idle", "asleep"].includes(face.state) && !audio.playing) brain.writeDiaries(); }, 30000);
brain.addEventListener("sleep", () => sleep());   // "Go to sleep" / "Sleep now": no reply, just sleep
// Spoken-line captions can be turned off in Settings (system notices still show).
let showCaptions = localStorage.getItem("facet.captions") !== "0";
brain.addEventListener("say", (e) => { endLookup(); if (showCaptions) caption(e.detail, 8000); });
brain.addEventListener("stt", (e) => e.detail && status(`${brain.speaker || "You"}: “${e.detail}”`));
// Idle lines play at their own share of the volume (Devices page), answers at the full volume.
const idleShare = () => Math.min(1, Math.max(0, Number(localStorage.getItem("facet.idleVolume") ?? 1)));
brain.addEventListener("audio", (e) => powered && (toEyebot(), audio.play(e.detail, pack.settings.tts.sample_rate, idleTurn && !hosting ? idleShare() : 1)));
brain.addEventListener("error", (e) => { status(e.detail, true); face.pulseGlitch(1); });
brain.addEventListener("done", () => { endLookup(); idleWhenQuiet(); warmSoon(); });
// Ready-made speech (greetings, idle lines, lookup lines): made a few seconds after things go
// quiet, one line at a time, only while the face is idle. Any turn stops it (brain.abort()).
let warmTimer;
function warmSoon() {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => brain.warmSpeech(() =>
    powered && !talking && !audio.playing && !audio.vad && face.state === "idle"), 4000);
}
// Go idle only once the queued audio has actually finished playing.
function idleWhenQuiet() {
  const wait = () => {
    if (audio.playing) return setTimeout(wait, 100);
    if (face.state !== "speaking") return;
    face.setState("idle");
    followUp();
  };
  wait();
}

// ---- listen for the answer -------------------------------------------------------------------
// When the persona ends on a question, the face listens on its own: it waits a few seconds for
// you to start, and stops once you've gone quiet (vad.js). Not after a typed turn (you're
// typing), and not until the mic has been used once (no surprise permission prompt).
const listenCfg = pack.settings.listen || {};
// Done talking: this long without your voice, or with only sound far below it (music in the room).
const DONE = { silenceMs: Math.min(listenCfg.silence_ms ?? 800, 550), drop: 25 };
let autoListen = (localStorage.getItem("facet.followup") ?? (listenCfg.follow_up === false ? "0" : "1")) !== "0";
let lastSaid = "", typedLast = false, idleTurn = false;
brain.addEventListener("state", (e) => { if (e.detail === "thinking") lastSaid = ""; });
brain.addEventListener("say", (e) => { lastSaid = e.detail; });
function followUp() {
  if (music.pending) { idleTurn = false; return; }   // it just introduced a song: the song comes next
  if (idleTurn) { idleTurn = false; return; }      // an idle line asks nobody in particular
  if (answeringThere()) {                         // it was asked at the EyeBot: the answer comes from there
    if (autoListen && endsWithQuestion(lastSaid)) thereUntil = Date.now() + 10000;
    return;
  }
  if (greetingCall || !autoListen || !powered || !audio.mic || typedLast || talking || !endsWithQuestion(lastSaid)) return;
  lastSaid = "";
  setTimeout(async () => {           // let the room go quiet after the last word
    if (!powered || talking || face.state !== "idle" || audio.playing || !audio.mic || room.speaking) return;
    face.setState("listening");
    autoHearing = true;
    const r = await audio.listen({ waitMs: listenCfg.wait_ms, ...DONE });
    autoHearing = false;
    if (r === "end") {
      const { wav, seconds } = audio.stopRecording();
      if (seconds >= 0.3) return brain.voiceTurn(wav);
    }
    if (r !== "cancel" && face.state === "listening") face.setState("idle");
  }, 250);
}

// ---- "Hey Viktor" (wakeword.js) ------------------------------------------------------------------
// On a piFacet: a persona on the screen called by name comes on. Said with a question ("Hey Viktor,
// what time is it?") it answers that; the name alone gets its greeting, and then it listens. Asleep
// too, unless that's turned off. While this is on, the microphone stays open, its sound going only
// to the listener on the same computer.
let wakeCfg = wakeSettings(), called = null, greetingCall = false;
const wakeWord = new WakeWord(audio, nameCalled);
const wakeWanted = () => wakeCfg.enabled && (powered || wakeCfg.asleep);
async function applyWake() {
  if (wakeWanted()) {
    try { await audio.enableMic(); } catch { return; }        // no microphone yet: tried again below
    if (wakeWanted()) { wakeWord.start(); return; }           // it may have gone to sleep meanwhile
  }
  wakeWord.stop();
  if (!powered) audio.disableMic();
}
setInterval(() => { if (wakeWanted() && !audio.mic) applyWake(); }, 10000);   // unplugged and back
function nameCalled(id, phrase) {
  if (!pack.personas.some((p) => p.id === id) || talking || waking) return;
  if (audio.vad && brain.persona.id === id) return;           // listening already
  if (audio.playing && saysName(lastSaid, phrase)) return;    // it said the name itself
  if (saysName(room.words, phrase)) return;                   // or another Facet here did
  idleTimer.activity();
  if (powered) { brain.abort(); audio.stopPlayback(); }
  if (brain.persona.id !== id) brain.setPersona(id);
  typedLast = idleTurn = greetingCall = false;
  const more = { names: [phrase, brain.persona.name], heard: audio.listen({ waitMs: MORE_MS, ...DONE, called: true }) };
  if (powered) answerCall(more); else { called = more; wake(); }      // it records while it wakes
}
const MORE_MS = 700;                     // this long after the name for more to come
async function answerCall({ names, heard }) {
  if (audio.vad) face.setState("listening");
  const r = await heard;
  if (r === "cancel" || !powered || talking) return;
  if (r === "end") {
    const { wav } = audio.stopRecording();
    if (await brain.voiceTurn(wav, { after: (text) => afterName(text, names) }) !== "name") return;
  }
  // Its greeting, then your turn. Anything that takes over meanwhile (a tap, another name) ends this.
  greetingCall = true;                   // no follow-up listening besides, if the greeting is a question
  const said = brain.greet(brain.persona.id), turn = brain.abortCtl;
  const mine = () => powered && !talking && !turn.signal.aborted && brain.abortCtl === turn;
  try {
    await said;
    while (mine() && (audio.playing || face.state === "speaking")) await new Promise((r) => setTimeout(r, 30));
  } finally { if (brain.abortCtl === turn) greetingCall = false; }
  if (!mine()) return;
  face.setState("listening");
  const reply = await audio.listen({ waitMs: listenCfg.wait_ms ?? 5000, ...DONE });
  if (reply === "end") {
    const { wav, seconds } = audio.stopRecording();
    if (seconds >= 0.3) { brain.voiceTurn(wav); return; }
  }
  if (reply !== "cancel" && face.state === "listening") face.setState("idle");
}

// ---- through an EyeBot (eyebot.js) ---------------------------------------------------------------
// One with a microphone and speaker: said to this Facet there (by its name, or with the talk button
// held), it's answered there. Only while this Facet is awake.
let thereTurn = null, thereUntil = 0, thereBegan = null;
const eyebot = new EyeBotLink({ name: () => facetName(), onHeard: heardThere, onStart: (button) => {
  if (button && audio.away && audio.playing) { brain.abort(); audio.stopPlayback(); }   // held while it speaks there: it stops
  thereBegan = brain.abortCtl;
} });
const applyEyebot = () => eyebot.use(powered ? eyebotSettings() : null);
const answeringThere = () => !!thereTurn && brain.abortCtl === thereTurn && eyebot.connected;
function toEyebot() {
  const speak = eyebotSettings()?.speak;
  audio.away = eyebot.connected && (speak === "always" || (speak === "heard" && answeringThere())) ? (pcm, rate) => eyebot.say(pcm, rate) : null;
}
audio.onStop = () => eyebot.quiet();
async function heardThere({ pcm, button, main }) {
  if (!powered || talking || audio.vad) return;               // busy with someone here
  const began = thereBegan, answer = !button && Date.now() < thereUntil + pcm.length / 24;
  const wav = encodeWav(pcm, 24000), names = [brain.persona.name, brain.persona.id, ...(brain.persona.aliases || []), facetName()];
  if (main) names.push(eyebotSettings()?.name);
  let words;
  try { words = await brain.transcribe(wav); } catch { return; }
  if (!words || !powered || talking || audio.vad || brain.abortCtl !== began) return;   // or this microphone heard it as well
  const rest = calledBy(words, names);
  if (!button && !answer && (rest === null || names.some((n) => (audio.playing && !audio.away && saysName(lastSaid, n)) || saysName(room.words, n)))) return;
  idleTimer.activity();
  thereUntil = 0;
  typedLast = idleTurn = greetingCall = false;
  brain.abort(); audio.stopPlayback();
  const said = rest === "" ? brain.greet(brain.persona.id) : brain.voiceTurn(wav, { words: rest ?? words });
  thereTurn = brain.abortCtl;
  await said;
}
// Changed by a tool (eyebot_use). Answers what the persona should know: it isn't always allowed to listen.
brain.eyebotChange = async (d) => {
  setEyebot(d);
  applyEyebot();
  if (!d || !eyebotSettings()?.listen) return "";
  for (let i = 0; i < 30 && !eyebot.connected; i++) await new Promise((r) => setTimeout(r, 100));
  return !eyebot.connected ? "It doesn't answer right now; it's tried again by itself."
    : eyebot.why === "off" ? "But listening is switched off on that EyeBot: the user can switch it on at its dashboard (Sound)."
    : eyebot.why === "pin" ? "But that EyeBot has a PIN: the user can enter it once on this Facet's Devices page (Listen through)."
    : "";
};

// ---- replay: say the last reply (or greeting) again -----------------------------
// Keeps the audio as it arrives, so a replay is instant and costs the model server nothing.
// A new persona clears it: replaying would put the old voice in the new face.
let take = null, last = null, lastExpr = null;
brain.addEventListener("face", (e) => { lastExpr = e.detail; });
brain.addEventListener("say", (e) => { if (!idleTurn) (take ||= { pcm: [], text: [], expr: lastExpr }).text.push(e.detail); });
brain.addEventListener("audio", (e) => { if (!idleTurn) take?.pcm.push(e.detail); });
brain.addEventListener("state", (e) => { if (e.detail === "thinking") take = null; });
brain.addEventListener("done", () => {
  if (take?.pcm.length) last = { ...take, persona: brain.persona.id };
  take = null;
  showReplay();
});
brain.addEventListener("persona", () => { take = null; last = null; showReplay(); audio.cancelListen(); });
function showReplay() { $("replay").hidden = !powered || !last; }

// ---- idle lines -----------------------------------------------------------------------------
// Now and then, while nothing's going on, the persona says one of its idle_lines (idle.js).
const idleMine = () => JSON.parse(localStorage.getItem("facet.idle") || "{}");
let idleCfg = idleConfig(pack.settings.idle, idleMine());
const idleTimer = new IdleTimer(idleCfg);
let lastIdleLine = null;
brain.addEventListener("state", (e) => { if (!idleTurn && e.detail !== "idle") idleTimer.activity(); });
brain.addEventListener("persona", () => idleTimer.activity());
setInterval(() => {
  if (!powered || talking || face.state !== "idle" || audio.playing || audio.vad) return;
  // Music on: the host talks between songs, so no idle lines; at bedtime it plays for an hour after it was asked for.
  if (hosting || (music.on && !music.paused && (music.wanted() || !inQuietHours(idleCfg.quiet_hours, new Date())))) { idleTimer.activity(); return; }
  if (chatCtl || room.busy) return;                            // another Facet here is talking, or listening to someone
  if (idleTimer.bedtime()) { idleTimer.line(); sleep(true); return; }   // quiet hours: doze off instead
  if (!idleTimer.due() || audio.people) return;                // people are talking here: once they're done
  if (room.music) { idleTimer.line(); return; }                // music from another one here: quiet, too
  const mate = smallTalk() && room.partner();
  if (mate) { idleTimer.line(); startChat(mate); return; }
  const line = pickLine(brain.persona.idle_lines, lastIdleLine);
  idleTimer.line();
  if (!line) return;
  lastIdleLine = line;
  idleTurn = true;
  brain.idle(line);
}, 5000);
brain.addEventListener("done", () => { if (idleTurn) setTimeout(() => { if (face.state !== "speaking") idleTurn = false; }, 0); });

audio.ours = () => room.spokeWithin(1500) || room.music || music.on;

// ---- small talk with another Facet in this room (room.js) ----
// Now and then in place of an idle line: 3 to 5 lines, taking turns. Each line goes to the others
// with whom it's for, as it begins: the one it's for writes and voices its answer meanwhile, and says
// it once the line ends. Anyone talking to either ends it. Not part of anybody's conversation, but both know what was said (room.line, in each turn's note).
const smallTalk = () => localStorage.getItem(SMALLTALK_KEY) !== "0" && !inQuietHours(idleCfg.quiet_hours, new Date());
const selfQuiet = () => powered && !waking && !talking && !audio.vad && !audio.recording && !audio.playing && face.state === "idle"
  && !music.on && !dueReminders.length && !relayed.length;
const chatQuiet = () => selfQuiet() && !room.taken && !room.music && !audio.people;
const CHAT_BEAT = 150;                 // ms between one's last word and the other's first, besides what the news takes
function startChat(mate) {
  dropChat();
  chat = { id: Math.random().toString(36).slice(2, 10), to: mate, turns: room.turns(), lines: [] };
  sayChat(1);
}
function heardChat(e) {
  if (!smallTalk() || !e.text) return;
  if (chat && chat.id !== e.chat) dropChat();
  const got = chatHeard(chat, e);
  chat = got.chat;
  room.chatAt = Date.now();
  if (e.state === "speaking") {                                 // it has only begun: the answer is made ready
    if (got.turn && selfQuiet()) aheadChat(chat, got.turn);
    return;
  }
  if (!got.turn) { dropChat(); return; }
  setTimeout(() => sayChat(got.turn), CHAT_BEAT);
}
// The words for a line, and their sound on its way: { turn, to: what it answers, who, ctl, segs: Promise }.
// The one already under way when it's still the right one.
function aheadChat(c, turn) {
  const to = c.lines.at(-1)?.text || "", had = c.ahead;
  if (had && had.turn === turn && had.to === to && had.who === brain.persona && !had.ctl.signal.aborted) return had;
  had?.ctl.abort();
  const ctl = new AbortController(), time = `It's ${new Date().toLocaleString("en-US", { weekday: "long", hour: "numeric", minute: "2-digit" })}.`;
  const segs = brain.hostLine(chatPrompt({ to: c.to.name, room: settings.facetRoom, time, lines: c.lines, turn, turns: c.turns, before: chatBefore }),
    { ok: (t) => chatOk(t, c.to.name), fallback: "", signal: ctl.signal, live: true });
  segs.catch(() => {});                 // told when it's to be said (sayChat)
  return (c.ahead = { turn, to, who: brain.persona, ctl, segs });
}
let chatBefore = [];
async function sayChat(turn) {
  const c = chat;
  if (!c || chatCtl) return;
  if (!chatQuiet()) { dropChat(); return; }
  room.chatAt = Date.now();
  const { ctl, who, segs: made } = aheadChat(c, turn);
  chatCtl = ctl;
  try {
    const segs = await made;
    if (!segs.length || ctl.signal.aborted || !chatQuiet() || brain.persona !== who) { if (chat === c) dropChat(); return; }
    c.ahead = null;
    const text = segs.map((s) => s.text).join(" ");
    if (turn === 1) chatBefore = [...chatBefore, text].slice(-4);
    c.lines.push({ me: true, text });
    room.note({ who: who.name, text, me: true });
    roomSays = { text: [text], asked: "", secret: false, chat: { to: c.to.client, chat: c.id, turn, turns: c.turns } };   // all of it, from the start
    idleTurn = true;                    // nobody's asked anything: no listening after it, nothing to replay
    console.info(`Small talk with ${c.to.name}:`, text);
    await brain.hostSay(segs);
  } catch (e) {
    if (chat === c) chat = null;
    if (!ctl.signal.aborted) console.warn("Small talk:", e.message);
  } finally { if (chatCtl === ctl) chatCtl = null; }
}
// Someone's turn begins here: no small talk now.
function dropChat() { chatCtl?.abort(); chat?.ahead?.ctl.abort(); chatCtl = null; chat = null; }
brain.addEventListener("state", (e) => { if (e.detail === "thinking") dropChat(); });
brain.addEventListener("persona", dropChat);

// ---- telling the others here, and hearing them ----
brain.addEventListener("turn", (e) => { roomSays = { text: [], ...e.detail, chat: null }; });
brain.addEventListener("say", (e) => { if (!roomSays.chat) roomSays.text.push(e.detail); });
let roomPost = Promise.resolve();
function tellRoom() {
  if ((!settings.facetRoom || !room.mates.length) && !roomSays.chat) return;       // a hello is answered in any room
  const state = !powered ? "idle" : talking || audio.vad || audio.recording || face.state === "listening" ? "listening"
    : audio.playing || face.state === "speaking" ? "speaking" : face.state === "idle" && !chatCtl ? "idle" : "thinking";
  const text = roomSays.secret ? "" : roomSays.text.join(" ");
  const mine = { state, text: state === "speaking" || state === "idle" ? text : "", name: brain.persona.name || brain.persona.id,
    persona: brain.persona.id, music: powered && !!(music.now || music.pending) && !music.paused, open: powered && smallTalk() && !audio.people };
  if (state === "idle" && text) Object.assign(mine, { asked: roomSays.asked });
  if (mine.text) Object.assign(mine, roomSays.chat || {});      // small talk: as it begins, too (heardChat)
  const out = room.tell(mine);
  if (state === "idle") {                                       // said and done: once
    roomSays = { text: [], asked: "", secret: false, chat: null };
    if (text) room.tell({ ...mine, text: "" });                 // its next idle, with no words, is no news
  }
  const base = toolOrigin();
  if (!out || !base) return;
  const url = `${base}/facets/room?${new URLSearchParams({ client: facetName(), room: settings.facetRoom })}`;
  roomPost = roomPost.then(() => fetch(url, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "application/json" },   // in order
    body: JSON.stringify(out), signal: AbortSignal.timeout(4000) })).catch(() => {});
}
setInterval(tellRoom, 100);
function heardRoom(e) {
  room.hear(e);
  if (e.state && e.state !== "idle") idleTimer.activity();
  if (e.state === "speaking" && autoHearing && audio.vad && !talking) {        // that isn't the answer to its question
    audio.cancelListen(); face.setState("idle");
  }
  if (e.state === "listening") {                                // someone's talking to that one: hush, unless it's an answer
    if (chatCtl || chat?.ahead) dropChat();
    if (idleTurn && audio.playing) { brain.abort(); audio.stopPlayback(); chat = null; idleTurn = false; face.setState("idle"); }
  }
  if ((e.state === "idle" || e.state === "speaking") && e.to && e.to.toLowerCase() === facetName().toLowerCase() && e.chat) heardChat(e);
}

// ---- music, with the persona as the radio host (music.js) ------------------------------------
let musicCfg = musicSettings(), musicBase = "", songList = null, songsAt = 0;
let hosting = false;                   // the host is on between two songs, or about to be
let nextLine = null;                   // { key, ctl, segs: Promise }: the host's words for the next change of songs
let songsSince = 0, hostSaid = [], quietAt = 0, musicMsg = "";
const deck = new Deck(audio);
deck.vol = musicCfg.volume;
deck.onEnded = () => songOver();
const music = new Music({ list: listSongs, load: loadSong, deck, on: (e) => {
  if (e === "problem") status("Couldn't play the music: the tool server isn't sending it.", true);
  $("song").hidden = !music.now;
  $("song").textContent = music.now ? [music.now.title, music.now.artist].filter(Boolean).join(", ") : "";
  if (!music.on) face.music = null;
} });
// The songs, from the tool server in use and the others.
function songBases() { return [...new Set([toolOrigin(), ...(shared ? [] : (settings.toolServers || []).map((s) => originOf(s.url)))])].filter(Boolean); }
async function listSongs() {
  if (songList?.length && Date.now() - songsAt < 60000) return songList;
  const got = await songsFrom(songBases(), toolHeaders());
  if (got.length) { songList = got; songsAt = Date.now(); }
  return songList || [];
}
// A song has the same id on a server that keeps copies (facet-mcp's MusicCopy): when the one that listed
// it goes away, the rest of the list plays from there. The one that sent the last song is asked first.
async function loadSong(song) {
  const got = await songFrom([...new Set([musicBase, ...songBases()])], song.id, toolHeaders());
  musicBase = got.base;
  return got.blob;
}
// Whether there's any music to offer, looked at when it wakes and now and then after.
async function findMusic() {
  const any = (await listSongs()).length > 0;
  if (any !== !!brain.music) { brain.music = any ? musicTool : null; if (powered) brain.warmChat(); }
}
setInterval(() => powered && !music.on && findMusic(), 5 * 60000);
function dropLine() { nextLine?.ctl.abort(); nextLine = null; }
function musicLine() {
  if (!music.now && !music.pending) return "";
  const last = music.played.at(-1), next = music.next;
  return `Music on your speaker${music.paused ? " (paused)" : ""}: ${songName(music.now || music.pending)}.`
    + (last && last !== music.now ? ` Before it: ${songName(last)}.` : "") + (music.now && next ? ` Next: ${songName(next)}.` : "");
}
function setMusicVolume(v) {
  musicCfg = { ...musicCfg, volume: Math.round(Math.min(1, Math.max(0, v)) * 100) / 100 };
  localStorage.setItem(MUSIC_KEY, JSON.stringify(musicCfg));
  deck.vol = musicCfg.volume;
}
// Next, stop and the rest, for the tool, the words said and the dashboard. False when there's nothing to do it to.
function musicDo(action) {
  if (!music.on) return false;
  if (action === "stop") { music.stop(); dropLine(); }
  else if (action === "pause") return music.pause();
  else if (action === "resume") return music.resume();
  else if (action === "next") { dropLine(); music.askedAt = Date.now(); music.advance(); }
  else if (action === "previous") { dropLine(); music.askedAt = Date.now(); return music.back(); }
  else if (action === "quieter") setMusicVolume(musicCfg.volume - 0.15);
  else if (action === "louder") setMusicVolume(musicCfg.volume + 0.15);
  else return false;
  return true;
}
brain.quick = (text) => { const c = music.on && quickCommand(text); return !!c && musicDo(c); };
// It moves around (Devices page): "you're in the kitchen now" sets its room, and it answers as usual.
let toldAt = 0, knownRooms = [], roomsAt = 0;
brain.heard = (text) => {
  if (!settings.moves) return;
  const room = toldRoom(text, knownRooms);
  if (!room) return;
  toldAt = Date.now();
  if (room === settings.facetRoom) return;
  settings.facetRoom = room;
  if (own) own.facetRoom = room;
  persist();
  climate = { line: "", at: 0 };                // the last room's
  checkedInAs = "";                             // the tool server and the others hear of it now
};
// The rooms in the house, by what's in them, so it knows one when it's named.
async function learnRooms() {
  const base = settings.moves && Date.now() - roomsAt > 10 * 60_000 && toolOrigin();
  if (!base) return;
  roomsAt = Date.now();
  try {
    const r = await fetch(`${base}/facets`, { headers: toolHeaders(), signal: AbortSignal.timeout(4000) });
    if (r.ok) knownRooms = [...new Set((await r.json()).map((d) => d.room).filter(Boolean))];
  } catch { /* later */ }
}
const INTRO = "Introduce it now as the radio host, in one or two short sentences, with the title and artist as given; it starts when you stop talking. "
  + "Don't make up facts about it, and don't ask a question.";
async function musicTool({ action = "play", query = "", volume } = {}) {
  const has = (songs) => [...new Set(songs.map((s) => s.artist).filter(Boolean))];
  if (action === "play") {
    if (!query && music.paused && music.now) { music.resume(); return "The music is going again. Say only a word or two."; }
    dropLine();
    const got = await music.ask(query);
    if (!got) {
      const all = await listSongs();
      return `There's nothing like "${query}" in the collection. Say so. Some of what there is: ${has(all).slice(0, 15).join(", ")}.`;
    }
    songsSince = 0;
    const more = got.kind === "all" || got.kind === "folder" ? " It's a station: more songs follow until they say stop."
      : got.count > 1 ? ` ${got.count - 1} more like it follow${got.count === 2 ? "s" : ""}.` : "";
    return `Ready: ${songName(got.first)}.${more} ${musicCfg.host === "off" ? "Say only a word or two; it starts when you stop talking." : INTRO}`;
  }
  if (action === "list") {
    const all = await listSongs(), got = query ? findSongs(all, query) : null;
    if (query && !got) return `Nothing like "${query}". Artists: ${has(all).slice(0, 40).join(", ")}.`;
    return got && got.kind !== "all" ? `${got.songs.length}: ${got.songs.slice(0, 25).map(songName).join("; ")}.`
      : `${all.length} songs. Artists: ${has(all).slice(0, 40).join(", ")}. Name a few, not all.`;
  }
  if (action === "volume") {
    if (!Number.isFinite(Number(volume))) return `The music is at ${Math.round(musicCfg.volume * 100)} percent.`;
    setMusicVolume(volume / 100);
    return `The music is at ${Math.round(musicCfg.volume * 100)} percent now.`;
  }
  if (action === "playing") return musicLine() || "No music is on.";
  if (!musicDo(action)) return music.on ? "There's no song to do that to." : "No music is on.";
  if (action === "next" || action === "previous") return music.pending ? `Next: ${songName(music.pending)}. ${INTRO}` : "That was the last one: the music has ended.";
  return "Done. Say only a word or two.";
}
// The host's words for the change from this song to the next, made while this one plays.
const lineKey = (a, b) => `${a.id}>${b.id}@${brain.persona.id}`;
function prepareLine(a, b) {
  const key = lineKey(a, b);
  if (nextLine?.key === key) return nextLine;
  dropLine();
  const ctl = new AbortController();
  const line = { key, ctl };
  line.segs = brain.hostLine(hostPrompt(a, b, { before: hostSaid.slice(-3) }), { ok: (t) => hostOk(t, a, b), fallback: plainHost(a, b), signal: ctl.signal });
  line.segs.catch(() => { if (nextLine === line) nextLine = null; });   // interrupted, or no voice: tried again while there's time
  return (nextLine = line);
}
// A turn begins: it gets the model servers to itself.
brain.addEventListener("state", (e) => { if (e.detail === "thinking" && !hosting) dropLine(); });
const hostDue = () => musicCfg.host === "every" || (musicCfg.host === "some" && (songsSince + 1) % 3 === 0);
const quietNow = () => powered && !waking && !talking && !audio.vad && !audio.recording && !audio.playing && face.state === "idle" && !room.busy;
async function songOver() {
  const played = music.now, due = hostDue();
  const go = music.advance(), next = music.pending;
  if (!go || !played || !next || !due) { songsSince++; return; }
  songsSince++;
  hosting = true;
  try {
    const line = prepareLine(played, next);
    const segs = await Promise.race([line.segs.catch(() => null), new Promise((r) => setTimeout(() => r(null), 5000))]);
    if (!segs && nextLine === line) dropLine();   // not ready (a slow model): the song, rather than a silence
    // Something else going on (someone's talking to it): they come first, and the song just follows.
    if (!segs || !quietNow() || music.pending !== next || nextLine !== line) return;
    nextLine = null;
    hostSaid = [...hostSaid, segs.map((s) => s.text).join(" ")].slice(-3);
    idleTurn = true;                    // nobody's asked anything: no listening after it, nothing to replay
    console.info("On the air:", hostSaid.at(-1));
    await brain.hostSay(segs);
    while (powered && audio.playing) await new Promise((r) => setTimeout(r, 50));
  } finally { hosting = false; }
}
setInterval(() => {
  if (!music.on) { quietAt = 0; return; }
  // Silent while it listens, low under its voice and while it thinks, else full.
  const listening = talking || audio.vad || audio.recording || face.state === "listening";
  const busy = audio.playing || (face.state !== "idle" && face.state !== "asleep") || room.taken;   // or another Facet here is
  deck.level(listening || music.paused ? 0 : busy ? 0.35 : 1);
  if (music.pending && !hosting && quietNow()) {
    quietAt ||= Date.now();
    if (Date.now() - quietAt > 400) { quietAt = 0; music.start(); }
  } else quietAt = 0;
  if (music.now && !music.paused && !hosting && music.queue[0] && deck.left < 60 && hostDue() && quietNow()) prepareLine(music.now, music.queue[0]);
}, 100);
// For the Pi's dashboard (it reads and runs these over the kiosk's debugging port).
window.facetMusic = () => ({ available: !!brain.music, on: music.on, paused: music.paused, hosting, now: music.now, next: music.next,
  at: Math.round(deck.at), length: Math.round(deck.length), volume: musicCfg.volume, host: musicCfg.host, songs: songList?.length || 0, message: musicMsg });
window.facetMusicDo = async (action, query = "") => {
  musicMsg = "";
  if (!powered) { musicMsg = "The face is asleep: wake it first."; return window.facetMusic(); }
  if (action === "play") {
    dropLine();
    if (!(await music.ask(query))) musicMsg = `Nothing like “${query}”.`;
  } else musicDo(action);
  return window.facetMusic();
};

// ---- reminders, and the other Facets ---------------------------------------------------------
// The tool server keeps reminders (reminder_set). Every Facet that's on asks for due ones;
// each is handed out once, so whichever asks first says it, at the next quiet moment.
// The same poll checks in with the tool server as a Facet (POST /facets/claim): this face's name,
// room, persona and whether it's asleep. It answers with messages other Facets' personas left
// for this one (facet_tell), said in this persona's words, and who else is on, for each turn's
// note. It also checks in at once when the persona changes or the face wakes.
const REMINDER_POLL_MS = 20000;
const defaultFacetName = invokeAvailable() ? "Desktop" : shared ? "Shared screen" : "Browser";
const facetName = () => settings.facetName || defaultFacetName;
function invokeAvailable() { return !!window.__TAURI__?.core?.invoke; }
function reminderBase() {
  if (shared) return shared.toolServers.length ? location.origin + "/_api/mcp-origin" : "";
  return brain.toolServers.origin;              // the tool server in use (toolservers.js)
}
const dueReminders = [];
let batterySays = "";        // "My battery is down to ...": said at a quiet moment too (checkBattery)
let reminderWait = null;
const relayed = [];          // [{from, message, urgent}] from other Facets, said at a quiet moment
async function pollReminders() {
  const base = reminderBase();
  if (!base) return;
  // A shared page goes through the app's relay, which adds the key itself.
  const headers = toolHeaders();
  const client = encodeURIComponent(facetName());
  try {
    const q = new URLSearchParams({ client: facetName(), persona: brain.persona.id, pname: brain.persona.name || brain.persona.id,
      room: settings.facetRoom || "", asleep: String(!powered), camera: String(!!(camCfg.share && hasWebcam && followCam())) });
    const r = await fetch(`${base}/facets/claim?${q}`, { method: "POST", headers });
    if (r.ok) {
      const got = await r.json();
      brain.others = Array.isArray(got.others) ? got.others : [];
      brain.eyebots = Array.isArray(got.eyebots) ? got.eyebots : [];
      room.setMates(got.mates);
      peopleElsewhere = Array.isArray(got.people) ? got.people : [];
      relayed.push(...(got.messages || []).filter((m) => m?.message));
    }
  } catch (e) {
    brain.others = [];                          // an older tool server, or unreachable
    if (e instanceof TypeError && !shared) toolFailover(base);
  }
  if (powered) {
    try {
      const r = await fetch(`${base}/reminders/claim?client=${client}`, { method: "POST", headers });
      if (r.ok) dueReminders.push(...(await r.json()).map((x) => x.text).filter(Boolean));
    } catch { /* tool server unreachable: ask again next time */ }
  }
  sayReminders();
}
let checkedInAs = "";
function checkInNow() {           // the persona changed, or the face woke: don't wait for the poll
  const now = `${brain.persona.id}|${powered}`;
  if (now !== checkedInAs) { checkedInAs = now; pollReminders(); }
}
function sayReminders() {
  // Something urgent from another Facet wakes this one (like a tap); the rest waits for waking.
  if (!powered && relayed.some((m) => m.urgent)) { wakeForMessage(); return; }
  if (!powered || (!dueReminders.length && !relayed.length && !batterySays) || reminderWait) return;
  if (face.state !== "idle" || audio.playing || room.busy) {     // don't talk over a turn in progress, here or on another Facet in the room
    reminderWait = setTimeout(() => { reminderWait = null; sayReminders(); }, 1000);
    return;
  }
  if (batterySays) { const line = batterySays; batterySays = ""; brain.remind([], line).then(() => setTimeout(sayReminders, 500)); return; }
  if (dueReminders.length) { brain.remind(dueReminders.splice(0)); return; }
  const m = relayed.shift();
  brain.relay(m.from, m.message).then(() => setTimeout(sayReminders, 500));
}
setInterval(pollReminders, REMINDER_POLL_MS);
setInterval(checkInNow, 1000);
setInterval(learnRooms, 5000);
function replay() {
  if (!powered || !last || last.persona !== brain.persona.id) return;
  if (audio.vad) { audio.cancelListen(); face.setState("idle"); }   // waiting for an answer: replay instead
  if (face.state === "thinking" || face.state === "listening") return;   // don't talk over a turn in progress
  audio.stopPlayback();
  face.setState("speaking");
  if (last.expr) face.setExpression(last.expr);
  if (showCaptions) caption(last.text.join(" "), 8000);
  toEyebot();
  for (const pcm of last.pcm) audio.play(pcm, pack.settings.tts.sample_rate);
  idleWhenQuiet();
}
$("replay").onclick = (e) => { e.currentTarget.blur(); replay(); };

// What the face is doing, for a piFacet's little OLED (pifacet/oled.py reads it over the kiosk's
// debugging port): its state, the persona, and the sound levels that move its mouth and mic ring.
window.facetState = () => ({ state: face.state, persona: brain.persona?.name || "", level: face.audioLevel || 0,
  mic: face.micLevel || 0, awake: powered, people: audio.people, voiceGaps: audio.gaps });
// lip-sync + mic level, every frame
(function tick() {
  audio.sample();
  face.audioLevel = audio.playing ? audio.level : 0;
  face.audioBright = audio.bright;
  face.micLevel = audio.micLevel;
  if (music.on) face.music = music.now && !music.paused ? deck.beat() : null;
  requestAnimationFrame(tick);
})();

// ---- model servers: what each one holds ------------------------------------------------
const servers = brain.servers;
let checking = null;
async function checkServers() {
  $("srv-check").classList.add("busy");
  checking ||= servers.refresh().finally(() => { checking = null; });
  await checking;
  $("srv-check").classList.remove("busy");
  if (!shared && adoptLegacyPicks(settings, servers)) persist();   // an old save's picks, onto their servers
  renderServers();
}
// On a fallback server: look again now and then, to go back to the primary once it answers.
let fellBackFrom = null;
setInterval(() => {
  // back on the primary: it reads the prompt and tools ahead of the next question
  if (powered && servers.onFallback && !checking) checkServers().then(() => { noteServer(); brain.warmChat(); });
}, 60000);
// Says so when the server in use changes (a fallback, or back to the primary).
function noteServer() {
  const now = servers.active?.url || null;
  if (fellBackFrom && now === servers.inUse[0]?.url) status(`Back on ${hostOf(now)}.`);
  fellBackFrom = servers.onFallback ? servers.inUse[0].url : null;
}
brain.addEventListener("server", (e) => {
  if (powered) brain.warmChat();
  status(`${hostOf(e.detail.from)} isn't answering: using ${hostOf(e.detail.to)}.`);
  fellBackFrom = servers.inUse[0]?.url || null;
  renderServers();
});

// A server that stopped answering may only have a new address (DHCP gave it another one).
// The desktop app can scan the network for the server with the same models, and follow it.
let lastScan = null;
const canScan = !!window.__TAURI__?.core?.invoke && !shared;
async function scanNetwork() {
  const found = await window.__TAURI__.core.invoke("scan_servers");
  lastScan = found.map((f) => ({ url: f.url, models: f.models.map((m) => m.id), raw: f.models }));
  return lastScan;
}
async function followMoved() {
  const lost = servers.report().filter((s) => s.ok === false).map((s) => s.url);
  if (!canScan || !lost.length) return [];
  status("Looking for the model server on the network…");
  const found = await scanNetwork().catch(() => []);
  const moved = [];
  for (const url of lost) {
    const to = movedTo(url, found);
    if (!to || settings.servers.some((x) => x.url === to)) continue;
    renameServer(settings, url, to);
    moved.push(hostOf(to));
  }
  if (moved.length) { persist(); await checkServers(); }
  return moved;
}

// ---- power on: waking (the hidden #power button is what wakes it, by tap or by code) ------------
let powered = false, waking = false;
// Another persona: the chat model reads its prompt and tools ahead of its first question.
brain.addEventListener("persona", () => { if (powered) setTimeout(() => brain.warmChat(), 1500); });   // after its greeting starts
$("power").onclick = async () => {
  if (waking) return;
  waking = true;
  try { await powerOn(); } finally { waking = false; called = null; }
  applyWake();
};
async function powerOn() {
  await audio.start();
  await checkServers();
  const moved = await followMoved();
  if (!servers.anyOk) {
    const where = servers.inUse.map((s) => hostOf(s.url)).join(", ") || "none set";
    status(`Can't reach the model server (${where}). Check Settings ⚙.`, true);
    face.setState("asleep");          // still asleep: the next tap tries again
    return;
  }
  powered = true;
  applyEyebot();
  if (sleptAt && (bedtimeSleep || Date.now() - sleptAt > FRESH_AFTER)) brain.forgetConversation();
  sleptAt = 0;
  $("sleep").hidden = false;
  face.setState("idle");
  const chat = brain.chatModel(), stt = brain.sttModel(), host = hostOf(servers.active.url);
  const hasStt = servers.has(stt);
  if (!brain.ttsModel()) status(noModelMessage(brain.ttsModels, brain.ttsPick, host), true);
  else if (!servers.has(chat)) status(`The chat model “${chat}” isn't on ${host}. Load it, or pick another for that server in Settings ⚙.`, true);
  else if (moved.length) status(`Found the model server at its new address: ${moved.join(", ")}.`);
  else if (servers.onFallback) status(`${hostOf(servers.inUse[0].url)} isn't answering: using ${host}.`);
  else if (!hasStt) status(`Voice input needs the speech-to-text model “${stt}” on ${host}. Typing works now.`);
  else status(document.body.classList.contains("kiosk") ? "Hold the face to talk." : "Hold the button or Space to talk.");
  noteServer();
  brain.startKeepalive(120000, hasStt);
  // The tool server in use, connected now; then the chat model reads the persona's prompt and
  // tools ahead of the first question (on a Pi that's most of the wait).
  checkTools().then(() => brain.tools()).then(() => { refreshClimate(); return powered && brain.warmChat(); });
  if (called) { const c = called; called = null; wakeQuietly = false; answerCall(c); }   // by name
  else if (wakeQuietly) { wakeQuietly = false; sayArrival(); }   // woken by someone coming in: greet them, not a hello to the room
  else brain.greet(brain.persona.id);
  findMusic();
  sayReminders();          // any that arrived just before it went to sleep
  applyCamera();           // camera following, and the note on whether the chat model can see
}

// ---- sleep: the sleeping face, quiet and off the mic ------------------------------------------------
// Reminders aren't fetched while asleep: they wait on the tool server for the next wake
// (or for another Facet that's on).
// bedtime: put to sleep by quiet hours, so it wakes when they end (not when put to sleep by hand).
let sleptAtBedtime = false;
// Woken after bedtime, or after sleeping this long: the conversation starts fresh (a nap after
// the room was empty a few minutes keeps it). Memory of the user is kept either way.
const FRESH_AFTER = 3 * 3600000;
let sleptAt = 0, bedtimeSleep = false;
const ASLEEP = "Asleep. Tap the face, Talk or Space to wake.";
function sleep(bedtime = false) {
  if (!powered) return;
  powered = false;
  sleptAtBedtime = bedtime === true;
  sleptAt = Date.now();
  bedtimeSleep = sleptAtBedtime;
  applyEyebot(); thereTurn = null; thereUntil = 0;
  talking = false; $("talk").classList.remove("on");
  brain.abort(); audio.stopPlayback(); audio.cancelListen(); audio.recording = false;
  if (!wakeWanted()) audio.disableMic();          // a name can wake it: the mic stays on for that
  applyWake();
  brain.stopKeepalive();
  applyCamera();           // the camera goes off with the mic (unless it's noticing who comes and goes)
  clearTimeout(reminderWait); reminderWait = null;
  endLookup();
  $("caption").classList.remove("show");
  hidePicture();
  music.stop(); dropLine();
  face.setState("asleep");
  $("sleep").hidden = true;
  showReplay();
  // The sleeping face shows (breathing, z's). A tap on the face, the Talk button or Space wakes
  // it, as a tap does on the board.
  status(ASLEEP);
  brain.writeDiaries(0);      // the conversation is over
}
// Asleep: wake and greet.
const asleep = () => !powered && face.state === "asleep";
function wake() { if (asleep()) $("power").click(); }
// An urgent message from another Facet: wake as a tap does; powerOn says the message after greeting.
function wakeForMessage() { if (asleep() && !waking) wake(); }
$("sleep").onclick = (e) => { e.currentTarget.blur(); sleep(); };
// Morning: asleep since bedtime and quiet hours are over: wake (and greet).
setInterval(() => {
  if (powered || !sleptAtBedtime || inQuietHours(idleCfg.quiet_hours, new Date())) return;
  sleptAtBedtime = false;
  $("power").click();
}, 30000);

// ---- push-to-talk -------------------------------------------------------------
let talking = false;
// Music on: a quick tap is enough. The music holds, it listens for a request, then plays on.
let tapped = 0;
async function tapListen() {
  dropLine();
  face.setState("listening");
  const r = await audio.listen({ waitMs: listenCfg.wait_ms ?? 5000, ...DONE });
  if (r === "end") {
    const { wav, seconds } = audio.stopRecording();
    if (seconds >= 0.3) { brain.voiceTurn(wav); return; }
  }
  if (r !== "cancel" && face.state === "listening") face.setState("idle");
}
async function talkStart() {
  if (asleep()) { wake(); return; }     // this press only wakes it; talking comes after the greeting
  if (!powered || talking) return;
  tapped = music.on && !audio.vad ? Date.now() : 0;    // a second tap while it listens: back to the music
  talking = true;
  if (music.on) deck.level(0);
  $("talk").classList.add("on");
  try { await audio.enableMic(); } catch (e) {
    status(e.name === "NotFoundError" ? "No microphone: plug one in, then hold again."
      : `Microphone unavailable: ${e.message}. Use http://localhost or https.`, true);
    talking = false; $("talk").classList.remove("on"); return;
  }
  if (!powered) { applyWake(); talking = false; return; }   // put to sleep while the permission prompt was up
  if (!talking) return;                           // released while the permission prompt was up
  brain.abort(); audio.stopPlayback();             // barge-in
  audio.startRecording();
  face.setState("listening");
}
function talkStop() {
  if (!talking) return;
  talking = false;
  $("talk").classList.remove("on");
  if (!audio.recording) return;
  typedLast = false;
  const { wav, seconds } = audio.stopRecording();
  if (tapped && Date.now() - tapped < 400) { tapListen(); return; }
  if (seconds < 0.3) { face.setState("idle"); return; }
  brain.voiceTurn(wav);
}
const talk = $("talk");
talk.addEventListener("pointerdown", (e) => { talk.setPointerCapture(e.pointerId); talkStart(); });
talk.addEventListener("pointerup", talkStop);
talk.addEventListener("pointercancel", talkStop);
// Tapping-and-holding the face itself also talks (mirrors the device touchscreen).
$("face").addEventListener("pointerdown", (e) => { $("face").setPointerCapture(e.pointerId); talkStart(); });
$("face").addEventListener("pointerup", talkStop);

// The next or previous persona (arrow keys, the kiosk's corner arrows): it greets when on, and
// just takes the screen while asleep.
function stepPersona(dir) {
  const n = pack.personas.length;
  if (n < 2) return;
  const i = pack.personas.findIndex((p) => p.id === brain.persona.id);
  const next = pack.personas[(i + dir + n) % n];
  swipeDir = dir;
  if (powered) { audio.stopPlayback(); brain.greet(next.id); }
  else brain.setPersona(next.id);
}
for (const [id, dir] of [["prevPersona", -1], ["nextPersona", 1]]) {
  const b = $(id);
  b.hidden = pack.personas.length < 2;
  b.addEventListener("pointerdown", (e) => e.stopPropagation());   // not a tap on the face
  b.onclick = (e) => { e.stopPropagation(); b.blur(); stepPersona(dir); };
}
document.body.classList.toggle("steps", pack.personas.length > 1);

addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.code === "Space") {
    e.preventDefault();
    // A focused button (e.g. a persona chip you just clicked) would also "click" on Space.
    if (document.activeElement?.tagName === "BUTTON") document.activeElement.blur();
    if (!e.repeat) talkStart();
  }
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") stepPersona(e.key === "ArrowRight" ? 1 : -1);
  if (e.key.toLowerCase() === "r" && !e.repeat && !e.ctrlKey && !e.metaKey) replay();
  const k = Number(e.key);
  if (k >= 1 && k <= Object.keys(EXPRESSIONS).length) face.setExpression(Object.keys(EXPRESSIONS)[k - 1]);
});
addEventListener("keyup", (e) => { if (e.code === "Space" && e.target.tagName !== "INPUT") { e.preventDefault(); talkStop(); } });

$("say").onsubmit = (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text || !powered) return;
  $("text").value = "";
  typedLast = true;
  audio.cancelListen();
  audio.stopPlayback();
  status(`You: “${text}”`);
  brain.textTurn(text);
};

// ---- drawer: settings -------------------------------------------------------------
$("gear").onclick = () => {
  $("drawer").hidden = !$("drawer").hidden;
  if (!$("drawer").hidden && !servers.checked) checkServers();   // fill in what each server holds
  if (!$("drawer").hidden && !toolHub.checked) checkTools();
};
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});
const JOBS = { chat: "Chat", tts: "Voice", stt: "Speech-to-text" };

// "Chat: qwen4, gemma4-e2b · Voice: Qwen3-TTS-12Hz-0.6B-Base-8bit" (embeddings and other kinds left out)
function summary(models) {
  const line = el("div", "models");
  for (const kind of Object.keys(JOBS)) {
    const ids = models.filter((m) => m.kind === kind).map((m) => m.id);
    if (!ids.length) continue;
    if (line.childNodes.length) line.append(" · ");
    line.append(el("b", "", JOBS[kind] + ": "), ids.join(", "));
  }
  if (!line.childNodes.length) line.textContent = "No chat, voice or speech-to-text models.";
  return line;
}

// ---- model servers: each with its address, key and model picks ----
function renderServers() {
  const list = servers.report(), active = servers.active?.url;
  const using = new Set(servers.inUse.map((s) => s.url));
  $("srv-list").replaceChildren(...list.map((s, i) => {
    const li = el("li", "srv");
    li.append(el("span", "dot" + (s.ok ? " ok" : s.ok === false ? " bad" : "")));
    const name = el("div", "host", shared ? `Server ${i + 1}` : hostOf(s.url));
    if (s.url === active && s.ok) name.append(el("small", "tag", "in use here"));
    else if (!using.has(s.url) && !shared) name.append(el("small", "", "off here"));
    if (shared) name.append(el("small", "", "relayed by the Facet app"));
    else if (s.key) name.append(el("small", "", "key set"));
    if (!shared && s.url !== hostOf(s.url)) name.title = s.url;
    li.append(name);
    const acts = el("span", "acts");
    if (!shared) {
      const key = el("button", "mini");
      key.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14 9l2 2"/></g></svg>';
      key.title = key.ariaLabel = `${s.key ? "Change" : "Set"} the key for ${hostOf(s.url)}`;
      key.onclick = () => editKey(li, s.url);
      acts.append(key);
      if (list.length > 1) {
        const rm = el("button", "mini", "×");
        rm.title = rm.ariaLabel = `Remove ${hostOf(s.url)}`;
        rm.onclick = () => removeServer(s.url);
        acts.append(rm);
      }
    }
    li.append(acts);
    li.append(s.ok ? summary(s.models) : el("div", "models" + (s.ok === false ? " err" : ""),
      s.ok === false ? `Not answering (${s.error}).` : "Checking…"));
    if (s.ok || s.chat || s.stt || s.tts) li.append(pickers(settings.servers[i], s));
    return li;
  }));
  if (!list.length) $("srv-list").append(el("li", "hint", "No model servers yet: add one, or scan the network."));
  const note = $("srv-note");
  const a = servers.active, missing = [];
  if (servers.checked && a && servers.state.get(a.url)?.ok) {
    if (!servers.has(brain.chatModel())) missing.push("chat");
    if (!servers.has(brain.sttModel())) missing.push("speech-to-text");
    if (!brain.ttsModel()) missing.push("voice");
  }
  note.classList.toggle("err", missing.length > 0 || (servers.checked && !servers.anyOk));
  note.textContent = !servers.checked || !a ? ""
    : !servers.anyOk ? `None of this computer's servers is answering.`
    : missing.length ? `${hostOf(a.url)} has no ${missing.join(", ")} model: pick one on its card.`
    : `This computer uses ${hostOf(a.url)}` + (servers.onFallback ? ` (${hostOf(servers.inUse[0].url)} isn't answering).` : ".");
}

// A server's three picks: its models of each kind, "Default (…)" first. A pick the server
// doesn't hold (anymore) stays, marked.
const PICKS = [["chat", "Chat"], ["stt", "Speech-to-text"], ["tts", "Voice"]];
function pickers(entry, s) {
  const box = el("div", "picks");
  for (const [job, label] of PICKS) {
    const ids = s.ok ? s.models.filter((m) => m.kind === job).map((m) => m.id) : null;
    const dflt = defaultModel(job, ids, job === "chat" ? pack.settings.llm.model : job === "stt" ? pack.settings.stt.model : "");
    const sel = el("select");
    sel.ariaLabel = `${label} on ${hostOf(s.url)}`;
    const name = job === "tts" ? (id) => (clones(id) ? `${id} (clones voices)` : id) : (id) => id;
    sel.append(new Option(dflt ? `Default (${name(dflt)})` : `Default (${job === "tts" ? `${TTS_LABEL} Base` : "none"}): not on this server`, ""));
    for (const id of ids || []) sel.append(new Option(name(id), id));
    if (entry[job] && !(ids || []).includes(entry[job])) sel.append(new Option(`${entry[job]}${ids ? ": not on this server" : ""}`, entry[job]));
    sel.value = entry[job] || "";
    sel.disabled = !!shared;
    sel.onchange = () => { entry[job] = sel.value; persist(); renderServers(); if (powered) brain.warmChat(); };
    box.append(el("span", "", label), sel);
  }
  return box;
}

function editKey(li, url) {
  if (li.querySelector(".keyrow")) return li.querySelector(".keyrow input").focus();
  const entry = settings.servers.find((x) => x.url === url);
  const row = el("form", "keyrow");
  const input = el("input");
  input.type = "password"; input.placeholder = "API key (empty: none)"; input.value = entry.key || "";
  input.autocomplete = "off"; input.ariaLabel = `Key for ${hostOf(url)}`;
  const ok = el("button", "", "Save"); ok.type = "submit";
  row.onsubmit = (e) => { e.preventDefault(); entry.key = input.value.trim(); persist(); checkServers(); };
  row.append(input, ok);
  li.append(row);
  input.focus();
}

// "192.168.1.5:1234" -> "http://192.168.1.5:1234/v1": the OpenAI-style API base.
function normalize(input) {
  let u = input.trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  try {
    const url = new URL(u);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/v1";
    return url.toString().replace(/\/$/, "");
  } catch { return ""; }
}
function addServer(url, key = "") {
  if (settings.servers.some((s) => s.url === url)) return false;
  settings.servers.push(serverEntry({ url, key }));
  if (Array.isArray(settings.order)) settings.order.push(url);   // a new one is in this computer's list, last
  persist();
  checkServers();
  return true;
}
function removeServer(url) {
  settings.servers = settings.servers.filter((s) => s.url !== url);
  if (Array.isArray(settings.order)) settings.order = settings.order.filter((u) => u !== url);
  persist();
  renderServers();
}
$("srv-check").onclick = (e) => { e.currentTarget.blur(); checkServers(); };
$("srv-add").onsubmit = (e) => {
  e.preventDefault();
  const url = normalize($("srv-url").value);
  const msg = $("srv-msg");
  msg.classList.toggle("err", !url);
  if (!url) { msg.textContent = "That isn't a server address. Try something like 192.168.1.50:1234."; return; }
  if (!addServer(url, $("srv-key").value.trim())) { msg.textContent = `${hostOf(url)} is already on the list.`; return; }
  msg.textContent = "";
  showAddForm(false);
};
function showAddForm(on) {
  $("srv-add").hidden = !on;
  $("srv-actions").hidden = on;
  $("srv-url").value = $("srv-key").value = "";
  if (on) $("srv-url").focus();
  else $("srv-msg").textContent = "";
}
$("srv-new").onclick = () => showAddForm(true);
$("srv-cancel").onclick = () => showAddForm(false);

// Scan (desktop app): servers on this network that aren't on the list yet, each with Add.
$("srv-scan").hidden = !canScan;
$("srv-scan").onclick = async (e) => {
  const btn = e.currentTarget, msg = $("srv-msg");
  btn.disabled = true; btn.textContent = "Scanning…";
  msg.classList.remove("err"); msg.textContent = "";
  try {
    // New ones only, and only those with something Facet can use (not just embeddings).
    const found = (await scanNetwork()).filter((f) => !settings.servers.some((s) => s.url === f.url)
      && f.raw.some((m) => kindOf(m) !== "other"));
    msg.textContent = found.length ? `Found ${found.length} more on the network:` : "No other model servers found on this network.";
    $("scan-list").hidden = !found.length;
    $("scan-list").replaceChildren(...found.map((f) => {
      const li = el("li", "srv");
      li.append(el("span", "dot ok"), el("div", "host", hostOf(f.url)));
      const add = el("button", "add", "Add");
      add.onclick = () => { addServer(f.url); li.remove(); if (!$("scan-list").children.length) { $("scan-list").hidden = true; msg.textContent = ""; } };
      li.append(add, summary(f.raw.map((m) => ({ id: m.id, kind: kindOf(m) }))));
      return li;
    }));
  } catch (err) {
    msg.classList.add("err");
    msg.textContent = `The scan failed: ${err}`;
  }
  btn.disabled = false; btn.textContent = "Scan network";
};
if (shared) $("srv-actions").hidden = true;

renderServers();

// ---- tool servers: each with its address and key ----
const toolHub = brain.toolServers;
let checkingTools = null, toolFellBack = null;
async function checkTools() {
  $("tsrv-check").classList.add("busy");
  checkingTools ||= toolHub.refresh().finally(() => { checkingTools = null; });
  await checkingTools;
  $("tsrv-check").classList.remove("busy");
  noteTool();
  renderTools();
}
// Says so when the tool server in use changes, and connects to the new one at once.
function noteTool(from) {
  const now = toolHub.url;
  if (from && now && now !== from) status(`${toolName(from)} isn't answering: tools from ${toolName(now)}.`);
  else if (toolFellBack && now === toolHub.inUse[0]?.url) status(`Tools back on ${toolName(now)}.`);
  toolFellBack = toolHub.onFallback ? toolHub.inUse[0].url : null;
  if (powered && brain.toolsFor?.url !== now) brain.tools();
}
// A call to the tool server got no answer: on to the next one (with fallback on).
async function toolFailover(url) {
  if (toolHub.inUse.length < 2 || checkingTools) return;
  if (await toolHub.failover(url)) { noteTool(url); renderTools(); }
}
brain.addEventListener("toolserver", (e) => { noteTool(e.detail.from); renderTools(); });
setInterval(() => { if (powered && toolHub.onFallback && !checkingTools) checkTools(); }, 60000);

// "toolbox.local:8282" plus the path when it isn't the usual /voice/mcp.
function toolName(url) {
  try { const u = new URL(url); return u.host + (/^\/voice\/(mcp|sse)$/.test(u.pathname) ? "" : u.pathname); } catch { return url; }
}
function renderTools() {
  const list = toolHub.report(), active = toolHub.url;
  const using = new Set(toolHub.inUse.map((s) => s.url));
  $("tsrv-list").replaceChildren(...list.map((s, i) => {
    const li = el("li", "srv");
    li.append(el("span", "dot" + (s.ok ? " ok" : s.ok === false ? " bad" : "")));
    const name = el("div", "host", shared ? `Tool server ${i + 1}` : toolName(s.url));
    if (s.url === active && s.ok) name.append(el("small", "tag", "in use here"));
    else if (!using.has(s.url) && !shared) name.append(el("small", "", "off here"));
    if (shared) name.append(el("small", "", "relayed by the Facet app"));
    else if (s.key) name.append(el("small", "", "key set"));
    if (!shared) name.title = s.url;
    li.append(name);
    const acts = el("span", "acts");
    if (!shared) {
      const key = el("button", "mini");
      key.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M11 12l9-9M17 6l3 3M14 9l2 2"/></g></svg>';
      key.title = key.ariaLabel = `${s.key ? "Change" : "Set"} the key for ${toolName(s.url)}`;
      key.onclick = () => editToolKey(li, s.url);
      const rm = el("button", "mini", "×");
      rm.title = rm.ariaLabel = `Remove ${toolName(s.url)}`;
      rm.onclick = () => removeTool(s.url);
      acts.append(key, rm);
    }
    li.append(acts);
    li.append(el("div", "models" + (s.ok === false ? " err" : ""),
      s.ok ? (s.url === active && brain.toolNames ? `${brain.toolNames.size} tools${s.tools != null && s.tools !== brain.toolNames.size ? ` (of ${s.tools})` : ""}.`
        : s.tools != null ? `${s.tools} tools.` : "Answering.")
        : s.ok === false ? `Not answering (${s.error}).` : toolHub.checked ? "" : "Checking…"));
    return li;
  }));
  if (!list.length) $("tsrv-list").append(el("li", "hint", "No tool servers: personas answer without tools, memory or reminders."));
  const note = $("tsrv-note"), a = toolHub.active;
  note.classList.toggle("err", toolHub.checked && !!a && !toolHub.anyOk);
  note.textContent = !toolHub.checked || !a || shared ? ""
    : !toolHub.anyOk ? "None of this computer's tool servers is answering."
    : `This computer uses ${toolName(a.url)}` + (toolHub.onFallback ? ` (${toolName(toolHub.inUse[0].url)} isn't answering).` : ".");
}
function editToolKey(li, url) {
  if (li.querySelector(".keyrow")) return li.querySelector(".keyrow input").focus();
  const entry = settings.toolServers.find((x) => x.url === url);
  const row = el("form", "keyrow");
  const input = el("input");
  input.type = "password"; input.placeholder = "Key (empty: none)"; input.value = entry.key || "";
  input.autocomplete = "off"; input.ariaLabel = `Key for ${toolName(url)}`;
  const ok = el("button", "", "Save"); ok.type = "submit";
  row.onsubmit = (e) => { e.preventDefault(); entry.key = input.value.trim(); persist(); checkTools(); };
  row.append(input, ok);
  li.append(row);
  input.focus();
}
// "192.168.1.10:8282" -> "http://192.168.1.10:8282/voice/mcp" (a bare address gets the usual path).
function normalizeTool(input) {
  let u = input.trim();
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  try {
    const url = new URL(u);
    if (url.pathname === "/" || url.pathname === "") url.pathname = "/voice/mcp";
    return url.toString().replace(/\/$/, "");
  } catch { return ""; }
}
function removeTool(url) {
  settings.toolServers = settings.toolServers.filter((s) => s.url !== url);
  if (Array.isArray(settings.toolOrder)) settings.toolOrder = settings.toolOrder.filter((u) => u !== url);
  persist();
  renderTools();
  noteTool();
}
$("tsrv-check").onclick = (e) => { e.preventDefault(); e.currentTarget.blur(); checkTools(); };
$("tsrv-add").onsubmit = (e) => {
  e.preventDefault();
  const url = normalizeTool($("tsrv-url").value), msg = $("tsrv-msg");
  msg.classList.toggle("err", !url);
  if (!url) { msg.textContent = "That isn't a server address. Try something like 192.168.1.10:8282."; return; }
  if (settings.toolServers.some((s) => s.url === url)) { msg.textContent = `${toolName(url)} is already on the list.`; msg.classList.add("err"); return; }
  settings.toolServers.push(toolEntry({ url, key: $("tsrv-key").value.trim() }));
  if (Array.isArray(settings.toolOrder)) settings.toolOrder.push(url);   // in this computer's list, last
  persist();
  showToolForm(false);
  checkTools();
};
function showToolForm(on) {
  $("tsrv-add").hidden = !on;
  $("tsrv-actions").hidden = on;
  $("tsrv-url").value = $("tsrv-key").value = "";
  if (on) $("tsrv-url").focus();
  else $("tsrv-msg").textContent = "";
}
$("tsrv-new").onclick = () => showToolForm(true);
$("tsrv-cancel").onclick = () => showToolForm(false);
if (shared) {
  $("people-link").hidden = $("integrations-link").hidden = true;   // they change the tool server
  $("tsrv-actions").hidden = true;
}
renderTools();

// ---- settings sections: collapsible, remembered ----
const FOLDS = "facet.settings-folds";
const folded = new Set(JSON.parse(localStorage.getItem(FOLDS) || "[]"));
for (const d of document.querySelectorAll("#drawer details.d-sec")) {
  d.open = !folded.has(d.id);
  d.addEventListener("toggle", () => {
    if (d.open) folded.delete(d.id); else folded.add(d.id);
    localStorage.setItem(FOLDS, JSON.stringify([...folded]));
  });
}
// The refresh button sits in its section's header: clicking it checks, it doesn't fold.
$("srv-check").addEventListener("click", (e) => e.preventDefault());

// ---- sound & display ----
// Set on the Devices page (This computer) and kept in localStorage; applied here at start and
// again whenever that page saves one (the storage event, below).
const GIF_RATINGS = ["g", "pg", "pg-13", "r", "off"];
const gifRating = () => GIF_RATINGS.includes(localStorage.getItem("facet.gifs")) ? localStorage.getItem("facet.gifs") : "g";
face.switchFx = localStorage.getItem("facet.switch") === "fade" ? "fade" : "swipe";
face.reveal();             // the first sight of it fades up too
const LOCAL = {
  [WAKE_KEY]: () => { wakeCfg = wakeSettings(); applyWake(); },   // the Pi's dashboard, Wake word
  [EYEBOT_KEY]: () => applyEyebot(),
  "facet.volume": () => audio.setVolume(Number(localStorage.getItem("facet.volume") ?? 1)),
  [MUSIC_KEY]: () => { musicCfg = musicSettings(); deck.vol = musicCfg.volume; },
  "facet.captions": () => {
    showCaptions = localStorage.getItem("facet.captions") !== "0";
    if (!showCaptions) $("caption").classList.remove("show");
  },
  "facet.toolsMode": () => { if (powered) brain.warmChat(); },   // set on the Devices page: the new tools read ahead
  "facet.switch": () => { face.switchFx = localStorage.getItem("facet.switch") === "fade" ? "fade" : "swipe"; },
  "facet.idle": () => { Object.assign(idleCfg, idleConfig(pack.settings.idle, idleMine())); idleTimer.line(); },
  "facet.followup": () => {
    autoListen = localStorage.getItem("facet.followup") !== "0";
    if (!autoListen && audio.vad) { audio.cancelListen(); face.setState("idle"); }
  },
  "facet.framed": () => document.body.classList.toggle("framed", localStorage.getItem("facet.framed") === "1"),
  "facet.round": () => { const on = localStorage.getItem("facet.round") === "1"; $("bezel").classList.toggle("round", on); face.round = on; },
};
LOCAL["facet.framed"](); LOCAL["facet.round"]();
// ---- cameras: looking, and eyes that follow you ------------------------------------------
// Both off until turned on here. This computer's webcams are kept here: the look tool uses the
// one the persona picks (the first, facing you, unless asked about another); with following
// off, a webcam is on for about a second per look. Following uses one of them, and keeps it on
// while the face is awake (never while asleep). The house's cameras (network cameras, ESP32
// camera nodes) live on the tool server, for every Facet: listed with camera_list, added with
// camera_register, removed with camera_forget; personas look through them with camera_look.
const camSupported = !!navigator.mediaDevices?.getUserMedia;
const savedCam = JSON.parse(localStorage.getItem("facet.camera") || "{}");
const camCfg = { look: false, follow: false, presence: false, share: true, followId: "", ...savedCam,
  cameras: savedCam.cameras ? cleanCameras(savedCam.cameras) : DEFAULT_CAMERAS.map((c) => ({ ...c })) };
// Offered to the other Facets only when there is one (a webcam plugged in later counts from then on).
let hasWebcam = false;
const checkWebcam = () => webcamHere().then((on) => { hasWebcam = on; });
checkWebcam();
navigator.mediaDevices?.addEventListener?.("devicechange", checkWebcam);
const camObjs = new Map();   // id -> Camera, made when first used
function camObj(c) {
  const key = `${c.id}|${c.deviceId ?? c.url}`;
  if (!camObjs.has(key)) camObjs.set(key, new Camera(c.deviceId));
  return camObjs.get(key);
}
let tracker = null, trackerCam = null;
const saveCams = () => localStorage.setItem("facet.camera", JSON.stringify(camCfg));
const usable = (c) => c.on && c.kind === "local" && camSupported;
const followCam = () => camCfg.cameras.find((c) => c.kind === "local" && usable(c) && c.id === camCfg.followId)
  || camCfg.cameras.find((c) => c.kind === "local" && usable(c));

function applyCamera() {
  const eyes = camCfg.cameras.filter(usable);
  brain.eyeNames = eyes.map((c) => c.name);
  brain.eyes = camCfg.look && eyes.length
    ? (name) => camObj(eyes.find((c) => c.name === name) || eyes[0]).snapshot() : null;
  const fc = followCam();
  if (tracker && (trackerCam?.id !== fc?.id || trackerCam?.deviceId !== fc?.deviceId)) { stopFollowing(); tracker = null; }
  // Always on (it notices who comes and goes, asleep too): movement from every frame. The eyes
  // don't follow what the camera sees: the camera isn't where the face is on screen.
  if (fc && !tracker) { trackerCam = fc; tracker = new Tracker(camObj(fc), () => {}, { onFrame: presenceFrame }); }
  if (camCfg.presence) startFollowing(); else stopFollowing();
  if (tracker) tracker.gaze = false;
  const chatSees = servers.checked ? servers.vision(brain.chatModel()) : null;
  $("s-cam-note").textContent = !camSupported ? "This browser can't use a webcam here (it needs https or localhost); the house's cameras still work."
    : camCfg.look && !eyes.length ? "No webcam is on: tick one below."
    : camCfg.look && chatSees === false ? `The chat model “${brain.chatModel()}” can't see pictures; pick a vision model to let personas look.`
    : camCfg.presence && !fc ? "Always on needs one of this computer's cameras."
    : "";
}
function startFollowing() {
  if (!tracker) return;
  tracker.start().catch((e) => status(`Camera: ${e.name === "NotAllowedError" ? "permission refused" : e.message}.`, true));
}
function stopFollowing() { tracker?.stop(); face.clearAttention(); }

// ---- people: the tool server's face catalog (who the Facets have seen), named here ----------------
function toolOrigin() { return reminderBase(); }
function toolHeaders() { return shared ? {} : authHeaders(brain.toolServers.key); }
brain.facetName = () => facetName();
brain.identify = async (url, around) => {
  const got = (around && await identifyPicture(url, true).catch(() => null)) || await identifyPicture(url);
  if (got && camCfg.presence) seePeople(got);   // they're here (already talking: no greeting)
  return got;
};
// Network cameras this app kept before they moved to the tool server: hand them over once.
// (The camera settings themselves are on the Integrations page, integrations.html.)
async function moveOldCams() {
  if (!camCfg.cameras.some((x) => x.kind === "url")) return;
  try {
    await brain.tools();
    if (!brain.mcp || !brain.toolNames?.has("camera_register")) return;
    for (const c of camCfg.cameras.filter((x) => x.kind === "url"))
      await brain.mcp.callTool("camera_register", { name: c.name, url: c.url }).catch(() => {});
    camCfg.cameras = camCfg.cameras.filter((x) => x.kind !== "url");
    saveCams();
  } catch { /* next time */ }
}
// The Integrations page changed the camera settings (in another tab or window): use them now.
// ---- the admin pages, over the face ---------------------------------------------------------------
// Persona Studio, People and Integrations open in a panel over the face instead of in its place,
// so the face keeps running underneath (Always On, listening, messages). Closing it (the page's
// back link or Esc, sent as a message) comes back to the face as it was; new or changed personas
// from Studio need the face loaded again, so that one reloads.
let panelPersonas = null;
function openPanel(href) {
  panelPersonas = localStorage.getItem("facet.custom-personas");
  $("panel-frame").src = href;
  $("panel").hidden = false;
}
function closePanel() {
  if ($("panel").hidden) return;
  $("panel").hidden = true;
  $("panel-frame").src = "about:blank";
  if (localStorage.getItem("facet.custom-personas") !== panelPersonas) location.reload();
}
for (const id of ["studio-link", "people-link", "integrations-link", "devices-link"]) {
  $(id).addEventListener("click", (e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) return;   // a new tab or window: as asked
    e.preventDefault();
    openPanel($(id).href);
  });
}
addEventListener("message", (e) => {
  if (e.origin === location.origin && e.data?.facet === "close-panel") closePanel();
});

addEventListener("storage", (e) => {
  if (LOCAL[e.key]) { LOCAL[e.key](); return; }   // Sound & display, changed on the Devices page
  // The admin key, saved on the Integrations page: kept, so saving these settings doesn't drop it.
  // This computer's name, room and home, set on the Devices page: check in again under them.
  if (e.key === "facet.settings") {
    try {
      const saved = JSON.parse(e.newValue || "{}");
      settings.adminKey = saved.adminKey || "";
      const was = `${settings.facetName}|${settings.facetRoom}`;
      settings.moves = !!saved.moves;
      if (own) own.moves = settings.moves;
      for (const k of ["facetName", "facetRoom", "home"]) { settings[k] = saved[k] || ""; if (own) own[k] = settings[k]; }
      if (`${settings.facetName}|${settings.facetRoom}` !== was) checkedInAs = "";
      // This computer's model server order and fallback, set on the Devices page.
      if (!shared) {
        const order = Array.isArray(saved.order) ? saved.order : undefined, fallback = !!saved.fallback;
        if (JSON.stringify([order, fallback]) !== JSON.stringify([settings.order, settings.fallback])) {
          Object.assign(settings, { order, fallback });
          checkServers();
        }
        // and the same for its tool servers
        const toolOrder = Array.isArray(saved.toolOrder) ? saved.toolOrder : undefined, toolFallback = !!saved.toolFallback;
        if (JSON.stringify([toolOrder, toolFallback]) !== JSON.stringify([settings.toolOrder, settings.toolFallback])) {
          Object.assign(settings, { toolOrder, toolFallback });
          checkTools();
        }
      }
    } catch { /* left as it was */ }
    return;
  }
  if (e.key !== "facet.camera") return;
  const next = JSON.parse(e.newValue || "{}");
  Object.assign(camCfg, next, { cameras: next.cameras ? cleanCameras(next.cameras) : camCfg.cameras });
  if (!camCfg.presence && presence.here) presenceEvent(presence.leave(Date.now()));
  applyCamera();
  checkedInAs = "";              // tell the tool server about the camera now
});

// ---- pictures on the face (picture.js) ------------------------------------------------------------
// The persona's show_picture, and the face of someone it doesn't know when it asks who they are.
// Just the picture: no title under it (the persona says what it is). A GIF from GIPHY
// gets their small mark in the corner, as their terms ask.
let lastLook = null;                  // {url, faces, at}: the last picture sent to the face catalog
let pictureTimer, pictureUrl = null;
let lastShown = null;                 // {url, via}: the last picture the persona showed (what: "last"); never a face
const PICTURE_MS = 12000;
function showPicture(src, ms = PICTURE_MS, via = "") {
  const fig = $("picture"), img = fig.querySelector("img"), mark = fig.querySelector(".via");
  return new Promise((resolve) => {
    img.onload = () => {
      mark.textContent = via ? `via ${via}` : "";
      fig.hidden = false;
      requestAnimationFrame(() => fig.classList.add("show"));
      clearTimeout(pictureTimer);
      pictureTimer = setTimeout(hidePicture, ms);
      resolve(true);
    };
    img.onerror = () => resolve(false);
    if (pictureUrl) URL.revokeObjectURL(pictureUrl);
    pictureUrl = src.startsWith("blob:") ? src : null;
    img.src = src;
  });
}
function hidePicture() {
  const fig = $("picture");
  clearTimeout(pictureTimer);
  fig.classList.remove("show");
  setTimeout(() => { if (!fig.classList.contains("show")) fig.hidden = true; }, 400);
}
$("picture").onclick = (e) => { e.stopPropagation(); hidePicture(); };
// The unknown faces of the last look (within a few minutes), cut out and side by side; null if none.
// Someone it doesn't know, for sure: no name, a clear face, and not nearly anyone it knows. A face
// just under the match line (SFace cosine 0.363) is mostly someone known at a bad angle or in
// poor light; it counts neither as them nor as a stranger, and its picture is never shown.
const STRANGER_BELOW = 0.25, STRANGER_MIN_PX = 60;
const stranger = (f) => !f.name && !(f.score >= STRANGER_BELOW) && !(f.px < STRANGER_MIN_PX);
async function unknownFaces(maxAge = 3 * 60000) {
  if (!lastLook || Date.now() - lastLook.at > maxAge) return null;
  const strangers = lastLook.faces.filter((f) => stranger(f) && Array.isArray(f.box));
  if (!strangers.length) return null;
  const img = new Image();
  img.src = lastLook.url;
  await img.decode();
  const S = 320, c = Object.assign(document.createElement("canvas"), { width: S * strangers.length, height: S });
  const g = c.getContext("2d");
  strangers.forEach((f, i) => {
    const { x, y, side } = faceCrop(f.box, img.naturalWidth, img.naturalHeight);
    g.drawImage(img, x, y, side, side, i * S, 0, S, S);
  });
  return { url: c.toDataURL("image/jpeg", 0.85), count: strangers.length };
}
brain.show = async ({ what, query, name, url, caption: text = "" } = {}) => {
  if (!powered) return "Your screen is off.";
  if (what === "gif") {
    const base = toolOrigin();
    if (!base) return "GIFs need the tool server, and there isn't one.";
    if (gifRating() === "off") return "GIFs are turned off here: show a picture instead (what: find).";
    const r = await fetch(`${base}/picture/gif/find?rating=${gifRating()}&q=${encodeURIComponent(query || text || "")}`,
      { headers: toolHeaders(), signal: AbortSignal.timeout(10000) }).catch(() => null);
    const g = r?.ok ? await r.json() : null;
    if (!g?.url) return `Couldn't find a GIF of ${query || "that"}.`;
    lastShown = { url: g.url, via: g.via || "GIPHY" };
    return await showPicture(g.url, PICTURE_MS, g.via || "GIPHY") ? `Showing a GIF: ${g.title}.` : "Couldn't show it.";
  }
  if (what === "find") {
    const f = await findPicture(query || text).catch(() => null);
    if (!f) return `Couldn't find a picture of ${query || "that"}.`;
    lastShown = { url: f.url, via: "" };
    return await showPicture(f.url) ? `Showing a picture: ${f.title}.` : "Couldn't show it.";
  }
  if (what === "unknown") {
    const u = await unknownFaces();
    if (!u) return "There's no face you don't know in your last look. Look first.";
    return await showPicture(u.url) ? `Showing ${u.count === 1 ? "their face" : `those ${u.count} faces`}.` : "Couldn't show it.";
  }
  if (what === "web") {
    if (!webPictureOk(url)) return "That's not a web address of a picture (it needs https).";
    lastShown = { url, via: "" };
    return await showPicture(url) ? "Showing it." : "That address didn't give a picture.";
  }
  if (!lastShown) return "You haven't shown a picture yet.";
  return await showPicture(lastShown.url, PICTURE_MS, lastShown.via) ? "Showing it again." : "Couldn't show it.";
};

// ---- who comes and goes (presence.js) ---------------------------------------------------------
// Movement from every frame; a look (one picture to the tool server's face catalog) when someone
// comes in and every 90 s while someone's here. Greets people by name (not the same one twice in
// GREET_GAP), wakes when someone comes in (not in quiet hours), and sleeps when the room has been
// empty EMPTY_SLEEP. The tool server hears who left, so "where's Sam?" knows.
const presence = new Presence();
const GREET_GAP = 20 * 60000, EMPTY_SLEEP = 10 * 60000;
const greeted = new Map();            // name (or "?" for strangers) -> when
let emptySince = Date.now(), looking = false, pendingArrival = null, wakeQuietly = false, emptyTold = true;
let emptyWaits = false;               // another camera here says the room's empty, but the music asked for isn't over
let roomHeard = null;                 // {names, at}: someone came in, from another camera in this room

// Tells the tool server what this camera sees (RoomWatch): the Facets in this room hear it.
// For "arrived" with names it answers whom to greet, so nobody's greeted twice in the room.
async function reportPresence(event, names = [], strangers = 0) {
  const base = toolOrigin();
  if (!base || !settings.facetRoom) return null;
  try {
    const q = new URLSearchParams({ client: facetName(), room: settings.facetRoom });
    const r = await fetch(`${base}/presence?${q}`, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify({ event, names, strangers }), signal: AbortSignal.timeout(5000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// Another camera in this room (or a motion sensor) saw someone come in, or the room's empty.
function heardPresence(ev) {
  if (ev.event === "arrived") {
    emptyWaits = false;
    roomHeard = { names: ev.names || [], at: Date.now() };
    if (ev.greet && (ev.names?.length || ev.strangers)) pendingArrival = { people: ev.names || [], strangers: ev.strangers || 0, alone: !!ev.alone, back: {} };
    if (!powered) {
      if (asleep() && !inQuietHours(idleCfg.quiet_hours, new Date())) { wakeQuietly = true; wake(); }
      return;
    }
    sayArrival();
  } else if (ev.event === "empty") {
    roomHeard = null;
    if (camCfg.presence && presence.here) return;     // this camera still sees someone
    if (powered && music.wanted()) { emptyWaits = true; return; }   // for an hour after it was asked for, as with its own camera
    if (powered && face.state === "idle" && !audio.playing) sleep();
  }
}
function presenceFrame(moving) {
  if (!camCfg.presence) return;
  presenceEvent(presence.frame(moving));
}
function presenceEvent(e) {
  if (!e) return;
  if (e.type === "arrive") { emptyTold = false; reportPresence("arrived"); }   // the room's other Facets wake
  if (e.type === "look") reportPresence("here");
  if (e.type === "arrive" || e.type === "look") lookForPeople();
  if (e.type === "leave") {
    emptySince = Date.now();
    const base = toolOrigin();
    if (base && e.people.length) fetch(`${base}/people/left?client=${encodeURIComponent(facetName())}`, { method: "POST",
      headers: { ...toolHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ people: e.people }) }).catch(() => {});
  }
}
const seePeople = (got) => presence.faces(got.names, got.strangers, Date.now(), got.faces > 0);
// One picture to the face catalog: who's here (and anyone new is greeted).
async function lookForPeople() {
  const cam = followCam();
  if (looking || !cam) return;
  looking = true;
  try {
    const got = await identifyPicture(await camObj(cam).snapshot({ maxSide: 1024 }));
    const e = got && seePeople(got);
    if (e) presenceGreet({ ...e, alone: e.alone && got.faces === 1,
      gone: got.faces === got.names.length ? e.gone : [] });      // a face nobody can place may be one of them
  } catch { /* the camera or tool server: next time */ } finally { looking = false; }
}
// around: by every camera in the room (the tool server's POST /cameras/look), with the picture from
// another one when it sees better. An older tool server hasn't got it: null.
async function identifyPicture(url, around = false) {
  const base = toolOrigin();
  if (!base) return null;
  const q = new URLSearchParams({ client: facetName(), room: settings.facetRoom || "" });
  const r = await fetch(`${base}/${around ? "cameras/look" : "faces/identify"}?${q}`, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "image/jpeg" },
    body: await (await fetch(url)).blob(), signal: AbortSignal.timeout(around ? 9000 : 5000) });
  if (!r.ok) return null;
  const j = await r.json();
  if (j.picture) url = j.picture;
  const faces = j.faces || [];
  lastLook = { url, faces, at: Date.now() };
  return { text: j.text || "", url, names: faces.filter((f) => f.name).map((f) => f.name), strangers: faces.filter(stranger).length, faces: faces.length };
}
async function presenceGreet(e) {
  if (!e || e.type !== "arrive") return;
  const now = Date.now();
  let people = e.people.filter((n) => now - (greeted.get(n) || 0) > GREET_GAP || (e.back[n] || 0) > GREET_GAP);
  let strangers = now - (greeted.get("?") || 0) > GREET_GAP ? e.strangers : 0;
  // The room's count of who was greeted (another Facet here may have just done it).
  const room = await reportPresence("arrived", e.people, e.strangers);
  if (Array.isArray(room?.greet)) {
    people = people.filter((n) => room.greet.includes(n) || (e.back[n] || 0) > GREET_GAP);
    if (!room.strangers) strangers = 0;
    if (room.alone === false) e = { ...e, alone: false, gone: [] };   // another camera here sees more people
  }
  if (!people.length && !strangers) return;
  for (const n of people) greeted.set(n, now);
  if (strangers) greeted.set("?", now);
  pendingArrival = { ...e, people, strangers };
  if (!powered) {
    if (asleep() && !inQuietHours(idleCfg.quiet_hours, new Date())) { wakeQuietly = true; wake(); }
    return;                            // greeted once awake (powerOn)
  }
  sayArrival();
}
function sayArrival() {
  if (!pendingArrival || !powered) return;
  if (face.state !== "idle" || audio.playing || room.busy) { setTimeout(sayArrival, 1000); return; }
  const e = pendingArrival;
  pendingArrival = null;
  // Someone it doesn't know, by themselves: their face on the screen while it asks who they are.
  if (e.strangers && e.alone) unknownFaces(60000).then((u) => u && showPicture(u.url)).catch(() => {});
  brain.notice(arrivalText(e));
}
// The room's been empty a while: sleep (it wakes when someone comes in).
setInterval(() => {
  if (emptyWaits && (!powered || !music.on || (camCfg.presence && presence.here))) emptyWaits = false;
  if (emptyWaits && !music.wanted() && face.state === "idle" && !audio.playing) { emptyWaits = false; sleep(); return; }
  if (!camCfg.presence || presence.here || Date.now() - emptySince < EMPTY_SLEEP) return;
  if (!emptyTold) { emptyTold = true; reportPresence("empty"); }   // the room's other Facets sleep too
  if (!powered) return;
  if (face.state !== "idle" || audio.playing || music.wanted()) return;
  sleep();
}, 30000);
brain.extraNotes = (text) => [presence.note() || roomLine(), peopleLine(), climateLine(), batteryLine(text), musicLine(), room.line(text)];
// The battery under a piFacet (pifacet/ups.py, asked on the Pi itself): told to the persona only when it's
// asked about it, and said once when it's low, like a board with a battery (firmware/main/brain.c).
let battery = null, batteryTold = false;
async function checkBattery() {
  try {
    const r = await fetch("http://127.0.0.1:8081/api/ups", { signal: AbortSignal.timeout(3000) });
    battery = r.ok ? await r.json() : null;
  } catch { battery = null; }
  if (battery && !battery.low) batteryTold = battery.percent <= 20 && battery.state !== "charging" && batteryTold;      // charged: may be said again
  if (!battery?.low || batteryTold || !powered || inQuietHours(idleCfg.quiet_hours, new Date())) return;
  batteryTold = true;
  batterySays = `My battery is down to ${battery.percent} percent${battery.state === "held" ? ", and I'm plugged in. Could you check my charger?" : ". Could you plug me in?"}`;
  sayReminders();
}
if (new URLSearchParams(location.search).get("kiosk") && location.hostname === "127.0.0.1") { checkBattery(); setInterval(checkBattery, 30000); }
function batteryLine(text) {
  if (!battery || !/batter|charg|power|plug|juice|running low/i.test(text || "")) return "";
  return `Your own battery is at about ${battery.percent}%, ${{ charging: "and charging", full: "and you're plugged in", held: "and you're plugged in, holding steady" }[battery.state]
    || (battery.low ? "you're running on it, and you need charging soon" : "and you're running on it")}.`;
}
// How warm and humid this face's room is, from a sensor there (room_climate on the tool server: a
// piFacet's DHT22, say), for each turn's note, so the persona knows without a lookup. Asked again
// when it's 5 minutes old, for the next turn; nothing when the room has no sensor.
let climate = { line: "", at: 0 }, climateAsking = false;
async function refreshClimate() {
  const room = settings.facetRoom;
  if (climateAsking || !room || !brain.mcp) return;
  climateAsking = true;
  try {
    const t = (await brain.mcp.callTool("room_climate", { room }, AbortSignal.timeout(15000))).trim();
    const m = t.match(/^[^:\n]+: (\d+°F(?:, \d+% humidity)?)\.$/);
    climate = { line: m ? `It's ${m[1]} in the ${room.replace(/^the /i, "")} right now (its own sensor).` : "", at: Date.now() };
  } catch {
    climate = { line: "", at: Date.now() };   // an older tool server, or none: ask again later
  } finally { climateAsking = false; }
}
function climateLine() {
  if (Date.now() - climate.at > 5 * 60000) refreshClimate();
  return Date.now() - climate.at < 20 * 60000 ? climate.line : "";
}
// Who's in the room, by name (this camera's looks, or another camera here): their memories come first.
brain.present = () => {
  const names = presence.here ? [...presence.inView] : [];
  if (!names.length && roomHeard && Date.now() - roomHeard.at < 10 * 60000) names.push(...roomHeard.names);
  return names;
};
// Someone another camera in this room saw come in (in the last half hour).
function roomLine() {
  if (!roomHeard || Date.now() - roomHeard.at > 10 * 60000) return "";
  return roomHeard.names.length ? `In the room with you: ${roomHeard.names.join(", ")} (came in at ${new Date(roomHeard.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}).`
    : "Someone came into the room a little while ago.";
}
// Who's speaking, by voice: each turn's recording to the tool server's voice catalog (VoiceIndex),
// with whom the camera sees (an unnamed voice heard with one person again and again is theirs).
// Answers their name, or null (unknown, too short, or no voice recognition on the server).
brain.identifyVoice = async (wav) => {
  const base = toolOrigin();
  if (!base) return null;
  if (room.spokeWithin((wav.size / 32000 + 2) * 1000)) return null;    // another Facet's voice may be in it
  const q = new URLSearchParams({ client: facetName(), room: settings.facetRoom || "", present: brain.present().join(",") });
  const r = await fetch(`${base}/voices/identify?${q}`, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "audio/wav" },
    body: wav, signal: AbortSignal.timeout(4000) });
  if (!r.ok) return null;
  const j = await r.json();
  return j.known && j.name ? j.name : null;
};
// Where this face is (the note's "You're in the Office, on the desktop computer."): brain.js hereLine.
brain.here = () => ({ room: settings.facetRoom, moves: settings.moves, told: Date.now() - toldAt < 15_000, ...placeOf(settings, storedPlace()),
  device: shared ? "" : invokeAvailable() ? "the desktop computer" : "a web browser" });
// Where in the world, while not set on the Devices page: the house's GPS when the tool server
// knows it (asked every 15 minutes until it does), else looked up from the internet address
// every 6 hours.
function storedPlace() { try { return JSON.parse(localStorage.getItem(PLACE_KEY) || "null"); } catch { return null; } }
async function refreshPlace() {
  const had = storedPlace();
  if (shared || settings.home) return;
  const fresh = had && Date.now() - had.at < LOOKUP_EVERY;
  if (fresh && had.gps) return;
  const gps = await placeFromTools(reminderBase());
  if (gps) { localStorage.setItem(PLACE_KEY, JSON.stringify({ place: gps, at: Date.now(), gps: true })); return; }
  if (fresh) return;
  const place = await lookUpPlace();
  if (place) localStorage.setItem(PLACE_KEY, JSON.stringify({ place, at: Date.now() }));
}
refreshPlace();
setInterval(refreshPlace, 15 * 60 * 1000);
let peopleElsewhere = [];
function peopleLine() { return peopleElsewhere.length ? `Elsewhere in the house: ${peopleElsewhere.join("; ")}.` : ""; }

// ---- the tool server can reach this face: a request kept waiting (GET /facets/wait) ------------
// Answered at once when a message is waiting (check in now) or another Facet wants to look
// through this camera (one picture back), else after 25 s, and asked again.
async function waitLoop() {
  for (;;) {
    const base = toolOrigin();
    if (!base) { await new Promise((r) => setTimeout(r, 20000)); continue; }
    try {
      const r = await fetch(`${base}/facets/wait?client=${encodeURIComponent(facetName())}`, { headers: toolHeaders(), signal: AbortSignal.timeout(40000) });
      if (!r.ok) { await new Promise((res) => setTimeout(res, 20000)); continue; }   // an older tool server
      const got = await r.json();
      if (got.nudge) pollReminders();
      if (got.look) answerLook(got.look, base);
      if (got.presence) heardPresence(got.presence);
      for (const e of got.room || []) heardRoom(e);
    } catch { await new Promise((res) => setTimeout(res, 5000)); }
  }
}
async function answerLook(id, base) {
  const cam = followCam();
  if (!camCfg.share || !cam) return;
  try {
    const url = await camObj(cam).snapshot({ maxSide: 1024 });
    await fetch(`${base}/facets/picture?id=${encodeURIComponent(id)}`, { method: "POST",
      headers: { ...toolHeaders(), "Content-Type": "image/jpeg" }, body: await (await fetch(url)).blob() });
    status("Another Facet looked through this camera.");
  } catch (e) { console.warn("Shared camera:", e.message); }
}
waitLoop();
applyCamera();
moveOldCams();

// ---- share on network (desktop app only) ---------------------------------------------
// The app serves this face to other devices and relays their model/MCP calls to the
// servers set above. Off by default; the choice is remembered by the app.
let shareRefresh = null;
const invoke = window.__TAURI__?.core?.invoke;
if (invoke) {
  $("share").hidden = false;
  const HINTS = {
    off: "Let phones, tablets and other computers use this face in their browser, voice included.",
    lan: "Anyone on your network can open the link. The first visit on each device warns about the " +
      "certificate: choose Advanced, then Proceed (Safari: Show Details, then visit this website).",
    tailscale: "Devices signed in to your Tailscale network can open the link, with no certificate warning.",
  };
  const cfg = (mode) => ({
    mode, servers: servers.inUse,   // this computer's, in its order: a shared page falls back as it does
    mcpUrl: brain.toolServers.url,              // the tool server in use here
    mcpKey: brain.toolServers.key,
  });
  let first = "", enableUrl = "", poll;
  const show = (s) => {
    const mode = s.mode || "off";
    $("s-share").value = mode;
    $("s-share-hint").textContent = HINTS[mode];
    first = s.urls?.[0] || "";
    enableUrl = s.enableUrl || "";
    // No QR code until the link actually works.
    $("s-share-out").hidden = !first || !!enableUrl;
    $("s-share-enable-row").hidden = !enableUrl;
    if (first) {
      $("s-share-qr").innerHTML = s.qrSvg || "";   // an SVG the app generated from the link
      $("s-share-links").replaceChildren(...s.urls.map((u) => Object.assign(document.createElement("div"), { textContent: u })));
    }
    $("s-share-msg").textContent = s.starting ? "Starting…" : s.error || "";
    $("s-share-msg").classList.toggle("err", !!s.error && !first);
    clearTimeout(poll);
    if (s.starting || enableUrl) poll = setTimeout(() => invoke("share_status").then(show), s.starting ? 1000 : 3000);
  };
  $("s-share-enable").onclick = () => invoke("plugin:opener|open_url", { url: enableUrl });
  $("s-share").onchange = async (e) => {
    $("s-share").disabled = true;
    show({ mode: e.target.value, starting: e.target.value !== "off" });
    show(await invoke("share_set", { cfg: cfg(e.target.value) }));
    $("s-share").disabled = false;
  };
  $("s-share-copy").onclick = async () => {
    await navigator.clipboard.writeText(first);
    $("s-share-copy").textContent = "Copied";
    setTimeout(() => ($("s-share-copy").textContent = "Copy link"), 1500);
  };
  // After the server settings change, point the relays at the new ones.
  shareRefresh = () => { if ($("s-share").value !== "off") invoke("share_set", { cfg: cfg($("s-share").value) }).then(show); };
  invoke("share_status").then(show);
}

// ---- kiosk / fullscreen: the face takes over the whole screen ------------------------
let wakeLock = null, cursorTimer;
function fitCanvas() {
  const c = $("face"), r = c.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; face.scanPat = null; }
}
// Already covering the monitor, e.g. via the browser's own F11 fullscreen?
const coversScreen = () => window.self === window.top &&
  innerWidth >= screen.width - 2 && innerHeight >= screen.height - 2;
// The desktop app (Tauri) fullscreens its own window; the page's Fullscreen API would only
// fill the webview inside it.
const desktopWin = window.__TAURI__?.window?.getCurrentWindow();
async function enterFullscreen() {
  if (desktopWin) return desktopWin.setFullscreen(true).then(() => true, () => false);
  if (document.fullscreenElement) return true;
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen;
  if (req && document.fullscreenEnabled !== false) {
    try {
      // navigationUI "hide": no browser toolbar, the face owns the whole monitor.
      await req.call(el, { navigationUI: "hide" });
      return true;
    } catch (err) { console.warn("Fullscreen refused:", err); }
  }
  if (coversScreen()) return true;   // F11 browser fullscreen already fills the monitor
  // Embedded views (VS Code's Simple Browser, iframes, some in-app browsers) and iOS
  // Safari can't take over the screen. Say so instead of quietly filling the window.
  const embedded = window.self !== window.top || document.fullscreenEnabled === false;
  caption(embedded
    ? `This view can't take over the screen. Open ${location.origin}${location.pathname} in Chrome, Edge or Firefox and press F.`
    : "The browser kept the face in its window. Press F11 to fill the whole screen.", 9000);
  return false;
}
async function setKiosk(on) {
  document.body.classList.toggle("kiosk", on);
  if (on) {
    await enterFullscreen();
    wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
  } else {
    if (desktopWin) await desktopWin.setFullscreen(false).catch(() => {});
    else if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
    wakeLock?.release(); wakeLock = null;
  }
  requestAnimationFrame(fitCanvas);
}
document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) setKiosk(false); });
document.addEventListener("visibilitychange", async () => {
  if (document.body.classList.contains("kiosk") && document.visibilityState === "visible")
    wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
});
new ResizeObserver(fitCanvas).observe($("face"));   // tracks layout changes, not just window resizes
addEventListener("keydown", (e) => {
  const kiosk = document.body.classList.contains("kiosk");
  if (e.target.tagName !== "INPUT" && e.key.toLowerCase() === "f") setKiosk(!kiosk);
  // The browser handles these itself; the desktop window needs them spelled out.
  else if (desktopWin && e.key === "F11") { e.preventDefault(); setKiosk(!kiosk); }
  else if (desktopWin && e.key === "Escape" && kiosk) setKiosk(false);
});
addEventListener("pointermove", (e) => {
  if (e.pointerType === "touch") return;   // a finger on a touchscreen has no cursor to show
  document.body.classList.remove("nocursor");
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add("nocursor"), 2500);
});
$("kiosk").onclick = () => setKiosk(true);
// ?kiosk=1 lays out fullscreen immediately; real fullscreen needs a gesture, so it's
// requested again when the user first taps to wake it.
if (qs.get("kiosk")) {
  document.body.classList.add("kiosk", "nocursor");   // no cursor until a mouse moves
  $("power").addEventListener("click", () => setKiosk(true), { once: true });
}
fitCanvas();
applyWake();
if (!powered) status(ASLEEP);   // it starts asleep

// ---- a Pi's boot ------------------------------------------------------------------------
// The box carries on from the Pi's boot screen and fills as the Pi's own services come up (its
// /boot: the chat model, speech, the tool server, ...), saying which it's waiting on. Then, as
// the Facets do, NO SIGNAL covers the face until a model server answers.
if (boot) (async () => {
  const from = Number(qs.get("from")) || 0, started = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  boot.set(from + 4, from + 10);                    // the page and its personas are in
  for (;;) {
    const s = await fetch("/boot", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (!s) break;                                  // not a Pi's server: nothing to wait for
    const p = from + 4 + (95 - from - 4) * s.share;
    boot.set(p, p + 6);
    const next = s.steps.find((x) => !x.ready);
    boot.what(next ? `loading ${next.label}` : "");
    if (!next || Date.now() - started > 240000) break;   // one that never comes up doesn't hold the face
    await sleep(1000);
  }
  boot.what("");
  await checkServers();
  await boot.finish();
  while (!servers.anyOk) { boot.signal(true); await sleep(5000); await checkServers(); }
  boot.signal(false);
  boot.hide();
})();
