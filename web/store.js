// Persona storage: built-in personas from pack.json plus user-made ones from the Persona
// Studio (kept in this browser's localStorage, exportable as JSON).

import { serverEntry } from "./servers.js";
import { toolEntry, packTools } from "./toolservers.js";

const KEY = "facet.custom-personas";

export function savedUrl(saved, key) { return saved[key]; }

// ---- settings: one copy for the face page and the Studio --------------------------------
// Saved in localStorage "facet.settings":
//   { servers: [{ url, key, chat, stt, tts }], order: [url…], fallback,
//     toolServers: [{ url, key }], toolOrder: [url…], toolFallback,
//     facetName, facetRoom, home, adminKey }
// Each server holds its own model picks (servers.js); order and fallback are this computer's.
// Tool servers (toolservers.js) work the same way; none saved = the pack's. Older saves held
// one { mcpUrl, mcpKey } ("" = tools off): that becomes a one-server list (or none).
// No servers saved = the pack's (so a changed default reaches everyone). Older saves held a
// single { baseUrl, apiKey }: that becomes a one-server list. Saves from before per-server picks
// held one set ({ llmModel, sttModel, ttsModel, routes }): kept as settings.legacy until the
// first check puts each pick on the server holding it (adoptLegacyPicks).
const SETTINGS = "facet.settings";

// The pack's model servers: the main one, plus any per-role ones (llm/stt/tts base_url).
export function packServers(pack, key = "") {
  const s = pack.settings;
  const urls = [s.omlx?.base_url, s.llm?.base_url, s.stt?.base_url, s.tts?.base_url].filter(Boolean);
  return [...new Set(urls)].map((url) => ({ url, key: key || s.omlx?.api_key || "" }));
}

export function settingsFrom(saved, pack, qs = new URLSearchParams()) {
  const one = qs.get("server") || qs.get("omlx");          // ?server=URL: just that one, this visit
  const servers = (one ? [{ url: one }]
    : Array.isArray(saved.servers) && saved.servers.length ? saved.servers
    : savedUrl(saved, "baseUrl") ? [{ url: saved.baseUrl, key: saved.apiKey || "" }]
    : packServers(pack, saved.apiKey)).map(serverEntry);
  const legacy = !one && (saved.llmModel || saved.sttModel || saved.ttsModel)
    ? { chat: saved.llmModel || "", stt: saved.sttModel || "", tts: saved.ttsModel || "", routes: { ...(saved.routes || {}) } }
    : undefined;
  return {
    servers,
    order: !one && Array.isArray(saved.order) ? saved.order.filter((u) => servers.some((s) => s.url === u)) : undefined,
    fallback: !one && !!saved.fallback,
    legacy,
    ...toolsFrom(saved, pack, qs.get("mcp")),
    facetName: saved.facetName || "",                   // how the other Facets know this one ("" = Desktop/Browser)
    facetRoom: saved.facetRoom || "",
    moves: !!saved.moves,                               // it moves around: its room can change, or be unknown
    home: saved.home || "",                             // the town or area: for weather and places nearby
    adminKey: saved.adminKey || "",                     // the tool server's admin key, for Settings → Integrations
  };
}

// ?mcp=URL: just that one, this visit ("" = none).
function toolsFrom(saved, pack, one) {
  const old = savedUrl(saved, "mcpUrl");
  const toolServers = (one != null ? (one ? [{ url: one }] : [])
    : Array.isArray(saved.toolServers) ? saved.toolServers
    : old !== undefined ? (old ? [{ url: old, key: saved.mcpKey || "" }] : [])
    : packTools(pack).map((t) => ({ ...t, key: saved.mcpKey || "" }))).map(toolEntry);
  return {
    toolServers,
    toolOrder: one == null && Array.isArray(saved.toolOrder) ? saved.toolOrder.filter((u) => toolServers.some((s) => s.url === u)) : undefined,
    toolFallback: one == null && !!saved.toolFallback,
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
  const { servers, order, fallback, legacy, toolServers, toolOrder, toolFallback, facetName, facetRoom, moves, home, adminKey } = settings;
  return {
    servers: same(servers, packServers(pack).map(serverEntry)) ? undefined : servers,
    order, fallback: fallback || undefined,
    // not yet put on servers: kept as it was saved
    ...(legacy ? { llmModel: legacy.chat, sttModel: legacy.stt, ttsModel: legacy.tts, routes: legacy.routes } : {}),
    toolServers: same(toolServers, packTools(pack).map(toolEntry)) ? undefined : toolServers,
    toolOrder, toolFallback: toolFallback || undefined,
    facetName: facetName || undefined,
    facetRoom: facetRoom || undefined,
    moves: moves || undefined,
    home: home || undefined,
    adminKey: adminKey || undefined,
  };
}

// After the first check: an old save's picks (one per job) go onto the server that holds each
// model (its route when it had one), and the old fields go. True when anything changed.
export function adoptLegacyPicks(settings, hub) {
  const old = settings.legacy;
  if (!old || !hub.checked) return false;
  for (const job of ["chat", "stt", "tts"]) {
    const model = old[job];
    if (!model) continue;
    const holds = (s) => hub.state.get(s.url)?.models.some((m) => m.id === model);
    const to = settings.servers.find((s) => s.url === old.routes?.[job] && holds(s)) || settings.servers.find(holds);
    if (to && !to[job]) to[job] = model;
  }
  delete settings.legacy;
  return true;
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
