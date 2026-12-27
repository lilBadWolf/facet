// Speech played while it's still being made. The model server sends a WAV as it goes ("stream": true;
// omlx streams WAV only): on the M5 Air the sound of a long sentence starts after ~0.4 s that way, not
// ~3.7 s. A server that doesn't is asked for the whole sentence, as before (brain.js synth).
// firmware/main/brain.c follows the same rules (keep in step).

export const RATE = 24000;
const START = 0.35;                    // seconds of sound to have before it starts
const PER_LETTER = 0.065;              // seconds of speech a letter takes, about (at normal speed)

// The 16-bit mono samples in a WAV that arrives in pieces of any size. feed(bytes) -> Int16Array.
export class WavFeed {
  constructor() { this.held = new Uint8Array(0); this.rate = 0; this.bad = false; }
  feed(bytes) {
    let b = bytes;
    if (this.held.length) { b = new Uint8Array(this.held.length + bytes.length); b.set(this.held); b.set(bytes, this.held.length); }
    this.held = new Uint8Array(0);
    if (!this.rate && !this.bad) {
      const at = this.header(b);
      if (at < 0) { this.held = b.slice(); return new Int16Array(0); }
      b = b.subarray(at);
    }
    if (this.bad) return new Int16Array(0);
    const n = b.length >> 1;
    if (b.length & 1) this.held = b.slice(n * 2);
    return new Int16Array(b.slice(0, n * 2).buffer);
  }
  // Where the sound begins, or -1 while the header isn't all here.
  header(b) {
    const tag = (i) => String.fromCharCode(...b.subarray(i, i + 4)), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (b.length < 12) return -1;
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") { this.bad = true; return 0; }
    let rate = 0;
    for (let i = 12; i + 8 <= b.length;) {
      const size = v.getUint32(i + 4, true);
      if (tag(i) === "data") { if (rate) this.rate = rate; else this.bad = true; return i + 8; }
      if (tag(i) === "fmt ") {
        if (i + 24 > b.length) return -1;
        if (v.getUint16(i + 8, true) !== 1 || v.getUint16(i + 10, true) !== 1 || v.getUint16(i + 22, true) !== 16) { this.bad = true; return 0; }
        rate = v.getUint32(i + 12, true);
      }
      i += 8 + size + (size & 1);
    }
    return -1;
  }
}

// Enough to start playing without running dry? have: seconds of sound here; first: how much of it came
// at once at the start; took: seconds since then; letters: of the whole line. When it's made faster than
// it's said, START will do; slower (a busy Mac), it waits until the rest arrives in time.
export function enough({ have, first, took, letters, speed = 1 }) {
  if (have < START) return false;
  const more = have - first;
  if (more <= 0 || took <= 0) return have >= START * 2;       // one piece so far: its pace isn't known yet
  const rate = (more / took) * 0.9;                           // a little less, to be safe
  const left = Math.max(0, letters * PER_LETTER / speed - have);
  return rate >= 1 || have >= left * (1 / rate - 1);
}

// A line on its way: read() resolves to the next samples, null at the end. It starts giving them once
// there's enough. finished: when all of it has arrived (or it broke off).
export class LiveSpeech {
  constructor(reader, feed, { letters, speed = 1, firstBytes, now = () => performance.now() }) {
    this.queue = []; this.waiting = null; this.over = false; this.error = null;
    this.all = [];                       // everything, for the speech cache
    this.finished = this.pump(reader, feed, letters, speed, firstBytes, now);
    this.finished.catch(() => {});
  }
  async pump(reader, feed, letters, speed, firstBytes, now) {
    let held = [], have = 0, first = 0, t0 = 0, going = false;
    const give = () => { if (held.length) { this.queue.push(join(held)); held = []; this.wake(); } };
    const take = (pcm) => {
      if (!pcm.length) return;
      this.all.push(pcm); held.push(pcm); have += pcm.length / feed.rate;
      if (!t0) { t0 = now(); first = have; }
      if (!going) going = enough({ have, first, took: (now() - t0) / 1000, letters, speed });
      // Going: in pieces of a tenth of a second or more, not hundreds of tiny ones.
      if (going && held.reduce((n, p) => n + p.length, 0) >= feed.rate / 10) give();
    };
    try {
      if (firstBytes) take(firstBytes);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        take(feed.feed(value));
      }
    } catch (e) {
      if (e.name === "AbortError" || !this.all.length) this.error = e;    // cut off part way: what came is said
      else console.warn("Speech broke off:", e.message);
      if (this.error) { this.over = true; this.wake(); throw e; }
    }
    give();
    this.over = true;
    this.wake();
  }
  wake() { this.waiting?.(); this.waiting = null; }
  async read() {
    while (!this.queue.length && !this.over) await new Promise((r) => { this.waiting = r; });
    if (this.queue.length) return this.queue.shift();
    if (this.error) throw this.error;
    return null;
  }
  whole() { return join(this.all); }
}

export function join(parts) {
  if (parts.length === 1) return parts[0];
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
