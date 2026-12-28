// "Send to device": puts this app's personas on a Facet board over Wi-Fi (its API: firmware/main/server.c).
// Each persona's face is drawn here (render.js) and its voice clip goes as a WAV file; the pack
// itself goes last, so a send that fails halfway leaves the device on its built-in pack.
// Only the personas shown in the app go: hidden ones would just take up the device's flash.

import { renderFaceKit } from "./render.js";
import { gifIds, getGif } from "./gifs.js";
import { onlyAvailable } from "./store.js";
import { posixTZ } from "./clock.js";
import { idleConfig } from "./idle.js";
import { readyLines } from "./speechcache.js";
import { EXTRACT_PROMPT, AUTO_SAVE_NOTE } from "./memory.js";

const KEY = "facet.device";     // the device's address, as last used
const LIST = "facet.devices";  // every device used here: [{address, name}], newest first
const PINS = "facet.devpins";  // {host: PIN} for devices that have one; only ever on this computer

export const deviceAddress = () => localStorage.getItem(KEY) || "";
export const setDeviceAddress = (a) => localStorage.setItem(KEY, a.trim());

// The devices this app has talked to. The name is the device's own (it keeps it; this is a copy
// for the list). Apps from before names had one address only: it becomes the first entry.
export function knownDevices() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(LIST) || "[]"); } catch { /* start over */ }
  if (!Array.isArray(list)) list = [];
  list = list.filter((d) => d && typeof d.address === "string" && d.address);
  const last = deviceAddress();
  if (last && !list.some((d) => d.address === last)) list.unshift({ address: last, name: "" });
  return list;
}
export function rememberDevice(address, name = "", was = "") {
  address = address.trim();
  if (!address) return;
  const list = knownDevices().filter((d) => d.address !== address && d.address !== was);
  localStorage.setItem(LIST, JSON.stringify([{ address, name }, ...list].slice(0, 20)));
}
export function forgetDevice(address) {
  localStorage.setItem(LIST, JSON.stringify(knownDevices().filter((d) => d.address !== address)));
  rememberPin(address, "");
  if (deviceAddress() === address) localStorage.removeItem(KEY);
}
// A device's name, for the list: what it calls itself, else its address.
export const deviceLabel = (d) => d.name || d.info?.name || d.address;

// Volume (0..100), brightness (10..100) and transition ("swipe" or "fade"), any of them; the
// device applies them at once.
export const deviceLevels = (address, levels) => call(`${base(address)}/api/device`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(levels),
}, 5000);

// "0.1.2" vs "0.1.10": -1, 0 or 1. null when either isn't a release number (a local build
// says "1" or a git hash): then nobody can say which is newer.
export function compareVersions(a, b) {
  const parse = (v) => /^\d+\.\d+\.\d+$/.test(String(v || "").replace(/^v/, "")) ? String(v).replace(/^v/, "").split(".").map(Number) : null;
  const x = parse(a), y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// The firmware this app carries for its flasher (firmware/manifest.json, stamped with the
// release's version), or "" where there's none (a page served from source).
let bundled;
export function bundledFirmware() {
  bundled ??= fetch("firmware/manifest.json", { signal: AbortSignal.timeout(3000) })
    .then((r) => (r.ok ? r.json() : {})).then((m) => String(m.version || "")).catch(() => "");
  return bundled;
}

// Rename a device ("" clears it). Answers {name, host}; a device found by host name
// (facet.local) moves to its new one, which the caller should switch to.
export async function deviceRename(address, name) {
  const r = await call(`${base(address)}/api/name`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
  }, 8000);
  const a = address.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const moved = /\.local(:\d+)?$/i.test(a) && r.host ? a.replace(/^[^.:]+\.local/i, `${r.host}.local`) : a;
  return { ...r, address: moved };
}

function base(address) {
  const a = address.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(a) ? a : `http://${a}`;
}

// A device's PIN, as typed here, kept by host so every call to that device carries it.
// It never goes into a pack or an export.
function pins() {
  try { const p = JSON.parse(localStorage.getItem(PINS) || "{}"); return p && typeof p === "object" ? p : {}; }
  catch { return {}; }
}
const hostOf = (urlOrAddress) => { try { return new URL(base(urlOrAddress)).host; } catch { return ""; } };
export const pinFor = (address) => pins()[hostOf(address)] || "";
export function rememberPin(address, pin) {
  const p = pins(), h = hostOf(address);
  if (!h) return;
  if (pin) p[h] = pin; else delete p[h];
  localStorage.setItem(PINS, JSON.stringify(p));
}
export const validPin = (pin) => pin === "" || /^\d{4,8}$/.test(pin);

