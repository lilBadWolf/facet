// Music on the face, hosted by the persona like a radio show. The songs come from the tool server
// (GET /music/songs and /music/file/{id}); the persona starts them with its play_music tool, and
// "next song", "pause", "stop the music" said while music is on work without asking the chat model.
// Between songs the persona says what just played and what's next (hostPrompt), made ahead while
// the song before it plays. Music goes quiet under the persona's voice and stops while it listens.
// app.js wires it up; settings are in localStorage "facet.music": {"host": "every", "volume": 0.6}.

export const MUSIC_KEY = "facet.music";
export const HOSTS = ["every", "some", "off"];         // announcements: each song, every third, none

export function musicSettings(store = localStorage) {
  let s = {};
  try { s = JSON.parse(store.getItem(MUSIC_KEY) || "{}") || {}; } catch { /* the usual */ }
  const v = Number(s.volume ?? 0.6);
  return { host: HOSTS.includes(s.host) ? s.host : "every", volume: v >= 0 && v <= 1 ? v : 0.6 };
}

export const MUSIC_TOOL = {
  type: "function",
  function: {
    name: "play_music",
    description: "Play and control music on your own speaker, from the house's music collection. Use it whenever " +
      "someone asks for music, a song, an artist (\"play some Perry Como\") or the radio, or to change what's playing. " +
      "You are the radio host for it.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string", enum: ["play", "next", "previous", "pause", "resume", "stop", "playing", "list", "volume"],
          description: "play: start music (query says what); playing: what's on now and next; list: which artists and " +
            "songs there are; volume: how loud the music is (give volume)",
        },
        query: { type: "string", description: "For play or list: the song, artist, or folder/station as the user said it (\"Perry Como\", \"Big Iron\", \"Fallout\"). Leave out for any music" },
        volume: { type: "integer", description: "For volume: 0 to 100" },
      },
      required: ["action"],
    },
  },
};

// ---- finding songs --------------------------------------------------------------------------
const FILLER = new Set(("a an the and by of from to me us my some any anything something more please play put on hear listen " +
  "music song songs tune tunes track tracks radio station stuff").split(" "));
const words = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/['’\u0300-\u036f]/g, "").replace(/\bmister\b/g, "mr").replace(/\bdoctor\b/g, "dr").split(/[^a-z0-9]+/).filter(Boolean);
const keyWords = (s) => words(s).filter((w) => !FILLER.has(w));

// Letters to change to turn a into b, given up on past max.
function apart(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// The same word, as speech-to-text may have written it ("Komo", "Robins").
const same = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && apart(a, b, a.length >= 7 ? 2 : 1) <= (a.length >= 7 ? 2 : 1));
const share = (ask, has) => ask.length ? ask.filter((w) => has.some((h) => same(w, h))).length / ask.length : 0;

// A name as it sounds, run together: "perikumo" and "Perry Como" are one letter apart this way.
const sound = (list) => list.join("").replace(/ph/g, "f").replace(/[cq]/g, "k").replace(/z/g, "s").replace(/y/g, "i")
  .replace(/u/g, "o").replace(/e(?=$|[aeio])/g, "").replace(/(.)\1+/g, "$1");
const soundsLike = (a, b) => {
  const max = Math.floor(Math.min(a.length, b.length) / 5);
  return max > 0 && apart(a, b, max) <= max;
};

// What was asked for: { kind: "all" | "artist" | "title" | "folder", songs }, or null for nothing like it.
export function findSongs(songs, query) {
  const q = keyWords(query);
  if (!q.length) {
    // All filler ("The Of"?) could still be a title; otherwise it's just "some music".
    const plain = words(query).join(" "), exact = plain && songs.filter((s) => words(s.title).join(" ") === plain);
    return exact?.length ? { kind: "title", songs: exact } : { kind: "all", songs };
  }
  const full = (get) => songs.filter((s) => share(q, words(get(s))) === 1);
  const exact = songs.filter((s) => { const t = keyWords(s.title); return t.length && share(q, t) === 1 && share(t, q) === 1; });
  if (exact.length) return { kind: "title", songs: exact };
  for (const [kind, get] of [["artist", (s) => s.artist], ["folder", (s) => s.folder], ["title", (s) => s.title],
    ["title", (s) => `${s.title} ${s.artist}`], ["folder", (s) => `${s.artist} ${s.folder}`]]) {
    const got = full(get);
    if (got.length) return { kind, songs: got };
  }
  // Run together or misspelled by speech-to-text: by sound, against each artist (of several) and title.
  const heard = sound(q), alike = (get) => songs.filter((s) => get(s).some((n) => soundsLike(heard, sound(keyWords(n)))));
  for (const [kind, get] of [["artist", (s) => [s.artist, ...s.artist.split(/\s*(?:&|,| and )\s*/)]],
    ["title", (s) => [s.title, s.title.replace(/\([^)]*\)/g, "")]], ["folder", (s) => [s.folder]]]) {
    const got = alike(get);
    if (got.length) return { kind, songs: got };
  }
  // Nearly: most of the words of a title and artist.
  let best = 0, got = [];
  for (const s of songs) {
    const v = share(q, words(`${s.title} ${s.artist}`));
    if (v > best) { best = v; got = [s]; } else if (v === best) got.push(s);
  }
  return best >= 0.6 ? { kind: "title", songs: got } : null;
}

