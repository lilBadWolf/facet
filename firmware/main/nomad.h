#pragma once
// A Facet that moves around (nomad.c): people coming and going in a room don't concern it. On battery it
// sleeps when nobody has used it for five minutes, and wakes when it's touched, or lifted to be looked at
// (lift.h). When it comes close to another Facet, they say hello.
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"

#define NOMAD_MOVES 1                        // in the beacon's flags: this one moves around
#define NOMAD_OPEN 2                         // it may be greeted now (small talk is on, not quiet hours, not asleep for good)
#define NOMAD_METRE (-45)                    // dBm of a beacon a metre away, about

void nomad_init(void);                       // before the link starts; reads flash
void nomad_tick(void);                       // every second (brain.c)
void nomad_keep(void);                       // writes whom it greeted to flash, if that changed; from an internal stack
uint8_t nomad_flags(void);
void nomad_heard(const char *client, const char *name, uint8_t flags, int rssi);   // another Facet's beacon
void nomad_met(const char *client);          // they've talked: no hello for an hour
void nomad_motion(const float g[3], float dt);   // every reading of the accelerometer
void nomad_used(void);                       // someone touched it, pressed a button or talked to it
void nomad_wake_briefly(int seconds);        // awake (no greeting) until then, unless someone uses it
bool nomad_brief(void);                      // that's why it's awake now
void nomad_slept(void);                      // it was put to sleep
bool nomad_dozing(void);                     // it fell asleep by itself: a hello may wake it
cJSON *nomad_json(void);                     // for /api/info: the Facets it hears, how loud

// brain.c
bool brain_sociable(void);                   // small talk is on and it's not quiet hours
bool brain_can_greet(void);                  // and nothing's going on here now
bool brain_greet_facet(const char *client, const char *name);
