// A persona's voice clip goes along with every sentence, so it goes as small as it can: 16-bit WAV ->
// IMA ADPCM WAV, a quarter of the size, and the voice comes out the same. Whole clips (up to 900 KB of
// base64) took the air from the other Facets talking here. firmware/common/ima.c is the same in C
// (keep in step).

const BLOCK = 512, SAMPLES = (BLOCK - 4) * 2 + 1, HEAD = 60;
const STEP = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,
  337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,
  4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,
  32767];
const MOVE = [-1, -1, -1, -1, 2, 4, 6, 8];

// Int16Array -> the WAV's bytes.
export function imaWav(pcm, rate) {
  const blocks = Math.ceil(pcm.length / SAMPLES), out = new Uint8Array(HEAD + blocks * BLOCK), v = new DataView(out.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i); };
  str(0, "RIFF"); v.setUint32(4, out.length - 8, true); str(8, "WAVEfmt "); v.setUint32(16, 20, true);
  v.setUint16(20, 0x11, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true);
  v.setUint32(28, Math.floor(rate * BLOCK / SAMPLES), true); v.setUint16(32, BLOCK, true); v.setUint16(34, 4, true);
  v.setUint16(36, 2, true); v.setUint16(38, SAMPLES, true);
  str(40, "fact"); v.setUint32(44, 4, true); v.setUint32(48, pcm.length, true); str(52, "data"); v.setUint32(56, blocks * BLOCK, true);
  let index = 0, pred = 0;
  const nibble = (s) => {
    let step = STEP[index], d = s - pred, n = 0, by = step >> 3;
    if (d < 0) { n = 8; d = -d; }
    for (let bit = 4; bit; bit >>= 1, step >>= 1) if (d >= step) { n |= bit; d -= step; by += step; }
    pred = Math.max(-32768, Math.min(32767, pred + (n & 8 ? -by : by)));
    index = Math.max(0, Math.min(88, index + MOVE[n & 7]));
    return n;
  };
  for (let b = 0; b < blocks; b++) {
    const at = b * SAMPLES, o = HEAD + b * BLOCK, s = (i) => pcm[at + i] || 0;
    pred = s(0);
    v.setInt16(o, pred, true); out[o + 2] = index;
    for (let i = 0; i < BLOCK - 4; i++) { const lo = nibble(s(1 + 2 * i)); out[o + 4 + i] = lo | nibble(s(2 + 2 * i)) << 4; }
  }
  return out;
}

const done = new Map();                // the last few: a clip is asked for with every sentence
// A clip (base64 of a WAV) made small; as it was when it isn't a plain 16-bit mono WAV.
export function smallClip(b64) {
  if (done.has(b64)) return done.get(b64);
  let out = b64;
  try {
    const b = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), v = new DataView(b.buffer);
    const tag = (i) => String.fromCharCode(...b.subarray(i, i + 4));
    if (tag(0) === "RIFF" && tag(12) === "fmt " && v.getUint32(16, true) === 16 && v.getUint16(20, true) === 1
      && v.getUint16(22, true) === 1 && v.getUint16(34, true) === 16 && tag(36) === "data") {
      const n = Math.min(v.getUint32(40, true), b.length - 44) >> 1;
      const small = imaWav(new Int16Array(b.buffer.slice(44, 44 + n * 2)), v.getUint32(24, true));
      let s = "";
      for (let i = 0; i < small.length; i += 0x8000) s += String.fromCharCode(...small.subarray(i, i + 0x8000));
      out = btoa(s);
    }
  } catch { /* as it was */ }
  done.set(b64, out);
  if (done.size > 6) done.delete(done.keys().next().value);
  return out;
}
