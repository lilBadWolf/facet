// The webcam: lets a persona look (the `look` tool: one frame, sent to a vision model) and
// lets its eyes follow you (the Tracker). Both are off until Settings turns them on, and the
// camera is on only while one of them needs it: with following off, a look opens it for about
// a second and closes it again.
//
// Following runs entirely in the browser, never on the model server: the built-in
// FaceDetector where the browser has one, else movement in a small grayscale frame.

// The tool the model gets when the camera may look. The picture goes back in the next round
// as a user message (brain.js), since a tool result can only be text.
export const LOOK_TOOL = {
  type: "function",
  function: {
    name: "look",
    description: "Look with your own eyes at what is in front of you right now. Use it whenever " +
      "the user asks what you see, who is there, whether you recognize them or everyone in the room, " +
      "what they are holding, wearing or showing you, how they look, or asks you to look at something.",
    parameters: { type: "object", properties: {} },
  },
};

// With more than one camera: the same tool, with a choice of camera by name. The first one is
// the camera facing the user (this computer's, normally), so it's the one to use unless the
// user names another. The list changes only when Settings does, so the model server's prompt
// cache keeps working turn after turn.
export function lookTool(names = []) {
  if (names.length < 2) return LOOK_TOOL;
  return {
    type: "function",
    function: {
      name: "look",
      description: `${LOOK_TOOL.function.description} You can see from ${names.length} places: ` +
        `${names.map((n) => `"${n}"`).join(", ")}. "${names[0]}" faces the user; use another ` +
        "when the user asks about that place.",
      parameters: {
        type: "object",
        properties: { camera: { type: "string", enum: names, description: `Where to look from (default "${names[0]}")` } },
      },
    },
  };
}

// Said alongside the picture, so the model knows what it is.
export const SEEN_TEXT = "(What you see right now, with your own eyes.)";
export const seenText = (name, many) => many && name ? `(What you see right now, from "${name}".)` : SEEN_TEXT;

// The cameras in Settings: this computer's (a deviceId, "" for the default one) and network
// cameras (a URL that answers with one JPEG, such as an ESP32 camera's /capture).
// Each: { id, name, kind: "local" | "url", deviceId?, url?, on }.
export function cleanCameras(list) {
  const seen = new Set(), out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || (c.kind !== "local" && c.kind !== "url") || (c.kind === "url" && !/^https?:\/\//i.test(c.url || ""))) continue;
    let name = String(c.name || "").replace(/["\n\r]/g, "").trim().slice(0, 40) || (c.kind === "url" ? "Network camera" : "This computer");
    for (let i = 2; seen.has(name.toLowerCase()); i++) name = `${name.replace(/ \d+$/, "")} ${i}`;
    seen.add(name.toLowerCase());
    out.push({ id: c.id || `cam-${Math.random().toString(36).slice(2, 8)}`, name, kind: c.kind,
      ...(c.kind === "local" ? { deviceId: c.deviceId || "" } : { url: c.url.trim() }), on: c.on !== false });
  }
  return out;
}
// The house's cameras from the tool server's camera_list lines: - "Kitchen", in the Kitchen: the stove
export function parseCameraList(text) {
  return String(text || "").split("\n").map((l) => l.match(/^- "([^"]+)"(?:, in the ([^:]+))?(?:: (.*))?$/))
    .filter(Boolean).map(([, name, room = "", about = ""]) => ({ name, room, about }));
}
export const DEFAULT_CAMERAS = [{ id: "this", name: "This computer", kind: "local", deviceId: "", on: true }];

export const VISION_RULES =
  "You can see: the look tool is your own eyes. When the user asks about anything you would need to see " +
  "(who is here, whether you recognize them, what they are holding, how they look), look first, then say what you actually see, briefly and " +
  "in character, as your own sight: never mention a camera, a picture, a photo or a tool. When you are told who " +
  "you see, use their name naturally. Never make up what you see.";

// Whether this device has a webcam a page can use. A Pi lists the raw ends of its ribbon camera (rp1-cfe
// and the like), which aren't: pieye has that one. No answer in time counts as none.
export async function webcamHere(media = globalThis.navigator?.mediaDevices, ms = 4000) {
  if (!media?.enumerateDevices) return false;
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r([]), ms); });
  try {
    const all = await Promise.race([media.enumerateDevices(), late]);
    return all.some((d) => d.kind === "videoinput" && !/rp1-cfe|pispbe|hevc-dec/i.test(d.label || ""));
  } catch { return false; } finally { clearTimeout(timer); }
}

