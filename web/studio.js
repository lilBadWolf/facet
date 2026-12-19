// Persona Studio: create and edit personas with a live, talking preview.

import "./keys.js";   // first: moves saved data from older key names
import { Face, EXPRESSIONS, RIGS } from "./face.js";
import { GIF_STATES, putGif, getGif, gifIds, gifData, storeGifData } from "./gifs.js";
import { screenLook } from "./puppet.js";
import { CHARACTERS } from "./toon.js";
import { Brain } from "./brain.js";
import { readyLines } from "./speechcache.js";
import { AudioIO } from "./audio.js";
import { loadPack, upsertCustom, deleteCustom, slugify, download, loadSettings } from "./store.js";
import { sharedServers } from "./share.js";
import { modelFor, clones, noModelMessage, DEFAULT_VOICE, loadRefClip, wavBlob } from "./voices.js";
import { hostOf, deviceSettings, withoutKeys } from "./servers.js";
import { deviceAddress, setDeviceAddress, sendToDevice, wifiList, wifiAdd, wifiForget, parseWifiFile, deviceCheck,
  deviceInfo, deviceFormatCard, knownDevices, rememberDevice, forgetDevice, deviceLabel, deviceRename, deviceLevels,
  compareVersions, bundledFirmware, pinFor, devicePin, unlockDevice, deviceUpdate, bundledFirmwareImage,
  validPin } from "./device.js";

const $ = (id) => document.getElementById(id);
let pack = await loadPack();
const settings = loadSettings(pack);                         // the same settings as the face page
const shared = await sharedServers();                       // opened via the desktop app's "Share on network"
if (shared) Object.assign(settings, shared, { routes: {} });

const face = new Face($("preview"));
const audio = new AudioIO();
const brain = new Brain(pack, settings);
let draft = null;           // persona being edited
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
let placing = null;         // which anchor the next preview click sets

const BLANK = {
  id: "", name: "", aliases: [], voice: "am_michael", speed: 1, greeting: "", idle_lines: [], system_prompt: "",
  face: { rig: "facet", rest: "neutral", palette: { primary: "#7FE7FF", accent: "#FFFFFF", glow: "#1C8FB0", bg: "#000000" }, scanlines: 0.12 },
};

// ---- voices -------------------------------------------------------------------
// Every persona speaks with the one speech model Settings picked: by default Qwen3-TTS, cloned
// from the persona's reference clip; any other model by the persona's voice name.
let models = null;          // speech model ids on all the servers, null if none could be reached
async function loadVoices() {
  if (!brain.servers.checked) await brain.servers.refresh();
  models = brain.servers.anyOk ? brain.ttsModels : null;
  if (draft) edit(draft, true);
  takesSoon();
}

// ---- list ---------------------------------------------------------------------
// The sidebar list on wide windows, a grouped picker in the top bar otherwise.
const kindOf = (p) => (p.custom ? (pack.builtinIds.has(p.id) ? "edited" : "custom") : "built-in");
function renderList() {
  $("list").replaceChildren(...pack.personas.map((p) => {
    const b = document.createElement("button");
    b.innerHTML = `<span></span><small>${p.available === false ? `hidden · ${kindOf(p)}` : kindOf(p)}</small>`;
    b.classList.toggle("hidden-persona", p.available === false);
    b.firstChild.textContent = p.name;
    b.setAttribute("aria-current", String(draft?.id === p.id));
    b.onclick = () => open(p.id);
    return b;
  }));
  const group = (label, list) => {
    const g = document.createElement("optgroup");
    g.label = label;
    g.append(...list.map((p) => new Option(
      p.name + (kindOf(p) === "edited" ? " · edited" : "") + (p.available === false ? " · hidden" : ""), p.id)));
    return g;
  };
  const builtins = pack.personas.filter((p) => pack.builtinIds.has(p.id));
  const mine = pack.personas.filter((p) => !pack.builtinIds.has(p.id));
  const isNew = draft && !pack.personas.some((p) => p.id === draft.id);
  $("pick").replaceChildren(...(isNew ? [new Option(draft.name || "New persona", "")] : []),
    group("Built-in", builtins), ...(mine.length ? [group("Yours", mine)] : []));
  $("pick").value = isNew ? "" : draft?.id ?? "";
}

// Unsaved edits: marked on the Save button, and confirmed before they'd be thrown away.
let dirty = false;
function setDirty(on) { dirty = on; document.body.classList.toggle("dirty", on); }
function discardOk() { return !dirty || confirm(`Discard your unsaved changes to ${draft?.name || "this persona"}?`); }
function open(id) {
  if (id === draft?.id) return;
  if (!discardOk()) return renderList();          // puts the picker back
  edit(structuredClone(pack.personas.find((p) => p.id === id)));
}
$("pick").onchange = (e) => open(e.target.value);
addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });

// ---- form <-> draft -------------------------------------------------------------
function edit(p, keepDirty = false) {
  loading = true;
  draft = p;
  draft.face ||= structuredClone(BLANK.face);
  draft.face.palette ||= structuredClone(BLANK.face.palette);
  const f = draft.face, pal = f.palette;
  $("name").value = p.name;
  $("aliases").value = (p.aliases || []).join(", ");
  $("greeting").value = p.greeting || "";
  $("idle-lines").value = (p.idle_lines || []).join("\n");
  $("lookup-lines").value = (p.lookup_lines || []).join("\n");
  $("available").checked = p.available !== false;
  $("prompt").value = p.system_prompt || "";
  $("speed").value = p.speed ?? 1;
  $("ref-text").value = p.qwen?.ref_text || "";
  $("voice-name").value = p.voice || "";
  $("ref-file").value = "";
  // A cartoon whose character isn't drawn any more opens as Facet's face.
  $("rig").value = f.rig in RIGS && !(f.rig === "toon" && !(f.character in CHARACTERS)) ? f.rig : "facet";
  $("character").value = f.character in CHARACTERS ? f.character : "yesman";
  $("rest").value = f.rest || "neutral";
  $("crt").checked = !!f.crt;
  for (const k of ["primary", "accent", "glow", "bg"]) $("c-" + k).value = pal[k] || BLANK.face.palette[k];
  $("scan").value = f.scanlines ?? 0.3;
  $("beauty").checked = !!f.rig_overrides?.beauty_mark;
  $("screen-look").value = screenLook(f);
  $("bright").value = f.brightness ?? 1;
  $("eyeW").value = f.anchors?.eyeW ?? 40;
  $("mouthW").value = f.anchors?.mouthW ?? 70;
  // Built-ins can't be deleted, only restored to the shipped version once edited.
  const builtin = pack.builtinIds.has(p.id);
  $("delete").textContent = builtin ? "Restore default" : "Delete";
  $("delete").classList.toggle("danger", !builtin);
  $("delete").disabled = !p.custom;
  $("delete").title = builtin ? (p.custom ? "Undo your edits and go back to the built-in version" : "Not edited: already the default") : "";
  sync(false);
  loading = false;
  setDirty(keepDirty && dirty);
  renderList();
  if (!keepDirty) msg("");
}

