import { test } from "node:test";
import assert from "node:assert/strict";
import "../pifacet/models/room3d.js";
const { build, living, standing, shapeOf } = globalThis.Room3D;

const thing = (o) => ({ id: 1, name: "", guess: "", here: true, part: 0, kind: "", x: 0, y: 2000, w: 400, votes: 0, pts: [[-200, 2000], [0, 2000], [200, 2000]], ...o });
const room = (things, at) => ({ at, mm: Array(360).fill(3000), walls: [[-1000, 3000, 1000, 3000]], things });
const middle = (v) => { const n = v.length / 11, s = [0, 0]; for (let i = 0; i < v.length; i += 11) { s[0] += v[i]; s[1] += v[i + 1]; } return s.map((x) => x / n); };

test("a name gives a thing its shape; without one only what was measured is drawn", () => {
  const named = build([room([thing({ guess: "office chair" })])], 900), bare = build([room([thing({})])], 900);
  assert.ok(named.solid.v.length > 1000 && bare.solid.v.length === 0);
  assert.ok(named.solid.v.every(Number.isFinite) && bare.walls.v.every(Number.isFinite));
  assert.equal(build([room([thing({ person: true })])], 900).solid.v.length, 0);      // the radar draws people
  for (const n of ["drum kit", "drum", "guitar", "door", "3d printer", "something odd", "bookcase", "plant"]) assert.ok(build([room([thing({ name: n })])], 900).solid.v.every(Number.isFinite), n);
  assert.notEqual(shapeOf("keyboard"), shapeOf("cardboard box"));
});

test("it stands behind its near side, and no narrower than such a thing is", () => {
  const s = standing([[-100, 2000], [0, 2000], [100, 2000]], [0, 0], shapeOf("mini fridge"));
  assert.equal(s.w, 450); assert.ok(Math.abs(s.y - 2260) < 1 && Math.abs(s.x) < 1, JSON.stringify(s));
});

test("rooms and the device have their own place in the world", () => {
  const here = middle(build([room([thing({ name: "box" })])], 900).solid.v), there = middle(build([room([thing({ name: "box" })], { x: 5000, y: 0, turn: 90 })], 900).solid.v);
  assert.ok(Math.abs(here[0]) < 60 && here[1] > 2000);
  assert.ok(there[0] > 7000 && Math.abs(there[1]) < 60, String(there));                 // turned right: what was ahead is to the right
  const scan = Array(360).fill(0); scan[0] = 1000;
  const dot = living({ x: 5000, y: 0, turn: 90 }, scan, [{ x: 0, y: 1000, moving: true, trail: [[0, 900], [0, 1000]] }], 900, { yaw: 0, fov: 100 }, 0).dots.v;
  assert.ok(Math.abs(dot[0] - 6000) < 5 && Math.abs(dot[1]) < 30, String(dot.slice(0, 3)));
});

test("somebody in a chair is drawn with it, and the chair isn't drawn twice", () => {
  const r = [room([thing({ name: "chair" })])], up = (v) => Math.max(...v.filter((_, i) => i % 11 === 2));
  assert.equal(build(r, 900, null, [1]).solid.v.length, 0); assert.equal(build(r, 900, null, [1]).spots.length, 1);
  const at = { x: 0, y: 0, turn: 0 }, sits = living(at, [], [{ x: 0, y: 1500, seat: "office chair" }], 900, null, 0).solid.v, stands = living(at, [], [{ x: 0, y: 1500 }], 900, null, 0).solid.v;
  assert.ok(sits.every(Number.isFinite) && up(sits) < up(stands) - 150);
});
