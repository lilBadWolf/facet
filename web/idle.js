// Idle lines: now and then, while nothing is going on, the persona says one of its idle_lines
// (like an NPC muttering to itself). firmware/main/brain.c follows the same rules (keep in step):
//  - a random gap of min..max minutes between lines
//  - never within after_talk minutes of the last conversation
//  - never in quiet hours (if turned on), never the same line twice in a row
//  - in quiet hours, when a line would be due, the face goes to sleep instead (bedtime): woken
//    then, it answers as usual, and dozes off again at the next due moment. Both waits (the gap
//    and after_talk) are halved then, so it dozes off sooner
//  - put to sleep at bedtime, it wakes when quiet hours end (morning); put to sleep by hand or
//    by voice, it stays asleep
// Lines aren't added to the conversation, and one that ends in "?" doesn't start listening.

export const IDLE_DEFAULTS = {
  enabled: true, min_minutes: 5, max_minutes: 15, after_talk_minutes: 3,
  quiet_hours: { enabled: true, start: "22:00", end: "08:00" },
};

// The pack's idle settings with this app's own choices over them.
export function idleConfig(packIdle = {}, mine = {}) {
  const base = { ...IDLE_DEFAULTS, ...packIdle, ...mine };
  base.quiet_hours = { ...IDLE_DEFAULTS.quiet_hours, ...(packIdle.quiet_hours || {}), ...(mine.quiet_hours || {}) };
  return base;
}

const hm = (s) => { const [h, m] = String(s || "0:0").split(":").map(Number); return (h || 0) * 60 + (m || 0); };

// Quiet hours may wrap midnight (22:00-08:00) or not (13:00-14:00).
export function inQuietHours(q, date) {
  if (!q?.enabled) return false;
  const m = date.getHours() * 60 + date.getMinutes(), s = hm(q.start), e = hm(q.end);
  if (s === e) return false;
  return s < e ? m >= s && m < e : m >= s || m < e;
}

export class IdleTimer {
  constructor(cfg, now = Date.now(), rand = Math.random) {
    this.cfg = cfg; this.rand = rand;
    this.lastTalk = now;
    this.line(now);
  }
  // Something happened (a turn, a reminder, a persona switch): wait after_talk minutes.
  activity(now = Date.now()) { this.lastTalk = now; }
  // A line was just said: roll the next gap.
  line(now = Date.now()) {
    const { min_minutes: lo, max_minutes: hi } = this.cfg;
    this.from = now;
    this.gap = (lo + this.rand() * Math.max(0, hi - lo)) * 60000;
  }
  // Time for something: a line, or in quiet hours, sleep (the gap and after_talk both passed;
  // in quiet hours, half of each).
  ready(now, quiet) {
    const k = quiet ? 0.5 : 1;
    return this.cfg.enabled && now >= this.from + this.gap * k && now >= this.lastTalk + this.cfg.after_talk_minutes * 60000 * k;
  }
  due(now = Date.now(), date = new Date(now)) {
    return !inQuietHours(this.cfg.quiet_hours, date) && this.ready(now, false);
  }
  bedtime(now = Date.now(), date = new Date(now)) {
    return inQuietHours(this.cfg.quiet_hours, date) && this.ready(now, true);
  }
}

// A random line, not the one said last time (when there's a choice).
export function pickLine(lines, last, rand = Math.random) {
  const pool = (lines || []).filter((l) => l && l.trim());
  if (!pool.length) return null;
  const choices = pool.length > 1 ? pool.filter((l) => l !== last) : pool;
  return choices[Math.floor(rand() * choices.length)];
}