let loading = false;
// Pull the form into the draft without counting it as an edit (Hear, Try, Save, Export).
function readForm() { const was = loading; loading = true; sync(false); loading = was; }
function sync(animate = false) {
  if (!draft) return;
  if (!loading) setDirty(true);
  draft.name = $("name").value.trim();
  draft.aliases = $("aliases").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  draft.greeting = $("greeting").value.trim();
  draft.idle_lines = $("idle-lines").value.split("\n").map((s) => s.trim()).filter(Boolean);
  const look = $("lookup-lines").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (look.length) draft.lookup_lines = look; else delete draft.lookup_lines;
  if ($("available").checked) delete draft.available; else draft.available = false;
  draft.system_prompt = $("prompt").value;
  draft.speed = Number($("speed").value);
  $("speed-v").textContent = `${draft.speed.toFixed(2)}×`;
  syncVoice();
  const f = draft.face;
  f.rig = $("rig").value;
  f.rest = $("rest").value;
  if (f.rig === "toon") f.character = $("character").value; else delete f.character;
  $("toon-tools").hidden = f.rig !== "toon";
  f.crt = $("crt").checked;
  for (const k of ["primary", "accent", "glow", "bg"]) f.palette[k] = $("c-" + k).value;
  f.scanlines = Number($("scan").value);
  f.rig_overrides = { ...(f.rig_overrides || {}), beauty_mark: $("beauty").checked };
  f.screen = $("screen-look").value;
  delete f.tint;                                   // older personas: tint: true = phosphor
  f.brightness = Number($("bright").value);
  f.anchors = { ...(f.anchors || {}), eyeW: Number($("eyeW").value), mouthW: Number($("mouthW").value) };
  $("image-tools").hidden = f.rig !== "image";
  $("gif-tools").hidden = f.rig !== "gif";
  if (f.rig === "gif") drawGifSlots();
  document.documentElement.style.setProperty("--accent", f.palette.primary);
  face.setPersona(draft, animate);
  takesSoon();
}

for (const id of ["name", "aliases", "greeting", "idle-lines", "lookup-lines", "prompt", "speed", "scan", "beauty", "screen-look", "bright", "eyeW", "mouthW",
  "c-primary", "c-accent", "c-glow", "c-bg"]) $(id).addEventListener("input", () => sync(false));
$("rig").addEventListener("change", () => sync(true));
$("character").replaceChildren(...Object.entries(CHARACTERS).map(([id, ch]) => new Option(ch.label, id)));
$("rest").replaceChildren(...Object.keys(EXPRESSIONS).map((n) => new Option(n, n)));
for (const id of ["character", "rest", "crt", "available", "ref-text", "voice-name"]) $(id).addEventListener("input", () => sync(false));

// ---- the cloned voice ----------------------------------------------------------
function syncVoice() {
  const q = draft.qwen;
  if (q) q.ref_text = $("ref-text").value.trim();
  const name = $("voice-name").value.trim();
  if (name) draft.voice = name; else delete draft.voice;
  const model = modelFor(models, settings.ttsModel);
  const fallback = pack.settings.tts?.voice || DEFAULT_VOICE;
  $("voice-name").placeholder = `${fallback} (the default)`;
  $("ref-play").disabled = $("ref-clear").disabled = !q?.ref_audio;
  $("ref-info").textContent = q?.ref_audio ? `${q.ref_name || "Clip"} · ${(q.ref_seconds || 0).toFixed(1)} s`
    : "No clip: Qwen3-TTS speaks in its plain default voice.";
  const note = $("voice-note");
  note.classList.toggle("warn", !!models && !model);
  const where = brain.servers.list.length > 1 && !shared ? `, on ${hostOf(brain.servers.serverFor(model, "tts")?.url || "")}` : "";
  note.textContent = !models ? "Couldn't reach the model server to check its speech models."
    : !model ? noModelMessage(models, settings.ttsModel)
    : clones(model) ? `Speaking with ${model}${where}: it clones the clip below.`
    : `Speaking with ${model}${where}: it doesn't clone, so this persona uses the voice name below.`;
}

$("ref-file").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file || !draft) return;
  try {
    const clip = await loadRefClip(file);
    draft.qwen = { ...(draft.qwen || {}), ref_audio: clip.wav, ref_seconds: clip.seconds, ref_name: file.name };
    sync(false);
    msg(clip.trimmed ? "Clip trimmed to 15 s. Shorter clips (5–11 s) usually clone better." :
      clip.seconds < 4 ? "That clip is short: 5–11 s of speech clones much better." : "Clip loaded. Finding its words…");
    const words = await brain.transcribe(wavBlob(clip.wav)).catch(() => "");
    if (words) {
      $("ref-text").value = words;
      sync(false);
      if (!clip.trimmed && clip.seconds >= 4) msg("Clip loaded. Check the words match it exactly, then ▶ Hear the greeting.");
    } else if (!clip.trimmed && clip.seconds >= 4) msg("Clip loaded. Type its exact words below (no speech-to-text model found).");
  } catch (err) { msg(`Couldn't read that audio file: ${err.message}`, true); }
};
let refAudio = null;
$("ref-play").onclick = () => {
  if (!draft?.qwen?.ref_audio) return;
  refAudio?.pause();
  refAudio = new Audio(URL.createObjectURL(wavBlob(draft.qwen.ref_audio)));
  refAudio.onended = () => URL.revokeObjectURL(refAudio.src);
  refAudio.play();
};
$("ref-clear").onclick = () => {
  if (!draft?.qwen) return;
  delete draft.qwen;
  $("ref-text").value = "";
  sync(false);
  msg("Clip removed. Save to keep the change.");
};

