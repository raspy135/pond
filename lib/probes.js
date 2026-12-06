// Probes: Pond on your other computers. A probe is a small program (probe/probe.mjs) on another machine that
// connects out to this Pond, so Pond can run commands there (tool run_on_machine) — no open port on that machine.
// Pairing: Agent Hub › Machines makes a one-time code; the machine runs the install line with it and gets its own
// token (only its hash is stored here). Removing a machine revokes its token. Each probe also keeps its own log.
// Transport: long polling over HTTP — the probe asks for work (POST /probe/poll, held up to 25 s) and posts the
// result back (POST /probe/result). Over Tailscale it is encrypted; on a plain LAN it is not.
// Work is a shell script (bash, or PowerShell on Windows) or a message for an MCP server the probe runs on its
// machine (lib/mcp.js ProbeMcpConnection): Pond keeps the MCP config, the probe starts the server on first use.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readJson, updateJson, uid, logActivity, DATA, ROOT } from './storage.js';

const FILE = 'probes.json';
const POLL_HOLD_MS = 25_000;
const ONLINE_MS = 45_000; // seen this recently (or waiting now) = online
const CODE_TTL_MS = 15 * 60_000;

const hash = (s) => createHash('sha256').update(String(s)).digest('hex');
const codes = new Map(); // pairing code -> expires (ms)
const live = new Map(); // probe id -> { queue: [cmd], waiter: fn|null, lastSeen, info }
const pending = new Map(); // command id -> { resolve, timer, probeId }

// Whether any machine is paired: decides if run_on_machine is in the tool list (changes only on pair / remove).
let pairedCount = 0;
try { const l = JSON.parse(readFileSync(path.join(DATA, FILE), 'utf8')); pairedCount = Array.isArray(l) ? l.length : 0; } catch { /* none yet */ }
export const hasProbes = () => pairedCount > 0;

// The probe version this Pond serves (probe/probe.mjs): a probe that reports another one updates itself.
let probeVersion = '';
try { probeVersion = readFileSync(path.join(ROOT, 'probe', 'probe.mjs'), 'utf8').match(/^const VERSION = '([^']+)'/m)?.[1] || ''; } catch { /* no probe files */ }

// Called with a machine's name when its probe connects (after Pond or the probe restarted): MCP servers on that
// machine reconnect then.
const onlineListeners = [];
export const onProbeOnline = (fn) => { onlineListeners.push(fn); };

async function loadProbes() {
  const l = await readJson(FILE, []);
  return Array.isArray(l) ? l : [];
}
const state = (id) => {
  if (!live.has(id)) live.set(id, { queue: [], waiter: null, lastSeen: 0, info: null });
  return live.get(id);
};
const isOnline = (id) => { const s = live.get(id); return Boolean(s && (s.waiter || Date.now() - s.lastSeen < ONLINE_MS)); };

export function createPairingCode() {
  for (const [c, exp] of codes) if (exp < Date.now()) codes.delete(c);
  const code = randomBytes(6).toString('base64url').replace(/[-_]/g, 'x').slice(0, 8).toUpperCase();
  codes.set(code, Date.now() + CODE_TTL_MS);
  return { code, expiresInMin: CODE_TTL_MS / 60_000 };
}

const cleanName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'machine';

export async function pairProbe({ code, name, info = {} }) {
  const c = String(code || '').trim().toUpperCase();
  const exp = codes.get(c);
  if (!exp || exp < Date.now()) return { error: 'This pairing code is not valid (expired or already used). Make a new one in Agent Hub › Machines.' };
  codes.delete(c);
  const token = `probe_${randomBytes(24).toString('base64url')}`;
  let probe;
  await updateJson(FILE, [], (list) => {
    const arr = Array.isArray(list) ? list : [];
    let n = cleanName(name || info.hostname);
    const base = n;
    for (let k = 2; arr.some((p) => p.name === n); k++) n = `${base}-${k}`; // names are unique: the model calls a machine by its name
    probe = { id: uid(), name: n, tokenHash: hash(token), createdAt: new Date().toISOString(), info: summarizeInfo(info) };
    arr.push(probe);
    pairedCount = arr.length;
    return arr;
  });
  await logActivity({ kind: 'probe', title: `Machine paired: ${probe.name}`, detail: `${probe.info.os || ''} ${probe.info.arch || ''}`.trim() });
  return { ok: true, id: probe.id, name: probe.name, token };
}

