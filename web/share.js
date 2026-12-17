// "Share on network" (desktop app): when the Facet app serves this page to another device,
// the page must reach the model servers and MCP server through the app's relays. An HTTPS
// page can't call plain-http servers, and the device may not resolve .local names anyway.
// Returns { servers, mcpUrl } in that case, otherwise null.
export async function sharedServers() {
  if (window.__TAURI__ || location.protocol !== "https:") return null;
  try {
    const r = await fetch("/_facet/share.json", { cache: "no-store" });
    if (!r.ok || !(r.headers.get("content-type") || "").includes("json")) return null;
    const j = await r.json();
    // One relay per model server (older apps relay just one, at j.model). The app adds keys.
    const paths = Array.isArray(j.models) && j.models.length ? j.models : [j.model];
    return {
      servers: paths.map((p) => ({ url: location.origin + p, key: "" })),
      mcpUrl: j.mcp ? location.origin + j.mcp : "",
    };
  } catch {
    return null;
  }
}
