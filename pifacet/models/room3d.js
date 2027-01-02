// The room map in solid 3D (WebGL, nothing to install), for the Sensors page. It draws a world, not a room round the
// lidar: each room has its own place in it ({x, y, turn}), and so has the device, so one that drives about, or a house
// of several rooms, needs nothing new here. mm; x right, y ahead, z up from the floor.
//
// What's drawn is what's known. A thing with a name gets that thing's shape, at the place and width the lidar measured
// but a usual height and depth (one flat slice can't tell those). A thing without a name is only what was measured: its
// near side, at the lidar's height. People are where the radar has them.
(() => {
  const RAD = Math.PI / 180;
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const WOOD = hex("#8a6242"), DARK = hex("#39414a"), STEEL = hex("#9aa7b2"), CLOTH = hex("#4f6f8f"), TAN = hex("#b98d5a"), PALE = hex("#cfd6d2"), BLACK = hex("#20262c"),
    RED = hex("#a8413c"), GLASS = hex("#a9d4f2"), LEAF = hex("#4f9a54"), GREEN = hex("#7fe07a"), WARM = hex("#f0b35a"), COOL = hex("#5ad1f0"), AMBER = hex("#d9a04a"), INK = hex("#d8ffd5");

  // ---- building: numbers for the graphics card, 11 a corner: place, which way it faces, colour and see-through, kind ----
  const LIT = 0, FLOOR = 1, GLOW = 2, WALL = 3;
  class Mesh {
    constructor() { this.v = []; this.put(0, 0, 0); }
    put(x, y, turn) { this.ox = x; this.oy = y; this.c = Math.cos(turn); this.s = Math.sin(turn); return this; }
    p(x, y, z, n, c, a, kind) {
      const { c: cc, s } = this;
      this.v.push(x * cc - y * s + this.ox, x * s + y * cc + this.oy, z, n[0] * cc - n[1] * s, n[0] * s + n[1] * cc, n[2], c[0], c[1], c[2], a, kind);
    }
    quad(a, b, c, d, n, col, al = [1, 1, 1, 1], kind = LIT) { for (const i of [0, 1, 2, 0, 2, 3]) this.p(...[a, b, c, d][i], n, col, al[i], kind); }
    box(x, y, w, d, z0, z1, col) {
      const [l, r, f, b] = [x - w / 2, x + w / 2, y - d / 2, y + d / 2];
      this.quad([l, f, z0], [r, f, z0], [r, f, z1], [l, f, z1], [0, -1, 0], col); this.quad([l, b, z0], [r, b, z0], [r, b, z1], [l, b, z1], [0, 1, 0], col);
      this.quad([l, f, z0], [l, b, z0], [l, b, z1], [l, f, z1], [-1, 0, 0], col); this.quad([r, f, z0], [r, b, z0], [r, b, z1], [r, f, z1], [1, 0, 0], col);
      this.quad([l, f, z1], [r, f, z1], [r, b, z1], [l, b, z1], [0, 0, 1], col);
    }
    round(x, y, r0, r1, z0, z1, col, n = 18) {                       // a cylinder or a cone, standing
      for (let i = 0; i < n; i++) {
        const [a, b] = [i, i + 1].map((k) => [Math.cos(k / n * 2 * Math.PI), Math.sin(k / n * 2 * Math.PI)]), m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (r0 - r1) / (z1 - z0 || 1)];
        const at = (q, r, z) => [x + q[0] * r, y + q[1] * r, z];
        this.quad(at(a, r0, z0), at(b, r0, z0), at(b, r1, z1), at(a, r1, z1), m, col);
        for (const q of [[x, y, z1], at(a, r1, z1), at(b, r1, z1)]) this.p(...q, [0, 0, 1], col, 1, LIT);
      }
    }
    dish(x, y, z, r, col, n = 18) {                                   // a disc facing the front
      for (let i = 0; i < n; i++) for (const q of [null, i, i + 1]) this.p(x + (q === null ? 0 : Math.cos(q / n * 2 * Math.PI) * r), y, z + (q === null ? 0 : Math.sin(q / n * 2 * Math.PI) * r), [0, -1, 0.2], col, 1, LIT);
    }
    ball(x, y, z, r, col, n = 10) {
      const at = (i, j) => { const a = i / n * 2 * Math.PI, b = j / n * Math.PI - Math.PI / 2; return [Math.cos(a) * Math.cos(b), Math.sin(a) * Math.cos(b), Math.sin(b)]; };
      for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
        const q = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        for (const k of [0, 1, 2, 0, 2, 3]) this.p(x + q[k][0] * r, y + q[k][1] * r, z + q[k][2] * r, q[k], col, 1, LIT);
      }
    }
    flat(x, y, rx, ry, z, col, a0, a1, n = 24) {                       // a soft disc on the floor
      for (let i = 0; i < n; i++) for (const q of [null, i, i + 1])
        this.p(x + (q === null ? 0 : Math.cos(q / n * 2 * Math.PI) * rx), y + (q === null ? 0 : Math.sin(q / n * 2 * Math.PI) * ry), z, [0, 0, 1], col, q === null ? a0 : a1, GLOW);
    }
    ring(x, y, r, wide, z, col, a, n = 36) {
      for (let i = 0; i < n; i++) {
        const [p, q] = [i, i + 1].map((k) => [Math.cos(k / n * 2 * Math.PI), Math.sin(k / n * 2 * Math.PI)]), at = (d, rr) => [x + d[0] * rr, y + d[1] * rr, z];
        this.quad(at(p, r - wide), at(q, r - wide), at(q, r + wide), at(p, r + wide), [0, 0, 1], col, [a, a, a, a], GLOW);
      }
    }
  }

  // ---- shapes, by name: [words, narrowest, widest, depth, height, draw(mesh, w, d, h)] ; the front is at -d/2 ----------
  const legs = (m, w, d, h, r, col) => { for (const x of [-1, 1]) for (const y of [-1, 1]) m.box(x * (w / 2 - r), y * (d / 2 - r), r * 1.4, r * 1.4, 0, h, col); };
  const SHAPES = [
    [/drum (kit|set)|^drums/, 900, 1700, 900, 1150, (m, w, d) => {
      m.round(0, 0, 280, 280, 60, 560, RED); m.round(-w * 0.34, -d * 0.2, 190, 190, 420, 620, RED); m.round(w * 0.34, -d * 0.1, 200, 200, 120, 560, RED);
      for (const [x, y, z, r] of [[-w * 0.42, d * 0.25, 1050, 210], [w * 0.4, d * 0.3, 1120, 230], [-w * 0.1, d * 0.4, 1000, 170]]) { m.round(x, y, 12, 12, 0, z, STEEL, 6); m.round(x, y, r, 20, z - 14, z + 12, AMBER); }
    }],
    [/drum|cymbal/, 250, 450, 380, 620, (m, w, d, h) => { m.round(0, 0, w / 2, w / 2, 260, h, RED); legs(m, w * 0.8, w * 0.8, 260, 14, STEEL); }],
    [/sofa|couch|loveseat/, 1200, 2400, 900, 800, (m, w, d, h) => { m.box(0, 0, w, d, 80, 420, CLOTH); m.box(0, d * 0.38, w, d * 0.24, 420, h, CLOTH); for (const x of [-1, 1]) m.box(x * (w / 2 - 80), 0, 160, d, 420, 600, CLOTH); }],
    [/\bbed\b|mattress/, 900, 2100, 2000, 600, (m, w, d, h) => { m.box(0, 0, w, d, 0, 300, WOOD); m.box(0, 0, w * 0.96, d * 0.97, 300, h - 80, PALE); m.box(0, d * 0.4, w * 0.8, d * 0.15, h - 80, h, PALE); }],
    [/office chair|desk chair|gaming chair|swivel/, 520, 720, 600, 1150, (m, w, d, h) => {
      m.round(0, 0, 300, 40, 40, 110, BLACK, 5); m.round(0, 0, 35, 35, 100, 430, STEEL, 8); m.box(0, 0, w * 0.85, d * 0.85, 430, 510, CLOTH); m.box(0, d * 0.4, w * 0.8, 80, 560, h, CLOTH);
      for (const x of [-1, 1]) { m.box(x * w * 0.46, 0, 50, d * 0.55, 660, 695, BLACK); m.box(x * w * 0.46, 0, 30, 40, 470, 660, BLACK); }
    }],
    [/chair|stool|seat/, 420, 650, 480, 900, (m, w, d, h) => { legs(m, w, d, 430, 25, WOOD); m.box(0, 0, w, d, 430, 480, WOOD); m.box(0, d * 0.45, w, 40, 480, h, WOOD); }],
    [/desk|table|bench/, 700, 2200, 650, 740, (m, w, d, h) => { legs(m, w, d, h - 40, 35, DARK); m.box(0, 0, w, d, h - 40, h, WOOD); }],
    [/fridge|refrigerator|freezer/, 450, 800, 520, 860, (m, w, d, h) => { m.box(0, 0, w, d, 20, h, BLACK); m.box(-w * 0.38, -d / 2 - 14, 22, 24, h * 0.55, h * 0.9, STEEL); }],
    [/print|computer|tower|\bpc\b|server/, 380, 700, 480, 600, (m, w, d, h) => {
      m.box(0, d * 0.46, w, d * 0.08, 440, 440 + h, DARK); for (const x of [-1, 1]) m.box(x * w * 0.47, 0, w * 0.06, d, 440, 440 + h, DARK);
      m.box(0, 0, w, d, 400, 440, DARK); m.box(0, 0, w, d, 400 + h, 440 + h, DARK); m.box(0, 0, w * 0.7, d * 0.7, 560, 575, GREEN); m.box(0, 0, w * 0.9, d * 0.9, 0, 400, WOOD);
    }, 1050],
    [/speaker|amp\b|amplifier|subwoofer/, 220, 650, 300, 620, (m, w, d, h) => { m.box(0, 0, w, d, 0, h, BLACK); m.dish(0, -d / 2 - 3, h * 0.36, Math.min(w, h) * 0.34, DARK); m.dish(0, -d / 2 - 6, h * 0.36, Math.min(w, h) * 0.13, STEEL); m.dish(0, -d / 2 - 3, h * 0.8, Math.min(w, h) * 0.13, DARK); }],
    [/guitar|bass|ukulele|violin|cello/, 260, 400, 130, 1050, (m, w, d, h) => { m.round(0, 0, 170, 140, 60, 330, AMBER); m.round(0, 0, 120, 125, 330, 520, AMBER); m.box(0, 0, 55, 30, 520, h - 90, WOOD); m.box(0, 0, 90, 30, h - 90, h, BLACK); }],
    [/shel(f|ves)|bookcase|rack/, 500, 2000, 320, 1700, (m, w, d, h) => { for (const x of [-1, 1]) m.box(x * (w / 2 - 15), 0, 30, d, 0, h, WOOD); for (let i = 0; i < 5; i++) m.box(0, 0, w, d, 60 + i * (h - 90) / 4, 90 + i * (h - 90) / 4, WOOD); }],
    [/dresser|cabinet|wardrobe|closet|drawer|nightstand/, 400, 1800, 480, 1000, (m, w, d, h) => { m.box(0, 0, w, d, 0, h, WOOD); for (let i = 0; i < 3; i++) { m.box(0, -d / 2 - 8, w * 0.92, 16, h * (0.05 + i * 0.32), h * (0.33 + i * 0.32), TAN); m.box(0, -d / 2 - 24, w * 0.2, 18, h * (0.18 + i * 0.32), h * (0.2 + i * 0.32), STEEL); } }],
    [/trash|garbage|\bbin\b|waste|bucket/, 250, 450, 320, 600, (m, w, d, h) => { m.round(0, 0, w * 0.42, w / 2, 0, h * 0.85, RED); m.round(0, 0, w / 2, w * 0.3, h * 0.85, h, BLACK); }],
    [/\bbox|carton|crate|package|case\b|bag\b/, 250, 900, 380, 500, (m, w, d, h) => { m.box(0, 0, w, d, 0, h, TAN); m.box(0, 0, 60, d + 4, h - 40, h + 3, PALE); }],
    [/lamp|light/, 200, 450, 350, 1400, (m, w, d, h) => { m.round(0, 0, 130, 130, 0, 30, BLACK); m.round(0, 0, 14, 14, 30, h - 150, STEEL, 8); m.round(0, 0, 190, 120, h - 260, h, AMBER); }],
    [/plant|tree|flower/, 250, 700, 400, 1000, (m, w, d, h) => { m.round(0, 0, 120, 160, 0, 300, RED); for (const [x, y, z, r] of [[0, 0, 0.72, 0.5], [-0.25, 0.1, 0.55, 0.34], [0.25, -0.1, 0.6, 0.36]]) m.ball(x * w, y * w, h * z, r * w * 0.6, LEAF, 8); }],
    [/tv|television|monitor|screen|display/, 450, 1500, 200, 1250, (m, w, d, h) => { m.box(0, 0, w * 0.5, d, 0, 700, WOOD); m.box(0, 0, 60, 60, 700, 780, BLACK); m.box(0, 0, w, 50, 780, 780 + w * 0.56, BLACK); m.box(0, -28, w * 0.95, 6, 780 + w * 0.03, 780 + w * 0.53, CLOTH); }],
    [/keyboard|piano|synth/, 700, 1500, 320, 800, (m, w, d, h) => { m.box(0, d * 0.1, w * 0.7, 40, 0, h - 90, BLACK); m.box(0, 0, w, d, h - 90, h, BLACK); m.box(0, -d * 0.2, w * 0.94, d * 0.5, h, h + 8, PALE); }],
    [/curtain|drape|blind/, 300, 2500, 90, 2000, (m, w, d, h) => { const n = Math.max(3, Math.round(w / 110)); for (let i = 0; i < n; i++) m.round((i + 0.5) * w / n - w / 2, 0, w / n * 0.6, w / n * 0.45, 40, h, CLOTH, 8); }],
    [/jacket|coat|shirt|hoodie|clothes|towel/, 350, 600, 180, 1650, (m, w, d, h) => { m.box(0, 0, w * 0.8, d, 850, h - 100, CLOTH); m.box(0, 0, w * 0.35, d * 0.7, h - 100, h, CLOTH); for (const x of [-1, 1]) m.box(x * w * 0.46, 0, w * 0.16, d * 0.8, 950, h - 130, CLOTH); }],
    [/door/, 250, 1100, 45, 2030, (m, w, d, h) => { m.box(0, 0, w, d, 10, h, WOOD); m.ball(w * 0.4, -60, 1000, 32, AMBER, 8); }],
  ];
  const shapeOf = (name) => SHAPES.find(([re]) => re.test(name.toLowerCase())) || [null, 200, 2000, 300, 800, (m, w, d, h) => m.box(0, 0, w, d, 0, h, STEEL)];

  /** Where a named thing's shape stands: its width and nearest side are measured, the rest is usual for it. */
  function standing(pts, eye, [, lo, hi, deep]) {
    let a = pts[0], b = pts[0], wide = -1;
    for (const p of pts) for (const q of pts) { const d = Math.hypot(p[0] - q[0], p[1] - q[1]); if (d > wide) { wide = d; a = p; b = q; } }
    const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length - eye[0], my = pts.reduce((s, p) => s + p[1], 0) / pts.length - eye[1], far = Math.hypot(mx, my) || 1;
    let u = [mx / far, my / far];                                       // away from the lidar; square to its near side when that's plain
    if (wide > 300) { const n = [(b[1] - a[1]) / wide, (a[0] - b[0]) / wide], along = n[0] * u[0] + n[1] * u[1]; if (Math.abs(along) > 0.5) u = along > 0 ? n : [-n[0], -n[1]]; }
    const r = [u[1], -u[0]], on = (v) => pts.map((p) => p[0] * v[0] + p[1] * v[1]), side = on(r), away = on(u);
    const mid = (Math.min(...side) + Math.max(...side)) / 2, front = Math.min(...away), d = Math.max(deep, Math.min(1000, Math.max(...away) - front));
    return { x: r[0] * mid + u[0] * (front + d / 2), y: r[1] * mid + u[1] * (front + d / 2), turn: Math.atan2(r[1], r[0]), w: Math.max(lo, Math.min(hi, Math.max(...side) - Math.min(...side))), d };
  }

  const joined = (p, q, far) => Math.hypot(p[0] - q[0], p[1] - q[1]) < 90 + far * 0.07;
  /** One room, standing in the world at room.at, its lidar's slice `slice` above the floor. */
  function build(rooms, slice, picked, taken = []) {
    const solid = new Mesh(), floor = new Mesh(), shade = new Mesh(), walls = new Mesh(), spots = [];
    for (const room of rooms) {
      const at = room.at || { x: 0, y: 0, turn: 0 }, c = Math.cos(at.turn * RAD), s = Math.sin(at.turn * RAD);     // turn: clockwise, as the lidar counts
      const W = ([x, y]) => [x * c + y * s + at.x, y * c - x * s + at.y], eye = [at.x, at.y];
      const edge = room.mm.map((mm, i) => W([Math.sin((i + 0.5) * RAD) * mm, Math.cos((i + 0.5) * RAD) * mm]));
      edge.forEach((p, i) => {
        const q = edge[(i + 1) % 360], far = Math.min(room.mm[i], room.mm[(i + 1) % 360]);
        if (!far) return;
        for (const v of [eye, p, q]) floor.p(v[0], v[1], 0, [0, 0, 1], GREEN, 1, FLOOR);
        if (far > 900 && joined(p, q, far)) walls.quad([...p, 0], [...q, 0], [...q, 420], [...p, 420], [0, 0, 1], GREEN, [0.3, 0.3, 0, 0], WALL);
      });
      for (const [x1, y1, x2, y2] of room.walls) {
        const p = W([x1, y1]), q = W([x2, y2]);
        if (Math.hypot(x2 - x1, y2 - y1) < 500) continue;
        walls.quad([...p, 0], [...q, 0], [...q, 2300], [...p, 2300], [0, 0, 1], GREEN, [0.5, 0.5, 0.08, 0.08], WALL);
      }
      for (const t of room.things) {
        if (!t.here || t.part) continue;
        const name = t.name || t.guess || "", on = t.id === picked, mark = (x, y, z) => spots.push({ id: t.id, x, y, z, t });
        const tint = (m, from) => { if (on) for (let i = from; i < m.v.length; i += 11) for (const k of [6, 7, 8]) m.v[i + k] = Math.min(1, m.v[i + k] * 0.6 + [0.35, 0.5, 0.3][k - 6]); };
        const from = solid.v.length;
        if (t.line && (t.kind === "door" || t.kind === "window")) {
          const p = W(t.line.slice(0, 2)), q = W(t.line.slice(2)), w = Math.hypot(q[0] - p[0], q[1] - p[1]), x = (p[0] + q[0]) / 2, y = (p[1] + q[1]) / 2;
          let turn = Math.atan2(q[1] - p[1], q[0] - p[0]);
          if (-Math.sin(turn) * (x - eye[0]) + Math.cos(turn) * (y - eye[1]) < 0) turn += Math.PI;            // its front to the lidar
          solid.put(x, y, turn);
          const [lo, hi] = t.kind === "door" ? [0, 2030] : [850, 1950];
          for (const k of [-1, 1]) solid.box(k * (w / 2 + 35), 0, 70, 120, lo, hi + 70, WOOD);
          solid.box(0, 0, w, 120, hi, hi + 70, WOOD);
          if (t.kind === "window") { solid.box(0, 0, w, 120, lo - 70, lo, WOOD); walls.put(x, y, turn).quad([-w / 2, 0, lo], [w / 2, 0, lo], [w / 2, 0, hi], [-w / 2, 0, hi], [0, -1, 0], GLASS, [0.55, 0.55, 0.3, 0.3], GLOW); walls.put(0, 0, 0); }
          else if (t.state === "open") {                                // the door itself where the lidar has it, else swung in on its left
            const leaf = room.things.filter((o) => o.part === t.id).flatMap((o) => o.pts).map(W), off = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
            let hinge = [x - Math.cos(turn) * w / 2, y - Math.sin(turn) * w / 2], a = turn - 1.35;
            if (leaf.length) {
              hinge = Math.min(...leaf.map((l) => off(l, p))) < Math.min(...leaf.map((l) => off(l, q))) ? p : q;
              const end = leaf.reduce((m, l) => off(l, hinge) > off(m, hinge) ? l : m); a = Math.atan2(end[1] - hinge[1], end[0] - hinge[0]);
            }
            solid.put(hinge[0] + Math.cos(a) * w / 2, hinge[1] + Math.sin(a) * w / 2, a); solid.box(0, 0, w, 45, 10, 2020, WOOD);
          }
          else SHAPES[SHAPES.length - 1][5](solid, w, 45, 2020);
          mark(x, y, hi + 120); tint(solid, from); continue;
        }
        const pts = [t, ...room.things.filter((o) => o.part === t.id)].flatMap((o) => o.pts).map(W);
        if (!pts.length) continue;
        if (taken.includes(t.id)) mark(...W([t.x, t.y]), slice);          // somebody's sitting in it: drawn with them
        else if (name && t.kind !== "wall" && !t.person) {
          const shape = shapeOf(name), at3 = standing(pts, eye, shape), h = shape[4];
          shape[5](solid.put(at3.x, at3.y, at3.turn), at3.w, at3.d, h);
          shade.put(at3.x, at3.y, at3.turn).flat(0, 0, at3.w * 0.75, at3.d * 0.85, 6, [0, 0, 0], 0.6, 0);
          mark(at3.x, at3.y, (shape[6] || h) + 60);
        } else if (!t.person) {                                       // its near side, where it was measured, and a thread down to the floor
          const col = t.kind === "wall" ? GREEN : t.moving ? WARM : COOL;
          const order = pts.slice().sort((p, q) => Math.atan2((p[0] - eye[0]) * (t.y || 1) - (p[1] - eye[1]) * t.x, (p[0] - eye[0]) * t.x + (p[1] - eye[1]) * t.y) - Math.atan2((q[0] - eye[0]) * (t.y || 1) - (q[1] - eye[1]) * t.x, (q[0] - eye[0]) * t.x + (q[1] - eye[1]) * t.y));
          for (let i = 1; i < order.length; i++) {
            const p = order[i - 1], q = order[i];
            if (Math.hypot(p[0] - q[0], p[1] - q[1]) > 300) continue;
            walls.quad([...p, slice - 130], [...q, slice - 130], [...q, slice + 130], [...p, slice + 130], [0, 0, 1], col, on ? [1, 1, 1, 1] : [0.55, 0.55, 0.8, 0.8], GLOW);
            walls.quad([...p, 0], [...q, 0], [...q, slice - 130], [...p, slice - 130], [0, 0, 1], col, [0.16, 0.16, 0.03, 0.03], GLOW);
          }
          const [x, y] = W([t.x, t.y]); mark(x, y, slice + 170);
        }
        tint(solid, from);
      }
    }
    return { solid, floor, shade, walls, spots };
  }

  /** What changes every moment: the device, the people, and the slice it sees right now. */
  function living(robot, scan, people, slice, sees, t, felt) {
    const solid = new Mesh(), glow = new Mesh(), turn = -robot.turn * RAD, c = Math.cos(turn), s = Math.sin(turn);
    const W = (x, y) => [x * c - y * s + robot.x, x * s + y * c + robot.y];
    solid.put(robot.x, robot.y, turn);
    solid.box(0, 0, 220, 150, slice - 330, slice - 70, PALE); solid.box(0, 77, 180, 6, slice - 300, slice - 100, GREEN); solid.round(0, 0, 65, 65, slice - 70, slice + 50, INK, 16);   // drawn about twice its size, its face to the front
    glow.put(robot.x, robot.y, turn).ring(0, 0, 190, 14, 8, GREEN, 0.7);
    if (felt) { const k = t % 2200 / 2200; glow.ring(robot.x, robot.y, felt * (0.97 + 0.06 * k), 18, 12, COOL, 0.8 * (1 - k)); }        // someone this far away, no telling which way
    if (sees) {                                                       // what the camera takes in
      const a0 = (sees.yaw - sees.fov / 2) * RAD, step = sees.fov * RAD / 20;
      for (let i = 0; i < 20; i++) {
        const q = (k, r) => [Math.sin(a0 + k * step) * r, Math.cos(a0 + k * step) * r, 7];
        glow.p(0, 0, 7, [0, 0, 1], COOL, 0.16, GLOW); glow.p(...q(i, 3200), [0, 0, 1], COOL, 0, GLOW); glow.p(...q(i + 1, 3200), [0, 0, 1], COOL, 0, GLOW);
      }
    }
    for (const p of people) {
      const [x, y] = W(p.x, p.y), col = p.moving ? WARM : COOL;
      if (p.seat) {                                                   // in it, facing the device: which way they really face isn't known
        const seat = shapeOf(p.seat), far = Math.hypot(x - robot.x, y - robot.y) || 1, soft = /bed|sofa|couch/i.test(p.seat);
        seat[5](solid.put(x, y, Math.atan2(-(x - robot.x) / far, (y - robot.y) / far)), Math.min(seat[2], seat[1] * 1.15), seat[3], seat[4]);
        const up = soft ? 430 : 500;
        solid.round(0, 30, 165, 200, up, up + 480, col, 16); solid.round(0, 30, 200, 85, up + 480, up + 620, col, 16); solid.ball(0, 20, up + 770, 125, col, 14);
        for (const k of [-1, 1]) { solid.box(k * 95, -190, 130, 400, up, up + 130, col); solid.box(k * 95, -350, 115, 120, 50, up, col); }
      } else { solid.put(x, y, 0); solid.round(0, 0, 150, 210, 60, 1150, col, 16); solid.round(0, 0, 210, 90, 1150, 1330, col, 16); solid.ball(0, 0, 1490, 125, col, 14); }
      glow.put(0, 0, 0).flat(x, y, 480, 480, 9, col, 0.5, 0);
      if (p.moving) { const k = t % 1400 / 1400; glow.ring(x, y, 220 + 480 * k, 16, 10, col, 1 - k); }
      (p.trail || []).forEach((q, i, all) => { if (i) { const [a, b] = [W(...all[i - 1]), W(...q)], al = 0.6 * i / all.length, dx = b[0] - a[0], dy = b[1] - a[1], n = Math.hypot(dx, dy) || 1, ox = -dy / n * 22, oy = dx / n * 22;
        if (n < 900) glow.quad([a[0] - ox, a[1] - oy, 11], [b[0] - ox, b[1] - oy, 11], [b[0] + ox, b[1] + oy, 11], [a[0] + ox, a[1] + oy, 11], [0, 0, 1], col, [al, al, al, al], GLOW); } });
    }
    const dots = new Mesh(), sweep = t / 2600 % 1 * 360;
    scan.forEach((mm, i) => { if (mm) { const [x, y] = W(Math.sin((i + 0.5) * RAD) * mm, Math.cos((i + 0.5) * RAD) * mm); dots.p(x, y, slice, [0, 0, 1], INK, 0.45 + 0.55 * Math.max(0, 1 - ((sweep - i + 360) % 360) / 90), GLOW); } });
    return { solid, glow, dots };
  }

  // ---- drawing ---------------------------------------------------------------------------------------------------------
  const VS = `attribute vec3 p; attribute vec3 n; attribute vec4 c; attribute float k;
    uniform vec4 turn; uniform vec3 mid; uniform vec4 lens; uniform float dot; varying vec4 col; varying vec3 at; varying float kind, back, lit;
    void main() {
      vec3 q = p - mid; float a = q.x * turn.x + q.y * turn.y, b = q.y * turn.x - q.x * turn.y, w;
      back = b * turn.z - q.z * turn.w; w = lens.z + back;
      float m = n.y * turn.x - n.x * turn.y; vec3 e = normalize(vec3(n.x * turn.x + n.y * turn.y, m * turn.w + n.z * turn.z, -(m * turn.z - n.z * turn.w)) + 1e-5);
      lit = 0.42 + 0.5 * max(0., dot(e, normalize(vec3(-.45, .75, .6)))) + 0.16 * max(0., dot(e, normalize(vec3(.8, .1, .5))));
      col = c; at = p; kind = k;
      float lo = lens.z * .15, hi = lens.z * 4.;
      gl_Position = vec4(a * lens.x, (b * turn.w + q.z * turn.z) * lens.y + lens.w * w, ((hi + lo) * w - 2. * hi * lo) / (hi - lo), w);
      gl_PointSize = dot;
    }`.replace("uniform float dot", "uniform float dotSize").replace("gl_PointSize = dot", "gl_PointSize = dotSize");
  const FS = `precision highp float; varying vec4 col; varying vec3 at; varying float kind, back, lit; uniform float reach; uniform vec3 mid; uniform float mm; uniform float points;
    float line(float v, float every) { float d = abs(fract(v / every + .5) - .5) * every; return 1. - smoothstep(mm * .6, mm * 1.6, d); }
    void main() {
      vec4 o = col; float far = length(at.xy - mid.xy), fade = 1. - smoothstep(reach * .95, reach * 1.9, far);
      if (points > .5) { float d = length(gl_PointCoord - .5); if (d > .5) discard; o.a *= 1. - smoothstep(.2, .5, d); }
      if (kind < .5) o.rgb *= lit;
      else if (kind < 1.5) { float g = max(line(at.x, 1000.), line(at.y, 1000.)), f = max(line(at.x, 250.), line(at.y, 250.)); o = vec4(mix(vec3(.035, .075, .06), col.rgb, .34 * g + .07 * f), .96); }
      else if (kind > 2.5) o.a *= mix(.22, 1., smoothstep(-reach * .5, reach * .35, back));
      o.a *= mix(.25, 1., fade); gl_FragColor = vec4(o.rgb * o.a, o.a);
    }`;

  class Room3D {
    constructor() {
      this.cv = document.createElement("canvas");
      const g = this.g = this.cv.getContext("webgl", { antialias: true, alpha: true });
      if (!g) return;
      this.cv.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.g = null; });
      const pr = this.pr = g.createProgram();
      for (const [kind, text] of [[g.VERTEX_SHADER, VS], [g.FRAGMENT_SHADER, FS]]) {
        const s = g.createShader(kind); g.shaderSource(s, text); g.compileShader(s);
        if (!g.getShaderParameter(s, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(s));
        g.attachShader(pr, s);
      }
      ["p", "n", "c", "k"].forEach((a, i) => g.bindAttribLocation(pr, i, a));
      g.linkProgram(pr); g.useProgram(pr);
      this.u = Object.fromEntries(["turn", "mid", "lens", "dotSize", "reach", "mm", "points"].map((n) => [n, g.getUniformLocation(pr, n)]));
      this.still = { buf: g.createBuffer(), parts: {} }; this.live = { buf: g.createBuffer(), parts: {} };
      for (let i = 0; i < 4; i++) g.enableVertexAttribArray(i);
    }
    load(to, meshes) {
      const g = this.g, all = []; let at = 0; to.parts = {};
      for (const [k, m] of Object.entries(meshes)) { to.parts[k] = [at, m.v.length / 11]; at += m.v.length / 11; all.push(m.v); }
      const f = new Float32Array(at * 11); at = 0;
      for (const v of all) { f.set(v, at); at += v.length; }
      g.bindBuffer(g.ARRAY_BUFFER, to.buf); g.bufferData(g.ARRAY_BUFFER, f, g.DYNAMIC_DRAW);
    }
    /** The rooms, when they've changed. */
    set(rooms, slice, picked, taken) { const { spots, ...m } = build(rooms, slice, picked, taken); this.spots = spots; this.load(this.still, m); }
    /** A picture w x h (in screen dots), and where a point of the world is in it. cam: {turn, tilt (degrees), mid [x, y], reach (mm)}. */
    draw(w, h, cam, now) {
      const g = this.g, T = cam.turn * RAD, P = cam.tilt * RAD, D = cam.reach * 4.5, k = Math.min(w / 2, h / 2 / Math.max(0.7, Math.sin(P) + 0.1)) / cam.reach / 1.06, low = -0.3 * Math.cos(P);
      if (this.cv.width !== w || this.cv.height !== h) { this.cv.width = w; this.cv.height = h; }
      this.load(this.live, now);
      g.viewport(0, 0, w, h); g.clearColor(0, 0, 0, 0); g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT);
      g.enable(g.DEPTH_TEST); g.enable(g.BLEND); g.blendFunc(g.ONE, g.ONE_MINUS_SRC_ALPHA);
      const u = this.u;
      g.uniform4f(u.turn, Math.cos(T), Math.sin(T), Math.cos(P), Math.sin(P)); g.uniform3f(u.mid, ...cam.mid, 0); g.uniform4f(u.lens, 2 * k * D / w, 2 * k * D / h, D, low);
      g.uniform1f(u.reach, cam.reach); g.uniform1f(u.mm, 1 / k); g.uniform1f(u.dotSize, Math.max(4, w / 150));
      const go = (from, part, write, how = g.TRIANGLES) => {
        const [at, n] = from.parts[part] || [0, 0];
        if (!n) return;
        g.bindBuffer(g.ARRAY_BUFFER, from.buf);
        [[3, 0], [3, 3], [4, 6], [1, 10]].forEach(([size, off], i) => g.vertexAttribPointer(i, size, g.FLOAT, false, 44, off * 4));
        g.depthMask(write); g.uniform1f(u.points, how === g.POINTS ? 1 : 0); g.drawArrays(how, at, n);
      };
      go(this.still, "solid", true); go(this.live, "solid", true); go(this.still, "floor", false); go(this.still, "shade", false);
      go(this.live, "glow", false); go(this.still, "walls", false); go(this.live, "dots", false, g.POINTS);
      g.depthMask(true);
      const ct = Math.cos(T), st = Math.sin(T), cp = Math.cos(P), sp = Math.sin(P);
      return (x, y, z = 0) => { x -= cam.mid[0]; y -= cam.mid[1]; const b = y * ct - x * st, f = D / (D + b * cp - z * sp); return [w / 2 + (x * ct + y * st) * k * f, h / 2 * (1 - low) - (b * sp + z * cp) * k * f]; };
    }
  }
  globalThis.Room3D = Object.assign(Room3D, { build, living, standing, shapeOf });
})();
