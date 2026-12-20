// Model servers: one or more OpenAI-compatible servers (omlx, LM Studio, vLLM, Ollama, piMCP…).
//
// Each server in Settings carries its own model picks:
//   settings.servers: [{ url: "http://192.168.1.50:1234/v1", key: "", chat: "", stt: "", tts: "" }, …]
// ("" = that job's default on that server, see defaultModel). Each device (this computer here,
// each board on the Devices page) has an order: server urls, primary first; a server missing from
// it is off for that device. No order = every server, in Settings' order. Fallback is optional:
// without it a device uses its primary alone, and a board is sent just that one.
//   settings.order: [url, …] | undefined      settings.fallback: true | false (off unless set)
//
// Everything goes to one server at a time: the primary, or with fallback on, the first in the
// order that answers (the active one). When it stops answering, everything moves to the next;
// when the first answers again, back to it.
// Each server speaks with its own picks, so a server never holds two speech models at once.

import { modelFor } from "./voices.js";
import { authHeaders } from "./auth.js";

const SEEN = "facet.server-models";   // url -> model ids, as last seen (finds a moved server)
export const JOBS = ["chat", "stt", "tts"];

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

// A server as Settings keeps it: every field there, picks "" when unset.
export const serverEntry = (s) => ({ url: s.url, key: s.key || "", chat: s.chat || "", stt: s.stt || "", tts: s.tts || "" });

// Which tools a device's chat model gets, set per device on the Devices page: "all", "few" (the
// pack's short list, tools.few) or "none". A slow model server (a Pi) reads a short list in
// seconds instead of minutes. This computer keeps its choice in localStorage; until set, the
// pack's tools.mode.
export const TOOLS_MODE_KEY = "facet.toolsMode";
export function toolsMode(settings, stored = globalThis.localStorage?.getItem(TOOLS_MODE_KEY)) {
  const m = ["all", "few", "none"].includes(stored) ? stored : settings?.tools?.mode;
  return m === "few" || m === "none" ? m : "all";
}

// The tools for that mode, from all of them (OpenAI tool definitions). No short list: all.
export function toolsFor(mode, tools, few = []) {
  if (mode === "none") return [];
  if (mode === "few" && few?.length) return tools.filter((t) => few.includes(t.function?.name));
  return tools;
}

// The servers a device uses, in its order (no order: all of them, as listed); without fallback,
// just the first.
export function ordered(servers, order, fallback = true) {
  const list = Array.isArray(order) ? order.map((u) => servers.find((s) => s.url === u)).filter(Boolean) : servers;
  return fallback ? list : list.slice(0, 1);
}

// The model a job uses on a server, given the ids of that kind the server holds (null: not
// checked yet). Its pick when set. Otherwise: speech, the biggest Qwen3-TTS Base there (never
// another speech model on its own, see voices.js); chat and speech-to-text, the pack's model when
// the server has it, else the server's first of that kind.
export function defaultModel(kind, ids, packDefault) {
  if (kind === "tts") return modelFor(ids) || null;
  if (!ids || !ids.length || ids.includes(packDefault)) return packDefault || null;
  return ids[0];
}

export class ModelServers {
  constructor(settings, packDefaults = {}) {
    this.settings = settings;
    this.defaults = packDefaults;       // { chat, stt }: the pack's models
    this.state = new Map();             // url -> { ok, error, models: [{ id, kind, vision }] }
  }

  get list() { return this.settings.servers || []; }
  // This device's servers, primary first (the primary alone without fallback).
  get inUse() { return ordered(this.list, this.settings.order, !!this.settings.fallback); }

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

  get anyOk() { return this.inUse.some((s) => this.state.get(s.url)?.ok); }

  // The server everything goes to: the first in this device's order that answers. Before any
  // check, the first in the order; when none answers, still the first (its error says why).
  get active() {
    const use = this.inUse;
    return use.find((s) => this.state.get(s.url)?.ok) || use[0] || null;
  }
  // Running on a fallback: the primary didn't answer at the last check.
  get onFallback() { const a = this.active; return !!a && a !== this.inUse[0]; }

