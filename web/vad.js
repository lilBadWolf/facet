// Voice activity detection for "listen for the answer": after a reply that ends in a question,
// the face listens without the button, waits for you to start talking, and stops once you've
// gone quiet. firmware/common/vad.c is the same logic in C (keep the two in step).
//
// Feed it one 20 ms frame's loudness (dBFS) at a time. It learns the room's noise floor
// while it waits, so it works with quiet and noisy rooms and any mic gain:
//   speech   = louder than the floor by START_DB, for START_MS in a row
//   silence  = back within END_DB of the floor, for silenceMs in a row
// feed() returns null, "start" (you began talking), "end" (you stopped) or "timeout" (you
// never started within waitMs).
// floor: the room's noise, when it's known already (after a wake word): you may be talking from the
// first frame, so there's no calibrating. drop: with music on, quiet also means this many dB below
// your own voice. Only the web face does these two.

export const FRAME_MS = 20;
const CALIBRATE_MS = 160;   // the first frames only teach the floor (the speaker's tail fades)
const START_DB = 12, END_DB = 6, START_MS = 120, MIN_DB = -62;

export class Vad {
  constructor({ waitMs = 5000, silenceMs = 800, maxMs = 20000, floor = null, drop = Infinity } = {}) {
    Object.assign(this, { waitMs, silenceMs, maxMs });
    this.t = 0;            // ms since listening began
    this.floor = floor;
    this.drop = drop;
    this.voice = -Infinity;   // how loud you are: up at once, down slowly
    this.calibrate = floor === null ? CALIBRATE_MS : 0;
    this.loud = 0;         // ms of speech in a row (waiting)
    this.quiet = 0;        // ms of silence in a row (talking)
    this.talking = false;
    this.spoke = 0;        // ms since speech began
    this.done = false;
  }

  feed(db) {
    if (this.done) return null;
    this.t += FRAME_MS;
    if (!this.talking) {
      // Track the floor: down quickly, up slowly (so speech doesn't drag it up).
      if (this.floor === null) this.floor = db;
      else this.floor += (db - this.floor) * (db < this.floor ? 0.3 : 0.02);
      if (this.t > this.calibrate && db > Math.max(this.floor + START_DB, MIN_DB)) this.loud += FRAME_MS;
      else this.loud = 0;
      if (this.loud >= START_MS) {
        this.talking = true;
        this.spoke = this.loud;
        return "start";
      }
      if (this.t >= this.waitMs) { this.done = true; return "timeout"; }
      return null;
    }
    this.spoke += FRAME_MS;
    this.voice = Math.max(db, this.voice - 0.05);
    this.quiet = db > Math.max(this.floor + END_DB, MIN_DB, this.voice - this.drop) ? 0 : this.quiet + FRAME_MS;
    if (this.quiet >= this.silenceMs || this.spoke >= this.maxMs) { this.done = true; return "end"; }
    return null;
  }
}

// Loudness of a block of samples, in dBFS. Float samples (-1..1); for int16 pass scale = 32768.
export function frameDb(samples, scale = 1) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) { const v = samples[i] / scale; sum += v * v; }
  return 10 * Math.log10(sum / Math.max(1, samples.length) + 1e-10);
}
