#pragma once
// The other Facets in this room (room.c, like web/room.js): when one listens, thinks or speaks the
// tool server tells this board (POST /api/room), and this board tells the server what it does itself
// (POST /facets/room). So they take turns, don't answer each other, know what was just said, and now
// and then make small talk.
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define ROOM_CLIENT 64
#define ROOM_NAME 48

void room_init(void);
// From the tool server: another Facet here began or stopped. Small talk for this one comes twice, as the
// other begins to say it (ROOM_AHEAD: make the answer ready) and once it's said (ROOM_ANSWER: say it).
typedef enum { ROOM_NEWS, ROOM_AHEAD, ROOM_ANSWER } room_news_t;
room_news_t room_hear(const cJSON *event);
void room_set_mates(const cJSON *mates);     // from the check-in: [{client, name}], those that hear this one
bool room_ready(void);                       // started: the microphone is on before it is
bool room_taken(void);                       // another one is listening to someone, thinking or speaking
bool room_busy(void);                        // the same, or it only just stopped: what isn't an answer waits
bool room_speaking(void);
bool room_music(void);                       // one of them plays music
bool room_spoke_within(int ms);              // another one was speaking this lately (its voice may be in a recording)
char *room_line(const char *asked);          // for each turn's note: what the others said lately, when fresh or asked about (malloc'd), or NULL

// What this one says, told to the others by the room task (brain.c).
void room_turn(const char *asked, bool secret);   // a turn begins: what it answers; a secret's words aren't told
void room_said(const char *text);                 // a sentence is being spoken
// The message to send now (malloc'd JSON), or NULL. state: "idle", "listening", "thinking", "speaking".
char *room_tell(const char *state, const char *name, const char *persona, bool open);

// ---- small talk ----
bool room_chat_partner(void);                // an idle line is due: make small talk instead? Sets it up if so
void room_chat_meet(const char *client, const char *name);   // another Facet came close (nomad.c): a hello, and its answer
int room_chat_turn(void);                    // the line this board is to say next, 0: none (or it's dropped)
uint32_t room_chat_key(void);                // which line that is, and what it answers: the same number, the same line
char *room_chat_prompt(int turn, const char *place, const char *time);   // malloc'd
bool room_chat_ok(const char *text);
void room_chat_say(int turn, const char *me, const char *text);   // its line is about to be spoken
void room_chat_drop(void);
