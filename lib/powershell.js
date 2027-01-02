// PowerShell execution for Pond (system tasks, CLIs, processes, services, background dev servers).
// On Windows it runs in Pond's sandbox like run_python (lib/sandbox.js); Sentinel gates it.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG, PYTHON_MAX_SEC } from './config.js';
import { DATA, ROOT, uid, logActivity } from './storage.js';
import { runForeground, startJob } from './jobs.js';
import { sandboxActive, sandboxCommand, SANDBOX_DENIED_HINT } from './sandbox.js';
import { detectPython } from './python.js';
import { inside } from './file-root.js';
import { skillFolderOf } from './skills.js';

export const POWERSHELL_RUNS_DIR = path.join(DATA, 'powershell-runs');

let cached; // { bin } | null

function onPath(bin) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 && String(r.stdout || '').trim().split(/\r?\n/)[0];
}

// PowerShell 7 (pwsh) when installed, else Windows PowerShell 5.1, which every Windows machine has.
// POWERSHELL_BIN in .env overrides. Checked once: the result decides whether the tool is offered at all.
export function detectPowerShell() {
  if (cached !== undefined) return cached;
  const custom = String(process.env.POWERSHELL_BIN || '').trim();
  if (custom) cached = { bin: custom };
  else if (onPath('pwsh')) cached = { bin: 'pwsh' };
  else if (process.platform === 'win32') cached = { bin: 'powershell.exe' };
  else cached = null;
  return cached;
}

// UTF-8 in and out (Windows PowerShell 5.1 otherwise reads the script and writes pipes in the ANSI/OEM code page,
// which garbles Japanese and other non-ASCII text). Kept on one line so error line numbers are off by just one.
const HEADER = "$ProgressPreference='SilentlyContinue'; try { [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}";
// In Pond's sandbox Windows PowerShell can't set its location to the file root ($PWD stays empty, so relative
// paths land in C:\ and are denied): lib/sandbox_prelude.ps1, copied next to the script, makes the file root
// the drive Pond:\ and starts the script there. Added to the first line in the sandbox only.
const SANDBOX_PRELUDE = 'sandbox_prelude.ps1';
const SANDBOX_HEADER = "; try { . (Join-Path $PSScriptRoot 'sandbox_prelude.ps1') } catch { [Console]::Error.WriteLine('[pond sandbox] PowerShell setup failed: ' + $_) }";

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export async function runPowerShell({ command, timeoutSec, cwd = null, background = false } = {}) {
  const source = String(command || '').trim();
  if (!source) return { ok: false, error: 'command is required' };
  const ps = detectPowerShell();
  if (!ps) return { ok: false, error: 'PowerShell was not found. Install PowerShell 7 (pwsh) or set POWERSHELL_BIN in .env.' };
  const asked = cwd ? path.resolve(CONFIG.fsRoot, String(cwd)) : null;
  if (asked && !isDir(asked)) return { ok: false, error: `cwd "${cwd}" is not an existing folder.` };
  // In the sandbox the working folder is in the file root, or a skill's folder (read only): a cwd never widens
  // what scripts can reach.
  const sandboxed = sandboxActive();
  const skill = sandboxed && asked && !inside(asked, CONFIG.fsRoot) ? skillFolderOf(asked) : null;
  if (sandboxed && asked && !skill && !inside(asked, CONFIG.fsRoot)) {
    return { ok: false, error: `cwd "${cwd}" is outside the file root (${CONFIG.fsRoot}), which Pond's sandbox can't use.`, hint: SANDBOX_DENIED_HINT };
  }

  const runId = uid();
  const runDir = path.join(POWERSHELL_RUNS_DIR, runId);
  await mkdir(runDir, { recursive: true });
  const execCwd = asked || (isDir(CONFIG.fsRoot) ? CONFIG.fsRoot : runDir);
  const scriptPath = path.join(runDir, 'script.ps1');
  if (sandboxed) await copyFile(path.join(ROOT, 'lib', SANDBOX_PRELUDE), path.join(runDir, SANDBOX_PRELUDE));
  await writeFile(scriptPath, `﻿${HEADER}${sandboxed ? SANDBOX_HEADER : ''}\n${source}\n`, 'utf8'); // BOM: 5.1 reads BOM-less scripts as ANSI

  const args = ['-NoProfile', '-NonInteractive', ...(process.platform === 'win32' ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', scriptPath];
  const env = { ...process.env, POND_FS_ROOT: CONFIG.fsRoot, POND_OUT_DIR: runDir };

  // The sandbox's runner is a Python script: Pond's installer always sets Python up.
  let cmd = { bin: ps.bin, args };
  if (sandboxed) {
    const py = await detectPython();
    if (!py) return { ok: false, error: "PowerShell runs in Pond's sandbox, which needs Python (Pond's installer sets it up). Install Python 3, or set POND_SANDBOX=off in .env." };
    cmd = await sandboxCommand({ python: py, bin: ps.bin, args, rw: [POWERSHELL_RUNS_DIR, skill ? null : execCwd], rx: [skill] });
  }

  if (background) {
    return await startJob({ kind: 'powershell', label: source.split('\n')[0], bin: cmd.bin, args: cmd.args, cwd: execCwd, env, logDir: runDir, timeoutSec });
  }

  const timeoutMs = Math.min(PYTHON_MAX_SEC, Math.max(2, Number(timeoutSec) || 300)) * 1000;
  const result = await runForeground({ bin: cmd.bin, args: cmd.args, cwd: execCwd, env, timeoutMs });
  await logActivity({
    kind: 'powershell',
    level: result.ok ? 'info' : 'warn',
    title: result.ok ? `Ran PowerShell (${result.durationMs}ms)` : `PowerShell failed (exit ${result.exitCode})`,
    detail: (result.stdout || result.stderr || source).slice(0, 260),
  });
  const denied = /Access is denied|PermissionDenied|UnauthorizedAccess/i.test(result.stderr);
  return {
    ...result,
    ...(denied && sandboxed ? { hint: SANDBOX_DENIED_HINT } : {}),
    ...(denied && !sandboxed ? { hint: 'Windows denied the action (Pond itself does not restrict PowerShell). It may need an elevated (administrator) prompt, which Pond does not have — tell the user what to run themselves.' } : {}),
    shell: ps.bin,
    cwd: execCwd,
  };
}

export const powershellAvailable = () => Boolean(detectPowerShell());
