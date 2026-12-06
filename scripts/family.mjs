#!/usr/bin/env node
// Pond for the family: each person gets their own Pond in its own container — their own login, data, files and
// Pond Share — on this computer, next to yours. Their Pond has no probe on this computer (POND_LOCAL_PROBE=off):
// it reaches only the machines they pair themselves, like their own Mac. Run through family-add.bat / family-remove.bat / family-list.bat
// (or node scripts/family.mjs add|remove|list [name]). Needs Docker Desktop; Tailscale makes it reachable from
// their devices.
//
//   add <name>      new Pond: free port, its own volume, files in ~/Pond Family/<name>, a login password,
//                   served over Tailscale HTTPS (ports 8443 and 10000 — Tailscale allows those two besides 443)
//   remove <name>   stops it and its Tailscale address; its data stays (add <name> brings it back).
//                   remove <name> --delete-data also deletes its data (its files folder stays).
//   list            everyone, with address and state
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAMILY = path.join(ROOT, 'family');
const WIN = process.platform === 'win32';
const HTTPS_PORTS = [8443, 10000];

const say = (s = '') => console.log(s);
const fail = (s) => { console.error(`\n  ${s}\n`); process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, ...opts });
const envPath = (name) => path.join(FAMILY, name, '.env');
const readEnv = (file) => {
  const out = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].replace(/\s+#.*$/, '').replace(/^(["'])(.*)\1$/, '$2').trim();
  }
  return out;
};
const writeEnv = (file, obj) => writeFileSync(file, `${Object.entries(obj).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
const members = () => (existsSync(FAMILY) ? readdirSync(FAMILY).filter((n) => existsSync(envPath(n))) : []);
const compose = (name, args, opts) => run('docker', ['compose', '-p', `pond-${name}`, '--env-file', `family/${name}/.env`, ...args], opts);

function docker() {
  if (run('docker', ['info']).status === 0) return;
  if (WIN) {
    say('  Starting Docker Desktop...');
    spawnSync('cmd.exe', ['/c', 'start', '', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe')]);
    for (let i = 0; i < 60; i++) { spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},2000)']); if (run('docker', ['info']).status === 0) return; }
  }
  fail('Docker is not running. Install / start Docker Desktop and try again.');
}

function tailscale() {
  const cands = WIN ? ['tailscale', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] : ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  for (const c of cands) if (run(c, ['version']).status === 0) return c;
  return null;
}
function tailnetName(ts) {
  try { return String(JSON.parse(run(ts, ['status', '--json']).stdout).Self.DNSName || '').replace(/\.$/, ''); } catch { return ''; }
}
function servedHttpsPorts(ts) {
  try { return Object.keys(JSON.parse(run(ts, ['serve', 'status', '--json']).stdout || '{}').TCP || {}).map(Number); } catch { return []; }
}

const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer().once('error', () => resolve(false)).once('listening', () => s.close(() => resolve(true)));
  s.listen(port, '0.0.0.0');
});

async function waitUp(port) {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) }); return true; } catch { await new Promise((r) => setTimeout(r, 2000)); }
  }
  return false;
}

async function askName(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question(prompt)).trim();
  rl.close();
  return a;
}
const checkName = (name) => {
  name = String(name || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,19}$/.test(name)) fail('Use a short name: letters, digits and -, starting with a letter (e.g. "wife", "kenta").');
  return name;
};

async function add(name) {
  name = checkName(name || await askName('  Name for the new Pond (e.g. wife): '));
  docker();
  const dir = path.join(FAMILY, name);
  const file = envPath(name);
  const again = existsSync(file);
  const ts = tailscale();
  let env;
  let password = '';

  if (again) {
    env = readEnv(file);
    say(`  ${name} already has a Pond: starting it again.`);
  } else {
    const mine = readEnv(path.join(ROOT, '.env'));
    const taken = new Set([Number(mine.PORT) || 8787, ...members().map((m) => Number(readEnv(envPath(m)).PORT))]);
    let port = 8788;
    while (taken.has(port) || !(await portFree(port))) port++;
    const files = path.join(os.homedir(), 'Pond Family', name);
    mkdirSync(files, { recursive: true });
    password = randomBytes(9).toString('base64url');
    // The model and search settings are shared; everything personal (email, calendar, machines) is theirs to set up.
    const shared = Object.fromEntries(Object.entries(mine).filter(([k]) => /^(OPENAI_|MODEL$|FAST_MODEL$|SEARCH_|DEEPSEEK_|TAVILY_|SEARXNG_|USER_LOCATION$|POND_LANG$|GOOGLE_TTS_)/.test(k)));
    env = {
      ...shared,
      PORT: port,
      POND_ENV_FILE: `family/${name}/.env`,
      POND_FILES_DIR: files,
      POND_SHARE_SUBDIR: 'Pond Share',
      POND_BIND: '127.0.0.1',
      POND_LOCAL_PROBE: 'off', // this computer is yours: their Pond never gets a probe on it
      POND_PASSWORD: password,
    };
    mkdirSync(dir, { recursive: true });
  }

  // Their address: https://<this computer>.<tailnet>.ts.net:<8443|10000>, through Tailscale Serve.
  let url = env.POND_PUBLIC_URL || '';
  if (!url && ts) {
    const host = tailnetName(ts);
    const used = new Set([...servedHttpsPorts(ts), ...members().map((m) => Number(readEnv(envPath(m)).POND_HTTPS_PORT)).filter(Boolean)]);
    const https = HTTPS_PORTS.find((p) => !used.has(p));
    if (host && https) {
      const r = run(ts, ['serve', '--bg', `--https=${https}`, `http://127.0.0.1:${env.PORT}`]);
      if (r.status === 0) { url = `https://${host}:${https}`; env.POND_HTTPS_PORT = https; env.POND_PUBLIC_URL = url; }
      else say(`  Tailscale Serve did not take it: ${(r.stderr || r.stdout).trim().split('\n')[0]}`);
    } else if (host) say('  Tailscale has no HTTPS port left (8443 and 10000 are taken): reachable on this computer only.');
  } else if (url && ts && env.POND_HTTPS_PORT) {
    run(ts, ['serve', '--bg', `--https=${env.POND_HTTPS_PORT}`, `http://127.0.0.1:${env.PORT}`]);
  }
  writeEnv(file, env);

  say(`  Starting ${name}'s Pond (port ${env.PORT})...`);
  const up = compose(name, ['up', '-d'], { stdio: 'inherit' });
  if (up.status !== 0) fail('docker compose up failed (see above).');
  if (!(await waitUp(env.PORT))) fail(`It did not answer on port ${env.PORT}. See: docker compose -p pond-${name} logs`);
  if (password) { delete env.POND_PASSWORD; writeEnv(file, env); } // it is in their Pond now, not in a file

  say('');
  say('  ─────────────────────────────────────────────────────');
  say(`  ${name}'s Pond is running.`);
  say(`    Open:      ${url || `http://localhost:${env.PORT}`}${url ? '' : '   (this computer only — install Tailscale to reach it from their devices)'}`);
  if (password) say(`    Password:  ${password}      (shown once — they can change it in Agent Hub › Sentinel)`);
  say(`    Files:     ${env.POND_FILES_DIR}`);
  say('    Their own computer (e.g. a Mac): Agent Hub › Machines › Add a machine gives the one-line installer.');
  if (url) say('    Their devices must be on your tailnet, or share this computer with them in the Tailscale admin console.');
  say('  ─────────────────────────────────────────────────────');
}

