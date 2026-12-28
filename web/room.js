// The other Facets in this room. Each tells the tool server when it listens, thinks, speaks or goes
// quiet (POST /facets/room), and the server passes that on at once to the others there (GET
// /facets/wait, "room"). So they take turns, don't answer each other, turn the music down for one
// another, know what was just said, and now and then make small talk. No browser needed here: app.js
// does the talking.

export const SMALLTALK_KEY = "facet.smalltalk";       // "0": this Facet doesn't make small talk

const BEAT = 10000;                    // still at it: said again this often
const REST = 2 * 60000;                // quiet: said again this often, for one that has just come on
const GONE = 25000;                    // not heard from for this long: it's quiet (closed, or off the network)
const KEEP = 15 * 60000, KEEP_N = 6;   // what was said lately
const FRESH = 2 * 60000;               // just said: always worth knowing
const ABOUT = /\b(said|says|saying|told|tell|talk\w*|chat\w*|agree|disagree|heard|hear|conversation|discuss\w*|argu\w*|you two|both of you|each other|the other)\b/i;
const CHAT_GAP = 20 * 60000;           // at least this long between two rounds of small talk

export class Room {
  constructor({ now = Date.now, rand = Math.random } = {}) {
    Object.assign(this, { now, rand });
    this.mates = [];                   // [{client, name}]: awake in this room, and hearing this one (the check-in)
    this.them = new Map();             // client -> { state, name, text, music, at }
    this.said = [];                    // [{who, text, asked, at, me}]: what was said here lately, oldest first
    this.spokeAt = 0;                  // when another one was last heard speaking
    this.chatAt = this.now();          // the last small talk (none right after starting)
    this.quietAt = 0;                  // when another one last went quiet
    this.sent = ""; this.sentAt = 0;
  }
  // From the check-in. Someone new here hasn't heard this one yet: said again.
  setMates(list) {
    const had = new Set(this.mates.map((m) => m.client));
    this.mates = Array.isArray(list) ? list.filter((m) => m?.client) : [];
    if (this.mates.some((m) => !had.has(m.client))) this.sent = "";
  }

  // ---- what the others do
  hear(e) {
    if (!e?.client) return;
    const t = this.now(), state = e.state || "idle";
    if (state === "speaking" || this.them.get(e.client)?.state === "speaking") this.spokeAt = t;
    const was = this.them.get(e.client);
    if (state === "idle" && was && was.state !== "idle") this.quietAt = t;
    this.them.set(e.client, { state, name: e.name || e.client, text: e.text || "", music: !!e.music, open: !!e.open, at: t });
    if (state === "idle" && e.text) this.note({ who: e.name || e.client, text: e.text, asked: e.asked || "" });
  }
  note(line) {
    const t = this.now();
    this.said = [...this.said.filter((s) => t - s.at < KEEP), { ...line, at: t }].slice(-KEEP_N);
  }
  live() { return [...this.them.values()].filter((o) => this.now() - o.at < GONE); }
  // Another one is listening to someone, thinking or speaking (or only just stopped: it may be about to
  // listen for an answer): whatever isn't an answer waits.
  get taken() { return this.live().some((o) => o.state !== "idle"); }
  get busy() { return this.taken || this.now() - this.quietAt < 1200; }
  get speaking() { return this.live().some((o) => o.state === "speaking"); }
  get music() { return this.live().some((o) => o.music); }
  // What they're saying right now (a name in it isn't someone calling that name).
  get words() { return this.live().filter((o) => o.state === "speaking" || this.now() - o.at < 3000).map((o) => o.text).join(" "); }
  spokeWithin(ms) { return this.speaking || this.now() - this.spokeAt < ms; }

  // For each turn's note: what the others here said lately (and this one, in small talk). It costs a
  // little of the reply's time, so only when it's fresh, or what's asked (text) may be about it.
  line(text = "") {
    const t = this.now(), names = [...this.said.map((s) => s.who), ...this.mates.map((m) => m.name)];
    const about = ABOUT.test(text) || names.some((n) => n && text.toLowerCase().includes(n.split(" ").at(-1).toLowerCase()));
    const lately = this.said.filter((s) => t - s.at < (about ? KEEP : FRESH));
    if (!lately.some((s) => !s.me)) return "";
    const ago = (ms) => (ms < 60000 ? "just now" : `${Math.round(ms / 60000)} min ago`);
    return "Said in this room lately by the other Facets here (you heard it; they aren't the one talking to you now):\n" +
      lately.map((s) => `- ${s.me ? "You" : s.who}, ${ago(t - s.at)}${s.asked ? `, answering "${short(s.asked, 160)}"` : ""}: "${short(s.text, 400)}"`).join("\n");
  }

