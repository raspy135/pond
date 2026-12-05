#!/usr/bin/env node
// Pond probe: lets your Pond run commands on this computer. It connects out to Pond (nothing listens here),
// asks for work, runs it as this user with bash, and sends the output back. Zero dependencies, Node 18+.
//   node probe.mjs pair <pond-url> <code> [name]   pair with Pond (code from Agent Hub › Machines)
//   node probe.mjs run                             connect and work (the pond-probe service runs this)
// Files live in ~/.pond-probe: config.json (Pond's address and this machine's token — keep it private) and
// log.jsonl (every command Pond ran here, with its exit code). Removing the machine in Pond revokes the token;
// stopping the service (systemctl --user stop pond-probe) cuts Pond off at once.
import { spawn, execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VERSION = '0.1.0';
const DIR = process.env.POND_PROBE_DIR || path.join(os.homedir(), '.pond-probe');
const CONFIG = path.join(DIR, 'config.json');
const LOG = path.join(DIR, 'log.jsonl');
const MAX_OUT = 200_000; // characters of stdout / stderr sent back
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[pond-probe ${new Date().toISOString()}]`, ...a);

function gpus() {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000 });
    return out.trim().split('\n').filter(Boolean).map((l) => l.trim());
  } catch { return []; }
}
function osName() {
  try {
    const rel = readFileSync('/etc/os-release', 'utf8');
    const m = rel.match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1];
  } catch { /* not Linux */ }
  return `${os.type()} ${os.release()}`;
}
let infoAt = 0, infoCache = null;
function info() {
  if (infoCache && Date.now() - infoAt < 5 * 60_000) return infoCache;
  infoAt = Date.now();
  infoCache = {
    hostname: os.hostname(), os: osName(), arch: os.arch(), cpus: os.cpus().length,
    memGb: Math.round(os.totalmem() / 2 ** 30), gpus: gpus(), user: os.userInfo().username, home: os.homedir(), version: VERSION,
  };
  return infoCache;
}

async function pair(server, code, name) {
  if (!server || !code) { console.error('usage: node probe.mjs pair <pond-url> <code> [name]'); process.exit(2); }
  server = server.replace(/\/+$/, '');
  const r = await fetch(`${server}/probe/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, name, info: info() }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.token) { console.error(`Pairing failed: ${d.error || `HTTP ${r.status}`}`); process.exit(1); }
  mkdirSync(DIR, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ server, token: d.token, name: d.name }, null, 2));
  try { chmodSync(CONFIG, 0o600); } catch { /* best effort */ }
  console.log(`Paired with Pond as "${d.name}".`);
}

function runShell(cmd) {
  return new Promise((resolve) => {
    const started = Date.now();
    const home = os.homedir();
    const cwd = cmd.cwd ? path.resolve(home, cmd.cwd.replace(/^~(?=$|\/)/, home)) : home;
    if (!existsSync(cwd)) return resolve({ ok: false, exitCode: -1, stdout: '', stderr: `cwd "${cmd.cwd}" does not exist`, durationMs: 0 });
    const child = spawn('bash', ['-lc', cmd.command], { cwd, env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', err = '', killed = false;
    child.stdout.on('data', (b) => { if (out.length < MAX_OUT) out += b; });
    child.stderr.on('data', (b) => { if (err.length < MAX_OUT) err += b; });
    const timer = setTimeout(() => { killed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } }, Math.max(2, Number(cmd.timeoutSec) || 300) * 1000);
    let finished = false;
    const done = (code, e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        ok: !e && code === 0, exitCode: code ?? -1, durationMs: Date.now() - started,
        stdout: out.slice(0, MAX_OUT), stderr: (err + (e ? `\n${e.message}` : '') + (killed ? `\n[pond-probe] stopped after ${cmd.timeoutSec}s` : '')).slice(0, MAX_OUT),
        ...(out.length >= MAX_OUT || err.length >= MAX_OUT ? { truncated: true } : {}),
      });
    };
    child.on('error', (e) => done(-1, e));
    child.on('close', (code) => done(code));
    // A command that leaves something running in the background (nohup … &) keeps the pipes open: finish shortly
    // after bash itself exits instead of waiting for that process.
    child.on('exit', (code) => setTimeout(() => done(code), 500));
  });
}

async function run() {
  let cfg;
  try { cfg = JSON.parse(readFileSync(CONFIG, 'utf8')); } catch { console.error(`Not paired yet: no ${CONFIG}. Run: node probe.mjs pair <pond-url> <code>`); process.exit(2); }
  const auth = { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' };
  say(`connecting to ${cfg.server} as "${cfg.name}"`);
  let backoff = 1000, lastInfo = 0, connected = false;
  for (;;) {
    try {
      const sendInfo = Date.now() - lastInfo > 5 * 60_000;
      const r = await fetch(`${cfg.server}/probe/poll`, { method: 'POST', headers: auth, body: JSON.stringify(sendInfo ? { info: info() } : {}), signal: AbortSignal.timeout(40_000) });
      if (r.status === 401) { say('Pond does not know this machine any more (removed in Agent Hub › Machines). Stopping.'); process.exit(3); }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (sendInfo) lastInfo = Date.now();
      if (!connected) { say('connected'); connected = true; }
      backoff = 1000;
      const { commands = [] } = await r.json();
      for (const cmd of commands) {
        if (cmd.type === 'revoked') { say('removed in Pond. Stopping.'); process.exit(3); }
        if (cmd.type !== 'shell') continue;
        // Run without blocking the next poll: several commands can run at once.
        (async () => {
          const res = await runShell(cmd);
          try { appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), cwd: cmd.cwd || '~', command: cmd.command, exitCode: res.exitCode, ms: res.durationMs })}\n`); } catch { /* log is best effort */ }
          for (let k = 0; k < 5; k++) {
            try {
              const p = await fetch(`${cfg.server}/probe/result`, { method: 'POST', headers: auth, body: JSON.stringify({ id: cmd.id, ...res }), signal: AbortSignal.timeout(30_000) });
              if (p.ok || p.status === 404) break;
            } catch { /* retry */ }
            await sleep(2000 * (k + 1));
          }
        })();
      }
    } catch (e) {
      if (connected) { say(`lost connection (${e.message || e}); retrying`); connected = false; }
      await sleep(backoff);
      backoff = Math.min(30_000, backoff * 2);
    }
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'pair') await pair(args[0], args[1], args[2]);
else if (cmd === 'run') await run();
else if (cmd === 'version') console.log(VERSION);
else { console.error('usage: node probe.mjs pair <pond-url> <code> [name] | run | version'); process.exit(2); }
