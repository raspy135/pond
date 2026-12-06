#!/usr/bin/env node
// Pond probe: lets your Pond work on this computer. It connects out to Pond (nothing listens here), asks for work,
// does it as this user and sends the result back. Zero dependencies, Node 18+. Linux, macOS and Windows.
//   node probe.mjs pair <pond-url> <code> [name]   pair with Pond (code from Agent Hub › Machines)
//   node probe.mjs run                             connect and work (the probe service runs this)
//   node probe.mjs supervise                       run, and start again if it stops (Windows logon task)
// Work is a shell script (bash; PowerShell on Windows) or Python, in the foreground or as a background job, or a
// message for an MCP server on this machine: Pond sends
// the server's command with each message, the probe starts it on first use and passes messages through.
// Files live in ~/.pond-probe (Windows: %LOCALAPPDATA%\PondProbe): config.json (Pond's address and this machine's
// token — keep it private) and log.jsonl (every command Pond ran here). Removing the machine in Pond revokes the
// token; stopping the service cuts Pond off at once.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, chmodSync, existsSync, rmSync, openSync, closeSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = '0.3.0';
const WIN = process.platform === 'win32';
const DIR = process.env.POND_PROBE_DIR || (WIN ? path.join(process.env.LOCALAPPDATA || os.homedir(), 'PondProbe') : path.join(os.homedir(), '.pond-probe'));
const CONFIG = path.join(DIR, 'config.json');
const LOG = path.join(DIR, 'log.jsonl');
const MAX_OUT = 200_000; // characters of stdout / stderr sent back
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[pond-probe ${new Date().toISOString()}]`, ...a);
const log = (entry) => { try { appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); } catch { /* best effort */ } };

function gpus() {
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu', '--format=csv,noheader'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return out.trim().split('\n').filter(Boolean).map((l) => l.trim());
  } catch { return []; }
}
function osName() {
  if (WIN) { try { return os.version(); } catch { return `Windows ${os.release()}`; } }
  try {
    const m = readFileSync('/etc/os-release', 'utf8').match(/^PRETTY_NAME="?([^"\n]+)"?/m);
    if (m) return m[1];
  } catch { /* not Linux */ }
  if (process.platform === 'darwin') {
    try { return `macOS ${execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim()}`; } catch { /* fall through */ }
  }
  return `${os.type()} ${os.release()}`;
}
let infoAt = 0, infoCache = null;
function info() {
  if (infoCache && Date.now() - infoAt < 5 * 60_000) return infoCache;
  infoAt = Date.now();
  infoCache = {
    hostname: os.hostname(), os: osName(), arch: os.arch(), cpus: os.cpus().length, memGb: Math.round(os.totalmem() / 2 ** 30),
    gpus: gpus(), user: os.userInfo().username, home: os.homedir(), version: VERSION, platform: process.platform, shell: WIN ? 'powershell' : 'bash',
  };
  return infoCache;
}

async function pair(server, code, name) {
  if (!server || !code) { console.error('usage: node probe.mjs pair <pond-url> <code> [name]'); process.exit(2); }
  server = server.replace(/\/+$/, '');
  const local = String(code).toUpperCase() === 'LOCAL'; // the PC Pond itself runs on: no code needed
  const r = await fetch(`${server}/probe/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(local ? { 'X-Pond-Probe': 'local' } : {}) }, body: JSON.stringify({ code, name, info: info() }) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.token) { console.error(`Pairing failed: ${d.error || `HTTP ${r.status}`}`); process.exit(1); }
  mkdirSync(DIR, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify({ server, token: d.token, name: d.name }, null, 2));
  try { chmodSync(CONFIG, 0o600); } catch { /* best effort (Windows: the folder is the user's own) */ }
  console.log(`Paired with Pond as "${d.name}".`);
}

// End a process and everything it started.
function killTree(child) {
  if (!child?.pid) return;
  if (WIN) { spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }); return; }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

