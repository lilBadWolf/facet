// Streaming text helpers shared by the browser brain (and mirrored in firmware/main/text.c).
// - SentenceChunker: turn streamed LLM deltas into speakable sentences ASAP.
// - extractTags: pull "[smug]"-style face tags out of a sentence.
// - matchPersonaSwitch: "switch to Victor" / "put Jane on" -> persona.

const TAG_RE = /\[([a-zA-Z]+)\]\s*/g;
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
    const tag = m[1].toLowerCase();
    if (!expr && expressions.includes(tag)) expr = tag;
  }
  return { text: text.replace(TAG_RE, ""), expr };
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

// A switch phrase ("switch to Victor", "put Jane on please", "let me talk to doctor hale")
// can sit anywhere in an utterance. splitPersonaSwitch finds it and returns what was said
// before and after it, so each part is handled in order:
//   "What time is it? Also, switch to Victor."  -> before: "What time is it?", after: ""
//   "Switch to Victor, what time is it?"         -> before: "", after: "what time is it?"
const SWITCH_TRIGGER_RE = new RegExp(
  String.raw`\b(?:let me (?:talk|speak) (?:to|with)|switch to|switch over to|talk to|speak to|speak with|` +
  String.raw`talk with|put|give me|bring up|change to|i want)\s+(?:mr\.?\s+|mister\s+|the\s+)?`,
  "gi",
);
// After the name: optional "on"/"please"/"now", then the clause must end. That keeps
// "talk to Victor about hats" or "put Victoria on" from counting as switches.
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

// Does a spoken reply end by asking something? Then the face listens for the answer.
// Looks at the end only: "Shall I? Very well." is not waiting for you.
export function endsWithQuestion(text) {
  return /\?["'’”)\]]*\s*$/.test(text || "");
}
