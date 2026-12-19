// Pictures on the face: the persona can show one (the `show_picture` tool) over its face for a
// few seconds, and the app shows the face of someone it doesn't know when it asks who they are.
// A tap closes it. app.js draws it; brain.js hands the tool call to brain.show.

export const SHOW_TOOL = {
  type: "function",
  function: {
    name: "show_picture",
    description: "Show a picture on your screen for a few seconds, for the people in the room to see. " +
      "Use it when asking who someone is (show their face first: what=\"unknown\"), when someone asks " +
      "to see what you saw or someone's face, or on your own when a picture would help: talking about " +
      "ducks, show a duck (what=\"find\"). Now and then, not every turn. Say what you're showing.",
    parameters: {
      type: "object",
      properties: {
        what: {
          type: "string",
          enum: ["find", "last", "unknown", "person", "web"],
          description: "find: a picture of a thing, animal, place or famous person (give query); last: the last picture you looked at or got from a tool; unknown: the face(s) " +
            "you didn't recognize in your last look; person: the face of someone you know (give name); " +
            "web: a picture at a web address (give url)",
        },
        query: { type: "string", description: "For find: what to show, in a few words (\"mallard duck\", \"Eiffel Tower\")" },
        name: { type: "string", description: "For person: their name" },
        url: { type: "string", description: "For web: the picture's https address" },
        caption: { type: "string", description: "A few words under the picture (optional)" },
      },
      required: ["what"],
    },
  },
};

// Where to cut a face out of its picture: its box (shares of width and height, from the tool
// server) grown by pad on each side and made square, kept inside the picture. In pixels.
export function faceCrop(box, w, h, pad = 0.35) {
  const [bx, by, bw, bh] = box;
  const side = Math.min(Math.max(bw * w, bh * h) * (1 + 2 * pad), w, h);
  const cx = (bx + bw / 2) * w, cy = (by + bh / 2) * h;
  const x = Math.max(0, Math.min(w - side, cx - side / 2));
  const y = Math.max(0, Math.min(h - side, cy - side / 2));
  return { x: Math.round(x), y: Math.round(y), side: Math.round(side) };
}

// Only real web pictures: https (or http on the local network, a camera's own page).
export function webPictureOk(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && /^(localhost|127\.|192\.168\.|10\.|[^.]+\.local$)/.test(u.hostname));
  } catch { return false; }
}

// A picture of something, from Wikipedia (free, no key, and it lets a page fetch from it): the
// lead picture of the best-matching article. Resolves to { url, title } or null.
export async function findPicture(query, fetchFn = fetch, lang = "en") {
  const q = (query || "").trim().slice(0, 100);
  if (!q) return null;
  const params = new URLSearchParams({
    action: "query", format: "json", origin: "*", generator: "search", gsrsearch: q, gsrlimit: "5",
    prop: "pageimages", piprop: "thumbnail", pithumbsize: "800", pilicense: "any",
  });
  const r = await fetchFn(`https://${lang}.wikipedia.org/w/api.php?${params}`, { signal: AbortSignal.timeout(6000) });
  if (!r.ok) return null;
  const pages = Object.values((await r.json())?.query?.pages || {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  const hit = pages.find((p) => p.thumbnail?.source && !/\.svg/i.test(p.thumbnail.source)) || pages.find((p) => p.thumbnail?.source);
  return hit ? { url: hit.thumbnail.source, title: hit.title } : null;
}