  // The ids of one kind on a server (default: the active one); null before it's been checked.
  modelsOn(server, kind) {
    const st = server && this.state.get(server.url);
    return st?.ok ? st.models.filter((m) => m.kind === kind).map((m) => m.id) : null;
  }
  ids(kind) { return this.checked ? this.modelsOn(this.active, kind) || [] : null; }

  // The model a job uses on a server (default: the active one), or null when it has none.
  modelFor(job, server = this.active) {
    if (!server) return null;
    if (server[job]) return server[job];
    return defaultModel(job, this.modelsOn(server, job), this.defaults[job]);
  }

  // Whether a chat model takes pictures, by the active server's tags: true, false, or null when
  // it doesn't say (worth a try).
  vision(model) {
    const m = this.state.get(this.active?.url)?.models.find((x) => x.id === model);
    return m?.vision ?? null;
  }

  // Whether the active server holds this model.
  has(model) { return !!this.state.get(this.active?.url)?.models.some((m) => m.id === model); }

  // A request that failed on the active server: check them all again and move to the next one
  // that answers. True when another server is active now (worth sending the request again).
  async failover(url = this.active?.url) {
    if (!url || this.inUse.length < 2) return false;
    this.state.set(url, { ok: false, error: "stopped answering", models: [] });
    await this.refresh(4000);
    const now = this.active;
    return !!now && now.url !== url && !!this.state.get(now.url)?.ok;
  }

  url(path) {
    const s = this.active;
    if (!s) throw new Error("No model server is set. Add one in Settings ⚙.");
    return s.url.replace(/\/$/, "") + path;
  }
}

// ---- a board's share of it -----------------------------------------------------------------
// A board keeps its own ordered list (Devices page, POST /api/device {"servers": [...]}): each
// server with its key and this app's picks, a default pick spelled out where this app knows the
// server's models. Keys go to the board itself, never into an exported pack.
export function boardServers(hub, order, fallback = false) {
  return ordered(hub.list, order, fallback).map((s) => {
    const out = serverEntry(s);
    for (const job of JOBS) if (!out[job]) out[job] = hub.modelFor(job, s) || "";
    return out;
  });
}

// What a board reports (GET /api/info "servers": no keys, "key": true when one is set) against
// what this app would send it: the same servers, picks and keys present, in the same order.
export function sameServers(reported, wanted) {
  if (!Array.isArray(reported) || reported.length !== wanted.length) return false;
  return wanted.every((w, i) => {
    const r = reported[i] || {};
    return r.url === w.url && !!r.key === !!w.key && JOBS.every((j) => (r[j] || "") === w[j]);
  });
}

// The pack a board gets with its personas: one main server for boards without a list of their
// own (firmware from before lists, or none set yet): this app's active server and its picks.
// The tool server this app uses (toolservers.js; null = none) and its key go along, likewise for
// boards without a tool list of their own. Export withoutKeys(deviceSettings(…)), never the keys.
export function deviceSettings(base, hub, tool) {
  const s = structuredClone(base);
  if (tool !== undefined) {                     // null: no tool server, tools off
    s.tools = { ...s.tools, url: tool?.url || "" };
    if (tool?.key) s.tools.api_key = tool.key;
    else delete s.tools.api_key;
  }
  if (!hub.anyOk) return s;                     // nothing known: leave the servers as they are
  const main = hub.active;
  s.llm.model = hub.modelFor("chat", main) || s.llm.model;
  s.stt.model = hub.modelFor("stt", main) || s.stt.model;
  const tts = hub.modelFor("tts", main);
  if (tts) s.tts.model = tts;
  s.omlx = { ...s.omlx, base_url: main.url, api_key: main.key || "" };
  for (const job of ["llm", "stt", "tts"]) { delete s[job].base_url; delete s[job].api_key; }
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

// A server's new address, everywhere it's named: the list and this device's order.
export function renameServer(settings, from, to) {
  const s = settings.servers.find((x) => x.url === from);
  if (s) s.url = to;
  if (Array.isArray(settings.order)) settings.order = settings.order.map((u) => (u === from ? to : u));
}

function loadSeen() {
  try { return JSON.parse(globalThis.localStorage?.getItem(SEEN) || "{}"); } catch { return {}; }
}
function saveSeen(seen) {
  try { globalThis.localStorage?.setItem(SEEN, JSON.stringify(seen)); } catch { /* private mode */ }
}
