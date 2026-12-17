import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeQOI } from "../web/qoi.js";

// Reference decoder (the spec at qoiformat.org), RGB out.
function decode(b) {
  const w = (b[4] << 24 | b[5] << 16 | b[6] << 8 | b[7]) >>> 0, h = (b[8] << 24 | b[9] << 16 | b[10] << 8 | b[11]) >>> 0;
  const out = new Uint8Array(w * h * 3), index = Array.from({ length: 64 }, () => [0, 0, 0, 0]);
  let px = [0, 0, 0, 255], p = 14, run = 0;
  for (let i = 0; i < w * h; i++) {
    if (run > 0) run--;
    else {
      const b1 = b[p++];
      if (b1 === 0xfe) px = [b[p++], b[p++], b[p++], px[3]];
      else if (b1 === 0xff) px = [b[p++], b[p++], b[p++], b[p++]];
      else if ((b1 & 0xc0) === 0x00) px = [...index[b1]];
      else if ((b1 & 0xc0) === 0x40) px = [(px[0] + ((b1 >> 4) & 3) - 2) & 255, (px[1] + ((b1 >> 2) & 3) - 2) & 255, (px[2] + (b1 & 3) - 2) & 255, px[3]];
      else if ((b1 & 0xc0) === 0x80) {
        const b2 = b[p++], dg = (b1 & 63) - 32;
        px = [(px[0] + dg - 8 + ((b2 >> 4) & 15)) & 255, (px[1] + dg) & 255, (px[2] + dg - 8 + (b2 & 15)) & 255, px[3]];
      } else run = b1 & 63;
      index[(px[0] * 3 + px[1] * 5 + px[2] * 7 + px[3] * 11) % 64] = [...px];
    }
    out.set(px.slice(0, 3), i * 3);
  }
  return { w, h, out, end: [...b.slice(b.length - 8)] };
}

test("QOI round-trips: flat runs, small and large color steps, repeats", () => {
  const w = 37, h = 23, rgba = new Uint8Array(w * h * 4);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 255;
  for (let i = 0; i < w * h; i++) {
    const zone = i % 5;
    const c = zone === 0 ? [10, 20, 30] : zone === 1 ? [11, 19, 31] : zone === 2 ? [rnd(), rnd(), rnd()] : [10 + (i % 3), 20, 30 + (i % 7)];
    rgba.set([...c, 255], i * 4);
  }
  for (let i = 100; i < 300; i++) rgba.set([200, 100, 50, 255], i * 4);   // a long run (>62)
  const { w: dw, h: dh, out, end } = decode(encodeQOI(rgba, w, h));
  assert.equal(dw, w); assert.equal(dh, h);
  assert.deepEqual(end, [0, 0, 0, 0, 0, 0, 0, 1]);
  for (let i = 0; i < w * h; i++) assert.deepEqual([...out.slice(i * 3, i * 3 + 3)], [...rgba.slice(i * 4, i * 4 + 3)], `pixel ${i}`);
});
