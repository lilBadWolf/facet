// Facet link: the ESP-NOW protocol between the face (ESP32-S3) and body nodes (ESP32-C3).
// Shared by firmware/ (the face) and firmware-node/ (the node template). Change it here only.
//
// Rules that keep it easy to extend later:
//  - Every frame starts with link_hdr_t. Receivers drop frames with the wrong magic and
//    ignore message types they don't know, so new types never break old firmware.
//  - Bump LINK_VERSION only for changes old firmware would misread. Adding a message type,
//    or a JSON key in a command, is not such a change.
//  - Commands and events carry compact JSON ({"do":"drive","l":0.6,"r":0.6,"ms":800}).
//    Nodes ignore keys they don't know. That's slower than packed structs but trivially
//    extensible, and at ~1 ms per frame speed isn't the constraint.
//
// The channel rule: Wi-Fi and ESP-NOW share one radio, so the face's ESP-NOW runs on its
// router's channel (channel 1 when it has no Wi-Fi). Nodes don't join Wi-Fi; they find the
// face by sending PROBE on each channel until a BEACON answers, then stay there. The face
// beacons every LINK_BEACON_MS, and immediately whenever its channel changes. A node that
// hears no beacon for LINK_LOST_MS stops its outputs and scans again.
#pragma once
#include <stdint.h>

#define LINK_MAGIC        0x46      // 'F'
#define LINK_VERSION      1
#define LINK_BEACON_MS    1000      // face -> broadcast
#define LINK_LOST_MS      3500      // node: no beacon this long = face gone, stop and rescan
#define LINK_PROBE_WAIT_MS 120      // node: listen this long on each channel after a PROBE
#define LINK_MAX_JSON     200       // ESP-NOW v1 frames carry 250 bytes; leave room for the header
#define LINK_NAME_LEN     16

typedef enum {
    LINK_BEACON = 1,   // face -> all:  "I'm here, on this channel"      payload: link_beacon_t
    LINK_PROBE  = 2,   // node -> all:  "is a face on this channel?"     payload: none
    LINK_HELLO  = 3,   // node -> face: "I'm a <role> node"               payload: link_hello_t
    LINK_CMD    = 4,   // face -> node: do something                     payload: JSON
    LINK_EVENT  = 5,   // node -> face: something happened (bump, PIR)   payload: JSON
} link_type_t;

typedef enum {         // what a node is for; the face addresses commands by role
    LINK_ROLE_ANY    = 0,
    LINK_ROLE_WHEELS = 1,
    LINK_ROLE_HEAD   = 2,
    LINK_ROLE_LIGHTS = 3,
    LINK_ROLE_SENSES = 4,
} link_role_t;

typedef struct __attribute__((packed)) {
    uint8_t  magic;      // LINK_MAGIC
    uint8_t  version;    // LINK_VERSION
    uint8_t  type;       // link_type_t
    uint8_t  role;       // sender's role (nodes) or target role (face CMD; 0 = any)
    uint16_t seq;        // per-sender counter; receivers can drop repeats
    uint8_t  channel;    // sender's current Wi-Fi channel
    uint8_t  len;        // payload bytes that follow
} link_hdr_t;

typedef struct __attribute__((packed)) {
    char     name[LINK_NAME_LEN];   // the face's mDNS hostname, cut to 15 characters
    uint32_t uptime_ms;
} link_beacon_t;

// What a face sends since 2027: the same, and more after it for the other faces, which tell by the loudness
// how close it is (firmware/main/nomad.c). Nodes read the first part only.
typedef struct __attribute__((packed)) {
    link_beacon_t b;
    uint8_t  flags;                 // NOMAD_MOVES, NOMAD_OPEN
    char     client[32];            // its whole name, as the tool server knows it
    char     persona[48];           // who it is now
} link_face_t;

typedef struct __attribute__((packed)) {
    char     name[LINK_NAME_LEN];   // the node's name, e.g. "wheels"
    uint8_t  fw_major, fw_minor;
} link_hello_t;

// Validates a received frame; returns the payload length, or -1 to drop it.
static inline int link_check(const uint8_t *data, int len)
{
    if (len < (int)sizeof(link_hdr_t)) return -1;
    const link_hdr_t *h = (const link_hdr_t *)data;
    if (h->magic != LINK_MAGIC || h->version != LINK_VERSION) return -1;
    if ((int)sizeof(link_hdr_t) + h->len > len) return -1;
    return h->len;
}
