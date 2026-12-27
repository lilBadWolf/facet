// The People page: the tool server's face catalog (FaceIndex), reviewed and named here.
// GET /faces lists everyone with their reference pictures ("shots"); a name goes to
// POST /faces/<id>; a shot can be removed (DELETE /faces/<id>/<file>) or moved to the right
// person (POST /faces/<id>/<file>/move). Their voices (VoiceIndex, GET /voices) are joined to
// them by name: samples to play or remove, unnamed voices to name, and samples recorded here.
// See docs/architecture.md (Camera, Voices).

import { pageCards } from "./pagecards.js";
import { loadPack, loadSettings } from "./store.js";
import { authHeaders } from "./auth.js";
import { downsample, encodeWav } from "./audio.js";
import { ToolServers } from "./toolservers.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});

// Inside another page (the piFacet dashboard's People tab): ?embed=1 drops the link back to the face;
// ?snap=<url> takes pictures from that camera's snapshot URL instead of this computer's webcam.
const qs = new URLSearchParams(location.search);
const embedded = !!qs.get("embed"), snapUrl = qs.get("snap") || "";
if (embedded) document.querySelector(".back")?.remove();
if (snapUrl) $("take").textContent = "📷 Picture from the camera";

const pack = await loadPack();
const settings = loadSettings(pack);
// The tool server this computer uses (toolservers.js): with fallback, the first that answers.
const toolHub = new ToolServers(settings);
if (toolHub.inUse.length > 1) await toolHub.refresh(3000);
const base = toolHub.origin;
// The catalog needs the tool server's admin key (set in Integrations): a header for the calls,
// ?key= for the pictures and recordings the page shows (an img or audio tag sends no header).
const adminKey = settings.adminKey || "";
const headers = authHeaders(adminKey || toolHub.key);
const keyed = (url) => (adminKey ? `${url}${url.includes("?") ? "&" : "?"}key=${encodeURIComponent(adminKey)}` : url);
// Everyone, faces and voices: {key, id (face), name, shots, voice ({id, name, clips}), ...}.
// key: the face id ("12"), or "v" + the voice id for a voice without a face.
let people = [], voicesReady = false, open = new URLSearchParams(location.search).get("id") || null;

function ago(ms) {
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
}
const when = (ms) => (ms ? new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "");
const voiceTile = () => el("div", "noimg voice", "🎤");
const samples = (n) => `${n} voice sample${n === 1 ? "" : "s"}`;
const picture = (id, file, t) => (file > 0 ? Object.assign(document.createElement("img"), { src: keyed(`${base}/faces/${id}/${file}.jpg?t=${t || 0}`), alt: "", loading: "lazy" }) : el("div", "noimg", "no picture"));

