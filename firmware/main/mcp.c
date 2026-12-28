// MCP client for the tool server (settings.tools.url), over Streamable HTTP: every message is a
// plain POST, and the session is an Mcp-Session-Id header. The server answers with JSON or with
// a short SSE body ("data: {...}"). Nothing is held open between calls, which suits the ESP32.
//
// The app's pack names the legacy SSE endpoint (…/voice/sse); the same tools are served over
// Streamable HTTP at …/voice/mcp (the tool server offers both), so a URL ending in /sse is
// rewritten to /mcp here.
//
// Tool servers: the board's own list (Devices page, POST /api/device {"tools": [...]}, kept in
// NVS) in order, or with none, the pack's tools.url. One is in use at a time: the first, until it
// stops answering; then the next that answers, and back to the first once it answers again (checked
// every minute). A list of one never falls back. The session (s_lock) is shared by the brain task
// and the reminder task; other tasks copy the URL and key in use (snap) and go straight to it.
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include "esp_log.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"   // https:// servers: certificates checked against the public CAs
#include "esp_heap_caps.h"
#include "esp_timer.h"
#include "esp_attr.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "mbedtls/base64.h"
#include "facet.h"
#include "mcp.h"

static const char *TAG = "mcp";

#define PROTOCOL "2025-03-26"
#define BODY_MAX (256 * 1024)            // a tool result is trimmed far below this anyway
#define TOOLS_TTL_US (5LL * 60 * 1000000) // re-list now and then: Home Assistant's tools come and go

#define LIST_MAX 4
#define BACK_US (60LL * 1000000)          // how often a board on a later server tries its first again
#define PROBE_MS 4000                     // a server that may be away gets this long to answer

typedef struct { char url[192]; char key[160]; } tsrv_t;
static tsrv_t s_pack;                     // the pack's tools.url and tools.api_key
EXT_RAM_BSS_ATTR static tsrv_t s_list[LIST_MAX], s_pend[LIST_MAX];
static int s_n, s_active;                 // s_n 0: the pack's server
static int s_pend_n = -1;                 // a list from POST /api/device, taken at the next request
static int64_t s_back_at;
static char s_url[192], s_key[160];       // the server in use: written under s_mux (use)
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;
static SemaphoreHandle_t s_lock;          // the session: requests and moving between servers
static int s_timeout_ms = 30000;
static char s_session[96];
static int s_next_id = 1;
static cJSON *s_tools;                    // OpenAI-format tool definitions, allowed ones only
static int64_t s_tools_at;
static volatile bool s_relist;            // moved to another server: list its tools again
static bool s_has_memory, s_can_remember;

// The server in use, copied (either may be NULL).
static void snap(char *url, char *key)
{
    taskENTER_CRITICAL(&s_mux);
    if (url) strcpy(url, s_url);
    if (key) strcpy(key, s_key);
    taskEXIT_CRITICAL(&s_mux);
}

// Where the path starts in a URL (its origin's length).
static size_t origin_len(const char *u)
{
    const char *scheme = strstr(u, "://");
    const char *path = scheme ? strchr(scheme + 3, '/') : NULL;
    return path ? (size_t)(path - u) : strlen(u);
}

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
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = s_url, .method = HTTP_METHOD_POST, .timeout_ms = s_timeout_ms,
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

static bool initialize(int *status)
{
    s_session[0] = 0;
    cJSON *p = cJSON_CreateObject();
    cJSON_AddStringToObject(p, "protocolVersion", PROTOCOL);
    cJSON_AddObjectToObject(p, "capabilities");
    cJSON *ci = cJSON_AddObjectToObject(p, "clientInfo");
    cJSON_AddStringToObject(ci, "name", "facet-device");
    cJSON_AddStringToObject(ci, "version", "1.0");
    cJSON *res = post("initialize", p, s_next_id++, status, NULL);
    if (!res) { ESP_LOGW(TAG, "initialize failed (HTTP %d) at %s", *status, s_url); return false; }
    cJSON_Delete(res);
    int st;
    post("notifications/initialized", NULL, 0, &st, NULL);
    return true;
}

