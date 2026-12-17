// "image" rig: animate any uploaded picture.
//
// The creator marks the eyes and mouth in the Persona Studio. Small triangle meshes over the
// mouth and each eye then bend the picture itself, driven by the face engine's springs:
//  - jaw: the chin drops with mouthOpen and stretches the skin below; the lips widen (ee),
//    narrow (oo), lift at the corners (smile) and skew; the parted lips show the photo's own
//    lip line, deepened by a soft shadow;
//  - eyes: the upper lid's skin slides down to blink or squint, the lower lid lifts with the
//    cheeks, and the iris moves with the gaze;
//  - brows: lift, tilt and skew with the expression.
// Screen looks: "clean" (the picture as is), "phosphor" (tinted to the palette) or
// "vintage" (an old TV: warm, soft contrast, flicker and a rolling bar).
// Head bob, tilt, glow, scanlines and transitions come from the shared face engine.

const cache = new Map();   // dataURL -> { img, ready, looks: Map }

function load(src) {
  let e = cache.get(src);
  if (e) return e;
  e = { img: new Image(), ready: false, looks: new Map() };
  e.img.onload = () => { e.ready = true; };
  e.img.src = src;
  cache.set(src, e);
  return e;
}

export function screenLook(face) {
  return face.screen || (face.tint ? "phosphor" : "clean");
}

// Draw the image "cover"-fitted into 480x480.
function drawCover(c, img) {
  const s = Math.max(480 / img.width, 480 / img.height);
  const w = img.width * s, h = img.height * s;
  c.drawImage(img, (480 - w) / 2, (480 - h) / 2, w, h);
}

// The picture in its screen look, rendered once per look and palette.
function baseCanvas(e, face, pal) {
  const look = screenLook(face), bright = face.brightness ?? 1;
  const key = `${look}|${look === "phosphor" ? pal.primary + pal.bg : ""}|${bright}`;
  if (e.looks.has(key)) return e.looks.get(key);
  const cv = document.createElement("canvas");
  cv.width = cv.height = 480;
  const c = cv.getContext("2d");
  if (look === "phosphor") {
    c.filter = `grayscale(1) contrast(1.15) brightness(${bright})`;
    drawCover(c, e.img);
    c.filter = "none";
    c.globalCompositeOperation = "multiply"; c.fillStyle = pal.primary; c.fillRect(0, 0, 480, 480);
    c.globalCompositeOperation = "screen"; c.fillStyle = pal.bg; c.fillRect(0, 0, 480, 480);
    c.globalCompositeOperation = "source-over";
  } else if (look === "vintage") {
    c.filter = `sepia(0.45) saturate(0.7) contrast(1.12) brightness(${bright * 0.97})`;
    drawCover(c, e.img);
    c.filter = "none";
    const v = c.createRadialGradient(240, 240, 150, 240, 240, 360);   // tube vignette
    v.addColorStop(0, "rgba(0,0,0,0)"); v.addColorStop(1, "rgba(10,6,2,0.55)");
    c.fillStyle = v; c.fillRect(0, 0, 480, 480);
  } else {
    if (bright !== 1) c.filter = `brightness(${bright})`;
    drawCover(c, e.img);
    c.filter = "none";
  }
  e.looks.set(key, cv);
  return cv;
}

export function puppetReady(face) {
  return face.image ? load(face.image).ready : false;
}

// ---- mesh warp ---------------------------------------------------------------------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const bump = (t) => 1 - smooth(Math.abs(t));            // 1 at 0, easing to 0 at |t| >= 1

// Redraw the part of `src` inside box [x0, y0, x1, y1] with each grid point p moved to
// p + disp(p). disp must be ~0 on the box edge so the warp blends into the untouched picture.
function warp(c, src, [x0, y0, x1, y1], nx, ny, disp) {
  const pts = new Float32Array((nx + 1) * (ny + 1) * 5);
  for (let j = 0, k = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++, k += 5) {
      const x = x0 + (x1 - x0) * i / nx, y = y0 + (y1 - y0) * j / ny;
      const [dx, dy] = disp(x, y);
      pts[k] = x; pts[k + 1] = y; pts[k + 2] = x + dx; pts[k + 3] = y + dy; pts[k + 4] = Math.abs(dx) + Math.abs(dy);
    }
  }
  const at = (i, j) => (j * (nx + 1) + i) * 5;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const a = at(i, j), b = at(i + 1, j), d = at(i, j + 1), e = at(i + 1, j + 1);
      if (pts[a + 4] + pts[b + 4] + pts[d + 4] + pts[e + 4] < 0.06) continue;   // unmoved: already drawn
      tri(c, src, pts, a, b, d);
      tri(c, src, pts, b, e, d);
    }
  }
}