  // ---- what this one does
  // The message to send now, or null: when its state or words changed, every BEAT while it's at it, and every REST.
  tell(mine) {
    const key = JSON.stringify([mine.state, mine.text, mine.music, mine.name, mine.open]), t = this.now();
    if (key === this.sent && t - this.sentAt < (mine.state !== "idle" || mine.music ? BEAT : REST)) return null;
    this.sent = key; this.sentAt = t;
    return mine;
  }

  // ---- small talk
  // Someone here to make small talk with (who does), now that an idle line is due: about every other time.
  partner() {
    const open = this.mates.filter((m) => this.them.get(m.client)?.open);
    if (!open.length || this.busy || this.music || this.now() - this.chatAt < CHAT_GAP || this.rand() < 0.5) return null;
    return open[Math.floor(this.rand() * open.length)];
  }
  // How many lines a round has: 3 to 5, both together.
  turns() { return 3 + Math.floor(this.rand() * 3); }
}

const short = (t, n) => { const s = String(t).replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

// A line of small talk for this one (e: the other's message). It comes twice: as the other begins to say
// it (state speaking), so the answer can be made ready meanwhile, and once it's said (idle; an older Facet
// sends only this). Resolves to { chat, turn }: the round it belongs to, and the line to say back (0: none).
export function chatHeard(chat, e) {
  if (chat?.id !== e.chat) chat = { id: e.chat, to: { client: e.client, name: e.name || e.client }, turns: e.turns || 3, lines: [] };
  const last = chat.lines.at(-1);
  if (last && !last.me && last.turn === e.turn) last.text = e.text;
  else chat.lines.push({ who: chat.to.name, text: e.text, turn: e.turn });
  return { chat, turn: !(e.turn >= 1) || e.turn >= chat.turns || e.turn >= 6 ? 0 : e.turn + 1 };
}

const TOPICS = [
  "something you noticed about them", "a small complaint about your day", "an opinion you hold strongly about something trivial",
  "a question about their habits", "something about living on a screen in this room", "a plan or a scheme of yours",
  "a friendly dig at them", "food, which neither of you can eat", "the time of day", "a would-you-rather question",
  "something you'd do with a body", "a compliment, in your own way", "music", "what you'd each do with a day off",
];

// The words for one line of small talk. lines: [{who, me, text}] of this round so far.
export function chatPrompt({ to, room, time, lines = [], turn = 1, turns = 4, before = [], rand = Math.random }) {
  const place = room ? ` in the ${room.replace(/^the /i, "")}` : "";
  const head = `[Not said aloud: ${time} Nobody is talking to you. You and ${to}, another character on a screen beside you${place}, are making small talk. `;
  const rules = `Say your next line to ${to}, out loud, as yourself: one or two short sentences, at most 30 words. Only your own words: never ${to}'s, and no names in front. ` +
    "Don't talk about the people who live here, and don't make up news or facts about them.";
  if (turn <= 1) return `${head}You start. Talk about ${TOPICS[Math.floor(rand() * TOPICS.length)]}. ${rules}` +
    `${before.length ? ` Not like these from before: ${before.map((b) => `"${short(b, 120)}"`).join(" ")}` : ""}]`;
  return `${head}So far:\n${lines.map((l) => `${l.me ? "You" : l.who}: ${short(l.text, 300)}`).join("\n")}\n` +
    `Answer what ${to} just said. ${turn >= turns ? "This is the last line: round it off, and don't ask anything. " : ""}${rules}]`;
}

// Will these words do? Not empty, not a script for both, not an essay.
export function chatOk(text, to) {
  return !!text.trim() && text.length < 400 && !new RegExp(`(^|\\n)\\s*(you|${to.replace(/[^\p{L}\p{N} ]/gu, ".")})\\s*:`, "iu").test(text);
}
