import test from "node:test";
import assert from "node:assert/strict";

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const { knownDevices, rememberDevice, forgetDevice, deviceLabel, deviceRename, setDeviceAddress, deviceAddress } =
  await import("../web/device.js");

test("devices: the one address from before names becomes the list's first entry", () => {
  store.clear();
  setDeviceAddress("192.168.1.129");
  assert.deepEqual(knownDevices(), [{ address: "192.168.1.129", name: "" }]);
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
  assert.equal((await deviceRename("192.168.1.129", "Kitchen")).address, "192.168.1.129");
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
