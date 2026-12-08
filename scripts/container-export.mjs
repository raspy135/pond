// Copies the container's Pond data back out to this computer (docker compose run --rm export, from
// container-export.bat): /export is the host's data-from-container\ folder; the "pond" volume stays as it is.
// With POND_NATIVE_FS_ROOT set, the copied settings point the file root at that folder (Pond's own folder, which
// its Windows sandbox uses) instead of the container's /files.
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DATA = process.env.OPEN_DOTS_DATA_DIR || '/pond/data';
const TO = '/export';
const ROOT = String(process.env.POND_NATIVE_FS_ROOT || '').trim();

// Left behind: run logs and scratch output that only mean something inside the container.
const SKIP = new Set(['browser', 'powershell-runs', 'python-runs', 'html-cache-tmp', 'sandbox']);
const skip = (name) => SKIP.has(name) || /\.log$/i.test(name);

if (!existsSync(path.join(DATA, 'auth.json'))) {
  console.error(`[export] No Pond in ${DATA}.`);
  process.exit(1);
}
if (!existsSync(TO)) {
  console.error(`[export] Nothing mounted at ${TO}: run it with docker compose run --rm export from Pond's folder.`);
  process.exit(1);
}
if (readdirSync(TO).length) {
  console.error(`[export] ${TO} (data-from-container\\) is not empty — it is never overwritten.`);
  process.exit(2);
}

let n = 0;
for (const name of readdirSync(DATA)) {
  if (skip(name)) continue;
  cpSync(path.join(DATA, name), path.join(TO, name), { recursive: true, force: true });
  n++;
}
console.log(`[export] Copied ${n} items (sessions, memory, artifacts, skills, settings...) out of the container.`);

const settingsFile = path.join(TO, 'settings.json');
if (ROOT && existsSync(settingsFile)) {
  const s = JSON.parse(readFileSync(settingsFile, 'utf8'));
  s.fsRoot = ROOT;
  delete s.shareDir; // follows the file root again
  writeFileSync(settingsFile, JSON.stringify(s, null, 2));
  console.log(`[export] File root set to ${ROOT}.`);
}
