// The Facet board's own sensors (its GET /api/sensors: battery and power, tilt and turning, the
// room's sound level), for this SenseBot's dashboard. The board is the one link.c found for our
// Facet (through an EyeBot when we belong to one). Asked once a second, only while someone has
// the dashboard open.
#include <string.h>
#include "sensor.h"
#include "esp_http_client.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mdns.h"

static const char *TAG = "board";

static SemaphoreHandle_t s_mux;
static char *s_json;                 // the board's last answer
static int64_t s_at, s_wanted;       // when it came; when the dashboard last asked
static char s_host[64], s_ip[16];

static bool fetch(char *buf, size_t n)
{
    char url[64];
    snprintf(url, sizeof(url), "http://%s/api/sensors", s_ip);
    esp_http_client_config_t cfg = { .url = url, .timeout_ms = 3000 };
    esp_http_client_handle_t h = esp_http_client_init(&cfg);
    if (!h) return false;
    int len = -1;
    if (esp_http_client_open(h, 0) == ESP_OK && esp_http_client_fetch_headers(h) >= 0 && esp_http_client_get_status_code(h) == 200) {
        int got = 0, r;
        while (got < (int)n - 1 && (r = esp_http_client_read(h, buf + got, n - 1 - got)) > 0) got += r;
        len = got;
    }
    esp_http_client_cleanup(h);
    if (len <= 0) return false;
    buf[len] = 0;
    return true;
}

static void board_task(void *arg)
{
    static char buf[1536];
    int64_t ip_at = 0;
    for (;;) {
        int64_t now = esp_timer_get_time();
        const char *host = link_facet_host();
        if (!net_connected() || !host[0] || now - s_wanted > 15000000LL) { vTaskDelay(pdMS_TO_TICKS(1000)); continue; }
        if (strcmp(s_host, host) || !s_ip[0] || now - ip_at > 300000000LL) {
            esp_ip4_addr_t ip = {0};
            if (mdns_query_a(host, 2000, &ip) != ESP_OK || !ip.addr) { vTaskDelay(pdMS_TO_TICKS(5000)); continue; }
            snprintf(s_ip, sizeof(s_ip), IPSTR, IP2STR(&ip));
            strlcpy(s_host, host, sizeof(s_host));
            ip_at = now;
            ESP_LOGI(TAG, "%s.local is %s", s_host, s_ip);
        }
        if (fetch(buf, sizeof(buf))) {
            char *copy = strdup(buf);
            xSemaphoreTake(s_mux, portMAX_DELAY);
            free(s_json);
            s_json = copy;
            s_at = esp_timer_get_time();
            xSemaphoreGive(s_mux);
        } else {
            s_ip[0] = 0;   // look it up again: it may have a new address
        }
        vTaskDelay(pdMS_TO_TICKS(1000));
    }
}

void board_start(void)
{
    s_mux = xSemaphoreCreateMutex();
    xTaskCreate(board_task, "board", 4096, NULL, 3, NULL);
}

cJSON *board_json(void)
{
    s_wanted = esp_timer_get_time();
    xSemaphoreTake(s_mux, portMAX_DELAY);
    cJSON *o = s_json ? cJSON_Parse(s_json) : NULL;
    int64_t at = s_at;
    xSemaphoreGive(s_mux);
    if (!o) return NULL;
    cJSON_AddNumberToObject(o, "age_s", (double)((esp_timer_get_time() - at) / 1000000));
    cJSON_AddStringToObject(o, "host", s_host);
    return o;
}
