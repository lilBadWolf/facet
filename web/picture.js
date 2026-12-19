// Pictures on the face: the persona can show one (the `show_picture` tool) over its face for a
// few seconds, and the app shows the face of someone it doesn't know when it asks who they are.
// A tap closes it. app.js draws it; brain.js hands the tool call to brain.show.

export const SHOW_TOOL = {
  type: "function",
  function: {
    name: "show_picture",
    description: "Show a picture on your screen for a few seconds, for the people in the room to see. " +
      "Use it when asking who someone is (show their face first: what=\"unknown\"), when someone asks " +
      "to see what you saw, someone's face, or what something looks like (\"what does Dora the Explorer " +
      "look like?\", the Eiffel Tower, a platypus), or on your own when a picture would help: talking about " +
      "ducks, show a duck (what=\"find\"). For fun or a reaction, an animated GIF (what=\"gif\": a happy " +
      "dance, a thumbs up, a dancing cat). Now and then, not every turn. Say what you're showing.",
    parameters: {
      type: "object",
      properties: {
        what: {
          type: "string",
          enum: ["find", "gif", "last", "unknown", "person", "web"],
          description: "find: a picture of anything that isn't someone you know: a thing, animal, place, landmark, food, famous person or character (give query); gif: an animated GIF (give query); last: the last picture you looked at or got from a tool; unknown: the face(s) " +
            "you didn't recognize in your last look; person: the face of someone you know (give name); " +
            "web: a picture at a web address (give url)",
        },
        query: { type: "string", description: "For find or gif: what to show, in a few words (\"mallard duck\", \"Eiffel Tower\", \"happy dance\")" },
        name: { type: "string", description: "For person: their name" },
        url: { type: "string", description: "For web: the picture's https address" },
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

// A picture of something, from Wikipedia (free, no key, and it lets a page fetch from it), like
// the tool server's /picture: the best-matching article's lead picture, or, when that's a drawing
// (often a logo: the Eiffel Tower's is), a photo from that article whose file name matches; failing
// that, the next articles' lead photos, then the drawing. Resolves to { url, title } or null.
export async function findPicture(query, fetchFn = fetch, lang = "en") {
  const q = (query || "").trim().slice(0, 100);
  if (!q) return null;
  const api = async (params) => {
    const r = await fetchFn(`https://${lang}.wikipedia.org/w/api.php?${new URLSearchParams({ action: "query", format: "json", origin: "*", ...params })}`,
      { signal: AbortSignal.timeout(6000) });
    return r.ok ? r.json() : null;
  };
  const pages = (j) => Object.values(j?.query?.pages || {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  const drawing = (u) => /\.svg/i.test(u);
  const found = pages(await api({ generator: "search", gsrsearch: q, gsrlimit: "5", prop: "pageimages",
    piprop: "thumbnail", pithumbsize: "800", pilicense: "any" }));
  if (!found.length) return null;
  const top = found[0], lead = top.thumbnail?.source;
  if (lead && !drawing(lead)) return { url: lead, title: top.title };
  const words = top.title.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").split(/\s+/).filter((w) => w.length > 2);
  let best = null, bestScore = 0;
  for (const p of pages(await api({ generator: "images", gimlimit: "50", prop: "imageinfo", iiprop: "url|mime",
    iiurlwidth: "800", titles: top.title }))) {
    const info = p.imageinfo?.[0];
    if (info?.mime !== "image/jpeg") continue;
    const name = (p.title || "").toLowerCase();
    const score = words.filter((w) => name.includes(w)).length;
    if (score > bestScore) { bestScore = score; best = { url: info.thumburl || info.url, title: top.title }; }
  }
  if (best) return best;
  const next = found.find((p) => p.thumbnail?.source && !drawing(p.thumbnail.source));
  if (next) return { url: next.thumbnail.source, title: next.title };
  return lead ? { url: lead, title: top.title } : null;
}
