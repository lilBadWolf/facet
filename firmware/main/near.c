// Which room it's in, for a Facet that moves around (Devices page): it listens for the devices that stay
// put (../common/facet_near.h) and tells the tool server how loud each is; that works out the room, and
// names what's near for the Devices page. Nothing starts while it stays in one place.
#include "esp_attr.h"
#include "esp_bt.h"
#include "esp_http_client.h"
#include "esp_crt_bundle.h"
#include "facet.h"
#include "mcp.h"
#include "nomad.h"
#include "facet_near.h"

#define NEAR_EVERY 5                       // seconds between two reports

EXT_RAM_BSS_ATTR static char s_rooms_known[512];     // one a line
EXT_RAM_BSS_ATTR static char s_near_json[768];       // the tool server's last "near" list
static volatile bool s_told;               // the room is what someone said, not yet passed on
static portMUX_TYPE s_mux = portMUX_INITIALIZER_UNLOCKED;

static bool s_released;                    // Bluetooth's memory was given back: it can't start until a restart

// At startup, before anything needs much memory.
void near_boot(void)
{
    if (dev_moves()) return;
    int before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
    s_released = esp_bt_mem_release(ESP_BT_MODE_BLE) == ESP_OK;
    ESP_LOGI("near", "Bluetooth isn't used: %d bytes of internal RAM back", (int)heap_caps_get_free_size(MALLOC_CAP_INTERNAL) - before);
}

bool near_needs_restart(void) { return dev_moves() && s_released; }

bool near_on(void) { return s_near_up; }

void near_told(void) { s_told = true; }
const char *near_rooms(void) { return s_rooms_known; }

cJSON *near_info(void)
{
    cJSON *o = cJSON_CreateObject();
    cJSON_AddBoolToObject(o, "on", s_near_up);
    if (s_near_up) cJSON_AddNumberToObject(o, "ram", s_near_cost);
    char *copy = heap_caps_malloc(sizeof(s_near_json), MALLOC_CAP_SPIRAM);
    if (!copy) return o;
    taskENTER_CRITICAL(&s_mux);
    memcpy(copy, s_near_json, sizeof(s_near_json));
    taskEXIT_CRITICAL(&s_mux);
    cJSON *l = cJSON_Parse(copy);
    free(copy);
    cJSON_AddItemToObject(o, "heard", l ? l : cJSON_CreateArray());
    return o;
}

static int num_of(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItem(o, k); return cJSON_IsNumber(v) ? v->valueint : 99; }

static void report(void)
{
    static near_t heard[NEAR_MAX];
    EXT_RAM_BSS_ATTR static char body[1024], resp[2048];
    char url[224];
    if (!client_url("/facets/near", url, sizeof(url))) return;
    int n = near_list(heard);
    bool told = s_told;
    s_told = false;
    size_t k = snprintf(body, sizeof(body), "{\"room\":\"%s\",\"told\":%s,\"heard\":[", dev_room(), told ? "true" : "false");   // a room has no quotes
    for (int i = 0; i < n && k < sizeof(body) - 48; i++)
        k += snprintf(body + k, sizeof(body) - k, "%s{\"id\":%lu,\"loss\":%.1f}", i ? "," : "", (unsigned long)heard[i].id, heard[i].loss);
    k += snprintf(body + k, sizeof(body) - k, "]}");
    esp_http_client_config_t cfg = { .crt_bundle_attach = esp_crt_bundle_attach, .url = url, .method = HTTP_METHOD_POST, .timeout_ms = 3000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) { s_told |= told; return; }
    mcp_auth(h);
    esp_http_client_set_header(h, "Content-Type", "application/json");
    int got = -1;
    if (esp_http_client_open(h, k) == ESP_OK && esp_http_client_write(h, body, k) == (int)k && esp_http_client_fetch_headers(h) >= 0) {
        int r = esp_http_client_read_response(h, resp, sizeof(resp) - 1);
        if (esp_http_client_get_status_code(h) == 200) got = r;
    }
    esp_http_client_cleanup(h);
    if (got <= 0) { s_told |= told; return; }              // said again next time; an older tool server: never answers
    resp[got] = 0;
    cJSON *j = cJSON_Parse(resp);
    const char *room = cJSON_GetStringValue(cJSON_GetObjectItem(j, "room"));
    if (room && !s_told && dev_moves()) dev_room_now(room);   // unless someone told it meanwhile
    char known[sizeof(s_rooms_known)] = "";
    const cJSON *r;
    cJSON_ArrayForEach(r, cJSON_GetObjectItem(j, "rooms")) {
        size_t l = strlen(known);
        if (cJSON_IsString(r) && l + strlen(r->valuestring) + 2 < sizeof(known)) snprintf(known + l, sizeof(known) - l, "%s%s", l ? "\n" : "", r->valuestring);
    }
    if (strcmp(known, s_rooms_known)) strlcpy(s_rooms_known, known, sizeof(s_rooms_known));   // read by the same words' task, seldom changed
    // The Facets among them, for a hello (nomad.c): a piFacet, or another that moves.
    cJSON_ArrayForEach(r, cJSON_GetObjectItem(j, "near")) {
        const char *face = cJSON_GetStringValue(cJSON_GetObjectItem(r, "face")), *who = cJSON_GetStringValue(cJSON_GetObjectItem(r, "persona"));
        if (face) nomad_heard(face, who ? who : "", (cJSON_IsTrue(cJSON_GetObjectItem(r, "moves")) ? NOMAD_MOVES : 0)
                              | (cJSON_IsTrue(cJSON_GetObjectItem(r, "open")) ? NOMAD_OPEN : 0), NOMAD_METRE - num_of(r, "loss"));
    }
    char *near = cJSON_PrintUnformatted(cJSON_GetObjectItem(j, "near"));
    cJSON_Delete(j);
    if (near && strlen(near) < sizeof(s_near_json)) {
        taskENTER_CRITICAL(&s_mux);
        strlcpy(s_near_json, near, sizeof(s_near_json));
        taskEXIT_CRITICAL(&s_mux);
    }
    free(near);
}

void near_tick(int tick, bool quiet)
{
    static bool listening;
    static int next, since;
    if (s_released || !net_connected() || tick < 30) return;   // once it's up and has said hello
    bool want = dev_moves() && quiet && (!ui_asleep() || nomad_dozing());                      // not while it talks or listens: the radio is for that
    if (want != listening && tick >= next) {
        if (near_set(dev_moves() ? net_name() : NULL, want)) { listening = want; since = tick; }
        else next = tick + 300;                            // no room for it now
    }
    if (listening && tick - since >= NEAR_EVERY && tick % (ui_asleep() ? 3 * NEAR_EVERY : NEAR_EVERY) == 0) report();
}
