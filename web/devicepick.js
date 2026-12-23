// Picking a Facet: an address box, a Find button (the desktop app looks on the network; a browser
// page can't, so it asks for the address) and the list of every Facet used from this app, the ones
// Find just saw first. The Devices page and Studio's Send to device both use it.
import { deviceAddress, setDeviceAddress, knownDevices, rememberDevice, forgetDevice, deviceLabel } from "./device.js";

// addr, list, scan: the address input, the list's element and the Find button. say(text, err):
// where it reports. onPick(address): a Facet was picked (or typed). canFind: Find is offered.
export function devicePicker({ addr, list, scan, say, onPick, canFind }) {
  let finding = null, lastFound = [];
  addr.value = deviceAddress();
  scan.hidden = !canFind;

  function show() {
    const cur = addr.value.trim();
    const seen = new Map(lastFound.map((d) => [d.address, d]));
    const all = [...lastFound, ...knownDevices().filter((d) => !seen.has(d.address))];
    list.replaceChildren(...all.map((d) => {
      const row = document.createElement("div");
      row.className = "dev-item";
      const b = document.createElement("button");
      b.type = "button"; b.className = "btn"; b.classList.toggle("on", d.address === cur);
      const label = deviceLabel(d);
      b.append(label === d.address ? `Facet at ${d.address}` : label);
      const small = document.createElement("small");
      const n = d.info?.personas?.length;
      small.textContent = [label === d.address ? "" : d.address,
        n === undefined ? (seen.has(d.address) ? "" : "saved") : `${n} persona${n === 1 ? "" : "s"}${d.info?.sent_pack ? "" : ", built-in pack"}`]
        .filter(Boolean).join(" · ");
      b.append(small);
      b.onclick = () => pick(d.address);
      row.append(b);
      if (!seen.has(d.address)) {
        const x = document.createElement("button");
        x.type = "button"; x.className = "btn"; x.textContent = "Forget"; x.title = "Take it off this list (the Facet keeps everything)";
        x.onclick = () => {
          forgetDevice(d.address);
          if (addr.value.trim() === d.address) { addr.value = ""; onPick(""); }
          show();
        };
        row.append(x);
      }
      return row;
    }));
  }
  function pick(address) {
    addr.value = address; setDeviceAddress(address);
    show(); onPick(address);
  }
  // autoPick: pick what it finds (the one picked before, else the first); false just lists them.
  function find(autoPick = true) {
    if (finding) return finding;
    scan.disabled = true;
    say("Looking for your Facet on the Wi-Fi…");
    finding = window.__TAURI__.core.invoke("scan_devices").then((all) => {
      const found = all.filter((d) => (d.info?.device || "facet") === "facet");   // EyeBots and SenseBots have their own tabs
      lastFound = found;
      for (const d of found) rememberDevice(d.address, d.info?.name || "");
      if (!found.length) {
        show();
        say("No Facet answered. Check it shows its face (not \"no Wi-Fi\") and is on the same network, or type its address.", true);
        return;
      }
      const known = found.find((d) => d.address === addr.value.trim());
      if (autoPick) pick((known || found[0]).address); else show();
      const names = found.map(deviceLabel);
      const twins = names.filter((n, i) => names.indexOf(n) !== i).length;
      say(found.length === 1 ? `Found ${deviceLabel(found[0]) === found[0].address ? "your Facet" : deviceLabel(found[0])}.`
        : `Found ${found.length} Facets: pick one.${twins ? " Some share a name: give each its own (Rename)." : ""}`);
    }).catch((e) => say(`Couldn't look for devices: ${e.message || e}`, true))
      .finally(() => { finding = null; scan.disabled = false; });
    return finding;
  }
  // A renamed Facet can move (facet.local -> kitchen.local): the list follows it.
  function renamed(from, r) {
    lastFound = lastFound.map((d) => d.address === from ? { ...d, address: r.address, info: { ...d.info, name: r.name, host: r.host } } : d);
    if (r.address !== from) { addr.value = r.address; setDeviceAddress(r.address); }
    show();
  }
  addr.addEventListener("change", () => { setDeviceAddress(addr.value); show(); onPick(addr.value.trim()); });
  scan.onclick = find;
  // Nothing picked (This computer, on the Devices page): no Facet shows as picked.
  function clear() { list.querySelectorAll("button.on").forEach((b) => b.classList.remove("on")); }
  return { show, pick, find, renamed, clear, get finding() { return finding; } };
}