// ---- GIF face: a list of GIFs per slot (gifs.js) ------------------------------------
const GIF_SLOTS = ["default", ...GIF_STATES, ...Object.keys(EXPRESSIONS).filter((e) => e !== "neutral" && !GIF_STATES.includes(e))];
const gifUrls = new Map();             // id -> object URL, for the thumbnails
async function gifThumb(id) {
  if (!gifUrls.has(id)) {
    const blob = await getGif(id).catch(() => null);
    gifUrls.set(id, blob ? URL.createObjectURL(blob) : "");
  }
  return gifUrls.get(id);
}
let gifSlotsFor = "";
async function drawGifSlots() {
  const gifs = (draft.face.gifs ||= {});
  const key = JSON.stringify(gifs);
  if (key === gifSlotsFor && $("gif-slots").childElementCount) return;
  gifSlotsFor = key;
  const rows = [];
  for (const slot of GIF_SLOTS) {
    const list = gifs[slot] || [];
    const row = document.createElement("div");
    row.className = "gif-slot";
    const name = document.createElement("span");
    name.textContent = slot[0].toUpperCase() + slot.slice(1) + (slot === "default" ? " *" : "");
    const box = document.createElement("div");
    box.className = "gif-list";
    for (const id of list) {
      const b = document.createElement("button");
      b.className = "gif-thumb"; b.title = "Remove this GIF";
      const img = document.createElement("img");
      img.alt = slot;
      img.src = await gifThumb(id);
      const x = document.createElement("span"); x.textContent = "✕";
      b.append(img, x);
      b.onclick = () => {
        gifs[slot] = list.filter((g) => g !== id);
        if (!gifs[slot].length) delete gifs[slot];
        sync(false);
      };
      box.append(b);
    }
    const add = document.createElement("label");
    add.className = "btn gif-add";
    add.textContent = "+ GIF";
    const input = Object.assign(document.createElement("input"), { type: "file", accept: "image/gif", multiple: true, hidden: true });
    input.onchange = async () => {
      try {
        for (const f of input.files) {
          const id = await putGif(f);
          gifs[slot] = [...new Set([...(gifs[slot] || []), id])];
        }
        msg("GIF added. Save to keep it.");
      } catch (e) { msg(e.message, true); }
      sync(false);
    };
    add.append(input);
    box.append(add);
    row.append(name, box);
    rows.push(row);
  }
  $("gif-slots").replaceChildren(...rows);
}

// ---- picture upload + anchors ----------------------------------------------------
$("image").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const img = await createImageBitmap(file);
  const cv = document.createElement("canvas");
  cv.width = cv.height = 480;
  const s = Math.max(480 / img.width, 480 / img.height);
  cv.getContext("2d").drawImage(img, (480 - img.width * s) / 2, (480 - img.height * s) / 2, img.width * s, img.height * s);
  draft.face.image = cv.toDataURL("image/jpeg", 0.85);      // ~50-90 KB: fits localStorage and flash
  draft.face.anchors ||= {};
  if (!draft.face.anchors.eyeL) Object.assign(draft.face.anchors, { eyeL: [195, 210], eyeR: [285, 210], mouth: [240, 330] });
  sync(false);
  setPlacing("eyeL");
  msg("Picture loaded. Click the left eye on the preview, then the right eye, then the middle of the mouth.");
};
const PLACE_HINT = {
  eyeL: "Click the center of the left eye (as you look at the picture).",
  eyeR: "Now click the center of the right eye.",
  mouth: "Now click the middle of the mouth, where the lips meet.",
};
function setPlacing(name) {
  placing = name;
  document.querySelectorAll("[data-anchor]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.anchor === placing)));
  $("preview").classList.toggle("placing", !!placing);
  $("place-hint").textContent = PLACE_HINT[placing] ||
    "Mark the features: pick one, then click on the preview. Marking both eyes sizes the eyes and mouth for you; fine-tune with the sliders.";
}
document.querySelectorAll("[data-anchor]").forEach((b) =>
  b.addEventListener("click", () => setPlacing(placing === b.dataset.anchor ? null : b.dataset.anchor)));
$("preview").addEventListener("click", (e) => {
  if (!placing || !draft) return;
  const r = $("preview").getBoundingClientRect();
  const an = draft.face.anchors;
  an[placing] = [Math.round((e.clientX - r.left) / r.width * 480), Math.round((e.clientY - r.top) / r.height * 480)];
  if (placing !== "mouth" && an.eyeL && an.eyeR) {
    // Faces are proportioned alike: size the eyes and mouth from the distance between the eyes.
    const d = Math.hypot(an.eyeR[0] - an.eyeL[0], an.eyeR[1] - an.eyeL[1]);
    $("eyeW").value = Math.round(clamp(d * 0.45, 12, 120));
    $("mouthW").value = Math.round(clamp(d * 0.95, 20, 200));
    sync(false);
  }
  const order = ["eyeL", "eyeR", "mouth"];
  setPlacing(order[order.indexOf(placing) + 1] || null);   // walk left eye -> right eye -> mouth
  face.setPersona(draft, false);
});

// ---- preview controls --------------------------------------------------------------
$("exprs").replaceChildren(...Object.keys(EXPRESSIONS).map((n) => {
  const b = document.createElement("button");
  b.className = "btn"; b.textContent = n;
  b.onclick = () => face.setExpression(n);
  return b;
}));
let fake = null;
function fakeTalk(seconds = 3) {
  clearInterval(fake);
  face.setState("speaking");
  const t0 = performance.now();
  fake = setInterval(() => {
    const t = (performance.now() - t0) / 1000;
    if (t > seconds) { clearInterval(fake); fake = null; face.setState("idle"); return; }
    face.audioLevel = Math.max(0, Math.sin(t * 17) * 0.5 + Math.sin(t * 6.3) * 0.35 + 0.25);
    face.audioBright = 0.5 + Math.sin(t * 3.1) * 0.4;
  }, 16);
}
$("st-listen").onclick = () => face.setState("listening");
$("st-think").onclick = () => face.setState("thinking");
$("st-talk").onclick = () => fakeTalk();
$("st-idle").onclick = () => face.setState("idle");

// Real audio preview through omlx, with lip-sync.
(function tick() {
  if (!fake) { audio.sample(); face.audioLevel = audio.playing ? audio.level : 0; face.audioBright = audio.bright; }
  if (!fake && face.state === "speaking" && !audio.playing) face.setState("idle");
  requestAnimationFrame(tick);
})();
brain.addEventListener("audio", (e) => audio.play(e.detail, pack.settings.tts.sample_rate));
brain.addEventListener("state", (e) => face.setState(e.detail));
brain.addEventListener("face", (e) => face.setExpression(e.detail));
brain.addEventListener("error", (e) => msg(e.detail, true));
brain.addEventListener("say", (e) => msg(`“${e.detail}”`));

function useDraft() {
  readForm();
  const p = { ...draft, id: draft.id || slugify(draft.name || "draft") };
  brain.personas = [p];
  brain.persona = p;
}
$("hear").onclick = async () => {
  if (!draft?.greeting) return msg("Write a greeting first.");
  await audio.start(); audio.stopPlayback(); brain.abort(); useDraft();
  brain.play([brain.segment({ text: draft.greeting, expr: "happy" }, (brain.abortCtl = new AbortController())), null], brain.abortCtl)
    .catch((e) => msg(e.message, true));
};
$("try").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("try-text").value.trim();
  if (!text || !draft) return;
  $("try-text").value = "";
  await audio.start(); audio.stopPlayback(); useDraft();
  brain.histories = {};
  brain.textTurn(text);
};

