// The other Facets in this room: see room.h. Same rules and words as web/room.js (keep in step).
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <stdio.h>
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "facet.h"
#include "room.h"

static const char *TAG = "room";

#define SEC 1000000LL
#define BEAT (10 * SEC)                 // still at it: said again this often
#define REST (2 * 60 * SEC)             // quiet: said again this often, for one that has just come on
#define GONE (25 * SEC)                 // not heard from for this long: it's quiet
#define KEEP (15 * 60 * SEC)            // what was said lately
#define FRESH (2 * 60 * SEC)            // just said: always worth knowing; older, only when asked about
#define CHAT_GAP (20 * 60 * SEC)        // at least this long between two rounds of small talk
#define THEM 6
#define SAID 6
#define LINES 6

typedef struct { char client[ROOM_CLIENT], name[ROOM_NAME]; char state; bool music, open; int64_t at; } them_t;   // state: 'i' idle, 's' speaking, 'o' other
typedef struct { char who[ROOM_NAME], text[420], asked[170]; bool me; int64_t at; } said_t;
typedef struct { char client[ROOM_CLIENT], name[ROOM_NAME]; } mate_t;

EXT_RAM_BSS_ATTR static them_t s_them[THEM];
EXT_RAM_BSS_ATTR static said_t s_said[SAID];             // oldest first
EXT_RAM_BSS_ATTR static mate_t s_mates[THEM];
static int s_nsaid, s_nmates;
static int64_t s_spoke_at = -3600 * SEC, s_quiet_at = -3600 * SEC, s_chat_at;
static SemaphoreHandle_t s_mux;

// This turn's words, for the others.
EXT_RAM_BSS_ATTR static char s_text[900], s_asked[320];
static bool s_secret;
static struct { bool on; char to[ROOM_CLIENT], id[24]; int turn, turns; } s_meta;   // the small talk they belong to
static uint32_t s_sent;
static int64_t s_sent_at;

// The small talk going on.
EXT_RAM_BSS_ATTR static struct { bool on, hello; char id[24]; mate_t to; int turns, next, heard, n; struct { bool me; char text[300]; } line[LINES]; } s_chat;
EXT_RAM_BSS_ATTR static char s_before[3][130];           // how the last ones began

#define LOCK() xSemaphoreTake(s_mux, portMAX_DELAY)
#define UNLOCK() xSemaphoreGive(s_mux)

void room_init(void)
{
    s_mux = xSemaphoreCreateMutex();
    s_chat_at = esp_timer_get_time();                    // none right after starting
}

// Copies what fits without cutting a UTF-8 character in half (JSON readers refuse those).
static void copy(char *out, size_t n, const char *in)
{
    size_t l = strlen(in ? in : "");
    if (l >= n) for (l = n - 1; l > 0 && ((unsigned char)in[l] & 0xC0) == 0x80; l--) {}
    memcpy(out, in ? in : "", l);
    out[l] = 0;
}

static const char *str(const cJSON *o, const char *k) { return cJSON_GetStringValue(cJSON_GetObjectItem(o, k)) ?: ""; }
static int num(const cJSON *o, const char *k) { const cJSON *v = cJSON_GetObjectItem(o, k); return cJSON_IsNumber(v) ? v->valueint : 0; }
static bool here(const them_t *t, int64_t now) { return t->client[0] && now - t->at < GONE; }

static void note(const char *who, const char *text, const char *asked, bool me)
{
    if (s_nsaid == SAID) { memmove(s_said, s_said + 1, sizeof(said_t) * (SAID - 1)); s_nsaid--; }
    said_t *s = &s_said[s_nsaid++];
    copy(s->who, sizeof(s->who), who);
    copy(s->text, sizeof(s->text), text);
    copy(s->asked, sizeof(s->asked), asked);
    s->me = me;
    s->at = esp_timer_get_time();
}

