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
  assert.deepEqual(SHOW_TOOL.function.parameters.properties.what.enum, ["find", "gif", "last", "unknown", "person", "web"]);
});

test("find: the best article's lead photo; its own photo when the lead is a logo; never a stray picture", async () => {
  const answers = (search, images = {}) => async (url) => ({ ok: true, json: async () => (/generator=images/.test(url) ? { query: { pages: images } } : { query: { pages: search } }) });
  // A photo up front: that one.
  const duck = answers({ "1": { index: 1, title: "Duck", thumbnail: { source: "https://u/duck.jpg" } } });
  assert.deepEqual(await findPicture("ducks", duck), { url: "https://u/duck.jpg", title: "Duck" });
  // The lead is a logo: a photo from the same article, the one named like it.
  const tower = answers(
    { "1": { index: 1, title: "Eiffel Tower", thumbnail: { source: "https://u/Eiffel_Tower_logo.svg/500px-x.svg.png" } },
      "2": { index: 2, title: "Gustave Eiffel", thumbnail: { source: "https://u/gustave.jpg" } } },
    { "-1": { title: "File:Paris skyline.jpg", imageinfo: [{ mime: "image/jpeg", thumburl: "https://u/skyline.jpg" }] },
      "-2": { title: "File:Tour Eiffel at night.jpg", imageinfo: [{ mime: "image/jpeg", thumburl: "https://u/tower.jpg" }] } });
  assert.deepEqual(await findPicture("Eiffel Tower", tower), { url: "https://u/tower.jpg", title: "Eiffel Tower" });
  // Nothing in the article named like it: the next article's photo, not a stray one.
  const stray = answers(
    { "1": { index: 1, title: "Dora the Explorer", thumbnail: { source: "https://u/logo.svg.png" } },
      "2": { index: 2, title: "Dora (Dora the Explorer)", thumbnail: { source: "https://u/dora.webp" } } },
    { "-1": { title: "File:Blue iPod Nano.jpg", imageinfo: [{ mime: "image/jpeg", thumburl: "https://u/ipod.jpg" }] } });
  assert.deepEqual(await findPicture("Dora the Explorer", stray), { url: "https://u/dora.webp", title: "Dora (Dora the Explorer)" });
  assert.equal(await findPicture("  ", duck), null);
  assert.equal(await findPicture("zzzz", answers({})), null);
});
