// Wires the face, the brain (model servers) and browser audio together.

import "./keys.js";   // first: moves saved data from older key names
import { Face, EXPRESSIONS } from "./face.js";
import { Brain } from "./brain.js";
import { toolLabel } from "./mcp.js";
import { AudioIO } from "./audio.js";
import { loadPack, onlyAvailable, loadSettings, saveSettings } from "./store.js";
import { sharedServers } from "./share.js";
import { TTS_LABEL, modelFor, clones, noModelMessage } from "./voices.js";
import { kindOf, hostOf, movedTo } from "./servers.js";
import { authHeaders } from "./auth.js";
import { endsWithQuestion } from "./text.js";
import { IdleTimer, idleConfig, pickLine, inQuietHours } from "./idle.js";
import { Camera, Tracker, cleanCameras, DEFAULT_CAMERAS } from "./camera.js";
import { Presence, arrivalText } from "./presence.js";
import { faceCrop, webPictureOk, findPicture } from "./picture.js";

const $ = (id) => document.getElementById(id);
const pack = onlyAvailable(await loadPack());   // built-in + Studio personas, minus hidden ones
const qs = new URLSearchParams(location.search);

// ---- settings (store.js; ?server=URL uses just that server for this visit) ---------------
const settings = loadSettings(pack);
// Opened from another device via the desktop app's "Share on network": use its relays.
const shared = await sharedServers();
const own = shared && { ...settings };          // this device's own choices, kept for saving
if (shared) Object.assign(settings, shared, { routes: {}, mcpKey: "" });   // the relay adds keys
// Remembered as soon as they change. A shared page saves only its model picks: the app
// sharing it decides the servers.
function persist() {
  const { llmModel, sttModel, ttsModel } = settings;
  saveSettings(shared ? { ...own, llmModel, sttModel, ttsModel } : settings, pack);
  shareRefresh?.();
}

