import { test } from "node:test";
import assert from "node:assert/strict";
import { placeFrom, placeOf, namedLately, fixLocation, lookUpPlace, placeFromTools } from "../web/place.js";

test("a lookup's answer as a place", () => {
  assert.equal(placeFrom({ city: "Decatur", region: "Illinois" }), "Decatur, Illinois");
  assert.equal(placeFrom({ city: "Singapore", region: "Singapore" }), "Singapore");
  assert.equal(placeFrom({ region: "Illinois" }), "");
  assert.equal(placeFrom(null), "");
});

test("set by hand wins over the lookup, which is only roughly there", () => {
  assert.deepEqual(placeOf({ home: "Springfield, IL" }, { place: "Decatur, Illinois" }), { place: "Springfield, IL", approx: false });
  assert.deepEqual(placeOf({}, { place: "Decatur, Illinois" }), { place: "Decatur, Illinois", approx: true });
  assert.deepEqual(placeOf({}, null), { place: "", approx: false });
  assert.deepEqual(placeOf({}, { place: "Decatur, IL", gps: true }), { place: "Decatur, IL", approx: false });
});

test("a place the user didn't name becomes where the Facet is", () => {
  const here = "Springfield, IL";
  assert.deepEqual(fixLocation({ location: "New York, NY" }, here, ["What's the weather like today?"]), { location: here });
  assert.deepEqual(fixLocation({ location: "wherever you are", days: 2 }, here, ["Will it rain?"]), { location: here, days: 2 });
  // named, now or a moment ago: kept
  assert.deepEqual(fixLocation({ location: "Paris" }, here, ["What's the weather in Paris?"]), { location: "Paris" });
  assert.deepEqual(fixLocation({ location: "Paris, France" }, here, ["How about Paris?", "And tomorrow?"]), { location: "Paris, France" });
  assert.deepEqual(fixLocation({ location: "08349" }, here, ["weather for 08349"]), { location: "08349" });
  // nowhere known, or no location at all: as it was
  assert.deepEqual(fixLocation({ location: "New York" }, "", ["weather?"]), { location: "New York" });
  assert.deepEqual(fixLocation({ query: "news" }, here, ["news?"]), { query: "news" });
  assert.ok(!namedLately("your current location", ["what's your current location?"]));
});

test("the lookup tries the next service when one fails", async () => {
  const seen = [];
  const get = async (url) => {
    seen.push(url);
    if (seen.length === 1) throw new Error("down");
    return { ok: true, json: async () => ({ city: "Decatur", region: "Illinois" }) };
  };
  assert.equal(await lookUpPlace(get), "Decatur, Illinois");
  assert.equal(seen.length, 2);
  assert.equal(await lookUpPlace(async () => ({ ok: false })), "");
});

test("the house's GPS comes through the tool server's /place", async () => {
  const seen = [];
  const get = async (url) => { seen.push(url); return { ok: true, json: async () => ({ place: "Decatur, IL", from: "piFacet camera" }) }; };
  assert.equal(await placeFromTools("http://tools.local:8282/", get), "Decatur, IL");
  assert.deepEqual(seen, ["http://tools.local:8282/place"]);
  assert.equal(await placeFromTools("http://tools.local:8282", async () => ({ ok: true, json: async () => ({}) })), "");
  assert.equal(await placeFromTools("", get), "");
});
