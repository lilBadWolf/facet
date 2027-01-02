import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

// The dashboards are single files no build step reads: one slip in a script and the whole page is blank.
test("the dashboards' scripts can be read", () => {
  for (const page of ["pifacet/models/pisensors.html", "pifacet/models/pistats.html", "firmware-sensebot/main/dashboard.html", "firmware-eyebot/main/dashboard.html"]) {
    const scripts = [...fs.readFileSync(new URL(`../${page}`, import.meta.url), "utf8").matchAll(/<script(?![^>]*(?:src=|type="module"))[^>]*>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length, page);
    for (const [, code] of scripts) assert.doesNotThrow(() => new vm.Script(code, { filename: page }), page);
  }
});
