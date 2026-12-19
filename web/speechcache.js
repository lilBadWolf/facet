// Ready-made speech: lines known ahead of time (greetings, idle lines, lookup lines) are made
// once, while the face is idle, and kept in the browser's Cache Storage, so they play at once
// instead of after a few seconds of speech generation.
//
// The key is a hash of the whole speech request (model, voice clip or name, speed, words), so a
// changed voice or wording simply makes a new recording. Lines nobody uses any more are cleared
// after each warm-up. Cache Storage needs a secure page (https or localhost); elsewhere nothing
// is cached and every line is made as before.

const NAME = "facet-speech";
const BASE = "https://facet.speech/";        // keys look like URLs; nothing is ever fetched

export class SpeechCache {
  constructor(store = globalThis.caches) {
    this.store = store || null;
    this.open = null;
  }

  get ok() { return !!this.store && !!globalThis.crypto?.subtle; }

  cache() { return (this.open ||= this.store.open(NAME)); }

  async key(body) {
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return BASE + Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  // The recording for this request, or null.
  async get(body) {
    if (!this.ok) return null;
    try {
      const r = await (await this.cache()).match(await this.key(body));
      return r ? new Int16Array(await r.arrayBuffer()) : null;
    } catch { return null; }
  }

  async put(body, pcm) {
    if (!this.ok || !pcm?.length) return;
    try {
      await (await this.cache()).put(await this.key(body),
        new Response(pcm.slice().buffer, { headers: { "Content-Type": "application/octet-stream" } }));
    } catch (e) { console.warn("Speech cache:", e.message); }   // full storage: just don't keep it
  }

  // Clears every recording whose key isn't in keep (a Set of key()s).
  async keepOnly(keep) {
    if (!this.ok) return 0;
    const c = await this.cache();
    let n = 0;
    for (const req of await c.keys()) if (!keep.has(req.url)) { await c.delete(req); n++; }
    return n;
  }
}

// The lines worth making ahead for a persona: its greeting, its idle lines, and the lookup
// lines (its own, else the pack's) said while a tool lookup runs.
export function readyLines(persona, packLookupLines = []) {
  const lookup = persona.lookup_lines?.length ? persona.lookup_lines : packLookupLines;
  return [...new Set([persona.greeting, ...(persona.idle_lines || []), ...(lookup || [])]
    .map((s) => (s || "").trim()).filter(Boolean))];
}
