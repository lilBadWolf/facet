import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolServers, boardTools, sameTools, primaryTool, packTools, originOf } from "../web/toolservers.js";

const BOX = "http://192.168.1.10:8282/voice/mcp";
const PI = "http://192.168.1.77:8282/voice/mcp";

function hub(extra = {}, up = { [BOX]: true, [PI]: true }) {
  const h = new ToolServers({ toolServers: [{ url: BOX, key: "box-key" }, { url: PI, key: "" }], ...extra });
  for (const [u, ok] of Object.entries(up)) h.state.set(u, ok ? { ok: true } : { ok: false, error: "no answer" });
  h.checked = true;
  return h;
}

test("tool servers: the primary alone unless fallback is on", () => {
  assert.deepEqual(hub().inUse.map((s) => s.url), [BOX]);
  assert.deepEqual(hub({ toolFallback: true }).inUse.map((s) => s.url), [BOX, PI]);
  assert.deepEqual(hub({ toolOrder: [PI, BOX], toolFallback: true }).inUse.map((s) => s.url), [PI, BOX]);
  assert.deepEqual(hub({ toolOrder: [PI] }).inUse.map((s) => s.url), [PI]);         // the box is off here
  assert.equal(hub({ toolOrder: [PI] }).url, PI);
});

test("tool servers: with fallback, the first that answers, and its key and origin", () => {
  const h = hub({ toolFallback: true }, { [BOX]: false, [PI]: true });
  assert.equal(h.url, PI);
  assert.equal(h.key, "");
  assert.equal(h.origin, "http://192.168.1.77:8282");
  assert.equal(h.onFallback, true);
  // Without fallback a dead primary stays in use (its error says why).
  const one = hub({}, { [BOX]: false, [PI]: true });
  assert.equal(one.url, BOX);
  assert.equal(one.anyOk, false);
  assert.equal(one.key, "box-key");
});

test("tool servers: failover moves to the next that answers, and only with somewhere to go", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === BOX) throw new TypeError("Failed to fetch");
    return new Response("{}", { status: 400 });                // no session yet: still answering
  };
  try {
    const h = hub({ toolFallback: true });
    assert.equal(await h.failover(BOX), true);
    assert.equal(h.url, PI);
    assert.equal(h.state.get(BOX).ok, false);
    assert.equal(await hub().failover(BOX), false);           // no fallback: stays put
  } finally { globalThis.fetch = realFetch; }
});

test("tool servers: a refused key counts as not answering", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 401 });
  try {
    const h = new ToolServers({ toolServers: [{ url: BOX, key: "wrong" }] });
    await h.refresh();
    assert.equal(h.state.get(BOX).ok, false);
    assert.match(h.state.get(BOX).error, /key/);
  } finally { globalThis.fetch = realFetch; }
});

test("tool servers: a board's list, and whether it's behind", () => {
  const h = hub();
  assert.deepEqual(boardTools(h, [PI, BOX]), [{ url: PI, key: "" }]);              // no fallback: just the one
  const both = boardTools(h, [PI, BOX], true);
  assert.deepEqual(both, [{ url: PI, key: "" }, { url: BOX, key: "box-key" }]);
  assert.equal(sameTools([{ url: PI, key: false }, { url: BOX, key: true }], both), true);
  assert.equal(sameTools([{ url: PI, key: false }, { url: BOX, key: false }], both), false);   // key added since
  assert.equal(sameTools([{ url: BOX, key: true }, { url: PI, key: false }], both), false);    // order changed
  assert.equal(sameTools(undefined, both), false);                                          // older firmware
});

test("tool servers: the pack's, the primary, and origins", () => {
  assert.deepEqual(packTools({ settings: { tools: { url: BOX } } }), [{ url: BOX, key: "" }]);
  assert.deepEqual(packTools({ settings: {} }), []);
  assert.equal(primaryTool({ toolServers: [{ url: BOX }, { url: PI }], toolOrder: [PI] }).url, PI);
  assert.equal(primaryTool({ toolServers: [] }), null);
  assert.equal(originOf("http://toolbox.local:8282/voice/sse"), "http://toolbox.local:8282");
  assert.equal(originOf(""), "");
});

test("tool servers: a JSON-RPC result from a JSON or an SSE body", async () => {
  const { rpcResult } = await import("../web/toolservers.js");
  assert.deepEqual(rpcResult('{"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"}]}}'), { tools: [{ name: "a" }] });
  assert.deepEqual(rpcResult('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n\n'), { tools: [] });
  assert.equal(rpcResult('{"jsonrpc":"2.0","id":2,"error":{"message":"no"}}'), null);
  assert.equal(rpcResult(""), null);
});
