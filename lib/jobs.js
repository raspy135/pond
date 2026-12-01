// Background jobs for run_python / run_powershell: long-running processes (dev servers, watchers, builds)
// that must keep going after the tool call returns. Output goes to a log file; the AI checks or stops a job by id.
import { spawn, spawnSync } from 'node:child_process';
import { openSync, closeSync, statSync, readSync } from 'node:fs';
import path from 'node:path';
import { uid, logActivity } from './storage.js';

export const JOB_DEFAULT_SEC = 3600;     // a background job is stopped after an hour unless timeout_sec says otherwise
export const JOB_MAX_SEC = 24 * 3600;
const MAX_RUNNING = 8;
const STARTUP_WAIT_MS = 3000;            // wait this long for first output / an early crash before returning
const TAIL_BYTES = 6000;

const jobs = new Map(); // id -> job

function readTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    const size = statSync(file).size;
    const len = Math.min(size, bytes);
    if (!len) return '';
    const buf = Buffer.alloc(len);
    fd = openSync(file, 'r');
    readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8').replace(/^�+/, ''); // drop a multibyte char cut in half
    return (size > len ? '…' : '') + text;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

function killTree(job) {
  const pid = job.proc?.pid;
  if (!pid || job.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { try { job.proc.kill('SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => {
    if (job.exitCode === null) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
  }, 2000).unref();
}

export function jobInfo(job, { output = true } = {}) {
  const running = job.exitCode === null;
  return {
    job: job.id,
    kind: job.kind,
    label: job.label,
    pid: job.proc?.pid,
    running,
    ...(running ? {} : { exitCode: job.exitCode, ...(job.stoppedBy ? { stoppedBy: job.stoppedBy } : {}) }),
    startedAt: job.startedAt,
    ...(running ? { autoStopAt: job.autoStopAt } : { endedAt: job.endedAt }),
    cwd: job.cwd,
    log: job.log,
    ...(output ? { output: readTail(job.log) } : {}),
  };
}

// Run `bin args` and wait for it to finish. Returns on the process's own exit (plus a short grace period for the
// last output), so a child it left running — e.g. a server started with Popen/Start-Process — can't hold the call
// open until the timeout. On timeout the whole process tree is ended.
export function runForeground({ bin, args, cwd, env, timeoutMs, maxStdout = 14_000, maxStderr = 6_000 }) {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let finished = false;
    let proc;
    let timer;
    const finish = (code, errMsg) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { proc?.stdout?.destroy(); proc?.stderr?.destroy(); } catch { /* ignore */ }
      if (timedOut) errMsg = `Timed out after ${Math.round(timeoutMs / 1000)}s — the process was stopped. For servers or anything meant to keep running, use background: true.`;
      if (errMsg) stderr = `${stderr}${stderr ? '\n' : ''}${errMsg}`;
      resolve({
        ok: !timedOut && code === 0,
        exitCode: typeof code === 'number' ? code : 1,
        timedOut,
        durationMs: Date.now() - started,
        stdout: stdout.slice(0, maxStdout),
        stderr: stderr.slice(0, maxStderr),
      });
    };
    try {
      // stdin closed: a command waiting for input gets EOF instead of hanging until the timeout
      proc = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    } catch (e) {
      return finish(1, `Could not start ${bin}: ${e.message}`);
    }
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (d) => { if (stdout.length < maxStdout * 2) stdout += d; });
    proc.stderr.on('data', (d) => { if (stderr.length < maxStderr * 2) stderr += d; });
    proc.on('error', (e) => finish(1, `Could not start ${bin}: ${e.message}`));
    proc.on('close', (code, signal) => finish(code ?? (signal ? 1 : 0)));
    proc.on('exit', (code, signal) => setTimeout(() => finish(code ?? (signal ? 1 : 0)), 500).unref());
    timer = setTimeout(() => {
      timedOut = true;
      killTree({ proc, exitCode: null });
      setTimeout(() => finish(1), 1500).unref();
    }, timeoutMs);
  });
}

// Start `bin args` detached from the tool call. Returns after the process has run STARTUP_WAIT_MS (or exited).
export async function startJob({ kind, label, bin, args, cwd, env, logDir, timeoutSec }) {
  const running = [...jobs.values()].filter((j) => j.exitCode === null);
  if (running.length >= MAX_RUNNING) {
    return { ok: false, error: `${running.length} background jobs are already running. Stop one first (job: id, stop: true).`, jobs: running.map((j) => jobInfo(j, { output: false })) };
  }
  const id = `j${uid()}`;
  const log = path.join(logDir, 'output.log');
  const fd = openSync(log, 'a');
  let proc;
  try {
    proc = spawn(bin, args, {
      cwd,
      env,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
      detached: process.platform !== 'win32', // own process group on POSIX, so stop can end its children too
    });
  } finally {
    closeSync(fd);
  }
  const sec = Math.min(JOB_MAX_SEC, Math.max(10, Number(timeoutSec) || JOB_DEFAULT_SEC));
  const job = {
    id, kind, label: String(label || '').slice(0, 120), proc, cwd, log,
    startedAt: new Date().toISOString(),
    autoStopAt: new Date(Date.now() + sec * 1000).toISOString(),
    exitCode: null, endedAt: null, stoppedBy: null,
  };
  jobs.set(id, job);

  const exited = new Promise((resolve) => {
    const done = (code) => {
      if (job.exitCode !== null) return resolve();
      job.exitCode = typeof code === 'number' ? code : 1;
      job.endedAt = new Date().toISOString();
      clearTimeout(job.timer);
      resolve();
    };
    proc.on('exit', (code, signal) => done(code ?? (signal ? 1 : 0)));
    proc.on('error', (e) => {
      job.spawnError = e.message;
      done(1);
    });
  });
  job.timer = setTimeout(() => { job.stoppedBy = 'timeout'; killTree(job); }, sec * 1000);
  job.timer.unref();
  proc.unref();

  await Promise.race([exited, new Promise((r) => setTimeout(r, STARTUP_WAIT_MS))]);
  await logActivity({ kind, level: 'info', title: `Started background ${kind} job ${id}`, detail: job.label });
  const info = jobInfo(job);
  if (job.spawnError) info.error = `Could not start: ${job.spawnError}`;
  return {
    ok: !job.spawnError && (info.running || info.exitCode === 0),
    background: true,
    ...info,
    note: info.running
      ? `Running in the background. Check it with job: "${id}" (shows the latest output); end it with job: "${id}", stop: true. It stops by itself at autoStopAt.`
      : 'The process already ended — see output.',
  };
}

// job: id → status + latest output; job: "list" → all jobs; stop: true → end it.
export function handleJobRequest({ job, stop = false } = {}) {
  const id = String(job || '').trim();
  if (id === 'list' || id === '*' || id === 'all') {
    const all = [...jobs.values()].slice(-20).reverse();
    return { jobs: all.map((j) => jobInfo(j, { output: false })), ...(all.length ? {} : { note: 'No background jobs since Pond started.' }) };
  }
  const j = jobs.get(id);
  if (!j) return { error: `No background job "${id}". Use job: "list" to see them (jobs are forgotten when Pond restarts).` };
  if (stop && j.exitCode === null) {
    j.stoppedBy = 'request';
    killTree(j);
    return { ok: true, stopping: true, ...jobInfo(j) };
  }
  return jobInfo(j);
}

// Called on Pond shutdown so dev servers don't outlive it.
export function stopAllJobs() {
  for (const j of jobs.values()) {
    if (j.exitCode === null) { j.stoppedBy = 'shutdown'; killTree(j); }
  }
}
