// Are people talking in this room? Small talk and idle lines wait until they've stopped. Loudness is all
// it goes by: nothing is kept, and nothing is sent anywhere. firmware/common/ears.c is the same in C
// (keep the two in step).
//
// Feed it one 20 ms frame's loudness (dBFS) at a time. It learns the room's own noise (a fan, a fridge)
// and counts what's well above it. Talking is loud about half of the time, for a while; a door or a
// cough is over before it counts. feed() returns true while there's talking.

export const FRAME_MS = 20;
export const PEOPLE_MS = 30000;        // this long after the last of it, they're done
const OVER_DB = 10, MIN_DB = -58, ENOUGH = 700, MOST = 1100;

export class Ears {
  constructor() { this.floor = null; this.loud = 0; }
  feed(db) {
    if (this.floor === null) this.floor = db;
    else this.floor += (db - this.floor) * (db < this.floor ? 0.3 : 0.002);      // down quickly, up slowly
    this.loud = db > Math.max(this.floor + OVER_DB, MIN_DB) ? Math.min(MOST, this.loud + FRAME_MS) : Math.max(0, this.loud - FRAME_MS / 4);
    return this.loud >= ENOUGH;
  }
  // Something of ours is making the sound: what was counted so far may have been that.
  skip() { this.loud = 0; }
}
