// The Devices page: every Facet and its own settings.
// - This computer: this app's sound and display (localStorage; the face page applies a change at
//   once through the storage event).
// - A board: its settings kept on the board (its /api endpoints, device.js): name and room, volume,
//   captions, listening for the answer, idle lines (on, how often, quiet hours), brightness, how a persona change looks, which GIFs it may show, its PIN, firmware, Wi-Fi
//   networks and microSD card; and Send personas, with the ones to send ticked (kept per board).
// - Both: which model server it uses, and whether it falls back to others (servers.js); a board
//   keeps its list on the board (POST /api/device {"servers": [...]}), this computer in its settings.
// Every section folds by its heading, remembered.
import { pageCards } from "./pagecards.js";
import "./keys.js";   // first: moves saved data from older key names
import { hostOf, deviceSettings, boardServers, sameServers, toolsMode, TOOLS_MODE_KEY } from "./servers.js";
import { PLACE_KEY } from "./place.js";
import { boardTools, sameTools, originOf, primaryTool } from "./toolservers.js";
import { eyebotSettings, setEyebot } from "./eyebot.js";
import { eyebotPicker } from "./eyebotpick.js";
import { loadPack, loadSettings, saveSettings } from "./store.js";
import { sharedServers } from "./share.js";
import { Brain } from "./brain.js";
import { idleConfig } from "./idle.js";
import { SMALLTALK_KEY } from "./room.js";
import { MUSIC_KEY, musicSettings } from "./music.js";
import { sendToDevice, knownDevices, setDeviceAddress, wifiList, wifiAdd, wifiForget, parseWifiFile, deviceCheck, deviceInfo, deviceFormatCard, rememberDevice,
  deviceRename, deviceLevels, compareVersions, bundledFirmware, pinFor, devicePin, unlockDevice, deviceUpdate,
  bundledFirmwareImage, validPin } from "./device.js";
import { devicePicker } from "./devicepick.js";

const $ = (id) => document.getElementById(id);
const addr = () => $("dev-addr").value.trim();
function say(text, err = false) { $("dev-msg").textContent = text; $("dev-msg").classList.toggle("err", err); }
const SECTIONS = ["sec-eyebot", "sec-servers", "sec-tools", "sec-send", "sec-name", "sec-levels", "sec-pin", "sec-fw", "sec-wifi", "sec-sd"];

const pack = await loadPack();
const settings = loadSettings(pack);                         // the same settings as the face page
const shared = await sharedServers();                       // opened via the desktop app's "Share on network"
if (shared) Object.assign(settings, shared, { order: undefined, legacy: undefined, toolOrder: undefined, toolFallback: false });
const brain = new Brain(pack, settings);                    // its servers and recorded lines, for sending

const canFind = !!window.__TAURI__?.core?.invoke && !shared;
let local = false;                                          // This computer picked, not a board
const picker = devicePicker({ addr: $("dev-addr"), list: $("dev-found"), scan: $("dev-scan"), say,
  onPick: () => { local = false; $("this-pc").classList.remove("on"); $("sec-local").hidden = $("sec-local-id").hidden = true; refresh(); }, canFind });

// Ask the picked Facet everything and show its settings; a Facet that doesn't answer shows none.
async function refresh() {
  const a = addr();
  for (const id of SECTIONS) $(id).hidden = true;
  if (local) return;
  $("dev-pin").value = "";
  $("check-out").textContent = "";
  if (!a) return;
  try {
    const info = await deviceInfo(a);
    if (info.device !== "facet" || addr() !== a) return;
    rememberDevice(a, info.name || "");
    picker.show();
    showSend(a, info);
    $("dev-name").value = info.name && info.name !== "Facet" ? info.name : "";
    $("dev-room-row").hidden = info.room === undefined;   // firmware from before rooms
    $("dev-room").value = info.room || "";
    showPlace(info.location);
    $("sec-name").hidden = false;
    if (typeof info.volume === "number") {             // firmware from before these: no sliders
      $("dev-vol").value = info.volume; $("dev-bright").value = info.brightness;
      $("dev-idle-vol-row").hidden = typeof info.idle_volume !== "number";   // firmware from before it: no slider
      if (!$("dev-idle-vol-row").hidden) { $("dev-idle-vol").value = info.idle_volume; $("dev-idle-vol-out").textContent = `${info.idle_volume}%`; }
      $("dev-bat-bright-row").hidden = typeof info.battery_brightness !== "number";   // no battery, or firmware from before it
      if (!$("dev-bat-bright-row").hidden) $("dev-bat-bright").value = info.battery_brightness;
      $("dev-bat-sleep-row").hidden = typeof info.battery_sleep !== "number";         // only the round board switches itself off
      if (!$("dev-bat-sleep-row").hidden) $("dev-bat-sleep").value = String(info.battery_sleep);
      const bat = info.battery;                        // none fitted, or firmware from before it: nothing
      $("dev-battery").hidden = !bat;
      if (bat) $("dev-battery").textContent = `Battery: ${bat.percent ?? "?"}%, ${bat.charging ? "charging" : bat.usb ? "plugged in" : "running on it"}`;
      showDeviceIdle(info.idle);
      for (const [row, box, key] of [["dev-captions-row", "dev-captions", "captions"], ["dev-followup-row", "dev-followup", "follow_up"], ["dev-smalltalk-row", "dev-smalltalk", "small_talk"], ["dev-moves-row", "dev-moves", "moves"]]) {
        $(row).hidden = typeof info[key] !== "boolean";   // firmware from before them: none
        $(box).checked = !!info[key];
      }
      showNear(info);
      $("dev-switch-row").hidden = !info.transition;   // 0.1.4 on
      if (info.transition) $("dev-switch").value = info.transition;
      $("dev-gifs-row").hidden = !info.gifs;           // 0.1.5 on
      if (info.gifs) $("dev-gifs").value = info.gifs;
      $("sec-levels").hidden = false;
    }
    showChoices(info);
    await showPin(a, info);
    await showFirmware(info);
    showCard(info);
    $("sec-wifi").hidden = false;
    refreshWifi();
  } catch (e) {
    if (addr() === a) say(`Couldn't reach the Facet at ${a}: ${e.message || e}`, true);
  }
}

