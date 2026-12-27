// Port of web/text.js: sentence chunking, [expression] tags, persona-switch phrases.
// Keep behavior in sync with tests/text.test.js.
#include <ctype.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include "esp_heap_caps.h"
#include "facet.h"

#define MIN_CHARS 40

static const char *EXPRESSIONS[] = {"neutral", "happy", "angry", "smug", "thinking", "surprised", "sad", "wink"};

void chunker_init(chunker_t *c)
{
    memset(c, 0, sizeof(*c));
    c->cap = 1024;
    c->buf = heap_caps_malloc(c->cap, MALLOC_CAP_SPIRAM);
    c->buf[0] = 0;
}

void chunker_free(chunker_t *c) { free(c->buf); c->buf = NULL; }

static void append(chunker_t *c, const char *s, size_t n)
{
    if (c->len + n + 1 > c->cap) {
        while (c->len + n + 1 > c->cap) c->cap *= 2;
        c->buf = heap_caps_realloc(c->buf, c->cap, MALLOC_CAP_SPIRAM);
    }
    memcpy(c->buf + c->len, s, n);
    c->len += n;
    c->buf[c->len] = 0;
}

// A model's thinking is never said: <think>...</think>, but models also write <thinking>, <thought>
// or a tag without its ">". The tag at s ('<'): its length, 0 when it isn't one, -1 when there's too
// little to tell. Like web/text.js thinkTag.
static int think_tag(const char *s, bool *close)
{
    static const char *names[] = {"think", "thinking", "thought", "thoughts", "reasoning"};
    int i = 1, n = 0;
    *close = s[i] == '/';
    if (*close) i++;
    while (isalpha((unsigned char)s[i + n])) n++;
    char next = s[i + n];
    for (size_t k = 0; k < sizeof(names) / sizeof(*names); k++) {
        if (n > (int)strlen(names[k]) || strncasecmp(s + i, names[k], n)) continue;
        if (!next) return -1;
        if (!names[k][n] && (next == '>' || isspace((unsigned char)next))) return i + n + 1;
    }
    return 0;
}

// Drop the thinking even when its tags are split across deltas.
static void strip_think(chunker_t *c, const char *delta)
{
    size_t pl = strlen(c->pending), dl = strlen(delta);
    char *work = heap_caps_malloc(pl + dl + 1, MALLOC_CAP_SPIRAM);
    if (!work) return;
    memcpy(work, c->pending, pl);
    memcpy(work + pl, delta, dl + 1);
    c->pending[0] = 0;
    for (char *p = work; *p;) {
        char *at = strchr(p, '<');
        if (!c->in_think) append(c, p, at ? (size_t)(at - p) : strlen(p));
        if (!at) break;
        bool close;
        int n = think_tag(at, &close);
        if (n < 0) { strlcpy(c->pending, at, sizeof(c->pending)); break; }
        if (n) { c->in_think = !close; c->thought = true; }
        else if (!c->in_think) append(c, "<", 1);
        p = at + (n ? n : 1);
    }
    free(work);
}

// A whole text without the thinking in it, in place. Returns its length.
size_t strip_thinking(char *s)
{
    if (!strchr(s, '<')) return strlen(s);
    chunker_t c;
    chunker_init(&c);
    strip_think(&c, s);
    strip_think(&c, "\n");
    while (c.len && isspace((unsigned char)c.buf[c.len - 1])) c.len--;
    memcpy(s, c.buf, c.len);         // never longer than it was
    s[c.len] = 0;
    size_t n = c.len;
    chunker_free(&c);
    return n;
}

// The first word in a [tag] that's an expression ("[HAPPY, UPBEAT]" -> happy), or NULL.
static const char *tag_expr(const char *r, const char *close)
{
    for (const char *p = r + 1; p < close;) {
        while (p < close && !isalpha((unsigned char)*p)) p++;
        const char *q = p;
        while (q < close && isalpha((unsigned char)*q)) q++;
        for (size_t i = 0; q > p && i < sizeof(EXPRESSIONS) / sizeof(*EXPRESSIONS); i++)
            if ((size_t)(q - p) == strlen(EXPRESSIONS[i]) && strncasecmp(p, EXPRESSIONS[i], q - p) == 0) return EXPRESSIONS[i];
        p = q;
    }
    return NULL;
}

// A delivery note ahead of the words: "(happy, upbeat) ..." or "HAPPY, UPBEAT: ...". Its length, or 0.
// Like web/text.js LEAD_DIRECTION_RE.
static size_t lead_direction(const char *s)
{
    if (*s == '(') {
        const char *close = strchr(s, ')');
        if (!close || close - s > 41 || memchr(s, '\n', close - s)) return 0;
        return close + 1 - s;
    }
    if (!isupper((unsigned char)*s)) return 0;
    size_t n = 0;
    while (s[n] && (isupper((unsigned char)s[n]) || strchr(" ,&-", s[n])) && n < 41) n++;
    return n >= 3 && s[n] == ':' ? n + 1 : 0;
}

