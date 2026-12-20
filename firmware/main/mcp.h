// MCP tools from the tool server (settings.tools.url), over Streamable HTTP. Brain task only.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include "cJSON.h"
#include "esp_err.h"
#include "esp_http_client.h"

void mcp_init(void);                       // the board's own tool servers, or the pack's tools.url and tools.api_key
void mcp_auth(esp_http_client_handle_t h); // adds the key of the tool server in use, for its other endpoints
bool mcp_origin(const char *path, char *out, size_t n);   // origin of the tool server in use + path; false: none
esp_err_t mcp_set_servers(const cJSON *list);   // POST /api/device "tools": [{url, key}…] ([] = the pack's), kept
void mcp_servers_info(cJSON *o);            // GET /api/info: "tools" (keys left out) and "tool", the one in use
void mcp_check(void);                       // now and then (reminder task): back to the first server once it answers
void mcp_unreachable(void);                 // a call to the tool server in use got no answer: on to the next
const cJSON *mcp_tools(void);              // OpenAI tool definitions (cached), or NULL/empty
char *mcp_call(const char *name, const char *args_json);   // the result text (malloc'd), errors as "Tool error: …"
// Like mcp_call, and a picture in the result (camera_look) goes into pictures as a data URL
// string, for the model to see; NULL pictures leaves them out as "[image content omitted]".
char *mcp_call_seen(const char *name, const char *args_json, cJSON *pictures);
char *mcp_memory(const char *persona_id, const char *query, const char *about, cJSON *facts);   // the people here's facts, then those closest to query, or NULL
bool mcp_can_remember(void);                // the tool server has memory_remember
uint16_t *mcp_picture(const char *find, const char *url, const char *data, int max_w, int max_h,
                      int *w, int *h, char *title, size_t tl);   // RGB565 for the screen (/picture), or NULL
bool mcp_gif(const char *find, int max, const char *path, char *title, size_t tl);   // a GIF (/picture/gif) saved to path
char *mcp_voice(const int16_t *pcm, size_t samples, int rate, const char *present);   // who said it, by voice (malloc'd), or NULL; any task
