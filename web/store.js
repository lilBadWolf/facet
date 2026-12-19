// Persona storage: built-in personas from pack.json plus user-made ones from the Persona
// Studio (kept in this browser's localStorage, exportable as JSON).

const KEY = "facet.custom-personas";

export function savedUrl(saved, key) { return saved[key]; }

// ---- settings: one copy for the face page and the Studio --------------------------------
// Saved in localStorage "facet.settings":
//   { servers: [{ url, key }], routes: { chat, stt, tts }, llmModel, sttModel, ttsModel, mcpUrl, mcpKey,
//     facetName, facetRoom, home, adminKey }
// No servers saved = the pack's (so a changed default reaches everyone). Older saves held a
// single { baseUrl, apiKey }: that becomes a one-server list.
const SETTINGS = "facet.settings";

// The pack's model servers: the main one, plus any per-role ones (llm/stt/tts base_url).
export function packServers(pack, key = "") {
  const s = pack.settings;
  const urls = [s.omlx?.base_url, s.llm?.base_url, s.stt?.base_url, s.tts?.base_url].filter(Boolean);
  return [...new Set(urls)].map((url) => ({ url, key: key || s.omlx?.api_key || "" }));
}

export function settingsFrom(saved, pack, qs = new URLSearchParams()) {
  const one = qs.get("server") || qs.get("omlx");          // ?server=URL: just that one, this visit
  const servers = one ? [{ url: one, key: "" }]
    : Array.isArray(saved.servers) && saved.servers.length ? saved.servers.map((s) => ({ url: s.url, key: s.key || "" }))
    : savedUrl(saved, "baseUrl") ? [{ url: saved.baseUrl, key: saved.apiKey || "" }]
    : packServers(pack, saved.apiKey);
  return {
    servers,
    routes: one ? {} : { ...(saved.routes || {}) },    // job -> server url, when a model is on several
    llmModel: saved.llmModel || "",
    sttModel: saved.sttModel || "",
    ttsModel: saved.ttsModel || "",                     // "" = the biggest Qwen3-TTS Base
    // MCP tool server; undefined = the pack default, "" = tools off.
    mcpUrl: qs.get("mcp") ?? savedUrl(saved, "mcpUrl"),
    mcpKey: saved.mcpKey || "",                         // see auth.js for what it sends
    facetName: saved.facetName || "",                   // how the other Facets know this one ("" = Desktop/Browser)
    facetRoom: saved.facetRoom || "",
    home: saved.home || "",                             // the town or area: for weather and places nearby
    adminKey: saved.adminKey || "",                     // the tool server's admin key, for Settings → Integrations
  };
}

export function loadSettings(pack) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(SETTINGS) || "{}"); } catch { /* start fresh */ }
  return settingsFrom(saved, pack, new URLSearchParams(location.search));
}

// What gets stored: defaults are left out, so they keep following the pack.
export function settingsToSave(settings, pack) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const { servers, routes, llmModel, sttModel, ttsModel, mcpUrl, mcpKey, facetName, facetRoom, home, adminKey } = settings;
  return {
    servers: same(servers, packServers(pack)) ? undefined : servers,
    routes, llmModel, sttModel, ttsModel,
    mcpUrl: mcpUrl === (pack.settings.tools?.url ?? "") ? undefined : mcpUrl,
    mcpKey: mcpKey || undefined,
    facetName: facetName || undefined,
    facetRoom: facetRoom || undefined,
    home: home || undefined,
    adminKey: adminKey || undefined,
  };
}

export function saveSettings(settings, pack) {
  localStorage.setItem(SETTINGS, JSON.stringify(settingsToSave(settings, pack)));
}

// Desktop app: no browser right-click menu (Back, Reload, Inspect…) on the face or the Studio.
// Text boxes keep it, for paste. Every page loads this module, so it's set once here.
if (globalThis.window?.__TAURI__) {
  addEventListener("contextmenu", (e) => {
    if (!e.target.closest?.("input, textarea, [contenteditable]")) e.preventDefault();
  });
}

export function loadCustom() {
  try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; }
}

export function saveCustom(list) {
  localStorage.setItem(KEY, JSON.stringify(list));
}

export function upsertCustom(persona) {
  const list = loadCustom().filter((p) => p.id !== persona.id);
  list.push({ ...persona, custom: true });
  saveCustom(list);
}

export function deleteCustom(id) {
  saveCustom(loadCustom().filter((p) => p.id !== id));
}

// pack.json + custom personas (a custom persona with a built-in id overrides it).
export async function loadPack() {
  const pack = await (await fetch("pack.json")).json();
  pack.builtinIds = new Set(pack.personas.map((p) => p.id));
  const custom = loadCustom();
  // An edited built-in keeps its place in the order; brand-new personas go at the end.
  const byId = new Map(custom.map((p) => [p.id, p]));
  pack.personas = [
    // Fields added since it was saved (idle_lines) come from the built-in; an emptied list stays empty.
    ...pack.personas.map((p) => (byId.has(p.id) ? { idle_lines: p.idle_lines, ...byId.get(p.id) } : p)),
    ...custom.filter((p) => !pack.builtinIds.has(p.id)),
  ];
  return pack;
}

export function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "persona";
}

// Save JSON to a file. The desktop app shows its Save dialog (WebView2 ignores download
// links); browsers download it. Resolves to the saved path (desktop), true (browser), or
// null if the user cancelled the dialog.
export async function download(filename, obj) {
  const text = JSON.stringify(obj, null, 1);
  const invoke = window.__TAURI__?.core?.invoke;
  if (invoke) return invoke("save_file", { name: filename, contents: text });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  return true;
}

// Personas switched off in the Studio ("Available in the face") stay saved there but are
// left out of the face: chips, arrow keys and voice switching. The Studio lists them all.
export function onlyAvailable(pack) {
  const on = pack.personas.filter((p) => p.available !== false);
  pack.personas = on.length ? on : pack.personas.slice(0, 1);   // never leave the face empty
  return pack;
}
