# Tools (MCP)

Personas can look things up and do things while they talk (the time, the weather, a web
search, the smart home) through any **MCP server** on your network. The brain calls it
directly, just as it calls the model server; there's still no server of our own.

```
  question ──▶ model server (chat model, with tool definitions)
                 │ tool call: get_current_datetime {timezone: America/Los_Angeles}
                 ▼
               MCP server ──▶ result
                 │
  spoken reply ◀─ model server (second round, with the result)
```

## Configuration

Set the server in **⚙ Settings → Tools → MCP server** (empty = no tools), or `?mcp=<url>` for
one visit. Defaults live in `personas/_settings.yaml` (put your own in
`personas/_settings.local.yaml`, which is git-ignored):

```yaml
tools:
  url: ""                  # SSE endpoint (ends in /sse) or streamable HTTP; "" = off
  allow: []                # optional filter; empty = everything the endpoint offers
  max_rounds: 3            # tool rounds per reply; the last round offers no tools, forcing an answer
  max_result_chars: 20000  # tool output is trimmed before it goes back to the model
  rules: |                 # appended to the system prompt when tools are available
    ...
```

- **Pick a short list.** A small model chooses far better from a few dozen clearly described
  tools than from hundreds. If your server can offer a curated endpoint for voice, use it;
  otherwise narrow it with `allow`.
- **Tailor `rules`** to your tools (which one to use for the weather, how to treat the smart
  home). Your version belongs in `_settings.local.yaml`.
- A persona can opt out with `tools: false`.

## Behaviour

- At power-on, the face connects and lists the tools. If the server can't be reached, the
  status line says so and personas answer without tools. Nothing hangs.
- During a lookup the face switches to its thinking look and the status line says what it's
  doing ("Looking it up: web search…"). If the model says a short line before the lookup,
  that line is spoken right away.
- Tool calls and results live only in that turn's messages. Conversation history keeps just
  the spoken reply, so lookups don't fill up the context.
- Results wrapped as `{"result": "…"}` (Home Assistant's MCP server does this) are unwrapped,
  so the model sees plain lines.
- The browser console logs each call and its result (`MCP web_search {...} -> ...`).

## Optional server extras

Facet uses two things if your server has them, and works without them:

- **Long-term memory:** a `memory_recall` tool (arguments `persona`, `limit`). Its result is
  added to each persona's system prompt (re-read every minute), so personas know remembered
  facts without a lookup.
- **Spoken reminders:** `POST <server origin>/reminders/claim?client=<name>` returning due
  reminders as `[{"text": "…"}]`, each handed out once. Every Facet that's on (desktop app,
  browser, the device) asks every 20 seconds while idle, so whichever asks first says it.

## A key or passphrase

If the MCP server needs one, put it in **⚙ Settings → Tools → MCP key**. It's read the same
way as a model server's key: a plain key goes out as `Authorization: Bearer <key>`, and
`Name: value` sends that header instead (`X-API-Key: abc123`). It goes with every MCP request
and with `/reminders/claim`, from the web face, through the desktop app's relay for shared
pages (phones never see it), and from the board once Studio sends it (`tools.api_key` in the
pack). On SSE servers the web face reads the stream with `fetch`, because `EventSource`
can't send headers.

## The server must allow the page's origin (CORS)

Browsers only let the web face call the MCP server if the server allows the face's origin:
`http://localhost:8765` (served by `tools/serve.py`), `http://localhost:47615` (the desktop
app), or wherever you serve it. Allow only your own origins, so a random web page can't drive
tools on your network. The desktop app's **Share on network** relays MCP calls for the
devices it serves, so they need no CORS entry of their own. The device firmware doesn't go
through a browser, so CORS doesn't apply to it.

With a key set, the browser first asks the server whether it may send that header (a CORS
preflight), so the server must also list it in `Access-Control-Allow-Headers`
(`Authorization`, or your custom header's name). If tools fail only once a key is set, that
is the usual reason.

## Device

The device uses the same tools with the same loop (`firmware/main/mcp.c`, `brain.c`): it
parses `delta.tool_calls` from the chat stream, POSTs `tools/call` and sends another round,
up to `max_rounds`. It talks **streamable HTTP** (plain request and response, easier on the
ESP32 than holding an SSE stream open), so a URL ending in `/sse` is rewritten to `/mcp`: the
server must offer streamable HTTP there. The tool list is cached for 5 minutes, `allow` is
honoured, and remembered facts go into the system prompt as on the web.