// Clean a raw sentence in place: pull out [tags], remove markdown chars and emoji, squash spaces.
static const char *clean(char *s)
{
    const char *expr = NULL;
    char *w = s;
    bool lead = true;   // still before the first spoken word
    for (char *r = s; *r;) {
        if (*r == '[') {
            char *close = strchr(r, ']');
            if (close && close - r <= 41) {
                if (!expr) expr = tag_expr(r, close);
                r = close + 1;
                continue;
            }
        }
        if (lead && !isspace((unsigned char)*r) && !strchr("*_", *r)) {
            size_t d = lead_direction(r);
            if (d) { r += d; continue; }
            lead = false;
        }
        unsigned char ch = *r;
        if (ch >= 0xF0) { r += 4; continue; }            // 4-byte UTF-8: emoji
        if (strchr("*_#`~>|", ch)) { r++; continue; }
        if (isspace(ch)) {
            if (w > s && w[-1] != ' ') *w++ = ' ';
            r++;
            continue;
        }
        *w++ = *r++;
    }
    while (w > s && w[-1] == ' ') w--;
    *w = 0;
    return expr;
}

static void emit(chunker_t *c, const char *start, size_t n, segment_cb cb, void *ctx)
{
    char *s = malloc(n + 1);
    memcpy(s, start, n);
    s[n] = 0;
    char *t = s;
    while (*t == ' ') t++;
    const char *expr = clean(t);
    if (*t || expr) { c->emitted++; cb(t, expr, ctx); }
    free(s);
}

static bool is_sentence_end(const char *buf, size_t i, size_t len, size_t *end)
{
    if (!strchr(".!?", buf[i])) return false;
    if (i > 0 && isdigit((unsigned char)buf[i - 1])) return false;
    static const char *abbr[] = {"Mr", "Mrs", "Dr", "St"};
    for (int a = 0; a < 4; a++) {
        size_t l = strlen(abbr[a]);
        if (i >= l && strncmp(buf + i - l, abbr[a], l) == 0 && (i == l || !isalpha((unsigned char)buf[i - l - 1]))) return false;
    }
    size_t j = i;
    while (j < len && strchr(".!?", buf[j])) j++;
    while (j < len && strchr("\"')]", buf[j])) j++;
    if (j >= len || !isspace((unsigned char)buf[j])) return false;
    while (j < len && isspace((unsigned char)buf[j])) j++;
    *end = j;
    return true;
}

void chunker_feed(chunker_t *c, const char *delta, segment_cb cb, void *ctx)
{
    strip_think(c, delta);
    size_t start = 0, end;
    int out = 0;
    for (size_t i = 0; i < c->len; i++) {
        if (!is_sentence_end(c->buf, i, c->len, &end)) continue;
        size_t need = (c->emitted == 0 && out == 0) ? 1 : MIN_CHARS;
        size_t n = end - start;
        if (n < need) continue;
        emit(c, c->buf + start, n, cb, ctx);
        out++;
        start = end;
        i = end - 1;
    }
    if (start) {
        memmove(c->buf, c->buf + start, c->len - start + 1);
        c->len -= start;
    }
}

void chunker_flush(chunker_t *c, segment_cb cb, void *ctx)
{
    strip_think(c, "\n");
    c->pending[0] = 0;
    c->in_think = false;             // thinking that never ended mustn't swallow what comes after a tool lookup
    if (c->len) emit(c, c->buf, c->len, cb, ctx);
    c->len = 0;
    c->buf[0] = 0;
}

// A switch phrase ("switch to nova", "put jane on please", "let me talk to doctor hale")
// can sit anywhere in an utterance. Like splitPersonaSwitch in web/text.js, this finds it and
// copies what was said before and after it, so the brain handles each part in order.

static bool has_words(const char *s)
{
    for (; *s; s++) if (isalnum((unsigned char)*s)) return true;
    return false;
}

static bool word_at(const char *s, const char *w)   // s starts with word w (case-insensitive)
{
    size_t n = strlen(w);
    return strncasecmp(s, w, n) == 0 && !isalpha((unsigned char)s[n]);
}

static const char *FILLERS[] = {"and", "then", "also", "so", "okay", "ok", "now", "hey", "please"};
#define NFILLERS (sizeof(FILLERS) / sizeof(*FILLERS))

