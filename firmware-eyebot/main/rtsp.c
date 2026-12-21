// RTSP on port 554: rtsp://<eyebot>/ plays the camera as Motion JPEG over RTP (RFC 2435), the
// format the sensor already makes, so nothing is re-encoded. VLC, ffmpeg, Home Assistant and most
// NVRs play it, over UDP or interleaved in the RTSP connection (TCP). Up to MAX_CLIENTS at once.
// No login: like the dashboard, watching is open on the LAN.
#include <string.h>
#include <strings.h>
#include <stdlib.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "lwip/sockets.h"
#include "eyebot.h"

static const char *TAG = "rtsp";
#define RTSP_PORT 554
#define MAX_CLIENTS 3
#define RTP_PAYLOAD 1400
#define REQ_MAX 2048

static int s_clients;
int rtsp_clients(void) { return s_clients; }

typedef struct {
    int sock;
    bool tcp, playing, quit;
    int channel;                 // interleaved RTP channel (TCP)
    int udp;                     // RTP socket (UDP)
    struct sockaddr_in dest;
    uint16_t seq;
    uint32_t ssrc;
    char session[12];
    char req[REQ_MAX + 1];
    int n;
    uint8_t pkt[4 + 12 + 8 + 4 + 4 + 128 + RTP_PAYLOAD];   // one RTP packet (TCP: with its $ prefix)
} client_t;

// ---- JPEG -> RFC 2435 ---------------------------------------------------------------------------
typedef struct {
    uint8_t type;                // 0: 4:2:2, 1: 4:2:0 (+64 with restart markers)
    uint8_t w8, h8;              // size in 8-pixel blocks
    const uint8_t *q[2];         // luma and chroma quantization tables (64 bytes each)
    uint16_t dri;
    const uint8_t *scan;         // entropy-coded data, up to (not including) EOI
    size_t scan_len;
} jpeg_t;

