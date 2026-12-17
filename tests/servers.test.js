import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelServers, kindOf, movedTo, deviceSettings } from "../web/servers.js";
import { settingsFrom, settingsToSave, packServers } from "../web/store.js";

const MAC = "http://192.168.1.20:1234/v1", BOX = "http://192.168.1.30:8000/v1";

// Two servers: chat + speech-to-text + Qwen3-TTS on the Mac, Qwen3-TTS alone on the box.
function twoServers(routes = {}) {
  const hub = new ModelServers({ servers: [{ url: MAC, key: "k" }, { url: BOX, key: "" }], routes });
  hub.state.set(MAC, { ok: true, models: [
    { id: "qwen4", kind: "chat" }, { id: "parakeet-ultra-mlx", kind: "stt" }, { id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", kind: "tts" }] });
  hub.state.set(BOX, { ok: true, models: [{ id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", kind: "tts" }, { id: "tts-1", kind: "tts" }] });
  hub.checked = true;
  return hub;
}

test("model kinds come from omlx's tags, else from the name", () => {
  assert.equal(kindOf({ id: "qwen4", model_type: "vlm" }), "chat");
  assert.equal(kindOf({ id: "parakeet-ultra-mlx", model_type: "audio_stt" }), "stt");
  assert.equal(kindOf({ id: "Qwen3-TTS-12Hz-0.6B-Base-8bit", model_type: "audio_tts" }), "tts");
  assert.equal(kindOf({ id: "qwen3-embed", model_type: "embedding" }), "other");
  assert.equal(kindOf({ id: "MarkItDown", model_type: "markitdown" }), "other");
  assert.equal(kindOf({ id: "tts-1" }), "tts");                 // an OpenAI-style server: no tags
  assert.equal(kindOf({ id: "whisper-large-v3" }), "stt");
  assert.equal(kindOf({ id: "llama3.2:3b" }), "chat");          // Ollama
  assert.equal(kindOf({ id: "nomic-embed-text" }), "other");
});

test("each request goes to the server that holds its model", () => {
  const hub = twoServers();
  assert.equal(hub.serverFor("qwen4", "chat").url, MAC);
  assert.equal(hub.serverFor("tts-1", "tts").url, BOX);
  assert.equal(hub.serverFor("Qwen3-TTS-12Hz-0.6B-Base-8bit", "tts").url, MAC);       // on both: the first server
  assert.equal(hub.url("qwen4", "/chat/completions", "chat"), MAC + "/chat/completions");
  assert.deepEqual(hub.headers(hub.serverFor("qwen4", "chat")), { Authorization: "Bearer k" });
  assert.deepEqual(hub.ids("tts"), ["Qwen3-TTS-12Hz-0.6B-Base-8bit", "tts-1"]);
});

test("a pinned server wins when it has the model, and is skipped when it doesn't", () => {
  const hub = twoServers({ tts: BOX, chat: BOX });
  assert.equal(hub.serverFor("Qwen3-TTS-12Hz-0.6B-Base-8bit", "tts").url, BOX);
  assert.equal(hub.serverFor("qwen4", "chat").url, MAC);       // the box has no qwen4
});

test("a pinned server that's down is still used: no quiet switch to another machine", () => {
  const hub = twoServers({ tts: BOX });
  hub.state.set(BOX, { ok: false, error: "no answer", models: [] });
  assert.equal(hub.serverFor("Qwen3-TTS-12Hz-0.6B-Base-8bit", "tts").url, BOX);
});

test("before any check, requests go to the first server", () => {
  const hub = new ModelServers({ servers: [{ url: MAC, key: "" }, { url: BOX, key: "" }] });
  assert.equal(hub.serverFor("qwen4", "chat").url, MAC);
  assert.equal(hub.ids("tts"), null);
  assert.throws(() => new ModelServers({ servers: [] }).url("qwen4", "/x", "chat"), /No model server/);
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
  assert.deepEqual(settingsFrom({ baseUrl: "http://old/v1", apiKey: "x" }, pack).servers, [{ url: "http://old/v1", key: "x" }]);
  assert.deepEqual(settingsFrom({}, pack, new URLSearchParams("server=http://q/v1")).servers, [{ url: "http://q/v1", key: "" }]);
});

test("settings: defaults aren't saved, so they keep following the pack", () => {
  const s = settingsFrom({}, pack);
  const out = settingsToSave(s, pack);
  assert.equal(out.servers, undefined);
  assert.equal(out.mcpUrl, undefined);
  s.servers.push({ url: "http://third/v1", key: "" });
  assert.equal(settingsToSave(s, pack).servers.length, 3);
});

test("the device's pack: the chat server is the main one, voice gets its own when it's elsewhere", () => {
  const base = { omlx: { base_url: "http://old/v1" }, llm: { model: "qwen4" }, stt: { model: "parakeet-ultra-mlx" }, tts: { model: "Qwen3-TTS-12Hz-0.6B-Base-8bit", base_url: "http://stale/v1" } };
  const routed = twoServers({ tts: BOX });
  const out = deviceSettings(base, { routes: { tts: BOX } }, routed);
  assert.equal(out.omlx.base_url, MAC);
  assert.equal(out.tts.base_url, BOX);
  assert.equal(out.tts.model, "Qwen3-TTS-12Hz-0.6B-Base-8bit");     // the voice model, as the app uses
  assert.equal(out.llm.base_url, undefined);
  assert.equal(out.stt.base_url, undefined);
  assert.equal(base.tts.base_url, "http://stale/v1");          // the pack itself is untouched
  const one = deviceSettings(base, {}, twoServers());           // all on the Mac: no per-job URLs
  assert.equal(one.tts.base_url, undefined);
  const none = new ModelServers({ servers: [{ url: MAC, key: "" }] });
  none.state.set(MAC, { ok: false, models: [] });
  assert.deepEqual(deviceSettings(base, {}, none), base);      // unreachable: leave it alone
});
