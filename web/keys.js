// Saved data lives under "facet.*" keys. Earlier versions used "securitron.*": move those over
// once, before anything reads them. Every page imports this module first.
for (const old of Object.keys(globalThis.localStorage || {})) {
  if (!old.startsWith("securitron.")) continue;
  const key = "facet." + old.slice("securitron.".length);
  if (localStorage.getItem(key) === null) localStorage.setItem(key, localStorage.getItem(old));
  localStorage.removeItem(old);
}
