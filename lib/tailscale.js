// Tailscale lets your phone reach Pond from anywhere, privately (only your own devices), over HTTPS — which push
// notifications and installing Pond as an iPhone app need. Setup installs it, signs in, and runs
// `tailscale serve` for Pond's port; requests then arrive through a local proxy, and Pond still asks for the
// password (lib/auth.js treats proxied requests as remote).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

const run = (bin, args, timeout = 10000) => {
  try { return spawnSync(bin, args, { encoding: 'utf8', timeout, windowsHide: true }); } catch { return { status: -1 }; }
};

export function findTailscale() {
  const cands = process.platform === 'win32' ? ['C:\\Program Files\\Tailscale\\tailscale.exe', 'tailscale']
    : process.platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale']
    : ['tailscale'];
  for (const c of cands) {
    if (/[\\/]/.test(c)) { if (existsSync(c)) return c; continue; }
    if (run(c, ['version'], 5000).status === 0) return c;
  }
  return null;
}

export function tailscaleStatus(bin) {
  try { return JSON.parse(run(bin, ['status', '--json']).stdout || ''); } catch { return null; }
}
export const tailscaleRunning = (st) => st?.BackendState === 'Running';
function serveConfig(bin) {
  try { return JSON.parse(run(bin, ['serve', 'status', '--json']).stdout || '{}') || {}; } catch { return {}; }
}
// The https://<this-pc>.<tailnet>.ts.net[:port] address `tailscale serve` passes on to this local port, or ''.
export function servedUrl(bin, port) {
  const target = new RegExp(`(127\\.0\\.0\\.1|localhost):${port}(?!\\d)`);
  for (const [hostPort, web] of Object.entries(serveConfig(bin).Web || {})) {
    if (!Object.values(web?.Handlers || {}).some((h) => target.test(String(h?.Proxy || '')))) continue;
    const [host, p] = hostPort.split(':');
    return `https://${host}${p && p !== '443' ? `:${p}` : ''}`;
  }
  return '';
}
// The HTTPS port to give Pond: 443, unless something else already serves there (8443 then).
export const freeHttpsPort = (bin) => (serveConfig(bin).TCP?.['443'] ? 8443 : 443);

// A tailscale command that may stop to print a page to open (sign-in, "allow HTTPS on your tailnet"):
// shows its output, hands each tailscale.com link to onUrl, and resolves when it ends.
export function runTailscale(bin, args, { sudo = false, onUrl = () => {}, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const [cmd, a] = sudo ? ['sudo', [bin, ...args]] : [bin, args];
    let child;
    try { child = spawn(cmd, a, { stdio: ['inherit', 'pipe', 'pipe'], windowsHide: true }); } catch (err) { resolve({ ok: false, out: String(err.message || err) }); return; }
    let out = '';
    const seen = new Set();
    const onData = (d) => {
      const t = d.toString();
      out += t;
      process.stdout.write(t);
      for (const m of t.matchAll(/https:\/\/login\.tailscale\.com\/\S+/g)) if (!seen.has(m[0])) { seen.add(m[0]); onUrl(m[0]); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, out: String(err.message || err) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, out }); });
  });
}

// Installs Tailscale where that can be done from here. true when the CLI is there afterwards.
export function installTailscale() {
  if (process.platform === 'win32') {
    spawnSync('winget', ['install', '-e', '--id', 'Tailscale.Tailscale', '--accept-source-agreements', '--accept-package-agreements'], { stdio: 'inherit' });
  } else if (process.platform === 'linux') {
    spawnSync('sh', ['-c', 'curl -fsSL https://tailscale.com/install.sh | sh'], { stdio: 'inherit' }); // asks for sudo
  }
  return Boolean(findTailscale());
}
