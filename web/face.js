// Facet face engine (reference implementation).
//
// A face is a small set of continuous rig parameters (eye openness, look
// direction, brow tilt, mouth open/smile...). Expressions and states only set
// *targets*; every parameter chases its target through a damped spring, so all
// motion is fluid and interruptible. The firmware port (firmware/main/face_*)
// mirrors these parameters and rigs one-for-one. See docs/face-engine.md.

import { drawPuppet } from "./puppet.js";
import { CHARACTERS, drawToon } from "./toon.js";
import { GifFace } from "./gifs.js";

const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const rand = (a, b) => a + Math.random() * (b - a);

class Spring {
  constructor(value, stiffness = 170, damping = 0.72) {
    this.x = value; this.v = 0; this.target = value;
    this.k = stiffness; this.zeta = damping;
  }
  step(dt) {
    const c = 2 * Math.sqrt(this.k) * this.zeta;
    const a = this.k * (this.target - this.x) - c * this.v;
    this.v += a * dt;
    this.x += this.v * dt;
    return this.x;
  }
}

// Rig parameters: [initial, stiffness, damping]
const PARAMS = {
  eyeOpenL: [1, 900, 0.8], eyeOpenR: [1, 900, 0.8],
  lookX: [0, 260, 0.75], lookY: [0, 260, 0.75],
  pupil: [1, 120, 0.7],
  squint: [0, 160, 0.8], cheek: [0, 140, 0.8],
  browY: [0, 160, 0.65], browTilt: [0, 160, 0.7], browSkew: [0, 160, 0.7],
  mouthOpen: [0, 520, 0.55], smile: [0.1, 120, 0.7], mouthWidth: [1, 200, 0.7],
  mouthSkew: [0, 120, 0.7],
  tilt: [0, 40, 0.6], bob: [0, 60, 0.7],
  glow: [1, 60, 0.9], scale: [1, 90, 0.62],
};

// Expression = partial target set. Unlisted params return to neutral.
const NEUTRAL = { squint: 0, cheek: 0, browY: 0, browTilt: 0, browSkew: 0, smile: 0.1, mouthWidth: 1, mouthSkew: 0, pupil: 1, tilt: 0 };
export const EXPRESSIONS = {
  neutral: {},
  happy: { cheek: 0.55, smile: 0.9, browY: 0.25, mouthWidth: 1.1 },
  angry: { browTilt: 1, browY: -0.4, squint: 0.45, smile: -0.5, mouthWidth: 0.85, pupil: 0.75 },
  smug: { browSkew: 0.8, smile: 0.45, mouthSkew: 0.7, squint: 0.3, tilt: 0.06 },
  thinking: { browSkew: 0.5, smile: -0.05, mouthWidth: 0.6, mouthSkew: -0.4 },
  surprised: { browY: 0.9, pupil: 0.65, smile: 0, mouthWidth: 0.7 },
  sad: { browTilt: -0.9, browY: 0.15, smile: -0.6, squint: 0.15, tilt: -0.05 },
  wink: { smile: 0.6, mouthSkew: 0.4, cheek: 0.3 },
};

// Rig = persona-level geometry. All units are on a 480x480 canvas.
export const RIGS = {
  // Facet's own face: tall screen-panel eyes, slim brows, a simple mouth. The default.
  facet:     { eyeX: 86, eyeY: 212, eyeW: 76, eyeH: 104, eyeShape: 3.2, pupil: false, browW: 58, browThick: 7, browGap: 22,
               mouthY: 338, mouthW: 118, lips: false },
  executive: { eyeX: 92, eyeY: 205, eyeW: 92, eyeH: 66, eyeShape: 5, pupil: false, browW: 84, browThick: 10, browGap: 30,
               mouthY: 345, mouthW: 120, lips: false, mustache: true, hair: true },
  cowpoke:   { eyeX: 88, eyeY: 215, eyeW: 72, eyeH: 78, eyeShape: 2, pupil: true, browW: 60, browThick: 9, browGap: 34,
               mouthY: 340, mouthW: 170, lips: false, hat: true },
  starlet:   { eyeX: 90, eyeY: 210, eyeW: 96, eyeH: 58, eyeShape: 1.5, pupil: true, browW: 80, browThick: 5, browGap: 34,
               mouthY: 345, mouthW: 110, lips: true, lashes: true },
  // Any uploaded picture, animated as a cut-out puppet. Geometry lives in puppet.js.
  image:     { kind: "image", bloom: 0.15 },
  // Full-color cartoon characters (face.character picks one). Geometry lives in toon.js.
  toon:      { kind: "toon", bloom: 0.1 },
  // Animated GIFs, one per state and emotion (face.gifs). Playing lives in gifs.js.
  gif:       { kind: "gif", bloom: 0.08 },
  grinner:   { eyeX: 85, eyeY: 200, eyeW: 64, eyeH: 64, eyeShape: 2, pupil: false, browW: 0, browThick: 0, browGap: 0,
               mouthY: 330, mouthW: 230, lips: false, teeth: true },
};