async function call(url, init = {}, ms = 20000) {
  const pin = pinFor(url);
  if (pin) init = { ...init, headers: { ...(init.headers || {}), "X-Facet-Pin": pin } };
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    let why = "";
    try { why = (await r.json()).error || ""; } catch { /* not JSON */ }
    const e = new Error(`${r.status} ${why || r.statusText}`.trim());
    e.status = r.status;
    e.needsPin = r.status === 401;
    throw e;
  }
  return r.json().catch(() => ({}));
}

export async function deviceInfo(address) {
  return call(`${base(address)}/api/info`, {}, 4000);
}

const b64bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

// This app's own choices the device follows too: spoken-line captions, listening for the
// answer and idle lines (Settings), the persona showing now, which the device starts on, and this computer's
// time zone.
function appChoices(pack, settings) {
  const id = localStorage.getItem("facet.persona");
  const followUp = localStorage.getItem("facet.followup");
  const idle = JSON.parse(localStorage.getItem("facet.idle") || "null");
  return {
    display: { captions: localStorage.getItem("facet.captions") !== "0" },
    ...(followUp === null ? {} : { listen: { ...(settings.listen || {}), follow_up: followUp !== "0" } }),
    ...(idle ? { idle: idleConfig(settings.idle, idle) } : {}),
    time_zone: posixTZ(),
    ...(pack.personas.some((p) => p.id === id) ? { default_persona: id } : {}),
  };
}

// The pack as the device reads it: clips and pictures travel as their own files.
function devicePack(pack, settings) {
  const personas = pack.personas.map(({ custom, ...p }) => {
    const out = structuredClone(p);
    if (out.qwen) out.qwen = { ref_text: out.qwen.ref_text || "" };
    if (out.face?.image) delete out.face.image;   // drawn into the face sprites instead
    return out;
  });
  // Memory saves itself on the board too: it gets the same instructions as this app (memory.js).
  const memory = { ...(settings.memory || {}), extract_prompt: settings.memory?.extract_prompt || EXTRACT_PROMPT,
    auto_save_note: AUTO_SAVE_NOTE };
  return { version: pack.version, settings: { ...settings, memory, ...appChoices(pack, settings) }, personas };
}

// Where a persona's ready-made line goes on the device's microSD card: the FNV-1a hash (32 bits)
// of "<persona id>\n<line, trimmed>" in UTF-8, as firmware/main/ready.c names it. Short (8.3)
// names: the card is FAT.
export function readyFile(personaId, text) {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(`${personaId}\n${text.trim()}`)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return `sd/speech/${h.toString(16).padStart(8, "0")}.pcm`;
}

// The lines a device plays from its card: the greeting, the idle lines and the lookup lines
// (the persona's own, else the pack's) it says while a tool lookup runs.
export const deviceReadyLines = (p, packLookupLines = []) => readyLines(p, packLookupLines);