// ---------- shell, Python and background jobs ----------
const homeCwd = (c) => { const home = os.homedir(); return c ? path.resolve(home, String(c).replace(/^~(?=$|[\\/])/, home)) : home; };
let pythonBin; // found once: python3, python or py
function findPython() {
  if (pythonBin !== undefined) return pythonBin;
  for (const b of WIN ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const r = spawnSync(b, ['-c', 'import sys; print(sys.version_info[0])'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && String(r.stdout).trim() === '3') return (pythonBin = b);
  }
  return (pythonBin = null);
}
// The program for a piece of work: a script file in DIR/runs (removed afterwards), and how to run it.
function program(cmd) {
  mkdirSync(path.join(DIR, 'runs'), { recursive: true });
  const base = path.join(DIR, 'runs', String(cmd.id || Date.now()));
  if (cmd.type === 'python') {
    const py = findPython();
    if (!py) return { error: 'Python 3 is not installed on this machine.' };
    const file = `${base}.py`;
    writeFileSync(file, String(cmd.code || ''), 'utf8');
    return { bin: py, args: ['-X', 'utf8', file], file, env: { PYTHONIOENCODING: 'utf-8' } };
  }
  if (WIN) {
    // A .ps1 file (UTF-8 with BOM) so several lines and Japanese text work; output in UTF-8.
    const file = `${base}.ps1`;
    writeFileSync(file, `﻿$ProgressPreference='SilentlyContinue'; try { [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}\n${cmd.command}\n`, 'utf8');
    return { bin: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], file };
  }
  return { bin: 'bash', args: ['-lc', String(cmd.command || '')] };
}

function runForeground(cmd) {
  return new Promise((resolve) => {
    const started = Date.now();
    const cwd = homeCwd(cmd.cwd);
    if (!existsSync(cwd)) return resolve({ ok: false, exitCode: -1, stdout: '', stderr: `cwd "${cmd.cwd}" does not exist`, durationMs: 0 });
    const prog = program(cmd);
    if (prog.error) return resolve({ ok: false, exitCode: -1, stdout: '', stderr: prog.error, durationMs: 0 });
    const child = spawn(prog.bin, prog.args, { cwd, env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8', ...(prog.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'], detached: !WIN, windowsHide: true });
    let out = '', err = '', killed = false, finished = false;
    child.stdout.on('data', (b) => { if (out.length < MAX_OUT) out += b; });
    child.stderr.on('data', (b) => { if (err.length < MAX_OUT) err += b; });
    const timer = setTimeout(() => { killed = true; killTree(child); }, Math.max(2, Number(cmd.timeoutSec) || 300) * 1000);
    const done = (code, e) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (prog.file) { try { rmSync(prog.file, { force: true }); } catch { /* left behind */ } }
      resolve({
        ok: !e && code === 0, exitCode: code ?? -1, durationMs: Date.now() - started,
        stdout: out.slice(0, MAX_OUT), stderr: (err + (e ? `\n${e.message}` : '') + (killed ? `\n[pond-probe] stopped after ${cmd.timeoutSec}s` : '')).slice(0, MAX_OUT),
        ...(out.length >= MAX_OUT || err.length >= MAX_OUT ? { truncated: true } : {}),
      });
    };
    child.on('error', (e) => done(-1, e));
    child.on('close', (code) => done(code));
    // A command that leaves something running in the background keeps the pipes open: finish shortly after the shell
    // itself exits instead of waiting for that process.
    child.on('exit', (code) => setTimeout(() => done(code), 500));
  });
}