static void chat_line(bool me, const char *text)
{
    if (s_chat.n == LINES) { memmove(s_chat.line, s_chat.line + 1, sizeof(s_chat.line[0]) * (LINES - 1)); s_chat.n--; }
    s_chat.line[s_chat.n].me = me;
    copy(s_chat.line[s_chat.n++].text, sizeof(s_chat.line[0].text), text);
}

room_news_t room_hear(const cJSON *e)
{
    const char *client = str(e, "client"), *state = str(e, "state"), *text = str(e, "text");
    const char *name = *str(e, "name") ? str(e, "name") : client;
    if (!*client) return ROOM_NEWS;
    room_news_t news = ROOM_NEWS;
    char st = !strcmp(state, "speaking") ? 's' : !*state || !strcmp(state, "idle") ? 'i' : 'o';
    int64_t now = esp_timer_get_time();
    LOCK();
    them_t *t = NULL, *old = &s_them[0];
    for (int i = 0; i < THEM; i++) {
        if (!strcasecmp(s_them[i].client, client)) { t = &s_them[i]; break; }
        if (!s_them[i].client[0] || s_them[i].at < old->at) old = &s_them[i];
    }
    if (!t) { t = old; memset(t, 0, sizeof(*t)); t->state = 'i'; copy(t->client, sizeof(t->client), client); }
    if (st == 's' || t->state == 's') s_spoke_at = now;
    if (st == 'i' && t->state != 'i') s_quiet_at = now;
    t->state = st;
    copy(t->name, sizeof(t->name), name);
    t->music = cJSON_IsTrue(cJSON_GetObjectItem(e, "music"));
    t->open = cJSON_IsTrue(cJSON_GetObjectItem(e, "open"));
    t->at = now;
    if (st == 'i' && *text) note(name, text, str(e, "asked"), false);
    if (st != 'o' && *text) {
        // Small talk meant for this one: its line, and whether there's one to say back.
        const char *id = str(e, "chat");
        if (*id && !strcasecmp(str(e, "to"), net_name())) {
            if (!s_chat.on || strcmp(s_chat.id, id)) {
                memset(&s_chat, 0, sizeof(s_chat));
                s_chat.on = true;
                copy(s_chat.id, sizeof(s_chat.id), id);
                copy(s_chat.to.client, sizeof(s_chat.to.client), client);
                s_chat.turns = num(e, "turns") ?: 3;
            }
            copy(s_chat.to.name, sizeof(s_chat.to.name), name);
            int turn = num(e, "turn");
            if (s_chat.n && !s_chat.line[s_chat.n - 1].me && s_chat.heard == turn) copy(s_chat.line[s_chat.n - 1].text, sizeof(s_chat.line[0].text), text);
            else chat_line(false, text);                 // not heard as it began (an older Facet)
            s_chat.heard = turn;
            s_chat_at = now;
            bool last = turn >= s_chat.turns || turn >= 6 || turn < 1;
            if (!last) { s_chat.next = turn + 1; news = st == 's' ? ROOM_AHEAD : ROOM_ANSWER; }
            else if (st == 'i') s_chat.on = false;
        }
    }
    UNLOCK();
    return news;
}

void room_set_mates(const cJSON *mates)
{
    LOCK();
    mate_t was[THEM];
    int n = s_nmates;
    memcpy(was, s_mates, sizeof(was));
    s_nmates = 0;
    const cJSON *m;
    cJSON_ArrayForEach(m, mates) {
        if (s_nmates == THEM || !*str(m, "client")) continue;
        mate_t *t = &s_mates[s_nmates++];
        copy(t->client, sizeof(t->client), str(m, "client"));
        copy(t->name, sizeof(t->name), str(m, "name"));
        bool had = false;
        for (int i = 0; i < n; i++) had |= !strcasecmp(was[i].client, t->client);
        if (!had) { s_sent = 0; ESP_LOGI(TAG, "in this room: %s", t->name); }     // it hasn't heard this one yet: said again
    }
    UNLOCK();
}

