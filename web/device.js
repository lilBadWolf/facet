// "Send to device": puts this app's personas on a Facet board over Wi-Fi (its API: firmware/main/server.c).
// Each persona's face is drawn here (render.js) and its voice clip goes as a WAV file; the pack
// itself goes last, so a send that fails halfway leaves the device on its built-in pack.
// Only the personas shown in the app go: hidden ones would just take up the device's flash.

import { renderFaceKit } from "./render.js";
import { onlyAvailable } from "./store.js";
import { posixTZ } from "./clock.js";
import { idleConfig } from "./idle.js";

const KEY = "facet.device";   // the device's address, as last used

export const deviceAddress = () => localStorage.getItem(KEY) || "";
export const setDeviceAddress = (a) => localStorage.setItem(KEY, a.trim());

function base(address) {
  const a = address.trim().replace(/\/+$/, "");
  return /^https?:\/\//.test(a) ? a : `http://${a}`;
}

async function call(url, init = {}, ms = 20000) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) });
  if (!r.ok) {
    let why = "";
    try { why = (await r.json()).error || ""; } catch { /* not JSON */ }
    throw new Error(`${r.status} ${why || r.statusText}`.trim());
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
  return { version: pack.version, settings: { ...settings, ...appChoices(pack, settings) }, personas };
}

// onStatus(text, fraction): progress for the UI. Returns the number of bytes sent.
export async function sendToDevice(address, fullPack, settings, onStatus = () => {}) {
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
  await call(`${url}/api/wipe`, { method: "POST" });

  let sent = 0;
  const list = pack.personas;
  for (const [i, p] of list.entries()) {
    const share = (k) => (i + k) / (list.length + 1);
    onStatus(`Drawing ${p.name}'s face…`, share(0));
    const { files } = await renderFaceKit(p);
    const names = Object.keys(files);
    for (const [j, name] of names.entries()) {
      onStatus(`Sending ${p.name}'s face…`, share(0.2 + 0.6 * (j / names.length)));
      await put(`faces/${p.id}/${name}`, files[name]);
      sent += files[name].length;
    }
    if (p.qwen?.ref_audio) {
      onStatus(`Sending ${p.name}'s voice…`, share(0.85));
      const wav = b64bytes(p.qwen.ref_audio);
      await put(`voices/${p.id}.wav`, wav);
      sent += wav.length;
    }
  }
  onStatus("Sending the personas…", list.length / (list.length + 1));
  const json = new TextEncoder().encode(JSON.stringify(devicePack(pack, settings)));
  await put("pack.json", json);
  sent += json.length;
  await call(`${url}/api/restart`, { method: "POST" });
  onStatus("Sent. The device is restarting with them.", 1);
  return sent;
}
