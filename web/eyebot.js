// A Facet's EyeBot: one with a microphone and speaker (firmware-eyebot/main/talk.c) that this Facet
// listens and speaks through. localStorage "facet.eyebot":
//   {"name": "ED-E", "url": "http://ed-e.local", "pin": "1234", "listen": true, "speak": "heard"}
//   listen   answer someone who calls this Facet by name near the EyeBot (or holds its talk button)
//   speak    "heard": only answers to them come out there; "always": everything it says; "never"
// firmware/main/remote.c does the same on a board, and calledBy is in firmware/main/text.c: keep them in step.

export const EYEBOT_KEY = "facet.eyebot";
export const SPEAK = ["heard", "always", "never"];
const RATE = 24000, AHEAD_S = 1.2, MAX_HEARD_S = 25;

export function eyebotSettings(store = localStorage) {
  let s = null;
  try { s = JSON.parse(store.getItem(EYEBOT_KEY) || "null"); } catch { /* none */ }
  return s?.url ? { name: String(s.name || "EyeBot"), url: String(s.url), pin: String(s.pin || ""), listen: !!s.listen,
    speak: SPEAK.includes(s.speak) ? s.speak : "heard" } : null;
}
// Changes some of it, or (null) stops using one. The PIN goes with its EyeBot.
export function setEyebot(change, store = localStorage) {
  const now = eyebotSettings(store);
  const same = now && (!change?.url || change.url === now.url || change.name === now.name);
  const next = change === null ? null : { ...(same ? now : {}), ...change };
  if (next?.url) store.setItem(EYEBOT_KEY, JSON.stringify(next)); else store.removeItem(EYEBOT_KEY);
  return eyebotSettings(store);
}

// ---- was that for me? -------------------------------------------------------------------------
const LEAD = new Set("hey hay hi ok okay yo hello so um uh oh well excuse me alright good morning afternoon evening".split(" "));
const TITLE = { mister: "mr", missus: "mrs", doctor: "dr" };
const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr", "the"]);
const plain = (w) => { const p = w.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, ""); return TITLE[p] || p; };
// As it sounds: "Viktor" and "Victor" are one, and so are "ED-E" and "Eddie".
const sound = (s) => s.replace(/[kq]/g, "c").replace(/ph/g, "f").replace(/(.)\1+/g, "$1").replace(/[iey]+$/, "i");
function near(a, b) {                       // the same, or one letter off in a long name
  if (sound(a) === sound(b)) return true;
  if (Math.min(a.length, b.length) < 7 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, off = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++off > 1) return false;
    if (a.length >= b.length) i++;
    if (b.length >= a.length) j++;
  }
  return off + (a.length - i) + (b.length - j) <= 1;
}

// "Hey Mr. House, what's the time?" -> "what's the time?", as is "What's the time, House?"; the name
// alone -> ""; anything not said to one of these names -> null.
export function calledBy(text, names) {
  const raw = String(text || "").trim().split(/\s+/).filter((w) => plain(w));
  const words = raw.map(plain);
  const ways = [];
  for (const n of names) {
    const w = String(n || "").split(/\s+/).map(plain).filter(Boolean);
    if (!w.length) continue;
    ways.push({ key: w.join(""), n: w.length });
    if (w.length > 1 && TITLES.has(w[0])) ways.push({ key: w.slice(1).join(""), n: w.length - 1, first: true });   // "House, …"
  }
  const at = (from, len, last) => from >= 0 && from + len <= words.length && ways.some((w) => !(last && w.first) && len <= w.n + 1 && near(words.slice(from, from + len).join(""), w.key));
  const most = Math.max(0, ...ways.map((w) => w.n)) + 1;
  for (let i = 0; i <= 3 && i < words.length; i++) {
    for (let len = most; len > 0; len--) if (at(i, len)) return raw.slice(i + len).join(" ").replace(/^[^\p{L}\p{N}]+/u, "");
    if (!LEAD.has(words[i])) break;
  }
  for (let len = Math.min(most, words.length - 1); len > 0; len--)      // at the end, set off by a comma: not "paint the house"
    if (/[,;:–-]$/.test(raw[words.length - len - 1]) && at(words.length - len, len, true)) return raw.slice(0, -len).join(" ").replace(/[\s,;:–-]+$/, "");
  return null;
}