static bool any(bool speaking, bool music)
{
    int64_t now = esp_timer_get_time();
    bool yes = false;
    LOCK();
    for (int i = 0; i < THEM; i++)
        if (here(&s_them[i], now)) yes |= music ? s_them[i].music : speaking ? s_them[i].state == 's' : s_them[i].state != 'i';
    UNLOCK();
    return yes;
}
static bool since(const int64_t *at, int64_t us) { LOCK(); int64_t t = *at; UNLOCK(); return esp_timer_get_time() - t < us; }
bool room_ready(void) { return s_mux != NULL; }
bool room_taken(void) { return any(false, false); }
bool room_speaking(void) { return any(true, false); }
bool room_music(void) { return any(false, true); }
bool room_busy(void) { return room_taken() || since(&s_quiet_at, 1200000); }
bool room_spoke_within(int ms) { return room_speaking() || since(&s_spoke_at, ms * 1000LL); }

typedef struct { char *s; size_t n, cap; } buf_t;
static void add(buf_t *b, const char *t)
{
    size_t l = strlen(t);
    if (b->n + l + 1 > b->cap) {
        char *g = realloc(b->s, (b->n + l + 1) * 2);
        if (!g) return;
        b->s = g; b->cap = (b->n + l + 1) * 2;
    }
    memcpy(b->s + b->n, t, l + 1);
    b->n += l;
}

// A name's last word ("House" of "Mr. House") is in what's asked.
static bool names(const char *text, const char *name)
{
    const char *last = strrchr(name, ' ');
    last = last ? last + 1 : name;
    return *last && strcasestr(text, last);
}

char *room_line(const char *asked)
{
    static const char *const ABOUT[] = { "said", "says", "saying", "told", "tell", "talk", "chat", "agree", "hear", "conversation",
        "discuss", "argu", "you two", "both of you", "each other", "the other" };
    buf_t b = { 0 };
    int64_t now = esp_timer_get_time();
    bool about = false;
    for (size_t i = 0; !about && i < sizeof(ABOUT) / sizeof(*ABOUT); i++) about = strcasestr(asked, ABOUT[i]) != NULL;
    LOCK();
    for (int i = 0; !about && i < s_nsaid; i++) about = names(asked, s_said[i].who);
    for (int i = 0; !about && i < s_nmates; i++) about = names(asked, s_mates[i].name);
    int64_t keep = about ? KEEP : FRESH;
    bool heard = false;
    for (int i = 0; i < s_nsaid; i++) heard |= !s_said[i].me && now - s_said[i].at < keep;
    if (heard) add(&b, "Said in this room lately by the other Facets here (you heard it; they aren't the one talking to you now):");
    for (int i = 0; heard && i < s_nsaid; i++) {
        const said_t *s = &s_said[i];
        if (now - s->at >= keep) continue;
        char ago[32];
        int min = (int)((now - s->at + 30 * SEC) / (60 * SEC));
        if (now - s->at < 60 * SEC) strcpy(ago, "just now"); else snprintf(ago, sizeof(ago), "%d min ago", min);
        add(&b, "\n- "); add(&b, s->me ? "You" : s->who); add(&b, ", "); add(&b, ago);
        if (s->asked[0]) { add(&b, ", answering \""); add(&b, s->asked); add(&b, "\""); }
        add(&b, ": \""); add(&b, s->text); add(&b, "\"");
    }
    UNLOCK();
    return b.s;
}

// ---- what this one says ----------------------------------------------------------------------
void room_turn(const char *asked, bool secret)
{
    LOCK();
    s_text[0] = 0;
    copy(s_asked, sizeof(s_asked), asked);
    s_secret = secret;
    s_meta.on = false;
    UNLOCK();
}

void room_said(const char *text)
{
    LOCK();
    size_t l = strlen(s_text);
    if (l && l < sizeof(s_text) - 1) { s_text[l++] = ' '; s_text[l] = 0; }
    copy(s_text + l, sizeof(s_text) - l, text);
    UNLOCK();
}