// Puts a server in use (a new session starts at the next request).
static void use(const tsrv_t *t)
{
    char raw[192], url[192];
    strlcpy(raw, t->url, sizeof(raw));
    size_t n = strlen(raw);
    if (n > 4 && !strcmp(raw + n - 4, "/sse")) strcpy(raw + n - 4, "/mcp");
    url[0] = 0;
    if (raw[0]) net_resolve_url(raw, url, sizeof(url));
    taskENTER_CRITICAL(&s_mux);
    strcpy(s_url, url);
    strcpy(s_key, t->key);
    taskEXIT_CRITICAL(&s_mux);
    s_session[0] = 0;
    s_relist = true;
}

// Whether server i answers now (it's left in use when it does).
static bool try_server(int i)
{
    use(&s_list[i]);
    s_timeout_ms = PROBE_MS;
    int st;
    bool ok = initialize(&st);
    s_timeout_ms = 30000;
    return ok;
}

// A failed request's status that means the server is away, not that it said no.
static bool away(int st) { return st <= 0 || (st >= 502 && st <= 504); }

// The server in use stopped answering: the next one in the list that answers. Under s_lock.
static bool failover(void)
{
    if (s_n < 2) return false;
    int was = s_active;
    for (int k = 1; k < s_n; k++) {
        int i = (was + k) % s_n;
        if (try_server(i)) {
            s_active = i;
            s_back_at = esp_timer_get_time() + BACK_US;
            ESP_LOGW(TAG, "tool server %s isn't answering: on %s", s_list[was].url, s_list[i].url);
            return true;
        }
    }
    use(&s_list[was]);
    return false;
}

// A list sent from the Devices page, and back to the first server when it answers again. Under s_lock.
static void settle(void)
{
    if (s_pend_n >= 0) {
        taskENTER_CRITICAL(&s_mux);
        int n = s_pend_n;
        memcpy(s_list, s_pend, sizeof(tsrv_t) * n);
        s_pend_n = -1;
        taskEXIT_CRITICAL(&s_mux);
        s_n = n;
        s_active = 0;
        use(n ? &s_list[0] : &s_pack);
    }
    if (s_active > 0 && esp_timer_get_time() >= s_back_at) {
        if (try_server(0)) { ESP_LOGI(TAG, "tool server %s answers again: back on it", s_list[0].url); s_active = 0; }
        else { use(&s_list[s_active]); s_back_at = esp_timer_get_time() + BACK_US; }
    }
}

// A request in the session, starting one if needed, and once more after a lost session (the
// server restarted: it answers 404 to an unknown session id).
static cJSON *attempt(const char *method, cJSON *params, char **error, int *st)
{
    *st = 0;
    if (!s_url[0]) { cJSON_Delete(params); return NULL; }
    if (!s_session[0] && !initialize(st)) { cJSON_Delete(params); return NULL; }
    cJSON *again = params ? cJSON_Duplicate(params, true) : NULL;
    cJSON *res = post(method, params, s_next_id++, st, error);
    if (!res && (*st == 404 || *st == 400) && initialize(st)) res = post(method, again, s_next_id++, st, error);
    else cJSON_Delete(again);
    return res;
}

// The same on the next server that answers when this one is away.
static cJSON *request(const char *method, cJSON *params, char **error)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    settle();
    cJSON *again = params ? cJSON_Duplicate(params, true) : NULL;
    int st;
    cJSON *res = attempt(method, params, error, &st);
    if (!res && away(st) && failover()) res = attempt(method, again, error, &st);
    else cJSON_Delete(again);
    xSemaphoreGive(s_lock);
    return res;
}

// A list as POST /api/device {"tools": [...]} sends it, or as kept in NVS: up to LIST_MAX of
// {"url": "http(s)://…", "key"}. The count, or -1 when it isn't one.
static int parse_list(const cJSON *list, tsrv_t *out)
{
    if (!cJSON_IsArray(list) || cJSON_GetArraySize(list) > LIST_MAX) return -1;
    int n = 0;
    const cJSON *e;
    cJSON_ArrayForEach(e, list) {
        const char *u = cJSON_GetStringValue(cJSON_GetObjectItem(e, "url"));
        const cJSON *k = cJSON_GetObjectItem(e, "key");
        if (!u || strlen(u) >= sizeof(out->url) || (strncmp(u, "http://", 7) && strncmp(u, "https://", 8))
            || (k && (!cJSON_IsString(k) || strlen(k->valuestring) >= sizeof(out->key)))) return -1;
        strlcpy(out[n].url, u, sizeof(out->url));
        strlcpy(out[n].key, k ? k->valuestring : "", sizeof(out->key));
        n++;
    }
    return n;
}