function summarizeInfo(info = {}) {
  const s = (v, n = 120) => (v === undefined || v === null ? undefined : String(v).slice(0, n));
  return {
    hostname: s(info.hostname, 80), os: s(info.os), arch: s(info.arch, 20), cpus: Number(info.cpus) || undefined,
    memGb: Number(info.memGb) || undefined, gpus: Array.isArray(info.gpus) ? info.gpus.slice(0, 8).map((g) => s(g, 160)) : undefined,
    user: s(info.user, 40), home: s(info.home, 200), version: s(info.version, 20),
    platform: s(info.platform, 20), shell: s(info.shell, 20),
  };
}

// Tokens of removed machines (hashes): a probe that shows up with one is told it was removed, and uninstalls
// itself. An unknown token only stops the probe (Pond's data may have been reset: nothing is deleted then).
const REVOKED_FILE = 'probes-revoked.json';
export async function isRevokedToken(authHeader) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!token.startsWith('probe_')) return false;
  const list = await readJson(REVOKED_FILE, []);
  return Array.isArray(list) && list.includes(hash(token));
}

export async function probeForToken(authHeader) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  if (!token.startsWith('probe_')) return null;
  const h = hash(token);
  return (await loadProbes()).find((p) => p.tokenHash === h) || null;
}

// A probe asks for work: answer with the next command at once, or hold the request until one comes (or 25 s pass).
export function pollProbe(probe, info, res, sendJson) {
  const st = state(probe.id);
  const wasOnline = isOnline(probe.id);
  st.lastSeen = Date.now();
  if (!wasOnline) setImmediate(() => { for (const fn of onlineListeners) { try { fn(probe.name); } catch { /* a listener's problem */ } } });
  if (info && typeof info === 'object') st.info = summarizeInfo(info);
  if (st.queue.length) return sendJson(res, 200, { commands: st.queue.splice(0), version: probeVersion });
  if (st.waiter) st.waiter(null); // an older poll from the same probe: let it go
  let done = false;
  const finish = (cmds) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (st.waiter === finish) st.waiter = null;
    st.lastSeen = Date.now();
    if (!res.writableEnded) sendJson(res, 200, { commands: cmds || [], version: probeVersion });
    else if (cmds?.length) st.queue.unshift(...cmds); // the probe went away: keep them for its next poll
  };
  const timer = setTimeout(() => finish([]), POLL_HOLD_MS);
  res.on('close', () => { if (!done) { done = true; clearTimeout(timer); if (st.waiter === finish) st.waiter = null; } });
  st.waiter = finish;
}

export function probeResult(probe, body = {}) {
  const p = pending.get(String(body.id || ''));
  if (!p || p.probeId !== probe.id) return false;
  pending.delete(String(body.id));
  clearTimeout(p.timer);
  state(probe.id).lastSeen = Date.now();
  p.resolve(body);
  return true;
}

export async function listProbes() {
  return (await loadProbes()).map((p) => {
    const st = live.get(p.id);
    return { id: p.id, name: p.name, online: isOnline(p.id), lastSeen: st?.lastSeen ? new Date(st.lastSeen).toISOString() : null, createdAt: p.createdAt, info: st?.info || p.info || {} };
  });
}

export async function removeProbe(id) {
  let removed = null;
  await updateJson(FILE, [], (list) => {
    const arr = Array.isArray(list) ? list : [];
    removed = arr.find((p) => p.id === id) || null;
    const next = arr.filter((p) => p.id !== id);
    pairedCount = next.length;
    return next;
  });
  if (removed) await updateJson(REVOKED_FILE, [], (list) => [...(Array.isArray(list) ? list : []), removed.tokenHash].slice(-500));
  const st = live.get(id);
  if (st?.waiter) st.waiter([{ id: 'bye', type: 'revoked' }]);
  live.delete(id);
  if (removed) await logActivity({ kind: 'probe', title: `Machine removed: ${removed.name}` });
  return Boolean(removed);
}