static uint32_t mix(uint32_t h, const char *s) { while (*s) h = h * 33 + (unsigned char)*s++; return h * 33 + 1; }

char *room_tell(const char *state, const char *name, const char *persona, bool open)
{
    int64_t now = esp_timer_get_time();
    bool idle = !strcmp(state, "idle"), speaking = !strcmp(state, "speaking");
    char *out = NULL;
    LOCK();
    const char *text = (idle || speaking) && !s_secret ? s_text : "";
    uint32_t h = mix(mix(mix(5381 + open, state), text), name);
    if (!h) h = 1;
    if ((s_nmates || s_meta.on) && (h != s_sent || now - s_sent_at >= (idle ? REST : BEAT))) {
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "state", state);
        cJSON_AddStringToObject(o, "name", name);
        cJSON_AddStringToObject(o, "persona", persona);
        if (open) cJSON_AddBoolToObject(o, "open", true);
        if (*text) cJSON_AddStringToObject(o, "text", text);
        if (idle && *text && s_asked[0]) cJSON_AddStringToObject(o, "asked", s_asked);
        if (*text && s_meta.on) {                         // as it begins, too: the other one makes its answer ready
            cJSON_AddStringToObject(o, "to", s_meta.to);
            cJSON_AddStringToObject(o, "chat", s_meta.id);
            cJSON_AddNumberToObject(o, "turn", s_meta.turn);
            cJSON_AddNumberToObject(o, "turns", s_meta.turns);
        }
        out = cJSON_PrintUnformatted(o);
        cJSON_Delete(o);
        s_sent = idle ? mix(mix(mix(5381 + open, state), ""), name) : h;       // its next idle, with no words, is no news
        s_sent_at = now;
    }
    if (idle) { s_text[0] = s_asked[0] = 0; s_secret = false; s_meta.on = false; }   // said and done: once
    UNLOCK();
    return out;
}

// ---- small talk --------------------------------------------------------------------------------
static const char *const TOPICS[] = {
    "something you noticed about them", "a small complaint about your day", "an opinion you hold strongly about something trivial",
    "a question about their habits", "something about living on a screen in this room", "a plan or a scheme of yours",
    "a friendly dig at them", "food, which neither of you can eat", "the time of day", "a would-you-rather question",
    "something you'd do with a body", "a compliment, in your own way", "music", "what you'd each do with a day off",
};

bool room_chat_partner(void)
{
    if (room_busy() || room_music()) return false;
    int64_t now = esp_timer_get_time();
    bool yes = false;
    LOCK();
    if (now - s_chat_at >= CHAT_GAP && esp_random() % 2) {
        const mate_t *open[THEM];
        int n = 0;
        for (int m = 0; m < s_nmates; m++)
            for (int i = 0; i < THEM; i++)
                if (s_them[i].open && !strcasecmp(s_them[i].client, s_mates[m].client)) { open[n++] = &s_mates[m]; break; }
        if (n) {
            memset(&s_chat, 0, sizeof(s_chat));
            s_chat.on = yes = true;
            s_chat.to = *open[esp_random() % n];
            snprintf(s_chat.id, sizeof(s_chat.id), "%08lx", (unsigned long)esp_random());
            s_chat.turns = 3 + esp_random() % 3;
            s_chat.next = 1;
        }
    }
    UNLOCK();
    return yes;
}

void room_chat_meet(const char *client, const char *name)
{
    LOCK();
    memset(&s_chat, 0, sizeof(s_chat));
    s_chat.on = s_chat.hello = true;
    copy(s_chat.to.client, sizeof(s_chat.to.client), client);
    copy(s_chat.to.name, sizeof(s_chat.to.name), name);
    snprintf(s_chat.id, sizeof(s_chat.id), "%08lx", (unsigned long)esp_random());
    s_chat.turns = 2 + esp_random() % 2;
    s_chat.next = 1;
    UNLOCK();
}