// ---- name and room ----
$("dev-rename").onclick = async () => {
  const a = addr(), name = $("dev-name").value.trim();
  if (!/^[A-Za-z0-9 ._'-]{0,24}$/.test(name)) { say("A name is up to 24 letters, digits, spaces and . _ ' -", true); return; }
  $("dev-rename").disabled = true;
  try {
    const r = await deviceRename(a, name);
    rememberDevice(r.address, r.name, a);
    picker.renamed(a, r);
    say(name ? `Named it ${r.name}. On the network it's now ${r.host}.local.` : `Name cleared: it's Facet again, at ${r.host}.local.`);
  } catch (e) {
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't rename it: ${e.message || e}`, true);
  } finally { $("dev-rename").disabled = false; }
};
$("dev-name").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-rename").click(); });
$("dev-room-set").onclick = async () => {
  const room = $("dev-room").value.trim();
  $("dev-room-set").disabled = true;
  try {
    const r = await deviceLevels(addr(), { room });
    $("dev-room").value = r.room ?? room;
    say(room ? `This Facet is in the ${room} now.` : "Room cleared.");
  } catch (e) {
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't set the room: ${e.message || e}`, true);
  } finally { $("dev-room-set").disabled = false; }
};
$("dev-room").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-room-set").click(); });
// Where in the world: set here, or (blank) looked up from its internet address.
function placeHint(loc) {
  return loc?.source === "set" ? "Set here. Clear it to have it looked up from its internet address."
    : loc?.place ? `Looked up from its internet address: around ${loc.place} (often a town or two off). Set it to be exact.`
    : "Not known yet: it's looked up from its internet address once it's online.";
}
function showPlace(loc) {
  $("dev-place-row").hidden = $("dev-place-hint").hidden = !loc;   // firmware from before it
  if (!loc) return;
  $("dev-place").value = loc.source === "set" ? loc.place : "";
  $("dev-place").placeholder = loc.source === "set" || !loc.place ? "e.g. Springfield, IL" : `around ${loc.place}`;
  $("dev-place-hint").textContent = placeHint(loc);
}
$("dev-place-set").onclick = async () => {
  const a = addr(), place = $("dev-place").value.replace(/[\u0000-\u001f]/g, "").trim();
  $("dev-place-set").disabled = true;
  try {
    await deviceLevels(a, { location: place });
    say(place ? `This Facet is in ${place}.` : "Cleared: it looks up where it is from its internet address.");
    const info = await deviceInfo(a);
    if (addr() === a) showPlace(info.location);
  } catch (e) {
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't set where it is: ${e.message || e}`, true);
  } finally { $("dev-place-set").disabled = false; }
};
$("dev-place").addEventListener("keydown", (e) => { if (e.key === "Enter") $("dev-place-set").click(); });

// ---- screen and sound ----
// Sliders: sent a moment after you stop moving them, so the device writes its flash once.
const levelTimers = {};
$("dev-idle-vol").addEventListener("input", () => { $("dev-idle-vol-out").textContent = `${$("dev-idle-vol").value}%`; });
for (const [id, key, what] of [["dev-vol", "volume", "volume"], ["dev-bright", "brightness", "brightness"],
  ["dev-bat-bright", "battery_brightness", "brightness on battery"], ["dev-idle-vol", "idle_volume", "idle lines volume"]]) {
  $(id).addEventListener("input", () => {
    clearTimeout(levelTimers[key]);
    const a = addr(), value = Number($(id).value);
    levelTimers[key] = setTimeout(() => deviceLevels(a, { [key]: value })
      .catch((e) => say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change the ${what}: ${e.message || e}`, true)), 250);
  });
}
$("dev-bat-sleep").addEventListener("change", () => {
  deviceLevels(addr(), { battery_sleep: Number($("dev-bat-sleep").value) })
    .catch((e) => say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change when it switches off: ${e.message || e}`, true));
});
// Idle lines: the board's own schedule (kept on the board). Until it has one, it follows the one
// sent with the personas (this computer's), which the boxes show to start from.
function showDeviceIdle(idle) {
  $("dev-idle-row").hidden = !idle;                     // firmware from before it: none
  if (!idle) return;
  $("dev-idle").checked = idle.enabled;
  $("dev-idle-min").value = idle.min_minutes; $("dev-idle-max").value = idle.max_minutes;
  $("dev-quiet").checked = idle.quiet_hours.enabled;
  $("dev-quiet-start").value = idle.quiet_hours.start; $("dev-quiet-end").value = idle.quiet_hours.end;
  $("dev-idle-more").hidden = !idle.enabled;
  $("dev-quiet-times").hidden = !idle.quiet_hours.enabled;
  $("dev-idle-note").textContent = idle.own ? "" : "As sent with the personas. Change it here and this Facet keeps its own.";
}
async function saveDeviceIdle() {
  const lo = Math.min(240, Math.max(1, Math.round(Number($("dev-idle-min").value)) || 5));
  const hi = Math.min(240, Math.max(lo, Math.round(Number($("dev-idle-max").value)) || lo));
  const idle = { enabled: $("dev-idle").checked, min_minutes: lo, max_minutes: hi,
    quiet_hours: { enabled: $("dev-quiet").checked, start: $("dev-quiet-start").value || "22:00", end: $("dev-quiet-end").value || "08:00" } };
  showDeviceIdle({ ...idle, own: true });
  try {
    await deviceLevels(addr(), { idle });
    say(!idle.enabled ? "This Facet won't say idle lines." : `This Facet says an idle line every ${lo === hi ? lo : `${lo} to ${hi}`} minutes`
      + (idle.quiet_hours.enabled ? `, and dozes off from ${idle.quiet_hours.start} to ${idle.quiet_hours.end}.` : "."));
  } catch (e) {
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change the idle lines: ${e.message || e}`, true);
  }
}
// What one that moves around hears near it, by Bluetooth.
function showNear(info) {
  const n = info.near;
  $("dev-near").hidden = !info.moves || !n;
  if ($("dev-near").hidden) return;
  $("dev-near").textContent = !n.on ? "Bluetooth isn't on yet (it starts half a minute after a restart)."
    : n.heard?.length ? `Near it: ${n.heard.map((h) => `${h.name}${h.room ? ` (${h.room})` : ", which has no room set"}`).join(", ")}.`
    : "Nothing near it that says where it is. A SenseBot, EyeBot or piFacet with its room set does.";
}
// Captions and listening for the answer: this board's own, at once (until set, as sent with the personas).
for (const [id, key, on, off] of [["dev-captions", "captions", "This Facet shows captions.", "This Facet won't show captions."],
  ["dev-followup", "follow_up", "This Facet listens for your answer when the persona asks something.", "This Facet won't listen for an answer by itself."],
  ["dev-smalltalk", "small_talk", "This Facet makes small talk now and then.", "No more small talk from this Facet."],
  ["dev-moves", "moves", "This Facet moves around. It restarts once, to switch Bluetooth on; tell it where it is, or it finds out.", "This Facet stays in its room."]]) {
  $(id).onchange = () => {
    const v = $(id).checked;
    deviceLevels(addr(), { [key]: v }).then(() => say(v ? on : off))
      .catch((e) => { $(id).checked = !v; say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change that: ${e.message || e}`, true); });
  };
}
for (const id of ["dev-idle", "dev-idle-min", "dev-idle-max", "dev-quiet", "dev-quiet-start", "dev-quiet-end"]) $(id).onchange = saveDeviceIdle;
$("dev-switch").addEventListener("change", () => {
  deviceLevels(addr(), { transition: $("dev-switch").value })
    .catch((e) => say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change how personas change: ${e.message || e}`, true));
});
$("dev-gifs").addEventListener("change", () => {
  const v = $("dev-gifs").value;
  deviceLevels(addr(), { gifs: v })
    .then(() => say(v === "off" ? "This Facet won't show GIFs." : `This Facet shows GIFs rated ${v.toUpperCase()} and milder.`))
    .catch((e) => say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change the GIFs: ${e.message || e}`, true));
});