// ---- ready-made lines: hear each recording, record any again ---------------------------
// The face and the device play these recordings every time (speechcache.js), so a bad take is
// worth replacing here. The keys follow the draft: change a line, the clip or the speed, and
// that line shows as not recorded yet.
let takesTimer, takesBusy = false;
function takesSoon() { clearTimeout(takesTimer); takesTimer = setTimeout(renderTakes, 350); }

function takeReq(text) { return brain.speechReq(draft, text); }

async function renderTakes() {
  if (!draft) return;
  const lines = readyLines(draft, pack.settings.lookup_lines);
  const kind = (t) => (t === draft.greeting?.trim() ? "greeting" : (draft.idle_lines || []).includes(t) ? "idle" : "lookup");
  if (!brain.servers.checked || !brain.ttsModel()) {
    $("takes").replaceChildren();
    $("takes-info").textContent = brain.servers.checked ? noModelMessage(brain.ttsModels, settings.ttsModel) : "Checking the model servers…";
    $("takes-make").disabled = true;
    return;
  }
  if (!brain.speechCache.ok) {
    $("takes").replaceChildren();
    $("takes-info").textContent = "Recordings can only be kept on a secure page (https or localhost).";
    $("takes-make").disabled = true;
    return;
  }
  const rows = await Promise.all(lines.map(async (text) => ({ text, ready: !!(await brain.speechCache.get(takeReq(text))) })));
  $("takes").replaceChildren(...rows.map(({ text, ready }) => {
    const li = document.createElement("li");
    li.classList.toggle("missing", !ready);
    li.innerHTML = `<button class="btn" type="button" title="Play">▶</button><button class="btn" type="button" title="Record it again">↻</button><span class="say"></span><span class="kind"></span>`;
    li.querySelector(".say").textContent = text;
    li.querySelector(".kind").textContent = `${kind(text)}${ready ? "" : " · not recorded"}`;
    const [play, again] = li.querySelectorAll("button");
    play.onclick = () => takeAction(li, text, false);
    again.onclick = () => takeAction(li, text, true);
    return li;
  }));
  const missing = rows.filter((r) => !r.ready).length;
  $("takes-info").textContent = !rows.length ? "No greeting, idle or lookup lines yet."
    : missing ? `${missing} of ${rows.length} not recorded yet.` : `All ${rows.length} recorded.`;
  $("takes-make").disabled = !missing || takesBusy;
}

// Plays a line's recording (making it first if there's none), or records it again and plays that.
async function takeAction(li, text, again) {
  if (takesBusy) return;
  takesBusy = true;
  li.classList.add("busy");
  try {
    await audio.start(); audio.stopPlayback(); brain.abort();
    const req = takeReq(text);
    let pcm = again ? null : await brain.speechCache.get(req);
    if (!pcm) {
      msg(again ? `Recording again: “${text}”` : `Recording: “${text}”`);
      pcm = await brain.fetchSpeech(req);
      await brain.speechCache.put(req, pcm);
    }
    face.setState("speaking");
    audio.play(pcm, pack.settings.tts.sample_rate);
    msg(`“${text}”`);
  } catch (e) {
    msg(`Couldn't record it: ${e.message}`, true);
  } finally {
    takesBusy = false;
    renderTakes();
  }
}

$("takes-make").onclick = async () => {
  if (takesBusy || !draft) return;
  takesBusy = true;
  $("takes-make").disabled = true;
  try {
    const todo = [];
    for (const text of readyLines(draft, pack.settings.lookup_lines)) if (!(await brain.speechCache.get(takeReq(text)))) todo.push(text);
    for (const [i, text] of todo.entries()) {
      $("takes-info").textContent = `Recording ${i + 1} of ${todo.length}…`;
      const req = takeReq(text);
      await brain.speechCache.put(req, await brain.fetchSpeech(req));
    }
    msg(todo.length ? `Recorded ${todo.length}. Give them a listen.` : "All recorded already.");
  } catch (e) {
    msg(`Couldn't record: ${e.message}`, true);
  } finally {
    takesBusy = false;
    renderTakes();
  }
};