// Map one source triangle onto its moved copy (an affine transform), clipped to the copy
// grown by a hair so neighbouring triangles leave no seams.
function tri(c, src, p, a, b, d) {
  const x0 = p[a], y0 = p[a + 1], x1 = p[b], y1 = p[b + 1], x2 = p[d], y2 = p[d + 1];
  const u0 = p[a + 2], v0 = p[a + 3], u1 = p[b + 2], v1 = p[b + 3], u2 = p[d + 2], v2 = p[d + 3];
  const den = x0 * (y1 - y2) + x1 * (y2 - y0) + x2 * (y0 - y1);
  if (!den) return;
  const A = (u0 * (y1 - y2) + u1 * (y2 - y0) + u2 * (y0 - y1)) / den;
  const B = (v0 * (y1 - y2) + v1 * (y2 - y0) + v2 * (y0 - y1)) / den;
  const C = (u0 * (x2 - x1) + u1 * (x0 - x2) + u2 * (x1 - x0)) / den;
  const D = (v0 * (x2 - x1) + v1 * (x0 - x2) + v2 * (x1 - x0)) / den;
  const E = u0 - A * x0 - C * y0, F = v0 - B * x0 - D * y0;
  const cx = (u0 + u1 + u2) / 3, cy = (v0 + v1 + v2) / 3;
  const grow = (x, y) => { const dx = x - cx, dy = y - cy, l = Math.hypot(dx, dy) || 1; return [x + dx / l * 0.75, y + dy / l * 0.75]; };
  const [g0x, g0y] = grow(u0, v0), [g1x, g1y] = grow(u1, v1), [g2x, g2y] = grow(u2, v2);
  c.save();
  c.beginPath(); c.moveTo(g0x, g0y); c.lineTo(g1x, g1y); c.lineTo(g2x, g2y); c.closePath(); c.clip();
  c.transform(A, B, C, D, E, F);
  const sx = Math.max(0, Math.min(x0, x1, x2) - 2), sy = Math.max(0, Math.min(y0, y1, y2) - 2);
  const sw = Math.min(480, Math.max(x0, x1, x2) + 2) - sx, sh = Math.min(480, Math.max(y0, y1, y2) + 2) - sy;
  if (sw > 0 && sh > 0) c.drawImage(src, sx, sy, sw, sh, sx, sy, sw, sh);
  c.restore();
}

// ---- the face ----------------------------------------------------------------------
export function drawPuppet(c, engine, face, pal) {
  if (!face.image) return;
  const e = load(face.image);
  if (!e.ready) return;
  const P = engine.p, a = face.anchors || {};
  const look = screenLook(face);
  const base = baseCanvas(e, face, pal);
  c.drawImage(base, 0, 0);

  for (const [k, side] of [["L", -1], ["R", 1]]) {
    if (a["eye" + k]) drawEye(c, base, P, a, a["eye" + k], side, look, pal);
  }
  if (a.mouth) drawMouth(c, base, P, a);
  if (look === "vintage") drawVintage(c, engine.t);
}

function drawEye(c, base, P, a, [ex, ey], side, look, pal) {
  const ew = a.eyeW || 40, eh = ew * 0.5;
  const top = ey - eh / 2, bottom = ey + eh / 2;
  const open = clamp(side < 0 ? P.eyeOpenL.x : P.eyeOpenR.x, 0, 1.2);
  const closed = clamp(1 - open + P.squint.x * 0.3, 0, 1);
  const lid = closed * eh;                                   // how far the upper lid edge moves down
  const lift = clamp(P.cheek.x * 0.22 + P.squint.x * 0.18, 0, 0.45) * eh;   // lower lid rising
  const widen = Math.max(0, open - 1) * eh;                  // listening: eyes open a touch wider
  // The nose side of this eye: toward the other eye, or toward the middle if there's one eye.
  const other = a[side < 0 ? "eyeR" : "eyeL"];
  const inward = other ? Math.sign(other[0] - ex) || -side : -side;
  const browY = top - ew * 0.45;
  const browLift = P.browY.x * ew * 0.2, browTilt = P.browTilt.x * ew * 0.12;
  const browSkew = P.browSkew.x * ew * (side > 0 ? -0.14 : 0.04);
  const gx = P.lookX.x * ew * 0.1, gy = P.lookY.x * eh * 0.14;

  warp(c, base, [ex - ew * 0.95, ey - ew * 1.3, ex + ew * 0.95, ey + ew * 0.6], 10, 12, (x, y) => {
    const hx = bump((x - ex) / (ew * 0.62));
    let dy = 0, dx = 0;
    if (y < top) dy += (lid - widen) * hx * smooth(1 - (top - y) / (ew * 0.5));          // lid skin slides down
    else if (y <= bottom) dy += ((lid - widen) * (bottom - y) - lift * (y - top)) / eh * hx;   // eye squeezes shut
    else dy -= lift * hx * smooth(1 - (y - bottom) / (ew * 0.4));                         // cheek pushes up
    // Iris and pupil follow the gaze; fades out at the eye's rim.
    const r = Math.hypot((x - ex) / (ew * 0.5), (y - ey) / (eh * 0.55));
    const g = bump(r) * (1 - closed);
    dx += gx * g; dy += gy * g;
    // Brows: a band above the eye lifts, tilts (inner end down when angry) and skews.
    const bz = bump((y - browY) / (ew * 0.38)) * bump((x - ex) / (ew * 0.85));
    const inner = clamp(((x - ex) * inward) / (ew * 0.6), -1, 1);
    dy += (-browLift + browTilt * inner + browSkew) * bz;
    return [dx, dy];
  });

  // Lash line where the lids meet as the eye closes.
  if (closed > 0.5) {
    const y = top + lid - 1;
    c.save();
    c.globalAlpha = (closed - 0.5) * 1.4;
    c.strokeStyle = look === "phosphor" ? shade(pal.bg, 0.4) : "rgba(25,15,12,0.85)";
    c.lineWidth = Math.max(1.5, ew * 0.05);
    c.lineCap = "round";
    c.beginPath(); c.moveTo(ex - ew * 0.46, y - eh * 0.05); c.quadraticCurveTo(ex, y + eh * 0.22, ex + ew * 0.46, y - eh * 0.05); c.stroke();
    c.restore();
  }
}

