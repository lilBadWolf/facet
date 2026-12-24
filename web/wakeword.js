// "Hey Viktor": hands the microphone to a listener on this same computer (piFacet's wakeword
// service, 127.0.0.1:8292), which answers with the persona it heard called. The sound goes nowhere
// else. Its settings (localStorage "facet.wake") are set on the Pi's dashboard:
//   {"enabled": true, "asleep": true}   asleep: a name wakes the face too, so the mic stays on

export const WAKE_KEY = "facet.wake";
const URL_ = "ws://127.0.0.1:8292/listen";
const RATE = 16000, CHUNK = 1600;            // 100 ms at a time
const RETRY_MS = 3000, MAX_BACKLOG = 64000;  // a listener that falls 2 s behind misses some, not the page

export function wakeSettings(store = localStorage) {
  let s = {};
  try { s = JSON.parse(store.getItem(WAKE_KEY) || "{}") || {}; } catch { /* off */ }
  return { enabled: s.enabled === true, asleep: s.asleep !== false };
}

// Whether the persona is saying the name itself ("Viktor here"): not a call.
export function saysName(said, phrase) {
  const plain = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return !!phrase && ` ${plain(said)} `.includes(` ${plain(phrase)} `);
}

// "Hey Mr. House, what's the time?" -> "what's the time?"; "" when there's only the name. The
// recording may begin part way through it ("tor, what's the time?"). names: ways it's written.
const HEY = new Set(["hey", "hay", "hi", "oc", "ocay"]);
const NOTHING = /^(yeah|uh|um|hm+|oh|ah|you|mm+)?[^a-z0-9]*$/i;     // what a noise is often written as
export function afterName(text, names) {
  const plain = (s) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "").replace(/k/g, "c");   // Viktor, Victor
  const ways = names.map((n) => String(n || "").split(/[\s,]+/).map(plain).filter(Boolean)).filter((w) => w.length);
  const parts = new Set(ways.flat()), ends = new Set(ways.map((w) => w.at(-1)));
  const tail = (w) => w.length > 1 && [...ends].some((e) => e !== w && e.endsWith(w));
  let rest = String(text || "").trim(), first = true;
  for (let m; (m = /^\S+\s*/.exec(rest)); first = false) {
    const w = plain(m[0]);
    if (w && !HEY.has(w) && !parts.has(w) && !(first && tail(w))) break;
    rest = rest.slice(m[0].length);
    if (ends.has(w) || (first && tail(w))) break;
  }
  return NOTHING.test(rest) ? "" : rest;
}

// Microphone blocks at the browser's rate -> 16 kHz int16 in CHUNK pieces, each sample the average
// of the ones it covers.
export class Resampler {
  constructor(from) { this.step = from / RATE; this.sum = 0; this.n = 0; this.at = 0; this.out = new Int16Array(CHUNK); this.len = 0; }
  push(block, emit) {
    for (const v of block) {
      this.sum += v; this.n++; this.at++;
      if (this.at < this.step) continue;
      this.at -= this.step;
      this.out[this.len++] = Math.max(-1, Math.min(1, this.sum / this.n)) * 32767;
      this.sum = this.n = 0;
      if (this.len === CHUNK) { emit(this.out); this.out = new Int16Array(CHUNK); this.len = 0; }
    }
  }
}

export class WakeWord {
  constructor(audio, onWake) { this.audio = audio; this.onWake = onWake; this.on = false; this.ws = null; }

  start() {
    if (this.on) return;
    this.on = true;
    this.resampler = null;
    this.audio.tap = (block) => {
      this.resampler ||= new Resampler(this.audio.ctx.sampleRate);
      this.resampler.push(block, (pcm) => {
        if (this.ws?.readyState === 1 && this.ws.bufferedAmount < MAX_BACKLOG) this.ws.send(pcm.buffer);
      });
    };
    this.connect();
  }

  stop() {
    this.on = false;
    this.audio.tap = null;
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  connect() {
    const ws = (this.ws = new WebSocket(URL_));
    ws.onmessage = (e) => {
      let m = {};
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === "wake" && this.on) this.onWake(m.id, m.phrase);
    };
    ws.onclose = () => { if (this.on && this.ws === ws) this.retry = setTimeout(() => this.connect(), RETRY_MS); };
  }
}
