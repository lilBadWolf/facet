#pragma once
// Notices when the task that draws the face stops, keeps where it was, and restarts the board.
void stuck_init(void);          // after nvs_flash_init
void stuck_tick(void);          // each tick, from the task being watched
const char *stuck_last(void);   // where it stopped the last time, "" if it never has
