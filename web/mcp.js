// Minimal MCP client for the browser: lists and calls tools on an MCP server on the LAN.
// Two transports:
//   - SSE (URL ends in /sse): GET opens an event stream whose first "endpoint" event says
//     where to POST JSON-RPC; responses come back on the stream. Read with fetch, not
//     EventSource, which can't send a key.
//   - Streamable HTTP (anything else): POST JSON-RPC, the response is JSON or a short SSE body.
// The server must allow this page's origin (CORS), and the key's header if one is set.
// See docs/tools.md.

import { authHeaders } from "./auth.js";

const PROTOCOL = "2025-03-26";
const CLIENT = { name: "facet", version: "1.0" };

export class McpClient {
  constructor(url, { timeoutMs = 20000, key = "" } = {}) {
    this.url = url;
    this.auth = authHeaders(key);
    this.timeoutMs = timeoutMs;
    this.sse = /\/sse\/?$/.test(new URL(url, location.href).pathname);
    this.ready = null;              // Promise of the initialized session
    this.pending = new Map();       // id -> {resolve, reject}
    this.nextId = 1;
  }

  // ---- public ---------------------------------------------------------------
  async listTools() {
    const tools = [];
    let cursor;
    do {
      const r = await this.request("tools/list", cursor ? { cursor } : {});
      tools.push(...(r.tools || []));
      cursor = r.nextCursor;
    } while (cursor);
    return tools;
  }

  // Returns the tool's text output (image/binary content is summarized, not passed on).
  async callTool(name, args, signal) {
    return (await this.callToolParts(name, args, signal)).text;
  }

  // The text, and any pictures as data URLs (camera_look answers with one).
  async callToolParts(name, args, signal) {
    const r = await this.request("tools/call", { name, arguments: args || {} }, signal);
    // Changes to how this Facet itself works (eyebot_use: which EyeBot it speaks and listens through).
    const own = (c) => c.type === "resource" && c.resource?.uri === "facet:eyebot";
    const eyebot = (r.content || []).filter(own).map((c) => { try { return JSON.parse(c.resource.text); } catch { return undefined; } })[0];
    const parts = (r.content || []).filter((c) => !own(c));
    const text = parts
      .map((c) => (c.type === "text" ? unwrapJsonString(c.text) : c.type === "image" ? "" : `[${c.type} content omitted]`))
      .filter((t, i) => t || parts[i].type !== "image")
      .join("\n").trim();
    if (r.isError) throw new Error(text || `${name} failed`);
    const images = parts.filter((c) => c.type === "image" && c.data)
      .map((c) => `data:${c.mimeType || "image/jpeg"};base64,${c.data}`);
    return eyebot === undefined ? { text, images } : { text, images, eyebot };
  }

  close() {
    this.stream?.abort();
    this.stream = null;
    this.ready = null;
    for (const p of this.pending.values()) p.reject(new Error("MCP connection closed"));
    this.pending.clear();
  }

  // ---- JSON-RPC ---------------------------------------------------------------
  async request(method, params, signal) {
    await this.connect();
    try {
      return await this.send(method, params, signal);
    } catch (e) {
      if (e.name === "AbortError" || !e.retry) throw e;
      this.close();                 // the session died (server restart etc.): reconnect once
      await this.connect();
      return this.send(method, params, signal);
    }
  }

  connect() {
    return (this.ready ||= this.open().catch((e) => { this.close(); throw e; }));
  }

