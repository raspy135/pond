// Copies a Pond's data folder and the user's agent skills into the container's volume (docker compose run --rm
// import). Run inside the container: /import/data is the host's data/ and /import/agent-skills its
// ~/.agents/skills, both read-only, so the originals stay as they are. Refuses to overwrite a volume that already
// has a Pond in it unless given --force.
import { cpSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const DATA = process.env.OPEN_DOTS_DATA_DIR || '/pond/data';
const HOME = process.env.HOME || '/pond/home';
const FROM = '/import/data';
const SKILLS = '/import/agent-skills';
const force = process.argv.includes('--force');

// Left behind: run logs and scratch output that only mean something on the old computer.
const SKIP = new Set(['browser', 'powershell-runs', 'python-runs', 'html-cache-tmp']);
const skip = (name) => SKIP.has(name) || /\.log$/i.test(name) || /^%.*%$/.test(name) || /^python-write-test\./.test(name);

if (!existsSync(FROM) || !readdirSync(FROM).length) {
  console.error(`[import] Nothing at ${FROM}: run it with docker compose run --rm import from Pond's folder.`);
  process.exit(1);
}
if (existsSync(path.join(DATA, 'auth.json')) && !force) {
  console.error(`[import] ${DATA} already has a Pond in it. Add --force to replace it: docker compose run --rm import node scripts/container-import.mjs --force`);
  process.exit(2);
}

mkdirSync(DATA, { recursive: true });
let n = 0;
for (const name of readdirSync(FROM)) {
  if (skip(name)) continue;
  cpSync(path.join(FROM, name), path.join(DATA, name), { recursive: true, force: true });
  n++;
}
console.log(`[import] Copied ${n} items from data/ (artifacts, skills, sessions, memory, settings...) to ${DATA}`);

if (existsSync(SKILLS) && readdirSync(SKILLS).length) {
  const to = path.join(HOME, '.agents', 'skills');
  mkdirSync(to, { recursive: true });
  cpSync(SKILLS, to, { recursive: true, force: true });
  console.log(`[import] Copied your agent skills (${readdirSync(SKILLS).length}) to ${to}`);
} else {
  console.log('[import] No ~/.agents/skills to copy.');
}
console.log('[import] Done. Start Pond with: docker compose up -d');
