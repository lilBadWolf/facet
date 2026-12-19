// Model servers: one or more OpenAI-compatible servers (omlx, LM Studio, vLLM, Ollama…).
// Each request goes to whichever server holds its model, so chat can live on one machine and
// the voice models on another. Nobody assigns servers to roles: pick models, and the routing
// follows.
//
// settings.servers: [{ url: "http://192.168.1.50:1234/v1", key: "" }, …]; the first one is
// where a request goes when no server is known to hold its model (e.g. before the first check).
// settings.routes: { chat, stt, tts } -> a server url, when the same model is on more than one
// server and Settings picked which (Qwen3-TTS on two machines, say).

import { modelFor } from "./voices.js";
import { authHeaders } from "./auth.js";

const SEEN = "facet.server-models";   // url -> model ids, as last seen (finds a moved server)

// What a /models entry is for. omlx tags each one; other servers don't, so go by name.
export function kindOf(m) {
  const t = m.model_type || "", id = m.id || "";
  if (t === "audio_tts" || (!t && /tts|kokoro|piper/i.test(id))) return "tts";
  if (t === "audio_stt" || (!t && /whisper|parakeet|stt|asr/i.test(id))) return "stt";
  if (t === "llm" || t === "vlm" || (!t && !/embed|rerank|markitdown/i.test(id))) return "chat";
  return "other";                                       // embeddings, document converters…
}

// true for a vision model, false for a text-only one, null when the server doesn't say.
export function visionOf(m) {
  const t = m.model_type || "";
  return t === "vlm" ? true : t === "llm" ? false : null;
}

export const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };

export class ModelServers {
  constructor(settings) {
    this.settings = settings;
    this.state = new Map();              // url -> { ok, error, models: [{ id, kind }] }
  }

  get list() { return this.settings.servers || []; }

  headers(server, extra = {}) { return { ...authHeaders(server?.key), ...extra }; }

  // Asks every server for its models, all at once. Resolves to this.report().
  async refresh(timeoutMs = 8000) {
    const seen = loadSeen();
    await Promise.all(this.list.map(async (s) => {
      try {
        const r = await fetch(s.url.replace(/\/$/, "") + "/models",
          { headers: this.headers(s), signal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const models = ((await r.json()).data || []).map((m) => ({ id: m.id, kind: kindOf(m), vision: visionOf(m) }));
        this.state.set(s.url, { ok: true, models });
        seen[s.url] = models.map((m) => m.id);
      } catch (e) {
        this.state.set(s.url, { ok: false, error: e.name === "TimeoutError" ? "no answer" : e.message, models: [] });
      }
    }));
    saveSeen(seen);
    this.checked = true;
    return this.report();
  }

  report() {
    return this.list.map((s) => ({ ...s, ...(this.state.get(s.url) || { ok: null, models: [] }) }));
  }

  get anyOk() { return this.report().some((s) => s.ok); }

  // Models of one kind across all servers that answered: [{ id, url }], first server wins.
  models(kind) {
    const out = [], have = new Set();
    for (const s of this.report()) {
      for (const m of s.models) {
        if (m.kind === kind && !have.has(m.id)) { have.add(m.id); out.push({ id: m.id, url: s.url }); }
      }
    }
    return out;
  }

  ids(kind) { return this.checked ? this.models(kind).map((m) => m.id) : null; }

  // Whether a chat model takes pictures: true or false when its server says (omlx tags vision
  // models "vlm"), null when no server says (worth a try).
  vision(model) {
    for (const s of this.report()) {
      const m = s.models.find((x) => x.id === model);
      if (m && m.vision != null) return m.vision;
    }
    return null;
  }

  has(model) { return this.report().some((s) => s.models.some((m) => m.id === model)); }

  // The server to send a request for this model to. role: "chat" | "stt" | "tts".
  serverFor(model, role) {
    const list = this.list;
    const pin = list.find((s) => s.url === this.settings.routes?.[role]);
    if (pin && (!this.state.get(pin.url)?.ok || this.state.get(pin.url).models.some((m) => m.id === model))) return pin;
    const live = list.find((s) => this.state.get(s.url)?.models.some((m) => m.id === model));
    if (live) return live;
    const seen = loadSeen();             // not checked yet: where it was last time
    return list.find((s) => seen[s.url]?.includes(model)) || list[0] || null;
  }

  url(model, path, role) {
    const s = this.serverFor(model, role);
    if (!s) throw new Error("No model server is set. Add one in Settings ⚙.");
    return s.url.replace(/\/$/, "") + path;
  }
}

// ---- the device's share of it -------------------------------------------------------------
// The firmware has no server list: one base_url, plus an optional base_url per job. From this
// app's picks: the chat server is the main one; speech-to-text and voice get their own when
// they live elsewhere. The voice model is the one this app speaks with (see voices.js).
//
// Keys go along: settings.<job>.api_key for a job with its own server, omlx.api_key for the
// main one, tools.api_key for the MCP server. That's for the board only: export
// withoutKeys(deviceSettings(…)), never the keys themselves.
export function deviceSettings(base, settings, hub) {
  const s = structuredClone(base);
  if (settings.mcpUrl !== undefined) s.tools = { ...s.tools, url: settings.mcpUrl };
  if (settings.mcpKey && s.tools?.url) s.tools.api_key = settings.mcpKey;
  else if (s.tools) delete s.tools.api_key;
  if (!hub.anyOk) return s;                     // nothing known: leave the servers as they are
  s.llm.model = settings.llmModel || s.llm.model;
  s.stt.model = settings.sttModel || s.stt.model;
  const tts = modelFor(hub.ids("tts"), settings.ttsModel);
  if (tts) s.tts.model = tts;
  const at = { llm: hub.serverFor(s.llm.model, "chat"), stt: hub.serverFor(s.stt.model, "stt"),
    tts: tts ? hub.serverFor(tts, "tts") : null };
  if (at.llm) s.omlx = { ...s.omlx, base_url: at.llm.url, api_key: at.llm.key || "" };
  for (const job of ["llm", "stt", "tts"]) {
    delete s[job].base_url; delete s[job].api_key;
    if (at[job] && at[job].url !== s.omlx.base_url) {
      s[job].base_url = at[job].url;
      if (at[job].key) s[job].api_key = at[job].key;
    }
  }
  return s;
}

// The same settings with every key blanked: what an exported pack.json may carry.
export function withoutKeys(base) {
  const s = structuredClone(base);
  for (const part of ["omlx", "llm", "stt", "tts", "tools"]) {
    if (s[part]?.api_key) s[part].api_key = "";
  }
  return s;
}

// ---- finding servers that moved ---------------------------------------------------
// A server that stopped answering may just have a new address (DHCP). Among servers a
// network scan found, the one holding the same models is it.
export function movedTo(lostUrl, found) {
  const before = loadSeen()[lostUrl];
  if (!before?.length) return null;
  const want = before.filter(Boolean);
  const match = found.filter((f) => f.url !== lostUrl && want.every((id) => f.models.includes(id)));
  return match.length === 1 ? match[0].url : null;      // ambiguous: leave it to the user
}

function loadSeen() {
  try { return JSON.parse(globalThis.localStorage?.getItem(SEEN) || "{}"); } catch { return {}; }
}
function saveSeen(seen) {
  try { globalThis.localStorage?.setItem(SEEN, JSON.stringify(seen)); } catch { /* private mode */ }
}