static void copy_trimmed_before(char *dst, size_t dn, const char *src, size_t len)
{
    for (bool again = true; again && len;) {
        again = false;
        while (len && strchr(" ,;:-", src[len - 1])) { len--; again = true; }
        for (size_t f = 0; f < NFILLERS; f++) {
            size_t fl = strlen(FILLERS[f]);
            if (len >= fl && strncasecmp(src + len - fl, FILLERS[f], fl) == 0 &&
                (len == fl || !isalpha((unsigned char)src[len - fl - 1]))) { len -= fl; again = true; break; }
        }
    }
    snprintf(dst, dn, "%.*s", (int)len, src);
    if (!has_words(dst)) dst[0] = 0;
}

static void copy_trimmed_after(char *dst, size_t dn, const char *src)
{
    for (bool again = true; again && *src;) {
        again = false;
        while (*src && strchr(" ,;:.!?-", *src)) { src++; again = true; }
        for (size_t f = 0; f < 7; f++)           // leading: and/then/also/so/okay/ok/now
            if (word_at(src, FILLERS[f])) { src += strlen(FILLERS[f]); again = true; break; }
    }
    strlcpy(dst, src, dn);
    if (!has_words(dst)) dst[0] = 0;
}

// After the name: optional "on"/"please"/"now", then the clause must end (punctuation, end of
// text, or "and/then/so"). Returns the end of the switch phrase, or NULL if it isn't one.
static const char *switch_tail(const char *q)
{
    if (q[0] == ' ' && word_at(q + 1, "on")) q += 3;
    for (;;) {
        if (q[0] == ' ' && word_at(q + 1, "please")) q += 7;
        else if (q[0] == ' ' && word_at(q + 1, "now")) q += 4;
        else break;
    }
    const char *p = q;
    while (*p == ' ') p++;
    if (!*p) return p;
    if (strchr(".!?,;:", *p)) { while (*p && strchr(".!?,;:", *p)) p++; return p; }
    if (p > q && (word_at(p, "and") || word_at(p, "then") || word_at(p, "so"))) return q;
    return NULL;
}

// Length of the longest name of persona p that text starts with (0 if none).
static size_t name_match(const char *text, const persona_t *p)
{
    size_t best = 0;
    const char *names[2] = {p->id, p->name};
    for (int k = 0; k < 2; k++) {
        size_t n = names[k] ? strlen(names[k]) : 0;
        if (n > best && strncasecmp(text, names[k], n) == 0) best = n;
    }
    const cJSON *a;
    cJSON_ArrayForEach(a, p->aliases) {
        if (!cJSON_IsString(a)) continue;
        size_t n = strlen(a->valuestring);
        if (n > best && strncasecmp(text, a->valuestring, n) == 0) best = n;
    }
    return best;
}

const persona_t *split_persona_switch(const char *text, char *before, size_t bn, char *after, size_t an)
{
    static const char *triggers[] = {"let me talk to ", "let me speak to ", "let me talk with ", "let me speak with ",
                                     "switch over to ", "switch to ", "talk to ", "speak to ", "speak with ",
                                     "talk with ", "give me ", "bring up ", "change to ", "i want ", "put "};
    for (const char *s = text; *s; s++) {
        if (s != text && isalpha((unsigned char)s[-1])) continue;     // triggers start a word
        for (size_t t = 0; t < sizeof(triggers) / sizeof(*triggers); t++) {
            size_t tl = strlen(triggers[t]);
            if (strncasecmp(s, triggers[t], tl) != 0) continue;
            const char *name = s + tl;
            for (const char *pre = "mr. \0mr \0mister \0the \0"; *pre; pre += strlen(pre) + 1)
                if (strncasecmp(name, pre, strlen(pre)) == 0) { name += strlen(pre); break; }
            const persona_t *best = NULL;
            size_t best_len = 0;
            for (int i = 0; i < pack_count(); i++) {
                size_t n = name_match(name, pack_get(i));
                if (n > best_len && switch_tail(name + n)) { best = pack_get(i); best_len = n; }
            }
            if (!best) continue;
            copy_trimmed_before(before, bn, text, s - text);
            copy_trimmed_after(after, an, switch_tail(name + best_len));
            return best;
        }
    }
    return NULL;
}

const persona_t *match_persona_switch(const char *text)
{
    char before[2], after[2];
    return split_persona_switch(text, before, sizeof(before), after, sizeof(after));
}