// ---- the connection -----------------------------------------------------------------------------
export const audioUrl = (url) => { const u = new URL(url); return `ws://${u.hostname}:81/audio`; };

// onHeard({ pcm: Int16Array (24 kHz), button, main }): someone finished saying something there. main:
// it's this Facet the EyeBot answers for, when it's the EyeBot that was called.
// onStart(button): they began. onChange(): connected or not, may listen or not.
export class EyeBotLink {
  constructor({ name, onHeard, onStart = () => {}, onChange = () => {}, Socket = globalThis.WebSocket, now = () => performance.now() / 1000 }) {
    Object.assign(this, { name, onHeard, onStart, onChange, Socket, now });
    this.cfg = null; this.ws = null; this.state = "off"; this.why = "";
    this.queue = []; this.until = 0; this.wait = 2000;
  }

  get connected() { return this.state === "on"; }

  use(cfg) {
    if (JSON.stringify(cfg) === JSON.stringify(this.cfg)) return;
    this.cfg = cfg;
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = null;
    this.quiet();
    ws?.close();
    this.set("off");
    this.wait = 2000;
    if (cfg && (cfg.listen || cfg.speak === "always")) this.connect();
  }

  set(state, why = "") { if (state !== this.state || why !== this.why) { this.state = state; this.why = why; this.onChange(); } }

  connect() {
    let ws;
    try { ws = this.ws = new this.Socket(audioUrl(this.cfg.url)); } catch { this.set("away"); return; }
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      this.wait = 2000;
      ws.send(JSON.stringify({ name: this.name(), listen: this.cfg.listen, ...(this.cfg.pin ? { pin: this.cfg.pin } : {}) }));
    };
    ws.onmessage = (e) => { if (ws === this.ws) this.take(e.data); };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ws = null;
      this.heard = null;
      this.quiet();
      this.set("away");
      this.retry = setTimeout(() => this.connect(), this.wait);
      this.wait = Math.min(30000, this.wait * 2);
    };
  }

  take(data) {
    if (typeof data !== "string") {
      if (this.heard && this.heard.len < MAX_HEARD_S * RATE) { const p = new Int16Array(data); this.heard.parts.push(p); this.heard.len += p.length; }
      return;
    }
    let m;
    try { m = JSON.parse(data); } catch { return; }
    if (m.name) { this.room = m.room || ""; this.main = !!m.main; this.set("on", this.cfg.listen && !m.listen ? m.why || "off" : ""); return; }
    if (m.heard === "start") { this.heard = { parts: [], len: 0, button: !!m.button }; this.onStart(!!m.button); return; }
    const h = this.heard;
    if (m.heard) this.heard = null;
    if (m.heard !== "end" || !h || h.len < RATE * 0.3) return;
    const pcm = new Int16Array(h.len);
    let o = 0;
    for (const p of h.parts) { pcm.set(p, o); o += p.length; }
    this.onHeard({ pcm, button: h.button, main: this.main });
  }

  // Its voice, sent about as fast as it plays, so quiet() cuts it off at once.
  say(int16, rate = RATE) {
    if (!this.connected) return;
    this.queue.push(rate === RATE ? int16 : resampled(int16, rate));
    this.pump();
  }
  pump() {
    clearTimeout(this.timer);
    const t = this.now();
    if (this.until < t) this.until = t;
    while (this.queue.length && this.until - t < AHEAD_S && this.connected) {
      const part = this.queue[0].subarray(0, 4800);
      if (part.length === this.queue[0].length) this.queue.shift(); else this.queue[0] = this.queue[0].subarray(4800);
      this.ws.send(part.slice().buffer);
      this.until += part.length / RATE;
    }
    if (this.queue.length) { this.timer = setTimeout(() => this.pump(), 200); this.timer.unref?.(); }
  }
  quiet() {
    clearTimeout(this.timer);
    const some = this.queue.length || this.until > this.now();
    this.queue = []; this.until = 0;
    if (some && this.connected && this.ws) this.ws.send('{"hush":true}');
  }
}

function resampled(a, from) {
  const n = Math.floor(a.length * RATE / from), out = new Int16Array(n);
  for (let i = 0; i < n; i++) { const x = i * from / RATE, k = Math.floor(x), f = x - k; out[i] = a[k] + ((a[k + 1] ?? a[k]) - a[k]) * f; }
  return out;
}
