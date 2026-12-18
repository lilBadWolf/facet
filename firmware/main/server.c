#include "server.h"
#include <ctype.h>
#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "facet.h"
#include "storage.h"

static const char *TAG = "server";

static void cors(httpd_req_t *req)
{
    httpd_resp_set_hdr(req, "Access-Control-Allow-Origin", "*");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Methods", "GET, PUT, POST, OPTIONS");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Headers", "Content-Type");
    httpd_resp_set_hdr(req, "Access-Control-Allow-Private-Network", "true");
}

static esp_err_t reply(httpd_req_t *req, const char *status, const char *json)
{
    cors(req);
    httpd_resp_set_status(req, status);
    httpd_resp_set_type(req, "application/json");
    return httpd_resp_sendstr(req, json);
}

static esp_err_t on_options(httpd_req_t *req)
{
    cors(req);
    httpd_resp_set_status(req, "204 No Content");
    return httpd_resp_send(req, NULL, 0);
}

static esp_err_t on_info(httpd_req_t *req)
{
    cJSON *o = cJSON_CreateObject(), *list = cJSON_AddArrayToObject(o, "personas");
    cJSON_AddStringToObject(o, "device", "facet");
    char host[DEVICE_NAME_MAX + 8];
    net_host(host, sizeof(host));
    cJSON_AddStringToObject(o, "name", net_name());
    cJSON_AddStringToObject(o, "host", host);
    cJSON_AddStringToObject(o, "firmware", esp_app_get_description()->version);
    cJSON_AddNumberToObject(o, "volume", dev_volume());
    cJSON_AddNumberToObject(o, "brightness", dev_brightness());
    for (int i = 0; i < pack_count(); i++) cJSON_AddItemToArray(list, cJSON_CreateString(pack_get(i)->id));
    size_t used, total;
    storage_usage(&used, &total);
    cJSON_AddNumberToObject(o, "used", used);
    cJSON_AddNumberToObject(o, "total", total);
    cJSON_AddBoolToObject(o, "sent_pack", storage_exists(STORAGE "/pack.json"));
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t r = reply(req, "200 OK", s);
    free(s);
    return r;
}

// Letters, digits, . _ - and / only; no "..", no leading slash. Keeps writes inside /storage.
static bool safe_path(const char *p)
{
    if (!*p || *p == '/' || strstr(p, "..") || strlen(p) > 96) return false;
    for (const char *c = p; *c; c++)
        if (!(isalnum((unsigned char)*c) || strchr("._-/", *c))) return false;
    return true;
}

static void make_parents(char *path)
{
    for (char *s = path + strlen(STORAGE) + 1; (s = strchr(s, '/')); s++) {
        *s = 0;
        mkdir(path, 0775);
        *s = '/';
    }
}

static esp_err_t on_put(httpd_req_t *req)
{
    const char *rel = req->uri + strlen("/api/files/");
    char path[128], tmp[136];
    if (!safe_path(rel)) return reply(req, "400 Bad Request", "{\"error\":\"bad path\"}");
    snprintf(path, sizeof(path), STORAGE "/%s", rel);
    snprintf(tmp, sizeof(tmp), "%s.part", path);
    make_parents(path);
    FILE *f = fopen(tmp, "wb");
    if (!f) return reply(req, "500 Internal Server Error", "{\"error\":\"can't create the file\"}");
    static char *buf;
    if (!buf) buf = heap_caps_malloc(8192, MALLOC_CAP_SPIRAM);
    size_t left = req->content_len;
    bool ok = buf != NULL;
    while (ok && left > 0) {
        int n = httpd_req_recv(req, buf, left < 8192 ? left : 8192);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0 || fwrite(buf, 1, n, f) != (size_t)n) ok = false;
        else left -= n;
    }
    fclose(f);
    if (ok) { unlink(path); ok = rename(tmp, path) == 0; }
    if (!ok) {
        unlink(tmp);
        ESP_LOGE(TAG, "upload of %s failed (storage full?)", rel);
        return reply(req, "507 Insufficient Storage", "{\"error\":\"write failed: storage full?\"}");
    }
    ESP_LOGI(TAG, "got %s (%u bytes)", rel, (unsigned)req->content_len);
    return reply(req, "200 OK", "{\"ok\":true}");
}

static void remove_tree(const char *dir)
{
    DIR *d = opendir(dir);
    if (!d) return;
    struct dirent *e;
    char p[160];
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        if (strlen(dir) + strlen(e->d_name) + 2 > sizeof(p)) continue;   // longer than we ever write
        strcpy(p, dir); strcat(p, "/"); strcat(p, e->d_name);
        if (e->d_type == DT_DIR) remove_tree(p); else unlink(p);
    }
    closedir(d);
    rmdir(dir);
}

static esp_err_t on_wipe(httpd_req_t *req)
{
    unlink(STORAGE "/pack.json");
    pack_forget_last();   // the new pack starts on the persona Studio was showing
    remove_tree(STORAGE "/voices");
    remove_tree(STORAGE "/faces");
    ESP_LOGI(TAG, "wiped the sent pack");
    return reply(req, "200 OK", "{\"ok\":true}");
}

