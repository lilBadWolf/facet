// "toon" rig: full-color 1950s cartoon characters with ink outlines.
//
// Each character = a STATIC base (head, hair, headwear, clothing), cached to a bitmap, plus
// ANIMATED features drawn every frame from the face engine's springs: eyes and lids, brows,
// a lip-synced mouth, and accessories that move with it (a cigarette and its smoke).
// Original artwork drawn procedurally in the spirit of the character archetypes.
//
// Coordinates are on the engine's 480x480 canvas.

const TAU = Math.PI * 2;
const INK = "#151515";
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---- drawing helpers --------------------------------------------------------
function paint(c, fill, lw = 5) {
  c.lineJoin = "round"; c.lineCap = "round";
  if (fill) { c.fillStyle = fill; c.fill(); }
  if (lw) { c.lineWidth = lw; c.strokeStyle = INK; c.stroke(); }
}
function clipTo(c, path, draw) { c.save(); c.beginPath(); path(c); c.clip(); draw(); c.restore(); }
function ellipse(c, x, y, rx, ry, rot = 0) { c.beginPath(); c.ellipse(x, y, rx, ry, rot, 0, TAU); }
function rgba(hex, a) { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; }

// Generic head: rounded cranium, cheeks, tapering jaw.
function headPath(c, h) {
  const { cx, top, w, cheekY, chinY, chinW } = h;
  c.moveTo(cx, top);
  c.bezierCurveTo(cx + w * 0.95, top, cx + w, cheekY - 90, cx + w, cheekY);
  c.bezierCurveTo(cx + w, cheekY + 70, cx + chinW + 18, chinY, cx, chinY);
  c.bezierCurveTo(cx - chinW - 18, chinY, cx - w, cheekY + 70, cx - w, cheekY);
  c.bezierCurveTo(cx - w, cheekY - 90, cx - w * 0.95, top, cx, top);
  c.closePath();
}
function drawHead(c, h, skin, shade) {
  c.beginPath(); headPath(c, h); paint(c, skin, 0);
  clipTo(c, (k) => headPath(k, h), () => {
    // soft form shading: lit from the upper left, falling off toward the right and jaw
    const g = c.createRadialGradient(h.cx - h.w * 0.35, h.cheekY - 70, h.w * 0.55, h.cx - h.w * 0.1, h.cheekY - 10, h.w * 1.45);
    g.addColorStop(0, rgba(shade, 0)); g.addColorStop(1, rgba(shade, 0.95));
    c.fillStyle = g; c.fillRect(h.cx - h.w - 20, h.top - 20, h.w * 2 + 40, h.chinY - h.top + 40);
    c.fillStyle = rgba(shade, 0.6);
    ellipse(c, h.cx, h.chinY + 12, h.chinW + 30, 20); c.fill();                  // under-chin
  });
  c.beginPath(); headPath(c, h); paint(c, null, 5);
}
function ear(c, x, y, side, skin, s = 1) {
  ellipse(c, x, y, 17 * s, 27 * s, side * 0.15); paint(c, skin, 4);
  c.beginPath(); c.moveTo(x - side * 2, y - 13 * s); c.quadraticCurveTo(x + side * 9 * s, y, x - side * 2, y + 13 * s);
  paint(c, null, 3);
}
function neck(c, cx, top, w, skin, shade) {
  c.beginPath(); c.moveTo(cx - w, top); c.lineTo(cx - w - 8, 480); c.lineTo(cx + w + 8, 480); c.lineTo(cx + w, top);
  paint(c, skin, 5);
  clipTo(c, (k) => { k.rect(cx - w - 10, top, w * 2 + 20, 480 - top); }, () => {
    c.fillStyle = shade; ellipse(c, cx, top + 6, w + 10, 26); c.fill();
  });
}
// ---- animated features ----------------------------------------------------------
// Almond eye for human characters.
function eyePath(c, cx, cy, w, h, open, side, tilt, cheek) {
  const N = 20, top = [], bot = [];
  for (let i = 0; i <= N; i++) {
    const u = -1 + (2 * i) / N, f = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u), 1.7)), 1 / 1.7);
    const x = cx + (u * w) / 2;
    let yt = cy - (h / 2) * open * f + tilt * side * (u * side < 0 ? -u * side : 0) * h * 0.5 * open;
    let yb = cy + (h / 2) * open * f - cheek * (h / 2) * 1.1 * f;
    if (yb < yt) yb = yt;
    top.push([x, yt]); bot.push([x, yb]);
  }
  c.beginPath(); c.moveTo(...top[0]);
  for (const p of top) c.lineTo(...p);
  for (let i = bot.length - 1; i >= 0; i--) c.lineTo(...bot[i]);
  c.closePath();
}

