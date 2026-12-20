// "Share on network" (desktop app): when the Facet app serves this page to another device,
// the page must reach the model servers and MCP server through the app's relays. An HTTPS
// page can't call plain-http servers, and the device may not resolve .local names anyway.
// Returns { servers, fallback, toolServers } in that case, otherwise null.
export async function sharedServers() {
  if (window.__TAURI__ || location.protocol !== "https:") return null;
  try {
    const r = await fetch("/_facet/share.json", { cache: "no-store" });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) return null;
    const j = await r.json();
    // One relay per model server, in the sharing app's order, each with its model picks (older
    // apps send bare paths in j.models, or just one at j.model). The app adds keys.
    const list = Array.isArray(j.servers) && j.servers.length ? j.servers
      : (Array.isArray(j.models) && j.models.length ? j.models : [j.model]).map((url) => ({ url }));
    return {
      servers: list.map((s) => ({ url: location.origin + s.url, key: "", chat: s.chat || "", stt: s.stt || "", tts: s.tts || "" })),
      fallback: list.length > 1,                        // the sharing app sends only the servers it falls back to
      toolServers: j.mcp ? [{ url: location.origin + j.mcp, key: "" }] : [],   // the tool server the app uses, relayed
    };
  } catch {
    return null;
  }
}