esp_err_t mcp_set_servers(const cJSON *list)
{
    EXT_RAM_BSS_ATTR static tsrv_t tmp[LIST_MAX];
    int n = parse_list(list, tmp);
    if (n < 0) return ESP_ERR_INVALID_ARG;
    cJSON *clean = cJSON_CreateArray();
    for (int i = 0; i < n; i++) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "url", tmp[i].url);
        cJSON_AddStringToObject(o, "key", tmp[i].key);
        cJSON_AddItemToArray(clean, o);
    }
    char *json = n ? cJSON_PrintUnformatted(clean) : NULL;
    cJSON_Delete(clean);
    esp_err_t err = dev_set_tool_servers(json);
    free(json);
    if (err != ESP_OK) return err;
    taskENTER_CRITICAL(&s_mux);
    memcpy(s_pend, tmp, sizeof(tsrv_t) * n);
    s_pend_n = n;
    taskEXIT_CRITICAL(&s_mux);
    if (n) ESP_LOGI(TAG, "tool servers: %d, first %s", n, tmp[0].url);
    else ESP_LOGI(TAG, "tool servers: the pack's");
    return ESP_OK;
}

void mcp_servers_info(cJSON *o)
{
    cJSON *a = cJSON_AddArrayToObject(o, "tools");
    taskENTER_CRITICAL(&s_mux);
    bool pend = s_pend_n >= 0;
    int n = pend ? s_pend_n : s_n, active = pend ? 0 : s_active;
    EXT_RAM_BSS_ATTR static tsrv_t copy[LIST_MAX];
    memcpy(copy, pend ? s_pend : s_list, sizeof(tsrv_t) * n);
    taskEXIT_CRITICAL(&s_mux);
    for (int i = 0; i < n; i++) {
        cJSON *v = cJSON_CreateObject();
        cJSON_AddStringToObject(v, "url", copy[i].url);
        cJSON_AddBoolToObject(v, "key", copy[i].key[0] != 0);
        cJSON_AddItemToArray(a, v);
    }
    cJSON_AddNumberToObject(o, "tool", n ? active : -1);
}

void mcp_check(void)
{
    if (xSemaphoreTake(s_lock, 0) != pdTRUE) return;      // a request is under way: it does the same
    settle();
    xSemaphoreGive(s_lock);
}

void mcp_unreachable(void)
{
    if (xSemaphoreTake(s_lock, 0) != pdTRUE) return;
    failover();
    xSemaphoreGive(s_lock);
}

bool mcp_origin(const char *path, char *out, size_t n)
{
    char u[192];
    snap(u, NULL);
    if (!u[0]) return false;
    snprintf(out, n, "%.*s%s", (int)origin_len(u), u, path);
    return true;
}

void mcp_init(void)
{
    s_lock = xSemaphoreCreateMutex();
    const cJSON *tools = cJSON_GetObjectItem(pack_settings(), "tools");
    strlcpy(s_pack.url, cJSON_GetStringValue(cJSON_GetObjectItem(tools, "url")) ?: "", sizeof(s_pack.url));
    strlcpy(s_pack.key, cJSON_GetStringValue(cJSON_GetObjectItem(tools, "api_key")) ?: "", sizeof(s_pack.key));
    const char *kept = dev_tool_servers();
    cJSON *list = kept ? cJSON_Parse(kept) : NULL;
    int n = list ? parse_list(list, s_list) : -1;
    cJSON_Delete(list);
    s_n = n > 0 ? n : 0;
    use(s_n ? &s_list[0] : &s_pack);
    if (!s_url[0]) ESP_LOGI(TAG, "no tool server set");
    else ESP_LOGI(TAG, "tool server: %s%s%s", s_url, s_key[0] ? " (with a key)" : "",
                  s_n > 1 ? ", then others" : s_n ? " (this board's own)" : "");
}

void mcp_auth(esp_http_client_handle_t h)
{
    char k[160];
    snap(NULL, k);
    http_auth(h, k);
}

