// MCP client for the tool server (settings.tools.url), over Streamable HTTP: every message is a
// plain POST, and the session is an Mcp-Session-Id header. The server answers with JSON or with
// a short SSE body ("data: {...}"). Nothing is held open between calls, which suits the ESP32.
//
// The app's pack names the legacy SSE endpoint (…/voice/sse); the same tools are served over
// Streamable HTTP at …/voice/mcp (the tool server offers both), so a URL ending in /sse is
// rewritten to /mcp here.
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "esp_log.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"   // https:// servers: certificates checked against the public CAs
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "facet.h"
#include "mcp.h"

static const char *TAG = "mcp";

#define PROTOCOL "2025-03-26"
#define BODY_MAX (256 * 1024)            // a tool result is trimmed far below this anyway
#define TOOLS_TTL_US (5LL * 60 * 1000000) // re-list now and then: Home Assistant's tools come and go

static char s_url[192];
static char s_session[96];
static const char *s_key;                // tools.api_key, in the pack (kept for good): see http_auth
static int s_next_id = 1;
static cJSON *s_tools;                   // OpenAI-format tool definitions, allowed ones only
static int64_t s_tools_at;
static bool s_has_memory;

typedef struct { char *buf; size_t len, cap; char session[96]; } resp_t;

static esp_err_t on_event(esp_http_client_event_t *e)
{
    resp_t *r = e->user_data;
    if (e->event_id == HTTP_EVENT_ON_HEADER && !strcasecmp(e->header_key, "Mcp-Session-Id"))
        strlcpy(r->session, e->header_value, sizeof(r->session));
    else if (e->event_id == HTTP_EVENT_ON_DATA) {
        if (r->len + e->data_len + 1 > r->cap) {
            size_t cap = r->cap ? r->cap : 4096;
            while (cap < r->len + e->data_len + 1) cap *= 2;
            if (cap > BODY_MAX) return ESP_OK;              // too big: keep what we have
            char *b = heap_caps_realloc(r->buf, cap, MALLOC_CAP_SPIRAM);
            if (!b) return ESP_OK;
            r->buf = b; r->cap = cap;
        }
        memcpy(r->buf + r->len, e->data, e->data_len);
        r->len += e->data_len;
        r->buf[r->len] = 0;
    }
    return ESP_OK;
}

// The JSON-RPC response with this id, from a JSON body or an SSE body.
static cJSON *find_response(const char *body, int id)
{
    if (!body) return NULL;
    while (*body == ' ' || *body == '\r' || *body == '\n') body++;
    if (*body == '{') return cJSON_Parse(body);
    for (const char *p = body; (p = strstr(p, "data:")); ) {
        p += 5;
        while (*p == ' ') p++;
        const char *end = strchr(p, '\n');
        size_t n = end ? (size_t)(end - p) : strlen(p);
        char *line = heap_caps_malloc(n + 1, MALLOC_CAP_SPIRAM);
        if (!line) return NULL;
        memcpy(line, p, n); line[n] = 0;
        cJSON *j = cJSON_Parse(line);
        free(line);
        const cJSON *jid = cJSON_GetObjectItem(j, "id");
        if (cJSON_IsNumber(jid) && jid->valueint == id) return j;
        cJSON_Delete(j);
        p += n;
    }
    return NULL;
}

// POSTs one JSON-RPC message. For a request, returns its "result" (caller frees) or NULL; for a
// notification (id 0), NULL. *status gets the HTTP status.
static cJSON *post(const char *method, cJSON *params, int id, int *status, char **error)
{
    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "jsonrpc", "2.0");
    if (id) cJSON_AddNumberToObject(msg, "id", id);
    cJSON_AddStringToObject(msg, "method", method);
    if (params) cJSON_AddItemToObject(msg, "params", params);
    char *json = cJSON_PrintUnformatted(msg);
    cJSON_Delete(msg);

    resp_t r = {0};
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = s_url, .method = HTTP_METHOD_POST, .timeout_ms = 30000,
                                     .buffer_size = 2048, .event_handler = on_event, .user_data = &r };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    esp_http_client_set_header(h, "Content-Type", "application/json");
    esp_http_client_set_header(h, "Accept", "application/json, text/event-stream");
    esp_http_client_set_header(h, "MCP-Protocol-Version", PROTOCOL);
    if (s_session[0]) esp_http_client_set_header(h, "Mcp-Session-Id", s_session);
    http_auth(h, s_key);
    esp_http_client_set_post_field(h, json, strlen(json));
    esp_err_t err = esp_http_client_perform(h);
    *status = err == ESP_OK ? esp_http_client_get_status_code(h) : -1;
    esp_http_client_cleanup(h);
    free(json);
    if (r.session[0]) strlcpy(s_session, r.session, sizeof(s_session));

    cJSON *result = NULL;
    if (id && *status == 200) {
        cJSON *j = find_response(r.buf, id);
        const cJSON *e = cJSON_GetObjectItem(j, "error");
        if (e && error) *error = strdup(cJSON_GetStringValue(cJSON_GetObjectItem(e, "message")) ?: "error");
        result = cJSON_DetachItemFromObject(j, "result");
        cJSON_Delete(j);
    }
    free(r.buf);
    return result;
}

