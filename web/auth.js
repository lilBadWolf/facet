// What a key or passphrase typed in Settings sends, for model servers and the MCP server alike.
// A plain key -> "Authorization: Bearer <key>", the OpenAI convention most servers follow.
// "Name: value" (a header name, a colon and a space) -> that header as is, for servers that
// want e.g. "X-API-Key: …" or "Authorization: Basic …". The firmware (net.c http_auth) and
// the desktop relay (share.rs auth_header) read keys the same way.
const NAMED = /^([A-Za-z][A-Za-z0-9-]*):\s+(\S.*)$/;

export function authHeaders(key) {
  const k = (key || "").trim();
  if (!k) return {};
  const m = NAMED.exec(k);
  return m ? { [m[1]]: m[2].trim() } : { Authorization: `Bearer ${k}` };
}