export function shuffled(list, rand = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

export const songName = (s) => (s ? s.artist ? `“${s.title}” by ${s.artist}` : `“${s.title}”` : "");

// ---- said while music is on, done at once --------------------------------------------------------
const THE = "(?: (?:the|this|that|it))?(?: (?:music|songs?|tunes?|tracks?|radio|one|playback))?";
const QUICK = [
  ["stop", `(?:stop|end|kill|cut|turn off|shut off|switch off|no more)${THE}(?: playing)?(?: (?:music|off))?|turn${THE} off|stop playing${THE}`],
  ["pause", `(?:pause|hold)${THE}`],
  ["resume", `(?:resume|unpause|continue|keep playing)${THE}`],
  ["next", `(?:skip|next)${THE}|(?:play|go to)(?: the)? next(?: (?:one|song|track))?|skip to the next(?: (?:one|song|track))?`],
  ["previous", `(?:previous|last)(?: (?:one|song|track))|go back(?: (?:a|one) song)?|play that(?: (?:one|song))? again`],
  ["quieter", `turn${THE} down(?: (?:a (?:bit|little)|the (?:music|volume|radio)))?|turn down${THE}|(?:quieter|softer|lower)|music down|too loud`],
  ["louder", `turn${THE} up(?: (?:a (?:bit|little)|the (?:music|volume|radio)))?|turn up${THE}|louder|music up`],
].map(([action, re]) => [action, new RegExp(`^(?:${re})$`)]);

export function quickCommand(text) {
  const t = words(text).join(" ").replace(/^(?:(?:hey|ok|okay|please|now|can you|could you|just) )+/, "").replace(/(?: (?:please|now|thanks|thank you|for me))+$/, "");
  return QUICK.find(([, re]) => re.test(t))?.[0] || null;
}

// ---- the radio host --------------------------------------------------------------------------------
const ANGLES = ["Keep it to one short sentence.", "Make a quip about the title of the song that just ended.",
  "Tease the next song by its title.", "Talk straight to your listeners.", "Say how that last one leaves you feeling, in your own way.",
  "Be a little dramatic about what's coming up.", "Mention that this is your show."];
export function hostPrompt(played, next, { before = [], rand = Math.random } = {}) {
  const angle = ANGLES[Math.floor(rand() * ANGLES.length)];
  return "[Not said aloud: you are the host of your own radio show, on the air now, between two songs. " +
    `Just played: ${songName(played)}. Coming up next: ${songName(next)}. ` +
    "Say what just played and what's next, with each title and artist exactly as given, in one to three short spoken sentences, " +
    `as yourself. ${angle} Never make up facts about a song or an artist: no years, charts, albums or stories. ` +
    "Don't ask a question, and don't mention the time." +
    (before.length ? ` Say it differently from your last ones: ${before.map((b) => `"${b}"`).join(" ")}` : "") + "]";
}
// Said when the chat model can't be reached.
export const plainHost = (played, next) => (played ? `That was ${bare(played)}. ` : "") + `Next up, ${bare(next)}.`;
const bare = (s) => (s.artist ? `${s.title}, by ${s.artist}` : s.title);
// What the persona said has both songs in it: small models sometimes swap or drop one.
export function hostOk(text, played, next) {
  const has = words(text), names = (s) => share(keyWords(s.title.replace(/\([^)]*\)/g, " ")), has) >= 0.6;
  return names(played) && names(next) && text.length < 500;
}

