// Streaming text helpers shared by the browser brain (and mirrored in firmware/main/text.c).
// - SentenceChunker: turn streamed LLM deltas into speakable sentences ASAP.
// - extractTags: pull "[smug]"-style face tags out of a sentence.
// - matchPersonaSwitch: "switch to Ada" / "put Jane on" -> persona.

// Any short [bracketed] note is a face tag, never spoken: models write "[happy]" but also
// "[HAPPY, UPBEAT]" or "[smug grin]"; the first word that's an expression sets the face.
const TAG_RE = /\[([^\]\n]{1,40})\]\s*/g;
// A delivery note ahead of the words, which some models add after a look:
// "(happy, upbeat) Oh, I love it!" or "HAPPY, UPBEAT: Oh, I love it!". Dropped, also never spoken.
const LEAD_DIRECTION_RE = /^\s*(?:\([^)\n]{1,40}\)|[A-Z][A-Z ,&-]{2,40}:)\s*/;
// Sentence end: . ! ? (+ closing quotes) followed by whitespace. Skip Mr./Mrs./Dr./St. and 3.14.
const SENT_END_RE = /(?<!\bMr)(?<!\bMrs)(?<!\bDr)(?<!\bSt)(?<!\d)([.!?]+)(["')\]]*)(\s+)/g;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;

export function cleanForSpeech(text) {
  return stripThinking(text)
    .replace(EMOJI_RE, "")
    .replace(/[*_#`~>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractTags(text, expressions) {
  let expr = null;
  for (const m of text.matchAll(TAG_RE)) {
    const tag = m[1].toLowerCase().split(/[^a-z]+/).find((w) => expressions.includes(w));
    if (!expr && tag) expr = tag;
  }
  return { text: text.replace(TAG_RE, "").replace(LEAD_DIRECTION_RE, ""), expr };
}

// A model's thinking is never said. It should come as <think>...</think>, but models also write
// <thinking>, <thought> or a tag without its ">". The tag at the start of s: its length, 0 when it
// isn't one, -1 when there's too little to tell.
const THINK_TAGS = ["think", "thinking", "thought", "thoughts", "reasoning"];
function thinkTag(s) {
  const [all, slash, name] = /^<(\/?)([a-z]*)/i.exec(s);
  const low = name.toLowerCase(), next = s[all.length];
  if (next === undefined) return THINK_TAGS.some((t) => t.startsWith(low)) ? { len: -1 } : { len: 0 };
  return { len: THINK_TAGS.includes(low) && /[>\s]/.test(next) ? all.length + 1 : 0, close: !!slash };
}

// A whole text without the thinking in it (one that never ends goes to the end).
export function stripThinking(text) {
  if (!text.includes("<")) return text;
  const c = new SentenceChunker([]);
  return (c.stripThink(text) + c.stripThink("\n")).trim();
}

export class SentenceChunker {
  constructor(expressions, minChars = 40) {
    this.expressions = expressions;
    this.minChars = minChars;
    this.buf = "";
    this.pending = "";
    this.inThink = false;
    this.thought = false;      // some thinking was dropped
    this.emitted = 0;
  }

  // Tags may be split across deltas.
  stripThink(delta) {
    const s = this.pending + delta;
    this.pending = "";
    let out = "";
    for (let i = 0; i < s.length;) {
      const at = s.indexOf("<", i), end = at < 0 ? s.length : at;
      if (!this.inThink) out += s.slice(i, end);
      if (at < 0) break;
      const { len, close } = thinkTag(s.slice(at));
      if (len < 0) { this.pending = s.slice(at); break; }
      if (len) { this.inThink = !close; this.thought = true; }
      else if (!this.inThink) out += "<";
      i = at + (len || 1);
    }
    return out;
  }

  feed(delta) {
    this.buf += this.stripThink(delta);
    const out = [];
    let start = 0;
    for (const m of this.buf.matchAll(SENT_END_RE)) {
      const end = m.index + m[0].length;
      const candidate = this.buf.slice(start, end);
      // Release the very first sentence eagerly (latency); merge later short ones (smoothness).
      const need = this.emitted === 0 && out.length === 0 ? 1 : this.minChars;
      if (candidate.trim().length < need) continue;
      const seg = this.make(candidate);
      if (seg) out.push(seg);
      start = end;
    }
    this.buf = this.buf.slice(start);
    return out;
  }

  flush() {
    this.buf += this.stripThink("\n");
    this.pending = "";
    this.inThink = false;      // thinking that never ended mustn't swallow what comes after a tool lookup
    const seg = this.make(this.buf);
    this.buf = "";
    return seg ? [seg] : [];
  }

  make(raw) {
    const { text, expr } = extractTags(raw, this.expressions);
    const clean = cleanForSpeech(text);
    if (!clean && !expr) return null;
    this.emitted++;
    return { text: clean, expr };
  }
}

// A switch phrase ("switch to Ada", "put Jane on please", "let me talk to doctor hale")
// can sit anywhere in an utterance. splitPersonaSwitch finds it and returns what was said
// before and after it, so each part is handled in order:
//   "What time is it? Also, switch to Ada."     -> before: "What time is it?", after: ""
//   "Switch to Ada, what time is it?"            -> before: "", after: "what time is it?"
const SWITCH_TRIGGER_RE = new RegExp(
  String.raw`\b(?:let me (?:talk|speak) (?:to|with)|switch to|switch over to|talk to|speak to|speak with|` +
  String.raw`talk with|put|give me|bring up|change to|i want)\s+(?:mr\.?\s+|mister\s+|the\s+)?`,
  "gi",
);
// After the name: optional "on"/"please"/"now", then the clause must end. That keeps
// "talk to Ada about hats" or "put Adam on" from counting as switches.
const SWITCH_TAIL_RE = /^(?:\s+on)?(?:\s+(?:please|now))*\s*(?:[.!?,;:]+|$|(?=\s+(?:and|then|so)\b))/i;
const LEAD_FILLER_RE = /^(?:[\s,;:.!?-]+|(?:and|then|also|so|okay|ok|now)\b)+/i;
const TRAIL_FILLER_RE = /(?:[\s,;:-]+|\b(?:and|then|also|so|okay|ok|now|hey|please))+$/i;
const hasWords = (s) => /[a-z0-9]/i.test(s);

export function splitPersonaSwitch(text, personas) {
  const names = personas
    .flatMap((p) => [p.id, p.name, ...(p.aliases || [])].filter(Boolean).map((n) => ({ n: n.toLowerCase(), p })))
    .sort((a, b) => b.n.length - a.n.length);          // "night owl" before "night"
  for (const m of text.matchAll(SWITCH_TRIGGER_RE)) {
    const rest = text.slice(m.index + m[0].length);
    const lower = rest.toLowerCase();
    for (const { n, p } of names) {
      if (!lower.startsWith(n)) continue;
      const tail = SWITCH_TAIL_RE.exec(rest.slice(n.length));
      if (!tail) continue;
      const before = text.slice(0, m.index).replace(TRAIL_FILLER_RE, "").trim();
      const after = rest.slice(n.length + tail[0].length).replace(LEAD_FILLER_RE, "").trim();
      return { persona: p, before: hasWords(before) ? before : "", after: hasWords(after) ? after : "" };
    }
  }
  return null;
}

export function matchPersonaSwitch(text, personas) {
  return splitPersonaSwitch(text, personas)?.persona || null;
}

// "Go to sleep" / "Sleep now, Ada": the whole utterance is a sleep command, with
// only a greeting word, "please" and the persona's name (or "Facet") around it. Anything more
// ("I couldn't go to sleep last night") is a sentence for the persona, not a command.
// Words, not a regex, so firmware/main/text.c can do exactly the same.
export const SLEEP_PHRASES = ["go to sleep", "sleep now", "go to sleep now"];
const SLEEP_LEAD = new Set(["hey", "ok", "okay", "alright", "now", "please"]);
const SLEEP_TRAIL = new Set(["please", "now", "then"]);
export function isSleepCommand(text, personas = []) {
  let w = String(text || "").toLowerCase().replace(/[^a-z0-9' ]+/g, " ").replace(/'/g, "").split(/\s+/).filter(Boolean);
  const names = [...new Set(["facet", ...personas.flatMap((p) => [p.id, p.name, ...(p.aliases || [])])]
    .filter(Boolean).map((n) => String(n).toLowerCase().replace(/[^a-z0-9' -]+/g, " ").replace(/'/g, "").split(/[\s-]+/).filter(Boolean))
    .filter((n) => n.length).map((n) => n.join(" ")))].sort((a, b) => b.length - a.length);
  // Peel one filler word or name off the front (or the end); false when there's none to peel.
  const peel = (fromEnd) => {
    const edge = fromEnd ? w[w.length - 1] : w[0];
    if (w.length > 1 && ((fromEnd ? SLEEP_TRAIL : SLEEP_LEAD).has(edge) || edge === "mr")) { fromEnd ? w.pop() : w.shift(); return true; }
    const hit = names.find((n) => {
      const nw = n.split(" ");
      return nw.length < w.length && (fromEnd ? w.slice(-nw.length) : w.slice(0, nw.length)).join(" ") === n;
    });
    if (!hit) return false;
    const k = hit.split(" ").length;
    w = fromEnd ? w.slice(0, -k) : w.slice(k);
    return true;
  };
  // Checked after every word peeled, so "sleep now" matches before its "now" goes.
  const matches = () => SLEEP_PHRASES.includes(w.join(" "));
  while (!matches() && peel(false));
  while (!matches() && peel(true));
  return matches();
}

// A Facet that moves around is told its room: "you're in the kitchen now", "OK Ada, we're in Sam's
// room". Returns the room, or "" when nothing says one. rooms: those known already, which count
// whatever they're called; any other needs a word for a room, so "you're in the way" isn't one.
// Checked a clause at a time, so "we're in the den now, turn on the lights" counts too.
// firmware/main/text.c (told_room) does exactly the same: words, not a regex.
export const ROOM_WORDS = ["room", "kitchen", "office", "bedroom", "bathroom", "washroom", "garage", "hall", "hallway",
  "basement", "attic", "den", "study", "library", "lounge", "lab", "workshop", "shop", "studio", "nursery", "laundry",
  "pantry", "porch", "patio", "garden", "yard", "backyard", "deck", "balcony", "foyer", "entry", "entryway", "gym",
  "shed", "loft", "cellar", "sunroom", "playroom", "conservatory", "utility"];
const TOLD_LEAD = new Set(["hey", "ok", "okay", "alright", "so", "well", "and", "now", "facet"]);
const NOT_A_ROOM = new Set(["same", "wrong", "right", "other", "another", "this", "that", "next", "every", "a", "an", "no", "any", "which", "what", "one"]);
const TOLD_MAX = 24;                        // a board's room name has 24 characters
export function toldRoom(text, rooms = []) {
  for (const [, clause, end] of String(text || "").replace(/[’‘]/g, "'").matchAll(/([^,.!?;:]+)([,.!?;:]*)/g)) {
    if (end.startsWith("?")) continue;      // "you're in the kitchen?" asks
    const w = clause.split(/[^A-Za-z0-9'-]+/).filter(Boolean), l = w.map((x) => x.toLowerCase().replace(/'/g, ""));
    let i = 0, n = w.length;
    while (i < n && TOLD_LEAD.has(l[i])) i++;
    if (["youre", "were"].includes(l[i])) { if (!w[i].includes("'")) continue; i++; }   // "were in the kitchen" isn't "we're"
    else if (["you", "we"].includes(l[i]) && l[i + 1] === "are") i += 2;
    else continue;
    if (l[i] === "now") i++;
    if (l[i] === "back") i++;
    if (l[i] !== "in" && l[i] !== "at" && l[i] !== "on") continue;
    i++;
    if (["the", "my", "our"].includes(l[i])) i++;
    while (n > i && ["now", "again", "please", "facet"].includes(l[n - 1])) n--;
    const room = w.slice(i, n), name = room.join(" ");
    if (!room.length || room.length > 3 || name.length > TOLD_MAX) continue;
    const known = rooms.find((r) => r.trim().toLowerCase().replace(/^the /, "") === name.toLowerCase());
    if (known) return known;
    if (l.slice(i, n).some((x) => NOT_A_ROOM.has(x)) || !ROOM_WORDS.includes(l[n - 1]) || name.toLowerCase() === "room") continue;
    return room.map((x) => x[0].toUpperCase() + x.slice(1)).join(" ");
  }
  return "";
}

// Does a spoken reply end by asking something? Then the face listens for the answer.
// Looks at the end only: "Shall I? Very well." is not waiting for you.
export function endsWithQuestion(text) {
  return /\?["'’”)\]]*\s*$/.test(text || "");
}
