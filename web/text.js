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
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, "")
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

function partialSuffix(s, tag) {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (s.endsWith(tag.slice(0, k))) return k;
  return 0;
}

export class SentenceChunker {
  constructor(expressions, minChars = 40) {
    this.expressions = expressions;
    this.minChars = minChars;
    this.buf = "";
    this.pending = "";
    this.inThink = false;
    this.emitted = 0;
  }

  // Models that ignore enable_thinking=false may still stream <think>...</think>.
  stripThink(delta) {
    this.pending += delta;
    let out = "";
    for (;;) {
      if (this.inThink) {
        const i = this.pending.indexOf("</think>");
        if (i < 0) {
          const k = partialSuffix(this.pending, "</think>");
          this.pending = this.pending.slice(this.pending.length - k);
          return out;
        }
        this.pending = this.pending.slice(i + 8);
        this.inThink = false;
      } else {
        const i = this.pending.indexOf("<think>");
        if (i < 0) {
          const cut = this.pending.length - partialSuffix(this.pending, "<think>");
          out += this.pending.slice(0, cut);
          this.pending = this.pending.slice(cut);
          return out;
        }
        out += this.pending.slice(0, i);
        this.pending = this.pending.slice(i + 7);
        this.inThink = true;
      }
    }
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
    if (!this.inThink) this.buf += this.pending;
    this.pending = "";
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

// Does a spoken reply end by asking something? Then the face listens for the answer.
// Looks at the end only: "Shall I? Very well." is not waiting for you.
export function endsWithQuestion(text) {
  return /\?["'’”)\]]*\s*$/.test(text || "");
}