// ---- PIN ----
// None yet (set one), set and known here (change or remove), or set and not known here (unlock).
// Firmware from before 0.1.4 has no PIN: no section.
let pinState = "none";                  // none | known | locked
async function showPin(a, info) {
  if (typeof info.pin !== "boolean") return;
  pinState = !info.pin ? "none" : "locked";
  if (info.pin && pinFor(a)) {
    try { await unlockDevice(a, pinFor(a)); pinState = "known"; } catch { /* stale: ask again */ }
  }
  $("dev-pin-label").textContent = { none: "PIN (none: anyone on your Wi-Fi can change this Facet)",
    known: "PIN (set; type a new one to change it)", locked: "This Facet has a PIN: enter it to change anything" }[pinState];
  $("dev-pin-set").textContent = pinState === "locked" ? "Unlock" : pinState === "known" ? "Change" : "Set PIN";
  $("dev-pin-off").hidden = pinState !== "known";
  $("sec-pin").hidden = false;
}
$("dev-pin-set").onclick = async () => {
  const pin = $("dev-pin").value.trim();
  if (!pin || !validPin(pin)) { say("A PIN is 4 to 8 digits.", true); return; }
  try {
    if (pinState === "locked") { await unlockDevice(addr(), pin); say("Unlocked: this app remembers the PIN for this Facet."); }
    else { await devicePin(addr(), pin); say("PIN set. This app remembers it; other apps will ask for it."); }
    refresh();
  } catch (e) { say(`Couldn't: ${e.message || e}`, true); }
};
$("dev-pin-off").onclick = async () => {
  try { await devicePin(addr(), ""); say("PIN removed."); refresh(); }
  catch (e) { say(`Couldn't remove it: ${e.message || e}`, true); }
};

// ---- firmware and servers ----
async function showFirmware(info) {
  const el = $("dev-fw");
  el.classList.remove("old");
  $("dev-update").hidden = true;
  const have = info.firmware, latest = await bundledFirmware();
  $("sec-fw").hidden = false;
  if (!have) {
    el.textContent = `This Facet's firmware is older than 0.1.3${latest ? `; flash ${latest} from the flasher` : ""} for names, volume and brightness.`;
    el.classList.add("old");
    return;
  }
  const cmp = compareVersions(have, latest), ota = compareVersions(have, "0.1.4") !== -1;
  el.textContent = cmp !== -1 ? `Firmware ${have}.`
    : ota ? `Firmware ${have}: ${latest} is out.`
    : `Firmware ${have}: ${latest} is out. Flash it once by USB from the flasher; after that it updates over Wi-Fi.`;
  el.classList.toggle("old", cmp === -1);
  $("dev-update").hidden = !(cmp === -1 && ota);
}
$("dev-update").onclick = async () => {
  const b = $("dev-update");
  const bytes = await bundledFirmwareImage(await deviceInfo(addr()).catch(() => null));
  if (!bytes) { say("This app doesn't carry a firmware image to send.", true); return; }
  b.disabled = true;
  try {
    const r = await deviceUpdate(addr(), bytes, (step) => say(step === "sending"
      ? "Sending the firmware… (half a minute; its screen shows UPDATING)" : "It's restarting with the new firmware…"));
    say(`Updated to ${r.info?.firmware || r.version}. Everything on it stays as it was.`);
    refresh();
  } catch (e) {
    say(e.status === 404 ? "This Facet's firmware can't update over Wi-Fi yet: flash it once by USB from the flasher."
      : `The update didn't go: ${e.message || e}`, true);
  } finally { b.disabled = false; }
};
const JOB = { chat: "chat", stt: "speech-to-text", tts: "voice" };
$("dev-check").onclick = async () => {
  const out = $("check-out");
  const show = (t, err = false) => { out.textContent = t; out.classList.toggle("err", err); };
  $("dev-check").disabled = true;
  show("Asking the Facet to reach its servers…");
  try {
    const r = await deviceCheck(addr());
    const lines = (r.servers || []).map((s) => {
      const what = (s.jobs || []).map((j) => JOB[j] || j).join(", ");
      return s.error ? `✗ ${what} (${hostOf(s.url)}): ${s.error}` : `✓ ${what} (${hostOf(s.url)}), ${s.ms} ms`;
    });
    show(lines.join("\n") || "The Facet has no model servers set.", (r.servers || []).some((s) => s.error));
  } catch (e) {
    show(/^404/.test(e.message) ? "This Facet's firmware is too old to check its servers: update it from the flasher first."
      : `Couldn't reach the Facet: ${e.message || e}`, true);
  } finally { $("dev-check").disabled = false; }
};