static bool jpeg_parse(const uint8_t *d, size_t n, jpeg_t *j)
{
    memset(j, 0, sizeof(*j));
    j->type = 255;
    if (n < 4 || d[0] != 0xFF || d[1] != 0xD8) return false;
    size_t i = 2;
    while (i + 4 <= n) {
        if (d[i] != 0xFF) return false;
        uint8_t m = d[i + 1];
        if (m == 0xFF) { i++; continue; }
        if (m == 0xD8 || m == 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
        size_t len = (d[i + 2] << 8) | d[i + 3];
        if (len < 2 || i + 2 + len > n) return false;
        const uint8_t *s = d + i + 4;
        size_t sl = len - 2;
        if (m == 0xDB) {                               // DQT: one or more 8-bit tables
            for (size_t k = 0; k + 65 <= sl; k += 65) {
                if (s[k] >> 4) return false;           // 16-bit tables can't go in RFC 2435
                int id = s[k] & 15;
                if (id < 2) j->q[id] = s + k + 1;
            }
        } else if (m == 0xC0) {                        // baseline SOF
            if (sl < 6 + 9 || s[5] != 3) return false;
            int h = (s[1] << 8) | s[2], w = (s[3] << 8) | s[4];
            j->w8 = (w + 7) / 8 > 255 ? 255 : (w + 7) / 8;
            j->h8 = (h + 7) / 8 > 255 ? 255 : (h + 7) / 8;
            j->type = s[7] == 0x21 ? 0 : s[7] == 0x22 ? 1 : 255;
        } else if (m >= 0xC1 && m <= 0xCF && m != 0xC4 && m != 0xC8 && m != 0xCC) {
            return false;                              // progressive and the rest: not for RTP
        } else if (m == 0xDD && sl >= 2) {
            j->dri = (s[0] << 8) | s[1];
        } else if (m == 0xDA) {                        // SOS: the scan follows to EOI
            j->scan = d + i + 2 + len;
            size_t end = n;
            while (end > (size_t)(j->scan - d) + 2 && !(d[end - 2] == 0xFF && d[end - 1] == 0xD9)) end--;
            if (end <= (size_t)(j->scan - d) + 2) return false;
            j->scan_len = end - 2 - (j->scan - d);
            if (!j->q[1]) j->q[1] = j->q[0];           // one table for both
            if (j->dri) j->type += 64;
            return j->type != 255 && j->q[0] && j->w8 && j->h8;
        }
        i += 2 + len;
    }
    return false;
}

static bool send_all(int sock, const uint8_t *p, size_t len)
{
    while (len) {
        int r = send(sock, p, len, 0);
        if (r <= 0) return false;
        p += r;
        len -= r;
    }
    return true;
}

static bool send_frame(client_t *c, const frame_t *f)
{
    jpeg_t j;
    if (!jpeg_parse(f->buf, f->len, &j)) return true;   // skip a frame we can't send
    uint8_t *pkt = c->pkt;
    uint32_t ts = (uint32_t)(esp_timer_get_time() * 9 / 100);   // 90 kHz
    size_t off = 0;
    while (off < j.scan_len) {
        uint8_t *p = pkt + 4;
        size_t h = 12;
        p[h++] = 0;
        p[h++] = off >> 16; p[h++] = off >> 8; p[h++] = off;
        p[h++] = j.type;
        p[h++] = 255;                                  // Q >= 128: the tables come with the frame
        p[h++] = j.w8;
        p[h++] = j.h8;
        if (j.dri) { p[h++] = j.dri >> 8; p[h++] = j.dri; p[h++] = 0xFF; p[h++] = 0xFF; }
        if (off == 0) {
            p[h++] = 0; p[h++] = 0; p[h++] = 0; p[h++] = 128;
            memcpy(p + h, j.q[0], 64); h += 64;
            memcpy(p + h, j.q[1], 64); h += 64;
        }
        size_t room = RTP_PAYLOAD - (h - 12);
        size_t chunk = j.scan_len - off < room ? j.scan_len - off : room;
        bool last = off + chunk == j.scan_len;
        p[0] = 0x80;
        p[1] = 26 | (last ? 0x80 : 0);
        p[2] = c->seq >> 8; p[3] = c->seq; c->seq++;
        p[4] = ts >> 24; p[5] = ts >> 16; p[6] = ts >> 8; p[7] = ts;
        p[8] = c->ssrc >> 24; p[9] = c->ssrc >> 16; p[10] = c->ssrc >> 8; p[11] = c->ssrc;
        memcpy(p + h, j.scan + off, chunk);
        size_t total = h + chunk;
        if (c->tcp) {
            pkt[0] = '$'; pkt[1] = c->channel; pkt[2] = total >> 8; pkt[3] = total;
            if (!send_all(c->sock, pkt, total + 4)) return false;
        } else {
            sendto(c->udp, p, total, 0, (struct sockaddr *)&c->dest, sizeof(c->dest));
        }
        off += chunk;
    }
    return true;
}

// ---- requests -----------------------------------------------------------------------------------
static bool header(const char *req, const char *name, char *out, size_t len)
{
    size_t nl = strlen(name);
    for (const char *p = strstr(req, "\r\n"); p; p = strstr(p + 2, "\r\n")) {
        const char *line = p + 2;
        if (!strncasecmp(line, name, nl) && line[nl] == ':') {
            line += nl + 1;
            while (*line == ' ') line++;
            size_t k = strcspn(line, "\r\n");
            if (k >= len) k = len - 1;
            memcpy(out, line, k);
            out[k] = 0;
            return true;
        }
    }
    return false;
}

static void respond(client_t *c, const char *cseq, const char *status, const char *extra, const char *body)
{
    char out[768];
    int n = snprintf(out, sizeof(out), "RTSP/1.0 %s\r\nCSeq: %s\r\nServer: EyeBot\r\n%s", status, cseq, extra ? extra : "");
    if (body) n += snprintf(out + n, sizeof(out) - n, "Content-Length: %d\r\n\r\n%s", (int)strlen(body), body);
    else n += snprintf(out + n, sizeof(out) - n, "\r\n");
    if (n > 0 && n < (int)sizeof(out)) send_all(c->sock, (const uint8_t *)out, n);
}

static void local_ip(client_t *c, char *out, size_t len)
{
    struct sockaddr_in a;
    socklen_t al = sizeof(a);
    out[0] = 0;
    if (getsockname(c->sock, (struct sockaddr *)&a, &al) == 0) inet_ntoa_r(a.sin_addr, out, len);
}

static void handle(client_t *c, const char *req)
{
    char method[16] = "", cseq[16] = "0", extra[256];
    sscanf(req, "%15s", method);
    header(req, "CSeq", cseq, sizeof(cseq));
    char sess[48];
    snprintf(sess, sizeof(sess), "Session: %s;timeout=60\r\n", c->session);

    if (!strcmp(method, "OPTIONS")) {
        respond(c, cseq, "200 OK", "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN, GET_PARAMETER\r\n", NULL);
    } else if (!strcmp(method, "DESCRIBE")) {
        char ip[16], sdp[256];
        local_ip(c, ip, sizeof(ip));
        snprintf(sdp, sizeof(sdp),
                 "v=0\r\no=- %lu 1 IN IP4 %s\r\ns=%s\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\n"
                 "a=control:*\r\nm=video 0 RTP/AVP 26\r\na=control:track1\r\n",
                 (unsigned long)c->ssrc, ip, dev_name());
        snprintf(extra, sizeof(extra), "Content-Base: rtsp://%s/\r\nContent-Type: application/sdp\r\n", ip);
        respond(c, cseq, "200 OK", extra, sdp);
    } else if (!strcmp(method, "SETUP")) {
        char tr[160] = "";
        header(req, "Transport", tr, sizeof(tr));
        int a = 0, b = 0;
        const char *il = strstr(tr, "interleaved="), *cp = strstr(tr, "client_port=");
        if (strstr(tr, "/TCP") || il) {
            c->tcp = true;
            if (il) sscanf(il + 12, "%d-%d", &a, &b); else { a = 0; b = 1; }
            c->channel = a;
            snprintf(extra, sizeof(extra), "Transport: RTP/AVP/TCP;unicast;interleaved=%d-%d\r\n%s", a, b ? b : a + 1, sess);
            respond(c, cseq, "200 OK", extra, NULL);
        } else if (cp && sscanf(cp + 12, "%d-%d", &a, &b) >= 1) {
            c->tcp = false;
            struct sockaddr_in peer;
            socklen_t pl = sizeof(peer);
            getpeername(c->sock, (struct sockaddr *)&peer, &pl);
            c->dest = peer;
            c->dest.sin_port = htons(a);
            if (c->udp < 0) {
                c->udp = socket(AF_INET, SOCK_DGRAM, 0);
                struct sockaddr_in any = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_ANY), .sin_port = 0 };
                bind(c->udp, (struct sockaddr *)&any, sizeof(any));
            }
            struct sockaddr_in mine;
            socklen_t ml = sizeof(mine);
            getsockname(c->udp, (struct sockaddr *)&mine, &ml);
            int sp = ntohs(mine.sin_port);
            snprintf(extra, sizeof(extra), "Transport: RTP/AVP;unicast;client_port=%d-%d;server_port=%d-%d\r\n%s",
                     a, b ? b : a + 1, sp, sp + 1, sess);
            respond(c, cseq, "200 OK", extra, NULL);
        } else {
            respond(c, cseq, "461 Unsupported Transport", NULL, NULL);
        }
    } else if (!strcmp(method, "PLAY")) {
        snprintf(extra, sizeof(extra), "Range: npt=0.000-\r\n%s", sess);
        respond(c, cseq, "200 OK", extra, NULL);
        c->playing = true;
        ESP_LOGI(TAG, "playing (%s)", c->tcp ? "TCP" : "UDP");
    } else if (!strcmp(method, "TEARDOWN")) {
        respond(c, cseq, "200 OK", sess, NULL);
        c->quit = true;
    } else if (!strcmp(method, "GET_PARAMETER") || !strcmp(method, "SET_PARAMETER")) {
        respond(c, cseq, "200 OK", sess, NULL);
    } else {
        respond(c, cseq, "501 Not Implemented", NULL, NULL);
    }
}

