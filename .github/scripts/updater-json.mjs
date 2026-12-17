// Write latest.json for the desktop updater from the release's signed bundles and upload it.
// Tauri 2 updater bundles: the NSIS setup .exe (Windows), .app.tar.gz (macOS), .AppImage
// (Linux), each with a .sig beside it.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const repo = process.env.GITHUB_REPOSITORY;
if (!repo) throw new Error('GITHUB_REPOSITORY is required.');
const { version } = JSON.parse(fs.readFileSync('desktop/src-tauri/tauri.conf.json', 'utf8'));
const tag = `app-v${version}`;
const sh = (cmd) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

function platform(name) {
  const arm = /aarch64|arm64/.test(name);
  if (name.endsWith('.app.tar.gz')) return arm || !/x86_64|x64/.test(name) ? 'darwin-aarch64' : 'darwin-x86_64';
  if (name.endsWith('.AppImage')) return arm ? 'linux-aarch64' : 'linux-x86_64';
  if (name.endsWith('-setup.exe')) return arm ? 'windows-aarch64' : 'windows-x86_64';
  return null;
}

const assets = JSON.parse(sh(`gh api repos/${repo}/releases/tags/${tag}`)).assets ?? [];
const names = new Set(assets.map((a) => a.name));
const platforms = {};
for (const a of assets) {
  const key = platform(a.name);
  if (!key || !names.has(`${a.name}.sig`)) continue;
  const sig = sh(`gh release download ${tag} -p "${a.name}.sig" -O - --repo ${repo}`).trim();
  platforms[key] = { signature: sig, url: a.browser_download_url };
  console.log(`${key}: ${a.name}`);
}
if (!Object.keys(platforms).length) throw new Error(`no signed bundles on ${tag}`);

const notes = fs.existsSync('RELEASE.md') ? fs.readFileSync('RELEASE.md', 'utf8').trim() : `Facet ${version}`;
fs.writeFileSync('latest.json', JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2));
sh(`gh release upload ${tag} latest.json --repo ${repo} --clobber`);
console.log(`latest.json: ${Object.keys(platforms).length} platforms`);