static bool initialize(void)
{
    s_session[0] = 0;
    cJSON *p = cJSON_CreateObject();
    cJSON_AddStringToObject(p, "protocolVersion", PROTOCOL);
    cJSON_AddObjectToObject(p, "capabilities");
    cJSON *ci = cJSON_AddObjectToObject(p, "clientInfo");
    cJSON_AddStringToObject(ci, "name", "facet-device");
    cJSON_AddStringToObject(ci, "version", "1.0");
    int st;
    cJSON *res = post("initialize", p, s_next_id++, &st, NULL);
    if (!res) { ESP_LOGW(TAG, "initialize failed (HTTP %d) at %s", st, s_url); return false; }
    cJSON_Delete(res);
    post("notifications/initialized", NULL, 0, &st, NULL);
    return true;
}

// A request in the session, starting one if needed, and once more after a lost session (the
// server restarted: it answers 404 to an unknown session id).
static cJSON *request(const char *method, cJSON *params, char **error)
{
    if (!s_url[0]) { cJSON_Delete(params); return NULL; }
    if (!s_session[0] && !initialize()) { cJSON_Delete(params); return NULL; }
    cJSON *again = params ? cJSON_Duplicate(params, true) : NULL;
    int st;
    cJSON *res = post(method, params, s_next_id++, &st, error);
    if (!res && (st == 404 || st == 400) && initialize()) res = post(method, again, s_next_id++, &st, error);
    else cJSON_Delete(again);
    return res;
}

void mcp_init(void)
{
    const cJSON *tools = cJSON_GetObjectItem(pack_settings(), "tools");
    const char *u = cJSON_GetStringValue(cJSON_GetObjectItem(tools, "url"));
    if (!u || !*u) { ESP_LOGI(TAG, "no tool server set"); return; }
    char raw[192];
    strlcpy(raw, u, sizeof(raw));
    size_t n = strlen(raw);
    if (n > 4 && !strcmp(raw + n - 4, "/sse")) strcpy(raw + n - 4, "/mcp");
    net_resolve_url(raw, s_url, sizeof(s_url));
    s_key = cJSON_GetStringValue(cJSON_GetObjectItem(tools, "api_key"));
    ESP_LOGI(TAG, "tool server: %s%s", s_url, s_key && *s_key ? " (with a key)" : "");
}

void mcp_auth(esp_http_client_handle_t h) { http_auth(h, s_key); }

const cJSON *mcp_tools(void)
{
    if (!s_url[0]) return NULL;
    int64_t now = esp_timer_get_time();
    if (s_tools && now - s_tools_at < TOOLS_TTL_US) return s_tools;

    const cJSON *allow = cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "tools"), "allow");
    bool any_allow = cJSON_GetArraySize(allow) > 0;
    cJSON *out = cJSON_CreateArray();
    bool ok = false, memory = false;
    char cursor[128] = "";
    do {
        cJSON *p = cJSON_CreateObject();
        if (cursor[0]) cJSON_AddStringToObject(p, "cursor", cursor);
        cJSON *res = request("tools/list", p, NULL);
        if (!res) break;
        ok = true;
        const cJSON *t;
        cJSON_ArrayForEach(t, cJSON_GetObjectItem(res, "tools")) {
            const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(t, "name"));
            if (!name) continue;
            if (any_allow) {
                bool found = false;
                const cJSON *a;
                cJSON_ArrayForEach(a, allow) if (cJSON_IsString(a) && !strcmp(a->valuestring, name)) found = true;
                if (!found) continue;
            }
            if (!strcmp(name, "memory_recall")) memory = true;
            // Same shape as web/mcp.js toOpenAiTools: descriptions capped at 500 characters.
            cJSON *fn = cJSON_CreateObject();
            cJSON_AddStringToObject(fn, "name", name);
            char desc[501];
            strlcpy(desc, cJSON_GetStringValue(cJSON_GetObjectItem(t, "description")) ?: "", sizeof(desc));
            cJSON_AddStringToObject(fn, "description", desc);
            cJSON *schema = cJSON_GetObjectItem(t, "inputSchema");
            if (schema) cJSON_AddItemToObject(fn, "parameters", cJSON_Duplicate(schema, true));
            else cJSON_AddItemToObject(fn, "parameters", cJSON_Parse("{\"type\":\"object\",\"properties\":{}}"));
            cJSON *tool = cJSON_CreateObject();
            cJSON_AddStringToObject(tool, "type", "function");
            cJSON_AddItemToObject(tool, "function", fn);
            cJSON_AddItemToArray(out, tool);
        }
        const char *next = cJSON_GetStringValue(cJSON_GetObjectItem(res, "nextCursor"));
        strlcpy(cursor, next ?: "", sizeof(cursor));
        cJSON_Delete(res);
    } while (cursor[0]);

    if (!ok) {                        // unreachable: keep any old list, try again next turn
        cJSON_Delete(out);
        ESP_LOGW(TAG, "couldn't list tools");
        return s_tools;
    }
    cJSON_Delete(s_tools);
    s_tools = out;
    s_tools_at = now;
    s_has_memory = memory;
    ESP_LOGI(TAG, "%d tools", cJSON_GetArraySize(out));
    return s_tools;
}

