// GIF faces: a persona whose face is animated GIFs (face.rig "gif"). face.gifs maps a slot to a
// list of GIF ids: "default", the states (listening, thinking, speaking, asleep) and the
// expressions (happy, angry, sad…). A slot with no GIFs uses "default"; with several, one is
// picked at random each time the slot comes up.
//
// The GIFs themselves live in this browser's IndexedDB (localStorage holds only ~5 MB, and one GIF
// can be more), keyed by their id: "gif-" and the start of their SHA-256. A persona export carries
// them as data URLs (face.gifData), put back in IndexedDB on import.

export const GIF_STATES = ["listening", "thinking", "speaking", "asleep"];
export const MAX_GIF_BYTES = 4 * 1024 * 1024;

// The slot for what the face is doing. expression: the face's current one ("neutral" = none).
export function gifSlot(state, expression, gifs = {}) {
  const has = (k) => Array.isArray(gifs[k]) && gifs[k].length > 0;
  const want = state === "asleep" ? "asleep"
    : state === "listening" ? "listening"
    : state === "thinking" || state === "looking" ? "thinking"
    : expression && expression !== "neutral" && has(expression) ? expression
    : state === "speaking" ? "speaking"
    : expression && expression !== "neutral" ? expression
    : "default";
  return has(want) ? want : "default";
}

// Every GIF id a persona uses, once each.
export function gifIds(face) {
  return [...new Set(Object.values(face?.gifs || {}).flat().filter((x) => typeof x === "string"))];
}

// ---- storage ----------------------------------------------------------------------------------
const DB = "facet-gifs", STORE = "gifs";
let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbp;
}
function tx(mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode), req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  }));
}

export async function gifId(bytes) {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return "gif-" + [...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Keeps a GIF file; answers its id. Refuses what isn't a GIF, or is too big.
export async function putGif(file) {
  const bytes = await file.arrayBuffer();
  if (bytes.byteLength > MAX_GIF_BYTES) throw new Error(`${file.name || "That GIF"} is over 4 MB`);
  const head = new TextDecoder().decode(new Uint8Array(bytes, 0, Math.min(6, bytes.byteLength)));
  if (!head.startsWith("GIF8")) throw new Error(`${file.name || "That file"} isn't a GIF`);
  const id = await gifId(bytes);
  await tx("readwrite", (s) => s.put(new Blob([bytes], { type: "image/gif" }), id));
  return id;
}
export const getGif = (id) => tx("readonly", (s) => s.get(id));

// For an export: face.gifData { id: data URL } for every GIF the face uses.
export async function gifData(face) {
  const out = {};
  for (const id of gifIds(face)) {
    const blob = await getGif(id);
    if (blob) out[id] = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(blob); });
  }
  return out;
}
// An import: puts face.gifData back in IndexedDB and takes it out of the persona.
export async function storeGifData(face) {
  if (!face?.gifData) return;
  for (const [id, url] of Object.entries(face.gifData)) {
    if (!/^gif-[0-9a-f]{16}$/.test(id) || !String(url).startsWith("data:image/gif")) continue;
    const blob = await (await fetch(url)).blob();
    await tx("readwrite", (s) => s.put(blob, id));
  }
  delete face.gifData;
}

// ---- playing ----------------------------------------------------------------------------------
// One GIF, frame by frame at its own pace, with the browser's decoder (ImageDecoder) where there's
// one; else an <img>, which the browser animates itself. current() is what to draw now (or null
// while it loads).
class GifPlayer {
  constructor(id) {
    this.id = id;
    this.frame = null;            // ImageBitmap/VideoFrame now showing
    this.img = null;              // fallback
    this.ready = this.load().catch((e) => { console.warn("GIF", id, e.message); });
  }
  async load() {
    const blob = await getGif(this.id);
    if (!blob) throw new Error("not in this browser");
    if (typeof ImageDecoder === "undefined") {
      this.img = new Image();
      this.img.src = URL.createObjectURL(blob);
      await this.img.decode();
      return;
    }
    this.dec = new ImageDecoder({ data: blob.stream(), type: "image/gif" });
    await this.dec.tracks.ready;
    this.count = this.dec.tracks.selectedTrack.frameCount || 1;
    this.index = -1;
    this.due = 0;
    await this.next(performance.now());
  }
  async next(now) {
    if (this.busy) return;
    this.busy = true;
    try {
      this.index = (this.index + 1) % Math.max(1, this.count);
      const { image } = await this.dec.decode({ frameIndex: this.index });
      this.count = this.dec.tracks.selectedTrack.frameCount || this.count;   // known once it's all read
      this.frame?.close?.();
      this.frame = image;
      // Most browsers treat a delay under 20 ms as 100 ms; so do we.
      const ms = (image.duration ?? 100000) / 1000;
      this.due = now + (ms < 20 ? 100 : ms);
    } finally { this.busy = false; }
  }
  current(now) {
    if (this.img) return this.img;
    if (this.frame && now >= this.due && this.count > 1) this.next(now);
    return this.frame;
  }
  close() { this.frame?.close?.(); this.dec?.close?.(); if (this.img) URL.revokeObjectURL(this.img.src); }
}

// What a GIF face shows: keeps a player per GIF (a few at most), picks a GIF when the slot changes.
export class GifFace {
  constructor() { this.players = new Map(); this.slot = null; this.id = null; }
  player(id) {
    let p = this.players.get(id);
    if (!p) {
      p = new GifPlayer(id);
      this.players.set(id, p);
      if (this.players.size > 6) {                 // drop the oldest one not showing
        for (const [k, v] of this.players) if (k !== id && k !== this.id) { v.close(); this.players.delete(k); break; }
      }
    }
    return p;
  }
  // The picture to draw now for this face doing this, or null (none yet).
  picture(face, state, expression, now = performance.now()) {
    const gifs = face?.gifs || {};
    const slot = gifSlot(state, expression, gifs);
    const list = gifs[slot] || [];
    if (slot !== this.slot || !list.includes(this.id)) {
      this.slot = slot;
      this.id = list.length ? list[Math.floor(Math.random() * list.length)] : null;
    }
    return this.id ? this.player(this.id).current(now) : null;
  }
}