// ---- save / delete / import / export -------------------------------------------------
function msg(text, err = false) { $("msg").textContent = text; $("msg").style.color = err ? "#ff8a80" : ""; }
function validate() {
  if (!draft.name) return "Give the persona a name.";
  if (!draft.system_prompt.trim()) return "Describe their personality.";
  if (draft.face.rig === "image" && !draft.face.image) return "Upload a picture, or pick another face style.";
  if (draft.face.rig === "gif" && !draft.face.gifs?.default?.length) return "Add a Default GIF, or pick another face style.";
  if (draft.qwen?.ref_audio && !draft.qwen.ref_text) return "Type the exact words spoken in the Qwen3-TTS reference clip.";
  return null;
}
$("save").onclick = async () => {
  readForm();
  const err = validate();
  if (err) return msg(err, true);
  draft.id ||= slugify(draft.name);
  if (!draft.custom && !pack.builtinIds.has(draft.id) && pack.personas.some((p) => p.id === draft.id)) draft.id += "-" + Date.now().toString(36).slice(-4);
  try { upsertCustom(draft); } catch (e) { return msg(`Couldn't save (storage full?): ${e.message}`, true); }
  pack = await loadPack();
  edit(structuredClone(pack.personas.find((p) => p.id === draft.id)));
  msg("Saved. It's now in the persona list on the face page.");
};
$("delete").onclick = async () => {
  if (!draft?.custom) return;
  const id = draft.id, builtin = pack.builtinIds.has(id);
  const ask = builtin
    ? `Restore ${draft.name} to the default? Your edits to this persona (name, voice, prompt, face, picture) will be lost.`
    : `Delete ${draft.name}?`;
  if (!confirm(ask)) return;
  deleteCustom(id);
  pack = await loadPack();
  edit(structuredClone(pack.personas.find((p) => p.id === id) || pack.personas[0]));
  msg(builtin ? `Restored ${pack.personas.find((p) => p.id === id)?.name || "it"} to the default.` : "Deleted.");
};
$("new").onclick = () => { if (discardOk()) edit(structuredClone(BLANK)); };
// One persona, everything included: prompt, voices (and the cloning clip), face, picture.
async function saveExport(name, data, what) {
  try {
    const where = await download(name, data);
    if (where) msg(typeof where === "string" ? `Exported ${what} to ${where}` : `Exported ${what}.`);
  } catch (e) { msg(`Export failed: ${e.message || e}`, true); }
}
$("export-one").onclick = async () => {
  readForm();
  const { custom, ...p } = structuredClone(draft);
  if (p.face?.rig === "gif" && gifIds(p.face).length) p.face.gifData = await gifData(p.face);
  const parts = [p.face?.image && "picture", p.face?.gifData && "GIFs", p.qwen?.ref_audio && "voice clip"].filter(Boolean);
  const what = (p.name || "the persona") + (parts.length ? ` (${parts.join(" and ")} included)` : "");
  saveExport(`${p.id || slugify(p.name || "persona")}.persona.json`, p, what);
};
$("export-all").onclick = () => {
  const { builtinIds, ...rest } = pack;
  // Voice clips stay in: the device clones each persona's voice from them, as this app does.
  const slim = ({ custom, ...p }) => p;
  // The device gets this app's model picks and servers (a shared page's relays mean nothing to it).
  // Keys stay out: a pack file gets passed around, and web/pack.json is built into the firmware.
  const s = withoutKeys(shared ? rest.settings : deviceSettings(rest.settings, settings, brain.servers));
  saveExport("pack.json", { ...rest, settings: s, personas: pack.personas.map(slim) }, "the pack");
};
$("import").onclick = () => { if (discardOk()) $("import-file").click(); };
$("import-file").onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    const list = Array.isArray(data.personas) ? data.personas : [data];
    for (const p of list) {
      if (!p.name || !p.system_prompt) throw new Error("not a persona file");
      p.id ||= slugify(p.name);
      if (!(p.face?.rig in RIGS)) p.face = { ...structuredClone(BLANK.face), ...(p.face || {}), rig: "facet" };
      await storeGifData(p.face);
      upsertCustom(p);
    }
    pack = await loadPack();
    edit(structuredClone(pack.personas.find((p) => p.id === (list[0].id))));
    msg(`Imported ${list.length} persona${list.length > 1 ? "s" : ""}.`);
  } catch (err) { msg(`Import failed: ${err.message}`, true); }
  e.target.value = "";
};

// Identity / Voice / Face: folded sections stay folded next time.
const FOLDS = "facet.studio-folds";
const folded = new Set(JSON.parse(localStorage.getItem(FOLDS) || "[]"));
for (const d of document.querySelectorAll("details.fold")) {
  d.open = !folded.has(d.id);
  d.addEventListener("toggle", () => {
    if (d.open) folded.delete(d.id); else folded.add(d.id);
    localStorage.setItem(FOLDS, JSON.stringify([...folded]));
  });
}

await loadVoices();
// Open on the persona the face page is showing (its link passes ?persona=; else the last one used).
const startId = new URLSearchParams(location.search).get("persona") || localStorage.getItem("facet.persona");
edit(structuredClone(pack.personas.find((p) => p.id === startId) || pack.personas[0]));

// ---- send to device ---------------------------------------------------------------
$("dev-addr").value = deviceAddress();
$("dev-addr").addEventListener("change", () => { setDeviceAddress($("dev-addr").value); showDevices(); refreshDevice(); });
// The desktop app can look for Facets on the network; a browser page can't, so it asks for the address.
const canFind = !!window.__TAURI__?.core?.invoke && !shared;
$("dev-scan").hidden = !canFind;
let finding = null, lastFound = [];
function devSay(text, err = false) { $("dev-msg").textContent = text; $("dev-msg").classList.toggle("err", err); }