export async function findProbe(machine) {
  const all = await loadProbes();
  const want = cleanName(machine);
  const probe = all.find((p) => p.name === want) || all.find((p) => p.name.startsWith(want));
  return probe ? { probe } : { error: `No machine "${machine}". Paired: ${all.map((p) => p.name).join(', ') || 'none'} (Agent Hub › Machines).` };
}

// Send one piece of work to a machine's probe and wait for its answer: { probe, result } or { error }.
// waitOnlineMs: how long to wait for a probe that is reconnecting (e.g. right after Pond restarted).
export async function callProbe(machine, payload, { timeoutMs = 60_000, waitOnlineMs = 0 } = {}) {
  const found = await findProbe(machine);
  if (found.error) return found;
  const { probe } = found;
  for (const until = Date.now() + waitOnlineMs; !isOnline(probe.id) && Date.now() < until;) await new Promise((r) => setTimeout(r, 500));
  if (!isOnline(probe.id)) return { error: `${probe.name} is offline — its probe isn't connected (is the machine on, and the probe service running?).` };
  const id = uid();
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ error: `${probe.name} did not answer within ${Math.round(timeoutMs / 1000)}s.` }); }, timeoutMs);
    pending.set(id, { resolve, timer, probeId: probe.id });
    const cmd = { ...payload, id };
    const st = state(probe.id);
    if (st.waiter) st.waiter([cmd]); else st.queue.push(cmd);
  });
  return { probe, result };
}

const MAX_SEC = 3600;
// Run work on a paired machine: a shell script (bash; PowerShell on Windows) or Python (code), in the foreground
// or as a background job. Resolves with { machine, ok, exitCode, stdout, stderr, durationMs } (a background job:
// { machine, job: "<machine>/<id>", running, output }) or { error }.
export async function runOnProbe({ machine, command, code, cwd = '', timeoutSec = 300, background = false }) {
  const type = code !== undefined && command === undefined ? 'python' : 'shell';
  const body = String((type === 'python' ? code : command) || '').trim();
  if (!body) return { error: type === 'python' ? 'code is required' : 'command is required' };
  const secs = Math.min(background ? 24 * 3600 : MAX_SEC, Math.max(2, Number(timeoutSec) || (background ? 3600 : 300)));
  const payload = { type, ...(type === 'python' ? { code: body } : { command: body }), cwd: String(cwd || ''), timeoutSec: secs, background: Boolean(background) };
  const r = await callProbe(machine, payload, { timeoutMs: background ? 60_000 : (secs + 30) * 1000 });
  if (r.error) return { error: r.error };
  const { probe } = r;
  const result = r.result.error && r.result.ok === undefined && /did not answer/.test(r.result.error)
    ? { error: `${r.result.error} (it may still be running there)` }
    : r.result;
  const what = type === 'python' ? 'Python' : 'shell';
  await logActivity({
    kind: 'probe',
    level: result.error || (!background && !result.ok) ? 'warn' : 'info',
    title: result.error ? `${probe.name}: ${result.error.slice(0, 80)}`
      : background ? `Started ${what} job on ${probe.name}`
        : `Ran ${what} on ${probe.name} (${result.durationMs ?? '?'}ms${result.ok ? '' : `, exit ${result.exitCode}`})`,
    detail: (result.stdout || result.output || result.stderr || body).slice(0, 260),
  });
  if (result.error) return { error: result.error };
  return background ? { machine: probe.name, ...result, job: `${probe.name}/${result.job}` } : { machine: probe.name, ...result };
}

// A background job on a machine: "<machine>/<id>" (or "<machine>/list"); stop: true ends it.
export async function probeJob(jobRef, { stop = false } = {}) {
  const [machine, id] = String(jobRef).split('/');
  if (!machine || !id) return { error: `"${jobRef}" is not a machine job (machine/id)` };
  const r = await callProbe(machine, { type: 'job', job: id, stop }, { timeoutMs: 30_000 });
  if (r.error) return { error: r.error };
  if (r.result.error) return { error: r.result.error };
  return id === 'list' ? { machine: r.probe.name, jobs: (r.result.jobs || []).map((j) => ({ ...j, job: `${r.probe.name}/${j.job}` })) } : { machine: r.probe.name, ...r.result, job: `${r.probe.name}/${r.result.job}` };
}