// What came in: RTSP requests, and interleaved RTCP from the player ($ + channel + length), skipped.
static bool take_input(client_t *c)
{
    int r = recv(c->sock, c->req + c->n, REQ_MAX - c->n, MSG_DONTWAIT);
    if (r == 0) return false;
    if (r < 0) return errno == EAGAIN || errno == EWOULDBLOCK;
    c->n += r;
    for (;;) {
        if (c->n >= 1 && c->req[0] == '$') {
            if (c->n < 4) break;
            int len = 4 + (((uint8_t)c->req[2] << 8) | (uint8_t)c->req[3]);
            if (len > REQ_MAX) return false;
            if (c->n < len) break;
            memmove(c->req, c->req + len, c->n - len);
            c->n -= len;
            continue;
        }
        c->req[c->n] = 0;
        char *end = strstr(c->req, "\r\n\r\n");
        if (!end) {
            if (c->n == REQ_MAX) return false;
            break;
        }
        size_t hl = end + 4 - c->req;
        char clen[12];
        *end = 0;
        size_t body = header(c->req, "Content-Length", clen, sizeof(clen)) ? strtoul(clen, NULL, 10) : 0;
        if (hl + body > REQ_MAX) return false;
        if (c->n < (int)(hl + body)) { *end = '\r'; break; }
        handle(c, c->req);
        memmove(c->req, c->req + hl + body, c->n - hl - body);
        c->n -= hl + body;
        if (c->quit) return false;
    }
    return true;
}