const face = new Face($("face"));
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
  if (e.detail.ok) console.info(`MCP: ${e.detail.count} tools from ${e.detail.url}`);
  else status(`Tools unavailable (${e.detail.error}). Answering without them.`, true);
});
brain.addEventListener("tool", (e) => {
  if (e.detail.name === "look") return lookupStatus("Looking…");
  if (e.detail.name === "show_picture") return;
  lookupStatus(`Looking it up: ${toolLabel(e.detail.name)}…`);
  face.setExpression("thinking", 3);
});
brain.addEventListener("face", (e) => face.setExpression(e.detail));
// Facts memory saved by itself after a reply: shown, so it's never a secret what it keeps.
brain.addEventListener("remembered", (e) => status(`Remembered: ${e.detail.join(" ")}`));
brain.addEventListener("sleep", () => sleep());   // "Go to sleep" / "Sleep now": no reply, just sleep
// Spoken-line captions can be turned off in Settings (system notices still show).
let showCaptions = localStorage.getItem("facet.captions") !== "0";
brain.addEventListener("say", (e) => { endLookup(); if (showCaptions) caption(e.detail, 8000); });
brain.addEventListener("stt", (e) => e.detail && status(`${brain.speaker || "You"}: “${e.detail}”`));
brain.addEventListener("audio", (e) => powered && audio.play(e.detail, pack.settings.tts.sample_rate));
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
let autoListen = (localStorage.getItem("facet.followup") ?? (listenCfg.follow_up === false ? "0" : "1")) !== "0";
let lastSaid = "", typedLast = false, idleTurn = false;
brain.addEventListener("state", (e) => { if (e.detail === "thinking") lastSaid = ""; });
brain.addEventListener("say", (e) => { lastSaid = e.detail; });
function followUp() {
  if (idleTurn) { idleTurn = false; return; }      // an idle line asks nobody in particular
  if (!autoListen || !powered || !audio.mic || typedLast || talking || !endsWithQuestion(lastSaid)) return;
  lastSaid = "";
  setTimeout(async () => {           // let the room go quiet after the last word
    if (!powered || talking || face.state !== "idle" || audio.playing || !audio.mic) return;
    face.setState("listening");
    const r = await audio.listen({ waitMs: listenCfg.wait_ms, silenceMs: listenCfg.silence_ms });
    if (r === "end") {
      const { wav, seconds } = audio.stopRecording();
      if (seconds >= 0.3) return brain.voiceTurn(wav);
    }
    if (r !== "cancel" && face.state === "listening") face.setState("idle");
  }, 250);
}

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
  if (idleTimer.bedtime()) { idleTimer.line(); sleep(true); return; }   // quiet hours: doze off instead
  if (!idleTimer.due()) return;
  const line = pickLine(brain.persona.idle_lines, lastIdleLine);
  idleTimer.line();
  if (!line) return;
  lastIdleLine = line;
  idleTurn = true;
  brain.idle(line);
}, 5000);
brain.addEventListener("done", () => { if (idleTurn) setTimeout(() => { if (face.state !== "speaking") idleTurn = false; }, 0); });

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
  if (shared) return shared.mcpUrl ? location.origin + "/_api/mcp-origin" : "";
  const url = settings.mcpUrl ?? pack.settings.tools?.url ?? "";
  try { return url ? new URL(url).origin : ""; } catch { return ""; }
}
const dueReminders = [];
let reminderWait = null;
const relayed = [];          // [{from, message, urgent}] from other Facets, said at a quiet moment
async function pollReminders() {
  const base = reminderBase();
  if (!base) return;
  // A shared page goes through the app's relay, which adds the key itself.
  const headers = shared ? {} : authHeaders(settings.mcpKey);
  const client = encodeURIComponent(facetName());
  try {
    const q = new URLSearchParams({ client: facetName(), persona: brain.persona.id, pname: brain.persona.name || brain.persona.id,
      room: settings.facetRoom || "", asleep: String(!powered), camera: String(!!(camCfg.share && followCam())) });
    const r = await fetch(`${base}/facets/claim?${q}`, { method: "POST", headers });
    if (r.ok) {
      const got = await r.json();
      brain.others = Array.isArray(got.others) ? got.others : [];
      peopleElsewhere = Array.isArray(got.people) ? got.people : [];
      relayed.push(...(got.messages || []).filter((m) => m?.message));
    }
  } catch { brain.others = []; /* an older tool server, or unreachable */ }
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
  if (!powered || (!dueReminders.length && !relayed.length) || reminderWait) return;
  if (face.state !== "idle" || audio.playing) {          // don't talk over a turn in progress
    reminderWait = setTimeout(() => { reminderWait = null; sayReminders(); }, 1000);
    return;
  }
  if (dueReminders.length) { brain.remind(dueReminders.splice(0)); return; }
  const m = relayed.shift();
  brain.relay(m.from, m.message).then(() => setTimeout(sayReminders, 500));
}
setInterval(pollReminders, REMINDER_POLL_MS);
setInterval(checkInNow, 1000);
function replay() {
  if (!powered || !last || last.persona !== brain.persona.id) return;
  if (audio.vad) { audio.cancelListen(); face.setState("idle"); }   // waiting for an answer: replay instead
  if (face.state === "thinking" || face.state === "listening") return;   // don't talk over a turn in progress
  audio.stopPlayback();
  face.setState("speaking");
  if (last.expr) face.setExpression(last.expr);
  if (showCaptions) caption(last.text.join(" "), 8000);
  for (const pcm of last.pcm) audio.play(pcm, pack.settings.tts.sample_rate);
  idleWhenQuiet();
}
$("replay").onclick = (e) => { e.currentTarget.blur(); replay(); };

// lip-sync + mic level, every frame
(function tick() {
  audio.sample();
  face.audioLevel = audio.playing ? audio.level : 0;
  face.audioBright = audio.bright;
  face.micLevel = audio.micLevel;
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
  renderServers();
  renderModels();
}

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
    settings.servers.find((x) => x.url === url).url = to;
    for (const job in settings.routes || {}) if (settings.routes[job] === url) settings.routes[job] = to;
    moved.push(hostOf(to));
  }
  if (moved.length) { persist(); await checkServers(); }
  return moved;
}