function humanEye(c, face, e, side) {
  const P = face.p;
  const open = clamp(side < 0 ? P.eyeOpenL.x : P.eyeOpenR.x, 0, 1.2);
  const cx = 240 + (e.cx || 0) + side * e.x, cy = e.y;
  const w = e.w, h = e.h;
  if (e.shadow) { c.save(); c.globalAlpha = 0.85; ellipse(c, cx + side * 3, cy - h * 0.55, w * 0.6, h * 0.9); c.fillStyle = e.shadow; c.fill(); c.restore(); }
  if (open < 0.1) {
    c.beginPath(); c.moveTo(cx - w / 2, cy); c.quadraticCurveTo(cx, cy + 6 - P.cheek.x * 12, cx + w / 2, cy);
    paint(c, null, 4.5);
    if (e.lashes) lashes(c, cx, cy, w, side, 0);
    return;
  }
  eyePath(c, cx, cy, w, h, open, side, P.browTilt.x * 0.4, P.cheek.x);
  paint(c, "#FFFFFF", 0);
  c.save(); c.clip();
  const ix = cx + P.lookX.x * w * 0.22, iy = cy + 1 + P.lookY.x * h * 0.2, r = e.irisR || h * 0.42;
  ellipse(c, ix, iy, r, r); paint(c, e.iris || "#4A3020", 2);
  ellipse(c, ix, iy, r * 0.5 * P.pupil.x, r * 0.5 * P.pupil.x); paint(c, INK, 0);
  ellipse(c, ix - r * 0.35, iy - r * 0.4, r * 0.25, r * 0.25); paint(c, "#FFF", 0);
  c.restore();
  eyePath(c, cx, cy, w, h, open, side, P.browTilt.x * 0.4, P.cheek.x);
  paint(c, null, 2.5);
  // heavy upper lid line
  c.beginPath(); c.moveTo(cx - w / 2 - 2, cy + 1);
  c.quadraticCurveTo(cx, cy - h * open * 1.05 + P.browTilt.x * side * 0, cx + w / 2 + 2, cy - 1);
  paint(c, null, 4.5);
  if (e.lashes) lashes(c, cx, cy - h * open * 0.4, w, side, open);
}
function lashes(c, cx, cy, w, side, open) {
  const ox = cx + side * w * 0.5;
  for (let i = 0; i < 3; i++) {
    c.beginPath(); c.moveTo(ox - side * i * 7, cy - i * 2);
    c.lineTo(ox + side * (9 - i * 2), cy - 8 - i * 4 - open * 2); paint(c, null, 3);
  }
}

// Big round cartoon eye (Yes Man, Muggy). Lids are filled with `lid` color.
function bigEye(c, face, cx, cy, rx, ry, pupil, side, lid) {
  const P = face.p;
  const open = clamp(side < 0 ? P.eyeOpenL.x : P.eyeOpenR.x, 0, 1.15);
  ellipse(c, cx, cy, rx, ry); paint(c, "#FFFFFF", 0);
  clipTo(c, (k) => k.ellipse(cx, cy, rx, ry, 0, 0, TAU), () => {
    const px = cx + P.lookX.x * rx * 0.42 + (face.look.face.gaze?.[0] || 0) * rx * 0.4;
    const py = cy + ry * 0.12 + P.lookY.x * ry * 0.35 + (face.look.face.gaze?.[1] || 0) * ry * 0.4;
    ellipse(c, px, py, pupil * 0.78 * P.pupil.x, pupil * P.pupil.x); paint(c, INK, 0);
    ellipse(c, px - pupil * 0.3, py - pupil * 0.4, pupil * 0.28, pupil * 0.32); paint(c, "#FFF", 0);
    const closed = 1 - Math.min(1, open);
    const lidY = cy - ry + closed * ry * 2.05;
    c.fillStyle = lid; c.fillRect(cx - rx - 2, cy - ry - 2, rx * 2 + 4, lidY - (cy - ry) + 2);
    if (closed > 0.04) { c.beginPath(); c.moveTo(cx - rx, lidY); c.lineTo(cx + rx, lidY); paint(c, null, 3.5); }
    const cheek = P.cheek.x;                                   // happy: lower lid rises
    if (cheek > 0.05) { ellipse(c, cx, cy + ry * 1.9 - cheek * ry * 0.7, rx * 1.4, ry); paint(c, lid, 3.5); }
  });
  ellipse(c, cx, cy, rx, ry); paint(c, null, 4);
}

// scowl: how far the inner end sits below the outer one at rest (a permanently cross face).
function brow(c, face, cx, y, w, thick, side, color = INK, arch = 6, scowl = 0) {
  const P = face.p;
  const yy = y - P.browY.x * 14 + (side > 0 ? -P.browSkew.x * 10 : P.browSkew.x * 3);
  const inner = P.browTilt.x * 11 + scowl;                   // angry: inner end down
  c.beginPath();
  c.moveTo(cx - side * w * 0.5, yy + inner);
  c.quadraticCurveTo(cx - side * w * 0.05, yy - arch - 2, cx + side * w * 0.5, yy + 2);
  c.strokeStyle = color; c.lineWidth = thick; c.lineCap = "round"; c.stroke();
}