async function remove(name, deleteData) {
  name = checkName(name || await askName('  Which Pond to stop? '));
  if (!existsSync(envPath(name))) fail(`No Pond named "${name}". Run family-list.bat to see them.`);
  docker();
  const env = readEnv(envPath(name));
  compose(name, ['down', ...(deleteData ? ['-v'] : [])], { stdio: 'inherit' });
  const ts = tailscale();
  if (ts && env.POND_HTTPS_PORT) run(ts, ['serve', `--https=${env.POND_HTTPS_PORT}`, 'off']);
  if (deleteData) {
    rmSync(path.join(FAMILY, name), { recursive: true, force: true });
    say(`  ${name}'s Pond and its data are deleted. Their files stay in ${env.POND_FILES_DIR}.`);
  } else {
    if (env.POND_HTTPS_PORT) { delete env.POND_HTTPS_PORT; delete env.POND_PUBLIC_URL; writeEnv(envPath(name), env); }
    say(`  ${name}'s Pond is stopped; its data is kept. family-add.bat ${name} starts it again.`);
  }
}

function list() {
  const names = members();
  if (!names.length) { say('  No family Ponds yet. family-add.bat makes one.'); return; }
  for (const n of names) {
    const env = readEnv(envPath(n));
    const running = run('docker', ['compose', '-p', `pond-${n}`, '--env-file', `family/${n}/.env`, 'ps', '-q']).stdout.trim() ? 'running' : 'stopped';
    say(`  ${n.padEnd(12)} ${running.padEnd(8)} port ${env.PORT}  ${env.POND_PUBLIC_URL || ''}`);
  }
}

const [cmd, name, ...rest] = process.argv.slice(2);
if (cmd === 'add') await add(name);
else if (cmd === 'remove') await remove(name, rest.includes('--delete-data') || name === '--delete-data');
else if (cmd === 'list') list();
else say('  node scripts/family.mjs add <name> | remove <name> [--delete-data] | list');
