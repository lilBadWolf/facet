// Speech: one model for every persona, so a server never holds two at once.
// By default that's Qwen3-TTS (Base), cloning each persona's voice from a reference clip:
//   qwen: { ref_audio: "<base64 WAV>", ref_text: "..." }
// A persona with no clip speaks in Qwen's plain default voice. Settings can pick any other
// speech model instead (OpenAI's, Kokoro…): those get the standard request, with a voice name
// (the persona's `voice`, else the pack's tts.voice) and no clip.
// A picked model that's missing is an error: never a quiet switch to another model.

export const TTS_LABEL = "Qwen3-TTS";
const MATCH = /qwen3-tts.*base/i;          // the default speech model
const CLONING = /qwen3-tts.*base|pocket-tts/i;   // every model that takes a persona's clip
export const DEFAULT_VOICE = "alloy";   // OpenAI's; Kokoro-FastAPI maps it too

// Whether this speech model clones from a clip (Qwen3-TTS Base, Kyutai Pocket TTS) or takes a
// voice name. Only Qwen3-TTS Base is ever the default; Pocket clones when picked in Settings.
export const clones = (model) => CLONING.test(model || "");

// Bigger first: 1.7B clones better than 0.6B, when the server has it.
const size = (id) => Number(/(\d+(?:\.\d+)?)B/i.exec(id)?.[1] || 0);

// The speech model to use, given the speech model ids on all servers (null: not checked yet).
// picked (Settings): that model, if a server has it. Otherwise the biggest Qwen3-TTS Base.
// null when there's none.
export function modelFor(models, picked = "") {
  if (picked) return !models || models.includes(picked) ? picked : null;
  return (models || []).filter((id) => MATCH.test(id)).sort((a, b) => size(b) - size(a))[0] || null;
}

// Why modelFor found nothing, for the status line. where: the server's name, when known.
export function noModelMessage(models, picked = "", where = "") {
  const on = where ? `on ${where}` : "on the model server";
  if (!models) return `Couldn't check the model servers for a speech model.`;
  if (picked) return `The voice model ${picked} isn't ${on}. Load it, or pick another for that server in Settings ⚙.`;
  return `${TTS_LABEL} (a Base model) isn't ${on}. Load it there, or pick another voice for that server in Settings ⚙.`;
}

// Request body for /audio/speech. opts: { model: Settings' pick, voice: the pack's tts.voice }.
// Throws when there's no speech model to use.
// How freely the voice is made up from its clip. Every sentence is made by itself: left to the server,
// a voice comes out as somebody else now and then. firmware/main/brain.c has the same.
export const STEADY = 0.3;

export function speechBody(persona, text, models, opts = {}) {
  const model = modelFor(models, opts.model);
  if (!model) throw new Error(noModelMessage(models, opts.model));
  const body = { model, input: text, speed: persona.speed ?? 1, response_format: "pcm" };
  if (!clones(model)) return { ...body, voice: persona.voice || opts.voice || DEFAULT_VOICE };
  const q = persona.qwen;
  return q?.ref_audio ? { ...body, temperature: STEADY, ref_audio: q.ref_audio, ref_text: q.ref_text || "" } : body;
}

// ---- reference clips (voice cloning) -------------------------------------------------
export const REF_RATE = 24000;
export const REF_MAX_S = 15;

// Any audio file -> mono 24 kHz, trimmed of silence at the ends and capped at REF_MAX_S.
export async function loadRefClip(file) {
  const raw = await new AudioContext().decodeAudioData(await file.arrayBuffer());
  const off = new OfflineAudioContext(1, Math.ceil(raw.duration * REF_RATE), REF_RATE);
  const src = off.createBufferSource();
  src.buffer = raw;
  src.connect(off.destination);
  src.start();
  let pcm = (await off.startRendering()).getChannelData(0);
  const peak = pcm.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
  const gate = peak * 0.02, pad = Math.round(0.08 * REF_RATE);
  let a = pcm.findIndex((v) => Math.abs(v) > gate), b = pcm.length;
  while (b > 0 && Math.abs(pcm[b - 1]) <= gate) b--;
  pcm = pcm.subarray(Math.max(0, a - pad), Math.min(pcm.length, b + pad));
  const full = pcm.length / REF_RATE;
  if (full > REF_MAX_S) pcm = pcm.subarray(0, REF_MAX_S * REF_RATE);
  return { wav: wavBase64(pcm, REF_RATE, peak), seconds: pcm.length / REF_RATE, trimmed: full > REF_MAX_S };
}

// Float PCM -> 16-bit WAV, base64 (omlx takes plain base64 for ref_audio, not a data: URL).
// Normalized to about -1 dBFS so quiet clips clone as well as loud ones.
function wavBase64(pcm, rate, peak) {
  const n = pcm.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf), g = 0.89 / peak;
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVEfmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i] * g)) * 32767, true);
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function wavBlob(b64) {
  return new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "audio/wav" });
}
