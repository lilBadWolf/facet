// `npm run dev` starts this first: serve.py (which rebuilds pack.json) on the port the debug
// app loads from, using the repo's .venv Python. Edit web/, then Ctrl+R in the app.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const venv = ["Scripts/python.exe", "bin/python"].map((p) => path.join(root, ".venv", p)).find(existsSync);
if (!venv) {
  console.error("No .venv found. Create it first: python -m venv .venv, then pip install pyyaml.");
  process.exit(1);
}
const child = spawn(venv, [path.join(root, "tools", "serve.py"), "--port", "8766"], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
