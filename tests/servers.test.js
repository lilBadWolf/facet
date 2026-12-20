import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelServers, kindOf, movedTo, deviceSettings, withoutKeys, defaultModel, ordered, boardServers,
  sameServers, renameServer, toolsFor, toolsMode, serverEntry } from "../web/servers.js";
import { authHeaders } from "../web/auth.js";
import { settingsFrom, settingsToSave, packServers, adoptLegacyPicks } from "../web/store.js";

const MAC = "http://192.168.1.20:1234/v1", BOX = "http://192.168.1.30:8000/v1";

const PI = "http://192.168.1.77:1234/v1";
const MAC_MODELS = [{ id: "qwen4", kind: "chat", vision: true }, { id: "parakeet-ultra-mlx", kind: "stt" },
  { id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", kind: "tts" }];
const PI_MODELS = [{ id: "qwen3-vl-2b", kind: "chat", vision: true }, { id: "parakeet-tdt-0.6b-v3", kind: "stt" },
  { id: "pocket-tts", kind: "tts" }, { id: "pocket-tts-fast", kind: "tts" }];
const DEFAULTS = { chat: "qwen4", stt: "parakeet-ultra-mlx" };

// The Mac (omlx) and piMCP, each answering unless told otherwise.
function macAndPi(extra = {}, { mac = true, pi = true } = {}) {
  const hub = new ModelServers({ servers: [{ url: MAC, key: "k" }, { url: PI, key: "", tts: "pocket-tts" }], ...extra }, DEFAULTS);
  hub.state.set(MAC, mac ? { ok: true, models: MAC_MODELS } : { ok: false, error: "no answer", models: [] });
  hub.state.set(PI, pi ? { ok: true, models: PI_MODELS } : { ok: false, error: "no answer", models: [] });
  hub.checked = true;
  return hub;
}

test("everything goes to one server, with that server's own picks", () => {
  const hub = macAndPi();
  assert.equal(hub.active.url, MAC);
  assert.equal(hub.url("/chat/completions"), MAC + "/chat/completions");
  assert.deepEqual(hub.headers(hub.active), { Authorization: "Bearer k" });
  assert.equal(hub.modelFor("chat"), "qwen4");
  assert.equal(hub.modelFor("tts"), "Qwen3-TTS-12Hz-0.6B-Base-8bit");     // no pick: the Base model
  assert.deepEqual(hub.ids("tts"), ["Qwen3-TTS-12Hz-0.6B-Base-8bit"]);  // only the active server's
  const pi = hub.list[1];
  assert.equal(hub.modelFor("tts", pi), "pocket-tts");                  // its pick
  assert.equal(hub.modelFor("chat", pi), "qwen3-vl-2b");                // the pack's isn't there: its own
  assert.equal(hub.modelFor("stt", pi), "parakeet-tdt-0.6b-v3");
});

test("a server's default voice is only ever Qwen3-TTS Base, never another speech model", () => {
  assert.equal(defaultModel("tts", ["pocket-tts", "kokoro"]), null);
  assert.equal(defaultModel("tts", ["kokoro", "Qwen3-TTS-12Hz-1.7B-Base-8bit"]), "Qwen3-TTS-12Hz-1.7B-Base-8bit");
  assert.equal(defaultModel("chat", ["a", "qwen4"], "qwen4"), "qwen4");
  assert.equal(defaultModel("chat", null, "qwen4"), "qwen4");          // not checked: the pack's
});

test("without fallback a device uses its primary alone, even when it's down", () => {
  const hub = macAndPi({ order: [PI, MAC] }, { pi: false });
  assert.equal(hub.active.url, PI);
  assert.deepEqual(hub.inUse.map((s) => s.url), [PI]);
  assert.equal(hub.anyOk, false);
  assert.equal(hub.onFallback, false);
});

test("with fallback, the first in the order that answers; back to the primary when it does", () => {
  const hub = macAndPi({ fallback: true }, { mac: false });
  assert.equal(hub.active.url, PI);
  assert.equal(hub.onFallback, true);
  assert.equal(hub.modelFor("tts"), "pocket-tts");
  hub.state.set(MAC, { ok: true, models: MAC_MODELS });
  assert.equal(hub.active.url, MAC);
  assert.equal(hub.onFallback, false);
});

test("a server left out of the order is off for that device", () => {
  const hub = macAndPi({ order: [MAC], fallback: true }, { mac: false });
  assert.equal(hub.active.url, MAC);                                    // the Pi isn't this device's
  assert.deepEqual(ordered(hub.list, [PI, "http://gone/v1", MAC]).map((s) => s.url), [PI, MAC]);
});

test("failover: a failed request checks again and moves on; nothing to move to without fallback", async () => {
  const answers = { [MAC]: false, [PI]: true };
  globalThis.fetch = async (url) => {
    const up = Object.entries(answers).find(([u]) => url.startsWith(u))?.[1];
    if (!up) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: [{ id: "qwen3-vl-2b", model_type: "vlm" }] }));
  };
  try {
    const hub = macAndPi({ fallback: true });
    assert.equal(await hub.failover(MAC), true);
    assert.equal(hub.active.url, PI);
    const alone = macAndPi();
    assert.equal(await alone.failover(MAC), false);
    assert.equal(alone.active.url, MAC);
  } finally {
    delete globalThis.fetch;
  }
});