// A GIF face's GIF made small for the board (at most 240 px, 15 frames a second, 12 seconds) by the
// tool server (POST /picture/gif, with ffmpeg). toolsUrl: the pack's tools.url.
export const BOARD_GIF_PX = 240;
async function boardGif(toolsUrl, id) {
  const blob = await getGif(id);
  if (!blob) throw new Error("a GIF of this face isn't in this browser (import the persona here again)");
  let origin = "";
  try { origin = new URL(toolsUrl).origin; } catch { /* none */ }
  if (!origin) throw new Error("GIF faces need the tool server to make the GIFs small for the board: set it in Settings");
  const r = await fetch(`${origin}/picture/gif?max=${BOARD_GIF_PX}`, { method: "POST", headers: { "Content-Type": "image/gif" },
    body: blob, signal: AbortSignal.timeout(90000) });
  if (!r.ok) throw new Error(`the tool server couldn't shrink a GIF (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}

// onStatus(text, fraction): progress for the UI. Returns the number of bytes sent.
// ready(persona, text): the approved recording of a line (Int16Array, 24 kHz) or null; given,
// those go to the device's microSD card, which then plays them instead of making them again.
// The result's .ready counts what was sent, .missing what had no recording yet.
export async function sendToDevice(address, fullPack, settings, onStatus = () => {}, ready = null) {
  const pack = onlyAvailable({ ...fullPack, personas: [...fullPack.personas] });
  const url = base(address);
  onStatus("Connecting…", 0);
  const info = await deviceInfo(address).catch(() => {
    throw new Error(`No Facet answered at ${address}. Is it on, and on the same Wi-Fi?`);
  });
  if (info.device !== "facet") throw new Error(`${address} isn't a Facet.`);

  const put = (path, bytes) => call(`${url}/api/files/${path}`, {
    method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: bytes,
  }, 60000);
  const tell = progressReporter(url);
  const result = { bytes: 0, ready: 0, missing: 0, card: !!info.sd?.card };
  try {
    await call(`${url}/api/wipe`, { method: "POST" });

    let sent = 0;
    const sentGifs = new Set();
    const list = pack.personas;
    for (const [i, p] of list.entries()) {
      const share = (k) => (i + k) / (list.length + 1);
      if (p.face?.rig === "gif") {
        // A GIF face: its GIFs, made small, in gifs/ (shared by every persona that uses one).
        const ids = gifIds(p.face).filter((id) => !sentGifs.has(id));
        for (const [j, id] of ids.entries()) {
          onStatus(`Sending ${p.name}'s GIFs (${j + 1} of ${ids.length})…`, share(0.8 * (j / ids.length)));
          await tell(share(0.8 * (j / ids.length)), share(0.8 * ((j + 1) / ids.length)));
          const gif = await boardGif(settings.tools?.url, id);
          await put(`gifs/${id}.gif`, gif);
          sentGifs.add(id);
          sent += gif.length;
        }
      }
      let files = {};
      if (p.face?.rig !== "gif") {
        onStatus(`Drawing ${p.name}'s face…`, share(0));
        await tell(share(0), share(0.2));
        ({ files } = await renderFaceKit(p));
      }
      const names = Object.keys(files);
      for (const [j, name] of names.entries()) {
        onStatus(`Sending ${p.name}'s face…`, share(0.2 + 0.6 * (j / names.length)));
        await tell(share(0.2 + 0.6 * (j / names.length)), share(0.2 + 0.6 * ((j + 1) / names.length)));
        await put(`faces/${p.id}/${name}`, files[name]);
        sent += files[name].length;
      }
      if (p.qwen?.ref_audio) {
        onStatus(`Sending ${p.name}'s voice…`, share(0.85));
        await tell(share(0.85), share(1));
        const wav = b64bytes(p.qwen.ref_audio);
        await put(`voices/${p.id}.wav`, wav);
        sent += wav.length;
      }
      if (ready && info.sd?.card) {
        for (const text of deviceReadyLines(p, settings.lookup_lines)) {
          const pcm = await ready(p, text);
          if (!pcm?.length) { result.missing++; continue; }
          onStatus(`Sending ${p.name}'s ready-made lines…`, share(0.95));
          const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
          await put(readyFile(p.id, text), bytes);
          sent += bytes.length;
          result.ready++;
        }
      }
    }
    onStatus("Sending the personas…", list.length / (list.length + 1));
    await tell(list.length / (list.length + 1), 0.99);
    const json = new TextEncoder().encode(JSON.stringify(devicePack(pack, settings)));
    await put("pack.json", json);
    sent += json.length;
    await tell(1, 1);
    await call(`${url}/api/restart`, { method: "POST" });
    onStatus("Sent. The device is restarting with them.", 1);
    result.bytes = sent;
    return result;
  } catch (e) {
    await tell.end();
    throw e;
  }
}

// Shows the send's progress on the device's screen: tell(fraction, upTo) posts "pct upto" to
// /api/progress whenever the whole percent changes. Never fails the send: a device without the
// endpoint (older firmware) or one that doesn't answer just stops being told.
export function progressReporter(url, post = (body) =>
  fetch(`${url}/api/progress`, { method: "POST", body, signal: AbortSignal.timeout(3000) })) {
  let last = "", off = false;
  const send = async (body) => {
    if (off) return;
    try { const r = await post(body); if (!r.ok) off = true; } catch { off = true; }
  };
  const tell = async (f, upTo = f) => {
    const pct = Math.floor(f * 100), upto = Math.floor(upTo * 100);
    if (`${pct}` === last.split(" ")[0] && pct !== 100) return;
    last = `${pct} ${upto}`;
    await send(last);
  };
  tell.end = () => send("-1");
  return tell;
}

// ---- Wi-Fi: the networks the board knows (it joins the strongest in range) -----------------
// Names come back, never passwords.
export const wifiList = (address) => call(`${base(address)}/api/wifi`, {}, 4000);

// networks: [{ ssid, password }]. Added (or updated) on the board without joining them.
export function wifiAdd(address, networks) {
  return call(`${base(address)}/api/wifi`, { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ networks }) });
}

