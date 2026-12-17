#include "server.h"
#include <ctype.h>
#include <dirent.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include "esp_heap_caps.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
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
    cfg.max_uri_handlers = 8;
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
    };
    for (size_t i = 0; i < sizeof(routes) / sizeof(*routes); i++) httpd_register_uri_handler(h, &routes[i]);
    ESP_LOGI(TAG, "listening on port 80 for Studio");
    return ESP_OK;
}