// ---- Wi-Fi: the known networks (net.c). Names go out, passwords only ever come in. ----
static cJSON *read_json(httpd_req_t *req)
{
    if (req->content_len == 0 || req->content_len > 4096) return NULL;
    char *buf = heap_caps_malloc(req->content_len + 1, MALLOC_CAP_SPIRAM);
    if (!buf) return NULL;
    size_t got = 0;
    while (got < req->content_len) {
        int n = httpd_req_recv(req, buf + got, req->content_len - got);
        if (n == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (n <= 0) { free(buf); return NULL; }
        got += n;
    }
    buf[got] = 0;
    cJSON *j = cJSON_Parse(buf);
    memset(buf, 0, got);   // it may hold passwords
    free(buf);
    return j;
}

static esp_err_t wifi_reply(httpd_req_t *req, cJSON *extra_errors)
{
    cJSON *o = net_wifi_json();
    if (extra_errors) cJSON_AddItemToObject(o, "errors", extra_errors);
    char *s = cJSON_PrintUnformatted(o);
    cJSON_Delete(o);
    esp_err_t r = reply(req, "200 OK", s);
    free(s);
    return r;
}

static esp_err_t on_wifi_get(httpd_req_t *req) { return wifi_reply(req, NULL); }

// {"networks": [{"ssid": "…", "password": "…"}, …]}: added (or updated) without joining.
static esp_err_t on_wifi_put(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const cJSON *list = cJSON_GetObjectItem(j, "networks"), *n;
    if (!cJSON_IsArray(list)) { cJSON_Delete(j); return reply(req, "400 Bad Request", "{\"error\":\"expected {\\\"networks\\\": [{ssid, password}]}\"}"); }
    cJSON *errors = cJSON_CreateArray();
    int added = 0;
    // Last first, so the list's first network ends up first (newest) on the board.
    for (int i = cJSON_GetArraySize(list) - 1; i >= 0; i--) {
        n = cJSON_GetArrayItem(list, i);
        const char *ssid = cJSON_GetStringValue(cJSON_GetObjectItem(n, "ssid"));
        const char *pass = cJSON_GetStringValue(cJSON_GetObjectItem(n, "password"));
        if (ssid && net_known_add(ssid, pass ? pass : "") == ESP_OK) added++;
        else cJSON_AddItemToArray(errors, cJSON_CreateString(ssid ? ssid : "(no ssid)"));
    }
    cJSON_Delete(j);
    ESP_LOGI(TAG, "Wi-Fi: %d network%s added", added, added == 1 ? "" : "s");
    if (!cJSON_GetArraySize(errors)) { cJSON_Delete(errors); errors = NULL; }
    return wifi_reply(req, errors);
}

// {"ssid": "…"}
static esp_err_t on_wifi_forget(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *ssid = cJSON_GetStringValue(cJSON_GetObjectItem(j, "ssid"));
    bool ok = ssid && net_known_forget(ssid);
    if (ok) ESP_LOGI(TAG, "Wi-Fi: forgot %s", ssid);
    cJSON_Delete(j);
    if (!ok) return reply(req, "404 Not Found", "{\"error\":\"no such network\"}");
    return wifi_reply(req, NULL);
}

// ---- can the board reach its servers? (brain.c brain_check) ----
// POST with no body: the model servers it uses. {"base_url": "…", "api_key": "…"}: that one.
// The check runs in its own task: a TLS handshake needs more stack than httpd's.
typedef struct { char *base, *key; cJSON *result; SemaphoreHandle_t done; } check_job_t;

static void check_task(void *arg)
{
    check_job_t *job = arg;
    job->result = brain_check(job->base, job->key);
    xSemaphoreGive(job->done);
    vTaskDeleteWithCaps(NULL);
}

static esp_err_t on_check(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *b = cJSON_GetStringValue(cJSON_GetObjectItem(j, "base_url"));
    const char *k = cJSON_GetStringValue(cJSON_GetObjectItem(j, "api_key"));
    check_job_t job = { .base = b && *b ? strdup(b) : NULL, .key = k ? strdup(k) : NULL,
                        .done = xSemaphoreCreateBinary() };
    cJSON_Delete(j);
    // Bounded by the checks' own timeouts (10 s a server), so waiting for it is safe.
    if (!job.done || xTaskCreatePinnedToCoreWithCaps(check_task, "check", 10240, &job, 4, NULL, 1, MALLOC_CAP_SPIRAM) != pdPASS) {
        free(job.base); free(job.key);
        if (job.done) vSemaphoreDelete(job.done);
        return reply(req, "503 Service Unavailable", "{\"error\":\"no memory for the check\"}");
    }
    xSemaphoreTake(job.done, portMAX_DELAY);
    vSemaphoreDelete(job.done);
    free(job.base);
    if (job.key) { memset(job.key, 0, strlen(job.key)); free(job.key); }
    char *s = cJSON_PrintUnformatted(job.result);
    cJSON_Delete(job.result);
    esp_err_t r = reply(req, "200 OK", s ? s : "{}");
    free(s);
    return r;
}

// Rename the device: {"name": "Kitchen"} ("" clears it). Answers like /api/info's name and host.
static esp_err_t on_name(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(j, "name"));
    esp_err_t err = name ? net_set_name(name) : ESP_ERR_INVALID_ARG;
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG)
        return reply(req, "400 Bad Request", "{\"error\":\"a name is up to 24 letters, digits, spaces and . _ ' -\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save the name\"}");
    char host[DEVICE_NAME_MAX + 8], out[96];
    net_host(host, sizeof(host));
    snprintf(out, sizeof(out), "{\"name\":\"%s\",\"host\":\"%s\"}", net_name(), host);
    return reply(req, "200 OK", out);
}