// Background jobs (dev servers, watchers, long runs): output goes to DIR/jobs/<id>.log; Pond checks or stops them
// by id. They live as long as this probe does (like Pond's own background jobs).
const jobs = new Map(); // id -> { child, label, log, startedAt, exitCode, timer }
const tail = (file, n = 6000) => { try { const t = readFileSync(file, 'utf8'); return t.length > n ? `…${t.slice(-n)}` : t; } catch { return ''; } };
const jobView = (id, j) => ({ job: id, label: j.label, running: j.exitCode === undefined, exitCode: j.exitCode, startedAt: new Date(j.startedAt).toISOString(), output: tail(j.log) });
async function startBackground(cmd) {
  const cwd = homeCwd(cmd.cwd);
  if (!existsSync(cwd)) return { error: `cwd "${cmd.cwd}" does not exist` };
  const prog = program(cmd);
  if (prog.error) return { error: prog.error };
  mkdirSync(path.join(DIR, 'jobs'), { recursive: true });
  const id = String(cmd.id);
  const logFile = path.join(DIR, 'jobs', `${id}.log`);
  const fd = openSync(logFile, 'a');
  const child = spawn(prog.bin, prog.args, { cwd, env: { ...process.env, LANG: process.env.LANG || 'C.UTF-8', ...(prog.env || {}) }, stdio: ['ignore', fd, fd], detached: !WIN, windowsHide: true });
  closeSync(fd);
  const j = { child, label: String(cmd.command || cmd.code || '').split('\n')[0].slice(0, 120), log: logFile, startedAt: Date.now(), exitCode: undefined };
  j.timer = setTimeout(() => killTree(child), Math.max(10, Number(cmd.timeoutSec) || 3600) * 1000);
  child.on('exit', (code) => { j.exitCode = code ?? -1; clearTimeout(j.timer); if (prog.file) { try { rmSync(prog.file, { force: true }); } catch { /* left */ } } });
  child.on('error', (e) => { j.exitCode = -1; appendFileSync(logFile, `\n${e.message}\n`); });
  jobs.set(id, j);
  await sleep(3000); // the first output, like Pond's own background jobs
  return { ok: true, background: true, pid: child.pid, ...jobView(id, j) };
}
function jobRequest(cmd) {
  if (cmd.job === 'list') return { jobs: [...jobs].map(([id, j]) => ({ ...jobView(id, j), output: undefined })) };
  const j = jobs.get(String(cmd.job));
  if (!j) return { error: `No background job "${cmd.job}" on this machine (jobs are forgotten when its probe restarts).` };
  if (cmd.stop && j.exitCode === undefined) { killTree(j.child); }
  return jobView(String(cmd.job), j);
}
const stopAllJobs = () => { for (const j of jobs.values()) if (j.exitCode === undefined) killTree(j.child); };

