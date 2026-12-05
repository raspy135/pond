// Probes: Pond on your other computers. A probe is a small program (probe/probe.mjs) on another machine that
// connects out to this Pond, so Pond can run commands there (tool run_on_machine) — no open port on that machine.
// Pairing: Agent Hub › Machines makes a one-time code; the machine runs the install line with it and gets its own
// token (only its hash is stored here). Removing a machine revokes its token. Each probe also keeps its own log.
// Transport: long polling over HTTP — the probe asks for work (POST /probe/poll, held up to 25 s) and posts the
// result back (POST /probe/result). Over Tailscale it is encrypted; on a plain LAN it is not.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readJson, updateJson, uid, logActivity, DATA } from './storage.js';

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
  };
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
  st.lastSeen = Date.now();
  if (info && typeof info === 'object') st.info = summarizeInfo(info);
  if (st.queue.length) return sendJson(res, 200, { commands: st.queue.splice(0) });
  if (st.waiter) st.waiter(null); // an older poll from the same probe: let it go
  let done = false;
  const finish = (cmds) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (st.waiter === finish) st.waiter = null;
    st.lastSeen = Date.now();
    if (!res.writableEnded) sendJson(res, 200, { commands: cmds || [] });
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
  const st = live.get(id);
  if (st?.waiter) st.waiter([{ id: 'bye', type: 'revoked' }]);
  live.delete(id);
  if (removed) await logActivity({ kind: 'probe', title: `Machine removed: ${removed.name}` });
  return Boolean(removed);
}

const MAX_SEC = 3600;
// Run a bash script on a paired machine. Resolves with { ok, exitCode, stdout, stderr, durationMs } or { error }.
export async function runOnProbe({ machine, command, cwd = '', timeoutSec = 300 }) {
  const all = await loadProbes();
  const want = cleanName(machine);
  const probe = all.find((p) => p.name === want) || all.find((p) => p.name.startsWith(want));
  if (!probe) return { error: `No machine "${machine}". Paired: ${all.map((p) => p.name).join(', ') || 'none'} (Agent Hub › Machines).` };
  if (!isOnline(probe.id)) return { error: `${probe.name} is offline — its probe isn't connected (is the machine on, and the pond-probe service running?).` };
  const script = String(command || '').trim();
  if (!script) return { error: 'command is required' };
  const secs = Math.min(MAX_SEC, Math.max(2, Number(timeoutSec) || 300));
  const id = uid();
  const result = await new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ error: `${probe.name} did not answer within ${secs + 30}s (the command may still be running there).` }); }, (secs + 30) * 1000);
    pending.set(id, { resolve, timer, probeId: probe.id });
    const cmd = { id, type: 'shell', command: script, cwd: String(cwd || ''), timeoutSec: secs };
    const st = state(probe.id);
    if (st.waiter) st.waiter([cmd]); else st.queue.push(cmd);
  });
  await logActivity({
    kind: 'probe',
    level: result.error || !result.ok ? 'warn' : 'info',
    title: result.error ? `${probe.name}: ${result.error.slice(0, 80)}` : `Ran shell on ${probe.name} (${result.durationMs ?? '?'}ms${result.ok ? '' : `, exit ${result.exitCode}`})`,
    detail: (result.stdout || result.stderr || script).slice(0, 260),
  });
  return result.error ? { error: result.error } : { machine: probe.name, ...result };
}