test("before any check, everything goes to the primary", () => {
  const hub = new ModelServers({ servers: [{ url: MAC, key: "" }, { url: BOX, key: "" }] });
  assert.equal(hub.active.url, MAC);
  assert.equal(hub.ids("tts"), null);
  assert.throws(() => new ModelServers({ servers: [] }).url("/x"), /No model server/);
});

test("a board's list: its order, keys, and the defaults spelled out; compared with what it reports", () => {
  const hub = macAndPi();
  const one = boardServers(hub, [PI, MAC]);                             // no fallback: just the primary
  assert.deepEqual(one, [{ url: PI, key: "", chat: "qwen3-vl-2b", stt: "parakeet-tdt-0.6b-v3", tts: "pocket-tts" }]);
  const both = boardServers(hub, [MAC, PI], true);
  assert.deepEqual(both.map((s) => s.url), [MAC, PI]);
  assert.equal(both[0].key, "k");
  assert.equal(both[0].tts, "Qwen3-TTS-12Hz-0.6B-Base-8bit");
  const reported = both.map(({ key, ...r }) => ({ ...r, key: !!key }));  // boards never give keys back
  assert.ok(sameServers(reported, both));
  assert.ok(!sameServers(reported.slice().reverse(), both));
  assert.ok(!sameServers([{ ...reported[0], tts: "kokoro" }, reported[1]], both));
  assert.ok(!sameServers(undefined, both));
});

test("a device's tools: all, the short list, or none", () => {
  const tools = ["web_search", "get_weather", "plex_on_deck"].map((name) => ({ type: "function", function: { name } }));
  const few = ["get_weather", "web_search"];
  assert.equal(toolsFor("all", tools, few).length, 3);
  assert.deepEqual(toolsFor("few", tools, few).map((t) => t.function.name), ["web_search", "get_weather"]);
  assert.deepEqual(toolsFor("none", tools, few), []);
  assert.equal(toolsFor("few", tools, undefined).length, 3);   // a pack without the list
  // This computer's choice, else the pack's tools.mode, else all.
  assert.equal(toolsMode({ tools: { mode: "few" } }, null), "few");
  assert.equal(toolsMode({ tools: { mode: "few" } }, "all"), "all");
  assert.equal(toolsMode({}, null), "all");
  assert.equal(toolsMode({}, "bogus"), "all");
  assert.equal(serverEntry({ url: "x", tools: "few" }).tools, undefined);
});

test("a moved server keeps its picks and its place in the order", () => {
  const settings = { servers: [{ url: MAC, tts: "x" }, { url: PI }], order: [PI, MAC] };
  renameServer(settings, MAC, "http://192.168.1.88:1234/v1");
  assert.equal(settings.servers[0].url, "http://192.168.1.88:1234/v1");
  assert.equal(settings.servers[0].tts, "x");
  assert.deepEqual(settings.order, [PI, "http://192.168.1.88:1234/v1"]);
});

test("an old save's picks move onto the server holding each model, once", () => {
  const saved = { servers: [{ url: MAC, key: "k" }, { url: PI }], llmModel: "qwen4", ttsModel: "pocket-tts", routes: { tts: PI } };
  const pk = { settings: { omlx: { base_url: MAC } } };
  const settings = settingsFrom(saved, pk);
  assert.deepEqual(settings.legacy, { chat: "qwen4", stt: "", tts: "pocket-tts", routes: { tts: PI } });
  assert.equal(settingsToSave(settings, pk).ttsModel, "pocket-tts");    // kept until it's placed
  const hub = new ModelServers(settings, DEFAULTS);
  assert.equal(adoptLegacyPicks(settings, hub), false);                 // not checked yet: wait
  hub.state.set(MAC, { ok: true, models: MAC_MODELS });
  hub.state.set(PI, { ok: true, models: PI_MODELS });
  hub.checked = true;
  assert.equal(adoptLegacyPicks(settings, hub), true);
  assert.equal(settings.servers[0].chat, "qwen4");
  assert.equal(settings.servers[1].tts, "pocket-tts");
  assert.equal(settings.servers[0].tts, "");
  const out = settingsToSave(settings, pk);
  assert.equal(out.ttsModel, undefined);
  assert.equal(out.routes, undefined);
});

