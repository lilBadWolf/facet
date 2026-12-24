// The Integrations page: cameras and the services the tool server connects to.
// - This computer's camera: the webcam settings ("facet.camera" in localStorage), which the face
//   page reads when it loads, or at once through the storage event when it's open in another tab.
// - The house's cameras: on the tool server for every Facet (camera_list, camera_register,
//   camera_forget, camera_look over MCP). Each has a switch for remembering what its room looks
//   like (GET/POST /rooms, admin key), off until it's ticked.
// - Home Assistant: its address and a long-lived token go to the tool server, which keeps them
//   (owner-only); its cameras are listed and only the ticked ones, each with a name and a room,
//   can be looked through. Changing these needs the tool server's admin key.
// Server side: IntegrationsController and Integrations; see docs/architecture.md.

import { loadPack, loadSettings, saveSettings } from "./store.js";
import { authHeaders } from "./auth.js";
import { McpClient } from "./mcp.js";
import { Camera, cleanCameras, parseCameraList, DEFAULT_CAMERAS } from "./camera.js";
import { ToolServers } from "./toolservers.js";
import { pageCards } from "./pagecards.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});
const button = (text, title) => Object.assign(el("button", "mini", text), { type: "button", title });

pageCards("facet.integrations.layout", document.querySelector("main > .grid"), {
  cam: () => [$("s-cam-look").checked && "look", $("s-cam-presence").checked && "always on", $("s-cam-share").checked && "shared"],
  house: () => {
    const n = $("house-list").children.length, on = $("house-list").querySelectorAll(".remember input:checked").length;
    return [`${n} camera${n === 1 ? "" : "s"}`, on && `${on} remember${on === 1 ? "s its room" : " their room"}`];
  },
  ha: () => $("s-ha-note").textContent,
});

const pack = await loadPack();
const settings = loadSettings(pack);
// The tool server this computer uses (toolservers.js): with fallback, the first that answers.
const toolHub = new ToolServers(settings);
if (toolHub.inUse.length > 1) await toolHub.refresh(3000);
const mcpUrl = toolHub.url;
const base = toolHub.origin;
let mcp = null;
const tools = () => (mcp ||= mcpUrl ? new McpClient(mcpUrl, { key: toolHub.key }) : null);

// ---- this computer's camera ------------------------------------------------------------------
const camSupported = !!navigator.mediaDevices?.getUserMedia;
const savedCam = JSON.parse(localStorage.getItem("facet.camera") || "{}");
const camCfg = { look: false, follow: false, presence: false, share: true, followId: "", ...savedCam,
  cameras: savedCam.cameras ? cleanCameras(savedCam.cameras) : DEFAULT_CAMERAS.map((c) => ({ ...c })) };
const saveCams = () => { localStorage.setItem("facet.camera", JSON.stringify(camCfg)); note(); };
const usable = (c) => c.on && c.kind === "local" && camSupported;
const followCam = () => camCfg.cameras.find((c) => usable(c) && c.id === camCfg.followId) || camCfg.cameras.find(usable);

function note() {
  const eyes = camCfg.cameras.filter(usable);
  $("s-cam-note").textContent = !camSupported ? "This browser can't use a webcam here (it needs https or localhost); the house's cameras still work."
    : camCfg.look && !eyes.length ? "No webcam is on: tick one above."
    : camCfg.presence && !followCam() ? "Always On needs one of this computer's cameras." : "";
}