// The list: every Facet used from here (by name), with the ones Find just saw first.
function showDevices() {
  const list = $("dev-found"), cur = $("dev-addr").value.trim();
  const seen = new Map(lastFound.map((d) => [d.address, d]));
  const all = [...lastFound, ...knownDevices().filter((d) => !seen.has(d.address))];
  list.replaceChildren(...all.map((d) => {
    const row = document.createElement("div");
    row.className = "dev-item";
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn"; b.classList.toggle("on", d.address === cur);
    const label = deviceLabel(d);
    b.append(label === d.address ? `Facet at ${d.address}` : label);
    const small = document.createElement("small");
    const n = d.info?.personas?.length;
    small.textContent = [label === d.address ? "" : d.address,
      n === undefined ? (seen.has(d.address) ? "" : "saved") : `${n} persona${n === 1 ? "" : "s"}${d.info?.sent_pack ? "" : ", built-in pack"}`]
      .filter(Boolean).join(" · ");
    b.append(small);
    b.onclick = () => pickDevice(d.address);
    row.append(b);
    if (!seen.has(d.address)) {
      const x = document.createElement("button");
      x.type = "button"; x.className = "btn"; x.textContent = "Forget"; x.title = "Take it off this list (the Facet keeps everything)";
      x.onclick = () => { forgetDevice(d.address); if ($("dev-addr").value.trim() === d.address) $("dev-addr").value = ""; showDevices(); };
      row.append(x);
    }
    return row;
  }));
}
function pickDevice(addr) {
  $("dev-addr").value = addr; setDeviceAddress(addr);
  showDevices(); refreshDevice();
}
// "Send ready-made lines": a choice kept here, offered only when the Facet has a microSD card.
const READY_NOTE = $("dev-ready-note").textContent;
$("dev-ready").checked = localStorage.getItem("facet.sendReady") !== "0";
$("dev-ready").onchange = () => localStorage.setItem("facet.sendReady", $("dev-ready").checked ? "1" : "0");
function showReady(info) {
  const sd = info?.sd, box = $("dev-ready");
  box.disabled = !!info && !sd?.card;   // unknown (not asked yet): left as chosen
  box.checked = !box.disabled && localStorage.getItem("facet.sendReady") !== "0";
  $("dev-sd-format").hidden = !sd?.card && !sd?.unreadable;
  $("dev-ready-note").textContent = !info ? READY_NOTE
    : !sd ? "This Facet's firmware can't take them yet: update it first."
    : sd.unreadable ? "This Facet has a card, but it isn't FAT32 (most cards over 32 GB come as exFAT). Format it to use it."
    : !sd.card ? "No microSD card found in this Facet. It needs one, formatted FAT32 (most cards over 32 GB come as exFAT)."
    : `${READY_NOTE.replace(/ Needs a microSD card.*$/s, "")} Its card has ${(sd.free / 1e9).toFixed(1)} GB free.`;
}
$("dev-sd-format").onclick = async () => {
  const addr = $("dev-addr").value.trim(), btn = $("dev-sd-format"), out = $("dev-msg");
  const name = $("dev-name").value || addr;
  if (!addr || !confirm(`Erase everything on the microSD card in ${name} and make it FAT32?\n\n`
    + "Whatever is on the card now (photos, files) is gone for good. Facet only keeps ready-made lines there.")) return;
  btn.disabled = true;
  out.classList.remove("err");
  out.textContent = "Formatting the card… (up to half a minute)";
  try {
    await deviceFormatCard(addr);
    out.textContent = "The card is ready for ready-made lines.";
  } catch (e) {
    out.textContent = e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't format the card: ${e.message || e}`;
    out.classList.add("err");
  } finally {
    btn.disabled = false;
    refreshDevice();
  }
};
async function readyTake(p, text) {
  try { return await brain.speechCache.get(brain.speechReq(p, text)); } catch { return null; }
}