// Volume and brightness: {"volume": 0..100, "brightness": 10..100}, either one. Applied at once.
static esp_err_t on_device(httpd_req_t *req)
{
    cJSON *j = read_json(req);
    const cJSON *v = cJSON_GetObjectItem(j, "volume"), *b = cJSON_GetObjectItem(j, "brightness");
    esp_err_t err = !j || (!cJSON_IsNumber(v) && !cJSON_IsNumber(b)) ? ESP_ERR_INVALID_ARG
        : dev_set(cJSON_IsNumber(v) ? v->valueint : -1, cJSON_IsNumber(b) ? b->valueint : -1);
    cJSON_Delete(j);
    if (err == ESP_ERR_INVALID_ARG)
        return reply(req, "400 Bad Request", "{\"error\":\"volume is 0..100, brightness 10..100\"}");
    if (err != ESP_OK) return reply(req, "500 Internal Server Error", "{\"error\":\"couldn't save it\"}");
    char out[64];
    snprintf(out, sizeof(out), "{\"volume\":%d,\"brightness\":%d}", dev_volume(), dev_brightness());
    return reply(req, "200 OK", out);
}

// Studio's send progress, for the screen: body "pct upto" (plain text, so no CORS preflight),
// "-1" when a send fails. Old apps never call it; the box lets go by itself if they stop.
static esp_err_t on_progress(httpd_req_t *req)
{
    char b[24] = "";
    int n = req->content_len < sizeof(b) - 1 ? httpd_req_recv(req, b, req->content_len) : -1;
    int pct = -1, upto = -1;
    if (n <= 0 || sscanf(b, "%d %d", &pct, &upto) < 1) return reply(req, "400 Bad Request", "{\"error\":\"send: pct upto\"}");
    face_progress(pct, upto);
    return reply(req, "200 OK", "{\"ok\":true}");
}

static void restart_soon(void *arg)
{
    vTaskDelay(pdMS_TO_TICKS(400));   // let the reply go out first
    esp_restart();
}

static esp_err_t on_restart(httpd_req_t *req)
{
    face_caption("Loading the new personas...");
    esp_err_t r = reply(req, "200 OK", "{\"ok\":true}");
    xTaskCreate(restart_soon, "restart", 2048, NULL, 5, NULL);
    return r;
}

esp_err_t server_start(void)
{
    httpd_config_t cfg = HTTPD_DEFAULT_CONFIG();
    cfg.uri_match_fn = httpd_uri_match_wildcard;
    cfg.stack_size = 6144;
    cfg.max_uri_handlers = 14;
    cfg.recv_wait_timeout = 15;
    httpd_handle_t h;
    esp_err_t err = httpd_start(&h, &cfg);
    if (err != ESP_OK) { ESP_LOGE(TAG, "httpd: %s", esp_err_to_name(err)); return err; }
    const httpd_uri_t routes[] = {
        {.uri = "/api/*", .method = HTTP_OPTIONS, .handler = on_options},
        {.uri = "/api/info", .method = HTTP_GET, .handler = on_info},
        {.uri = "/api/files/*", .method = HTTP_PUT, .handler = on_put},
        {.uri = "/api/wipe", .method = HTTP_POST, .handler = on_wipe},
        {.uri = "/api/restart", .method = HTTP_POST, .handler = on_restart},
        {.uri = "/api/wifi", .method = HTTP_GET, .handler = on_wifi_get},
        {.uri = "/api/wifi", .method = HTTP_PUT, .handler = on_wifi_put},
        {.uri = "/api/wifi/forget", .method = HTTP_POST, .handler = on_wifi_forget},
        {.uri = "/api/check", .method = HTTP_POST, .handler = on_check},
        {.uri = "/api/progress", .method = HTTP_POST, .handler = on_progress},
        {.uri = "/api/name", .method = HTTP_POST, .handler = on_name},
        {.uri = "/api/device", .method = HTTP_POST, .handler = on_device},
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); i++) httpd_register_uri_handler(h, &routes[i]);
    ESP_LOGI(TAG, "listening on port 80 for Studio");
    return ESP_OK;
}
