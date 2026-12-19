// On an admin page (Persona Studio, People, Integrations) opened in the face's panel: the back
// link and Esc close the panel instead of loading the face again inside it. Opened on its own,
// this does nothing.
if (window.parent !== window) {
  const close = () => parent.postMessage({ facet: "close-panel" }, location.origin);
  for (const a of document.querySelectorAll("a.back")) a.addEventListener("click", (e) => { e.preventDefault(); close(); });
  addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    const t = e.target;
    if (t.closest?.("input, textarea, select, [contenteditable], dialog[open]")) return;   // Esc there is theirs
    close();
  });
}