export function wifiForget(address, ssid) {
  return call(`${base(address)}/api/wifi/forget`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ssid }) });
}

// A networks file: {"networks": [{"ssid": "…", "password": "…"}, …]} (a bare list works too).
// Returns the networks, or throws saying what's wrong. Limits are Wi-Fi's: a name of 1–32
// bytes, a password of 8–63 characters (64 hex digits), or "" for an open network.
export function parseWifiFile(text) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error("That isn't JSON. Expected {\"networks\": [{\"ssid\": …, \"password\": …}]}."); }
  const list = Array.isArray(j) ? j : j?.networks;
  if (!Array.isArray(list) || !list.length) throw new Error("No networks in it: expected {\"networks\": [{\"ssid\": …, \"password\": …}]}.");
  const bytes = (s) => new TextEncoder().encode(s).length;
  return list.map((n, i) => {
    const ssid = typeof n?.ssid === "string" ? n.ssid : "";
    const password = typeof n?.password === "string" ? n.password : n?.password == null ? "" : null;
    if (!ssid || bytes(ssid) > 32) throw new Error(`Network ${i + 1}: the ssid must be 1–32 characters.`);
    if (password === null) throw new Error(`${ssid}: the password must be text.`);
    if (password && !(password.length >= 8 && password.length <= 63) && !/^[0-9a-f]{64}$/i.test(password))
      throw new Error(`${ssid}: a Wi-Fi password is 8–63 characters (or "" for an open network).`);
    return { ssid, password };
  });
}

// ---- can the board reach its model servers? (http:// or https://, with their keys) ---------
// Resolves to { servers: [{ jobs, url, status?, ms?, error? }] }. Up to ~10 s a server.
// Deletes one file sent earlier: a path under the device's storage, or sd/speech/<hash>.pcm.
export const deviceDeleteFile = (address, path) =>
  call(`${base(address)}/api/files/${path}`, { method: "DELETE" });

// Erases the Facet's microSD card and makes it FAT32. Up to half a minute on a big card.
export const deviceFormatCard = (address) => call(`${base(address)}/api/sd/format`, { method: "POST" }, 120000);

export const deviceCheck = (address) => call(`${base(address)}/api/check`, { method: "POST" }, 45000);

// Set the device's PIN (4..8 digits), or take it away with "". The call carries the old one, if
// there is one; the new one is kept here once the device has it.
export async function devicePin(address, pin) {
  if (!validPin(pin)) throw new Error("A PIN is 4 to 8 digits.");
  const r = await call(`${base(address)}/api/pin`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin }),
  }, 5000);
  rememberPin(address, pin);
  return r;
}

// Try a PIN for a device that has one: kept here only if the device takes it. (Listing its
// Wi-Fi is behind the PIN and changes nothing, so it makes a fair test.)
export async function unlockDevice(address, pin) {
  if (!validPin(pin) || !pin) throw new Error("A PIN is 4 to 8 digits.");
  const was = pinFor(address);
  rememberPin(address, pin);
  try { await call(`${base(address)}/api/wifi`, {}, 4000); }
  catch (e) { rememberPin(address, was); throw e; }
}

// Put new firmware on the device over Wi-Fi: the app image (not the merged one for the flasher).
// The device checks it, writes it to its spare slot and restarts into it; then this waits for it
// to answer again (it marks the new firmware good once it's up, else it goes back to the old).
// A 404 is firmware from before 0.1.4: it has to be flashed by USB once.
export async function deviceUpdate(address, bytes, onStep = () => {}) {
  onStep("sending");
  const r = await call(`${base(address)}/api/ota`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes,
  }, 240000);
  onStep("restarting");
  const until = Date.now() + 120000;
  await new Promise((ok) => setTimeout(ok, 4000));
  while (Date.now() < until) {
    try { return { ...r, info: await deviceInfo(address) }; }
    catch { await new Promise((ok) => setTimeout(ok, 2000)); }
  }
  throw new Error("It took the firmware but hasn't come back on the Wi-Fi yet. Give it a minute, or check its screen.");
}

// The app-only firmware image the app carries, for updates over Wi-Fi (null when it has none).
// info: the device's own (deviceInfo). The round board takes its own build, and refuses the other.
export const firmwareFile = (info) => (info?.screen === "round" ? "facet-round-app.bin" : "facet-app.bin");
export async function bundledFirmwareImage(info) {
  try {
    const r = await fetch(`firmware/${firmwareFile(info)}`, { signal: AbortSignal.timeout(10000) });
    return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
  } catch { return null; }
}
