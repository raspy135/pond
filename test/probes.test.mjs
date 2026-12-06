// Probes end to end: pair a real probe (probe/probe.mjs) with a code, run commands on it, remove it.
// Uses lib/probes.js behind a small HTTP server wired like server.js's /probe/ routes; data in a temp dir.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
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
  const body = req.method === 'POST' ? await readBody(req) : {};
  if (req.url === '/probe/pair') { const r = await P.pairProbe(body); return sendJson(res, r.error ? 403 : 200, r); }
  if (req.url === '/probe/probe.mjs') { res.writeHead(200); return res.end(await readFile(path.join(ROOT, 'probe/probe.mjs'), 'utf8')); }
  const probe = await P.probeForToken(req.headers.authorization);
  if (!probe) return sendJson(res, 401, { error: 'unknown probe', revoked: await P.isRevokedToken(req.headers.authorization) });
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
    // Python there, and background jobs (start, check, stop)
    const py = await P.runOnProbe({ machine: 'test-box', code: 'import sys\nprint("py", sys.version_info[0], 6*7)' });
    if (!/Python 3 is not installed/.test(py.stderr || '')) assert.ok(py.ok && /py 3 42/.test(py.stdout), `python ran: ${JSON.stringify(py)}`);
    const job = await P.runOnProbe({ machine: 'test-box', command: 'echo first; sleep 30; echo never', background: true });
    assert.ok(job.job?.startsWith('test-box/') && job.running && /first/.test(job.output), `background job started: ${JSON.stringify(job)}`);
    const st = await P.probeJob(job.job);
    assert.ok(st.running, 'job still running');
    assert.equal((await P.probeJob('test-box/list')).jobs.length, 1, 'listed');
    const stopped = await P.probeJob(job.job, { stop: true });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await P.probeJob(job.job)).running, false, 'stopped');
    assert.ok((await P.probeJob('test-box/nope')).error, 'unknown job');
    // Pond in a container (POND_HOST_MACHINE): run_powershell is offered and runs on the host machine's probe;
    // run_python with machine runs there too.
    const { CONFIG } = await import('../lib/config.js');
    const T = await import('../lib/tools.js');
    CONFIG.sentinel.enabled = false;
    CONFIG.hostMachine = 'test-box';
    assert.ok(T.getAllTools().some((t) => t.function.name === 'run_powershell'), 'run_powershell offered in a container');
    const viaHost = await T.runTool('run_powershell', { command: 'echo via-host' }, {});
    assert.ok(viaHost.machine === 'test-box' && /via-host/.test(viaHost.stdout), `run_powershell went to the host probe: ${JSON.stringify(viaHost)}`);
    const pyThere = await T.runTool('run_python', { code: 'print("there")', machine: 'test-box' }, {});
    if (!/Python 3 is not installed/.test(pyThere.stderr || '')) assert.ok(pyThere.machine === 'test-box' && /there/.test(pyThere.stdout), 'run_python with machine');
    CONFIG.hostMachine = '';
    const log = (await readFile(path.join(probeDir, 'log.jsonl'), 'utf8')).trim().split('\n');
    assert.ok(log.length >= 5, 'the probe keeps its own log');

    // MCP through the probe: Pond keeps the server's command, the probe starts it on first use and passes messages.
    const fake = path.join(tmp, 'fake-mcp.mjs');
    await writeFile(fake, `import readline from 'node:readline';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.id === undefined) return;
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake' } } });
  else if (m.method === 'tools/list') out({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] } });
  else if (m.method === 'tools/call') out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: m.params.arguments.text + ' pid ' + process.pid }] } });
  else out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no such method' } });
});
`);
    const M = await import('../lib/mcp.js');
    const servers = await M.addMcpServer({ name: 'fake', transport: 'probe', machine: 'test-box', command: process.execPath, args: [fake] });
    const fs = servers.find((x) => x.name === 'fake');
    assert.equal(fs.status, 'connected', `MCP on the probe connected: ${fs.error}`);
    assert.deepEqual(fs.tools.map((t) => t.name), ['echo'], 'its tools listed');
    assert.ok(M.getDynamicMcpToolDefs().some((d) => d.function.name === 'mcp_fake_echo'), 'offered to the model like any MCP tool');
    const e1 = await M.executeMcpTool('mcp_fake_echo', { text: 'hello' });
    assert.match(e1.content[0].text, /^hello pid \d+/, 'tool call went through the probe');
    await P.callProbe('test-box', { type: 'mcp_stop', server: 'fake' }); // as if the machine restarted
    const e2 = await M.executeMcpTool('mcp_fake_echo', { text: 'again' });
    assert.match(e2.content[0].text, /^again pid \d+/, 'a stopped server starts again by itself');
    assert.notEqual(e1.content[0].text.split('pid ')[1], e2.content[0].text.split('pid ')[1], 'new process');
    await M.removeMcpServer('fake');
    assert.ok(!M.getDynamicMcpToolDefs().some((d) => d.function.name === 'mcp_fake_echo'), 'removed');
    // Pond in a container: an ordinary stdio server runs on the host machine through its probe.
    CONFIG.hostMachine = 'test-box';
    const hs = (await M.addMcpServer({ name: 'hostfake', transport: 'stdio', command: process.execPath, args: [fake] })).find((x) => x.name === 'hostfake');
    assert.ok(hs.status === 'connected' && hs.machine === 'test-box', `stdio server went to the host probe: ${JSON.stringify(hs)}`);
    assert.match((await M.executeMcpTool('mcp_hostfake_echo', { text: 'host' })).content[0].text, /^host pid/, 'works through the host probe');
    await M.removeMcpServer('hostfake');
    CONFIG.hostMachine = '';

    // Self-update: a probe of another version takes Pond's and exits 75 for its service to restart it.
    const oldDir = path.join(tmp, 'old');
    await import('node:fs/promises').then((f) => f.mkdir(oldDir, { recursive: true }));
    const oldFile = path.join(oldDir, 'probe.mjs');
    await writeFile(oldFile, (await readFile(path.join(ROOT, 'probe/probe.mjs'), 'utf8')).replace(/^const VERSION = '[^']+'/m, "const VERSION = '0.0.1'"));
    const upd = spawn(process.execPath, [oldFile, 'run'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let updOut = ''; upd.stdout.on('data', (b) => { updOut += b; }); upd.stderr.on('data', (b) => { updOut += b; });
    const updCode = await new Promise((r) => { upd.on('exit', r); setTimeout(() => r('still running'), 15000); });
    if (updCode !== 75) { try { upd.kill(); } catch { /* gone */ } }
    assert.equal(updCode, 75, `old probe updated itself and asked for a restart: ${updOut}`);
    assert.ok(!(await readFile(oldFile, 'utf8')).includes("const VERSION = '0.0.1'"), 'file replaced with the served version');

    assert.ok(await P.removeProbe(m.id), 'removed');
    const exit = await new Promise((r) => { child.on('exit', (c) => r(c)); setTimeout(() => r('still running'), 5000); });
    assert.equal(exit, 3, 'the probe stops when removed');
    const { existsSync } = await import('node:fs');
    assert.ok(!existsSync(probeDir), 'and uninstalls itself (its folder, token and log are gone)');
    const back = await node(['run']); // a probe that comes back with a removed machine's token: nothing to run
    assert.equal(back.status, 2, 'nothing left to start');
    // Removed while it was away: on its next connection it learns that and uninstalls too.
    const dir2 = path.join(tmp, 'away'), env2 = { ...env, POND_PROBE_DIR: dir2 };
    assert.equal((await node(['pair', url, P.createPairingCode().code, 'away'], env2)).status, 0);
    const away = (await P.listProbes()).find((x) => x.name === 'away');
    await P.removeProbe(away.id);
    assert.equal((await node(['run'], env2)).status, 3, 'removed while away: stops');
    assert.ok(!existsSync(dir2), 'and uninstalls itself');
    // A token Pond never knew (e.g. Pond's data was reset): it stops but deletes nothing.
    const dir3 = path.join(tmp, 'stranger');
    await import('node:fs/promises').then((f) => f.mkdir(dir3, { recursive: true }));
    await writeFile(path.join(dir3, 'config.json'), JSON.stringify({ server: url, token: 'probe_unknown', name: 'x' }));
    assert.equal((await node(['run'], { ...env, POND_PROBE_DIR: dir3 })).status, 3, 'unknown token: stops');
    assert.ok(existsSync(path.join(dir3, 'config.json')), 'but keeps its files');
    assert.equal(P.hasProbes(), false);
    console.log('probes tests passed');
  }
} finally {
  try { child?.kill(); } catch { /* gone */ }
  server.close();
  await rm(tmp, { recursive: true, force: true });
}
process.exit(0);
