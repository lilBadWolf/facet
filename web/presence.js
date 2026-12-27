// Who is in the room, from an always-on camera: movement a few times a second (worked out here,
// in camera.js Motion), and now and then the faces the tool server knows (POST /faces/identify).
//
//   arrive: the room was empty, and there's steady movement (most of the last couple of
//           seconds) or a face. The app then looks once to see who it is.
//   here:   a face, or movement, within the last LEAVE_MS. Someone sitting still at a desk keeps
//           showing a face; someone reading keeps moving a little. Who it is goes by the last picture.
//   leave:  nothing for LEAVE_MS (looking down, or out of the picture for a moment, isn't leaving).
//
// A pet, a TV or the sun moving can count as movement, so arriving needs it to keep up for a
// moment, and the looks say whether there's really a person.

export const PRESENCE = {
  windowMs: 2500,         // movement in at least `need` frames of the last couple of seconds = someone moving
  need: 4,
  leaveMs: 3 * 60000,     // no sign of anyone this long: they left
  lookEveryMs: 90000,     // while someone's here, look this often (who, and still here?)
  // A face not seen this long is someone coming back, even if the stay never ended: a camera
  // in the dark (or a screen in its view) can show "movement" all night, so the morning's
  // first look would otherwise count as last night's stay and nobody would be greeted.
  awayMs: 30 * 60000,
  goneMs: 2 * 3600000,    // who was here this lately and isn't now is named as gone (they may still be in the conversation)
};

export class Presence {
  constructor(opts = {}) {
    this.o = { ...PRESENCE, ...opts };
    this.recent = [];             // when movement was seen, in the last windowMs
    this.here = false;
    this.since = 0;               // when this stay began
    this.lastSign = 0;            // the last movement or face
    this.lastLook = 0;
    this.people = new Map();      // name -> last seen (this stay: whom it has greeted)
    this.inView = [];             // the names in the last picture: who's here now
    this.strangers = 0;           // faces not known, in the last look
    this.left = new Map();        // name -> when they left (for "welcome back")
  }

  // One camera frame: moving or not. Returns an event, or null:
  //   { type: "arrive" }            the app should look now (and greet once it knows who)
  //   { type: "look" }              time for a look (still here? anyone new?)
  //   { type: "leave", people, for } they've gone (people: names seen; for: how long they stayed)
  frame(moving, now = Date.now()) {
    if (moving) this.recent.push(now);
    while (this.recent.length && now - this.recent[0] > this.o.windowMs) this.recent.shift();
    const steady = this.recent.length >= this.o.need;
    if (steady) this.lastSign = now;
    if (!this.here) {
      if (!steady) return null;
      this.arrive(now);
      return { type: "arrive" };
    }
    if (now - this.lastSign > this.o.leaveMs) return this.leave(now);
    if (now - this.lastLook > this.o.lookEveryMs) { this.lastLook = now; return { type: "look" }; }
    return null;
  }

  // A look came back: the names of the people the tool server knows, and how many it didn't.
  // Returns { type: "arrive", people, strangers, alone, back, gone? } for people new to this stay (to greet),
  // or null. unsure: the only faces are ones nobody can place, so probably whoever was there. alone: one person, by themselves (only then is a stranger asked who they are). A face is a sign someone's here, even sitting still; none says nothing on its own.
  faces(names = [], strangers = 0, now = Date.now(), unsure = false) {
    if (!names.length && !strangers) {
      if (!unsure) { this.inView = []; this.strangers = 0; }
      return null;
    }
    this.lastSign = now;
    if (!this.here) this.arrive(now);
    const fresh = names.filter((n) => !this.people.has(n) || now - this.people.get(n) > this.o.awayMs);
    const alone = names.length + strangers === 1;
    this.inView = [...names];
    const back = {};
    for (const n of fresh) {
      const last = this.people.get(n) ?? this.left.get(n);
      if (last !== undefined) back[n] = now - last;
    }
    for (const n of names) this.people.set(n, now);
    const newStrangers = Math.max(0, strangers - this.strangers);
    this.strangers = strangers;
    if (!fresh.length && !newStrangers) return null;
    const gone = this.gone(now);
    return { type: "arrive", people: fresh, strangers: newStrangers, alone, back, ...(gone.length ? { gone } : {}) };
  }

  arrive(now) {
    this.here = true;
    this.since = now;
    this.lastSign = now;
    this.lastLook = now;
    this.people.clear();
    this.inView = [];
    this.strangers = 0;
  }

  leave(now) {
    const people = [...this.people.keys()];
    for (const n of people) this.left.set(n, now);
    const stayed = now - this.since;
    this.here = false;
    this.recent = [];
    this.people.clear();
    this.inView = [];
    this.strangers = 0;
    return { type: "leave", people, for: stayed };
  }

  // Who was here lately but isn't in the last picture.
  gone(now = Date.now()) {
    return [...new Map([...this.left, ...this.people])]
      .filter(([n, at]) => !this.inView.includes(n) && now - at < this.o.goneMs).map(([n]) => n);
  }

  // For each turn's note: "In the room with you: Sam (for 40 minutes)."
  note(now = Date.now()) {
    if (!this.here) return "";
    const who = [...this.inView];
    if (this.strangers) who.push(this.strangers === 1 ? "someone you don't know" : `${this.strangers} people you don't know`);
    if (!who.length) return "Nobody is in view right now, even if you saw someone earlier.";
    const ask = this.strangers && this.inView.length + this.strangers > 1 ? " Don't ask who anyone is: new faces are kept on the People page, to be named later." : "";
    return `In the room with you: ${who.join(", ")} (for ${span(now - this.since)}). Nobody else is in view now, even if you saw them earlier.${goneText(this.gone(now))}${ask}`;
  }
}

const goneText = (gone = []) => gone.length ? ` ${gone.join(" and ")} ${gone.length > 1 ? "were" : "was"} here earlier but not any more: don't speak to them.` : "";

// "40 minutes", "2 hours", "a moment".
export function span(ms) {
  const m = Math.round(ms / 60000);
  if (m < 1) return "a moment";
  if (m < 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? "" : "s"}`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"}`;
}

// What the persona is told when someone comes in (said aloud by it, in its own words).
export function arrivalText({ people = [], strangers = 0, alone = false, back = {}, gone = [] }) {
  const parts = people.map((n) => (back[n] ? `${n} (back after ${span(back[n])})` : n));
  const known = parts.length ? `${parts.join(" and ")} just came into the room.` : "";
  const unknown = strangers ? `${strangers === 1 ? "Someone" : `${strangers} people`} you don't recognize just came in; ${alone ? "you may ask who they are" : "don't ask who they are"}.` : "";
  // The conversation so far may be with others who have left since.
  const only = alone ? "They're the only one here now: whoever you talked with earlier has left." : "";
  return `[Not said aloud: ${[known, unknown, only].filter(Boolean).join(" ")}${goneText(gone)} Greet them briefly, in character and in your own words, using their names. Don't mention cameras.]`;
}