// ---- a song's sound --------------------------------------------------------------------------------
// All the songs these servers have, each once: one may keep copies of only some of another's. When one
// has answered with songs, the rest get `more` ms to add theirs; one that's gone holds up nothing longer.
export async function songsFrom(bases, headers = {}, { get = fetch, wait = 5000, more = 1500 } = {}) {
  const lists = bases.map(() => []);
  let enough;
  const some = new Promise((r) => { enough = r; });
  const asks = bases.map(async (base, i) => {
    try {
      const r = await get(`${base}/music/songs`, { headers, signal: AbortSignal.timeout(wait) });
      const got = r.ok ? await r.json() : null;
      if (Array.isArray(got) && got.length) { lists[i] = got; setTimeout(enough, more); }
    } catch { /* not there */ }
  });
  await Promise.race([Promise.all(asks), some]);
  return [...new Map(lists.flat().map((s) => [s.id, s])).values()];
}

// From the first of these servers that has it: { base, blob }. One that's gone is given up on after
// `wait` ms without an answer; the song itself may take a minute.
export async function songFrom(bases, id, headers = {}, { get = fetch, wait = 6000 } = {}) {
  let why = new Error("no tool server");
  for (const base of bases.filter(Boolean)) {
    const ctl = new AbortController();
    let timer = setTimeout(() => ctl.abort(), wait);
    try {
      const r = await get(`${base}/music/file/${id}`, { headers, signal: ctl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 60000);
      return { base, blob: await r.blob() };
    } catch (e) { why = e; } finally { clearTimeout(timer); }
  }
  throw why;
}

// ---- the player -------------------------------------------------------------------------------------
// deck: what plays the sound ({ play(blob), pause(), resume(), stop(), level(0..1), left, at }), so
// this part runs without a browser. on(event): "change" (the song, or playing or not) and "problem".
export class Music {
  constructor({ list, load, deck, on = () => {}, rand = Math.random }) {
    Object.assign(this, { list, load, deck, emit: on, rand });
    this.queue = []; this.played = []; this.pool = []; this.keepGoing = false;
    this.now = null;             // the song on now (or paused)
    this.pending = null;         // the song to start once the persona has finished talking
    this.paused = false;         // by the user (not for listening)
    this.askedAt = 0; this.since = 0; this.turn = 0; this.failed = 0;
    this.ready = new Map();      // id -> Promise<Blob>: this song and the next one
  }

  get on() { return !!(this.now || this.pending); }
  get next() { return this.pending || this.queue[0] || null; }

  // Chooses the songs for a request; the first waits in pending. Answers { kind, count, first } or null.
  async ask(query) {
    const songs = await this.list();
    const got = findSongs(songs, query);
    if (!got?.songs.length) return null;
    this.askedAt = Date.now();
    this.pool = got.songs;
    // A song or an artist plays through and ends; "some music" or a folder keeps going, like a station.
    this.keepGoing = got.kind === "all" || got.kind === "folder";
    this.queue = shuffled(got.songs, this.rand);
    this.halt();
    this.pending = this.queue.shift();
    this.fetchAhead(this.pending);
    this.emit("change");
    return { kind: got.kind, count: got.songs.length, first: this.pending };
  }

  refill() {
    if (this.queue.length || !this.keepGoing || !this.pool.length) return;
    this.queue = shuffled(this.pool, this.rand);
    const last = this.pending || this.now;
    if (this.queue.length > 1 && this.queue[0] === last) this.queue.push(this.queue.shift());
  }

  fetchAhead(song) {
    if (!song) return null;
    let p = this.ready.get(song.id);
    if (!p) { p = this.load(song); p.catch(() => this.ready.delete(song.id)); this.ready.set(song.id, p); }
    const keep = new Set([song.id, this.now?.id, this.next?.id]);
    for (const id of this.ready.keys()) if (!keep.has(id)) this.ready.delete(id);
    return p;
  }

  // Starts the pending song.
  async start() {
    const song = this.pending, turn = ++this.turn;
    if (!song) return;
    this.pending = null; this.now = song; this.paused = false;
    this.refill();
    try {
      const blob = await this.fetchAhead(song);
      if (turn !== this.turn) return;
      await this.deck.play(blob);
      if (turn !== this.turn) return;
      this.failed = 0;
      this.emit("change");
      this.fetchAhead(this.queue[0]);
    } catch (e) {
      if (turn !== this.turn) return;
      if (++this.failed >= 3 || !this.queue.length) { this.stop(); this.emit("problem", e); return; }
      this.now = null; this.advance();
    }
  }

  // The song on now is over (or skipped): the next one waits in pending. False when that was the last.
  advance() {
    if (this.now) { this.played.push(this.now); if (this.played.length > 50) this.played.shift(); }
    this.halt();
    this.refill();
    this.pending = this.queue.shift() || null;
    if (this.pending) this.fetchAhead(this.pending);
    this.emit("change");
    return !!this.pending;
  }

  back() {
    const song = this.played.pop() || this.now;
    if (!song) return false;
    if (this.now && song !== this.now) this.queue.unshift(this.now);
    this.halt();
    this.pending = song;
    this.emit("change");
    return true;
  }

  halt() { this.turn++; this.now = null; this.paused = false; this.deck.stop(); }
  pause() { if (!this.now) return false; this.paused = true; this.emit("change"); return true; }
  resume() { if (!this.now) return false; this.paused = false; this.askedAt = Date.now(); this.emit("change"); return true; }
  stop() {
    this.halt();
    this.pending = null; this.queue = []; this.pool = []; this.keepGoing = false; this.ready.clear();
    this.emit("change");
  }
  // Still wanted: asked for in the last hour (after that, an empty room or bedtime ends it).
  wanted(now = Date.now()) { return this.on && !this.paused && now - this.askedAt < 3600000; }
}

// The music's gain from its own volume and the main one: twice the plain product, since speech is
// boosted too (audio.js), but never past the song's own level, so it can't distort.
export const musicGain = (vol, main) => Math.min(1, 2 * (vol * main) ** 2);

// The browser's deck: one <audio> element through the face's AudioContext.
export class Deck {
  constructor(audio) { this.audio = audio; this.held = false; this.onEnded = () => {}; this.want = 1; this.vol = 0.6; }
  open() {
    if (this.el) return;
    const ctx = this.audio.ctx;
    this.el = new Audio();
    this.gain = ctx.createGain(); this.gain.gain.value = 0;
    this.meter = ctx.createAnalyser(); this.meter.fftSize = 512; this.meter.smoothingTimeConstant = 0;
    this.buf = new Float32Array(512);
    ctx.createMediaElementSource(this.el).connect(this.meter).connect(this.gain).connect(ctx.destination);
    this.el.onended = () => this.onEnded();
  }
  async play(blob) {
    await this.audio.start(); this.open();
    this.drop();
    this.el.src = this.url = URL.createObjectURL(blob);
    this.playing = true;
    if (!this.held) await this.el.play();
  }
  drop() { if (this.url) URL.revokeObjectURL(this.url); this.url = null; }
  stop() { if (!this.el) return; this.playing = false; this.el.pause(); this.el.removeAttribute("src"); this.el.load(); this.drop(); }
  // How loud: want 0..1 on top of the music and main volumes. 0 fades out, then holds the song where it is.
  level(want) {
    if (!this.el) return;
    const g = this.gain.gain, v = want ** 2 * musicGain(this.vol, this.audio.volume), t = this.audio.ctx.currentTime;
    if (v !== this.set) { this.set = v; g.cancelScheduledValues(t); g.setTargetAtTime(v, t, want === 0 ? 0.03 : want < this.want ? 0.08 : 0.4); }
    if (want === 0 && !this.held) {
      this.held = true;
      this.holding = setTimeout(() => this.playing && this.el.pause(), 180);
    } else if (want > 0 && this.held) {
      this.held = false; clearTimeout(this.holding);
      if (this.playing) this.el.play().catch(() => {});
    }
    this.want = want;
  }
  get left() { return this.playing && this.el.duration ? this.el.duration - this.el.currentTime : Infinity; }
  get at() { return this.playing ? this.el.currentTime : 0; }
  get length() { return this.playing && this.el.duration ? this.el.duration : 0; }
  // The beat, roughly: 0..1, how far the sound is above its own recent average.
  beat() {
    if (!this.playing || this.held) return 0;
    this.meter.getFloatTimeDomainData(this.buf);
    let sum = 0;
    for (const v of this.buf) sum += v * v;
    const rms = Math.sqrt(sum / this.buf.length);
    this.avg = (this.avg ?? rms) + (rms - (this.avg ?? rms)) * 0.03;
    return Math.max(0, Math.min(1, (rms / (this.avg + 1e-4) - 0.8) / 1.2));
  }
}
