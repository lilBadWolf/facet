// The boot box and the NO SIGNAL banner, as the Waveshare Facets draw them: phosphor green on
// near-black, a striped bar with the percent beside it (on it, dark, once there's no room), the
// device's name under it, and a faint flicker. A Pi's kiosk asks for it (?boot=<name>&from=<pct>):
// it carries on from the Pi's own boot screen (Plymouth, which stops at `from`) and fills as the
// Pi's services come up. The banner covers the face while no model server answers, where the box
// was (it stays put: the Pi's panel is an LCD, so it needn't wander as on the AMOLED boards).
(() => {
const LIME = "#9BE07A", INK = "#0E1A0C", BG = "#090907";
const STRIPE = "#668e53";               // INK at 40% over the lime, as the firmware's stripes
const BOX_W = 360, BOX_H = 80, FILL_W = BOX_W - 10;
const FONT = '"DejaVu Sans", "Verdana", sans-serif';

const css = `
#bootscreen { position: fixed; inset: 0; z-index: 1000; background: ${BG}; color: ${LIME};
  font-family: ${FONT}; font-weight: 700; user-select: none; cursor: none; transition: opacity .5s; }
#bootscreen.gone { opacity: 0; pointer-events: none; }
#bootscreen .box { position: absolute; left: 50%; top: 50%; width: ${BOX_W}px; height: ${BOX_H}px;
  margin: -${BOX_H / 2}px 0 0 -${BOX_W / 2}px; box-sizing: border-box; border: 3px solid ${LIME}; border-radius: 6px; }
#bootscreen .fill { position: absolute; left: 2px; top: 2px; height: ${BOX_H - 10}px; width: 0;
  background: repeating-linear-gradient(90deg, ${LIME} 0 3px, ${STRIPE} 3px 5px); }
#bootscreen .pct { position: absolute; top: 50%; transform: translateY(-50%); font-size: 35px; line-height: 1; }
#bootscreen .name { position: absolute; left: 0; right: 0; top: calc(50% + ${BOX_H / 2 + 22}px); text-align: center;
  font-size: 29px; line-height: 1.2; }
#bootscreen .what { position: absolute; left: 0; right: 0; top: calc(50% + ${BOX_H / 2 + 64}px); text-align: center;
  font-size: 14px; letter-spacing: 3px; text-transform: uppercase; opacity: .55; font-weight: 400; }
#bootscreen .sig { position: absolute; left: 50%; top: 50%; width: 360px; height: 70px; margin: -35px 0 0 -180px; display: none; }
#bootscreen.nosignal .sig { display: block; }
#bootscreen.nosignal .box, #bootscreen.nosignal .name, #bootscreen.nosignal .what { display: none; }
#bootscreen .sig i { position: absolute; top: 0; width: 10px; height: 70px; background: ${LIME}; }
#bootscreen .sig b { position: absolute; left: 21px; top: 0; width: 318px; height: 70px; border-radius: 3px; background: ${LIME};
  color: ${INK}; font-size: 32px; letter-spacing: 4px; display: grid; place-items: center; }
`;

function bootScreen(name, from = 0) {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
  const el = document.createElement("div");
  el.id = "bootscreen";
  el.innerHTML = `<div class="box"><div class="fill"></div><div class="pct"></div></div>
    <div class="name"></div><div class="what"></div>
    <div class="sig"><i style="left:0"></i><b>NO SIGNAL</b><i style="left:350px"></i></div>`;
  el.querySelector(".name").textContent = name;
  document.body.append(el);
  const fill = el.querySelector(".fill"), pct = el.querySelector(".pct"), box = el.querySelector(".box"),
    sig = el.querySelector(".sig"), what = el.querySelector(".what");

  let shown = from, target = from, upto = from, last = -1, finished = null, noSignal = false, gone = false;
  let t = 0, prev = performance.now(), flickAt = 0;
  function bar() {
    const fw = Math.round(FILL_W * shown / 100), p = Math.floor(shown);
    fill.style.width = fw + "px";
    if (p === last) return;
    last = p;
    pct.textContent = p + "%";
    const lw = pct.offsetWidth;
    let x = 5 + fw + 10;
    const inside = x + lw > BOX_W - 12;               // no room after the fill: on it, dark
    if (inside) x = 5 + fw - 10 - lw;
    pct.style.color = inside ? INK : LIME;
    pct.style.left = (x - 3) + "px";
  }
  function frame(now) {
    const dt = Math.min(0.05, (now - prev) / 1000);
    prev = now; t += dt;
    // quickly toward what's known, then creep toward what's expected while waiting (as the firmware)
    if (shown < target) shown = Math.min(target, shown + Math.max(25 * dt, (target - shown) * 5 * dt));
    else if (shown < upto) shown = Math.min(upto, shown + 3 * dt);
    bar();
    if (t - flickAt > 0.09) {
      flickAt = t;
      (noSignal ? sig : box).style.opacity = noSignal ? (222 + Math.random() * 34) / 255 : (225 + Math.random() * 31) / 255;
    }
    if (finished && shown >= 99.9) { finished(); finished = null; }
    if (!gone) requestAnimationFrame(frame);
  }
  bar();
  requestAnimationFrame(frame);

  return {
    // pct: where the loading is; ahead: where it may creep to while nothing new is known
    set(p, ahead = p) { target = Math.max(target, Math.min(99, p)); upto = Math.max(upto, Math.min(99, ahead)); },
    what(text) { what.textContent = text || ""; },
    // fills to 100% and resolves once it's there (the box's last half second)
    finish() { target = upto = 100; return new Promise((r) => { finished = () => setTimeout(r, 500); }); },
    signal(lost) {
      noSignal = lost;
      el.classList.toggle("nosignal", lost);
      el.classList.remove("gone");
    },
    hide() { el.classList.add("gone"); setTimeout(() => { if (el.classList.contains("gone") && !noSignal) { gone = true; el.remove(); } }, 600); },
  };
}

// A plain script at the top of <body>, not a module: the box is there from the page's very first
// paint, before the face's modules load (or the face would flash up between this and Plymouth).
const q = new URLSearchParams(location.search);
if (q.get("boot")) window.facetBoot = bootScreen(q.get("boot"), Number(q.get("from")) || 0);
})();