export class Camera {
  constructor(deviceId = "") {
    this.deviceId = deviceId;   // "" = the default camera
    this.video = Object.assign(document.createElement("video"), { muted: true, playsInline: true });
    this.stream = null;
    this.opening = null;
    this.keep = false;          // the tracker holds it open
    this.busy = 0;              // snapshots in progress
  }

  get on() { return !!this.stream; }

  async open() {
    if (this.stream) return;
    this.opening ||= (async () => {
      // 1280 wide: at 640 someone across the room has too small a face to be recognized.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { ...(this.deviceId ? { deviceId: { exact: this.deviceId } } : { facingMode: "user" }),
                 width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      this.video.srcObject = stream;
      await this.video.play();
      this.stream = stream;
      this.openedAt = performance.now();
    })().finally(() => { this.opening = null; });
    return this.opening;
  }

  close() {
    if (this.keep || this.busy || !this.stream) return;
    for (const t of this.stream.getTracks()) t.stop();
    this.stream = null;
    this.video.srcObject = null;
  }

  // One frame as a JPEG data URL, its longer side at most maxSide.
  async snapshot({ maxSide = 768, quality = 0.8 } = {}) {
    this.busy++;
    try {
      await this.open();
      // A camera just switched on shows a dark, unfocused picture for a moment.
      const settle = 700 - (performance.now() - this.openedAt);
      if (settle > 0) await new Promise((r) => setTimeout(r, settle));
      const v = this.video, w = v.videoWidth, h = v.videoHeight;
      if (!w || !h) throw new Error("the camera gave no picture");
      const s = Math.min(1, maxSide / Math.max(w, h));
      const c = Object.assign(document.createElement("canvas"), { width: Math.round(w * s), height: Math.round(h * s) });
      c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
      return c.toDataURL("image/jpeg", quality);
    } finally {
      this.busy--;
      this.close();
    }
  }
}

// Where the face should look for a point in the camera's picture (0..1 from its top left), in
// the face's lookX/lookY units. The camera sees you mirrored: when you're on its left, you're
// on the face's right as you look at it, so the eyes go right (+x).
export function gazeFrom(cx, cy, range = { x: 0.6, y: 0.4 }) {
  const clamp = (v, r) => Math.max(-r, Math.min(r, v));
  return {
    x: clamp((0.5 - cx) * 2 * range.x, range.x),
    // The camera usually sits above the screen, so a face looking at the screen shows a
    // little below the picture's middle.
    y: clamp((cy - 0.45) * 2 * range.y, range.y),
  };
}

// Finds what's moving in small grayscale frames and returns where a head would be: the top
// of the moving shape, at its middle. A slowly adapting background means someone who sits
// still fades out after a few seconds (the tracker then holds their last place a while).
export class Motion {
  constructor(w, h, { threshold = 22, adapt = 0.06, minShare = 0.004, maxShare = 0.5 } = {}) {
    Object.assign(this, { w, h, threshold, adapt, minShare, maxShare });
    this.bg = null;
  }

