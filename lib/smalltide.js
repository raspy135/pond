// SmallTide (github.com/raspy135/SmallTide) runs Inkling-2-Mini on this PC's own GPU: Windows with a 16 GB+
// NVIDIA RTX or AMD RDNA 4 card. Setup offers to install it with SmallTide's own one-line installer and points
// Pond at it; after that (SMALLTIDE_HOME in .env) Pond starts it whenever Pond starts and it isn't running.
// The contract with SmallTide's installer is in docs/smalltide.md.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SMALLTIDE_URL = 'http://127.0.0.1:8000/v1';
export const SMALLTIDE_MODEL = 'inkling-2-mini';
export const SMALLTIDE_CONTEXT = 131072; // 128K: what SmallTide's default 16 GB "monitor" profile grows to
export const SMALLTIDE_INSTALLER = 'https://raw.githubusercontent.com/raspy135/SmallTide/main/scripts/install.ps1';
export const SMALLTIDE_DOWNLOAD_GB = 36;
export const defaultSmalltideHome = () => path.join(os.homedir(), 'smalltide');
const GIB = 2 ** 30;

const run = (cmd, args) => {
  try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 15000, windowsHide: true }); } catch { return { status: -1 }; }
};

// The card SmallTide would run on, or null. Only a quick filter so setup asks the right people;
// SmallTide's own probe has the last word.
export function findSmalltideGpu() {
  if (process.platform !== 'win32') return null;
  const gpus = [];
  // Display adapters with their real memory size (WMI's AdapterRAM stops at 4 GB).
  const ps = "Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}' -f $_.DriverDesc, $_.'HardwareInformation.qwMemorySize' }";
  for (const line of String(run('powershell', ['-NoProfile', '-Command', ps]).stdout || '').split(/\r?\n/)) {
    const [name, bytes] = line.trim().split('|');
    if (name) gpus.push({ name, bytes: Number(bytes) || 0 });
  }
  for (const line of String(run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']).stdout || '').split(/\r?\n/)) {
    const m = line.match(/^(.+?),\s*(\d+)/);
    if (m) gpus.push({ name: m[1].trim(), bytes: Number(m[2]) * 2 ** 20 });
  }
  const supported = (g) => g.bytes >= 15 * GIB && !/Quadro/i.test(g.name)
    && ((/\bRTX\b|\bA100\b/i.test(g.name) && /NVIDIA|GeForce|RTX/i.test(g.name)) || /Radeon.*\b(RX 90[67]0|R9700)\b/i.test(g.name));
  const best = gpus.filter(supported).sort((a, b) => b.bytes - a.bytes)[0];
  return best ? { name: best.name.replace(/^(NVIDIA|AMD)\s+/i, ''), gb: Math.round(best.bytes / GIB) } : null;
}

export async function smalltideUp(timeoutMs = 2000) {
  try {
    const r = await fetch(`${SMALLTIDE_URL}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}

const launcher = (home) => (process.platform === 'win32' ? 'smalltide.cmd' : 'smalltide.sh');
export const smalltideInstalled = (home) => Boolean(home) && existsSync(path.join(home, launcher(home)));

// Runs SmallTide's one-line installer in this console: it detects the card, downloads the matching release into
// SMALLTIDE_DIR, writes a .env tuned to the hardware and fetches the model. SMALLTIDE_NO_SERVE=1 makes it stop
// there instead of starting the server in this console — Pond starts it in the background (startSmalltide).
// true when it finished and left smalltide.cmd.
export function installSmalltide({ home, lang = 'en' }) {
  const src = process.env.SMALLTIDE_INSTALLER || SMALLTIDE_INSTALLER; // a URL, or a local install.ps1 to test with
  const script = /^https?:/i.test(src) ? `irm '${src}' | iex` : `& '${src.replace(/'/g, "''")}'`;
  const env = { ...process.env, SMALLTIDE_DIR: home, SMALLTIDE_NO_SERVE: '1', POND_LANG: lang };
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
    `[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; ${script}`], { stdio: 'inherit', env });
  return r.status === 0 && smalltideInstalled(home);
}

// Starts `smalltide serve` in the background (no window), detached so restarting Pond keeps the model loaded.
export function startSmalltide(home, logFile) {
  if (!smalltideInstalled(home)) return false;
  mkdirSync(path.dirname(logFile), { recursive: true });
  const out = openSync(logFile, 'a');
  const [cmd, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', launcher(home), 'serve']] : ['bash', [launcher(home), 'serve']];
  const child = spawn(cmd, args, { cwd: home, detached: true, windowsHide: true, stdio: ['ignore', out, out] });
  child.on('error', () => {});
  child.unref();
  return true;
}

export async function waitForSmalltide(timeoutMs, onTick = () => {}) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await smalltideUp()) return true;
    onTick();
    await new Promise((r) => setTimeout(r, 3000));
  }
  return false;
}

// Is this base URL the local SmallTide server?
export const isSmalltideUrl = (u) => {
  try { const x = new URL(u); return /^(127\.0\.0\.1|localhost)$/.test(x.hostname) && x.port === '8000'; } catch { return false; }
};
