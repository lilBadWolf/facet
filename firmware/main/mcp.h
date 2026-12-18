// MCP tools from the tool server (settings.tools.url), over Streamable HTTP. Brain task only.
#pragma once
#include "cJSON.h"
#include "esp_http_client.h"

void mcp_init(void);                       // reads the pack's tools.url and tools.api_key
void mcp_auth(esp_http_client_handle_t h); // adds the tool server's key, for its other endpoints
const cJSON *mcp_tools(void);              // OpenAI tool definitions (cached), or NULL/empty
char *mcp_call(const char *name, const char *args_json);   // the result text (malloc'd), errors as "Tool error: …"
char *mcp_memory(const char *persona_id);  // long-term memory for the system prompt, or NULL