function mouthGeom(face, cx, y, w, k = 1) {
  const P = face.p;
  const ww = w * P.mouthWidth.x, smile = P.smile.x, skew = P.mouthSkew.x, open = clamp(P.mouthOpen.x, 0, 1.2);
  const lx = cx - ww / 2, rx = cx + ww / 2;
  return {
    cx, lx, rx, open, w: ww,
    ly: y - smile * 12 * k + skew * 5, ry: y - smile * 12 * k - skew * 9,
    upper: y + smile * 3 - open * 3,
    lower: y + 4 + smile * 8 * k + open * 34 * k,
  };
}

// m.curve lifts both corners (a resting grin); m.lift lifts the right one more (lopsided).
function humanMouth(c, face, m) {
  const g = mouthGeom(face, 240 + (m.cx || 0), m.y, m.w);
  if (m.curve) { g.ly -= m.curve; g.ry -= m.curve; g.lower += m.curve * 0.5; }
  if (m.lift) g.ry -= m.lift;
  if (g.open > 0.06) {
    c.beginPath(); c.moveTo(g.lx, g.ly); c.quadraticCurveTo(g.cx, g.upper - g.open * 4, g.rx, g.ry);
    c.quadraticCurveTo(g.cx, g.lower, g.lx, g.ly); c.closePath();
    paint(c, "#4A1414", 0);
    c.save(); c.clip();
    c.fillStyle = "#FFFFFF"; c.fillRect(g.lx, g.upper - g.open * 4 - 4, g.w, 8 + g.open * 3);   // teeth
    ellipse(c, g.cx, g.lower + 4, g.w * 0.28, 12); c.fillStyle = "#D9606A"; c.fill();          // tongue
    c.restore();
    c.beginPath(); c.moveTo(g.lx, g.ly); c.quadraticCurveTo(g.cx, g.upper - g.open * 4, g.rx, g.ry);
    c.quadraticCurveTo(g.cx, g.lower, g.lx, g.ly); paint(c, null, 3.5);
  } else {
    c.beginPath(); c.moveTo(g.lx, g.ly); c.quadraticCurveTo(g.cx, (g.upper + g.lower) / 2 + 2, g.rx, g.ry);
    paint(c, null, 4);
  }
  if (m.lip) lips(c, g, m.lip);
  return g;
}

function lips(c, g, color) {
  const up = g.upper - g.open * 4, lo = g.open > 0.06 ? g.lower : (g.upper + g.lower) / 2 + 2;
  c.beginPath();                                             // upper lip with cupid's bow
  c.moveTo(g.lx - 3, g.ly); c.quadraticCurveTo(g.cx - g.w * 0.28, up - 14, g.cx - 5, up - 11);
  c.lineTo(g.cx, up - 6); c.lineTo(g.cx + 5, up - 11);
  c.quadraticCurveTo(g.cx + g.w * 0.28, up - 14, g.rx + 3, g.ry);
  c.quadraticCurveTo(g.cx, up + 2, g.lx - 3, g.ly); paint(c, color, 2.5);
  c.beginPath();                                             // lower lip
  c.moveTo(g.lx - 2, g.ly + 1); c.quadraticCurveTo(g.cx, lo + 2, g.rx + 2, g.ry + 1);
  c.quadraticCurveTo(g.cx, lo + 20, g.lx - 2, g.ly + 1); paint(c, color, 2.5);
}

// Cigar / cigarette clamped in a mouth corner, with smoke.
function smoke(c, face, x, y, kind, dir) {
  const t = face.t;
  const len = kind === "cigar" ? 62 : 58, th = kind === "cigar" ? 13 : 8;
  const ang = dir * 0.25 + 0.15 * dir;
  c.save(); c.translate(x, y); c.rotate(dir < 0 ? Math.PI - ang : ang);
  c.beginPath(); c.roundRect(0, -th / 2, len, th, th / 2);
  paint(c, kind === "cigar" ? "#7A4A2A" : "#F6F2EA", 3.5);
  if (kind === "cigar") { c.beginPath(); c.rect(len * 0.35, -th / 2, 8, th); paint(c, "#C23A2A", 2); }
  else { c.beginPath(); c.rect(0, -th / 2, 14, th); paint(c, "#E2B06A", 2); }
  const glow = 0.6 + 0.4 * Math.sin(t * 5) * Math.sin(t * 1.7);
  c.beginPath(); c.roundRect(len - 6, -th / 2, 8, th, 3); paint(c, `rgba(255,${90 + glow * 80 | 0},40,1)`, 2.5);
  c.restore();
  // smoke wisps drift up from the tip
  const tipX = x + Math.cos(dir < 0 ? Math.PI - ang : ang) * len, tipY = y + Math.sin(dir < 0 ? Math.PI - ang : ang) * len;
  c.save(); c.strokeStyle = "rgba(220,220,220,0.75)"; c.lineWidth = 3; c.lineCap = "round";
  for (let i = 0; i < 3; i++) {
    const ph = (t * 0.45 + i / 3) % 1, rise = ph * 90;
    c.globalAlpha = (1 - ph) * 0.8;
    c.beginPath(); c.moveTo(tipX, tipY - rise);
    c.bezierCurveTo(tipX + 14 * Math.sin(t * 2 + i), tipY - rise - 12, tipX - 14 * Math.sin(t * 2 + i), tipY - rise - 24, tipX + 6, tipY - rise - 36);
    c.stroke();
  }
  c.restore();
}

