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
- Reply with JSON only: {"facts": ["...", "..."]}, or {"facts": []} when there is nothing new. Usually there is nothing.`;

// Said to the persona while memory saves itself, so it doesn't spend a tool round doing it too.
export const AUTO_SAVE_NOTE = "What the user tells you about themselves is saved to memory automatically " +
  "after each reply: don't call memory_remember for it. Use it only when they ask you outright to remember something.";

// Worth asking about? Only when the user talked about themselves or asked to remember: most
// turns ("what time is it?") aren't, and each check is a call to the chat model.
export function worthChecking(userText) {
  return /\b(i|i'm|im|i've|i'll|i'd|my|me|mine|myself|we|we're|our|ours|us|remember)\b/i.test(userText || "");
}

// The system prompt and the exchange, for the model.
export function extractMessages(userText, reply, known, nowLine, prompt = EXTRACT_PROMPT) {
  const list = known.length ? known.map((f) => `- ${f}`).join("\n") : "(nothing yet)";
  return [
    { role: "system", content: `${prompt.trim()}\n\n${nowLine}\n\nAlready known:\n${list}` },
    { role: "user", content: `User: ${userText}\nAssistant: ${reply}` },
  ];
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

// memory_recall's lines ("#3: The user …") -> the facts' texts.
export function recalledFacts(out) {
  return String(out || "").split("\n").map((l) => l.match(/^#\d+(?: \(about [^)]*\))?:\s*(.+)$/)?.[1]?.trim()).filter(Boolean);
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
