import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWifiFile } from "../web/device.js";

test("a networks file: the documented shape, or a bare list", () => {
  const f = { networks: [{ ssid: "Home", password: "hunter2hunter2" }, { ssid: "Cabin WiFi", password: "" }, { ssid: "Cafe" }] };
  assert.deepEqual(parseWifiFile(JSON.stringify(f)), [
    { ssid: "Home", password: "hunter2hunter2" }, { ssid: "Cabin WiFi", password: "" }, { ssid: "Cafe", password: "" }]);
  assert.equal(parseWifiFile(JSON.stringify(f.networks)).length, 3);
  assert.equal(parseWifiFile(JSON.stringify([{ ssid: "Hex", password: "a".repeat(64) }]))[0].ssid, "Hex");
});

test("a networks file: says what's wrong", () => {
  assert.throws(() => parseWifiFile("ssid=Home"), /isn't JSON/);
  assert.throws(() => parseWifiFile('{"networks": []}'), /No networks/);
  assert.throws(() => parseWifiFile('{"networks": [{"password": "x"}]}'), /Network 1: the ssid/);
  assert.throws(() => parseWifiFile(JSON.stringify([{ ssid: "x".repeat(33), password: "" }])), /1–32/);
  assert.throws(() => parseWifiFile(JSON.stringify([{ ssid: "Home", password: "short" }])), /Home: a Wi-Fi password is 8–63/);
  assert.throws(() => parseWifiFile(JSON.stringify([{ ssid: "Home", password: 12345678 }])), /must be text/);
});
