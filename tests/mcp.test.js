import { test } from "node:test";
import assert from "node:assert/strict";
import { unwrapJsonString, toolLabel, sseEvents, McpClient } from "../web/mcp.js";

test("unwraps a JSON string literal into real lines", () => {
  assert.equal(unwrapJsonString('"Top stories\\n\\n1. A \\"quoted\\" headline"'), 'Top stories\n\n1. A "quoted" headline');
});

test("leaves plain text alone", () => {
  assert.equal(unwrapJsonString("50.00 EUR = 53.52 USD"), "50.00 EUR = 53.52 USD");
  assert.equal(unwrapJsonString('He said "hi" and "bye"'), 'He said "hi" and "bye"');
});

test("leaves non-string JSON and malformed quotes alone", () => {
  assert.equal(unwrapJsonString('"not \\x valid"'), '"not \\x valid"');
  assert.equal(unwrapJsonString('"'), '"');
  assert.equal(unwrapJsonString(""), "");
  assert.equal(unwrapJsonString(undefined), undefined);
});

test("unwraps Home Assistant's {\"result\": \"…\"} wrapper", () => {
  assert.equal(unwrapJsonString('{"result": "Live Context:\\n- names: Angel\\n  state: \'off\'"}'),
    "Live Context:\n- names: Angel\n  state: 'off'");
  assert.equal(unwrapJsonString('{"result": "x", "other": 1}'), '{"result": "x", "other": 1}');
  assert.equal(unwrapJsonString('{"result": {"a": 1}}'), '{"result": {"a": 1}}');
});

test("tool labels for the status line", () => {
  assert.equal(toolLabel("web_search"), "web search");
  assert.equal(toolLabel("media_player__HassSetVolume"), "set volume");
  assert.equal(toolLabel("homeassistant__GetLiveContext"), "get live context");
  assert.equal(toolLabel("todo__get_items"), "get items");
  assert.equal(toolLabel("intent__HassTurnOn"), "turn on");
});

// A fetch body that arrives in the given pieces.
const body = (...parts) => new ReadableStream({
  start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); },
});
const collect = async (it) => { const out = []; for await (const e of it) out.push(e); return out; };

test("SSE: events split across reads, CRLF lines, multi-line data, unnamed = message", async () => {
  const evs = await collect(sseEvents(body(
    "event: endpoint\r\ndata: /mcp/message?sessionId=1\r\n\r\n",
    "data: {\"a\":", "1}\n\n",
    ": a comment\nevent: message\ndata: line one\ndata: line two\n\n",
    "data: no blank line at the end",
  )));
  assert.deepEqual(evs, [
    { event: "endpoint", data: "/mcp/message?sessionId=1" },
    { event: "message", data: '{"a":1}' },
    { event: "message", data: "line one\nline two" },
  ]);
});

test("MCP: the key goes on the stream and on every POST", async () => {
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.location ??= { href: "http://localhost/" };
  let push;
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url: String(url), method: opts.method || "GET", headers: opts.headers });
    if (!opts.method) {                                   // the SSE stream
      return new Response(new ReadableStream({ start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode("event: endpoint\ndata: /mcp/message?sessionId=7\n\n"));
        push = (msg) => c.enqueue(enc.encode(`event: message\ndata: ${JSON.stringify(msg)}\n\n`));
      } }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    const msg = JSON.parse(opts.body);
    if (msg.id != null) setTimeout(() => push({ jsonrpc: "2.0", id: msg.id,
      result: msg.method === "tools/list" ? { tools: [{ name: "t" }] } : {} }), 0);
    return new Response("", { status: 202 });
  };
  try {
    const c = new McpClient("http://box:8282/voice/sse", { key: "X-API-Key: s3cret", timeoutMs: 2000 });
    const tools = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["t"]);
    c.close();
    assert.ok(seen.length >= 3);
    for (const r of seen) assert.equal(r.headers["X-API-Key"], "s3cret", `${r.method} ${r.url}`);
    assert.equal(seen[1].url, "http://box:8282/mcp/message?sessionId=7");
  } finally { globalThis.fetch = realFetch; }
});

test("MCP: a refused stream says why (401: wrong key)", async () => {
  const realFetch = globalThis.fetch;
  globalThis.location ??= { href: "http://localhost/" };
  globalThis.fetch = async () => new Response("no", { status: 401 });
  try {
    const c = new McpClient("http://box:8282/voice/sse", { key: "bad", timeoutMs: 2000 });
    await assert.rejects(c.listTools(), /HTTP 401/);
  } finally { globalThis.fetch = realFetch; }
});
