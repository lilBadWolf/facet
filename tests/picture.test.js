import { test } from "node:test";
import assert from "node:assert/strict";
import { faceCrop, webPictureOk, findPicture, SHOW_TOOL } from "../web/picture.js";

test("a face is cut out square, with room around it, inside the picture", () => {
  // A 100x100 face in the middle of a 1000x500 picture.
  const c = faceCrop([0.45, 0.4, 0.1, 0.2], 1000, 500);
  assert.equal(c.side, 170);
  assert.equal(c.x, 415);
  assert.equal(c.y, 165);
  // At the edge: moved in, not cut off.
  const e = faceCrop([0.95, 0.0, 0.05, 0.1], 1000, 500);
  assert.ok(e.x + e.side <= 1000 && e.y >= 0);
  // Bigger than the picture: the whole height.
  assert.equal(faceCrop([0.2, 0, 0.6, 1], 1000, 500).side, 500);
});

test("only real web pictures are shown", () => {
  assert.ok(webPictureOk("https://example.com/a.jpg"));
  assert.ok(webPictureOk("http://buntubox.local:8282/faces/3.jpg"));
  assert.ok(webPictureOk("http://192.168.1.20/snap.jpg"));
  assert.ok(!webPictureOk("http://example.com/a.jpg"));
  assert.ok(!webPictureOk("javascript:alert(1)"));
  assert.ok(!webPictureOk("file:///c:/x.jpg"));
  assert.ok(!webPictureOk("not a url"));
  assert.deepEqual(SHOW_TOOL.function.parameters.properties.what.enum, ["find", "last", "unknown", "person", "web"]);
});

test("find: the best-matching article's picture, skipping drawings when there's a photo", async () => {
  let asked = "";
  const fake = async (url) => {
    asked = url;
    return { ok: true, json: async () => ({ query: { pages: {
      "2": { index: 2, title: "Mallard", thumbnail: { source: "https://upload.wikimedia.org/mallard.jpg" } },
      "1": { index: 1, title: "Duck", thumbnail: { source: "https://upload.wikimedia.org/duck.svg.png" } },
      "3": { index: 3, title: "Duck (food)" },
    } } }) };
  };
  assert.deepEqual(await findPicture("ducks", fake), { title: "Mallard", url: "https://upload.wikimedia.org/mallard.jpg" });
  assert.match(asked, /gsrsearch=ducks/);
  assert.match(asked, /origin=\*/);
  assert.equal(await findPicture("  ", fake), null);
  const none = async () => ({ ok: true, json: async () => ({}) });
  assert.equal(await findPicture("zzzz", none), null);
});