// Like web/mcp.js unwrapJsonString: a result that is a JSON string, or {"result": "..."}
// (Home Assistant), becomes that text.
static char *unwrap(char *text)
{
    size_t n = strlen(text);
    bool quoted = n >= 2 && text[0] == '"' && text[n - 1] == '"';
    if (!quoted && strncmp(text, "{\"result\"", 9)) return text;
    cJSON *v = cJSON_Parse(text);
    const char *s = cJSON_IsString(v) ? v->valuestring : NULL;
    if (!s && cJSON_GetArraySize(v) == 1) s = cJSON_GetStringValue(cJSON_GetObjectItem(v, "result"));
    if (s) { char *out = strdup(s); if (out) { free(text); text = out; } }
    cJSON_Delete(v);
    return text;
}

char *mcp_call(const char *name, const char *args_json)
{
    cJSON *args = cJSON_Parse(args_json && *args_json ? args_json : "{}");
    if (!cJSON_IsObject(args)) { cJSON_Delete(args); args = cJSON_CreateObject(); }   // model sent junk
    cJSON *p = cJSON_CreateObject();
    cJSON_AddStringToObject(p, "name", name);
    cJSON_AddItemToObject(p, "arguments", args);
    char *error = NULL;
    cJSON *res = request("tools/call", p, &error);
    if (!res) {
        char *out = malloc(160);
        snprintf(out, 160, "Tool error: %s", error ? error : "the tool server didn't answer");
        free(error);
        return out;
    }
    free(error);
    size_t len = 0;
    char *text = calloc(1, 1);
    const cJSON *c;
    cJSON_ArrayForEach(c, cJSON_GetObjectItem(res, "content")) {
        const char *type = cJSON_GetStringValue(cJSON_GetObjectItem(c, "type"));
        char *piece = (type && !strcmp(type, "text"))
            ? unwrap(strdup(cJSON_GetStringValue(cJSON_GetObjectItem(c, "text")) ?: ""))
            : NULL;
        char omitted[64];
        if (!piece) { snprintf(omitted, sizeof(omitted), "[%s content omitted]", type ? type : "other"); piece = strdup(omitted); }
        size_t pl = strlen(piece);
        char *t = realloc(text, len + pl + 2);
        if (t) {
            text = t;
            if (len) text[len++] = '\n';
            memcpy(text + len, piece, pl + 1);
            len += pl;
        }
        free(piece);
    }
    bool is_error = cJSON_IsTrue(cJSON_GetObjectItem(res, "isError"));
    cJSON_Delete(res);
    int max = 20000;
    const cJSON *m = cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "tools"), "max_result_chars");
    if (cJSON_IsNumber(m) && m->valueint > 0) max = m->valueint;
    if ((int)len > max) {
        char *t = realloc(text, max + 16);
        if (t) { text = t; strcpy(text + max, "\n[truncated]"); }
    }
    if (is_error) {
        char *out = malloc(strlen(text) + 16);
        sprintf(out, "Tool error: %s", text[0] ? text : name);
        free(text);
        return out;
    }
    return text;
}

char *mcp_memory(const char *persona_id)
{
    if (!s_has_memory) return NULL;
    char args[96];
    snprintf(args, sizeof(args), "{\"persona\":\"%s\",\"limit\":25}", persona_id);
    char *out = mcp_call("memory_recall", args);
    if (!out || !strncmp(out, "Nothing", 7) || !strncmp(out, "Tool error", 10)) { free(out); return NULL; }
    static const char *head = "What you remember about the user from earlier conversations (use memory_forget "
                              "with the number to remove one):\n";
    char *text = malloc(strlen(head) + strlen(out) + 1);
    if (text) { strcpy(text, head); strcat(text, out); }
    free(out);
    return text;
}
