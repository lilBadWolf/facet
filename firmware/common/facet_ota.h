// Firmware updates over Wi-Fi for the small Facet devices (EyeBot, SenseBot): POST the app image
// (build/<project>.bin, the "-app.bin" of a build) as the request body.
// It's written to the other OTA slot, checked (the image's project name must match, so a SenseBot
// can't be sent an EyeBot's firmware), and booted into on restart. Include in one .c file, then
// register facet_ota_handler behind the PIN guard. Needs app_update and esp_app_format.
#pragma once
#include <string.h>
#include "esp_app_format.h"
#include "esp_http_server.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

static void facet_ota_restart(void *arg) { vTaskDelay(pdMS_TO_TICKS(700)); esp_restart(); }

// project: the name the image must carry ("eyebot", "sensebot"). reply(req, status, json) answers.
static esp_err_t facet_ota(httpd_req_t *req, const char *project,
                           esp_err_t (*reply)(httpd_req_t *, const char *, const char *))
{
    const esp_partition_t *to = esp_ota_get_next_update_partition(NULL);
    const size_t head = sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t) + sizeof(esp_app_desc_t);
    size_t len = req->content_len;
    if (!to) return reply(req, "500 Internal Server Error", "{\"error\":\"no update slot\"}");
    if (len < head || len > to->size) return reply(req, "400 Bad Request", "{\"error\":\"that's not a firmware image of the right size\"}");
    char *buf = malloc(4096);
    if (!buf) return reply(req, "503 Service Unavailable", "{\"error\":\"no memory\"}");
    esp_ota_handle_t ota = 0;
    esp_err_t err = ESP_OK;
    size_t got = 0, have = 0;   // have: bytes in buf not yet written
    bool begun = false;
    while (got < len && err == ESP_OK) {
        int r = httpd_req_recv(req, buf + have, (len - got < 4096 - have) ? len - got : 4096 - have);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (r <= 0) { err = ESP_FAIL; break; }
        got += r;
        have += r;
        if (!begun) {
            if (have < head && got < len) continue;               // the header first, whole
            const esp_app_desc_t *d = (const esp_app_desc_t *)(buf + sizeof(esp_image_header_t) + sizeof(esp_image_segment_header_t));
            if (((const esp_image_header_t *)buf)->magic != ESP_IMAGE_HEADER_MAGIC || strncmp(d->project_name, project, sizeof(d->project_name))) {
                err = ESP_ERR_INVALID_VERSION;
                break;
            }
            if ((err = esp_ota_begin(to, OTA_WITH_SEQUENTIAL_WRITES, &ota)) != ESP_OK) break;
            begun = true;
        }
        err = esp_ota_write(ota, buf, have);
        have = 0;
    }
    free(buf);
    if (err == ESP_OK) err = esp_ota_end(ota);
    else if (begun) esp_ota_abort(ota);
    if (err == ESP_OK) err = esp_ota_set_boot_partition(to);
    if (err == ESP_ERR_INVALID_VERSION) return reply(req, "400 Bad Request", "{\"error\":\"that isn't firmware for this device\"}");
    if (err != ESP_OK) {
        char out[96];
        snprintf(out, sizeof(out), "{\"error\":\"update failed: %s\"}", esp_err_to_name(err));
        return reply(req, err == ESP_ERR_OTA_VALIDATE_FAILED ? "400 Bad Request" : "500 Internal Server Error", out);
    }
    esp_err_t r = reply(req, "200 OK", "{\"ok\":true,\"restarting\":true}");
    xTaskCreate(facet_ota_restart, "restart", 2048, NULL, 5, NULL);
    return r;
}