// ---------- MCP servers on this machine ----------
const mcp = new Map(); // server name -> { proc, key, pending: Map(id -> resolve), buf, stderr }
function stopMcp(name) {
  const m = mcp.get(name);
  if (!m) return;
  mcp.delete(name);
  killTree(m.proc);
  for (const [, done] of m.pending) done({ error: 'MCP server stopped' });
}
function startMcp(name, config) {
  const args = Array.isArray(config.args) ? config.args.map(String) : [];
  const command = String(config.command || '');
  const viaCmd = WIN && /^(npx|npm|uvx|pnpm)(\.cmd)?$/i.test(command); // .cmd launchers need cmd.exe on Windows
  const proc = spawn(viaCmd ? 'cmd.exe' : command, viaCmd ? ['/d', '/c', command, ...args] : args, {
    cwd: os.homedir(), env: { ...process.env, ...(config.env || {}) }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !WIN,
  });
  const m = { proc, key: JSON.stringify(config), pending: new Map(), buf: '', stderr: '' };
  proc.stdout.on('data', (chunk) => {
    m.buf += chunk.toString('utf8');
    const lines = m.buf.split('\n');
    m.buf = lines.pop() ?? '';
    for (const raw of lines) {
      if (!raw.trim()) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch { continue; }
      if (msg.id !== undefined && m.pending.has(msg.id)) { const done = m.pending.get(msg.id); m.pending.delete(msg.id); done({ ok: true, message: msg }); }
    }
  });
  proc.stderr.on('data', (c) => { m.stderr = (m.stderr + c.toString('utf8')).slice(-1000); });
  const fail = (why) => {
    if (mcp.get(name) === m) mcp.delete(name);
    for (const [, done] of m.pending) done({ error: why });
    m.pending.clear();
  };
  proc.on('error', (e) => fail(`MCP server "${name}" failed to start: ${e.message}`));
  proc.on('exit', (code) => fail(`MCP server "${name}" exited (code ${code})${m.stderr.trim() ? `: ${m.stderr.trim().split(/\r?\n/).slice(-2).join(' | ')}` : ''}`));
  mcp.set(name, m);
  log({ mcp: name, started: [command, ...args].join(' ').slice(0, 300) });
  return m;
}
function mcpMessage(cmd) {
  return new Promise((resolve) => {
    const name = String(cmd.server || '');
    const msg = cmd.message;
    if (!name || !msg || typeof msg !== 'object') return resolve({ error: 'bad MCP message' });
    let m = mcp.get(name);
    if (m && m.key !== JSON.stringify(cmd.config || {})) { stopMcp(name); m = null; } // its command changed in Pond
    if (!m) {
      // A fresh server must be initialized first: tell Pond, which then sends initialize again.
      if (msg.method !== 'initialize') return resolve({ error: 'mcp_not_running' });
      if (!cmd.config?.command) return resolve({ error: 'no command for this MCP server' });
      m = startMcp(name, cmd.config);
    }
    if (!m.proc.stdin.writable) return resolve({ error: 'mcp_not_running' });
    if (msg.id === undefined) { m.proc.stdin.write(`${JSON.stringify(msg)}\n`); return resolve({ ok: true }); } // a notification
    const timer = setTimeout(() => { m.pending.delete(msg.id); resolve({ error: `MCP ${msg.method} timed out` }); }, Math.max(5, Number(cmd.timeoutSec) || 60) * 1000);
    m.pending.set(msg.id, (r) => { clearTimeout(timer); resolve(r); });
    m.proc.stdin.write(`${JSON.stringify(msg)}\n`);
    if (msg.method === 'tools/call') log({ mcp: name, tool: msg.params?.name });
  });
}
const stopAllMcp = () => { for (const name of [...mcp.keys()]) stopMcp(name); };
process.on('exit', () => { stopAllMcp(); stopAllJobs(); });