// ---- Wi-Fi networks ----
function wifiSay(text, err = false) { $("wifi-msg").textContent = text; $("wifi-msg").classList.toggle("err", err); }
function showWifi(w) {
  $("wifi-list").replaceChildren(...(w.networks || []).map((ssid) => {
    const row = document.createElement("div");
    row.className = "wifi-net";
    const name = document.createElement("span");
    name.textContent = ssid;
    if (ssid === w.current) {
      const now = document.createElement("small");
      now.textContent = ` connected, ${w.rssi} dBm`;
      name.append(now);
    }
    const forget = document.createElement("button");
    forget.type = "button"; forget.className = "btn"; forget.textContent = "Forget";
    forget.onclick = async () => {
      if (ssid === w.current && !confirm(`Forget ${ssid}? The Facet stays on it until the connection drops, then joins another known network.`)) return;
      try { showWifi(await wifiForget(addr(), ssid)); wifiSay(`Forgot ${ssid}.`); }
      catch (e) { wifiSay(`Couldn't forget it: ${e.message || e}`, true); }
    };
    row.append(name, forget);
    return row;
  }));
  if (!w.networks?.length) wifiSay("No networks saved yet.");
}
async function refreshWifi() {
  $("wifi-list").replaceChildren();
  wifiSay("Asking the Facet…");
  try { const w = await wifiList(addr()); wifiSay(""); showWifi(w); }
  catch (e) {
    wifiSay(e.needsPin ? "Unlock this Facet with its PIN (above) to see its networks."
      : /^404/.test(e.message) ? "This Facet's firmware is too old to keep several networks: update it from the flasher first."
      : `Couldn't ask: ${e.message || e}`, true);
  }
}
async function addWifi(networks) {
  try {
    const w = await wifiAdd(addr(), networks);
    showWifi(w);
    const bad = w.errors?.length ? ` Not added: ${w.errors.join(", ")}.` : "";
    const n = networks.length - (w.errors?.length || 0);
    wifiSay(`Added ${n} network${n === 1 ? "" : "s"}.${bad}`, !!bad);
  } catch (e) { wifiSay(`Couldn't add: ${e.message || e}`, true); }
}
$("wifi-add").onclick = async () => {
  try {
    const [n] = parseWifiFile(JSON.stringify([{ ssid: $("wifi-ssid").value, password: $("wifi-pass").value }]));
    await addWifi([n]);
    $("wifi-ssid").value = $("wifi-pass").value = "";
  } catch (e) { wifiSay(e.message, true); }
};
$("wifi-load").onclick = () => $("wifi-file").click();
$("wifi-file").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try { await addWifi(parseWifiFile(await file.text())); }
  catch (err) { wifiSay(err.message, true); }
};

// ---- microSD card ----
function showCard(info) {
  const sd = info.sd;
  $("sec-sd").hidden = false;
  $("dev-sd-format").hidden = !sd?.card && !sd?.unreadable;
  $("sd-note").textContent = !sd ? "This Facet's firmware doesn't use a card yet: update it first."
    : sd.unreadable ? "There's a card, but it isn't FAT32 (most cards over 32 GB come as exFAT). Format it to use it."
    : sd.slot === false ? "This Facet has no microSD card slot: it makes its lines as it needs them."
    : !sd.card ? "No microSD card in this Facet. With one (FAT32), Send to device can put ready-made lines on it."
    : `A card with ${(sd.free / 1e9).toFixed(1)} GB free, for ready-made lines.`;
}
$("dev-sd-format").onclick = async () => {
  const a = addr(), btn = $("dev-sd-format");
  const name = $("dev-name").value || a;
  if (!confirm(`Erase everything on the microSD card in ${name} and make it FAT32?\n\n`
    + "Whatever is on the card now (photos, files) is gone for good. Facet only keeps ready-made lines there.")) return;
  btn.disabled = true;
  say("Formatting the card… (up to half a minute)");
  try {
    await deviceFormatCard(a);
    say("The card is ready for ready-made lines.");
  } catch (e) {
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't format the card: ${e.message || e}`, true);
  } finally {
    btn.disabled = false;
    refresh();
  }
};