const DEFAULT_PALETTE = { primary: "#7FE7FF", accent: "#FFFFFF", glow: "#1C8FB0", bg: "#000000" };

const FADE_OUT = 1.2, FADE_IN = 2.4;   // seconds: the fade between personas, down then up (as the board)

const ASLEEP_FPS = 12;

export class Face {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.layer = document.createElement("canvas");
    this.layer.width = this.layer.height = 480;
    this.lctx = this.layer.getContext("2d");
    this.p = {};
    for (const [k, [v, s, d]] of Object.entries(PARAMS)) this.p[k] = new Spring(v, s, d);
    this.state = "idle";          // idle | listening | thinking | speaking | offline | asleep
    this.expression = "neutral";
    this.exprUntil = 0;
    this.audioLevel = 0;          // 0..1, speech output envelope (lip-sync)
    this.audioBright = 0.5;       // 0..1, spectral brightness (ee vs oo)
    this.music = null;            // music on: the beat, 0..1 (it sways along while idle); null: none
    this.micLevel = 0;            // 0..1 while listening
    this.round = !!opts.round;
    this.setPersona({ face: { rig: "facet" } }, false);
    this.t = 0; this.nextBlink = 1.5; this.nextSaccade = 1; this.blinkPhase = -1;
    this.transition = null;       // {t, dir, snap, fade}: the change between personas
    this.switchFx = "swipe";      // how a persona change looks: "swipe" or "fade" (dim to dark and back)
    this.glitch = 0;
    this.scan = this.makeScanlines();
    this.last = performance.now();
    this.maxFps = 0;              // a cap while awake (0: the display's rate); asleep it's ASLEEP_FPS
    this.frame = this.frame.bind(this);
    // still: no animation loop; renderPose() draws exact poses (Studio's device export).
    this.still = !!opts.still;
    if (!this.still) requestAnimationFrame(this.frame);
  }

  // Snap every parameter to a pose and draw it once: an expression, how open the eyes are
  // (1 open, 0 closed) and the mouth (0 closed, 1 wide). No head tilt, bob, gaze or swipe, so
  // poses differ only where the face really changes.
  renderPose(expression, { eyes = 1, mouth = 0 } = {}) {
    const p = this.p, ex = { ...NEUTRAL, ...EXPRESSIONS[expression] };
    for (const [k, [v]] of Object.entries(PARAMS)) { p[k].x = p[k].target = v; p[k].v = 0; }
    for (const [k, v] of Object.entries(ex)) p[k].x = p[k].target = v;
    p.tilt.x = 0;
    const sq = 1 - p.squint.x * 0.45;
    p.eyeOpenL.x = eyes * sq;
    p.eyeOpenR.x = (expression === "wink" ? 0 : eyes) * sq;
    p.mouthOpen.x = mouth;
    this.expression = expression;
    this.state = "idle";
    this.audioLevel = mouth;
    this.t = 0; this.glitch = 0; this.transition = null;
    this.draw();
  }

  // ---- public API ---------------------------------------------------------
  // dir: +1 = next persona (old face exits left), -1 = previous (exits right).
  setPersona(persona, animate = true, dir = 1) {
    const face = persona.face || {};
    const next = {
      // A cartoon whose character isn't drawn any more falls back to Facet's face.
      rig: { ...((face.rig === "toon" && !(face.character in CHARACTERS) ? null : RIGS[face.rig]) || RIGS.facet),
             ...(face.rig_overrides || {}) },
      palette: { ...DEFAULT_PALETTE, ...(face.palette || {}) },
      scanlines: face.scanlines ?? 0.3,
      name: persona.name || "",
      id: persona.id,
      face,
    };
    const same = this.look && persona.id != null && persona.id === this.look.id;
    if (animate && this.look && !same && this.lastSrc) {
      // Freeze the outgoing face as it looks right now, then slide it away.
      const snap = document.createElement("canvas");
      snap.width = snap.height = 480;
      snap.getContext("2d").drawImage(this.lastSrc, 0, 0);
      this.transition = { t: 0, dir: dir < 0 ? -1 : 1, snap, fade: this.switchFx === "fade" };
    }
    this.look = next;
  }

  // Fade the face up out of the dark (only with the fade setting): on power up and on waking.
  reveal() {
    if (this.switchFx === "fade" && !this.still) this.transition = { t: FADE_OUT / (FADE_OUT + FADE_IN), fade: true, snap: null };
  }

  setExpression(name, holdSeconds = 4) {
    if (!(name in EXPRESSIONS)) return;
    this.expression = name;
    this.exprUntil = this.t + holdSeconds;
    if (name === "wink") this.winkUntil = this.t + 0.45;
    if (name === "surprised") this.p.scale.v += 0.6;   // little pop
  }

  // Someone to look at (camera.js follows them): the eyes rest there, with small glances
  // around it, for holdSeconds unless told again. x, y in lookX/lookY units.
  setAttention(x, y, holdSeconds = 1.5) {
    this.attention = { x, y, until: this.t + holdSeconds };
  }

  clearAttention() { this.attention = null; }

  setState(state) {
    if (state === this.state) return;
    if (this.state === "asleep") this.reveal();     // waking comes up out of the dark
    this.state = state;
    if (state === "listening") this.p.scale.v += 0.4;
    if (state === "thinking") this.thinkStart = this.t;
  }

  pulseGlitch(amount = 1) { this.glitch = Math.max(this.glitch, amount); }

  // ---- animation ----------------------------------------------------------
  frame(now) {
    requestAnimationFrame(this.frame);
    // Asleep, breathing and drifting z's are slow: a dozen frames a second look the same as sixty
    // and cost a fraction (a Pi's screen, a laptop's battery). A persona change still runs smooth.
    const cap = this.state === "asleep" && !this.transition ? ASLEEP_FPS : this.maxFps;
    if (cap && now - this.last < 1000 / cap - 2) return;
    const dt = Math.min(cap ? 0.25 : 0.05, (now - this.last) / 1000);
    this.last = now; this.t += dt;
    this.updateTargets(dt);
    // Springs in steps of 1/60 s at most: the stiff ones (eyelids, k 900) blow up past ~0.06 s
    // and stretch an image persona into streaks.
    const n = Math.ceil(dt * 60), h = dt / n;
    for (const s of Object.values(this.p)) for (let i = 0; i < n; i++) s.step(h);
    this.glitch = Math.max(0, this.glitch - dt * 2.5);
    if (this.transition) this.stepTransition(dt);
    this.draw();
  }

  updateTargets(dt) {
    const p = this.p, t = this.t;
    if (this.expression !== "neutral" && t > this.exprUntil && this.state !== "speaking") this.expression = "neutral";
    // "neutral" means the persona's resting mood (e.g. a cop who rests in a scowl).
    const rest = this.look.face?.rest;
    const ex = { ...NEUTRAL, ...EXPRESSIONS[this.expression === "neutral" && rest in EXPRESSIONS ? rest : this.expression] };
    for (const [k, v] of Object.entries(ex)) p[k].target = v;

    // Asleep: deep slumber (as on the board): eyes shut, no blinks or glances, a long slow
    // breath in (rise and swell) with the mouth falling open on it. The picture is dimmed too.
    if (this.state === "asleep") {
      const b = Math.sin(t * TAU / 5.5), inhale = (b + 1) / 2;
      p.browY.target = -0.25; p.browTilt.target = 0; p.smile.target = 0.05;
      p.eyeOpenL.target = p.eyeOpenR.target = 0;
      p.lookX.target = 0; p.lookY.target = 0.2;
      p.mouthOpen.target = 0.1 + 0.32 * inhale * inhale; p.mouthWidth.target = 0.7;
      p.bob.target = -b * 7; p.scale.target = 1 + 0.035 * inhale;
      p.glow.target = 0.6;
      this.blinkPhase = -1;
      return;
    }
    // State overlays
    let open = 1, lookRange = 0.35;
    if (this.state === "listening") {
      open = 1.12; p.browY.target += 0.3 + this.micLevel * 0.3; lookRange = 0.12;
      p.pupil.target *= 1.12;
    } else if (this.state === "thinking") {
      const ph = (t - (this.thinkStart || 0)) * 1.4;
      p.lookX.target = Math.sin(ph) * 0.5; p.lookY.target = -0.55;
      p.browSkew.target += 0.3; lookRange = 0;
    } else if (this.state === "speaking") {
      lookRange = 0.12;
    } else if (this.state === "looking") {
      // Taking a picture: eyes wide, holding still on you (or straight ahead).
      open = 1.15; p.pupil.target *= 1.15; p.browY.target += 0.35; lookRange = 0;
    } else if (this.state === "offline") {
      open = 0.35; p.smile.target = -0.1; p.glow.target = 0.35; lookRange = 0.1;
    }
    if (this.state !== "offline") p.glow.target = 1 + (this.state === "speaking" ? this.audioLevel * 0.35 : 0);

    // Lip-sync: mouth follows the speech envelope; brightness widens (ee) or rounds (oo).
    if (this.state === "speaking") {
      p.mouthOpen.target = clamp(this.audioLevel * 1.15, 0, 1);
      p.mouthWidth.target = ex.mouthWidth * lerp(0.82, 1.12, this.audioBright);
      p.bob.target = this.audioLevel * 4;
    } else {
      p.mouthOpen.target = this.expression === "surprised" ? 0.55 : 0;
      p.bob.target = Math.sin(t * TAU / 4.5) * 3;           // breathing
      if (this.music !== null && this.state === "idle") {    // nodding along, a slow sway from side to side
        p.bob.target += this.music * 9;
        p.tilt.target += Math.sin(t * TAU / 3.6) * 0.035;
        if (this.expression === "neutral") p.smile.target += 0.12;
      }
    }
    p.tilt.target += Math.sin(t * 0.37) * 0.015 + Math.sin(t * 0.13) * 0.01;

    // Someone in front of the camera: look at them, with tiny glances around that point.
    const att = this.attention && t < this.attention.until ? this.attention : null;
    if (att && (lookRange > 0 || this.state === "looking")) {
      if (t > this.nextSaccade || !this.jitter) {
        this.jitter = this.state === "looking" ? [0, 0] : [rand(-0.05, 0.05), rand(-0.03, 0.03)];
        this.nextSaccade = t + rand(0.6, 2.4);
      }
      p.lookX.target = att.x + this.jitter[0];
      p.lookY.target = att.y + this.jitter[1];
    // Saccades: quick small glances while idle.
    } else if (lookRange > 0 && t > this.nextSaccade) {
      p.lookX.target = rand(-lookRange, lookRange);
      p.lookY.target = rand(-lookRange * 0.6, lookRange * 0.6);
      this.nextSaccade = t + (Math.random() < 0.2 ? rand(0.15, 0.35) : rand(0.8, 3.2));
    } else if (lookRange === 0 && this.state !== "thinking") { p.lookX.target = 0; p.lookY.target = 0; }

    // Blinks (occasionally double).
    if (t > this.nextBlink && this.blinkPhase < 0) { this.blinkPhase = 0; }
    let blink = 1;
    if (this.blinkPhase >= 0) {
      this.blinkPhase += dt;
      if (this.blinkPhase < 0.07) blink = 0;
      else {
        this.blinkPhase = -1;
        this.nextBlink = t + (Math.random() < 0.15 ? 0.18 : rand(2.2, 6));
      }
    }
    const squintClose = 1 - p.squint.x * 0.45;
    p.eyeOpenL.target = open * blink * squintClose;
    p.eyeOpenR.target = open * blink * squintClose * (this.winkUntil > t ? 0 : 1);
    p.scale.target = 1;
  }

  stepTransition(dt) {
    // Swipe: the old face slides out one side while the new one slides in (0.45 s). Fade: the
    // old face dims to dark, then the new one comes up, at about the pace of the sleep breathing.
    this.transition.t += dt / (this.transition.fade ? FADE_OUT + FADE_IN : 0.45);
    if (this.transition.t >= 1) this.transition = null;
  }

  // Fade only: how dark the picture is (0 none, 1 black), and whether the old face still shows.
  fadeLevel() {
    const tr = this.transition, cut = FADE_OUT / (FADE_OUT + FADE_IN);
    if (!tr?.fade) return { dark: 0, old: false };
    const t = Math.min(1, tr.t);
    return t < cut ? { dark: easeInOut(t / cut), old: true } : { dark: 1 - easeInOut((t - cut) / (1 - cut)), old: false };
  }

  // ---- drawing ------------------------------------------------------------
  draw() {
    const { ctx, lctx, look } = this;
    const pal = look.palette, rig = look.rig, P = this.p;
    lctx.setTransform(1, 0, 0, 1, 0, 0);
    lctx.clearRect(0, 0, 480, 480);

    lctx.save();
    lctx.translate(240, 240 + P.bob.x);
    lctx.rotate(P.tilt.x);
    lctx.scale(P.scale.x, P.scale.x);
    lctx.translate(-240, -240);
    lctx.fillStyle = pal.primary; lctx.strokeStyle = pal.primary;
    lctx.lineCap = "round"; lctx.lineJoin = "round";

    if (rig.kind === "toon") {
      drawToon(lctx, this, look.face.character);
      lctx.restore();
      this.drawStateFx(lctx, pal);
      this.composite(look, pal, P);
      return;
    }

    if (rig.kind === "gif") {
      const pic = (this.gifFace ||= new GifFace()).picture(look.face, this.state, this.expression);
      if (pic) {
        const w = pic.displayWidth || pic.naturalWidth || pic.width, h = pic.displayHeight || pic.naturalHeight || pic.height;
        const k = Math.min(440 / w, 440 / h);
        lctx.drawImage(pic, 240 - (w * k) / 2, 240 - (h * k) / 2, w * k, h * k);
      }
      lctx.restore();
      this.drawStateFx(lctx, pal);
      this.composite(look, pal, P);
      return;
    }

    if (rig.kind === "image") {
      drawPuppet(lctx, this, look.face, pal);
      lctx.restore();
      this.drawStateFx(lctx, pal);
      this.composite(look, pal, P);
      return;
    }

    if (rig.hat) this.drawHat(lctx, pal);
    if (rig.hair) this.drawHair(lctx, pal);
    for (const side of [-1, 1]) this.drawEye(lctx, rig, pal, side);
    if (rig.browW) for (const side of [-1, 1]) this.drawBrow(lctx, rig, side);
    this.drawMouth(lctx, rig, pal);
    if (rig.mustache) this.drawMustache(lctx, rig, pal);
    if (rig.beauty_mark) { lctx.beginPath(); lctx.arc(240 + 78, rig.mouthY - 28, 4, 0, TAU); lctx.fill(); }
    lctx.restore();

    this.drawStateFx(lctx, pal);
    this.composite(look, pal, P);
  }

  composite(look, pal, P) {
    const { ctx } = this;
    const rig = look.rig;
    // Composite: background, bloom pass, sharp pass, scanlines, vignette.
    const W = this.canvas.width, H = this.canvas.height, s = Math.min(W, H) / 480;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = pal.bg; ctx.fillRect(0, 0, W, H);
    ctx.setTransform(s, 0, 0, s, (W - 480 * s) / 2, (H - 480 * s) / 2);

    // Swipe offsets, in 480-units: far enough that each face fully clears the canvas edge.
    let xIn = 0, xOut = 0;
    const tr = this.transition, fade = this.fadeLevel();
    if (tr && !tr.fade) {
      const e = easeInOut(Math.min(1, tr.t)), dist = (W / s + 480) / 2;
      xIn = tr.dir * (1 - e) * dist; xOut = -tr.dir * e * dist;
    }
    ctx.save();
    const src = look.face?.crt ? this.phosphor(pal) : this.layer;
    this.lastSrc = src;
    if (fade.old && tr.snap) {
      // Still going down: the frozen old face, then the darkness over everything below.
      ctx.globalAlpha = 0.5; ctx.filter = "blur(4px)"; ctx.drawImage(tr.snap, 0, 0);
      ctx.globalAlpha = 1; ctx.filter = "none"; ctx.drawImage(tr.snap, 0, 0);
    } else if (tr && !tr.fade) {
      ctx.save(); ctx.translate(xOut, 0);
      ctx.globalAlpha = 0.5; ctx.filter = "blur(4px)"; ctx.drawImage(tr.snap, 0, 0);   // keep its glow
      ctx.globalAlpha = 1; ctx.filter = "none"; ctx.drawImage(tr.snap, 0, 0);
      ctx.restore();
    }
    if (!fade.old || !tr.snap) {
    ctx.translate(xIn, 0);
    const glow = clamp(P.glow.x, 0, 1.5);
    ctx.globalAlpha = 0.85 * glow * (rig.bloom ?? 1);
    ctx.filter = "blur(14px)"; ctx.drawImage(src, 0, 0);
    ctx.filter = "blur(4px)"; ctx.drawImage(src, 0, 0);
    ctx.filter = "none"; ctx.globalAlpha = Math.min(1, 0.55 + glow * 0.45);
    if (this.glitch > 0.02) {
      const o = this.glitch * 6;
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = 0.5; ctx.drawImage(src, -o, 0); ctx.drawImage(src, o, 0);
      ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
    }
    ctx.drawImage(src, 0, 0);
    }
    ctx.restore();

    // Screen-space CRT overlays span the whole canvas (so kiosk/fullscreen mode looks
    // like the entire monitor is the tube, not just the 480x480 face square).
    const ox = (W - 480 * s) / 2, oy = (H - 480 * s) / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    // Asleep the face draws at a low rate (ASLEEP_FPS): moving overlays would step visibly, so
    // the scanlines hold still and the rolling band and flicker rest.
    const calm = this.state === "asleep" && !this.transition;
    this.scanPat ||= ctx.createPattern(this.scan, "repeat");
    this.scanPat.setTransform(new DOMMatrix().translate(0, oy + (calm ? 0 : (this.t * 18) % 4) * s).scale(s));
    ctx.globalAlpha = look.scanlines; ctx.fillStyle = this.scanPat; ctx.fillRect(0, 0, W, H);
    // slow rolling refresh band
    if (!calm) {
    const bandY = oy + (((this.t * 60) % 640) - 80) * s, bh = 50 * s;
    const band = ctx.createLinearGradient(0, bandY - bh, 0, bandY + bh);
    band.addColorStop(0, "rgba(255,255,255,0)"); band.addColorStop(0.5, "rgba(255,255,255,0.05)"); band.addColorStop(1, "rgba(255,255,255,0)");
    ctx.globalAlpha = 1; ctx.fillStyle = band; ctx.fillRect(0, bandY - bh, W, bh * 2);
    }
    ctx.globalAlpha = 1;
    // phosphor flicker
    ctx.fillStyle = `rgba(0,0,0,${this.still || calm ? 0.045 : 0.03 + Math.random() * 0.03})`; ctx.fillRect(0, 0, W, H);
    const outer = this.round ? 245 * s : Math.max(340 * s, Math.hypot(W, H) * 0.55);
    const vg = ctx.createRadialGradient(W / 2, H / 2, 150 * s, W / 2, H / 2, outer);
    vg.addColorStop(0, "rgba(0,0,0,0)"); vg.addColorStop(1, "rgba(0,0,0,0.75)");
    ctx.fillStyle = vg; ctx.fillRect(0, 0, W, H);
    // Dimmed, and the light breathes with the face: as dim as before at the top of each breath,
    // darker as it breathes out (as the board's screen does).
    if (this.state === "asleep") {
      const inhale = (Math.sin(this.t * TAU / 5.5) + 1) / 2;
      ctx.fillStyle = `rgba(0,0,0,${(0.55 + 0.25 * (1 - inhale)).toFixed(3)})`; ctx.fillRect(0, 0, W, H);
    }
    if (fade.dark > 0.001) { ctx.fillStyle = `rgba(0,0,0,${fade.dark.toFixed(3)})`; ctx.fillRect(0, 0, W, H); }
  }

  // Monochrome phosphor version of the face layer (any persona can opt in with face.crt).
  phosphor(pal) {
    if (!this.tint) { this.tint = document.createElement("canvas"); this.tint.width = this.tint.height = 480; }
    const t = this.tint.getContext("2d");
    t.globalCompositeOperation = "source-over";
    t.clearRect(0, 0, 480, 480);
    t.filter = "grayscale(1) contrast(1.15) brightness(1.45)";
    t.drawImage(this.layer, 0, 0);
    t.filter = "none";
    t.globalCompositeOperation = "multiply"; t.fillStyle = pal.primary; t.fillRect(0, 0, 480, 480);
    t.globalCompositeOperation = "destination-in"; t.drawImage(this.layer, 0, 0);   // keep transparency
    t.globalCompositeOperation = "source-over";
    return this.tint;
  }

  eyePath(c, cx, cy, w, h, open, shape, side) {
    // Superellipse eye with independent upper lid (tilt) and lower lid (cheek raise).
    const P = this.p, N = 28, hw = w / 2, hh = h / 2;
    const lidTilt = P.browTilt.x * 0.35 * side;   // angry: inner corners down
    const cheek = P.cheek.x;
    const top = [], bot = [];
    for (let i = 0; i <= N; i++) {
      const u = -1 + (2 * i) / N;
      const f = Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u), shape)), 1 / shape);
      const x = cx + u * hw;
      let yt = cy - hh * open * f + lidTilt * hh * (u * side < 0 ? -u * side : 0) * open;
      let yb = cy + hh * open * f - cheek * hh * 1.25 * f;
      if (yb < yt) yb = yt;
      top.push([x, yt]); bot.push([x, yb]);
    }
    c.beginPath();
    c.moveTo(...top[0]);
    for (const pt of top) c.lineTo(...pt);
    for (let i = bot.length - 1; i >= 0; i--) c.lineTo(...bot[i]);
    c.closePath();
  }

  drawEye(c, rig, pal, side) {
    const P = this.p;
    const open = clamp(side < 0 ? P.eyeOpenL.x : P.eyeOpenR.x, 0, 1.25);
    const cx = 240 + side * rig.eyeX + P.lookX.x * 10, cy = rig.eyeY + P.lookY.x * 8;
    if (open < 0.08) {           // closed: a soft line, curved by cheek/smile
      c.lineWidth = 6;
      c.beginPath();
      c.moveTo(cx - rig.eyeW / 2, cy);
      c.quadraticCurveTo(cx, cy - 10 * (P.cheek.x * 2 - 0.3), cx + rig.eyeW / 2, cy);
      c.stroke();
      return;
    }
    this.eyePath(c, cx, cy, rig.eyeW, rig.eyeH, open, rig.eyeShape, side);
    c.fill();
    if (rig.pupil) {
      c.save(); c.clip();
      const r = rig.eyeH * 0.32 * P.pupil.x;
      const px = cx + P.lookX.x * rig.eyeW * 0.28, py = cy + P.lookY.x * rig.eyeH * 0.25;
      c.fillStyle = pal.bg; c.beginPath(); c.arc(px, py, r, 0, TAU); c.fill();
      c.fillStyle = pal.accent; c.beginPath(); c.arc(px - r * 0.35, py - r * 0.4, r * 0.28, 0, TAU); c.fill();
      c.restore();
    } else {
      // Screen-style eye: inner cut lines give the "display panel" look.
      c.save(); c.clip();
      c.fillStyle = pal.bg; c.globalAlpha = 0.35;
      for (let y = cy - rig.eyeH; y < cy + rig.eyeH; y += 9) c.fillRect(cx - rig.eyeW, y, rig.eyeW * 2, 3);
      c.restore();
    }
    if (rig.lashes) {
      c.lineWidth = 4;
      const ox = cx + side * rig.eyeW * 0.5, oy = cy - rig.eyeH * 0.18 * open;
      for (let i = 0; i < 3; i++) {
        c.beginPath();
        c.moveTo(ox - side * i * 9, oy - i * 3);
        c.lineTo(ox + side * (10 - i * 2), oy - 14 - i * 5);
        c.stroke();
      }
    }
  }

  drawBrow(c, rig, side) {
    const P = this.p;
    const cx = 240 + side * rig.eyeX + P.lookX.x * 6;
    const y = rig.eyeY - rig.eyeH / 2 - rig.browGap - P.browY.x * 18 + (side > 0 ? -P.browSkew.x * 14 : P.browSkew.x * 4);
    const tilt = P.browTilt.x * 14;              // inner end down when angry
    const hw = rig.browW / 2;
    c.lineWidth = rig.browThick;
    c.beginPath();
    c.moveTo(cx - side * hw, y + (side > 0 ? tilt : -tilt) * -side * side);
    c.quadraticCurveTo(cx, y - 6, cx + side * hw, y);
    // inner end is toward the center: x = cx - side*hw
    c.stroke();
  }

  mouthGeom(rig) {
    const P = this.p;
    const w = rig.mouthW * P.mouthWidth.x, cy = rig.mouthY;
    const smile = P.smile.x, skew = P.mouthSkew.x, open = clamp(P.mouthOpen.x, 0, 1.2);
    const lx = 240 - w / 2, rx = 240 + w / 2;
    const ly = cy - smile * 22 + skew * 10, ry = cy - smile * 22 - skew * 14;
    const upper = cy + smile * 10 - open * 6;
    const lower = cy + smile * 26 + open * (rig.teeth ? 70 : 55);
    return { lx, rx, ly, ry, upper, lower, open, cy, w };
  }

  drawMouth(c, rig, pal) {
    const g = this.mouthGeom(rig);
    c.lineWidth = rig.lips ? 5 : 8;
    if (g.open < 0.06 && !rig.teeth) {
      c.beginPath(); c.moveTo(g.lx, g.ly);
      c.quadraticCurveTo(240, g.upper + (g.lower - g.upper) * 0.5, g.rx, g.ry);
      c.stroke();
      if (rig.lips) this.drawLips(c, g, pal, true);
      return;
    }
    c.beginPath();
    c.moveTo(g.lx, g.ly);
    c.quadraticCurveTo(240, g.upper, g.rx, g.ry);
    c.quadraticCurveTo(240, Math.max(g.lower, g.upper + 8), g.lx, g.ly);
    c.closePath();
    c.save();
    c.fillStyle = pal.bg; c.fill(); c.stroke();
    if (rig.teeth) {
      c.clip();
      c.fillStyle = pal.primary; c.globalAlpha = 0.9;
      c.fillRect(g.lx, g.upper - 20, g.w, 18 + g.open * 6);
      c.globalAlpha = 1; c.fillStyle = pal.bg;
      for (let x = g.lx + g.w / 8; x < g.rx; x += g.w / 8) c.fillRect(x - 1.5, g.upper - 20, 3, 18 + g.open * 6);
    }
    c.restore();
    if (rig.lips) this.drawLips(c, g, pal, false);
  }

  drawLips(c, g, pal, closed) {
    c.save();
    c.fillStyle = pal.primary;
    c.globalAlpha = 0.9;
    const bow = 7;
    c.beginPath();                               // upper lip with cupid's bow
    c.moveTo(g.lx, g.ly);
    c.quadraticCurveTo(240 - g.w * 0.25, g.upper - 18, 240 - 6, g.upper - 14);
    c.lineTo(240, g.upper - 14 + bow);
    c.lineTo(240 + 6, g.upper - 14);
    c.quadraticCurveTo(240 + g.w * 0.25, g.upper - 18, g.rx, g.ry);
    c.quadraticCurveTo(240, g.upper + (closed ? 4 : 0), g.lx, g.ly);
    c.fill();
    const lo = closed ? g.upper + (g.lower - g.upper) * 0.5 : g.lower;
    c.beginPath();                               // lower lip
    c.moveTo(g.lx, g.ly);
    c.quadraticCurveTo(240, lo + 2, g.rx, g.ry);
    c.quadraticCurveTo(240, lo + 22, g.lx, g.ly);
    c.fill();
    c.restore();
  }

  drawMustache(c, rig, pal) {
    const g = this.mouthGeom(rig), y = g.upper - 26 - g.open * 4, P = this.p;
    c.save(); c.lineWidth = 14;
    for (const side of [-1, 1]) {
      c.beginPath();
      c.moveTo(240 + side * 4, y);
      c.quadraticCurveTo(240 + side * 42, y - 8, 240 + side * 70, y + 10 - P.smile.x * 12);
      c.stroke();
    }
    c.restore();
  }

  drawHair(c, pal) {
    c.save(); c.lineWidth = 7; c.globalAlpha = 0.85;
    for (let i = 0; i < 4; i++) {
      c.beginPath();
      c.moveTo(120 + i * 6, 120 - i * 10);
      c.quadraticCurveTo(240, 50 - i * 12, 370 - i * 14, 110 - i * 8);
      c.stroke();
    }
    c.restore();
  }

  drawHat(c, pal) {
    c.save(); c.lineWidth = 8;
    c.translate(0, -34);                         // keep the brim clear of the brows
    c.beginPath();                               // brim
    c.moveTo(70, 125); c.quadraticCurveTo(240, 165, 410, 125); c.stroke();
    c.beginPath();                               // crown with pinch
    c.moveTo(150, 132); c.quadraticCurveTo(150, 40, 205, 48);
    c.quadraticCurveTo(240, 66, 275, 48); c.quadraticCurveTo(330, 40, 330, 132);
    c.stroke();
    c.restore();
  }

  // Where the mouth is on screen (480 space), for sleep's z's: a picture's mouth anchor, a
  // cartoon's mouth point, else the drawn face's mouth line; moved with the breathing bob.
  mouthPoint() {
    const look = this.look, P = this.p;
    const at = look.rig.kind === "image" ? look.face?.anchors?.mouth
      : look.rig.kind === "toon" ? CHARACTERS[look.face?.character]?.mouth
      : [240, look.rig.mouthY || 340];
    const [x, y] = at || [240, 340];
    return [240 + (x - 240) * P.scale.x, 240 + P.bob.x + (y - 240) * P.scale.x];
  }

  drawStateFx(c, pal) {
    const t = this.t;
    c.save(); c.strokeStyle = pal.primary; c.fillStyle = pal.primary;
    if (this.state === "listening") {
      const r = 222 + this.micLevel * 10;
      c.lineWidth = 3 + this.micLevel * 6; c.globalAlpha = 0.5 + this.micLevel * 0.5;
      for (let i = 0; i < 4; i++) {
        const a = t * 0.8 + i * TAU / 4;
        c.beginPath(); c.arc(240, 240, r, a, a + 0.9 + this.micLevel * 0.5); c.stroke();
      }
    } else if (this.state === "thinking") {
      for (let i = 0; i < 3; i++) {
        const a = t * 3 + i * 0.5;
        c.globalAlpha = 0.4 + 0.6 * Math.max(0, Math.sin(a));
        c.beginPath(); c.arc(215 + i * 25, 440, 6, 0, TAU); c.fill();
      }
    } else if (this.state === "asleep") {
      // z's out of the mouth, one per breath and a half, drifting up and out, growing and fading.
      // In the accent color with a dark edge, so they show over any face (a primary can match it).
      const [mx, my] = this.mouthPoint();
      c.textAlign = "center"; c.lineJoin = "round";
      c.fillStyle = pal.accent || "#FFFFFF"; c.strokeStyle = "rgba(0,0,0,0.7)";
      for (let i = 0; i < 3; i++) {
        const ph = (t / (5.5 * 1.5) + i / 3) % 1, x = mx + 18 + ph * 110 + 8 * Math.sin(t * 1.3 + i), y = my - 6 - ph * 170;
        c.globalAlpha = Math.min(1, ph * 5) * (1 - ph);
        c.font = `700 ${Math.round(16 + ph * 30)}px ui-sans-serif, system-ui, sans-serif`;
        c.lineWidth = 3 + ph * 2; c.strokeText("z", x, y); c.fillText("z", x, y);
      }
    } else if (this.state === "offline") {
      c.globalAlpha = 0.5 + 0.5 * Math.sin(t * 3);
      c.font = "600 18px ui-monospace, monospace"; c.textAlign = "center";
      c.fillText("NO SIGNAL", 240, 450);
    }
    c.restore();
  }

  makeScanlines() {
    const s = document.createElement("canvas");
    s.width = 480; s.height = 488;
    const c = s.getContext("2d");
    c.fillStyle = "rgba(0,0,0,0.55)";
    for (let y = 0; y < 488; y += 4) c.fillRect(0, y, 480, 2);
    return s;
  }
}

function easeInOut(x) { return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2; }
