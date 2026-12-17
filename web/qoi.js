// QOI image encoder (https://qoiformat.org), RGB only. The device decodes QOI several times
// faster than PNG, which matters when a face swaps expression mid-sentence.

export function encodeQOI(rgba, width, height) {
  const out = new Uint8Array(14 + width * height * 4 + 8);   // worst case
  let p = 0;
  const u32 = (v) => { out[p++] = v >>> 24; out[p++] = (v >> 16) & 255; out[p++] = (v >> 8) & 255; out[p++] = v & 255; };
  out.set([113, 111, 105, 102], 0); p = 4;                     // "qoif"
  u32(width); u32(height);
  out[p++] = 3; out[p++] = 0;                                  // RGB, sRGB

  // -1 = an empty slot: a decoder's empty slots are (0,0,0,0), which no opaque pixel matches.
  const index = new Int16Array(64 * 3).fill(-1);
  let pr = 0, pg = 0, pb = 0, run = 0;
  const n = width * height;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    if (r === pr && g === pg && b === pb) {
      if (++run === 62 || i === n - 1) { out[p++] = 0xc0 | (run - 1); run = 0; }
      continue;
    }
    if (run) { out[p++] = 0xc0 | (run - 1); run = 0; }
    const h = ((r * 3 + g * 5 + b * 7 + 255 * 11) % 64) * 3;
    if (index[h] === r && index[h + 1] === g && index[h + 2] === b) {
      out[p++] = h / 3;
    } else {
      index[h] = r; index[h + 1] = g; index[h + 2] = b;
      const dr = ((r - pr + 384) % 256) - 128, dg = ((g - pg + 384) % 256) - 128, db = ((b - pb + 384) % 256) - 128;
      const drg = dr - dg, dbg = db - dg;
      if (dr > -3 && dr < 2 && dg > -3 && dg < 2 && db > -3 && db < 2) {
        out[p++] = 0x40 | ((dr + 2) << 4) | ((dg + 2) << 2) | (db + 2);
      } else if (dg > -33 && dg < 32 && drg > -9 && drg < 8 && dbg > -9 && dbg < 8) {
        out[p++] = 0x80 | (dg + 32);
        out[p++] = ((drg + 8) << 4) | (dbg + 8);
      } else {
        out[p++] = 0xfe; out[p++] = r; out[p++] = g; out[p++] = b;
      }
    }
    pr = r; pg = g; pb = b;
  }
  out.set([0, 0, 0, 0, 0, 0, 0, 1], p); p += 8;
  return out.slice(0, p);
}