  // luma: Uint8Array of w*h. Returns { x, y } (0..1) or null.
  feed(luma) {
    const { w, h } = this, n = w * h;
    if (!this.bg) { this.bg = Float32Array.from(luma); return null; }
    const rows = new Uint16Array(h), fg = new Uint8Array(n);
    let count = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.abs(luma[i] - this.bg[i]);
      this.bg[i] += (luma[i] - this.bg[i]) * this.adapt;
      if (d > this.threshold) { fg[i] = 1; rows[(i / w) | 0]++; count++; }
    }
    // Too little is noise; too much is the camera adjusting its exposure, or a light going on.
    if (count < n * this.minShare) return null;
    if (count > n * this.maxShare) { this.bg = Float32Array.from(luma); return null; }
    // The top: the first row with a few moving pixels (single ones are noise).
    const need = Math.max(2, Math.round(w * 0.03));
    let top = rows.findIndex((c) => c >= need);
    if (top < 0) return null;
    // The head: moving pixels from the top down a quarter of the picture.
    const bottom = Math.min(h, top + Math.round(h * 0.25));
    let sx = 0, m = 0;
    for (let y = top; y < bottom; y++) {
      for (let x = 0; x < w; x++) if (fg[y * w + x]) { sx += x; m++; }
    }
    if (!m) return null;
    return { x: (sx / m + 0.5) / w, y: (top + (bottom - top) * 0.4) / h };
  }
}

// Follows whoever is in front of the camera and calls onGaze({ x, y, hold }) with where the
// eyes should look and for how many seconds that holds, a few times a second.
// onFrame(moving), when given, hears every frame: whether anything moved (presence.js).
export class Tracker {
  constructor(camera, onGaze, { fps = 8, onFrame = null } = {}) {
    this.camera = camera;
    this.onGaze = onGaze;
    this.onFrame = onFrame;
    this.gaze = true;                // false: watch only (presence), the eyes don't follow
    this.period = 1000 / fps;
    this.running = false;
    this.smooth = null;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.camera.keep = true;
    try { await this.camera.open(); } catch (e) { this.stop(); throw e; }
    this.detector = await faceDetector();
    this.motion = new Motion(64, 48);
    this.small = Object.assign(document.createElement("canvas"), { width: 64, height: 48 });
    this.ctx = this.small.getContext("2d", { willReadFrequently: true });
    this.loop();
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    this.camera.keep = false;
    this.camera.close();
    this.smooth = null;
  }

  async loop() {
    if (!this.running) return;
    const started = performance.now();
    try { await this.step(); } catch (e) { console.warn("Face tracking:", e.message); }
    if (this.running) this.timer = setTimeout(() => this.loop(), Math.max(0, this.period - (performance.now() - started)));
  }

  async step() {
    const v = this.camera.video;
    if (v.readyState < 2 || !v.videoWidth) return;
    let at = null, hold = 1.5;
    // Movement in the small picture, every frame: presence needs it, and following without a
    // face detector goes by it.
    this.ctx.drawImage(v, 0, 0, 64, 48);
    const px = this.ctx.getImageData(0, 0, 64, 48).data, luma = new Uint8Array(64 * 48);
    for (let i = 0; i < luma.length; i++) luma[i] = (px[i * 4] * 77 + px[i * 4 + 1] * 150 + px[i * 4 + 2] * 29) >> 8;
    const moved = this.motion.feed(luma);
    this.onFrame?.(!!moved);
    if (!this.gaze) return;
    if (this.detector) {
      try {
        const [f] = await this.detector.detect(v);
        if (f) {
          const b = f.boundingBox;
          at = { x: (b.x + b.width / 2) / v.videoWidth, y: (b.y + b.height * 0.4) / v.videoHeight };
        }
      } catch { this.detector = null; }            // listed but not working here: use movement
    }
    if (!this.detector) {
      at = moved;
      hold = 5;                                    // keeps looking where you were when you sit still
    }
    if (!at) return;
    const g = gazeFrom(at.x, at.y);
    // Smooth out the jitter of single frames; the face's springs do the rest.
    this.smooth = this.smooth ? { x: this.smooth.x + (g.x - this.smooth.x) * 0.5, y: this.smooth.y + (g.y - this.smooth.y) * 0.5 } : g;
    this.onGaze({ ...this.smooth, hold });
  }
}

// The browser's own face detector (Shape Detection API), if it has a working one.
async function faceDetector() {
  if (!("FaceDetector" in globalThis)) return null;
  try {
    const d = new globalThis.FaceDetector({ fastMode: true, maxDetectedFaces: 1 });
    await d.detect(Object.assign(document.createElement("canvas"), { width: 8, height: 8 }));
    return d;
  } catch { return null; }
}