// ---- characters ----------------------------------------------------------------
const SKIN = { light: ["#F6D5B8", "#E6B795"], fair: ["#F3CFB0", "#E2AE8B"], tan: ["#D7A07A", "#BD845E"], ruddy: ["#EDB993", "#D69872"] };

export const CHARACTERS = {
  // Smiley face on a glowing rounded screen.
  yesman: {
    label: "Smiley screen",
    mouth: [240, 270],                       // where sleep z's rise from
    base(c) {
      c.beginPath(); c.roundRect(40, 70, 400, 340, 90);
      const g = c.createRadialGradient(240, 220, 30, 240, 240, 260);
      g.addColorStop(0, "#F6FFE0"); g.addColorStop(0.45, "#DDE8C8"); g.addColorStop(1, "#8C9388");
      c.fillStyle = g; c.fill();
    },
    features(c, face) {
      const P = face.p;
      for (const side of [-1, 1]) {
        bigEye(c, face, 240 + side * 42, 178, 33, 44, 15, side, "#EEF6DC");
        brow(c, face, 240 + side * 46, 118, 40, 4, side, INK, 8);
      }
      // grin: D-shaped mouth, tongue, curled corners
      const w = 210 * P.mouthWidth.x, y = 262, smile = P.smile.x, open = clamp(P.mouthOpen.x, 0, 1.2);
      const depth = 20 + open * 85 + Math.max(0, smile) * 45;
      const lx = 240 - w / 2, rx = 240 + w / 2, ly = y - smile * 10 + P.mouthSkew.x * 6, ry = y - smile * 10 - P.mouthSkew.x * 10;
      const path = (k) => { k.moveTo(lx, ly); k.quadraticCurveTo(240, y + 12 - smile * 4, rx, ry); k.bezierCurveTo(rx - 15, y + depth * 1.2, lx + 15, y + depth * 1.2, lx, ly); k.closePath(); };
      if (depth > 26) {
        c.beginPath(); path(c); paint(c, "#5C1515", 0);
        clipTo(c, path, () => { ellipse(c, 240, y + depth * 0.95, w * 0.26, depth * 0.35); c.fillStyle = "#F07A5C"; c.fill(); });
        c.beginPath(); path(c); paint(c, null, 5);
      } else {
        c.beginPath(); c.moveTo(lx, ly); c.quadraticCurveTo(240, y + depth * 1.6, rx, ry); paint(c, null, 5);
      }
      for (const [x, yy, s] of [[lx, ly, -1], [rx, ry, 1]]) {    // corner curls
        c.beginPath(); c.moveTo(x - s * 4, yy - 12); c.quadraticCurveTo(x + s * 6, yy - 2, x - s * 2, yy + 10); paint(c, null, 4);
      }
    },
  },


  // Soldier: netted steel helmet, loose chinstraps, short beard, cigar, a permanent scowl.
  mk2: {
    label: "Soldier",
    mouth: [240, 366],                       // where sleep z's rise from
    head: { cx: 240, top: 160, w: 100, cheekY: 292, chinY: 440, chinW: 64 },
    base(c) {
      const h = this.head, [skin, shade] = SKIN.tan;
      neck(c, 240, 405, 58, skin, shade);
      ear(c, 140, 300, -1, skin); ear(c, 340, 300, 1, skin);
      drawHead(c, h, skin, shade);
      // short beard over the jaw and chin, rising to sideburns under the helmet
      const beard = (k) => {
        k.moveTo(h.cx - h.w - 10, 245); k.quadraticCurveTo(h.cx - h.w + 10, 318, h.cx - 62, 326);
        k.quadraticCurveTo(h.cx, 312, h.cx + 62, 326); k.quadraticCurveTo(h.cx + h.w - 10, 318, h.cx + h.w + 10, 245);
        k.lineTo(h.cx + h.w + 20, 480); k.lineTo(h.cx - h.w - 20, 480); k.closePath();
      };
      clipTo(c, (k) => headPath(k, h), () => {
        c.beginPath(); beard(c); c.fillStyle = "#3A322B"; c.fill();
        c.fillStyle = "rgba(255,240,220,0.18)";                 // bristle flecks
        let r = 11; const rnd = () => ((r = (r * 9301 + 49297) % 233280) / 233280);
        for (let i = 0; i < 160; i++) c.fillRect(h.cx - h.w + rnd() * h.w * 2, 340 + rnd() * 95, 2.5, 2.5);
      });
      c.beginPath(); headPath(c, h); paint(c, null, 5);
      // cheek creases and a broken nose bridge
      for (const s of [-1, 1]) { c.beginPath(); c.moveTo(240 + s * 34, 300); c.quadraticCurveTo(240 + s * 52, 322, 240 + s * 50, 336); paint(c, null, 3); }
      // chinstraps, hanging loose from the rim
      c.strokeStyle = "#4A4E38"; c.lineCap = "round";
      for (const [x0, x1, x2] of [[140, 128, 150], [340, 356, 338]]) {
        c.beginPath(); c.moveTo(x0, 232); c.quadraticCurveTo(x1, 360, x2, 478);
        c.lineWidth = 13; c.strokeStyle = INK; c.stroke(); c.lineWidth = 8; c.strokeStyle = "#5C6244"; c.stroke();
      }
      // helmet: dome, netting, rim
      const dome = (k) => { k.moveTo(116, 236); k.bezierCurveTo(100, 40, 384, 34, 370, 232); k.quadraticCurveTo(243, 206, 116, 236); k.closePath(); };
      c.beginPath(); dome(c); paint(c, "#66704A", 5);
      clipTo(c, dome, () => {
        c.fillStyle = "rgba(0,0,0,0.22)"; ellipse(c, 345, 160, 70, 110); c.fill();
        c.fillStyle = "rgba(255,255,255,0.12)"; ellipse(c, 185, 95, 55, 30, -0.4); c.fill();
        c.strokeStyle = "#C8CCA8"; c.lineWidth = 2.5;
        for (let i = -6; i < 8; i++) {                           // a slack, curved net
          c.beginPath(); c.moveTo(70 + i * 40, 40); c.quadraticCurveTo(150 + i * 40, 120, 190 + i * 40, 250); c.stroke();
          c.beginPath(); c.moveTo(410 - i * 40, 40); c.quadraticCurveTo(330 - i * 40, 130, 300 - i * 40, 250); c.stroke();
        }
      });
      const rim = (k) => { k.moveTo(100, 232); k.quadraticCurveTo(243, 196, 388, 226); k.quadraticCurveTo(392, 246, 380, 252);
        k.quadraticCurveTo(243, 222, 108, 256); k.quadraticCurveTo(94, 248, 100, 232); k.closePath(); };
      c.beginPath(); rim(c); paint(c, "#545D3B", 5);
    },
    features(c, face) {
      for (const side of [-1, 1]) {
        humanEye(c, face, { x: 42, y: 278, w: 40, h: 15, iris: "#3A3026" }, side);
        brow(c, face, 240 + side * 44, 256, 58, 13, side, INK, 2, 9);
      }
      c.beginPath(); c.moveTo(244, 286); c.quadraticCurveTo(236, 304, 230, 318);          // nose
      c.quadraticCurveTo(246, 332, 262, 320); paint(c, null, 4);
      const g0 = mouthGeom(face, 240, 364, 72);
      const lo = g0.open > 0.06 ? g0.lower : (g0.upper + g0.lower) / 2 + 2;
      c.beginPath(); c.moveTo(g0.lx + 4, g0.ly + 2); c.quadraticCurveTo(240, lo + 30, g0.rx - 4, g0.ry + 2);   // lower lip
      c.quadraticCurveTo(240, lo + 4, g0.lx + 4, g0.ly + 2); paint(c, "#9A6A52", 3);
      const g = humanMouth(c, face, { y: 364, w: 72, curve: -5 });
      const mu = g.upper - g.open * 4;
      c.beginPath(); c.moveTo(g.lx - 16, g.ly + 4);                                        // mustache
      c.quadraticCurveTo(g.lx + 4, mu - 26, 240, mu - 24); c.quadraticCurveTo(g.rx - 4, mu - 26, g.rx + 16, g.ry + 4);
      c.quadraticCurveTo(g.rx - 2, mu - 6, 240, mu - 9); c.quadraticCurveTo(g.lx + 2, mu - 6, g.lx - 16, g.ly + 4);
      paint(c, "#54473C", 3.5);
      smoke(c, face, g.lx + 6, g.ly + 3, "cigar", -1);
    },
  },

  // Cowboy: big white hat, red bandana, cigarette.
  victor: {
    label: "Cowboy",
    mouth: [254, 364],                       // where sleep z's rise from
    head: { cx: 252, top: 150, w: 100, cheekY: 280, chinY: 430, chinW: 46 },
    base(c) {
      const h = this.head, [skin, shade] = SKIN.light;
      neck(c, 252, 400, 46, skin, shade);
      // bandana
      c.beginPath(); c.moveTo(170, 410); c.quadraticCurveTo(252, 450, 334, 410); c.lineTo(300, 480); c.lineTo(200, 480); c.closePath();
      paint(c, "#C92A1E", 5);
      c.beginPath(); c.moveTo(178, 418); c.lineTo(40, 470); c.lineTo(150, 480); c.lineTo(200, 450); c.closePath(); paint(c, "#B52418", 5);
      ear(c, 152, 290, -1, skin);
      drawHead(c, h, skin, shade);
      c.beginPath(); c.moveTo(160, 215); c.bezierCurveTo(150, 190, 175, 175, 215, 190); c.quadraticCurveTo(205, 200, 210, 222);
      c.quadraticCurveTo(190, 210, 160, 230); c.closePath(); paint(c, "#1A1A1A", 4);        // hair tuft
      // hat
      const brim = (k) => { k.moveTo(20, 175); k.bezierCurveTo(90, 220, 330, 225, 470, 150); k.bezierCurveTo(440, 205, 300, 250, 160, 238); k.bezierCurveTo(90, 232, 40, 210, 20, 175); k.closePath(); };
      c.beginPath(); c.moveTo(118, 205); c.bezierCurveTo(100, 40, 160, 30, 240, 62); c.bezierCurveTo(330, 25, 390, 60, 372, 198); c.closePath();
      paint(c, "#F7F6F0", 5);
      c.beginPath(); c.moveTo(240, 62); c.quadraticCurveTo(232, 120, 246, 170); paint(c, null, 3);   // crown crease
      c.beginPath(); c.moveTo(122, 185); c.quadraticCurveTo(245, 205, 368, 178); c.strokeStyle = "#CFCFC5"; c.lineWidth = 14; c.stroke();
      c.beginPath(); brim(c); paint(c, "#F7F6F0", 0);
      clipTo(c, brim, () => { c.fillStyle = "#D9D8CF"; c.fillRect(0, 215, 480, 60); });
      c.beginPath(); brim(c); paint(c, null, 5);
    },
    features(c, face) {
      for (const side of [-1, 1]) {
        humanEye(c, face, { cx: 12, x: 44, y: 272, w: 38, h: 22, iris: "#2A2A2A" }, side);
        brow(c, face, 252 + side * 44, 247, 46, 9, side, INK, 4);
      }
      c.beginPath(); c.moveTo(262, 272); c.bezierCurveTo(300, 300, 290, 322, 262, 322); paint(c, "#F0C6A3", 4);   // nose
      const g = humanMouth(c, face, { cx: 14, y: 362, w: 86 });
      smoke(c, face, g.rx - 4, g.ry + 1, "cigarette", 1);
    },
  },


  // Brunette showgirl: big curls, flower, purple shadow, red lips.
  jane: {
    label: "Brunette starlet",
    mouth: [240, 342],                       // where sleep z's rise from
    head: { cx: 240, top: 140, w: 92, cheekY: 262, chinY: 398, chinW: 34 },
    base(c) {
      const h = this.head, [skin, shade] = SKIN.fair;
      const hair = (k) => { k.moveTo(240, 70); k.bezierCurveTo(400, 60, 430, 250, 380, 420); k.bezierCurveTo(330, 470, 150, 470, 100, 420); k.bezierCurveTo(50, 250, 80, 60, 240, 70); k.closePath(); };
      c.beginPath(); hair(c); paint(c, "#171717", 5);
      clipTo(c, hair, () => {
        c.strokeStyle = "#3A3A3A"; c.lineWidth = 3;
        for (const [x, y, r] of [[130, 170, 30], [110, 260, 34], [120, 360, 32], [350, 170, 30], [370, 270, 34], [358, 370, 30], [170, 420, 26], [310, 420, 26]]) {
          c.beginPath(); c.arc(x, y, r, 0.3, 4.2); c.stroke();
        }
      });
      neck(c, 240, 370, 40, skin, shade);
      drawHead(c, h, skin, shade);
      c.beginPath(); c.moveTo(150, 215); c.bezierCurveTo(150, 120, 230, 100, 300, 140);              // swept bangs
      c.bezierCurveTo(260, 140, 220, 160, 200, 200); c.bezierCurveTo(185, 175, 165, 190, 150, 215); c.closePath();
      paint(c, "#171717", 4);
      c.beginPath(); c.moveTo(300, 140); c.bezierCurveTo(345, 160, 340, 230, 332, 250); c.bezierCurveTo(325, 200, 310, 170, 288, 160); c.closePath();
      paint(c, "#171717", 4);
      for (const s of [-1, 1]) { c.beginPath(); c.moveTo(240 + s * 94, 300); c.lineTo(240 + s * 94, 316); paint(c, null, 3); ellipse(c, 240 + s * 94, 330, 8, 14); paint(c, "#B07ACC", 3); }
      for (let i = 0; i < 5; i++) {                                                                  // flower
        const a = i * TAU / 5;
        ellipse(c, 352 + Math.cos(a) * 20, 210 + Math.sin(a) * 20, 18, 13, a); paint(c, "#B993DB", 3.5);
      }
      ellipse(c, 352, 210, 9, 9); paint(c, "#7E58A8", 3);
    },
    features(c, face) {
      for (const side of [-1, 1]) {
        humanEye(c, face, { x: 44, y: 258, w: 48, h: 20, iris: "#3B2A20", shadow: "#8A5AA0", lashes: true }, side);
        brow(c, face, 240 + side * 46, 226, 50, 4.5, side, INK, 9);
      }
      c.beginPath(); c.moveTo(244, 268); c.quadraticCurveTo(250, 300, 240, 308); paint(c, null, 3);
      humanMouth(c, face, { y: 340, w: 54, lip: "#C8102E" });
    },
  },

  // Blonde bombshell: platinum waves, blue shadow, beauty mark.
  marilyn: {
    label: "Blonde starlet",
    mouth: [240, 348],                       // where sleep z's rise from
    head: { cx: 240, top: 150, w: 90, cheekY: 268, chinY: 400, chinW: 34 },
    base(c) {
      const h = this.head, [skin, shade] = SKIN.fair;
      const hair = (k) => { k.moveTo(240, 85); k.bezierCurveTo(390, 70, 420, 240, 395, 380); k.bezierCurveTo(360, 430, 300, 420, 290, 380); k.lineTo(190, 380); k.bezierCurveTo(180, 420, 120, 430, 85, 380); k.bezierCurveTo(60, 240, 90, 70, 240, 85); k.closePath(); };
      c.beginPath(); hair(c); paint(c, "#F2DA8E", 5);
      clipTo(c, hair, () => {
        c.strokeStyle = "#C9A64E"; c.lineWidth = 3.5;
        for (const [x, y, r, a0, a1] of [[120, 200, 40, 2.5, 5.5], [110, 320, 38, 3.5, 6.2], [360, 200, 40, 3.8, 0.6], [372, 320, 38, 3.2, 0.2], [300, 120, 50, 3.2, 5.8]]) {
          c.beginPath(); c.arc(x, y, r, a0, a1); c.stroke();
        }
        c.fillStyle = "#D8BB64"; ellipse(c, 390, 300, 40, 120); c.fill();
      });
      neck(c, 240, 375, 40, skin, shade);
      drawHead(c, h, skin, shade);
      c.beginPath(); c.moveTo(150, 225); c.bezierCurveTo(140, 120, 260, 90, 320, 150);              // wave over the brow
      c.bezierCurveTo(280, 145, 250, 170, 238, 205); c.bezierCurveTo(220, 160, 175, 175, 150, 225); c.closePath();
      paint(c, "#F2DA8E", 4);
      c.beginPath(); c.moveTo(320, 150); c.bezierCurveTo(350, 180, 340, 240, 332, 262); c.bezierCurveTo(330, 210, 315, 180, 296, 168); c.closePath();
      paint(c, "#F2DA8E", 4);
      for (const s of [-1, 1]) { ellipse(c, 240 + s * 91, 318, 9, 9); paint(c, "#D62828", 3); }
      ellipse(c, 282, 330, 3.5, 3.5); paint(c, INK, 0);                                              // beauty mark
    },
    features(c, face) {
      for (const side of [-1, 1]) {
        humanEye(c, face, { x: 44, y: 264, w: 46, h: 19, iris: "#4A6FA5", shadow: "#86AEDC", lashes: true }, side);
        brow(c, face, 240 + side * 46, 232, 48, 4, side, "#8A6A3A", 9);
      }
      c.beginPath(); c.moveTo(244, 274); c.quadraticCurveTo(250, 304, 240, 312); paint(c, null, 3);
      humanMouth(c, face, { y: 346, w: 52, lip: "#D0182A" });
    },
  },


  // Clock: a round orange wall clock with a face of its own; hands parked at ten past ten.
  clock: {
    label: "Clock",
    mouth: [240, 322],                       // where sleep z's rise from
    base(c) {
      const cx = 240, cy = 246, R = 212;
      ellipse(c, cx + 6, cy + 10, R, R); c.fillStyle = "rgba(0,0,0,0.18)"; c.fill();       // drop shadow
      ellipse(c, cx, cy, R, R); paint(c, "#D2601C", 5);                                    // rim
      ellipse(c, cx, cy, R - 20, R - 20);
      const g = c.createRadialGradient(cx - 50, cy - 70, 20, cx, cy, R);
      g.addColorStop(0, "#FFC46A"); g.addColorStop(0.6, "#F99A34"); g.addColorStop(1, "#E9792A");
      paint(c, g, 4);
      ellipse(c, cx - 96, cy - 120, 46, 20, -0.7); c.fillStyle = "rgba(255,255,255,0.28)"; c.fill();  // glass glint
      for (let i = 0; i < 12; i++) {                                                       // hour marks
        const a = (i * TAU) / 12, big = i % 3 === 0, r0 = R - 34, r1 = big ? R - 64 : R - 46;
        c.beginPath(); c.moveTo(cx + Math.sin(a) * r0, cy - Math.cos(a) * r0); c.lineTo(cx + Math.sin(a) * r1, cy - Math.cos(a) * r1);
        c.strokeStyle = INK; c.lineWidth = big ? 9 : 5; c.lineCap = "round"; c.stroke();
      }
      for (const s of [-1, 1]) { ellipse(c, cx + s * 104, 296, 26, 15); c.fillStyle = "rgba(232,70,60,0.35)"; c.fill(); }  // cheeks
      const px = cx, py = 268;                                                              // hands at 10:10
      for (const [a, len, w] of [[-TAU / 6 + 0.09, 40, 8], [TAU / 6 - 0.03, 56, 6]]) {
        c.beginPath(); c.moveTo(px, py); c.lineTo(px + Math.sin(a) * len, py - Math.cos(a) * len);
        c.strokeStyle = INK; c.lineWidth = w; c.lineCap = "round"; c.stroke();
      }
      ellipse(c, px, py, 10, 10); paint(c, "#FFD089", 3.5);
    },
    features(c, face) {
      const P = face.p;
      for (const side of [-1, 1]) {
        const ex = 240 + side * 56, ey = 196, rx = 36, ry = 48;
        bigEye(c, face, ex, ey, rx, ry, 17, side, "#FCAE4C");
        // lashes flare off the upper outer edge; as the lid drops they ride its line, and
        // point down when the eye is shut
        const open = clamp(side < 0 ? P.eyeOpenL.x : P.eyeOpenR.x, 0, 1);
        const lidY = Math.min(ey - ry + (1 - open) * ry * 2.05, ey + ry * 0.98);
        for (let i = 0; i < 3; i++) {
          const th = -1.25 + i * 0.32;                                                     // angle up from the outer side
          let x = ex + side * Math.cos(th) * rx, y = ey + Math.sin(th) * ry;
          let dx = side * Math.cos(th), dy = Math.sin(th);
          if (y < lidY) {
            const k = Math.sqrt(Math.max(0, 1 - ((lidY - ey) / ry) ** 2));
            x = ex + side * rx * k * (0.55 + i * 0.22); y = lidY;
            if (open < 0.3) { dx = side * (0.5 + i * 0.25); dy = 0.85; }
          }
          c.beginPath(); c.moveTo(x, y);
          c.quadraticCurveTo(x + dx * 9, y + dy * 9 - (dy < 0 ? 0 : 2), x + dx * 16 + side * 4, y + dy * 15);
          c.strokeStyle = INK; c.lineWidth = 4; c.lineCap = "round"; c.stroke();
        }
        brow(c, face, 240 + side * 58, 128, 46, 5, side, INK, 9);
      }
      // grin: D-shaped mouth with a tongue, small curled corners
      const w = 128 * P.mouthWidth.x, y = 318, smile = P.smile.x, open = clamp(P.mouthOpen.x, 0, 1.2);
      const depth = 12 + open * 58 + Math.max(0, smile) * 26;
      const lx = 240 - w / 2, rx = 240 + w / 2, ly = y - smile * 9 + P.mouthSkew.x * 5, ry = y - smile * 9 - P.mouthSkew.x * 9;
      const path = (k) => { k.moveTo(lx, ly); k.quadraticCurveTo(240, y + 6 - smile * 3, rx, ry); k.bezierCurveTo(rx - 10, y + depth * 1.2, lx + 10, y + depth * 1.2, lx, ly); k.closePath(); };
      if (depth > 18) {
        c.beginPath(); path(c); paint(c, "#5C1515", 0);
        clipTo(c, path, () => {
          c.fillStyle = "#FFFFFF"; c.fillRect(lx, Math.min(ly, ry) - 4, w, 11);                // teeth
          ellipse(c, 240, y + depth * 0.95, w * 0.26, depth * 0.35); c.fillStyle = "#F07A5C"; c.fill();
        });
        c.beginPath(); path(c); paint(c, null, 4.5);
      } else {
        c.beginPath(); c.moveTo(lx, ly); c.quadraticCurveTo(240, y + depth * 1.6, rx, ry); paint(c, null, 4.5);
      }
      for (const [x, yy, s] of [[lx, ly, -1], [rx, ry, 1]]) {
        c.beginPath(); c.moveTo(x - s * 3, yy - 9); c.quadraticCurveTo(x + s * 5, yy - 1, x - s * 2, yy + 8); paint(c, null, 3.5);
      }
    },
  },
};

const baseCache = new Map();
export function drawToon(c, face, character) {
  const ch = CHARACTERS[character];
  let base = baseCache.get(character);
  if (!base) {
    base = document.createElement("canvas");
    base.width = base.height = 480;
    ch.base.call(ch, base.getContext("2d"));
    baseCache.set(character, base);
  }
  c.drawImage(base, 0, 0);
  ch.features.call(ch, c, face);
}