function renderCams() {
  $("cam-list").replaceChildren(...camCfg.cameras.filter((c) => c.kind === "local").map((c) => {
    const li = el("li", "cam");
    const on = Object.assign(document.createElement("input"), { type: "checkbox", checked: c.on, title: "Let personas use this camera" });
    on.onchange = () => { c.on = on.checked; saveCams(); renderCams(); };
    const name = Object.assign(document.createElement("input"), { className: "name", value: c.name, maxLength: 40,
      title: "Its name: personas pick a camera by name (“look in the kitchen”)" });
    name.onchange = () => { c.name = name.value; camCfg.cameras = cleanCameras(camCfg.cameras); saveCams(); renderCams(); };
    const test = button("👁", "Take a picture to check it"), del = button("✕", "Remove this camera");
    del.onclick = () => { camCfg.cameras = camCfg.cameras.filter((x) => x !== c); saveCams(); renderCams(); };
    const info = el("small", "", c.deviceId ? "this computer" : "this computer (its default camera)");
    test.onclick = async () => {
      test.disabled = true; info.classList.remove("err");
      li.querySelector("img")?.remove();
      try {
        li.append(Object.assign(document.createElement("img"), { src: await new Camera(c.deviceId).snapshot({ maxSide: 480 }), alt: `What ${c.name} sees` }));
      } catch (e) {
        info.textContent = `Couldn't take a picture: ${e.name === "NotAllowedError" ? "camera permission refused" : e.message}`;
        info.classList.add("err");
      } finally { test.disabled = false; }
    };
    li.append(on, name, test, del, info);
    return li;
  }));
  const locals = camCfg.cameras.filter((c) => c.kind === "local" && c.on);
  $("cam-follow-row").hidden = locals.length < 2;
  $("cam-follow-with").replaceChildren(...locals.map((c) => new Option(c.name, c.id, false, c === followCam())));
  note();
}

$("cam-follow-with").onchange = () => { camCfg.followId = $("cam-follow-with").value; saveCams(); };
$("cam-local").onclick = async () => {
  if (!camSupported) { $("s-cam-note").textContent = "This browser can't use a webcam here (it needs https or localhost)."; return; }
  try {
    // Device names show only once camera permission is given.
    const s = await navigator.mediaDevices.getUserMedia({ video: true });
    s.getTracks().forEach((t) => t.stop());
    const found = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput" && d.deviceId);
    const have = new Set(camCfg.cameras.map((c) => c.deviceId));
    let added = 0;
    for (const [i, d] of found.entries()) {
      if (have.has(d.deviceId)) continue;
      camCfg.cameras.push({ kind: "local", deviceId: d.deviceId, name: (d.label || `Webcam ${i + 1}`).replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)$/i, ""), on: true });
      added++;
    }
    // The default-camera entry is the same webcam as one of those: drop it once they're listed.
    if (added) camCfg.cameras = camCfg.cameras.filter((c) => !(c.kind === "local" && !c.deviceId));
    camCfg.cameras = cleanCameras(camCfg.cameras);
    saveCams(); renderCams();
    $("s-cam-note").textContent = added ? `Added ${added} camera${added === 1 ? "" : "s"}.` : "No new cameras found.";
  } catch (e) {
    $("s-cam-note").textContent = `Camera: ${e.name === "NotAllowedError" ? "permission refused" : e.message}.`;
  }
};
for (const k of ["look", "presence", "share"]) {
  $(`s-cam-${k}`).checked = camCfg[k];
  $(`s-cam-${k}`).onchange = () => { camCfg[k] = $(`s-cam-${k}`).checked; saveCams(); };
}

// ---- the house's cameras (tool server) ---------------------------------------------------------
async function loadHouse() {
  if (!tools()) { $("house-note").textContent = "No tool server is set: Settings → Tools on the face page."; return; }
  let cams;
  try { cams = parseCameraList(await mcp.callTool("camera_list", {})); }
  catch (e) { $("house-note").textContent = `Couldn't reach the tool server (${e.message}).`; return; }
  $("house-note").textContent = cams.length ? "" : "No house cameras yet: add one, tick a Home Assistant camera, or plug in a Facet camera (it announces itself).";
  $("house-list").replaceChildren(...cams.map((c) => {
    const li = el("li", "cam");
    const test = button("👁", "Take a picture to check it"), del = button("✕", "Remove this camera from the tool server");
    const info = el("small", "", [c.room, c.about].filter(Boolean).join(" · "));
    test.onclick = async () => {
      test.disabled = true; info.classList.remove("err");
      li.querySelector("img")?.remove();
      try {
        const { text, images } = await mcp.callToolParts("camera_look", { camera: c.name });
        if (!images.length) throw new Error(text || "no picture came back");
        li.append(Object.assign(document.createElement("img"), { src: images[0], alt: `What ${c.name} sees` }));
      } catch (e) { info.textContent = `Couldn't take a picture: ${e.message}`; info.classList.add("err"); }
      finally { test.disabled = false; }
    };
    del.onclick = async () => {
      del.disabled = true;
      try { $("house-note").textContent = await mcp.callTool("camera_forget", { name: c.name }); }
      catch (e) { $("house-note").textContent = `The tool server: ${e.message}`; }
      loadHouse();
    };
    li.append(el("span", "dot ok"), el("span", "name", c.name), test, del, info);
    li.dataset.camera = c.name;
    return li;
  }));
  loadRooms();
}