function drawMouth(c, base, P, a) {
  const [mx, my] = a.mouth, mw = a.mouthW || 70;
  const open = clamp(P.mouthOpen.x, 0, 1.2);
  const drop = open * mw * 0.32;
  const wide = P.mouthWidth.x - 1, smile = P.smile.x, skew = P.mouthSkew.x;
  const corner = (s) => -smile * mw * 0.09 - skew * s * mw * 0.06;   // corner lift, s = -1 left / +1 right

  // Box rows line up with the mouth line (4 of 12 rows above it).
  warp(c, base, [mx - mw * 1.25, my - mw * 0.75, mx + mw * 1.25, my + mw * 1.5], 12, 12, (x, y) => {
    const u = (x - mx) / (mw * 0.5);                                  // -1 / +1 at the lip corners
    const jawX = bump((x - mx) / (mw * 1.15));
    const s = smooth(((y - my) / (mw * 0.12) + 1) / 2);               // 0 above the lips, 1 below
    const below = 1 - smooth((y - (my + mw * 0.6)) / (mw * 0.9));     // chin carries the full drop, neck stays
    const above = bump((my - y) / (mw * 0.75));
    let dy = drop * jawX * (-0.12 * above * (1 - s) + below * s);
    const lips = bump((y - my) / (mw * 0.42)) * bump((x - mx) / (mw * 1.1));
    const dx = (x - mx) * (wide * 0.55 + smile * 0.06) * lips;        // ee wider, oo narrower
    dy += (corner(Math.sign(u)) * Math.min(1, u * u)) * lips;
    return [dx, dy];
  });

  if (drop < 0.8) return;
  // Parting the lips stretches the photo's own lip line (already dark between real lips).
  // Deepen it with a soft, feathered shadow in a darker shade of the photo's lip color: no
  // drawn mouth, teeth or outline, so it never looks pasted on.
  const hw = mw * 0.36 * clamp(P.mouthWidth.x + smile * 0.06, 0.5, 1.5);
  const ly = my + corner(-1), ry = my + corner(1);
  const topY = my - drop * 0.04, botY = my + drop * 0.78;
  base.lip ||= lipTone(base, mx, my, mw);
  c.save();
  c.globalCompositeOperation = "multiply";
  c.globalAlpha = clamp(open * 0.95, 0, 0.8);
  c.filter = `blur(${(1.5 + drop * 0.3).toFixed(1)}px)`;
  c.beginPath();
  c.moveTo(mx - hw, ly);
  c.quadraticCurveTo(mx, 2 * topY - (ly + ry) / 2, mx + hw, ry);
  c.quadraticCurveTo(mx, 2 * botY - (ly + ry) / 2, mx - hw, ly);
  c.closePath();
  c.fillStyle = base.lip;
  c.fill();
  c.restore();
}

// A dark shade of the color right at the mouth line, sampled once per screen look.
function lipTone(base, mx, my, mw) {
  const w = Math.max(4, Math.round(mw * 0.3));
  const x = clamp(Math.round(mx - w / 2), 0, 480 - w), y = clamp(Math.round(my - 2), 0, 476);
  const d = base.getContext("2d").getImageData(x, y, w, 4).data;
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; }
  const n = d.length / 4, k = 0.3 / 255;
  return `rgb(${(r / n * k * 255) | 0},${(g / n * k * 255) | 0},${(b / n * k * 255) | 0})`;
}

// Old-TV flicker and a slow rolling bar.
function drawVintage(c, t) {
  c.save();
  c.globalAlpha = 0.04 + 0.03 * Math.sin(t * 61) * Math.sin(t * 17);
  c.fillStyle = "#000"; c.fillRect(0, 0, 480, 480);
  const y = ((t * 40) % 640) - 80;
  const g = c.createLinearGradient(0, y - 60, 0, y + 60);
  g.addColorStop(0, "rgba(255,240,210,0)"); g.addColorStop(0.5, "rgba(255,240,210,0.06)"); g.addColorStop(1, "rgba(255,240,210,0)");
  c.globalAlpha = 1; c.fillStyle = g; c.fillRect(0, y - 60, 480, 120);
  c.restore();
}

// A hex color scaled toward black (k < 1).
function shade(hex, k) {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) * k, g = ((n >> 8) & 255) * k, b = (n & 255) * k;
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}