int room_chat_turn(void) { LOCK(); int t = s_chat.on ? s_chat.next : 0; UNLOCK(); return t; }
uint32_t room_chat_key(void)
{
    LOCK();
    uint32_t h = s_chat.on ? mix(mix(5381 + s_chat.next, s_chat.id), s_chat.n ? s_chat.line[s_chat.n - 1].text : "") : 0;
    UNLOCK();
    return h;
}
void room_chat_drop(void) { LOCK(); s_chat.on = false; UNLOCK(); }

char *room_chat_prompt(int turn, const char *place, const char *time)
{
    buf_t b = { 0 };
    LOCK();
    const char *to = s_chat.to.name;
    if (place && !strncasecmp(place, "the ", 4)) place += 4;
    add(&b, "[Not said aloud: "); add(&b, time); add(&b, " Nobody is talking to you. You and "); add(&b, to);
    add(&b, ", another character on a screen beside you");
    if (place && *place && !s_chat.hello) { add(&b, " in the "); add(&b, place); }
    add(&b, s_chat.hello ? ", have just come close to each other. " : ", are making small talk. ");
    if (turn <= 1 && s_chat.hello) { add(&b, "Say hello to "); add(&b, to); add(&b, " by name, in your own way. "); }
    else if (turn <= 1) {
        add(&b, "You start. Talk about "); add(&b, TOPICS[esp_random() % (sizeof(TOPICS) / sizeof(*TOPICS))]); add(&b, ". ");
    } else {
        add(&b, "So far:");
        for (int i = 0; i < s_chat.n; i++) { add(&b, "\n"); add(&b, s_chat.line[i].me ? "You" : to); add(&b, ": "); add(&b, s_chat.line[i].text); }
        add(&b, "\nAnswer what "); add(&b, to); add(&b, " just said. ");
        if (turn >= s_chat.turns) add(&b, "This is the last line: round it off, and don't ask anything. ");
    }
    add(&b, "Say your next line to "); add(&b, to);
    add(&b, ", out loud, as yourself: one or two short sentences, at most 30 words. Only your own words: never "); add(&b, to);
    add(&b, "'s, and no names in front. Don't talk about the people who live here, and don't make up news or facts about them.");
    if (turn <= 1 && s_before[0][0]) {
        add(&b, " Not like these from before:");
        for (int i = 0; i < 3; i++) if (s_before[i][0]) { add(&b, " \""); add(&b, s_before[i]); add(&b, "\""); }
    }
    add(&b, "]");
    UNLOCK();
    return b.s;
}

// Will these words do? Not empty, not a script for both, not an essay.
bool room_chat_ok(const char *text)
{
    while (*text == ' ' || *text == '\n') text++;
    if (!*text || strlen(text) >= 400) return false;
    char name[ROOM_NAME + 1];
    LOCK();
    snprintf(name, sizeof(name), "%s:", s_chat.to.name);
    UNLOCK();
    return !strcasestr(text, name) && strncasecmp(text, "you:", 4) && !strcasestr(text, "\nyou:");
}

void room_chat_say(int turn, const char *me, const char *text)
{
    LOCK();
    chat_line(true, text);
    note(me, text, "", true);
    if (turn <= 1) {
        int i = 0;
        while (i < 3 && s_before[i][0]) i++;
        if (i == 3) memmove(s_before[0], s_before[1], sizeof(s_before[0]) * (i = 2));
        copy(s_before[i], sizeof(s_before[i]), text);
    }
    s_text[0] = s_asked[0] = 0;
    s_secret = false;
    s_meta.on = true;
    copy(s_meta.to, sizeof(s_meta.to), s_chat.to.client);
    copy(s_meta.id, sizeof(s_meta.id), s_chat.id);
    s_meta.turn = turn;
    s_meta.turns = s_chat.turns;
    s_chat_at = esp_timer_get_time();
    s_chat.next = 0;                                     // the other one's turn
    if (turn >= s_chat.turns) s_chat.on = false;
    UNLOCK();
    ESP_LOGI(TAG, "small talk with %s: %s", s_chat.to.name, text);
}