// Does a spoken reply end by asking something? (web/text.js endsWithQuestion)
bool ends_with_question(const char *text)
{
    if (!text) return false;
    size_t n = strlen(text);
    while (n && strchr(" \t\r\n\"')]", text[n - 1])) n--;
    // closing curly quotes are 3 bytes in UTF-8: ’ E2 80 99, ” E2 80 9D
    while (n >= 3 && (unsigned char)text[n - 3] == 0xE2 && (unsigned char)text[n - 2] == 0x80
           && ((unsigned char)text[n - 1] == 0x99 || (unsigned char)text[n - 1] == 0x9D)) {
        n -= 3;
        while (n && strchr(" \t\r\n\"')]", text[n - 1])) n--;
    }
    return n && text[n - 1] == '?';
}

// ---- "go to sleep" by voice (port of isSleepCommand in web/text.js) ------------------------
// The whole utterance is a sleep phrase, with only a greeting word, "please" and a persona's
// name (or "Facet") around it; peeled a word at a time, checking for the phrase after each.
static const char *SLEEP_PHRASES[] = {"go to sleep", "sleep now", "go to sleep now"};
static const char *SLEEP_LEAD[] = {"hey", "ok", "okay", "alright", "now", "please", "mr"};
static const char *SLEEP_TRAIL[] = {"please", "now", "then", "mr"};
#define SLEEP_MAXW 16

// Lowercase words of a-z0-9 (apostrophes dropped, anything else splits), NUL-separated in buf.
static int sleep_words(const char *s, char *buf, size_t bn, char **w, int maxw)
{
    int n = 0;
    size_t k = 0;
    bool in = false;
    for (; s && *s; s++) {
        char c = tolower((unsigned char)*s);
        if (c == '\'') continue;
        if (isalnum((unsigned char)c)) {
            if (k + 2 >= bn) return -1;
            if (!in) { if (n == maxw) return -1; w[n++] = buf + k; in = true; }
            buf[k++] = c;
        } else if (in) { buf[k++] = 0; in = false; }
    }
    if (in) buf[k] = 0;
    return n;
}

static bool in_list(const char *word, const char *const *list, size_t n)
{
    for (size_t i = 0; i < n; i++) if (!strcmp(word, list[i])) return true;
    return false;
}

static bool sleep_matches(char **w, int a, int b)
{
    char joined[64];
    size_t k = 0;
    for (int i = a; i < b; i++) {
        size_t l = strlen(w[i]);
        if (k + l + 2 > sizeof(joined)) return false;
        if (i > a) joined[k++] = ' ';
        memcpy(joined + k, w[i], l);
        k += l;
    }
    joined[k] = 0;
    return in_list(joined, SLEEP_PHRASES, sizeof(SLEEP_PHRASES) / sizeof(*SLEEP_PHRASES));
}

// The longest name (in words) at the front (or end) of w[a..b), shorter than the window.
static int name_words_at(char **w, int a, int b, bool from_end, const char *name, int best)
{
    char buf[96], *nw[8];
    int k = sleep_words(name, buf, sizeof(buf), nw, 8);
    if (k <= best || k >= b - a) return best;
    int at = from_end ? b - k : a;
    for (int i = 0; i < k; i++) if (strcmp(w[at + i], nw[i])) return best;
    return k;
}

static bool sleep_peel(char **w, int *a, int *b, bool from_end)
{
    const char *edge = from_end ? w[*b - 1] : w[*a];
    bool filler = from_end ? in_list(edge, SLEEP_TRAIL, sizeof(SLEEP_TRAIL) / sizeof(*SLEEP_TRAIL))
                           : in_list(edge, SLEEP_LEAD, sizeof(SLEEP_LEAD) / sizeof(*SLEEP_LEAD));
    if (*b - *a > 1 && filler) { if (from_end) (*b)--; else (*a)++; return true; }
    int k = name_words_at(w, *a, *b, from_end, "facet", 0);
    for (int i = 0; i < pack_count(); i++) {
        const persona_t *p = pack_get(i);
        k = name_words_at(w, *a, *b, from_end, p->id, k);
        k = name_words_at(w, *a, *b, from_end, p->name, k);
        const cJSON *al;
        cJSON_ArrayForEach(al, p->aliases) if (cJSON_IsString(al)) k = name_words_at(w, *a, *b, from_end, al->valuestring, k);
    }
    if (!k) return false;
    if (from_end) *b -= k; else *a += k;
    return true;
}

bool is_sleep_command(const char *text)
{
    char buf[200], *w[SLEEP_MAXW];
    int n = sleep_words(text, buf, sizeof(buf), w, SLEEP_MAXW);
    if (n <= 0) return false;
    int a = 0, b = n;
    while (!sleep_matches(w, a, b) && sleep_peel(w, &a, &b, false)) {}
    while (!sleep_matches(w, a, b) && sleep_peel(w, &a, &b, true)) {}
    return sleep_matches(w, a, b);
}