static void client_task(void *arg)
{
    client_t *c = arg;
    struct timeval tv = { .tv_sec = 3 };
    setsockopt(c->sock, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    int nodelay = 1;
    setsockopt(c->sock, IPPROTO_TCP, TCP_NODELAY, &nodelay, sizeof(nodelay));
    uint32_t last = 0;
    while (!c->quit) {
        if (!c->playing) {
            fd_set rd;
            FD_ZERO(&rd);
            FD_SET(c->sock, &rd);
            struct timeval wait = { .tv_sec = 60 };
            if (select(c->sock + 1, &rd, NULL, NULL, &wait) <= 0) break;   // silent a minute: gone
        }
        if (!take_input(c)) break;
        if (!c->playing) continue;
        frame_t *f = eye_frame(last, 200);
        if (!f) continue;
        last = f->seq;
        bool ok = send_frame(c, f);
        eye_release(f);
        if (!ok) break;
    }
    ESP_LOGI(TAG, "viewer left");
    if (c->udp >= 0) close(c->udp);
    close(c->sock);
    free(c);
    __atomic_sub_fetch(&s_clients, 1, __ATOMIC_SEQ_CST);
    vTaskDelete(NULL);
}

static void listen_task(void *arg)
{
    int ls = socket(AF_INET, SOCK_STREAM, IPPROTO_IP);
    int yes = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &yes, sizeof(yes));
    struct sockaddr_in a = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_ANY), .sin_port = htons(RTSP_PORT) };
    if (bind(ls, (struct sockaddr *)&a, sizeof(a)) || listen(ls, 2)) {
        ESP_LOGE(TAG, "can't listen on %d", RTSP_PORT);
        close(ls);
        vTaskDelete(NULL);
    }
    ESP_LOGI(TAG, "listening on port %d", RTSP_PORT);
    for (;;) {
        int s = accept(ls, NULL, NULL);
        if (s < 0) { vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        if (__atomic_add_fetch(&s_clients, 1, __ATOMIC_SEQ_CST) > MAX_CLIENTS) {
            __atomic_sub_fetch(&s_clients, 1, __ATOMIC_SEQ_CST);
            static const char busy[] = "RTSP/1.0 453 Not Enough Bandwidth\r\nCSeq: 0\r\n\r\n";
            send(s, busy, sizeof(busy) - 1, 0);
            close(s);
            continue;
        }
        client_t *c = calloc(1, sizeof(*c));
        if (!c) { close(s); __atomic_sub_fetch(&s_clients, 1, __ATOMIC_SEQ_CST); continue; }
        c->sock = s;
        c->udp = -1;
        c->ssrc = esp_random();
        c->seq = esp_random();
        snprintf(c->session, sizeof(c->session), "%08lX", (unsigned long)esp_random());
        if (xTaskCreate(client_task, "rtsp-c", 4096, c, 4, NULL) != pdPASS) {
            close(s);
            free(c);
            __atomic_sub_fetch(&s_clients, 1, __ATOMIC_SEQ_CST);
        }
    }
}

void rtsp_start(void)
{
    xTaskCreate(listen_task, "rtsp", 3072, NULL, 4, NULL);
}
