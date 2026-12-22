// Where a Facet is in the world ("Springfield, IL"), so the weather and places nearby need no
// question back. Set by hand on the Devices page (this computer: settings.home; a board: its
// own), else the house's GPS (a piFacet's, through the tool server's /place: exact, "in" there),
// else looked up from the internet address: city-level, often a town or two off, so it counts as
// "around" there. Like firmware/main/brain.c look_up_place and fix_location.

export const PLACE_KEY = "facet.place";            // the last lookup: { place, at }
export const LOOKUP_EVERY = 6 * 3600 * 1000;

// Free lookup services, no key; the second when the first doesn't answer.
const SERVICES = ["https://get.geojs.io/v1/ip/geo.json", "https://ipwho.is/"];

export function placeFrom(j) {
  const city = typeof j?.city === "string" ? j.city.trim() : "", region = typeof j?.region === "string" ? j.region.trim() : "";
  return city ? (region && region !== city ? `${city}, ${region}` : city) : "";
}

// The house's own GPS: the town a device with "location" found, through the tool server.
export async function placeFromTools(origin, get = fetch) {
  if (!origin) return "";
  try {
    const r = await get(origin.replace(/\/$/, "") + "/place", { signal: AbortSignal.timeout(5000) });
    const j = r.ok ? await r.json() : {};
    return typeof j?.place === "string" ? j.place.trim() : "";
  } catch { return ""; }
}

export async function lookUpPlace(get = fetch) {
  for (const url of SERVICES) {
    try {
      const r = await get(url, { signal: AbortSignal.timeout(5000) });
      const place = r.ok ? placeFrom(await r.json()) : "";
      if (place) return place;
    } catch { /* the next one */ }
  }
  return "";
}

// Where this computer is: { place, approx } (approx: guessed from the internet address).
export function placeOf(settings, stored) {
  if (settings?.home) return { place: settings.home, approx: false };
  return stored?.place ? { place: stored.place, approx: !stored.gps } : { place: "", approx: false };
}

// Words that name no place in particular ("wherever you are", "your current location").
const VAGUE = new Set(["here", "there", "your", "where", "wherever", "current", "location", "home", "local",
  "city", "town", "area", "near", "place", "default"]);

// Was this place named in what the user said lately (any word of it, 4 letters or digits or more)?
export function namedLately(loc, said) {
  const words = String(loc).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 4 && !VAGUE.has(w.toLowerCase()));
  const text = said.join("\n").toLowerCase();
  return words.some((w) => text.includes(w.toLowerCase()));
}

// A tool's "location" the user didn't name is the model's guess (a small model often says New
// York): where this Facet is instead, when it knows. said: the last few things the user said.
export function fixLocation(args, place, said) {
  const loc = args?.location;
  if (!place || typeof loc !== "string" || loc.toLowerCase() === place.toLowerCase() || namedLately(loc, said)) return args;
  return { ...args, location: place };
}
