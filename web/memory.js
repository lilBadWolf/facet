// Long-term memory that fills itself: after a reply has been said, the chat model reads that
// exchange and picks out lasting facts about the user, which go to the tool server's
// memory_remember (it skips any that say the same as one it has). Before each reply, the
// facts closest in meaning to what was said go into the prompt (memory_recall with a query).

export const EXTRACT_PROMPT = `You keep a voice assistant's long-term memory about its user. Read one exchange and list any lasting facts it reveals about the user: their name, people and pets in their life, where they live, work, health, likes and dislikes, plans with a date, or anything they ask to be remembered.

Rules:
- Only what the user said about themselves or their world. Never facts from the assistant's reply, general knowledge, or questions alone.
- Facts about the people and pets in their life count too, e.g. "The user's sister Dana is vegan."
- One fact per thing: put related details in the same sentence.
- Skip passing states and small talk (tired today, hungry, "thanks").
- Skip a detail already known (listed below), even when worded differently. A new detail about someone already known is new.
- No vague facts ("The user has an anniversary"): each must say something specific.
- Give plans a real date, worked out from today's date, e.g. "on Friday, March 5, 2027".
- Each fact is one short sentence in the third person, starting with "The user", e.g. "The user's sister is named Dana."
- Reply with JSON only: {"facts": ["...", "..."]}, or {"facts": []} when there is nothing new. Usually there is nothing.
- When a new fact means a known one is no longer true (they moved, changed jobs, broke up), give the known one's number in "replaces", and carry every other detail of the known one over into the new fact. Known "#3: The user's brother Ben is a nurse and lives in Austin.", and they say Ben moved to Denver: {"facts": ["The user's brother Ben is a nurse and lives in Denver now."], "replaces": [3]}. Only when both can't be true.`;

// Said to the persona while memory saves itself, so it doesn't spend a tool round doing it too.
export const AUTO_SAVE_NOTE = "What the user tells you about themselves is saved to memory automatically " +
  "after each reply: don't call memory_remember for it. Use it only when they ask you outright to remember something.";

