import test from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const { knownDevices, rememberDevice, forgetDevice, deviceLabel, deviceRename, setDeviceAddress, deviceAddress,
  pinFor, rememberPin, validPin, devicePin } = await import("../web/device.js");

test("devices: the one address from before names becomes the list's first entry", () => {
  store.clear();
  setDeviceAddress("192.168.1.40");
  assert.deepEqual(knownDevices(), [{ address: "192.168.1.40", name: "" }]);
});

test("devices: remembered newest first, renamed in place, moved, forgotten", () => {
  store.clear();
  rememberDevice("192.168.1.10", "Kitchen");
  rememberDevice("192.168.1.11", "");
  rememberDevice("192.168.1.10", "Den");
  assert.deepEqual(knownDevices().map((d) => [d.address, d.name]), [["192.168.1.10", "Den"], ["192.168.1.11", ""]]);
  rememberDevice("kitchen-facet.local", "Kitchen", "192.168.1.11");     // a rename that moved it
  assert.deepEqual(knownDevices().map((d) => d.address), ["kitchen-facet.local", "192.168.1.10"]);
  setDeviceAddress("192.168.1.10");
  forgetDevice("192.168.1.10");
  assert.equal(deviceAddress(), "");
  assert.deepEqual(knownDevices().map((d) => d.address), ["kitchen-facet.local"]);
  store.set("facet.devices", "not json");
  assert.deepEqual(knownDevices(), []);
});

test("devices: labelled by name, else address", () => {
  assert.equal(deviceLabel({ address: "1.2.3.4", name: "Den" }), "Den");
  assert.equal(deviceLabel({ address: "1.2.3.4", info: { name: "Kitchen" } }), "Kitchen");
  assert.equal(deviceLabel({ address: "1.2.3.4" }), "1.2.3.4");
});

test("rename: a device found by host name moves to its new one; an IP stays", async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push([url, init.body]);
    return { ok: true, json: async () => ({ name: "Kitchen", host: "kitchen-facet" }) };
  };
  assert.equal((await deviceRename("facet.local", "Kitchen")).address, "kitchen-facet.local");
  assert.equal((await deviceRename("http://facet.local:80/", "Kitchen")).address, "kitchen-facet.local:80");
  assert.equal((await deviceRename("192.168.1.40", "Kitchen")).address, "192.168.1.40");
  assert.deepEqual(sent[0], ["http://facet.local/api/name", '{"name":"Kitchen"}']);
});

test("firmware versions: compared as release numbers; local builds can't be compared", async () => {
  const { compareVersions } = await import("../web/device.js");
  assert.equal(compareVersions("0.1.2", "0.1.3"), -1);
  assert.equal(compareVersions("0.1.10", "0.1.9"), 1);
  assert.equal(compareVersions("v0.2.0", "0.2.0"), 0);
  assert.equal(compareVersions("1", "0.1.3"), null);
  assert.equal(compareVersions("0.1.3", ""), null);
  assert.equal(compareVersions(undefined, "0.1.3"), null);
});

test("PIN: 4 to 8 digits, or none", () => {
  for (const ok of ["", "1234", "00000000"]) assert.equal(validPin(ok), true, ok);
  for (const bad of ["123", "123456789", "12a4", " 1234", "12 34"]) assert.equal(validPin(bad), false, bad);
});

test("PIN: kept by host, the same however the address is written, gone when forgotten", () => {
  store.clear();
  rememberDevice("192.168.1.10", "Den");
  rememberPin("192.168.1.10", "4321");
  assert.equal(pinFor("http://192.168.1.10/"), "4321");
  assert.equal(pinFor("http://192.168.1.10/api/device"), "4321");
  assert.equal(pinFor("192.168.1.11"), "");
  forgetDevice("192.168.1.10");
  assert.equal(pinFor("192.168.1.10"), "");
});

test("PIN: every call to a device carries it, and a 401 says a PIN is needed", async () => {
  store.clear();
  rememberPin("10.0.0.5", "2468");
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push([url, init.headers?.["X-Facet-Pin"]]);
    return url.includes("10.0.0.5")
      ? { ok: true, status: 200, json: async () => ({ pin: true }) }
      : { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({ error: "this Facet has a PIN" }) };
  };
  await devicePin("10.0.0.5", "1357");
  assert.deepEqual(seen[0], ["http://10.0.0.5/api/pin", "2468"]);   // the old one opens the door
  assert.equal(pinFor("10.0.0.5"), "1357");                          // the new one is kept
  await assert.rejects(devicePin("10.0.0.6", "1111"), (e) => e.needsPin && e.status === 401);
  assert.equal(pinFor("10.0.0.6"), "");                              // not kept when refused
  await assert.rejects(devicePin("10.0.0.5", "12"), /4 to 8 digits/);
});

test("firmware: the round board gets its own build, any other the square one's", async () => {
  const { firmwareFile } = await import("../web/device.js");
  assert.equal(firmwareFile({ screen: "round" }), "facet-round-app.bin");
  assert.equal(firmwareFile({ screen: "square" }), "facet-app.bin");
  assert.equal(firmwareFile(null), "facet-app.bin");      // firmware from before it said
});