test("a server that moved is found by its models", () => {
  const seen = { [MAC]: ["qwen4", "Qwen3-TTS-12Hz-0.6B-Base-8bit"] };
  globalThis.localStorage = { getItem: () => JSON.stringify(seen), setItem() {} };
  try {
    const found = [
      { url: "http://192.168.1.50:1234/v1", models: ["qwen4", "Qwen3-TTS-12Hz-0.6B-Base-8bit", "whisper"] },
      { url: BOX, models: ["Qwen3-TTS-12Hz-0.6B-Base-8bit"] },
    ];
    assert.equal(movedTo(MAC, found), "http://192.168.1.50:1234/v1");
    assert.equal(movedTo(MAC, [...found, { url: "http://192.168.1.51:1234/v1", models: ["qwen4", "Qwen3-TTS-12Hz-0.6B-Base-8bit"] }]), null);   // two candidates: ask
    assert.equal(movedTo("http://never-seen/v1", found), null);
  } finally {
    delete globalThis.localStorage;
  }
});

const pack = { settings: { omlx: { base_url: MAC, api_key: "" }, tts: { base_url: BOX }, tools: { url: "http://t/sse" } } };

test("settings: the pack's servers by default, an old single server carried over", () => {
  assert.deepEqual(packServers(pack).map((s) => s.url), [MAC, BOX]);
  assert.deepEqual(settingsFrom({}, pack).servers.map((s) => s.url), [MAC, BOX]);
  const bare = { chat: "", stt: "", tts: "" };
  assert.deepEqual(settingsFrom({ baseUrl: "http://old/v1", apiKey: "x" }, pack).servers, [{ url: "http://old/v1", key: "x", ...bare }]);
  assert.deepEqual(settingsFrom({}, pack, new URLSearchParams("server=http://q/v1")).servers, [{ url: "http://q/v1", key: "", ...bare }]);
});

test("settings: defaults aren't saved, so they keep following the pack", () => {
  const s = settingsFrom({}, pack);
  const out = settingsToSave(s, pack);
  assert.equal(out.servers, undefined);
  assert.equal(out.toolServers, undefined);
  s.servers.push({ url: "http://third/v1", key: "" });
  assert.equal(settingsToSave(s, pack).servers.length, 3);
});

test("the device's pack: one main server, this app's active one, with its picks", () => {
  const base = { omlx: { base_url: "http://old/v1" }, llm: { model: "qwen4" }, stt: { model: "parakeet-ultra-mlx" }, tts: { model: "Qwen3-TTS-12Hz-0.6B-Base-8bit", base_url: "http://stale/v1" } };
  const out = deviceSettings(base, macAndPi({ fallback: true }, { mac: false }));
  assert.equal(out.omlx.base_url, PI);
  assert.equal(out.tts.model, "pocket-tts");
  assert.equal(out.llm.model, "qwen3-vl-2b");
  assert.equal(out.tts.base_url, undefined);                   // no per-job servers any more
  assert.equal(base.tts.base_url, "http://stale/v1");          // the pack itself is untouched
  const none = new ModelServers({ servers: [{ url: MAC, key: "" }] });
  none.state.set(MAC, { ok: false, models: [] });
  assert.deepEqual(deviceSettings(base, none), base);          // unreachable: leave it alone
});

test("keys: a plain key is a Bearer token, \"Name: value\" is that header", () => {
  assert.deepEqual(authHeaders(""), {});
  assert.deepEqual(authHeaders(undefined), {});
  assert.deepEqual(authHeaders("  sk-abc "), { Authorization: "Bearer sk-abc" });
  assert.deepEqual(authHeaders("X-API-Key: s3cret"), { "X-API-Key": "s3cret" });
  assert.deepEqual(authHeaders("Authorization: Basic dTpw"), { Authorization: "Basic dTpw" });
  assert.deepEqual(authHeaders("user:pass"), { Authorization: "Bearer user:pass" });   // no space: a key
  assert.deepEqual(authHeaders("my key: x"), { Authorization: "Bearer my key: x" });   // not a header name
  const hub = macAndPi();
  assert.deepEqual(hub.headers(hub.list[0], { "Content-Type": "application/json" }),
    { Authorization: "Bearer k", "Content-Type": "application/json" });
  assert.deepEqual(hub.headers(hub.list[1]), {});
});

