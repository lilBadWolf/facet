// Made from dashboards/cards.js by dashboards/sync.py: change it there.
// ---- cards: fold by the heading, drag by the grip, size by the corner; remembered in this browser --
const sumText = (id) => (document.getElementById(id)?.textContent || "").replace(/\s+/g, " ").trim();
const sumKv = (id, k) => { const b = [...(document.getElementById(id)?.querySelectorAll("b") || [])].find((x) => x.textContent === k); return b?.nextElementSibling?.textContent || ""; };
// sums: card id → a function giving what that card says in a few words, shown on its folded heading
// Cards go in order, each as high up as it fits, on 12 columns. A card nobody sized takes data-w
// columns (up to 2 fewer when that lets it sit much higher) and then stretches over any space left
// around it; one sized by its corner keeps that size (double-click the corner: automatic again).
// A page with more than one set of cards names each one's grid, and gets reset() back for its button.
function cardLayout(key, onChange, sums = {}, grid = null) {
  const GAP = 14, COLS = 12;
  const alone = !grid;
  grid ||= document.querySelector(".grid");
  const own = [...grid.querySelectorAll(":scope > .card[data-id]")];          // the page's own order
  const layout = (() => { try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; } })();
  const save = () => localStorage.setItem(key, JSON.stringify(layout));
  const byId = new Map(own.map((c) => [c.dataset.id, c]));
  let cards = [], placed = new Map(), dragged = null, sizing = false;
  const slot = Object.assign(document.createElement("div"), { className: "slot", hidden: true });
  grid.append(slot);
  const arrange = () => {
    cards = (layout.order || []).map((id) => byId.get(id)).filter(Boolean);
    for (const c of own) if (!cards.includes(c)) cards.splice(own.indexOf(c), 0, c);      // cards added since
  };
  const put = (c, k, v) => { if (c.style[k] !== v) c.style[k] = v; };

  function pack() {
    const W = grid.clientWidth;
    if (!W) return;                                          // in a hidden tab
    const col = (W + GAP) / COLS, px = (n) => n * col - GAP;
    const span = (n) => W < 560 ? (n <= 3 ? 6 : COLS) : W < 900 ? (n <= 6 ? 6 : COLS) : n;
    const seen = cards.filter((c) => !c.hidden), folded = (c) => c.classList.contains("folded");
    const heights = (list) => {                              // [card, columns] → its own height at that width
      for (const [c, w] of list) { c.style.width = px(w) + "px"; c.style.height = "auto"; }
      return list.map(([c]) => c.offsetHeight);
    };
    grid.classList.add("measuring");
    const size = (c) => (layout.size || {})[c.dataset.id];
    for (const c of seen) c.classList.toggle("sized", !!size(c));
    const want = seen.map((c) => span(size(c)?.w || +c.dataset.w)), tall = heights(seen.map((c, i) => [c, want[i]]));
    const bottom = Array(COLS).fill(0), at = new Map();
    seen.forEach((c, i) => {
      const spot = (w) => {
        let best = null;
        for (let x = 0; x + w <= COLS; x++) { const y = Math.max(...bottom.slice(x, x + w)); if (!best || y < best.y - 24) best = { x, y, w }; }
        for (const b of [...bottom, ...[...at.values()].map((q) => q.y)]) if (b > best.y && b - best.y <= 24) best.y = b;      // in line with a neighbour that starts or ends about there
        return best;
      };
      let p = spot(want[i]), h = tall[i];
      if (!size(c) && W >= 900) for (let w = want[i] - 1; w >= Math.max(+c.dataset.min, want[i] - 2); w--) { const q = spot(w); if (q.y < p.y - 120) p = q; }
      if (p.w !== want[i]) h = heights([[c, p.w]])[0];
      if (size(c) && !folded(c)) h = Math.max(h, size(c).h);
      p.h = h; p.fixed = !!size(c) || folded(c);
      at.set(c, p);
      for (let x = p.x; x < p.x + p.w; x++) bottom[x] = p.y + h + GAP;
    });
    grid.classList.remove("measuring");
    const all = [...at.values()], end = Math.max(0, ...bottom);
    const free = (p, x, y, w, h) => !all.some((q) => q !== p && q.x < x + w && x < q.x + q.w && q.y < y + h + GAP && y < q.y + q.h + GAP);
    for (const [c, p] of at) {                               // over the space left: down, then to the sides
      if (p.fixed) continue;
      const below = all.filter((q) => q !== p && q.x < p.x + p.w && p.x < q.x + q.w && q.y >= p.y + p.h);
      const to = (below.length ? Math.min(...below.map((q) => q.y)) : end) - GAP;
      if (below.length || to - p.y - p.h < 200 || "grow" in c.dataset || c.querySelector(":scope > .fill")) p.h = Math.max(p.h, to - p.y);
      while (p.x + p.w < COLS && free(p, p.x + p.w, p.y, 1, p.h)) p.w++;
      while (p.x > 0 && free(p, p.x - 1, p.y, 1, p.h)) { p.x--; p.w++; }
    }
    for (const [c, p] of at) {
      put(c, "width", px(p.w) + "px"); put(c, "height", p.h + "px");
      if (c !== dragged) { put(c, "left", p.x * col + "px"); put(c, "top", p.y + "px"); }
    }
    placed = at;
    const d = dragged && at.get(dragged);
    slot.hidden = !d;
    if (d) Object.assign(slot.style, { left: d.x * col + "px", top: d.y + "px", width: px(d.w) + "px", height: d.h + "px" });
    put(grid, "height", Math.max(0, end - GAP) + "px");
  }
  const changed = () => { pack(); if (onChange) onChange(); };

  // follow one pointer from a press until it lets go
  const follow = (e, move, done) => {
    e.preventDefault();
    const el = e.currentTarget; el.setPointerCapture(e.pointerId);
    const stop = () => { el.removeEventListener("pointermove", move); el.removeEventListener("pointerup", stop); el.removeEventListener("pointercancel", stop); done(); };
    el.addEventListener("pointermove", move); el.addEventListener("pointerup", stop); el.addEventListener("pointercancel", stop);
  };
  for (const card of own) {
    const h = card.querySelector(":scope > h2");
    const grip = Object.assign(document.createElement("span"), { className: "grip", textContent: "⋮⋮", title: "Drag to move" });
    h.prepend(grip);
    const chev = Object.assign(document.createElement("span"), { className: "chev", textContent: "▾" });
    h.append(chev);
    for (const hh of card.querySelectorAll(":scope > h2"))
      hh.insertBefore(Object.assign(document.createElement("span"), { className: "sum" }), hh.querySelector(":scope > .note") || (hh === h ? chev : null));
    h.title = "Fold or unfold";
    h.addEventListener("click", (e) => {
      if (e.target === grip || e.target.closest("a, button, input")) return;
      card.classList.toggle("folded");
      sumUp();
      layout.folded = own.filter((c) => c.classList.contains("folded")).map((c) => c.dataset.id);
      save(); changed();
    });
    grip.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const r = card.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      let last = null;
      dragged = card; card.classList.add("dragging"); grid.classList.add("moving"); pack();
      follow(e, (m) => {
        if (m.clientY < 60) scrollBy(0, -14); else if (m.clientY > innerHeight - 60) scrollBy(0, 14);
        const g = grid.getBoundingClientRect(), x = m.clientX - g.left, y = m.clientY - g.top, col = (g.width + GAP) / COLS;
        card.style.left = x - dx + "px"; card.style.top = y - dy + "px";
        const over = [...placed].find(([, p]) => x >= p.x * col && x < (p.x + p.w) * col && y >= p.y && y < p.y + p.h + GAP)?.[0] || null;
        if (over === last) return;
        last = over;
        if (!over || over === card) return;
        const to = cards.indexOf(over);                      // takes that card's place; the ones between move along
        cards.splice(cards.indexOf(card), 1); cards.splice(to, 0, card);
        pack();
      }, () => {
        dragged = null; card.classList.remove("dragging"); setTimeout(() => grid.classList.remove("moving"), 250);
        layout.order = cards.map((c) => c.dataset.id);
        save(); for (const c of cards) grid.append(c);       // reading order follows
        changed();
      });
    });
    const corner = Object.assign(document.createElement("span"), { className: "corner", title: "Drag to size; double-click for automatic" });
    card.append(corner);
    corner.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      const p = placed.get(card), r = card.getBoundingClientRect(), ex = r.right - e.clientX, ey = r.bottom - e.clientY, x0 = e.clientX, y0 = e.clientY;
      sizing = false;
      follow(e, (m) => {
        if (!sizing && Math.hypot(m.clientX - x0, m.clientY - y0) < 5) return;
        sizing = true; card.classList.add("sizing");
        const col = (grid.clientWidth + GAP) / COLS, w = Math.round((m.clientX + ex - r.left + GAP) / col);
        const was = layout.size?.[card.dataset.id], least = Math.min(3, COLS - p.x);
        (layout.size ||= {})[card.dataset.id] = {
          w: grid.clientWidth < 900 ? was?.w || +card.dataset.w : Math.max(least, Math.min(COLS - p.x, w)),
          h: Math.max(60, Math.round((m.clientY + ey - r.top) / 10) * 10) };
        changed();
      }, () => { card.classList.remove("sizing"); if (sizing) { save(); changed(); } sizing = false; });
    });
    corner.addEventListener("dblclick", () => { if (layout.size) delete layout.size[card.dataset.id]; save(); changed(); });
  }
  function sumUp() {
    for (const c of own) {
      if (!c.classList.contains("folded") || !sums[c.dataset.id]) continue;
      // a card's function gives its heading's line, or {main, subs: [a line per sub-heading]}
      let r = [];
      try { r = sums[c.dataset.id](); } catch {}
      const lines = r && !Array.isArray(r) && typeof r === "object" ? [r.main, ...(r.subs || [])] : [r];
      const line = (parts) => [].concat(parts ?? []).map((p) => (p ?? "").toString().trim()).filter((p) => p && p !== "false").join("  ·  ");
      c.querySelectorAll(":scope > h2 > .sum").forEach((el, i) => { el.textContent = line(lines[i]); });
    }
  }
  arrange();
  for (const c of cards) grid.append(c);
  for (const c of own) c.classList.toggle("folded", (layout.folded || []).includes(c.dataset.id));
  sumUp(); setInterval(sumUp, 1000);
  const quiet = () => { if (!dragged && !sizing) pack(); };
  setInterval(quiet, 1000);                                  // what's in a card grows and shrinks
  grid.addEventListener("toggle", quiet, true);
  new MutationObserver((ms) => { if (ms.some((m) => own.includes(m.target))) quiet(); }).observe(grid, { subtree: true, attributeFilter: ["hidden"] });
  let width = 0;
  new ResizeObserver(() => { if (grid.clientWidth !== width) { width = grid.clientWidth; changed(); } }).observe(grid);
  const reset = () => {
    localStorage.removeItem(key);
    for (const k of Object.keys(layout)) delete layout[k];
    arrange();
    for (const c of cards) { c.classList.remove("folded"); grid.append(c); }
    changed();
  };
  const button = alone && document.getElementById("layoutReset");
  if (button) button.onclick = reset;
  return { pack: quiet, reset };
}

export { cardLayout };
