// Which folders can be Pond's file root when the Windows sandbox is on (lib/sandbox.js). The sandbox may write
// everything in the file root, and read_file / write_file too, so it must not hold a Pond: not its program, .env
// or data — this one's or another one's on this computer. Windows ignores case, so an install in ~\pond (the
// installer's default) and a file root of ~\Pond (the default of v0.6.0 to v0.7.7) are one folder.
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, ROOT } from './storage.js';

// Folders of an install that are Pond's own; any other folder someone made inside it can be a file root.
const OWN = new Set(['.git', '.github', '.venv', 'data', 'docs', 'lib', 'node_modules', 'plugins', 'probe', 'public', 'scripts', 'skills', 'test']);

const real = (p) => { try { return realpathSync.native(p); } catch { return path.resolve(p); } };
export function inside(p, root) {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
const isInstall = (dir) => existsSync(path.join(dir, 'server.js')) && existsSync(path.join(dir, 'lib', 'appcontainer_sandbox.py'));

// The Pond folder that `root` would open to the sandbox, or '' when it can be the file root.
export function rootConflict(root, { app = ROOT, data = DATA } = {}) {
  const r = real(root);
  const a = real(app), d = real(data);
  if (inside(a, r)) return a;
  if (inside(d, r) || inside(r, d)) return d;
  for (let dir = r; ; dir = path.dirname(dir)) {
    if (path.relative(dir, a) === '' || isInstall(dir)) {
      const top = path.relative(dir, r).split(path.sep)[0].toLowerCase();
      if (!top || OWN.has(top)) return dir;
    }
    if (path.dirname(dir) === dir) return '';
  }
}

// The file root of an install that has none set: a folder of Pond's own that is no Pond's program folder.
export function defaultFileRoot(home = os.homedir(), where = {}) {
  return ['PondFiles', 'Pond Files', 'PondWorkspace'].map((n) => path.join(home, n)).find((p) => !rootConflict(p, where))
    || path.join(home, 'PondFiles');
}
