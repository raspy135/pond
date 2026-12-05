// Probes end to end: pair a real probe (probe/probe.mjs) with a code, run commands on it, remove it.
// Uses lib/probes.js behind a small HTTP server wired like server.js's /probe/ routes; data in a temp dir.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = await mkdtemp(path.join(os.tmpdir(), 'pond-probe-test-'));
process.env.OPEN_DOTS_DATA_DIR = path.join(tmp, 'data');
const probeDir = path.join(tmp, 'probe-home');
const P = await import('../lib/probes.js');
const { ensureData } = await import('../lib/storage.js');
await ensureData();

const sendJson = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const readBody = async (req) => { let b = ''; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const server = http.createServer(async (req, res) => {
  const body = await readBody(req);
  if (req.url === '/probe/pair') { const r = await P.pairProbe(body); return sendJson(res, r.error ? 403 : 200, r); }
  const probe = await P.probeForToken(req.headers.authorization);
  if (!probe) return sendJson(res, 401, { error: 'unknown probe' });
  if (req.url === '/probe/poll') return P.pollProbe(probe, body.info, res, sendJson);
  if (req.url === '/probe/result') return sendJson(res, P.probeResult(probe, body) ? 200 : 404, { ok: true });
  sendJson(res, 404, {});
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;
const env = { ...process.env, POND_PROBE_DIR: probeDir };
// Async: the test's own server must keep answering while the probe runs (spawnSync would block it).
const node = (args, e = env) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(ROOT, 'probe/probe.mjs'), ...args], { env: e });
  let err = '';
  c.stderr.on('data', (b) => { err += b; });
  c.on('close', (status) => resolve({ status, stderr: err }));
});
let child;
try {
  if (process.platform === 'win32' || spawnSync('bash', ['-c', 'true']).status !== 0) {
    console.log('probes test skipped (needs bash)');
  } else {
    assert.equal(P.hasProbes(), false, 'no machines at first');
    const bad = await node(['pair', url, 'WRONG123', 'box']);
    assert.notEqual(bad.status, 0, 'a wrong code is refused');
    const { code } = P.createPairingCode();
    const ok = await node(['pair', url, code, 'Test Box']);
    assert.equal(ok.status, 0, `pairing works: ${ok.stderr}`);
    assert.ok(P.hasProbes(), 'paired');
    const again = await node(['pair', url, code, 'other'], { ...env, POND_PROBE_DIR: path.join(tmp, 'x') });
    assert.notEqual(again.status, 0, 'a code works only once');
    const cfg = JSON.parse(await readFile(path.join(probeDir, 'config.json'), 'utf8'));
    assert.equal(cfg.name, 'test-box', 'name cleaned');
    const stored = JSON.parse(await readFile(path.join(tmp, 'data', 'probes.json'), 'utf8'));
    assert.ok(!JSON.stringify(stored).includes(cfg.token), 'only the token hash is stored');

    child = spawn(process.execPath, [path.join(ROOT, 'probe/probe.mjs'), 'run'], { env, stdio: 'ignore' });
    for (let k = 0; k < 50 && !(await P.listProbes())[0]?.online; k++) await new Promise((r) => setTimeout(r, 100));
    const [m] = await P.listProbes();
    assert.ok(m.online && m.info.hostname, 'online, with its info');

    const r1 = await P.runOnProbe({ machine: 'test-box', command: 'echo "hi $((1+2))"; pwd' });
    assert.ok(r1.ok && r1.stdout.startsWith('hi 3'), `command ran: ${JSON.stringify(r1)}`);
    const r2 = await P.runOnProbe({ machine: 'test', command: 'echo oops >&2; exit 4' });
    assert.equal(r2.exitCode, 4, 'exit code back (name prefix finds the machine)');
    assert.match(r2.stderr, /oops/);
    const [a, b] = await Promise.all([P.runOnProbe({ machine: 'test-box', command: 'sleep 1; echo a' }), P.runOnProbe({ machine: 'test-box', command: 'echo b' })]);
    assert.ok(a.stdout.trim() === 'a' && b.stdout.trim() === 'b', 'two commands at once');
    const bg = await P.runOnProbe({ machine: 'test-box', command: 'sleep 30 & echo started' });
    assert.ok(bg.durationMs < 5000 && bg.stdout.includes('started'), 'a background process does not hold the command');
    const t = await P.runOnProbe({ machine: 'test-box', command: 'sleep 10', timeoutSec: 2 });
    assert.ok(!t.ok && /stopped after 2s/.test(t.stderr), 'timeout stops it');
    assert.ok((await P.runOnProbe({ machine: 'nope', command: 'true' })).error, 'unknown machine');
    const log = (await readFile(path.join(probeDir, 'log.jsonl'), 'utf8')).trim().split('\n');
    assert.ok(log.length >= 5, 'the probe keeps its own log');

    assert.ok(await P.removeProbe(m.id), 'removed');
    const exit = await new Promise((r) => { child.on('exit', (c) => r(c)); setTimeout(() => r('still running'), 5000); });
    assert.equal(exit, 3, 'the probe stops when removed');
    assert.equal(P.hasProbes(), false);
    console.log('probes tests passed');
  }
} finally {
  try { child?.kill(); } catch { /* gone */ }
  server.close();
  await rm(tmp, { recursive: true, force: true });
}
process.exit(0);
