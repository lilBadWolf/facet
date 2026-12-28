// The Devices page's "Through an EyeBot" card: which EyeBot (one with a microphone and speaker) a
// Facet listens and speaks through (eyebot.js here, firmware/main/remote.c on a board).

// Every EyeBot with sound the tool server knows: [{name, room, url}]. now: the one in use, listed even when it's away.
export async function soundEyebots(origin, now, get = fetch) {
  let list = [];
  try {
    const r = await get(`${origin}/facets`, { signal: AbortSignal.timeout(4000) });
    if (origin && r.ok) list = (await r.json()).filter((d) => d.kind !== "face" && d.caps?.includes("speaker") && d.url)
      .map((d) => ({ name: d.name, room: d.room || "", url: d.url.replace(/:80$/, "") }));
  } catch { /* none, or no tool server */ }
  if (now?.url && !list.some((d) => d.name === now.name || d.url === now.url)) list.push({ name: now.name || now.url, room: "", url: now.url, away: true });
  return list;
}

// Asks the EyeBot itself what stands in the way: "" (nothing), "away", "pin" (it wants the PIN, or
// this one is wrong), "off" (listening is switched off there).
export async function eyebotTrouble({ url, listen, pin }, get = fetch) {
  let info;
  try { info = await (await get(`${url}/api/info`, { signal: AbortSignal.timeout(4000) })).json(); } catch { return "away"; }
  if (!listen) return "";
  if (info.pin && pin !== undefined) {
    const r = pin && await get(`${url}/api/sound`, { method: "POST", headers: { "Content-Type": "application/json", "X-Facet-Pin": pin }, body: "{}", signal: AbortSignal.timeout(4000) }).catch(() => null);
    if (!r || r.status === 401 || r.status === 429) return "pin";
  }
  return info.sound?.listen ? "" : "off";
}

// Its name on the network (http://ed-e.local) when that works from here: its address can change.
export async function steadyUrl(url, get = fetch) {
  const info = async (u) => (await get(`${u}/api/info`, { signal: AbortSignal.timeout(4000) })).json();
  try {
    const { host, name } = await info(url), u = `http://${host}.local`;
    return host && (await info(u)).name === name ? u : url;
  } catch { return url; }
}

// el: the card. origin(): the tool server's. say(text, err). Returns show(now, save): now is what's set
// (null: none; undefined: this firmware can't), save(change or null) keeps it and resolves to what's set then.
export function eyebotPicker(el, { origin, say, openUrl }) {
  const q = (n) => el.querySelector(`[data-eb="${n}"]`);
  let now = null, save = null, list = [], turn = 0;
  const known = () => (now?.has_pin && !now.pin ? undefined : now?.pin || "");   // undefined: a board has one, which it doesn't tell

  function paint(trouble) {
    const s = q("pick");
    s.replaceChildren(new Option("None: its own microphone and speaker", ""),
      ...list.map((d) => new Option(`${d.name}${d.room ? ` (${d.room})` : ""}${d.away ? ", not found now" : ""}`, d.url)));
    s.value = now ? (list.find((d) => d.url === now.url || d.name === now.name)?.url ?? "") : "";
    q("more").hidden = !now;
    q("none").hidden = !!list.length;
    if (!now) return;
    q("listen").checked = now.listen;
    q("speak").value = now.speak;
    const why = now.connected && now.listen && now.why ? now.why : trouble;
    q("pinrow").hidden = !(now.listen && why === "pin");
    q("open").textContent = `${now.name}'s dashboard`;
    q("note").textContent = why === "away" ? `${now.name} doesn't answer right now.`
      : why === "pin" ? `${now.name} has a PIN: it's needed once to listen there.`
      : why === "off" ? `Listening is switched off on ${now.name}, so nothing said there is heard. Tick "Let Facets listen here" on its dashboard.`
      : now.listen ? `Near ${now.name}, call this Facet by its name, or hold ${now.name}'s talk button.` : "";
  }
  async function check() {
    const mine = ++turn;
    if (!now) return paint("");
    const t = await eyebotTrouble({ ...now, pin: known() });
    if (mine === turn) paint(t);
  }
  async function change(c, done) {
    try { now = await save(c); if (done) say(done); paint(""); await check(); }
    catch (e) { say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change that: ${e.message || e}`, true); paint(""); }
  }
  q("pick").onchange = async () => {
    const d = list.find((x) => x.url === q("pick").value);
    if (!d) return change(null, "This Facet uses its own microphone and speaker.");
    change({ name: d.name, url: await steadyUrl(d.url), listen: now?.listen ?? true, speak: now?.speak ?? "heard" }, `This Facet uses ${d.name} now.`);
  };
  q("listen").onchange = () => change({ listen: q("listen").checked });
  q("speak").onchange = () => change({ speak: q("speak").value });
  q("pinset").onclick = () => { const pin = q("pin").value.trim(); q("pin").value = ""; if (/^\d{4,8}$/.test(pin)) change({ pin }); else say("A PIN is 4 to 8 digits.", true); };
  q("pin").onkeydown = (e) => { if (e.key === "Enter") q("pinset").click(); };
  q("open").onclick = () => openUrl(now.url);

  return async (what, keep) => {
    now = what ?? null; save = keep;
    el.hidden = what === undefined;
    if (el.hidden) return;
    const mine = ++turn;
    list = await soundEyebots(origin(), now);
    if (mine !== turn) return;
    paint("");
    check();
  };
}