// ---------- removed in Pond: uninstall ----------
// Deletes the probe's folder (its token, log and any Node it brought) and whatever starts it: the systemd user
// service, the launchd agent, or the Windows Startup launcher. Node installed with nvm stays (other things may use it).
// With POND_PROBE_DIR set (tests, custom installs) only that folder goes.
function uninstall() {
  say('removed in Pond: uninstalling');
  stopAllMcp();
  const custom = Boolean(process.env.POND_PROBE_DIR);
  try {
    if (WIN) {
      if (!custom) rmSync(path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Pond probe.vbs'), { force: true });
      // The folder holds this script and maybe the node.exe running it: delete it a moment after this process ends.
      spawn('cmd.exe', ['/d', '/c', `ping -n 4 127.0.0.1 >nul & rmdir /s /q "${DIR}"`], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      rmSync(DIR, { recursive: true, force: true });
      if (!custom && process.platform === 'darwin') {
        rmSync(path.join(os.homedir(), 'Library', 'LaunchAgents', 'net.pond.probe.plist'), { force: true });
        spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/net.pond.probe`]); // ends this process too
      } else if (!custom) {
        const unit = path.join(os.homedir(), '.config', 'systemd', 'user', 'pond-probe.service');
        if (existsSync(unit)) {
          spawnSync('systemctl', ['--user', 'disable', 'pond-probe']);
          rmSync(unit, { force: true });
          spawnSync('systemctl', ['--user', 'daemon-reload']);
          spawnSync('systemctl', ['--user', 'stop', '--no-block', 'pond-probe']); // stopped on purpose: no restart
        }
      }
    }
  } catch (e) { say(`uninstall: ${e.message || e}`); }
  process.exit(3);
}

// ---------- the loop ----------
async function handle(cmd) {
  if (cmd.type === 'shell' || cmd.type === 'python') {
    const what = cmd.type === 'python' ? { python: String(cmd.code || '').slice(0, 2000) } : { command: cmd.command };
    if (cmd.background) {
      const res = await startBackground(cmd);
      log({ cwd: cmd.cwd || '~', ...what, background: res.job || null, error: res.error });
      return res;
    }
    const res = await runForeground(cmd);
    log({ cwd: cmd.cwd || '~', ...what, exitCode: res.exitCode, ms: res.durationMs });
    return res;
  }
  if (cmd.type === 'job') return jobRequest(cmd);
  if (cmd.type === 'mcp') return mcpMessage(cmd);
  if (cmd.type === 'mcp_stop') { stopMcp(String(cmd.server || '')); return { ok: true }; }
  return { error: `unknown work type "${cmd.type}"` };
}

let updating = false;
async function selfUpdate(cfg, version) {
  try {
    const r = await fetch(`${cfg.server}/probe/probe.mjs`, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const code = await r.text();
    if (!code.includes(`const VERSION = '${version}'`)) throw new Error('unexpected file');
    const self = fileURLToPath(import.meta.url);
    const next = path.join(path.dirname(self), 'probe.next.mjs'); // .mjs, so --check reads it as a module
    writeFileSync(next, code);
    const check = spawnSync(process.execPath, ['--check', next], { windowsHide: true });
    rmSync(next, { force: true });
    if (check.status !== 0) throw new Error('the new probe does not parse');
    writeFileSync(self, code);
    say(`updated to ${version}; restarting`);
    log({ updated: version });
    stopAllMcp();
    process.exit(75);
  } catch (e) {
    say(`update to ${version} failed: ${e.message || e}`);
    setTimeout(() => { updating = false; }, 10 * 60_000); // try again later
  }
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
      if (r.status === 401) {
        const why = await r.json().catch(() => ({}));
        if (why.revoked) uninstall(); // removed in Agent Hub › Machines while this probe was away
        say('Pond does not know this machine (its data may have been reset). Stopping; pair again to come back.');
        process.exit(3);
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (sendInfo) lastInfo = Date.now();
      if (!connected) { say('connected'); connected = true; }
      backoff = 1000;
      const { commands = [], version } = await r.json();
      // Pond serves a newer (or older) probe: take it and restart (the service starts the new one; exit 75).
      if (version && version !== VERSION && !updating && !commands.length) { updating = true; selfUpdate(cfg, version); }
      for (const cmd of commands) {
        if (cmd.type === 'revoked') uninstall();
        // Without blocking the next poll: several pieces of work can run at once.
        (async () => {
          const res = await handle(cmd).catch((e) => ({ error: String(e?.message || e) }));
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

// Keep `run` going: start it again if it stops, unless Pond removed this machine (exit 3).
async function supervise() {
  const self = fileURLToPath(import.meta.url);
  for (;;) {
    const code = await new Promise((resolve) => {
      const c = spawn(process.execPath, [self, 'run'], { stdio: 'inherit', windowsHide: true });
      c.on('exit', (x) => resolve(x));
      c.on('error', () => resolve(1));
    });
    if (code === 3 || code === 2) process.exit(code);
    await sleep(5000);
  }
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'pair') await pair(args[0], args[1], args[2]);
else if (cmd === 'run') await run();
else if (cmd === 'supervise') await supervise();
else if (cmd === 'version') console.log(VERSION);
else { console.error('usage: node probe.mjs pair <pond-url> <code> [name] | run | supervise | version'); process.exit(2); }
