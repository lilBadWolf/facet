// A persona's face for the device, drawn here by the same engine as the app (face.js), so the
// device needs no drawing code and every face style works there.
//
// Output, under /storage/faces/<id>/ on the device (read by firmware/main/sprites.c):
//   face.json             { eyes: [x,y,w,h], mouth: [x,y,w,h], mouth_frames, expressions }
//   base.qoi              the whole 480x480 face, neutral, eyes open, mouth closed
//   <expr>.eyes.qoi       the eye region in 3 frames, stacked: open, half, closed
//   <expr>.mouth.qoi      the mouth region in 4 frames, stacked: closed .. wide open
// Everything outside those two regions is the same in every pose (they're found by diffing),
// so base + two small swaps reproduce each frame.

import { Face, EXPRESSIONS } from "./face.js";
import { puppetReady } from "./puppet.js";
import { encodeQOI } from "./qoi.js";

const S = 480;
export const EYE_STEPS = [1, 0.5, 0];             // open, half, closed
export const MOUTH_STEPS = [0, 0.33, 0.66, 1];    // closed .. wide open
const DIFF = 18;                                   // per-pixel change that counts (sum of |dR|+|dG|+|dB|)

async function untilReady(persona) {
  if (persona.face?.rig !== "image" || !persona.face.image) return;
  for (let i = 0; i < 100 && !puppetReady(persona.face); i++) await new Promise((r) => setTimeout(r, 50));
}

// Split the changed rows into an eye band (top) and a mouth band (bottom): at the middle of the
// longest unchanged run between them, else at the quietest row in the middle of the span.
function splitRow(rows) {
  let y0 = rows.findIndex((n) => n > 0), y1 = rows.length - 1;
  while (y1 > 0 && !rows[y1]) y1--;
  if (y0 < 0) return -1;
  let best = -1, bestLen = 0;
  for (let y = y0, run = 0; y <= y1; y++) {
    if (!rows[y]) { if (++run > bestLen) { bestLen = run; best = y - Math.floor(run / 2); } } else run = 0;
  }
  if (best >= 0) return best;
  const a = y0 + Math.floor((y1 - y0) * 0.2), b = y1 - Math.floor((y1 - y0) * 0.2);
  for (let y = a; y <= b; y++) if (best < 0 || rows[y] < rows[best]) best = y;
  return best;
}

function bbox(mask, yFrom, yTo) {
  let x0 = S, x1 = -1, y0 = S, y1 = -1;
  for (let y = yFrom; y < yTo; y++) for (let x = 0; x < S; x++) {
    if (!mask[y * S + x]) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null;
  // A little margin, kept inside the screen and on even pixels.
  x0 = Math.max(0, (x0 - 2) & ~1); y0 = Math.max(yFrom, (y0 - 2) & ~1);
  x1 = Math.min(S, (x1 + 4) & ~1); y1 = Math.min(yTo, (y1 + 4) & ~1);
  return [x0, y0, x1 - x0, y1 - y0];
}

function crop(rgba, [x, y, w, h], into, row) {
  for (let j = 0; j < h; j++) {
    const src = ((y + j) * S + x) * 4;
    into.set(rgba.subarray(src, src + w * 4), (row + j) * w * 4);
  }
}

export async function renderFaceKit(persona) {
  const canvas = Object.assign(document.createElement("canvas"), { width: S, height: S });
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const face = new Face(canvas, { still: true });
  face.setPersona(persona, false);
  await untilReady(persona);
  const shot = (ex, eyes, mouth) => { face.renderPose(ex, { eyes, mouth }); return ctx.getImageData(0, 0, S, S).data; };
  const names = Object.keys(EXPRESSIONS);

  // Pass 1: which pixels ever change from the base.
  const base = shot("neutral", 1, 0).slice();
  const mask = new Uint8Array(S * S);
  const mark = (img) => {
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
      if (!mask[i] && Math.abs(img[p] - base[p]) + Math.abs(img[p + 1] - base[p + 1]) + Math.abs(img[p + 2] - base[p + 2]) > DIFF) mask[i] = 1;
    }
  };
  for (const ex of names) {
    for (const e of EYE_STEPS) mark(shot(ex, e, 0));
    for (const m of MOUTH_STEPS) mark(shot(ex, 1, m));
  }
  const rows = Array.from({ length: S }, (_, y) => { let n = 0; for (let x = 0; x < S; x++) n += mask[y * S + x]; return n; });
  const cut = splitRow(rows);
  const eyes = (cut > 0 && bbox(mask, 0, cut)) || [200, 200, 80, 40];
  const mouth = (cut > 0 && bbox(mask, cut, S)) || [200, 320, 80, 40];

  // Pass 2: the frames, cropped into one strip per region and expression.
  const files = { "base.qoi": encodeQOI(base, S, S) };
  for (const ex of names) {
    const es = new Uint8Array(eyes[2] * eyes[3] * EYE_STEPS.length * 4);
    EYE_STEPS.forEach((e, i) => crop(shot(ex, e, 0), eyes, es, i * eyes[3]));
    files[`${ex}.eyes.qoi`] = encodeQOI(es, eyes[2], eyes[3] * EYE_STEPS.length);
    const ms = new Uint8Array(mouth[2] * mouth[3] * MOUTH_STEPS.length * 4);
    MOUTH_STEPS.forEach((m, i) => crop(shot(ex, 1, m), mouth, ms, i * mouth[3]));
    files[`${ex}.mouth.qoi`] = encodeQOI(ms, mouth[2], mouth[3] * MOUTH_STEPS.length);
  }
  const manifest = { eyes, mouth, mouth_frames: MOUTH_STEPS.length, expressions: names };
  files["face.json"] = new TextEncoder().encode(JSON.stringify(manifest));
  return { files, manifest };
}
