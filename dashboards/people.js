// ---- people: where an LD2450 sees them, from above (the sensor's at the bottom, looking up) -------
const PEOPLE_M = 6, paths = new Map();        // id → where they were over the last 8 s
const goes = (v) => v > 0 ? "going away" : v < 0 ? "coming closer" : "still";
function renderPeople(tr) {
  const card = $("peopleCard");
  card.hidden = !tr;
  if (!tr) return;
  card.classList.toggle("off", !tr.ok);
  const who = tr.people || [], now = performance.now();
  for (const p of who) { if (!paths.has(p.id)) paths.set(p.id, []); paths.get(p.id).push({ x: p.x_cm, y: p.y_cm, at: now }); }
  $("peopleBig").textContent = who.length ? `${who.length} ${who.length === 1 ? "person" : "people"}` : "Nobody";
  $("peopleBig").style.color = !who.length ? C.muted : who.some((p) => p.speed_cms) ? C.warm : C.cool;
  $("peopleSub").textContent = [...who].sort((a, b) => a.cm - b.cm).map((p) => `${(p.cm / 100).toFixed(1)} m ${goes(p.speed_cms)}`).join(" · ") || "no one moving in view";
}
function drawPeople(t) {
  if ($("peopleCard").hidden) return;
  const [c, w, h] = ctx2d($("people"));
  c.clearRect(0, 0, w, h);
  const ox = w / 2, oy = h - 12, R = Math.min((w / 2 - 10) / Math.sin(Math.PI / 3), h - 24), k = R / (PEOPLE_M * 100);
  const up = -Math.PI / 2, a0 = up - Math.PI / 3, a1 = up + Math.PI / 3, now = performance.now();
  c.fillStyle = "rgba(127,224,122,0.03)"; band(c, ox, oy, 0, R, a0, a1);
  c.strokeStyle = C.line; c.lineWidth = 1; c.fillStyle = C.muted; c.font = "11px ui-monospace, monospace"; c.textAlign = "center";
  for (let m = 1; m <= PEOPLE_M; m++) { c.beginPath(); c.arc(ox, oy, R * m / PEOPLE_M, a0, a1); c.stroke(); c.fillText(`${m} m`, ox, oy - R * m / PEOPLE_M + 12); }
  for (const a of [a0, a1]) { c.beginPath(); c.moveTo(ox, oy); c.lineTo(ox + Math.cos(a) * R, oy + Math.sin(a) * R); c.stroke(); }
  for (const p of paths.values()) {
    while (p.length && now - p[0].at > 8000) p.shift();
    for (let i = 1; i < p.length; i++) {
      if (p[i].at - p[i - 1].at > 1500) continue;            // gone in between: maybe someone else
      c.strokeStyle = `rgba(240,179,90,${0.5 * (1 - (now - p[i].at) / 8000)})`; c.lineWidth = 2;
      c.beginPath(); c.moveTo(ox + p[i - 1].x * k, oy - p[i - 1].y * k); c.lineTo(ox + p[i].x * k, oy - p[i].y * k); c.stroke();
    }
  }
  for (const p of live?.radar?.tracker?.people || []) {
    const x = ox + p.x_cm * k, y = oy - p.y_cm * k, col = p.speed_cms ? C.warm : C.cool;
    c.save(); c.fillStyle = col; c.shadowColor = col; c.shadowBlur = 16;
    c.beginPath(); c.arc(x, y, 7, 0, Math.PI * 2); c.fill(); c.restore();
    if (p.speed_cms) { c.strokeStyle = col; c.globalAlpha = 1 - (t % 1000) / 1000; c.beginPath(); c.arc(x, y, 7 + 12 * (t % 1000) / 1000, 0, Math.PI * 2); c.stroke(); c.globalAlpha = 1; }
    c.fillStyle = C.ink; c.textAlign = x > w - 60 ? "right" : "left"; c.fillText(`${p.name ? p.name + ", " : ""}${(p.cm / 100).toFixed(1)} m`, x + (x > w - 60 ? -12 : 12), y + 4);
  }
  c.fillStyle = C.accent; c.beginPath(); c.arc(ox, oy, 5, 0, Math.PI * 2); c.fill();
}