async function call(path, method = "GET", body) {
  const r = await fetch(`${base}${path}`, { method, headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
    body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(r.status === 401 ? NEEDS_KEY : `the tool server answered ${r.status}`);
  return r.json();
}
const NEEDS_KEY = embedded ? "the tool server wants its admin key: enter it above"
  : "the tool server wants its admin key: put it in Integrations (Settings → Admin)";

async function load() {
  if (base) loadOwn();
  if (!base) { $("state").textContent = "No tool server is set: Settings → Tools on the face page."; return; }
  try {
    const got = await call("/faces");
    let voices = [];
    try { const v = await call("/voices"); voices = v.voices || []; voicesReady = !!v.ready; } catch { voicesReady = false; }
    people = (got.people || []).map((p) => ({ ...p, key: String(p.id), voice: null }));
    // A named voice joins the face with its name; the rest are entries of their own.
    for (const v of voices) {
      const p = v.name && people.find((x) => x.name && x.name.toLowerCase() === v.name.toLowerCase());
      if (p) p.voice = v;
      else people.push({ key: `v${v.id}`, id: null, name: v.name, shots: [], cover: 0, seen: v.heard, first: v.first, last: v.last, voice: v, memories: 0 });
    }
    $("state").textContent = !got.ready ? "Face recognition is off on the tool server (its models aren't there)."
      : people.length ? "" : "Nobody yet: faces show up here after a persona looks at someone, voices after someone talks.";
    $("record").hidden = !voicesReady;
  } catch (e) {
    $("state").textContent = e.message === NEEDS_KEY ? (embedded ? "This page needs the tool server's admin key: enter it above."
      : "This page needs the tool server's admin key: put it in Integrations (Settings → Admin).")
      : `Couldn't reach the tool server (${e.message}).`;
    people = [];
  }
  render();
}

pageCards("facet.people.layout", document.querySelector("main > .grid"), {
  known: () => people.filter((p) => p.name).map((p) => p.name),
  waiting: () => people.filter((p) => !p.name).length,
  detail: () => people.find((p) => p.key === open)?.name,
});

function card(p) {
  const b = el("button", "person" + (p.name ? "" : " unnamed") + (p.key === open ? " on" : ""));
  b.type = "button";
  const counts = [p.shots.length ? `${p.shots.length} picture${p.shots.length === 1 ? "" : "s"}` : "",
    p.voice ? (p.shots.length ? "voice" : samples(p.voice.clips.length)) : "",
    p.memories ? `${p.memories} memor${p.memories === 1 ? "y" : "ies"}` : "", ago(p.last)];
  b.append(p.id != null ? picture(p.id, p.cover, p.last) : voiceTile(), el("span", "nm", p.name || "Who's this?"),
    el("small", "", counts.filter(Boolean).join(" · ")));
  b.onclick = () => { open = p.key; history.replaceState(null, "", `?id=${p.key}`); render();
    setTimeout(() => $("detail-sec").scrollIntoView({ block: "nearest", behavior: "smooth" }), 80); };
  const li = el("li");
  li.append(b);
  return li;
}

function render() {
  const waiting = people.filter((p) => !p.name), known = people.filter((p) => p.name).sort((a, b) => a.name.localeCompare(b.name));
  $("waiting-sec").hidden = !waiting.length;
  $("known-sec").hidden = !known.length;
  $("waiting").replaceChildren(...waiting.map(card));
  $("known").replaceChildren(...known.map(card));
  $("names").replaceChildren(...known.map((p) => new Option(p.name)));
  detail(people.find((p) => p.key === open));
}

function detail(p) {
  const d = $("detail");
  d.hidden = $("detail-sec").hidden = !p;
  if (!p) return;
  const face = p.id != null;
  const name = Object.assign(document.createElement("input"), { value: p.name || "", placeholder: "Who's this?", maxLength: 40, spellcheck: false });
  name.setAttribute("list", "names");
  name.onchange = () => act(() => face ? call(`/faces/${p.id}`, "POST", { name: name.value.trim() })
    : call(`/voices/${p.voice.id}`, "POST", { name: name.value.trim() }));
  const head = el("div", "head");
  head.append(face ? picture(p.id, p.cover, p.last) : voiceTile(), name);
  const facts = el("p", "facts", `${face ? "Seen" : "Heard"} ${p.seen} time${p.seen === 1 ? "" : "s"} · first ${when(p.first)} · last ${when(p.last)}`);
  const shots = el("ul", "shots");
  shots.append(...p.shots.map((s) => {
    const li = el("li", "shot");
    const row = el("div", "row");
    const move = Object.assign(el("button", "", "Not them"), { type: "button", title: "This picture is someone else: move it to them" });
    const del = Object.assign(el("button", "danger", "✕"), { type: "button", title: "Remove this picture (a poor or wrong one)" });
    move.onclick = () => {
      const to = prompt("Who is this, then? (a new name makes a new person)", "");
      if (to?.trim()) act(() => call(`/faces/${p.id}/${s.file}/move`, "POST", { name: to.trim() }));
    };
    del.onclick = () => { if (confirm("Remove this picture?")) act(() => call(`/faces/${p.id}/${s.file}`, "DELETE")); };
    row.append(move, del);
    // An early sample (from before pictures were kept): a fingerprint only, nothing to move.
    li.append(picture(p.id, s.file, s.at), el("small", "", s.file > 0 ? [when(s.at), s.from].filter(Boolean).join(" · ")
      : "an early sample"), ...(s.file > 0 ? [row] : []));
    return li;
  }));
  const forget = Object.assign(el("button", "danger", !face ? (p.name ? `Forget ${p.name}'s voice` : "Forget this voice")
    : p.name ? `Forget ${p.name}` : "Forget this face"), { type: "button" });
  forget.onclick = () => {
    const what = face ? (p.name ? `Forget ${p.name}'s face and every picture of it${p.voice ? ", and their voice" : ""}?` : "Forget this face?")
      : p.name ? `Forget ${p.name}'s voice?` : "Forget this voice?";
    if (!confirm(what)) return;
    act(async () => {
      if (face) await call(`/faces/${p.id}`, "DELETE");
      if (p.voice) await call(`/voices/${p.voice.id}`, "DELETE");
    }).then(() => { open = null; history.replaceState(null, "", "?"); });
  };
  const say = el("p", "hint");
  say.id = "say";
  const mems = el("ul", "mems");
  const add = el("form", "mem-add");
  const fact = Object.assign(document.createElement("input"), { placeholder: `Something to remember about ${p.name || "them"}`, maxLength: 300 });
  add.append(fact, Object.assign(el("button", "", "Add"), { type: "submit" }));
  add.onsubmit = (e) => {
    e.preventDefault();
    if (fact.value.trim()) act(() => call("/memories", "POST", { text: fact.value.trim(), about: p.name }));
  };
  const parts = [head, facts];
  if (face) parts.push(el("h2", "", "Reference pictures"), shots);
  if (voicesReady || p.voice) parts.push(el("h2", "", "Voice"), voiceList(p));
  if (p.name) parts.push(el("h2", "", "What the Facets remember"), mems, add);
  d.replaceChildren(...parts, forget, say);
  if (p.name) loadMemories(p.name, mems);
}

// Their voice samples (each a recording a fingerprint came from): play, remove, or record one more.
function voiceList(p) {
  const box = el("div", "voice-box");
  const list = el("ul", "clips");
  list.append(...(p.voice?.clips || []).map((c) => {
    const li = el("li", "clip");
    const play = Object.assign(document.createElement("audio"), { controls: true, preload: "none", src: keyed(`${base}/voices/clips/${c.id}.wav`) });
    const del = Object.assign(el("button", "mini danger", "✕"), { type: "button", title: "Remove this sample (a poor or wrong one)" });
    del.onclick = () => { if (confirm("Remove this voice sample?")) act(() => call(`/voices/clips/${c.id}`, "DELETE")); };
    li.append(play, el("small", "", [when(c.at), c.from, `${c.secs}s`].filter(Boolean).join(" · ")), del);
    return li;
  }));
  if (!p.voice?.clips.length) list.append(el("li", "hint", p.name ? `Not known yet: it's learned as ${p.name} talks to a Facet, or record a sample.` : "No samples."));
  box.append(list);
  if (p.name && voicesReady) {
    const rec = Object.assign(el("button", "", "🎤 Record a sample"), { type: "button", title: `Say a sentence or two as ${p.name}` });
    rec.onclick = () => recordVoice(rec, p.name);
    box.append(rec);
  }
  return box;
}

// What the Facets remember about them (memories tagged with their name).
async function loadMemories(name, list) {
  let got;
  try { got = await call(`/memories?about=${encodeURIComponent(name)}`); } catch { return; }
  const mems = got.memories || [];
  list.replaceChildren(...(mems.length ? mems.map((m) => {
    const li = el("li", "mem");
    const del = Object.assign(el("button", "mini danger", "✕"), { type: "button", title: "Forget this" });
    del.onclick = () => act(() => call(`/memories/${m.id}`, "DELETE"));
    li.append(el("span", m.kind === "old" ? "was" : "", m.text), el("small", "", [memoryNote(m), m.created].filter(Boolean).join(" · ")), del);
    return li;
  }) : [el("li", "hint", "Nothing yet: the Facets add what they learn, or add something here.")]));
}

const personaName = (id) => pack.personas.find((p) => p.id === id)?.name || id;
// Whose memory it is, when it isn't everyone's.
function memoryNote(m) {
  if (m.kind === "old") return "no longer true";
  if (!m.persona) return "";
  return m.kind ? `${personaName(m.persona)}'s diary` : `only ${personaName(m.persona)} knows`;
}

// What each character remembers for itself: its diary, and what it was told in confidence.
const openOwn = new Set();
async function loadOwn() {
  let own;
  try { own = (await call("/memories/own")).own || {}; } catch { own = {}; }    // an older tool server
  const ids = Object.keys(own).sort((a, b) => personaName(a).localeCompare(personaName(b)));
  $("own-sec").hidden = !ids.length;
  $("own").replaceChildren(...ids.map((id) => {
    const box = Object.assign(document.createElement("details"), { open: openOwn.has(id) });
    box.ontoggle = () => (box.open ? openOwn.add(id) : openOwn.delete(id));
    const list = el("ul", "mems");
    list.append(...own[id].map((m) => {
      const li = el("li", "mem");
      const del = Object.assign(el("button", "mini danger", "✕"), { type: "button", title: `Make ${personaName(id)} forget this` });
      del.onclick = () => act(() => call(`/memories/${m.id}`, "DELETE"));
      li.append(el("span", "", m.text), el("small", "", [m.kind ? "" : "told in confidence", m.kind === "keep" ? "kept" : "", m.about, m.place, m.created]
        .filter(Boolean).join(" · ")), del);
      return li;
    }));
    box.append(el("summary", "", `${personaName(id)} (${own[id].length})`), list);
    return box;
  }));
}

async function act(fn) {
  try {
    const r = await fn();
    await load();
    if ($("say")) $("say").textContent = r?.said || "";
  } catch (e) {
    if ($("say")) $("say").textContent = `Couldn't do that: ${e.message}`;
  }
}

// ---- adding pictures: the webcam or files, matched against the catalog first ----------------------
// POST /faces/enroll: someone it knows → "That's Sam" (kept only when it's a new look); nobody →
// it asks for a name here, then sends the picture again with it.
const waiting = [];                    // pictures and voices waiting for a name: [{blob, url, said, voice}]
let stream = null;

async function addPicture(blob, name = "") {
  const q = new URLSearchParams({ from: "added on the People page" });
  if (name) q.set("name", name);
  const r = await fetch(`${base}/faces/enroll?${q}`, { method: "POST", headers: { ...headers, "Content-Type": "image/jpeg" }, body: blob });
  if (!r.ok) throw new Error(r.status === 401 ? NEEDS_KEY : `the tool server answered ${r.status}`);
  return r.json();
}

async function jpeg(source) {          // a file or the video, as a JPEG at most 1280 px
  const img = source instanceof Blob ? await createImageBitmap(source) : source;
  const w = img.videoWidth || img.width, h = img.videoHeight || img.height, k = Math.min(1, 1280 / Math.max(w, h));
  const c = Object.assign(document.createElement("canvas"), { width: Math.round(w * k), height: Math.round(h * k) });
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob(res, "image/jpeg", 0.9));
}

async function offer(blob) {
  try {
    const got = await addPicture(blob);
    if (got.ask) { waiting.push({ blob, url: URL.createObjectURL(blob), said: got.said }); nextAsk(); }
    else $("added").textContent = got.said;
    if (got.added) load();
  } catch (e) { $("added").textContent = `Couldn't add it: ${e.message}`; }
}

function nextAsk() {
  const w = waiting[0];
  $("ask").hidden = !w;
  if (!w) return;
  $("ask-img").hidden = !!w.voice;
  $("ask-audio").hidden = !w.voice;
  if (w.voice) $("ask-audio").src = w.url; else $("ask-img").src = w.url;
  $("ask-said").textContent = w.said;
  $("ask-name").value = "";
  $("ask-name").focus();
}
$("ask").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("ask-name").value.trim(), w = waiting[0];
  if (!name || !w) return;
  try {
    const got = await (w.voice ? addVoice(w.blob, name) : addPicture(w.blob, name));
    $("added").textContent = got.said;
    load();
  } catch (err) { $("added").textContent = `Couldn't add it: ${err.message}`; }
  URL.revokeObjectURL(waiting.shift().url);
  nextAsk();
};
$("ask-skip").onclick = () => { if (waiting.length) URL.revokeObjectURL(waiting.shift().url); nextAsk(); };

