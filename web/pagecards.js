// The shared dashboard cards (cards.js) on the app's own pages: each set of cards remembers its order,
// sizes and folds under its own key, headings work from the keyboard, and one Reset layout button puts
// back the set that's showing.
import { cardLayout } from "./cards.js";

const sets = [];

/** key: where the layout is kept (localStorage); sums: card id → what it says when folded. */
export function pageCards(key, grid, sums = {}) {
  const set = { grid, ...cardLayout(key, null, sums, grid) };
  sets.push(set);
  for (const card of grid.querySelectorAll(":scope > .card")) {
    const h = card.querySelector(":scope > h2");
    h.tabIndex = 0;
    h.setAttribute("role", "button");
    const say = () => h.setAttribute("aria-expanded", String(!card.classList.contains("folded")));
    say();
    new MutationObserver(say).observe(card, { attributeFilter: ["class"] });
    h.addEventListener("keydown", (e) => {
      if (e.target === h && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); h.click(); }
    });
  }
  return set;
}

const reset = document.getElementById("layoutReset");
if (reset) reset.onclick = () => { for (const s of sets) if (s.grid.clientWidth) s.reset(); };