test("the device's pack carries each server's key, and the tool server in use and its key", () => {
  const base = { omlx: { base_url: "http://old/v1", api_key: "" }, llm: { model: "qwen4" }, stt: { model: "parakeet-ultra-mlx" },
    tts: { model: "Qwen3-TTS-12Hz-0.6B-Base-8bit" }, tools: { url: "http://pack/sse", allow: [] } };
  const hub = new ModelServers({ servers: [{ url: MAC, key: "mac-key" }, { url: BOX, key: "X-API-Key: box" }] });
  hub.state.set(MAC, { ok: true, models: MAC_MODELS });
  hub.state.set(BOX, { ok: true, models: [{ id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", kind: "tts" }] });
  hub.checked = true;
  const out = deviceSettings(base, hub, { url: "http://box:8282/voice/sse", key: "mcp-key" });
  assert.equal(out.omlx.api_key, "mac-key");
  assert.equal(out.llm.api_key, undefined);                   // on the main server: its key
  assert.deepEqual(out.tools, { url: "http://box:8282/voice/sse", allow: [], api_key: "mcp-key" });
  // No tool server: tools off, no key.
  assert.deepEqual(deviceSettings(base, hub, null).tools, { url: "", allow: [] });
  assert.equal(deviceSettings(base, hub, { url: "http://pi:8282/voice/mcp", key: "" }).tools.api_key, undefined);
  assert.equal(deviceSettings(base, hub).tools.url, "http://pack/sse");   // none given: the pack's
  // The tool server goes even when no model server answered.
  const down = new ModelServers({ servers: [{ url: MAC, key: "" }] });
  down.state.set(MAC, { ok: false, models: [] });
  assert.equal(deviceSettings(base, down, { url: "http://box:8282/voice/mcp", key: "mcp-key" }).tools.api_key, "mcp-key");
  // An export keeps none of them.
  const bare = withoutKeys(out);
  for (const part of ["omlx", "llm", "stt", "tts", "tools"]) assert.ok(!bare[part]?.api_key, part);
  assert.equal(out.omlx.api_key, "mac-key");                   // withoutKeys copies
});

test("settings: tool servers, from the pack, an older single MCP server, or ?mcp=", () => {
  const p = { ...pack, settings: { ...pack.settings, tools: { url: "http://pack:8282/voice/sse" } } };
  assert.deepEqual(settingsFrom({}, p).toolServers, [{ url: "http://pack:8282/voice/sse", key: "" }]);
  assert.deepEqual(settingsFrom({ mcpKey: "abc" }, p).toolServers, [{ url: "http://pack:8282/voice/sse", key: "abc" }]);
  assert.deepEqual(settingsFrom({ mcpUrl: "http://box:8282/voice/mcp", mcpKey: "k" }, p).toolServers, [{ url: "http://box:8282/voice/mcp", key: "k" }]);
  assert.deepEqual(settingsFrom({ mcpUrl: "" }, p).toolServers, []);                       // tools were off
  assert.deepEqual(settingsFrom({}, p, new URLSearchParams("mcp=http://q/mcp")).toolServers, [{ url: "http://q/mcp", key: "" }]);
  // The pack's default isn't saved; a list of its own is, with this computer's order and fallback.
  const s = settingsFrom({}, p);
  const out = settingsToSave(s, p);
  assert.equal(out.toolServers, undefined);
  assert.equal(out.mcpUrl, undefined);
  assert.equal(out.mcpKey, undefined);
  s.toolServers.push({ url: "http://pi:8282/voice/mcp", key: "" });
  Object.assign(s, { toolOrder: ["http://pi:8282/voice/mcp"], toolFallback: true });
  const again = settingsFrom(settingsToSave(s, p), p);
  assert.equal(again.toolServers.length, 2);
  assert.deepEqual(again.toolOrder, ["http://pi:8282/voice/mcp"]);
  assert.equal(again.toolFallback, true);
  assert.equal(settingsFrom({ mcpUrl: "http://a/mcp" }, p, new URLSearchParams("mcp=")).toolServers.length, 0);
});
