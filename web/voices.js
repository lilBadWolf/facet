// Speech: Qwen3-TTS (Base) for every persona, cloning each one's voice from a reference clip:
//   qwen: { ref_audio: "<base64 WAV>", ref_text: "..." }
// A persona with no clip speaks in Qwen's plain default voice. One speech model only, so omlx
// never holds two at once.

export const TTS_LABEL = "Qwen3-TTS";
const MATCH = /qwen3-tts.*base/i;

// Bigger first: 1.7B clones better than 0.6B, when the server has it.
const size = (id) => Number(/(\d+(?:\.\d+)?)B/i.exec(id)?.[1] || 0);

// The speech model among a server's model ids, or null (none, or the list is unknown).
export function modelFor(models) {
  return (models || []).filter((id) => MATCH.test(id)).sort((a, b) => size(b) - size(a))[0] || null;
}

// Request body for /audio/speech. Throws if no Qwen3-TTS Base model is on any server.
export function speechBody(persona, text, models) {
  const model = modelFor(models);
  if (!model) {
    throw new Error(models
      ? `${TTS_LABEL} (a Base model) isn't on any model server. Load it on one so the persona can talk.`
      : `Couldn't check the model servers for ${TTS_LABEL}.`);
  }
  const body = { model, input: text, speed: persona.speed ?? 1, response_format: "pcm" };
  const q = persona.qwen;
  return q?.ref_audio ? { ...body, ref_audio: q.ref_audio, ref_text: q.ref_text || "" } : body;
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