const cJSON *mcp_tools(void)
{
    char u[192];
    snap(u, NULL);
    if (!u[0] && s_pend_n < 0) return NULL;
    int64_t now = esp_timer_get_time();
    if (s_tools && !s_relist && now - s_tools_at < TOOLS_TTL_US) return s_tools;
    s_relist = false;

    const cJSON *allow = cJSON_GetObjectItem(cJSON_GetObjectItem(pack_settings(), "tools"), "allow");
    bool any_allow = cJSON_GetArraySize(allow) > 0;
    cJSON *out = cJSON_CreateArray();
    bool ok = false, memory = false, remember = false;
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
            if (!strcmp(name, "memory_remember")) remember = true;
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
    s_can_remember = remember;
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

// A picture part of a result as "data:<mime>;base64,<data>" (malloc'd, in PSRAM), or NULL.
static char *picture_of(const cJSON *c)
{
    const char *data = cJSON_GetStringValue(cJSON_GetObjectItem(c, "data"));
    const char *mime = cJSON_GetStringValue(cJSON_GetObjectItem(c, "mimeType")) ?: "image/jpeg";
    if (!data || !*data || strncmp(mime, "image/", 6)) return NULL;
    size_t n = strlen(mime) + strlen(data) + 16;
    char *u = heap_caps_malloc(n, MALLOC_CAP_SPIRAM);
    if (u) snprintf(u, n, "data:%s;base64,%s", mime, data);
    return u;
}

char *mcp_call(const char *name, const char *args_json) { return mcp_call_seen(name, args_json, NULL); }

char *mcp_call_seen(const char *name, const char *args_json, cJSON *pictures)
{
    cJSON *args = cJSON_Parse(args_json && *args_json ? args_json : "{}");
    if (!cJSON_IsObject(args)) { cJSON_Delete(args); args = cJSON_CreateObject(); }   // model sent junk
    if (!strcmp(name, "camera_look") || !strncmp(name, "eyebot_", 7)) {   // who's asking, and where: the server picks a camera in this room
        cJSON_DeleteItemFromObject(args, "facet");
        cJSON_DeleteItemFromObject(args, "room");
        cJSON_AddStringToObject(args, "facet", net_name());
        cJSON_AddStringToObject(args, "room", dev_room());
    }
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
    int seen = 0;
    char *through = NULL;       // eyebot_use: which EyeBot this Facet speaks and listens through now
    cJSON_ArrayForEach(c, cJSON_GetObjectItem(res, "content")) {
        const char *type = cJSON_GetStringValue(cJSON_GetObjectItem(c, "type"));
        if (pictures && type && !strcmp(type, "image")) {   // a camera_look picture: for the model to see
            char *u = picture_of(c);
            if (u) { cJSON_AddItemToArray(pictures, cJSON_CreateString(u)); free(u); seen++; continue; }
        }
        const cJSON *own = cJSON_GetObjectItem(c, "resource");
        if (type && !strcmp(type, "resource") && !strcmp(cJSON_GetStringValue(cJSON_GetObjectItem(own, "uri")) ?: "", "facet:eyebot")) {
            free(through);
            through = strdup(cJSON_GetStringValue(cJSON_GetObjectItem(own, "text")) ?: "");
            continue;
        }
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
    char *note = through ? remote_use(through) : NULL;
    free(through);
    if (note) {
        char *t = realloc(text, len + strlen(note) + 2);
        if (t) { text = t; len += sprintf(text + len, "%s%s", len ? " " : "", note); }
        free(note);
    }
    if (seen) {   // like web/brain.js runTool
        const char *follows = len ? "\nThe picture follows." : "The picture follows.";
        size_t fl = strlen(follows);
        char *t = realloc(text, len + fl + 1);
        if (t) { text = t; memcpy(text + len, follows, fl + 1); len += fl; }
    }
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

bool mcp_can_remember(void) { return s_can_remember; }

// %-encodes a query value into out ("" when it doesn't fit).
static void query_value(char *out, size_t n, const char *v)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t o = 0;
    for (; v && *v; v++) {
        unsigned char c = (unsigned char)*v;
        bool plain = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || strchr("-_.~", c);
        if (o + (plain ? 1 : 3) >= n) { out[0] = 0; return; }
        if (plain) out[o++] = c;
        else { out[o++] = '%'; out[o++] = hex[c >> 4]; out[o++] = hex[c & 15]; }
    }
    out[o] = 0;
}

// Who said this, by voice (the tool server's POST /voices/identify): their name (malloc'd), or
// NULL when the voice isn't known, there was too little speech, or the server has no voice
// recognition. present: the people known to be in the room ("Sam, Ana"), which lets an unnamed
// voice heard with one person, again and again, become theirs. Safe from any task (snap).
char *mcp_voice(const int16_t *pcm, size_t samples, int rate, const char *present)
{
    char su[192], sk[160];
    snap(su, sk);
    if (!su[0] || !samples) return NULL;
    size_t origin = origin_len(su);
    char name[96], room[96], with[256], u[512];
    query_value(name, sizeof(name), net_name());
    query_value(room, sizeof(room), dev_room());
    query_value(with, sizeof(with), present);
    snprintf(u, sizeof(u), "%.*s/voices/identify?client=%s&room=%s&present=%s", (int)origin, su, name, room, with);

    uint32_t data = samples * 2;
    uint8_t wav[44];
    memcpy(wav, "RIFF", 4); *(uint32_t *)(wav + 4) = 36 + data; memcpy(wav + 8, "WAVEfmt ", 8);
    *(uint32_t *)(wav + 16) = 16; *(uint16_t *)(wav + 20) = 1; *(uint16_t *)(wav + 22) = 1;
    *(uint32_t *)(wav + 24) = rate; *(uint32_t *)(wav + 28) = rate * 2;
    *(uint16_t *)(wav + 32) = 2; *(uint16_t *)(wav + 34) = 16; memcpy(wav + 36, "data", 4); *(uint32_t *)(wav + 40) = data;

    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_POST,
                                     .timeout_ms = 5000, .buffer_size = 1024 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) return NULL;
    esp_http_client_set_header(h, "Content-Type", "audio/wav");
    http_auth(h, sk);
    char *who = NULL;
    if (esp_http_client_open(h, 44 + data) == ESP_OK) {
        esp_http_client_write(h, (const char *)wav, 44);
        for (size_t off = 0; off < data; ) {          // in pieces: a big write can stall on a slow link
            int n = esp_http_client_write(h, (const char *)pcm + off, data - off > 8192 ? 8192 : data - off);
            if (n <= 0) break;
            off += n;
        }
        esp_http_client_fetch_headers(h);
        char resp[384];
        int n = esp_http_client_read_response(h, resp, sizeof(resp) - 1);
        if (n > 0 && esp_http_client_get_status_code(h) == 200) {
            resp[n] = 0;
            cJSON *j = cJSON_Parse(resp);
            const char *nm = cJSON_GetStringValue(cJSON_GetObjectItem(j, "name"));
            if (cJSON_IsTrue(cJSON_GetObjectItem(j, "known")) && nm && *nm) who = strdup(nm);
            cJSON_Delete(j);
        }
    }
    esp_http_client_cleanup(h);
    return who;
}

// The facts closest in meaning to what was just said (like web/brain.js memory()): the server
// ranks them; when nothing matches, the latest facts instead. NULL when there are none. Each
// fact's text also goes into facts (an array) when given, for the auto-save check.
char *mcp_memory(const char *persona_id, const char *query, const char *about, cJSON *facts)
{
    if (!s_has_memory) return NULL;
    cJSON *a = cJSON_CreateObject();
    cJSON_AddStringToObject(a, "persona", persona_id);
    cJSON_AddNumberToObject(a, "limit", 10);
    if (query && *query) cJSON_AddStringToObject(a, "query", query);
    if (about && *about) cJSON_AddStringToObject(a, "about", about);   // who's in the room: their facts first
    char *args = cJSON_PrintUnformatted(a);
    char *out = args ? mcp_call("memory_recall", args) : NULL;
    free(args);
    if (out && query && *query && !strncmp(out, "Nothing in memory matches", 25)) {
        free(out);
        cJSON_DeleteItemFromObject(a, "query");
        args = cJSON_PrintUnformatted(a);
        out = args ? mcp_call("memory_recall", args) : NULL;
        free(args);
    }
    cJSON_Delete(a);
    if (!out || !strncmp(out, "Nothing", 7) || !strncmp(out, "Tool error", 10)) { free(out); return NULL; }
    if (facts) {   // "#3: The user …" lines
        for (char *l = out; l && *l; ) {
            char *nl = strchr(l, '\n');
            const char *c = l[0] == '#' ? strstr(l, ": ") : NULL;
            if (c && (!nl || c < nl)) {
                int len = (int)((nl ? nl : l + strlen(l)) - (c + 2));
                char f[256];
                snprintf(f, sizeof(f), "%.*s", len < 255 ? len : 255, c + 2);
                cJSON_AddItemToArray(facts, cJSON_CreateString(f));
            }
            l = nl ? nl + 1 : NULL;
        }
    }
    static const char *head = "What you remember from earlier conversations, about the people here first, then the facts closest to "
                              "what they just said (use memory_forget with the number to remove one):\n";
    char *text = malloc(strlen(head) + strlen(out) + 1);
    if (text) { strcpy(text, head); strcat(text, out); }
    free(out);
    return text;
}

// "%C3%A9" back to bytes, in place.
static void unpercent(char *s)
{
    char *o = s;
    for (; *s; s++) {
        if (s[0] == '%' && s[1] && s[2]) {
            char hx[3] = { s[1], s[2], 0 };
            *o++ = (char)strtol(hx, NULL, 16);
            s += 2;
        } else *o++ = *s;
    }
    *o = 0;
}

// The headers of a /picture answer (esp_http_client_get_header reads the request's, not these).
typedef struct { int w, h; char title[96]; } pic_head_t;
static esp_err_t on_pic_header(esp_http_client_event_t *e)
{
    pic_head_t *ph = e->user_data;
    if (e->event_id != HTTP_EVENT_ON_HEADER || !ph || !e->header_key || !e->header_value) return ESP_OK;
    if (!strcasecmp(e->header_key, "X-Width")) ph->w = atoi(e->header_value);
    else if (!strcasecmp(e->header_key, "X-Height")) ph->h = atoi(e->header_value);
    else if (!strcasecmp(e->header_key, "X-Title")) strlcpy(ph->title, e->header_value, sizeof(ph->title));
    return ESP_OK;
}

// A picture for the screen from the tool server's /picture, fitted inside max_w x max_h:
//   find  a picture of something (Wikipedia), e.g. "mallard duck"
//   url   a picture on the web
//   data  a picture already here (a data: URL from camera_look)
// Answers RGB565 pixels (malloc'd, *w x *h) and its title, or NULL with why in title.
uint16_t *mcp_picture(const char *find, const char *url, const char *data, int max_w, int max_h,
                      int *w, int *h, char *title, size_t tl)
{
    title[0] = 0;
    char su[192], sk[160];
    snap(su, sk);
    if (!su[0]) { strlcpy(title, "There's no tool server to get pictures from.", tl); return NULL; }
    size_t origin = origin_len(su);
    uint8_t *body = NULL;
    size_t body_len = 0;
    char q[640];
    if (data) {                                   // data:image/jpeg;base64,...
        const char *b64 = strstr(data, "base64,");
        if (!b64) { strlcpy(title, "That picture can't be shown.", tl); return NULL; }
        b64 += 7;
        size_t n = strlen(b64);
        body = malloc(n * 3 / 4 + 4);
        if (!body || mbedtls_base64_decode(body, n * 3 / 4 + 4, &body_len, (const unsigned char *)b64, n)) {
            free(body); strlcpy(title, "That picture can't be shown.", tl); return NULL;
        }
        q[0] = 0;
    } else {
        char v[512];
        query_value(v, sizeof(v), find ? find : url ? url : "");
        if (!v[0]) { free(body); strlcpy(title, "Say what to show.", tl); return NULL; }
        snprintf(q, sizeof(q), "&%s=%s", find ? "find" : "url", v);
    }
    char u[800];
    snprintf(u, sizeof(u), "%.*s/picture?w=%d&h=%d%s", (int)origin, su, max_w, max_h, q);
    pic_head_t ph = {0};
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u,
                                     .method = body ? HTTP_METHOD_POST : HTTP_METHOD_GET, .timeout_ms = 15000, .buffer_size = 2048,
                                     .event_handler = on_pic_header, .user_data = &ph };
    esp_http_client_handle_t hc = esp_http_client_init(&cfg);
    if (!hc) { free(body); return NULL; }
    if (body) esp_http_client_set_header(hc, "Content-Type", "image/jpeg");
    http_auth(hc, sk);
    uint16_t *px = NULL;
    if (esp_http_client_open(hc, body ? (int)body_len : 0) == ESP_OK) {
        for (size_t off = 0; body && off < body_len; ) {
            int n = esp_http_client_write(hc, (const char *)body + off, body_len - off > 8192 ? 8192 : body_len - off);
            if (n <= 0) break;
            off += n;
        }
        esp_http_client_fetch_headers(hc);
        int status = esp_http_client_get_status_code(hc);
        int pw = ph.w, phh = ph.h;
        if (ph.title[0]) { strlcpy(title, ph.title, tl); unpercent(title); }
        ESP_LOGI(TAG, "picture: %d, %dx%d \"%s\"", status, pw, phh, title);
        if (status == 200 && pw > 0 && phh > 0 && pw <= max_w && phh <= max_h) {
            size_t want = (size_t)pw * phh * 2, got = 0;
            px = heap_caps_malloc(want, MALLOC_CAP_SPIRAM);
            while (px && got < want) {
                int n = esp_http_client_read(hc, (char *)px + got, want - got);
                if (n <= 0) break;
                got += n;
            }
            if (px && got < want) { free(px); px = NULL; strlcpy(title, "The picture didn't come through.", tl); }
            if (px) { *w = pw; *h = phh; }
        } else if (!title[0]) {
            strlcpy(title, status == 404 ? "Couldn't find a picture of that." : "Couldn't get the picture.", tl);
        }
    } else strlcpy(title, "The tool server didn't answer.", tl);
    esp_http_client_cleanup(hc);
    free(body);
    return px;
}

