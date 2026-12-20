// Tool servers: one or more MCP servers (a home server, a Pi…), like the model servers (servers.js).
//
//   settings.toolServers: [{ url: "http://192.168.1.10:8282/voice/mcp", key: "" }, …]
//   settings.toolOrder: [url, …] | undefined      settings.toolFallback: true | false (off unless set)
//
// Each device (this computer here, each board on the Devices page) has an order, primary first;
// a server missing from it is off for that device. No order = every server, in Settings' order.
// Without fallback a device uses its primary alone. With it, everything goes to the first in the
// order that answers, and back to the first once it answers again.
// Each tool server keeps its own memories, reminders and people, so moving to another means
// those of the other one.

import { authHeaders } from "./auth.js";
import { ordered, hostOf } from "./servers.js";

export const toolEntry = (s) => ({ url: s.url, key: s.key || "" });

// The pack's tool server as a list: [] when it has none.
export const packTools = (pack) => (pack.settings.tools?.url ? [{ url: pack.settings.tools.url, key: "" }] : []);

// The tool server a device that can't check uses: its primary (or none).
export function primaryTool(settings) {
  return ordered(settings.toolServers || [], settings.toolOrder, false)[0] || null;
}

// The server's origin (reminders, people, pictures and the rest live there, beside /mcp).
export const originOf = (url) => { try { return url ? new URL(url).origin : ""; } catch { return ""; } };

export class ToolServers {
  constructor(settings) {
    this.settings = settings;
    this.state = new Map();             // url -> { ok, error }
  }

  get list() { return this.settings.toolServers || []; }
  get inUse() { return ordered(this.list, this.settings.toolOrder, !!this.settings.toolFallback); }

  // Asks every server whether it's there, and how many tools it has: an MCP initialize and
  // tools/list, the session closed again after. Any answer but a refused key or a server error
  // counts as there; the count is null when the list didn't come.
  async refresh(timeoutMs = 6000) {
    await Promise.all(this.list.map(async (s) => {
      try {
        const signal = AbortSignal.timeout(timeoutMs);
        const headers = { ...authHeaders(s.key), "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
        const send = (body, extra = {}) => fetch(s.url, { method: "POST", signal, headers: { ...headers, ...extra }, body: JSON.stringify(body) });
        const r = await send({ jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "facet-check", version: "1" } } });
        if (r.status === 401 || r.status === 403) throw new Error("the key was refused");
        if (r.status >= 500) throw new Error(`HTTP ${r.status}`);
        const session = r.headers.get("Mcp-Session-Id");
        let tools = null;
        if (r.ok) {
          await r.text();
          const sid = session ? { "Mcp-Session-Id": session } : {};
          await send({ jsonrpc: "2.0", method: "notifications/initialized" }, sid).then((x) => x.body?.cancel()).catch(() => {});
          tools = await countTools(send, sid).catch(() => null);
        } else r.body?.cancel().catch(() => {});
        if (session) fetch(s.url, { method: "DELETE", headers: { ...headers, "Mcp-Session-Id": session } }).catch(() => {});
        this.state.set(s.url, { ok: true, tools });
      } catch (e) {
        this.state.set(s.url, { ok: false, error: e.name === "TimeoutError" ? "no answer" : e.message });
      }
    }));
    this.checked = true;
    return this.report();
  }

  report() { return this.list.map((s) => ({ ...s, ...(this.state.get(s.url) || { ok: null }) })); }

  get anyOk() { return this.inUse.some((s) => this.state.get(s.url)?.ok); }

  // The server in use: the first in this device's order that answers (before any check, or when
  // none answers, the first).
  get active() {
    const use = this.inUse;
    return use.find((s) => this.state.get(s.url)?.ok) || use[0] || null;
  }
  get onFallback() { const a = this.active; return !!a && a !== this.inUse[0]; }

  get url() { return this.active?.url || ""; }
  get key() { return this.active?.key || ""; }
  get origin() { return originOf(this.url); }

  // The server in use stopped answering: check them all and move to the next that answers. True
  // when another server is in use now.
  async failover(url = this.active?.url) {
    if (!url || this.inUse.length < 2) return false;
    this.state.set(url, { ok: false, error: "stopped answering" });
    await this.refresh(4000);
    const now = this.active;
    return !!now && now.url !== url && !!this.state.get(now.url)?.ok;
  }
}

// How many tools a server lists (following nextCursor for a few pages).
async function countTools(send, sid) {
  let n = 0, cursor;
  for (let page = 0; page < 5; page++) {
    const r = await send({ jsonrpc: "2.0", id: 2 + page, method: "tools/list", params: cursor ? { cursor } : {} }, sid);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const res = rpcResult(await r.text());
    if (!res) throw new Error("no tool list");
    n += (res.tools || []).length;
    if (!(cursor = res.nextCursor)) return n;
  }
  return n;
}

// The "result" of a JSON-RPC answer, sent as JSON or as an SSE body ("data: {...}").
export function rpcResult(text) {
  const t = text.trim();
  const bodies = t.startsWith("{") ? [t] : t.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  for (const b of bodies) {
    try { const j = JSON.parse(b); if (j.result) return j.result; } catch { /* not this line */ }
  }
  return null;
}

// ---- a board's share of it -----------------------------------------------------------------
// A board keeps its own list (Devices page, POST /api/device {"tools": [...]}), keys included.
export function boardTools(hub, order, fallback = false) {
  return ordered(hub.list, order, fallback).map(toolEntry);
}

// What a board reports (GET /api/info "tools": no keys, "key": true when one is set) against what
// this app would send it.
export function sameTools(reported, wanted) {
  if (!Array.isArray(reported) || reported.length !== wanted.length) return false;
  return wanted.every((w, i) => reported[i]?.url === w.url && !!reported[i]?.key === !!w.key);
}

export { hostOf };