  async open() {
    if (this.sse) this.endpoint = await this.openStream();
    else this.endpoint = this.url;
    await this.send("initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT });
    await this.notify("notifications/initialized");
  }

  // Opens the SSE stream and resolves to the POST endpoint from its first "endpoint" event.
  // Later events carry the replies. If the stream drops, the client resets and the next
  // request reconnects. An HTTP error (401: wrong key) is kept in the message.
  openStream() {
    return new Promise((resolve, reject) => {
      const ctl = (this.stream = new AbortController());
      const timer = setTimeout(() => { reject(new Error(`MCP: no endpoint from ${this.url}`)); ctl.abort(); }, this.timeoutMs);
      let connected = false;
      const fail = (e) => {
        clearTimeout(timer);
        if (!connected) reject(e);
        else if (this.stream === ctl) this.close();   // dropped later: the next request reconnects
      };
      fetch(this.url, { headers: { Accept: "text/event-stream", ...this.auth }, signal: ctl.signal })
        .then(async (r) => {
          if (!r.ok) throw new Error(`can't connect to ${this.url} (HTTP ${r.status})`);
          for await (const ev of sseEvents(r.body)) {
            if (ev.event === "endpoint" && !connected) {
              connected = true;
              clearTimeout(timer);
              resolve(new URL(ev.data, this.url).href);
            } else if (ev.event === "message") this.dispatch(ev.data);
          }
          fail(new Error(`MCP: ${this.url} closed the stream`));
        })
        .catch((e) => {
          if (e.name === "AbortError" && connected) return;   // close() ended it
          fail(e instanceof TypeError ? new Error(`can't connect to ${this.url}`) : e);
        });
    });
  }

  dispatch(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    const p = msg.id != null && this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`MCP ${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  }

  async notify(method, params) {
    await this.post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  send(method, params, signal) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const done = (fn) => (v) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); fn(v); };
      const onAbort = () => { this.pending.delete(id); done(reject)(new DOMException("Aborted", "AbortError")); };
      const timer = setTimeout(() => { this.pending.delete(id); done(reject)(new Error(`MCP ${method} timed out`)); }, this.timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.post({ jsonrpc: "2.0", id, method, params }, signal).catch((e) => {
        const p = this.pending.get(id);
        if (p) { this.pending.delete(id); p.reject(e); }
      });
    });
  }

  async post(msg, signal) {
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...this.auth };
    if (this.session) headers["Mcp-Session-Id"] = this.session;
    const r = await fetch(this.endpoint, { method: "POST", headers, body: JSON.stringify(msg), signal });
    if (!r.ok) {
      const err = new Error(`MCP HTTP ${r.status}`);
      err.retry = r.status === 404 || r.status === 400;   // unknown/expired session
      throw err;
    }
    if (this.sse) return;                                  // the reply arrives on the stream
    this.session = r.headers.get("Mcp-Session-Id") || this.session;
    const type = r.headers.get("Content-Type") || "";
    const body = await r.text();
    if (!body) return;
    if (type.includes("text/event-stream")) {
      for (const line of body.split("\n")) if (line.startsWith("data:")) this.dispatch(line.slice(5).trim());
    } else this.dispatch(body);
  }
}

// Server-sent events from a fetch body: yields { event, data } per event ("message" when the
// event has no name). Multi-line data is joined with newlines, as EventSource does.
export async function* sseEvents(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "", event = "", data = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += value;
    let nl;
    while ((nl = buf.search(/\r?\n/)) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + (buf[nl] === "\r" ? 2 : 1));
      if (!line) {
        if (data.length) yield { event: event || "message", data: data.join("\n") };
        event = ""; data = [];
      } else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
  }
}

// OpenAI-style tool definitions for the chat API, from MCP tool listings.
// Some servers send plain text wrapped in JSON: Spring AI as a string literal
// ("\"Top stories\\n\\n1. …\""), Home Assistant as {"result": "…"}. Unwrap both so the
// model sees real lines, not escapes (which also roughly halves Home Assistant's size).
export function unwrapJsonString(text) {
  const t = (text || "").trim();
  const quoted = t.length >= 2 && t[0] === '"' && t[t.length - 1] === '"';
  if (!quoted && !(t.startsWith('{"result"') && t.endsWith("}"))) return text;
  try {
    const v = JSON.parse(t);
    if (typeof v === "string") return v;
    if (v && typeof v.result === "string" && Object.keys(v).length === 1) return v.result;
    return text;
  } catch {
    return text;
  }
}

// A tool name as a short phrase for the status line: "web_search" → "web search",
// Home Assistant's "media_player__HassSetVolume" → "set volume".
export function toolLabel(name) {
  const bare = String(name || "").split("__").pop().replace(/^Hass(?=[A-Z])/, "");
  return bare.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
}

export function toOpenAiTools(tools) {
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: (t.description || "").slice(0, 500),
      parameters: t.inputSchema || { type: "object", properties: {} },
    },
  }));
}
