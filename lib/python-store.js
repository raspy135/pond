// The Microsoft Store's Python can't be used in Pond's Windows sandbox: it lives in the protected WindowsApps
// folder and starts through an app alias that an AppContainer can't open ("No Python at …", exit code 103).
// Setup picks another Python for .venv, and run_python says what to do when there is only this one.
// (The Python Install Manager also comes from the Store, but the Pythons it installs are ordinary ones.)
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STORE = /[\\/]WindowsApps[\\/]PythonSoftwareFoundation\.Python\.3/i;
export const isStorePath = (p) => STORE.test(String(p || ''));

// Asks the interpreter itself: `python`, `py -3` and a .venv don't show in their path where they come from.
export function isStorePython(bin, prefixArgs = []) {
  if (process.platform !== 'win32') return false;
  if (isStorePath(bin)) return true;
  try {
    const r = spawnSync(bin, [...prefixArgs, '-c', 'import sys; print(sys.base_prefix)'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    return isStorePath(r.stdout);
  } catch { return false; }
}

// python.org's Pythons (also winget's Python.Python.3.x), newest first: installed for the user or for everyone,
// on PATH or not.
export function installedPythons({ localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), programFiles = process.env.ProgramFiles || 'C:\\Program Files' } = {}) {
  const minor = (p) => Number(path.basename(path.dirname(p)).match(/^Python3(\d+)/i)?.[1] || 0);
  return [path.join(localAppData, 'Programs', 'Python'), programFiles].flatMap((dir) => {
    try { return readdirSync(dir).filter((n) => /^Python3\d+$/i.test(n)).map((n) => path.join(dir, n, 'python.exe')).filter((p) => existsSync(p)); } catch { return []; }
  }).sort((a, b) => minor(b) - minor(a));
}