// ---- power on: waking (the hidden #power button is what wakes it, by tap or by code) ------------
let powered = false, waking = false;
$("power").onclick = async () => {
  if (waking) return;
  waking = true;
  try { await powerOn(); } finally { waking = false; }
};
async function powerOn() {
  await audio.start();
  await checkServers();
  const moved = await followMoved();
  if (!servers.anyOk) {
    const where = settings.servers.map((s) => hostOf(s.url)).join(", ") || "none set";
    status(`Can't reach the model server (${where}). Check Settings ⚙.`, true);
    face.setState("asleep");          // still asleep: the next tap tries again
    return;
  }
  powered = true;
  if (sleptAt && (bedtimeSleep || Date.now() - sleptAt > FRESH_AFTER)) brain.forgetConversation();
  sleptAt = 0;
  $("sleep").hidden = false;
  face.setState("idle");
  const chat = brain.chatModel(), stt = brain.sttModel();
  const hasStt = servers.has(stt);
  if (!brain.ttsModel()) status(noModelMessage(brain.ttsModels, settings.ttsModel), true);
  else if (!servers.has(chat)) status(`The chat model “${chat}” isn't on any model server. Load it, or pick another in Settings ⚙.`, true);
  else if (moved.length) status(`Found the model server at its new address: ${moved.join(", ")}.`);
  else if (!hasStt) status(`Voice input needs the speech-to-text model “${stt}” on a model server. Typing works now.`);
  else status("Hold the button or Space to talk.");
  brain.startKeepalive(120000, hasStt);
  brain.tools();   // connect to the MCP server now so the first question doesn't wait for it
  if (wakeQuietly) { wakeQuietly = false; sayArrival(); }   // woken by someone coming in: greet them, not a hello to the room
  else brain.greet(brain.persona.id);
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
  talking = false; $("talk").classList.remove("on");
  brain.abort(); audio.stopPlayback(); audio.disableMic();
  brain.stopKeepalive();
  applyCamera();           // the camera goes off with the mic (unless it's noticing who comes and goes)
  clearTimeout(reminderWait); reminderWait = null;
  endLookup();
  $("caption").classList.remove("show");
  hidePicture();
  face.setState("asleep");
  $("sleep").hidden = true;
  showReplay();
  // The sleeping face shows (breathing, z's). A tap on the face, the Talk button or Space wakes
  // it, as a tap does on the board.
  status(ASLEEP);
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
async function talkStart() {
  if (asleep()) { wake(); return; }     // this press only wakes it; talking comes after the greeting
  if (!powered || talking) return;
  talking = true;
  $("talk").classList.add("on");
  try { await audio.enableMic(); } catch (e) {
    status(`Microphone unavailable: ${e.message}. Use http://localhost or https.`, true);
    talking = false; $("talk").classList.remove("on"); return;
  }
  if (!powered) { audio.disableMic(); return; }   // put to sleep while the permission prompt was up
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

addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.code === "Space") {
    e.preventDefault();
    // A focused button (e.g. a persona chip you just clicked) would also "click" on Space.
    if (document.activeElement?.tagName === "BUTTON") document.activeElement.blur();
    if (!e.repeat) talkStart();
  }
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    const i = pack.personas.findIndex((p) => p.id === brain.persona.id);
    const n = (i + (e.key === "ArrowRight" ? 1 : -1) + pack.personas.length) % pack.personas.length;
    swipeDir = e.key === "ArrowRight" ? 1 : -1;
    if (powered) { audio.stopPlayback(); brain.greet(pack.personas[n].id); }
    else { brain.setPersona(pack.personas[n].id); }
  }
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