// An animated GIF for the screen (the tool server's GET /picture/gif, from GIPHY, made small),
// saved to path. Answers true, with its title; false with why in title.
bool mcp_gif(const char *find, int max, const char *path, char *title, size_t tl)
{
    title[0] = 0;
    char su[192], sk[160];
    snap(su, sk);
    if (!su[0]) { strlcpy(title, "There's no tool server to get GIFs from.", tl); return false; }
    size_t origin = origin_len(su);
    char v[256], u[512];
    query_value(v, sizeof(v), find ? find : "");
    if (!v[0]) { strlcpy(title, "Say what GIF to show.", tl); return false; }
    snprintf(u, sizeof(u), "%.*s/picture/gif?max=%d&rating=%s&find=%s", (int)origin, su, max, dev_gifs(), v);
    pic_head_t ph = {0};
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = u, .method = HTTP_METHOD_GET,
                                     .timeout_ms = 30000, .buffer_size = 2048, .event_handler = on_pic_header, .user_data = &ph };
    esp_http_client_handle_t hc = esp_http_client_init(&cfg);
    if (!hc) return false;
    http_auth(hc, sk);
    bool ok = false;
    if (esp_http_client_open(hc, 0) == ESP_OK) {
        int64_t len = esp_http_client_fetch_headers(hc);
        int status = esp_http_client_get_status_code(hc);
        if (ph.title[0]) { strlcpy(title, ph.title, tl); unpercent(title); }
        if (status == 200 && len < 3 * 1024 * 1024) {
            FILE *f = fopen(path, "wb");
            char *buf = malloc(8192);
            int64_t got = 0;
            int n = 0;
            while (f && buf && (n = esp_http_client_read(hc, buf, 8192)) > 0) {
                if (fwrite(buf, 1, n, f) != (size_t)n) { n = -1; break; }
                got += n;
            }
            free(buf);
            if (f) fclose(f);
            ok = f && n == 0 && got > 6 && (len <= 0 || got == len);
            if (!ok) { remove(path); strlcpy(title, "The GIF didn't come through.", tl); }
        } else if (!title[0]) strlcpy(title, status == 404 ? "Couldn't find a GIF of that." : "Couldn't get the GIF.", tl);
    } else strlcpy(title, "The tool server didn't answer.", tl);
    esp_http_client_cleanup(hc);
    ESP_LOGI(TAG, "gif %s: %s \"%s\"", find, ok ? "saved" : "failed", title);
    return ok;
}