$("upload").onchange = async () => {
  for (const f of $("upload").files) await offer(await jpeg(f));
  $("upload").value = "";
};
$("take").onclick = async () => {
  if (snapUrl) {                       // one picture from the camera, as it sees the room now
    $("added").textContent = "Taking a picture…";
    try {
      const r = await fetch(`${snapUrl}${snapUrl.includes("?") ? "&" : "?"}t=${Date.now()}`, { cache: "no-store" });
      if (!r.ok) throw new Error(`the camera answered ${r.status}`);
      await offer(await r.blob());
    } catch (e) { $("added").textContent = `Camera: ${e.message}.`; }
    return;
  }
  try {
    // The camera picked for this computer (Integrations), else the default one.
    const cam = JSON.parse(localStorage.getItem("facet.camera") || "{}").cameras?.find((c) => c.kind === "local" && c.on && c.deviceId);
    stream = await navigator.mediaDevices.getUserMedia({ video: cam ? { deviceId: { exact: cam.deviceId } } : true });
    $("preview").srcObject = stream;
    $("shoot").hidden = false;
    $("added").textContent = "Face the camera, then Capture. Turn a little between captures for new angles.";
  } catch (e) { $("added").textContent = `Camera: ${e.name === "NotAllowedError" ? "permission refused" : e.message}.`; }
};
$("snap").onclick = async () => { if (stream) offer(await jpeg($("preview"))); };
$("shoot-done").onclick = () => { stream?.getTracks().forEach((t) => t.stop()); stream = null; $("shoot").hidden = true; };