// ---- model servers ----
function renderServers() {
  const list = servers.report();
  $("srv-list").replaceChildren(...list.map((s, i) => {
    const li = el("li", "srv");
    li.append(el("span", "dot" + (s.ok ? " ok" : s.ok === false ? " bad" : "")));
    const name = el("div", "host", shared ? `Server ${i + 1}` : hostOf(s.url));
    if (shared) name.append(el("small", "", "relayed by the Facet app"));
    else if (s.key) name.append(el("small", "", "key set"));
    if (!shared && s.url !== hostOf(s.url)) name.title = s.url;
    li.append(name);
    if (shared || list.length < 2) li.append(el("span"));
    else {
      const rm = el("button", "mini", "×");
      rm.title = rm.ariaLabel = `Remove ${hostOf(s.url)}`;
      rm.onclick = () => removeServer(s.url);
      li.append(rm);
    }
    li.append(s.ok ? summary(s.models) : el("div", "models" + (s.ok === false ? " err" : ""),
      s.ok === false ? `Not answering (${s.error}).` : "Checking…"));
    return li;
  }));
  if (!list.length) $("srv-list").append(el("li", "hint", "No model servers yet: add one, or scan the network."));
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
  settings.servers.push({ url, key });
  persist();
  checkServers();
  return true;
}
function removeServer(url) {
  settings.servers = settings.servers.filter((s) => s.url !== url);
  for (const job in settings.routes) if (settings.routes[job] === url) delete settings.routes[job];
  persist();
  renderServers();
  renderModels();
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

// ---- models: one pick per job; an option is a model on a particular server ----
// Values are JSON [model, server url]; ["", ""] is the pack default.
function modelSelect(sel, kind, current, pinned, fallback, label = (id) => id) {
  const opts = [new Option(`Default (${fallback})` + (servers.checked && !servers.has(fallback) ? ": not on any server" : ""), "[\"\",\"\"]")];
  for (const s of servers.report().filter((s) => s.ok)) {
    const ids = s.models.filter((m) => m.kind === kind).map((m) => m.id);
    if (!ids.length) continue;
    const g = el("optgroup");
    g.label = shared ? "Relayed by the Facet app" : hostOf(s.url);
    g.append(...ids.map((id) => new Option(label(id), JSON.stringify([id, s.url]))));
    opts.push(g);
  }
  sel.replaceChildren(...opts);
  if (!current) { sel.value = "[\"\",\"\"]"; return; }
  const where = pinned || servers.serverFor(current, kind)?.url || "";
  const value = JSON.stringify([current, where]);
  if ([...sel.options].some((o) => o.value === value)) { sel.value = value; return; }
  const any = [...sel.options].find((o) => JSON.parse(o.value)[0] === current);
  if (any) { sel.value = any.value; return; }
  const missing = new Option(`${current}: not on any server`, JSON.stringify([current, ""]));
  sel.prepend(missing);
  sel.value = missing.value;
}
function renderModels() {
  const s = pack.settings;
  modelSelect($("s-llm"), "chat", settings.llmModel, settings.routes?.chat, s.llm.model);
  modelSelect($("s-stt"), "stt", settings.sttModel, settings.routes?.stt, s.stt.model);
  // Voice: one speech model for every persona. Default: the biggest Qwen3-TTS Base, which
  // clones each persona's clip; any other model speaks with a voice name instead.
  const ttsDefault = modelFor(brain.ttsModels) || `${TTS_LABEL} Base`;
  modelSelect($("s-tts"), "tts", settings.ttsModel, settings.routes?.tts, ttsDefault,
    (id) => (clones(id) ? `${id} (clones voices)` : id));
  // Where each job goes, when there's more than one server to choose from.
  const note = $("s-models-note");
  const tts = brain.ttsModel();
  const jobs = [["Chat", brain.chatModel(), "chat"], ["Voice", tts, "tts"], ["Speech-to-text", brain.sttModel(), "stt"]];
  const missing = servers.checked ? jobs.filter(([, m]) => !m || !servers.has(m)).map(([j]) => j) : [];
  note.classList.toggle("err", missing.length > 0);
  note.textContent = missing.length ? `Not on any server: ${missing.join(", ").toLowerCase()}.`
    : servers.checked && settings.servers.length > 1 && !shared
      ? jobs.map(([j, m, role]) => `${j}: ${hostOf(servers.serverFor(m, role)?.url || "")}`).join(" · ") : "";
}
function pick(sel, job, field) {
  sel.onchange = () => {
    const [model, url] = JSON.parse(sel.value);
    if (field) settings[field] = model;
    settings.routes ||= {};
    if (url && !shared) settings.routes[job] = url; else delete settings.routes[job];
    persist();
    renderModels();
  };
}
pick($("s-llm"), "chat", "llmModel");
pick($("s-stt"), "stt", "sttModel");
pick($("s-tts"), "tts", "ttsModel");
renderServers();
renderModels();

// ---- tools ----
$("s-mcp").value = settings.mcpUrl ?? pack.settings.tools?.url ?? "";
$("s-mcp-key").value = settings.mcpKey || "";
$("s-mcp").onchange = $("s-mcp-key").onchange = () => {
  settings.mcpUrl = $("s-mcp").value.trim();
  settings.mcpKey = $("s-mcp-key").value.trim();
  persist();
  if (powered) brain.tools();   // reconnect now, not at the next question
};
$("s-facet-name").value = settings.facetName || "";
$("s-facet-name").placeholder = defaultFacetName;
$("s-facet-room").value = settings.facetRoom || "";
$("s-home").value = settings.home || "";
$("s-home").onchange = () => { settings.home = $("s-home").value.replace(/["\n]/g, "").trim(); persist(); };
$("s-facet-name").onchange = $("s-facet-room").onchange = () => {
  settings.facetName = $("s-facet-name").value.replace(/["\n]/g, "").trim();
  settings.facetRoom = $("s-facet-room").value.replace(/["\n]/g, "").trim();
  persist();
  checkedInAs = "";              // check in again under the new name or room
};
if (shared) {
  $("people-link").hidden = $("integrations-link").hidden = true;   // they change the tool server
  $("s-mcp").disabled = true;
  $("s-mcp").title = "Set by the Facet app sharing this page";
  $("s-mcp").value = shared.mcpUrl ? "Relayed by the Facet app" : "(off in the Facet app)";
  $("s-mcp-key").closest("label").hidden = true;
}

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
const showVolume = () => { $("s-volume-out").textContent = `${Math.round(audio.volume * 100)}%`; };
$("s-volume").value = Math.round(audio.volume * 100);
showVolume();
$("s-volume").oninput = (e) => { audio.setVolume(e.target.value / 100); showVolume(); };
$("s-captions").checked = showCaptions;
$("s-captions").onchange = (e) => {
  showCaptions = e.target.checked;
  localStorage.setItem("facet.captions", showCaptions ? "1" : "0");
  if (!showCaptions) $("caption").classList.remove("show");
};
// How a persona change looks: swipe across, or fade to dark and back.
face.switchFx = localStorage.getItem("facet.switch") === "fade" ? "fade" : "swipe";
$("s-switch").value = face.switchFx;
face.reveal();             // the first sight of it fades up too
$("s-switch").onchange = (e) => { face.switchFx = e.target.value; localStorage.setItem("facet.switch", face.switchFx); };
// Idle lines: on/off, how often, and quiet hours. Saved over the pack's defaults.
function showIdle() {
  $("s-idle").checked = idleCfg.enabled;
  $("s-idle-min").value = idleCfg.min_minutes; $("s-idle-max").value = idleCfg.max_minutes;
  $("s-quiet").checked = idleCfg.quiet_hours.enabled;
  $("s-quiet-start").value = idleCfg.quiet_hours.start; $("s-quiet-end").value = idleCfg.quiet_hours.end;
  $("s-idle-more").hidden = !idleCfg.enabled;
  $("s-quiet-times").hidden = !idleCfg.quiet_hours.enabled;
}
function saveIdle() {
  const lo = Math.max(1, Number($("s-idle-min").value) || 5), hi = Math.max(lo, Number($("s-idle-max").value) || lo);
  const mine = {
    enabled: $("s-idle").checked, min_minutes: lo, max_minutes: hi,
    quiet_hours: { enabled: $("s-quiet").checked, start: $("s-quiet-start").value || "22:00", end: $("s-quiet-end").value || "08:00" },
  };
  localStorage.setItem("facet.idle", JSON.stringify(mine));
  Object.assign(idleCfg, idleConfig(pack.settings.idle, mine));
  idleTimer.line();                 // the new gap starts now
  showIdle();
}
showIdle();
for (const id of ["s-idle", "s-idle-min", "s-idle-max", "s-quiet", "s-quiet-start", "s-quiet-end"]) $(id).onchange = saveIdle;
$("s-followup").checked = autoListen;
$("s-followup").onchange = (e) => {
  autoListen = e.target.checked;
  localStorage.setItem("facet.followup", autoListen ? "1" : "0");
  if (!autoListen && audio.vad) { audio.cancelListen(); face.setState("idle"); }
};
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
function toolHeaders() { return shared ? {} : authHeaders(settings.mcpKey); }
brain.identify = async (url) => {
  const got = await identifyPicture(url);
  if (got && camCfg.presence) presence.faces(got.names, got.strangers);   // they're here (already talking: no greeting)
  return got?.text || "";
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
for (const id of ["studio-link", "people-link", "integrations-link"]) {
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
  // The admin key, saved on the Integrations page: kept, so saving these settings doesn't drop it.
  if (e.key === "facet.settings") {
    try { settings.adminKey = JSON.parse(e.newValue || "{}").adminKey || ""; } catch { /* left as it was */ }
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
// Just the picture: no title under it (the persona says what it is).
let lastLook = null;                  // {url, faces, at}: the last picture sent to the face catalog
let pictureTimer, pictureUrl = null;
const PICTURE_MS = 12000;
function showPicture(src, ms = PICTURE_MS) {
  const fig = $("picture"), img = fig.querySelector("img");
  return new Promise((resolve) => {
    img.onload = () => {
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
async function unknownFaces(maxAge = 3 * 60000) {
  if (!lastLook || Date.now() - lastLook.at > maxAge) return null;
  const strangers = lastLook.faces.filter((f) => !f.name && Array.isArray(f.box));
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
// A known person's face, from the tool server's catalog.
async function personFace(name) {
  const base = toolOrigin();
  if (!base) return null;
  const r = await fetch(`${base}/faces`, { headers: toolHeaders(), signal: AbortSignal.timeout(5000) });
  if (!r.ok) return null;
  const want = (name || "").trim().toLowerCase();
  const p = ((await r.json()).people || []).find((x) => x.name && x.name.toLowerCase() === want);
  if (!p) return null;
  const pic = await fetch(`${base}/faces/${p.id}.jpg`, { headers: toolHeaders(), signal: AbortSignal.timeout(5000) });
  return pic.ok ? { url: URL.createObjectURL(await pic.blob()), name: p.name } : null;
}
brain.show = async ({ what, query, name, url, caption: text = "" } = {}) => {
  if (!powered) return "Your screen is off.";
  if (what === "gif") {
    const base = toolOrigin();
    if (!base) return "GIFs need the tool server, and there isn't one.";
    const r = await fetch(`${base}/picture/gif/find?q=${encodeURIComponent(query || text || "")}`,
      { headers: toolHeaders(), signal: AbortSignal.timeout(10000) }).catch(() => null);
    const g = r?.ok ? await r.json() : null;
    if (!g?.url) return `Couldn't find a GIF of ${query || "that"}.`;
    return await showPicture(g.url) ? `Showing a GIF: ${g.title}.` : "Couldn't show it.";
  }
  if (what === "find") {
    const f = await findPicture(query || text).catch(() => null);
    if (!f) return `Couldn't find a picture of ${query || "that"}.`;
    return await showPicture(f.url) ? `Showing a picture: ${f.title}.` : "Couldn't show it.";
  }
  if (what === "unknown") {
    const u = await unknownFaces();
    if (!u) return "There's no face you don't know in your last look. Look first.";
    return await showPicture(u.url) ? `Showing ${u.count === 1 ? "their face" : `those ${u.count} faces`}.` : "Couldn't show it.";
  }
  if (what === "person") {
    const f = await personFace(name).catch(() => null);
    if (!f) return `You don't have a picture of ${name || "them"}.`;
    return await showPicture(f.url) ? `Showing ${f.name}'s face.` : "Couldn't show it.";
  }
  if (what === "web") {
    if (!webPictureOk(url)) return "That's not a web address of a picture (it needs https).";
    return await showPicture(url) ? "Showing it." : "That address didn't give a picture.";
  }
  if (!brain.lastPicture) return "You haven't looked at anything yet.";
  return await showPicture(brain.lastPicture) ? "Showing it." : "Couldn't show it.";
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
    roomHeard = { names: ev.names || [], at: Date.now() };
    if (ev.greet && (ev.names?.length || ev.strangers)) pendingArrival = { people: ev.names || [], strangers: ev.strangers || 0, back: {} };
    if (!powered) {
      if (asleep() && !inQuietHours(idleCfg.quiet_hours, new Date())) { wakeQuietly = true; wake(); }
      return;
    }
    sayArrival();
  } else if (ev.event === "empty") {
    roomHeard = null;
    if (camCfg.presence && presence.here) return;     // this camera still sees someone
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
// One picture to the face catalog: who's here (and anyone new is greeted).
async function lookForPeople() {
  const cam = followCam();
  if (looking || !cam) return;
  looking = true;
  try {
    const got = await identifyPicture(await camObj(cam).snapshot({ maxSide: 768 }));
    if (got) presenceGreet(presence.faces(got.names, got.strangers));
  } catch { /* the camera or tool server: next time */ } finally { looking = false; }
}
async function identifyPicture(url) {
  const base = toolOrigin();
  if (!base) return null;
  const q = new URLSearchParams({ client: facetName(), room: settings.facetRoom || "" });
  const r = await fetch(`${base}/faces/identify?${q}`, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "image/jpeg" },
    body: await (await fetch(url)).blob(), signal: AbortSignal.timeout(5000) });
  if (!r.ok) return null;
  const j = await r.json();
  const faces = j.faces || [];
  lastLook = { url, faces, at: Date.now() };
  return { text: j.text || "", names: faces.filter((f) => f.name).map((f) => f.name), strangers: faces.filter((f) => !f.name).length };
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
  if (face.state !== "idle" || audio.playing) { setTimeout(sayArrival, 1000); return; }
  const e = pendingArrival;
  pendingArrival = null;
  // Someone it doesn't know: their face on the screen while it asks who they are.
  if (e.strangers) unknownFaces(60000).then((u) => u && showPicture(u.url)).catch(() => {});
  brain.notice(arrivalText(e));
}
// The room's been empty a while: sleep (it wakes when someone comes in).
setInterval(() => {
  if (!camCfg.presence || presence.here || Date.now() - emptySince < EMPTY_SLEEP) return;
  if (!emptyTold) { emptyTold = true; reportPresence("empty"); }   // the room's other Facets sleep too
  if (!powered) return;
  if (face.state !== "idle" || audio.playing) return;
  sleep();
}, 30000);
brain.extraNotes = () => [presence.note() || roomLine(), peopleLine()];
// Who's in the room, by name (this camera's looks, or another camera here): their memories come first.
brain.present = () => {
  const names = presence.here ? [...presence.people.keys()] : [];
  if (!names.length && roomHeard && Date.now() - roomHeard.at < 30 * 60000) names.push(...roomHeard.names);
  return names;
};
// Someone another camera in this room saw come in (in the last half hour).
function roomLine() {
  if (!roomHeard || Date.now() - roomHeard.at > 30 * 60000) return "";
  return roomHeard.names.length ? `In the room with you: ${roomHeard.names.join(", ")} (came in at ${new Date(roomHeard.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}).`
    : "Someone came into the room a little while ago.";
}
// Who's speaking, by voice: each turn's recording to the tool server's voice catalog (VoiceIndex),
// with whom the camera sees (an unnamed voice heard with one person again and again is theirs).
// Answers their name, or null (unknown, too short, or no voice recognition on the server).
brain.identifyVoice = async (wav) => {
  const base = toolOrigin();
  if (!base) return null;
  const q = new URLSearchParams({ client: facetName(), room: settings.facetRoom || "", present: brain.present().join(",") });
  const r = await fetch(`${base}/voices/identify?${q}`, { method: "POST", headers: { ...toolHeaders(), "Content-Type": "audio/wav" },
    body: wav, signal: AbortSignal.timeout(4000) });
  if (!r.ok) return null;
  const j = await r.json();
  return j.known && j.name ? j.name : null;
};
// Where this face is (the note's "You're in the Office, on the desktop computer."): brain.js hereLine.
brain.here = () => ({ room: settings.facetRoom, home: settings.home,
  device: shared ? "" : invokeAvailable() ? "the desktop computer" : "a web browser" });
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
    mode, servers: settings.servers,
    mcpUrl: settings.mcpUrl ?? pack.settings.tools?.url ?? "",
    mcpKey: settings.mcpKey || "",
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
// Display toggles, applied immediately and remembered. Default is the full window.
function displayToggle(id, key, apply) {
  const on = localStorage.getItem(key) === "1";
  $(id).checked = on;
  apply(on);
  $(id).onchange = (e) => { apply(e.target.checked); localStorage.setItem(key, e.target.checked ? "1" : "0"); };
}
displayToggle("s-frame", "facet.framed", (on) => document.body.classList.toggle("framed", on));
displayToggle("s-round", "facet.round", (on) => { $("bezel").classList.toggle("round", on); face.round = on; });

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
addEventListener("pointermove", () => {
  document.body.classList.remove("nocursor");
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => document.body.classList.add("nocursor"), 2500);
});
$("kiosk").onclick = () => setKiosk(true);
// ?kiosk=1 lays out fullscreen immediately; real fullscreen needs a gesture, so it's
// requested again when the user first taps to wake it.
if (qs.get("kiosk")) {
  document.body.classList.add("kiosk");
  $("power").addEventListener("click", () => setKiosk(true), { once: true });
}
fitCanvas();
if (!powered) status(ASLEEP);   // it starts asleep