// Worth asking about? Only when the user talked about themselves or asked to remember: most
// turns ("what time is it?") aren't, and each check is a call to the chat model.
export function worthChecking(userText) {
  return /\b(i|i'm|im|i've|i'll|i'd|my|me|mine|myself|we|we're|our|ours|us|remember)\b/i.test(userText || "");
}

// "Just between us", "don't tell the others": what they said stays with this character.
export function isPrivate(userText) {
  return /\bbetween (just )?(the two of )?(us|you and me|you and i)\b|\bour (little )?secret\b|\b(don['’]?t|do not|never) (tell|mention (it|this|that) to) (anyone|anybody|any of the|the others|the other|everyone)\b|\bkeep (this|that|it) (a secret|secret|private|quiet|to yourself)\b|\bcan you keep a secret\b/i.test(userText || "");
}

// The system prompt and the exchange, for the model. known: facts as text, or {id, text} (recalled).
// before: the exchange ahead of this one, when "keep that between us" is about what was said there.
export function extractMessages(userText, reply, known, nowLine, prompt = EXTRACT_PROMPT, before = "") {
  const list = known.length ? known.map((f) => (f.id ? `- #${f.id}: ${f.text}` : `- ${f.text || f}`)).join("\n") : "(nothing yet)";
  return [
    { role: "system", content: `${prompt.trim()}\n\n${nowLine}\n\nAlready known:\n${list}` },
    { role: "user", content: `${before ? `${before}\n` : ""}User: ${userText}\nAssistant: ${reply}` },
  ];
}

// The known fact a new one replaces, when the model named exactly one of each (two of either, and
// which goes with which is a guess) and that number was in the list.
export function parseReplaces(text, known) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return 0;
  try {
    const { facts, replaces } = JSON.parse(m[0]);
    const id = facts?.length === 1 && Array.isArray(replaces) && replaces.length === 1 ? Number(String(replaces[0]).replace("#", "")) : 0;
    return known.some((f) => f.id === id) ? id : 0;
  } catch { return 0; }
}

// The facts in the model's answer: a JSON object somewhere in the text, else none. Only
// sensible sentences survive (a confused model can't fill memory with junk).
export function parseFacts(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return [];
  let facts;
  try { facts = JSON.parse(m[0]).facts; } catch { return []; }
  if (!Array.isArray(facts)) return [];
  const seen = new Set();
  return facts
    .filter((f) => typeof f === "string")
    .map((f) => f.trim().replace(/\s+/g, " "))
    .filter((f) => f.length >= 12 && f.length <= 200 && /^the user\b/i.test(f))
    .filter((f) => !seen.has(f.toLowerCase()) && seen.add(f.toLowerCase()))
    .slice(0, 5);
}

// memory_recall's lines ("#3 (about Sam): The user … (learned today)") -> [{id, text}]. The
// character's own diary lines ("#4 (your own memory, today): …") aren't facts about the user.
export function recalledFacts(out) {
  return String(out || "").split("\n").map((l) => l.match(/^#(\d+)(?: \(about [^)]*\))?:\s*(.+)$/)).filter(Boolean)
    .map((m) => ({ id: Number(m[1]), text: m[2].replace(/ \((?:just between you and them(?:, )?)?(?:learned [^)]*)?\)$/, "").trim() }));
}

// ---- the character's own memories -------------------------------------------------------------
// When a conversation has ended, the character writes what's worth remembering of it, in its own
// words, into its own diary (the tool server's POST /diary). Only that character recalls it.
export const DIARY_PROMPT = `A conversation you had has just ended. Decide what you, as yourself, will remember of it, and write that in your private diary.

Rules:
- Only what happened between you: a joke you shared, something you argued or agreed on, an opinion you gave, a promise you made, how they were doing, what you did together.
- Leave out look-ups (the time, weather, news, sports, lights, reminders, music requests) unless something came of it.
- Facts about them (their name, family, job, tastes) are kept elsewhere: don't list them.
- Only what is really in the conversation below. Never add or guess anything.
- First person, past tense, one plain sentence of at most 30 words for each, with enough detail to make sense months later. Use their name when you know it, else "the user".
- "keep" is true only for something you would still want to know in a year: a promise, a big moment, a joke that will come back.
- At most 2 entries. Most short conversations deserve none.
- Reply with JSON only: {"diary": [{"text": "...", "keep": false}]}, or {"diary": []}.`;

// Worth asking the model about: a real exchange, not a question or two in passing.
export function worthDiary(talk) {
  const words = talk.reduce((n, t) => n + String(t.user).split(/\s+/).filter(Boolean).length, 0);
  return talk.length >= 3 || (talk.length >= 2 && words >= 12) || words >= 25;
}

export function diaryMessages(persona, talk, who, nowLine, prompt = DIARY_PROMPT) {
  const lines = talk.map((t) => `${t.who || "Them"}: ${t.user}\nYou: ${t.reply}`).join("\n");
  return [
    { role: "system", content: `${persona.system_prompt.trim()}\n\n${prompt.trim()}` },
    { role: "user", content: `${nowLine}\n${who.length ? `You were with: ${who.join(", ")}.` : "You don't know who it was."}\n\nThe conversation:\n${lines.slice(-8000)}` },
  ];
}

export function parseDiary(text) {
  const m = String(text || "").match(/\{[\s\S]*\}/);
  if (!m) return [];
  let list;
  try { list = JSON.parse(m[0]).diary; } catch { return []; }
  if (!Array.isArray(list)) return [];
  return list.filter((d) => typeof d?.text === "string")
    .map((d) => ({ text: d.text.trim().replace(/\s+/g, " "), keep: d.keep === true }))
    .filter((d) => d.text.length >= 12 && d.text.length <= 300)
    .slice(0, 2);
}

// ---- the conversation so far ---------------------------------------------------------------
// When a conversation outgrows llm.history_turns, its older half is folded into a short summary
// in one go (not a turn at a time), so the start of a long talk isn't simply forgotten and the
// prompt's beginning, which the model server caches, changes only now and then.
export const SUMMARY_PROMPT = `You keep a short running summary of a spoken conversation between a user and an assistant, so the assistant can carry on after older messages are gone. Fold the older messages below into the summary so far.

Rules:
- At most 80 words, plain sentences, past tense, from the assistant's side ("The user asked…, I said…").
- Keep what matters for carrying on: topics, questions still open, promises, names, decisions. Drop greetings and small talk.
- Reply with the new summary only.`;

// Where to cut a history that's too long: down to about half of keep, at a user message.
export function cutPoint(history, keep) {
  if (history.length <= keep) return 0;
  let cut = history.length - Math.max(2, Math.floor(keep / 2));
  while (cut < history.length && history[cut].role !== "user") cut++;
  return cut;
}

export function summaryMessages(summary, dropped, prompt = SUMMARY_PROMPT) {
  const lines = dropped.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`).join("\n");
  return [
    { role: "system", content: prompt },
    { role: "user", content: `Summary so far: ${summary || "(none yet)"}\n\nOlder messages:\n${lines}` },
  ];
}

export const summaryNote = (summary) =>
  summary ? `Earlier in this conversation (a summary; those messages are gone):\n${summary}` : "";
