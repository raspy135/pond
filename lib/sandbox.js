// Pond's sandbox on Windows for run_python and run_powershell: the command runs in an AppContainer
// (lib/appcontainer_sandbox.py, started with Pond's Python) that can read and write only Pond's file root and
// the run's own folder, read the Python install and .venv, and reach the internet and the local network — not
// the rest of the user's files, Pond's .env and data/, or other programs on this computer. The local model
// servers Pond is configured with are the exception: they are relayed in (lib/sandbox_forward.py), so
// http://127.0.0.1:<port> still works from Python. Each Pond (a family member's too) has its own container,
// named from its data folder. The rest of this computer is reached through its probe (run_on_machine).
// POND_SANDBOX=off in .env turns it off.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';
import { DATA, ROOT } from './storage.js';
import { IN_CONTAINER } from './container.js';
import { getLlmConfig } from './llm-config.js';

const RUNNER = path.join(ROOT, 'lib', 'appcontainer_sandbox.py');
const HOME = path.join(DATA, 'sandbox');
export const SANDBOX_NAME = `pond.sb.${createHash('sha1').update(path.resolve(DATA).toLowerCase()).digest('hex').slice(0, 12)}`;

export function sandboxActive() {
  return process.platform === 'win32' && !IN_CONTAINER && CONFIG.sandbox !== false && existsSync(RUNNER);
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
// Ports on this computer the sandbox may reach: the model servers in Pond's model settings, plus
// POND_SANDBOX_FORWARD (comma-separated ports) for other local servers the user wants scripts to use.
export async function sandboxForwardPorts() {
  const ports = new Set();
  const add = (url) => {
    try {
      const u = new URL(String(url));
      if (LOOPBACK.has(u.hostname)) ports.add(Number(u.port) || (u.protocol === 'https:' ? 443 : 80));
    } catch { /* not a URL */ }
  };
  add(CONFIG.baseUrl);
  try {
    const cfg = await getLlmConfig();
    for (const p of Object.values(cfg?.profiles || {})) if (p?.baseUrl) add(p.baseUrl);
  } catch { /* no model settings yet */ }
  for (const s of String(process.env.POND_SANDBOX_FORWARD || '').split(/[\s,]+/)) {
    if (/^\d{1,5}$/.test(s)) ports.add(Number(s));
  }
  ports.delete(Number(CONFIG.port)); // never Pond itself
  return [...ports].filter((p) => p > 0 && p < 65536);
}

// The command line that runs `bin args` in the sandbox: { bin, args } for spawn. python = { bin, prefixArgs, site }
// from detectPython() (the runner itself runs outside the sandbox with it).
export async function sandboxCommand({ python, bin, args, rw = [], rx = [] }) {
  const ports = await sandboxForwardPorts();
  const venv = path.join(ROOT, '.venv');
  return {
    bin: python.bin,
    args: [
      ...(python.prefixArgs || []), RUNNER, 'run', '--name', SANDBOX_NAME, '--home', HOME,
      '--root', CONFIG.fsRoot, // the sandbox's "container folder"; a previous root loses its access
      ...(python.site ? ['--site', python.site] : []),
      ...rw.filter(Boolean).flatMap((d) => ['--rw', d]),
      ...[...rx, existsSync(venv) ? venv : null].filter(Boolean).flatMap((d) => ['--rx', d]),
      ...ports.flatMap((p) => ['--forward', String(p)]),
      '--', bin, ...args,
    ],
  };
}

export const SANDBOX_DENIED_HINT = "Pond's sandbox blocked it: run_python and run_powershell can use only the file root "
  + '(and the run folder), the internet and the local network. For anything else on this computer — other folders, '
  + 'installed apps, services, the registry, other local servers — use run_on_machine with this computer\'s probe, '
  + 'or tell the user what to run.';
