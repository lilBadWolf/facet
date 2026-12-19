// The date and time, for the model: a line in every system prompt so it never has to guess what
// "tomorrow" is. The device has no time zone database, so Send to device also gives it this
// computer's zone as a POSIX TZ string (e.g. "<-05>5<-04>,M3.2.0/2,M11.1.0/2"), worked out here
// from the transitions Intl reports, and firmware sets it after getting the time from the network.

// "Today is Friday, December 18, 2026, and it's 3:15 PM."
export function nowLine(date = new Date(), timeZone) {
  return `${dateLine(date, timeZone).slice(0, -1)}, and it's ${clockTime(date, timeZone)}.`;
}

// Split for the model server's prompt cache: the date (the same all day) goes in the system
// prompt, the time (new every minute) with the message.
// "Today is Friday, December 18, 2026."
export function dateLine(date = new Date(), timeZone) {
  return `Today is ${date.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone })}.`;
}

// "It's 3:15 PM."
export function timeLine(date = new Date(), timeZone) { return `It's ${clockTime(date, timeZone)}.`; }

const clockTime = (date, timeZone) => date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone });

// Minutes east of UTC in this zone at this instant.
function offsetAt(timeZone, ms) {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(new Date(ms)).find((p) => p.type === "timeZoneName").value;   // "GMT-05:00", "GMT"
  const m = /GMT([+-])(\d{2}):?(\d{2})?/.exec(name);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0)) : 0;
}

const hm = (min) => {
  const a = Math.abs(min), h = Math.floor(a / 60), m = a % 60;
  return m ? `${h}:${String(m).padStart(2, "0")}` : `${h}`;
};
// POSIX names a zone like "<-05>"; its offset is hours west, so the sign flips: "<-05>5".
const zone = (east) => {
  const a = Math.abs(east), s = east < 0 ? "-" : "+";
  const name = `${s}${String(Math.floor(a / 60)).padStart(2, "0")}${a % 60 ? String(a % 60).padStart(2, "0") : ""}`;
  return `<${name}>${east > 0 ? "-" : ""}${hm(east)}`;
};

// A change to a rule "Mm.w.d/time": month, week of the month (5 = last), weekday, and the local
// time (as it was just before the change) at which it happens.
function rule(utcMs, before) {
  const local = new Date(utcMs + before * 60000);
  const day = local.getUTCDate(), month = local.getUTCMonth();
  const days = new Date(Date.UTC(local.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const week = day + 7 > days ? 5 : Math.ceil(day / 7);
  return `M${month + 1}.${week}.${local.getUTCDay()}/${hm(local.getUTCHours() * 60 + local.getUTCMinutes())}`;
}

export function posixTZ(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, year = new Date().getFullYear()) {
  const changes = [];
  const DAY = 86400000;
  let t = Date.UTC(year, 0, 1, 12), prev = offsetAt(timeZone, t);
  for (let d = 1; d <= 366; d++) {
    const next = t + DAY, off = offsetAt(timeZone, next);
    if (off !== prev) {
      let lo = t, hi = next;                      // find the minute it changed
      while (hi - lo > 60000) {
        const mid = lo + Math.floor((hi - lo) / 120000) * 60000;
        if (offsetAt(timeZone, mid) === prev) lo = mid; else hi = mid;
      }
      changes.push({ at: hi, from: prev, to: off });
      prev = off;
    }
    t = next;
  }
  if (changes.length !== 2) return zone(offsetAt(timeZone, Date.UTC(year, 0, 1)));   // no daylight saving
  const start = changes.find((c) => c.to > c.from), end = changes.find((c) => c.to < c.from);
  return `${zone(end.to)}${zone(start.to)},${rule(start.at, start.from)},${rule(end.at, end.from)}`;
}
