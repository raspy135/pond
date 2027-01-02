// Telling the Microsoft Store's Python (can't run in Pond's Windows sandbox) from the others.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isStorePath, installedPythons } from '../lib/python-store.js';

for (const p of ['C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.Python.3.12_3.12.2800.0_x64__qbz5n2kfra8p0',
  'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\PythonSoftwareFoundation.Python.3.12_qbz5n2kfra8p0\\python.exe',
  'home = C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\PythonSoftwareFoundation.Python.3.12_qbz5n2kfra8p0\nversion = 3.12.10']) assert.ok(isStorePath(p), p);
for (const p of ['C:\\Users\\me\\AppData\\Local\\Programs\\Python\\Python312\\python.exe', 'C:\\Users\\me\\AppData\\Local\\Python\\pythoncore-3.14-64',
  'C:\\Program Files\\WindowsApps\\PythonSoftwareFoundation.PythonManager_26.5.240.0_x64__qbz5n2kfra8p0\\python.exe', '/usr/bin/python3', '', null]) assert.ok(!isStorePath(p), String(p));

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pond-python-'));
for (const n of ['Programs/Python/Python39', 'Programs/Python/Python312', 'Programs/Python/Launcher', 'pf/Python313']) {
  mkdirSync(path.join(tmp, n), { recursive: true });
  writeFileSync(path.join(tmp, n, 'python.exe'), '');
}
assert.deepEqual(installedPythons({ localAppData: tmp, programFiles: path.join(tmp, 'pf') }).map((p) => path.basename(path.dirname(p))), ['Python313', 'Python312', 'Python39']);
assert.deepEqual(installedPythons({ localAppData: path.join(tmp, 'none'), programFiles: path.join(tmp, 'none') }), []);
rmSync(tmp, { recursive: true, force: true });
console.log('python-store tests passed');