// Which cameras remember what their room looks like (the tool server's RoomMemory).
const ago = (at) => { const m = Math.round((Date.now() - at) / 60000); return m < 2 ? "just now" : m < 60 ? `${m} minutes ago` : new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }); };
function roomNote(r) {
  if (!r?.on) return "";
  if (!r.at) return r.note || "The first look comes in a minute or so.";
  return `Looked ${ago(r.at)}: ${r.things.join(", ") || r.summary}.${r.note ? ` Last try: ${r.note}` : ""}`;
}
async function loadRooms() {
  let rooms;
  $("room-hint").hidden = true;
  try { rooms = await call("/rooms"); }
  catch (e) {
    if (/admin key/.test(e.message)) { $("room-hint").textContent = "Type the admin key under Home Assistant to choose which cameras remember their room."; $("room-hint").hidden = false; }
    return;                                              // an older tool server has no /rooms
  }
  $("room-hint").textContent = "Remember this room: every half hour the camera takes a still, and what's in the room is kept as words. The picture isn't kept, and people are left out. Unticking forgets it.";
  $("room-hint").hidden = false;
  for (const li of $("house-list").querySelectorAll("li[data-camera]")) {
    li.querySelector(".remember")?.remove();
    const r = rooms.find((x) => x.camera.toLowerCase() === li.dataset.camera.toLowerCase());
    if (!r) continue;
    const box = el("div", "remember"), label = el("label"), said = el("small", "", roomNote(r));
    const on = Object.assign(document.createElement("input"), { type: "checkbox", checked: r.on });
    on.onchange = async () => {
      on.disabled = true;
      try { const got = await call("/rooms", "POST", { camera: r.camera, on: on.checked }); $("house-note").textContent = got.said; }
      catch (e) { $("house-note").textContent = `The tool server: ${e.message}`; }
      loadRooms();
    };
    label.append(on, " Remember this room");
    box.append(label, said);
    li.append(box);
  }
}
$("cam-new").onclick = () => { $("cam-add").hidden = false; $("cam-name").focus(); };
$("cam-cancel").onclick = () => { $("cam-add").hidden = true; };
$("cam-add").onsubmit = async (e) => {
  e.preventDefault();
  let url = $("cam-url").value.trim();
  if (url && !/^https?:\/\//i.test(url)) url = `http://${url}`;
  const name = $("cam-name").value.trim();
  if (!name) { $("cam-name").focus(); return; }
  if (!url) { $("cam-url").focus(); return; }
  try {
    if (!tools()) throw new Error("no tool server is set (Settings → Tools)");
    const said = await mcp.callTool("camera_register", { name, url, room: $("cam-room").value.trim() });
    $("house-note").textContent = said;
    if (!/^Added/.test(said)) return;
  } catch (err) { $("house-note").textContent = `The tool server: ${err.message}`; return; }
  $("cam-name").value = $("cam-url").value = $("cam-room").value = "";
  $("cam-add").hidden = true;
  loadHouse();
};

// ---- Home Assistant --------------------------------------------------------------------------
const say = (id, text) => { $(id).textContent = text || ""; };
async function call(path, method = "GET", body) {
  const r = await fetch(`${base}${path}`, { method, body: body ? JSON.stringify(body) : undefined,
    headers: { ...authHeaders(settings.adminKey), ...(body ? { "Content-Type": "application/json" } : {}) } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) throw new Error(j.said || "That needs the tool server's admin key.");
  if (!r.ok) throw new Error(`the tool server answered ${r.status}`);
  return j;
}

async function loadHa() {
  if (!base) return;
  let got;
  try { got = await call("/integrations"); } catch { return; }   // an older tool server
  $("ha-sec").hidden = false;
  $("s-admin-row").hidden = !got.keyed;
  say("s-admin-note", got.keyed && !got.admin ? "Type the tool server's admin key to change these." : "");
  const ha = got.homeassistant || {};
  $("s-ha-url").value = ha.url || "";
  $("s-ha-token").placeholder = ha.token ? "(saved: leave empty to keep it)" : "Long-lived access token";
  say("s-ha-note", !ha.url ? "Not connected." : ha.from === "server" ? "Connected (set up on the tool server itself)." : "Connected.");
  if (ha.url && got.admin) { loadHaCameras(); loadHaSensors(); }
  else { $("s-ha-cams").replaceChildren(); $("s-ha-sensors").replaceChildren(); say("s-ha-cams-note", ""); say("s-ha-sensors-note", ""); }
}

async function loadHaCameras() {
  let got;
  try { got = await call("/integrations/homeassistant/cameras"); } catch (e) { say("s-ha-cams-note", e.message); return; }
  const cams = got.cameras || [];
  say("s-ha-cams-note", got.said || (cams.length ? "Tick the cameras the personas may look through, and say where each one is."
    : "Home Assistant has no cameras."));
  $("s-ha-cams").replaceChildren(...cams.map((c) => {
    const li = el("li", "ha-cam" + (c.state === "unavailable" ? " off" : ""));
    const on = Object.assign(document.createElement("input"), { type: "checkbox", checked: c.on, title: c.entity });
    const name = Object.assign(document.createElement("input"), { value: c.name, maxLength: 40, spellcheck: false, title: "What the personas call it" });
    const room = Object.assign(document.createElement("input"), { value: c.room, maxLength: 40, placeholder: "Room", spellcheck: false });
    const save = async () => {
      try {
        say("s-ha-cams-note", (await call("/integrations/homeassistant/cameras", "POST", { entity: c.entity, on: on.checked, name: name.value, room: room.value })).said);
        loadHouse();
      } catch (e) { say("s-ha-cams-note", e.message); }
    };
    on.onchange = save;
    name.onchange = room.onchange = () => { if (on.checked) save(); };
    const label = el("label", "check");
    label.append(on, el("span", "", c.friendly + (c.state === "unavailable" ? " (offline)" : "")));
    li.append(label, name, room);
    return li;
  }));
}

// Motion sensors: ticked ones, with a room, say when someone comes into that room (RoomWatch).
async function loadHaSensors() {
  let got;
  try { got = await call("/integrations/homeassistant/sensors"); } catch (e) { say("s-ha-sensors-note", e.message); return; }
  const list = got.sensors || [];
  say("s-ha-sensors-note", got.said || (list.length ? "" : "Home Assistant has no motion or occupancy sensors."));
  $("s-ha-sensors").replaceChildren(...list.map((c) => {
    const li = el("li", "ha-cam" + (c.state === "unavailable" ? " off" : ""));
    const on = Object.assign(document.createElement("input"), { type: "checkbox", checked: c.on, title: c.entity });
    const room = Object.assign(document.createElement("input"), { value: c.room, maxLength: 40, placeholder: "Room", spellcheck: false });
    const save = async () => {
      if (on.checked && !room.value.trim()) { say("s-ha-sensors-note", "Say which room it's in first."); on.checked = false; room.focus(); return; }
      try { say("s-ha-sensors-note", (await call("/integrations/homeassistant/sensors", "POST", { entity: c.entity, on: on.checked, room: room.value })).said); }
      catch (e) { say("s-ha-sensors-note", e.message); }
    };
    on.onchange = save;
    room.onchange = () => { if (on.checked) save(); };
    const label = el("label", "check");
    label.append(on, el("span", "", c.friendly + (c.state === "unavailable" ? " (offline)" : "")));
    li.append(label, room);
    return li;
  }));
}

$("s-admin-key").value = settings.adminKey || "";
$("s-admin-key").onchange = () => { settings.adminKey = $("s-admin-key").value.trim(); saveSettings(settings, pack); loadHa(); };
$("s-ha-connect").onclick = async () => {
  say("s-ha-note", "Connecting…");
  try {
    const r = await call("/integrations/homeassistant", "POST", { url: $("s-ha-url").value.trim(), token: $("s-ha-token").value.trim() });
    $("s-ha-token").value = "";
    await loadHa();
    say("s-ha-note", r.said);
    loadHouse();
  } catch (e) { say("s-ha-note", e.message); }
};

renderCams();
loadHouse();
loadHa();
