// Shell (bash) execution for Pond on Linux/macOS — the counterpart of run_powershell on Windows.
// Like run_python it runs as the user, not sandboxed; Sentinel gates it.
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG, PYTHON_MAX_SEC } from './config.js';
import { DATA, uid, logActivity } from './storage.js';
import { runForeground, startJob } from './jobs.js';

export const SHELL_RUNS_DIR = path.join(DATA, 'shell-runs');

let cached; // { bin } | null

// bash when installed, else /bin/sh. SHELL_BIN in .env overrides. Never offered on Windows (PowerShell covers it).
// Checked once: the result decides whether the tool is offered at all.
export function detectShell() {
  if (cached !== undefined) return cached;
  if (process.platform === 'win32') return (cached = null);
  const custom = String(process.env.SHELL_BIN || '').trim();
  if (custom) return (cached = { bin: custom });
  const r = spawnSync('which', ['bash'], { encoding: 'utf8' });
  const bash = r.status === 0 && String(r.stdout || '').trim().split('\n')[0];
  cached = { bin: bash || '/bin/sh' };
  return cached;
}

const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };

export async function runShell({ command, timeoutSec, cwd = null, background = false } = {}) {
  const source = String(command || '').trim();
  if (!source) return { ok: false, error: 'command is required' };
  const sh = detectShell();
  if (!sh) return { ok: false, error: 'Shell execution is only available on Linux/macOS. On Windows use run_powershell.' };
  const asked = cwd ? path.resolve(CONFIG.fsRoot, String(cwd)) : null;
  if (asked && !isDir(asked)) return { ok: false, error: `cwd "${cwd}" is not an existing folder.` };

  const runId = uid();
  const runDir = path.join(SHELL_RUNS_DIR, runId);
  await mkdir(runDir, { recursive: true });
  const execCwd = asked || (isDir(CONFIG.fsRoot) ? CONFIG.fsRoot : runDir);
  const scriptPath = path.join(runDir, 'script.sh');
  await writeFile(scriptPath, `${source}\n`, 'utf8');

  const args = [scriptPath];
  const env = {
    ...process.env,
    ...(process.env.LANG ? {} : { LANG: 'C.UTF-8' }), // UTF-8 output (Japanese file names etc.) under systemd too
    POND_FS_ROOT: CONFIG.fsRoot,
    POND_OUT_DIR: runDir,
  };

  if (background) {
    return await startJob({ kind: 'shell', label: source.split('\n')[0], bin: sh.bin, args, cwd: execCwd, env, logDir: runDir, timeoutSec });
  }

  const timeoutMs = Math.min(PYTHON_MAX_SEC, Math.max(2, Number(timeoutSec) || 300)) * 1000;
  const result = await runForeground({ bin: sh.bin, args, cwd: execCwd, env, timeoutMs });
  await logActivity({
    kind: 'shell',
    level: result.ok ? 'info' : 'warn',
    title: result.ok ? `Ran shell (${result.durationMs}ms)` : `Shell failed (exit ${result.exitCode})`,
    detail: (result.stdout || result.stderr || source).slice(0, 260),
  });
  const needsRoot = /sudo: (a terminal is required|a password is required)|Permission denied|Operation not permitted/i.test(result.stderr);
  return {
    ...result,
    ...(needsRoot ? { hint: 'The OS refused (Pond itself does not restrict the shell). sudo cannot prompt for a password here — tell the user what to run themselves.' } : {}),
    shell: sh.bin,
    cwd: execCwd,
  };
}

export const shellAvailable = () => Boolean(detectShell());