// Ask the picked Facet its name (and keep it in the list), and its Wi-Fi if that's open.
async function refreshDevice() {
  const addr = $("dev-addr").value.trim();
  $("dev-name").value = "";
  $("dev-levels").hidden = true;
  $("dev-pin-row").hidden = true; $("dev-pin").value = "";
  showFirmware(null);
  showReady(null);
  if ($("dev-wifi").open) refreshWifi();
  if (!addr) return;
  try {
    const info = await deviceInfo(addr);
    if (info.device !== "facet" || $("dev-addr").value.trim() !== addr) return;
    $("dev-name").value = info.name && info.name !== "Facet" ? info.name : "";
    rememberDevice(addr, info.name || "");
    showDevices();
    if (typeof info.volume === "number") {             // firmware from before these: no sliders
      $("dev-vol").value = info.volume; $("dev-bright").value = info.brightness;
      $("dev-levels").hidden = false;
      $("dev-switch-row").hidden = !info.transition;   // 0.1.4 on
      if (info.transition) $("dev-switch").value = info.transition;
    }
    $("dev-room-row").hidden = info.room === undefined;   // firmware from before rooms
    $("dev-room").value = info.room || "";
    await showPin(addr, info);
    showFirmware(info);
    showReady(info);
  } catch { /* not reachable now: Send and Check servers say so */ }
}
// The PIN row: none yet (set one), set and known here (change or remove), or set and not known
// here (unlock). Firmware from before 0.1.4 has no PIN: no row.
let pinState = "none";                  // none | known | locked
async function showPin(addr, info) {
  if (typeof info.pin !== "boolean") return;
  pinState = !info.pin ? "none" : "locked";
  if (info.pin && pinFor(addr)) {
    try { await unlockDevice(addr, pinFor(addr)); pinState = "known"; } catch { /* stale: ask again */ }
  }
  $("dev-pin-label").textContent = { none: "PIN (none: anyone on your Wi-Fi can change this Facet)",
    known: "PIN (set; type a new one to change it)", locked: "This Facet has a PIN: enter it to change anything" }[pinState];
  $("dev-pin-set").textContent = pinState === "locked" ? "Unlock" : pinState === "known" ? "Change" : "Set PIN";
  $("dev-pin-off").hidden = pinState !== "known";
  $("dev-pin-row").hidden = false;
}
$("dev-pin-set").onclick = async () => {
  const addr = $("dev-addr").value.trim(), pin = $("dev-pin").value.trim();
  if (!pin || !validPin(pin)) { devSay("A PIN is 4 to 8 digits.", true); return; }
  try {
    if (pinState === "locked") { await unlockDevice(addr, pin); devSay("Unlocked: this app remembers the PIN for this Facet."); }
    else { await devicePin(addr, pin); devSay("PIN set. This app remembers it; other apps will ask for it."); }
    refreshDevice();
  } catch (e) { devSay(`Couldn't: ${e.message || e}`, true); }
};
$("dev-pin-off").onclick = async () => {
  const addr = $("dev-addr").value.trim();
  try { await devicePin(addr, ""); devSay("PIN removed."); refreshDevice(); }
  catch (e) { devSay(`Couldn't remove it: ${e.message || e}`, true); }
};
// Which firmware the picked Facet runs, and whether the app carries a newer one.
async function showFirmware(info) {
  const el = $("dev-fw");
  el.textContent = ""; el.classList.remove("old");
  if (!info) return;
  const have = info.firmware, latest = await bundledFirmware();
  if ($("dev-addr").value.trim() && !have) {
    el.textContent = `This Facet's firmware is older than 0.1.3${latest ? `; flash ${latest} from the flasher` : ""} for names, volume and brightness.`;
    el.classList.add("old");
    return;
  }
  const cmp = compareVersions(have, latest), ota = compareVersions(have, "0.1.4") !== -1;
  el.textContent = cmp !== -1 ? (compareVersions(have, have) === 0 ? `Firmware ${have}.` : "")
    : ota ? `Firmware ${have}: ${latest} is out.`
    : `Firmware ${have}: ${latest} is out. Flash it once by USB from the flasher; after that it updates over Wi-Fi.`;
  el.classList.toggle("old", cmp === -1);
  $("dev-update").hidden = !(cmp === -1 && ota);
  $("dev-update").dataset.version = latest || "";
}
$("dev-update").onclick = async () => {
  const addr = $("dev-addr").value.trim(), b = $("dev-update");
  const bytes = await bundledFirmwareImage();
  if (!bytes) { devSay("This app doesn't carry a firmware image to send.", true); return; }
  b.disabled = true;
  try {
    const r = await deviceUpdate(addr, bytes, (step) => devSay(step === "sending"
      ? "Sending the firmware… (half a minute; its screen shows UPDATING)" : "It's restarting with the new firmware…"));
    devSay(`Updated to ${r.info?.firmware || r.version}. Everything on it stays as it was.`);
    refreshDevice();
  } catch (e) {
    devSay(e.status === 404 ? "This Facet's firmware can't update over Wi-Fi yet: flash it once by USB from the flasher."
      : `The update didn't go: ${e.message || e}`, true);
  } finally { b.disabled = false; }
};
// Sliders: sent a moment after you stop moving them, so the device writes its flash once.
const levelTimers = {};
for (const [id, key] of [["dev-vol", "volume"], ["dev-bright", "brightness"]]) {
  $(id).addEventListener("input", () => {
    clearTimeout(levelTimers[key]);
    const addr = $("dev-addr").value.trim(), value = Number($(id).value);
    levelTimers[key] = setTimeout(() => deviceLevels(addr, { [key]: value })
      .catch((e) => devSay(`Couldn't change the ${key}: ${e.message || e}`, true)), 250);
  });
}
$("dev-switch").addEventListener("change", () => {
  deviceLevels($("dev-addr").value.trim(), { transition: $("dev-switch").value })
    .catch((e) => devSay(`Couldn't change how personas change: ${e.message || e}`, true));
});
async function findDevices() {
  if (finding) return finding;
  $("dev-scan").disabled = true;
  devSay("Looking for your Facet on the Wi-Fi…");
  finding = window.__TAURI__.core.invoke("scan_devices").then((found) => {
    lastFound = found;
    for (const d of found) rememberDevice(d.address, d.info?.name || "");
    if (!found.length) {
      showDevices();
      devSay("No Facet answered. Check it shows its face (not \"no Wi-Fi\") and is on the same network, or type its address.", true);
      return;
    }
    const known = found.find((d) => d.address === $("dev-addr").value.trim());
    pickDevice((known || found[0]).address);
    const names = found.map(deviceLabel);
    const twins = names.filter((n, i) => names.indexOf(n) !== i).length;
    devSay(found.length === 1 ? `Found ${deviceLabel(found[0]) === found[0].address ? "your Facet" : deviceLabel(found[0])}.`
      : `Found ${found.length} Facets: pick one.${twins ? " Some share a name: give each its own (Rename)." : ""}`);
  }).catch((e) => devSay(`Couldn't look for devices: ${e.message || e}`, true))
    .finally(() => { finding = null; $("dev-scan").disabled = false; });
  return finding;
}
$("dev-rename").onclick = async () => {
  const addr = $("dev-addr").value.trim(), name = $("dev-name").value.trim();
  if (!addr) { devSay("Pick or type the Facet's address first.", true); return; }
  if (!/^[A-Za-z0-9 ._'-]{0,24}$/.test(name)) { devSay("A name is up to 24 letters, digits, spaces and . _ ' -", true); return; }
  $("dev-rename").disabled = true;
  try {
    const r = await deviceRename(addr, name);
    rememberDevice(r.address, r.name, addr);
    lastFound = lastFound.map((d) => d.address === addr ? { ...d, address: r.address, info: { ...d.info, name: r.name, host: r.host } } : d);
    if (r.address !== addr) { $("dev-addr").value = r.address; setDeviceAddress(r.address); }
    showDevices();
    devSay(name ? `Named it ${r.name}. On the network it's now ${r.host}.local.` : `Name cleared: it's Facet again, at ${r.host}.local.`);
  } catch (e) {
    devSay(/^404/.test(e.message) ? "This Facet's firmware is too old to take a name: update it from the flasher first."
      : `Couldn't rename it: ${e.message || e}`, true);
  } finally { $("dev-rename").disabled = false; }
};
$("dev-name").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-rename").click(); });
$("dev-room-set").onclick = async () => {
  const addr = $("dev-addr").value.trim(), room = $("dev-room").value.trim();
  if (!addr) return;
  $("dev-room-set").disabled = true;
  try {
    const r = await deviceLevels(addr, { room });
    $("dev-room").value = r.room ?? room;
    devSay(room ? `This Facet is in the ${room} now.` : "Room cleared.");
  } catch (e) {
    devSay(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't set the room: ${e.message || e}`, true);
  } finally { $("dev-room-set").disabled = false; }
};
$("dev-room").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-room-set").click(); });
$("dev-scan").onclick = findDevices;
$("dev-open").onclick = () => {
  $("dev-dialog").showModal();
  showDevices();
  if (canFind) findDevices();
  else { refreshDevice(); if (!$("dev-addr").value) $("dev-addr").focus(); }
};
$("dev-close").onclick = () => $("dev-dialog").close();

// ---- can the device reach its servers? ----
const JOB = { chat: "chat", stt: "speech-to-text", tts: "voice" };
$("dev-check").onclick = async () => {
  const addr = $("dev-addr").value.trim(), out = $("dev-msg");
  const say = (t, err = false) => { out.textContent = t; out.classList.toggle("err", err); };
  if (!addr) { say("Pick or type the Facet's address first.", true); return; }
  $("dev-check").disabled = true;
  say("Asking the Facet to reach its servers…");
  try {
    const r = await deviceCheck(addr);
    const lines = (r.servers || []).map((s) => {
      const what = (s.jobs || []).map((j) => JOB[j] || j).join(", ");
      return s.error ? `✗ ${what} (${hostOf(s.url)}): ${s.error}` : `✓ ${what} (${hostOf(s.url)}), ${s.ms} ms`;
    });
    say(lines.join("\n") || "The Facet has no model servers set.", (r.servers || []).some((s) => s.error));
  } catch (e) {
    say(/^404/.test(e.message) ? "This Facet's firmware is too old to check its servers: update it from the flasher first."
      : `Couldn't reach the Facet: ${e.message || e}`, true);
  } finally { $("dev-check").disabled = false; }
};

// ---- the device's Wi-Fi networks ----
function wifiSay(text, err = false) { $("wifi-msg").textContent = text; $("wifi-msg").classList.toggle("err", err); }
function showWifi(w) {
  const list = $("wifi-list");
  list.replaceChildren(...(w.networks || []).map((ssid) => {
    const row = document.createElement("div");
    row.className = "wifi-net";
    const name = document.createElement("span");
    name.textContent = ssid;
    if (ssid === w.current) {
      const now = document.createElement("small");
      now.textContent = ` connected, ${w.rssi} dBm`;
      name.append(now);
    }
    const forget = document.createElement("button");
    forget.type = "button"; forget.className = "btn"; forget.textContent = "Forget";
    forget.onclick = async () => {
      if (ssid === w.current && !confirm(`Forget ${ssid}? The Facet stays on it until the connection drops, then joins another known network.`)) return;
      try { showWifi(await wifiForget($("dev-addr").value, ssid)); wifiSay(`Forgot ${ssid}.`); }
      catch (e) { wifiSay(`Couldn't forget it: ${e.message || e}`, true); }
    };
    row.append(name, forget);
    return row;
  }));
  if (!w.networks?.length) wifiSay("No networks saved yet.");
}
async function refreshWifi() {
  const addr = $("dev-addr").value.trim();
  $("wifi-list").replaceChildren();
  if (!addr) { wifiSay("Pick or type the Facet's address first."); return; }
  wifiSay("Asking the Facet…");
  try { const w = await wifiList(addr); wifiSay(""); showWifi(w); }
  catch (e) {
    wifiSay(/^404/.test(e.message) ? "This Facet's firmware is too old to keep several networks: update it from the flasher first."
      : `Couldn't reach the Facet: ${e.message || e}`, true);
  }
}
async function addWifi(networks) {
  const addr = $("dev-addr").value.trim();
  if (!addr) { wifiSay("Pick or type the Facet's address first.", true); return; }
  try {
    const w = await wifiAdd(addr, networks);
    showWifi(w);
    const bad = w.errors?.length ? ` Not added: ${w.errors.join(", ")}.` : "";
    const n = networks.length - (w.errors?.length || 0);
    wifiSay(`Added ${n} network${n === 1 ? "" : "s"}.${bad}`, !!bad);
  } catch (e) { wifiSay(`Couldn't add: ${e.message || e}`, true); }
}
$("dev-wifi").addEventListener("toggle", () => { if ($("dev-wifi").open) refreshWifi(); });
$("wifi-add").onclick = async () => {
  try {
    const [n] = parseWifiFile(JSON.stringify([{ ssid: $("wifi-ssid").value, password: $("wifi-pass").value }]));
    await addWifi([n]);
    $("wifi-ssid").value = $("wifi-pass").value = "";
  } catch (e) { wifiSay(e.message, true); }
};
$("wifi-load").onclick = () => $("wifi-file").click();
$("wifi-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try { await addWifi(parseWifiFile(await file.text())); }
  catch (err) { wifiSay(err.message, true); }
};
$("dev-addr").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-send").click(); });
$("dev-send").onclick = async () => {
  const addr = $("dev-addr").value.trim(), out = $("dev-msg"), bar = $("dev-prog");
  const say = (text, err = false) => { out.textContent = text; out.classList.toggle("err", err); };
  if (finding) { say("Still looking for your Facet…"); return; }
  if (!addr) { say(canFind ? "No Facet picked: press Find, or type its address." : "Type the device's address first: its IP, shown in your router or the device's log.", true); $("dev-addr").focus(); return; }
  if (dirty) { say(`Save ${draft?.name || "this persona"} first, so the device gets your changes.`, true); return; }
  setDeviceAddress(addr);
  $("dev-send").disabled = $("dev-close").disabled = true;
  bar.hidden = false; bar.value = 0;
  try {
    if (!brain.servers.checked) await brain.servers.refresh();
    const { builtinIds, ...rest } = pack;
    // The device gets this app's model picks and servers (a shared page's relays mean nothing to it).
    const s = shared ? rest.settings : deviceSettings(rest.settings, settings, brain.servers);
    // Whether the chat model takes pictures: the board then passes camera_look's pictures on
    // (the cameras themselves live on the tool server; this computer's webcams stay here).
    delete s.cameras;
    s.vision = { ...(s.vision || {}), pictures: brain.servers.vision(s.llm.model) !== false };
    const withReady = $("dev-ready").checked && !$("dev-ready").disabled;
    const r = await sendToDevice(addr, pack, s, (text, f) => { say(text); bar.value = f; }, withReady ? readyTake : null);
    const lines = !withReady || !r.card ? ""
      : `, with ${r.ready} ready-made line${r.ready === 1 ? "" : "s"}`
        + (r.missing ? ` (${r.missing} not recorded yet: record them under Ready-made lines, then send again)` : "");
    say(`Sent ${(r.bytes / 1e6).toFixed(1)} MB${lines}. The device restarts with them in a few seconds.`);
    rememberDevice(addr, knownDevices().find((d) => d.address === addr)?.name || "");
  } catch (e) {
    say(`Couldn't send: ${e.message || e}`, true);
  } finally {
    $("dev-send").disabled = $("dev-close").disabled = false;
    setTimeout(() => { bar.hidden = true; }, 1500);
  }
};