// ---- voices: recorded here, matched against the voices so far first ---------------------------------
// POST /voices/enroll: someone it knows → "That's Sam" (kept only when it sounds new); nobody → it
// asks for a name, as with pictures. With a name (a person's "Record a sample"), it's theirs.
async function addVoice(blob, name = "") {
  const q = new URLSearchParams({ from: "recorded on the People page" });
  if (name) q.set("name", name);
  const r = await fetch(`${base}/voices/enroll?${q}`, { method: "POST", headers: { ...headers, "Content-Type": "audio/wav" }, body: blob });
  if (!r.ok) throw new Error(r.status === 401 ? NEEDS_KEY : `the tool server answered ${r.status}`);
  return r.json();
}

let recording = null;
const RECORD_MS = 8000;

// Records up to RECORD_MS from the microphone (a second click stops it), as a 16 kHz WAV.
async function recordVoice(button, name = "") {
  if (recording) { recording.stop(); return; }
  let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch (e) { say(`Microphone: ${e.name === "NotAllowedError" ? "permission refused" : e.message}.`); return; }
  const was = button.textContent, chunks = [];
  const rec = new MediaRecorder(mic);
  recording = rec;
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = async () => {
    clearTimeout(timer);
    mic.getTracks().forEach((t) => t.stop());
    recording = null;
    button.textContent = was;
    try {
      const ctx = new AudioContext();
      const buf = await ctx.decodeAudioData(await new Blob(chunks).arrayBuffer());
      ctx.close();
      const wav = encodeWav(downsample([buf.getChannelData(0)], buf.sampleRate, 16000), 16000);
      const got = await addVoice(wav, name);
      if (got.ask) { waiting.push({ blob: wav, url: URL.createObjectURL(wav), said: got.said, voice: true }); nextAsk(); }
      else say(got.said);
      if (got.added) load();
    } catch (e) { say(`Couldn't add it: ${e.message}`); }
  };
  const timer = setTimeout(() => rec.state === "recording" && rec.stop(), RECORD_MS);
  rec.start();
  button.textContent = "■ Stop";
  say(name ? `Recording: say a sentence or two as ${name}.` : "Recording: say a sentence or two.");
}

// A message where it'll be seen: in the open person's panel, else under the buttons.
function say(text) {
  const where = $("say") && !$("detail").hidden ? $("say") : $("added");
  where.textContent = text;
}

$("record").onclick = () => recordVoice($("record"));
$("refresh").onclick = load;
addEventListener("focus", load);
await load();