// ---- This computer: sound & display ----
function pickLocal() {
  local = true;
  picker.clear();
  $("this-pc").classList.add("on");
  for (const id of SECTIONS) $(id).hidden = true;
  showLocal();
  $("sec-local").hidden = $("sec-local-id").hidden = false;
  showChoices(null);
}
$("this-pc").onclick = pickLocal;
const idleMine = () => JSON.parse(localStorage.getItem("facet.idle") || "{}");
// Its name, room and home: in the saved settings (read fresh: a shared page's relays aren't this
// computer's), which the face page takes at once.
const defaultName = window.__TAURI__?.core?.invoke ? "Desktop" : shared ? "Shared screen" : "Browser";
function showIdentity() {
  const s = loadSettings(pack);
  $("l-name").value = s.facetName || ""; $("l-name").placeholder = defaultName;
  $("l-room").value = s.facetRoom || ""; $("l-moves").checked = !!s.moves; $("l-home").value = s.home || "";
  const looked = (() => { try { return JSON.parse(localStorage.getItem(PLACE_KEY) || "null"); } catch { return null; } })();
  $("l-home").placeholder = !s.home && looked?.place ? `around ${looked.place}` : "e.g. Springfield, IL";
  $("l-home-hint").textContent = placeHint(s.home ? { source: "set", place: s.home } : looked ? { source: "ip", place: looked.place } : null);
  $("this-pc-name").textContent = s.facetName ? `${s.facetName} (this computer)` : "This computer";
}
const clean = (id) => $(id).value.replace(/["\n]/g, "").trim();
for (const id of ["l-name", "l-room", "l-moves", "l-home"]) $(id).onchange = () => {
  const s = loadSettings(pack);
  Object.assign(s, { facetName: clean("l-name"), facetRoom: clean("l-room"), moves: $("l-moves").checked, home: clean("l-home") });
  saveSettings(s, pack);
  showIdentity();
  say(`Saved. ${s.facetName || defaultName} ${s.moves ? "moves around, and is" : "is"} ${s.facetRoom ? `in the ${s.facetRoom}` : s.moves ? "somewhere: tell it where" : "in no room"}${s.home ? `, in ${s.home}` : ""}.`);
};
showIdentity();
function showLocal() {
  showIdentity();
  const vol = Number(localStorage.getItem("facet.volume") ?? 1);
  $("l-volume").value = Math.round(vol * 100);
  $("l-volume-out").textContent = `${Math.round(vol * 100)}%`;
  const idleVol = Math.round(Number(localStorage.getItem("facet.idleVolume") ?? 1) * 100);
  $("l-idle-vol").value = idleVol; $("l-idle-vol-out").textContent = `${idleVol}%`;
  const mus = musicSettings();
  $("l-music-vol").value = Math.round(mus.volume * 100); $("l-music-vol-out").textContent = `${Math.round(mus.volume * 100)}%`;
  $("l-music-host").value = mus.host;
  $("l-smalltalk").checked = localStorage.getItem(SMALLTALK_KEY) !== "0";
  $("l-captions").checked = localStorage.getItem("facet.captions") !== "0";
  $("l-followup").checked = (localStorage.getItem("facet.followup") ?? (pack.settings.listen?.follow_up === false ? "0" : "1")) !== "0";
  const idle = idleConfig(pack.settings.idle, idleMine());
  $("l-idle").checked = idle.enabled;
  $("l-idle-min").value = idle.min_minutes; $("l-idle-max").value = idle.max_minutes;
  $("l-quiet").checked = idle.quiet_hours.enabled;
  $("l-quiet-start").value = idle.quiet_hours.start; $("l-quiet-end").value = idle.quiet_hours.end;
  $("l-idle-more").hidden = !idle.enabled;
  $("l-quiet-times").hidden = !idle.quiet_hours.enabled;
  $("l-switch").value = localStorage.getItem("facet.switch") === "fade" ? "fade" : "swipe";
  $("l-gifs").value = ["g", "pg", "pg-13", "r", "off"].includes(localStorage.getItem("facet.gifs")) ? localStorage.getItem("facet.gifs") : "g";
  $("l-frame").checked = localStorage.getItem("facet.framed") === "1";
  $("l-round").checked = localStorage.getItem("facet.round") === "1";
}
$("l-volume").oninput = () => {
  localStorage.setItem("facet.volume", String($("l-volume").value / 100));
  $("l-volume-out").textContent = `${$("l-volume").value}%`;
};
$("l-idle-vol").oninput = () => {
  localStorage.setItem("facet.idleVolume", String($("l-idle-vol").value / 100));
  $("l-idle-vol-out").textContent = `${$("l-idle-vol").value}%`;
};
const flag = (id, key) => { $(id).onchange = () => localStorage.setItem(key, $(id).checked ? "1" : "0"); };
const saveMusic = () => {
  localStorage.setItem(MUSIC_KEY, JSON.stringify({ host: $("l-music-host").value, volume: $("l-music-vol").value / 100 }));
  $("l-music-vol-out").textContent = `${$("l-music-vol").value}%`;
};
$("l-music-vol").oninput = $("l-music-host").onchange = saveMusic;
flag("l-smalltalk", SMALLTALK_KEY); flag("l-captions", "facet.captions"); flag("l-followup", "facet.followup");
flag("l-frame", "facet.framed"); flag("l-round", "facet.round");
$("l-switch").onchange = () => localStorage.setItem("facet.switch", $("l-switch").value);
$("l-gifs").onchange = () => localStorage.setItem("facet.gifs", $("l-gifs").value);
function saveIdle() {
  const lo = Math.max(1, Number($("l-idle-min").value) || 5), hi = Math.max(lo, Number($("l-idle-max").value) || lo);
  localStorage.setItem("facet.idle", JSON.stringify({
    enabled: $("l-idle").checked, min_minutes: lo, max_minutes: hi,
    quiet_hours: { enabled: $("l-quiet").checked, start: $("l-quiet-start").value || "22:00", end: $("l-quiet-end").value || "08:00" },
  }));
  showLocal();
}
for (const id of ["l-idle", "l-idle-min", "l-idle-max", "l-quiet", "l-quiet-start", "l-quiet-end"]) $(id).onchange = saveIdle;

// ---- send personas ----
// Which to send, kept per board ({address: [ids]}); at first, the ones shown (not hidden in Studio).
const PICKS = "facet.sendPicks";
const shownIds = () => pack.personas.filter((p) => p.available !== false).map((p) => p.id);
const picksFor = (a) => JSON.parse(localStorage.getItem(PICKS) || "{}")[a] || shownIds();
function savePicks() {
  const all = JSON.parse(localStorage.getItem(PICKS) || "{}");
  all[addr()] = [...$("send-list").querySelectorAll("input:checked")].map((c) => c.value);
  localStorage.setItem(PICKS, JSON.stringify(all));
}
function sendSay(text, err = false) { $("send-msg").textContent = text; $("send-msg").classList.toggle("err", err); }
function showSend(a, info) {
  const on = new Set(picksFor(a));
  $("send-list").replaceChildren(...pack.personas.map((p) => {
    const l = document.createElement("label"), c = document.createElement("input");
    c.type = "checkbox"; c.value = p.id; c.checked = on.has(p.id); c.onchange = savePicks;
    l.append(c, p.name || p.id);
    if (p.available === false) { const h = document.createElement("small"); h.textContent = "hidden"; l.append(h); }
    return l;
  }));
  showReady(info);
  sendSay("");
  $("sec-send").hidden = false;
  if (location.hash === "#send") $("sec-send").scrollIntoView({ block: "nearest" });
}
const tickAll = (ids) => { for (const c of $("send-list").querySelectorAll("input")) c.checked = !ids || ids.includes(c.value); savePicks(); };
$("send-all").onclick = () => tickAll(null);
$("send-shown").onclick = () => tickAll(shownIds());
// "Send ready-made lines": a choice kept here, offered only when the Facet has a microSD card.
const READY_NOTE = $("dev-ready-note").textContent;
$("dev-ready").onchange = () => localStorage.setItem("facet.sendReady", $("dev-ready").checked ? "1" : "0");
function showReady(info) {
  const sd = info?.sd, box = $("dev-ready");
  box.disabled = !sd?.card;
  box.checked = !box.disabled && localStorage.getItem("facet.sendReady") !== "0";
  $("dev-ready-note").textContent = !sd ? "This Facet's firmware can't take them yet: update it first."
    : sd.unreadable ? "This Facet has a card, but it isn't FAT32 (most cards over 32 GB come as exFAT). Format it below."
    : sd.slot === false ? "This Facet has no microSD card slot to keep them on."
    : !sd.card ? "No microSD card found in this Facet. It needs one, formatted FAT32 (most cards over 32 GB come as exFAT)."
    : `${READY_NOTE.replace(/ Needs a microSD card.*$/s, "")} Its card has ${(sd.free / 1e9).toFixed(1)} GB free.`;
}
async function readyTake(p, text) {
  try { return await brain.speechCache.get(brain.speechReq(p, text)); } catch { return null; }
}
$("dev-send").onclick = async () => {
  const a = addr(), bar = $("dev-prog");
  const ids = [...$("send-list").querySelectorAll("input:checked")].map((c) => c.value);
  if (!ids.length) { sendSay("Tick at least one persona.", true); return; }
  setDeviceAddress(a);
  $("dev-send").disabled = true;
  bar.hidden = false; bar.value = 0;
  try {
    if (!brain.servers.checked) await brain.servers.refresh();
    if (!brain.toolServers.checked && brain.toolServers.inUse.length > 1) await brain.toolServers.refresh();
    const { builtinIds, ...rest } = pack;
    // The device gets this app's model picks, servers and tool server (a shared page's relays
    // mean nothing to it).
    const s = shared ? rest.settings : deviceSettings(rest.settings, brain.servers, brain.toolServers.active);
    // Whether the chat model takes pictures: the board then passes camera_look's pictures on
    // (the cameras themselves live on the tool server; this computer's webcams stay here).
    delete s.cameras;
    s.vision = { ...(s.vision || {}), pictures: brain.servers.vision(s.llm.model) !== false };
    // Just the ticked ones, hidden or not, in the Studio's order.
    const chosen = { ...pack, personas: pack.personas.filter((p) => ids.includes(p.id)).map((p) => ({ ...p, available: true })) };
    const withReady = $("dev-ready").checked && !$("dev-ready").disabled;
    const r = await sendToDevice(a, chosen, s, (text, f) => { sendSay(text); bar.value = f; }, withReady ? readyTake : null);
    const lines = !withReady || !r.card ? ""
      : `, with ${r.ready} ready-made line${r.ready === 1 ? "" : "s"}`
        + (r.missing ? ` (${r.missing} not recorded yet: record them under Ready-made lines in Persona Studio, then send again)` : "");
    sendSay(`Sent ${ids.length} persona${ids.length === 1 ? "" : "s"}, ${(r.bytes / 1e6).toFixed(1)} MB${lines}. The device restarts with them in a few seconds.`);
    rememberDevice(a, knownDevices().find((d) => d.address === a)?.name || "");
  } catch (e) {
    sendSay(`Couldn't send: ${e.message || e}`, true);
  } finally {
    $("dev-send").disabled = false;
    setTimeout(() => { bar.hidden = true; }, 1500);
  }
};
addEventListener("storage", (e) => { if (local && e.key?.startsWith("facet.")) showLocal(); });

// ---- model servers and tool servers: which one, and fallback ----
// One chooser each. The view: every server in Settings, primary first, then the others in
// fallback order; which of those others are used; fallback on or off. For this computer, from its
// settings; for a board, from the list it reports (GET /api/info "servers"/"server" for model
// servers, "tools"/"tool" for tool servers: the list, and the one in use).
function toolName(url) {
  try { const u = new URL(url); return u.host + (/^\/voice\/(mcp|sse)$/.test(u.pathname) ? "" : u.pathname); } catch { return url; }
}
function serverChoice(c) {
  const id = (x) => $(`${c.p}-${x}`);
  let view = null, boardInfo = null;
  const st = (u) => c.hub().state.get(u);
  const label = (u) => c.name(u) + (st(u)?.ok === false ? " (not answering)" : "");
  // The order this view stands for: the primary, then the others in use.
  const chosenOrder = () => [view.order[0], ...view.order.slice(1).filter((u) => view.use.has(u))];
  const wanted = () => c.board(c.hub(), chosenOrder(), view.fallback);
  const say2 = (list) => `${c.name(list[0].url)}${list.length > 1 ? `, then ${list.slice(1).map((x) => c.name(x.url)).join(", ")}` : ""}`;

  function show(info) {
    boardInfo = info;
    const hub = c.hub(), all = hub.list.map((s) => s.url);
    const sec = $(c.sec);
    sec.hidden = !!shared || !all.length;                   // a shared page's relays mean nothing here
    if (sec.hidden) return;
    if (!info) {
      const s = loadSettings(pack), saved = s[c.order];
      const chosen = (saved || all).filter((u) => all.includes(u));
      view = { order: [...chosen, ...all.filter((u) => !chosen.includes(u))], use: new Set(chosen), fallback: !!s[c.fallback] };
    } else {
      const list = info[c.list];
      const had = Array.isArray(list) ? list.map((x) => x.url).filter((u) => all.includes(u)) : [];
      view = { order: [...had, ...all.filter((u) => !had.includes(u))], use: new Set(had), fallback: had.length > 1 };
    }
    render();
    if (!hub.checked) hub.refresh().then(render);
  }

  function render() {
    if (!view) return;
    const hub = c.hub();
    const old = boardInfo && !Array.isArray(boardInfo[c.list]);   // firmware from before lists
    id("primary").replaceChildren(...view.order.map((u) => new Option(label(u), u)));
    id("primary").value = view.order[0];
    id("fallback").checked = view.fallback;
    for (const x of ["primary", "fallback"]) id(x).disabled = old;
    id("fallback-more").hidden = !view.fallback || view.order.length < 2;
    id("order").replaceChildren(...view.order.slice(1).map((u, i, rest) => {
      const row = document.createElement("div");
      row.className = "srv-row";
      const lab = document.createElement("label"), box = document.createElement("input"), name = document.createElement("span");
      box.type = "checkbox"; box.checked = view.use.has(u);
      box.onchange = () => { if (box.checked) view.use.add(u); else view.use.delete(u); save(); };
      name.textContent = label(u);
      lab.append(box, name);
      const move = (d, text, title) => {
        const b = document.createElement("button");
        b.className = "btn"; b.type = "button"; b.textContent = text; b.title = b.ariaLabel = title;
        b.disabled = d < 0 ? i === 0 : i === rest.length - 1;
        b.onclick = () => { const k = i + 1, o = view.order; [o[k], o[k + d]] = [o[k + d], o[k]]; save(); };
        return b;
      };
      row.append(lab, move(-1, "↑", `Try ${c.name(u)} sooner`), move(1, "↓", `Try ${c.name(u)} later`));
      return row;
    }));
    // What's in use, and whether a board's copy is behind Settings.
    const state = id("state");
    state.classList.remove("err");
    id("update-row").hidden = true;
    if (old) { state.textContent = `This Facet's firmware can't choose a ${c.noun}: update it (Firmware, below) to choose here.`; return; }
    if (!boardInfo) {
      const a = hub.active;
      state.textContent = !hub.checked || !a ? "" : !hub.anyOk
        ? (state.classList.add("err"), `None of these is answering.`)
        : `This computer uses ${c.name(a.url)}` + (hub.onFallback ? ` (${c.name(hub.inUse[0].url)} isn't answering).` : ".");
      return;
    }
    const list = boardInfo[c.list], on = list[boardInfo[c.index]];
    state.textContent = !list.length ? `This Facet uses the ${c.noun} sent with its personas. Pick one here to set its own.`
      : on ? `This Facet uses ${c.name(on.url)}` + (boardInfo[c.index] > 0 ? ` (${c.name(list[0].url)} isn't answering).` : ".") : "";
    if (list.length && hub.checked && !c.same(list, wanted())) {
      state.textContent += ` Its copy is older than Settings (${c.changed} changed there).`;
      id("update-row").hidden = false;
    }
  }

  async function save() {
    view.fallback = id("fallback").checked;
    const primary = id("primary").value;
    view.order = [primary, ...view.order.filter((u) => u !== primary)];
    if (!boardInfo) {
      const s = loadSettings(pack);
      s[c.order] = chosenOrder();
      s[c.fallback] = view.fallback;
      saveSettings(s, pack);                                 // the face page takes it at once (storage event)
      Object.assign(settings, { [c.order]: s[c.order], [c.fallback]: s[c.fallback] });
      render();
      say(`Saved. This computer uses ${c.name(primary)}${view.fallback && s[c.order].length > 1 ? `, then ${s[c.order].slice(1).map(c.name).join(", ")}` : ""}.`);
      return;
    }
    render();
    await send();
  }

  async function send() {
    const a = addr();
    try {
      if (!c.hub().checked) await c.hub().refresh();
      const list = wanted();
      await deviceLevels(a, { [c.list]: list });
      say(`This Facet now uses ${say2(list)}.`);
      const info = await deviceInfo(a);
      if (addr() === a) showChoices(info);
    } catch (e) {
      say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't set its ${c.noun}: ${e.message || e}`, true);
    }
  }
  id("primary").onchange = id("fallback").onchange = save;
  id("update").onclick = send;
  return { show };
}

const modelChoice = serverChoice({
  p: "srv", sec: "sec-servers", noun: "model server", changed: "a model or key", name: hostOf,
  hub: () => brain.servers, board: boardServers, same: sameServers,
  order: "order", fallback: "fallback", list: "servers", index: "server",
});
const toolChoice = serverChoice({
  p: "tsc", sec: "sec-tools", noun: "tool server", changed: "a key", name: toolName,
  hub: () => brain.toolServers, board: boardTools, same: sameTools,
  order: "toolOrder", fallback: "toolFallback", list: "tools", index: "tool",
});
function showChoices(info) { modelChoice.show(info); toolChoice.show(info); showToolsMode(info); showEyebot(info); }

// Listening and speaking through an EyeBot (eyebotpick.js): this computer keeps it here, a board on the board.
const eyebotCard = eyebotPicker($("sec-eyebot"), { origin: () => originOf(primaryTool(settings)?.url), say, openUrl: (u) => openUrl(u) });
function showEyebot(info) {
  if (!info) { eyebotCard(eyebotSettings(), async (c) => setEyebot(c)); return; }
  const a = addr();
  eyebotCard(info.eyebot, async (c) => {              // undefined: firmware from before it
    await deviceLevels(a, { eyebot: c });
    if (c) await new Promise((r) => setTimeout(r, 1500));   // it connects: then it can say whether it may listen
    return (await deviceInfo(a)).eyebot;
  });
}

// Which tools the chat model gets on this device: all, the short list, or none. This computer
// keeps it here (the face page takes it at once); a board keeps its own, set at once.
let modeInfo = null;
function showToolsMode(info) {
  modeInfo = info;
  const few = pack.settings.tools?.few || [];
  $("tsc-mode-few").textContent = `Short list (${few.length}): faster on a slow server`;
  $("tsc-mode-few").title = few.join(", ");
  $("tsc-mode-row").hidden = !!info && !info.tools_mode;   // firmware from before it
  $("tsc-mode").value = info ? info.tools_mode || "all" : toolsMode(pack.settings);
}
$("tsc-mode").onchange = async () => {
  const v = $("tsc-mode").value;
  const said = v === "all" ? "every tool" : v === "few" ? "the short list of tools" : "no tools";
  if (!modeInfo) {
    localStorage.setItem(TOOLS_MODE_KEY, v);
    say(`Saved. This computer's chat model gets ${said}.`);
    return;
  }
  try {
    await deviceLevels(addr(), { tools_mode: v });
    modeInfo.tools_mode = v;
    say(`This Facet's chat model gets ${said}.`);
  } catch (e) {
    $("tsc-mode").value = modeInfo.tools_mode || "all";
    say(e.needsPin ? "Unlock this Facet with its PIN first." : `Couldn't change its tools: ${e.message || e}`, true);
  }
};

// ---- the cards: fold, move and size, as on the devices' own dashboards ----
const val = (id) => $(id)?.value || "", picked = (id) => $(id)?.selectedOptions?.[0]?.textContent || "";
pageCards("facet.devices.layout", document.querySelector("#tab-facets > .grid"), {
  pick: () => document.querySelector("#sec-pick .on")?.textContent.replace(/\s+/g, " "),
  "local-id": () => [val("l-name"), val("l-room"), val("l-home")],
  local: () => [`volume ${val("l-volume")}%`, $("l-captions").checked && "captions", $("l-idle").checked && "idle lines"],
  servers: () => picked("srv-primary"),
  tools: () => [picked("tsc-primary"), picked("tsc-mode")],
  name: () => [val("dev-name"), val("dev-room"), val("dev-place")],
  levels: () => [`volume ${val("dev-vol")}%`, `brightness ${val("dev-bright")}%`],
  fw: () => $("dev-fw").textContent,
  sd: () => $("sd-note").textContent,
});
pageCards("facet.devices.nodes-layout", document.querySelector("#tab-nodes > .grid"));

// Start: from Studio's Send to device (#send), on a board (Find picks one); else on This computer,
// with Find listing the boards around it.
picker.show();
if (location.hash === "#send") { if (canFind) picker.find(); else refresh(); }
else { pickLocal(); if (canFind) picker.find(false).then(() => local && picker.clear()); }

// ---- tabs: Facets (everything above), EyeBots, SenseBots ----
// An EyeBot or SenseBot keeps its settings on its own dashboard (its address in a browser), so
// its tab lists them (found on the Wi-Fi by the desktop app, or added by address) and opens that.
const TAB_KEY = "facet.devices.tab", NODES_KEY = "facet.devices.nodes";
const NODE_WORDS = {
  eyebot: { title: "Your EyeBots", one: "EyeBot", hint: "Cameras: the ESP32-CAM, and the ESP32-S3-CAM, which also hears and speaks. Each one's dashboard has its live view, its room, which Facet it belongs to, its Wi-Fi and its firmware." },
  sensebot: { title: "Your SenseBots", one: "SenseBot", hint: "Sensor stations (radar, distance, climate, GPS). Each one's dashboard has its readings, its room, which Facet or EyeBot it belongs to, its Wi-Fi and its firmware." },
};
let nodeTab = "eyebot", nodesFound = [];
const savedNodes = () => { try { return JSON.parse(localStorage.getItem(NODES_KEY)) || []; } catch { return []; } };
const openUrl = (url) => window.__TAURI__?.core?.invoke ? window.__TAURI__.core.invoke("plugin:opener|open_url", { url }).catch(() => window.open(url, "_blank")) : window.open(url, "_blank");

function showTab(tab) {
  for (const b of document.querySelectorAll(".tabs [role=tab]")) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  $("tab-facets").hidden = tab !== "facets";
  $("tab-nodes").hidden = tab === "facets";
  localStorage.setItem(TAB_KEY, tab);
  if (tab === "facets") return;
  nodeTab = tab;
  $("nodes-title").textContent = NODE_WORDS[tab].title;
  $("nodes-hint").textContent = NODE_WORDS[tab].hint + (canFind ? "" : " The desktop app finds them on the Wi-Fi; here, type an address.");
  $("node-scan").hidden = !canFind;
  renderNodes();
  if (canFind && !nodesFound.length) findNodes();
  else refreshSaved();
}

function renderNodes() {
  const list = nodesFound.filter((d) => d.info?.device === nodeTab).sort((a, b) => (a.info.name || "").localeCompare(b.info.name || ""));
  const el = $("nodes-list");
  el.replaceChildren(...list.map((d) => {
    const i = d.info, owner = i.device === "eyebot" ? i.camera?.facet : i.settings?.facet;
    const row = document.createElement("div"); row.className = "node";
    const who = document.createElement("div"); who.className = "who";
    const b = document.createElement("b"); b.textContent = i.name || d.address;
    const sm = document.createElement("small");
    sm.textContent = [i.room || "no room", owner ? `belongs to ${owner}` : "belongs to no Facet", i.firmware && `firmware ${i.firmware}`, i.host ? `${i.host}.local` : d.address].filter(Boolean).join(" · ");
    if (d.off) { const o = document.createElement("span"); o.className = "off"; o.textContent = " · not answering"; sm.append(o); }
    who.append(b, sm);
    const open = document.createElement("button"); open.className = "btn primary"; open.type = "button"; open.textContent = "Open dashboard";
    open.onclick = () => openUrl(`http://${d.address}/`);
    row.append(who, open);
    if (savedNodes().includes(d.address)) {
      const x = document.createElement("button"); x.className = "btn"; x.type = "button"; x.textContent = "Forget"; x.title = "Take it off this list";
      x.onclick = () => { localStorage.setItem(NODES_KEY, JSON.stringify(savedNodes().filter((a) => a !== d.address))); nodesFound = nodesFound.filter((n) => n !== d); renderNodes(); };
      row.append(x);
    }
    return row;
  }));
  if (!list.length) { const p = document.createElement("p"); p.className = "hint"; p.textContent = `No ${NODE_WORDS[nodeTab].one}s yet.`; el.append(p); }
}

async function askNode(address) {
  const r = await fetch(`http://${address}/api/info`, { signal: AbortSignal.timeout(3000) });
  const info = await r.json();
  if (info.device !== "eyebot" && info.device !== "sensebot") throw new Error(info.device === "facet" ? "that's a Facet board (Facets tab)" : "not an EyeBot or SenseBot");
  return { address, info };
}
function keep(d) { nodesFound = [...nodesFound.filter((n) => n.address !== d.address), d]; }

// The ones added by address: asked again each time the tab opens (one that's off says so).
async function refreshSaved() {
  await Promise.all(savedNodes().map(async (a) => {
    try { keep(await askNode(a)); }
    catch { const was = nodesFound.find((n) => n.address === a); if (was) was.off = true; }
  }));
  renderNodes();
}

async function findNodes() {
  $("node-scan").disabled = true;
  say(`Looking for ${NODE_WORDS[nodeTab].one}s on the Wi-Fi…`);
  try {
    const all = await window.__TAURI__.core.invoke("scan_devices");
    for (const d of all) if (d.info?.device === "eyebot" || d.info?.device === "sensebot") keep(d);
    await refreshSaved();
    const n = nodesFound.filter((d) => d.info?.device === nodeTab).length;
    say(n ? `Found ${n} ${NODE_WORDS[nodeTab].one}${n === 1 ? "" : "s"}.` : `No ${NODE_WORDS[nodeTab].one} answered. Check it's on the same Wi-Fi, or type its address.`, !n);
  } catch (e) { say(`Couldn't look for devices: ${e.message || e}`, true); }
  finally { $("node-scan").disabled = false; }
}

$("node-scan").onclick = findNodes;
$("node-add").onclick = async () => {
  const a = $("node-addr").value.trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!a) return;
  $("node-add").disabled = true;
  try {
    const d = await askNode(a);
    localStorage.setItem(NODES_KEY, JSON.stringify([...new Set([...savedNodes(), a])]));
    keep(d); $("node-addr").value = "";
    if (d.info.device !== nodeTab) showTab(d.info.device); else renderNodes();
    say(`Added ${d.info.name || a}.`);
  } catch (e) { say(`Couldn't reach a device at ${a}: ${e.message || e}`, true); }
  finally { $("node-add").disabled = false; }
};
$("node-addr").addEventListener("keydown", (e) => { if (e.key === "Enter") $("node-add").click(); });
for (const b of document.querySelectorAll(".tabs [role=tab]")) b.onclick = () => showTab(b.dataset.tab);
showTab(location.hash === "#send" ? "facets" : new URLSearchParams(location.search).get("tab") || localStorage.getItem(TAB_KEY) || "facets");
