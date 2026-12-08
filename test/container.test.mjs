// Pond in a container: localhost requests go to the host (POND_HOST_ALIAS), except to Pond's own port, and
// settings come from environment variables.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.env.POND_CONTAINER_CHILD) {
  const { hostUrl } = await import('../lib/container.js');
  assert.equal(hostUrl('http://127.0.0.1:8000/v1'), 'http://127.0.0.2:8000/v1', 'model server on the host');
  assert.equal(hostUrl('http://localhost/x'), 'http://127.0.0.2/x');
  assert.equal(hostUrl(`http://127.0.0.1:${process.env.PORT}/api`), '', "Pond's own port stays");
  assert.equal(hostUrl('https://example.com/'), '', 'other hosts stay');
  // fetch itself: a server on 0.0.0.0 sees the request arrive on the alias address
  const srv = http.createServer((req, res) => res.end(req.socket.localAddress)).listen(0, '0.0.0.0');
  await new Promise((r) => srv.once('listening', r));
  const got = await (await fetch(`http://localhost:${srv.address().port}/`)).text();
  assert.match(got, /127\.0\.0\.2$/, `went to the alias: ${got}`);
  srv.close();
  const { CONFIG } = await import('../lib/config.js');
  assert.equal(CONFIG.hostMachine, 'box', 'settings from the environment');
  assert.equal(CONFIG.localProbe, false, 'a family Pond has no probe on this computer (POND_LOCAL_PROBE=off)');
  process.exit(0);
}

const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], { // not URL.pathname: /C:/… on Windows
  env: { ...process.env, POND_CONTAINER_CHILD: '1', POND_IN_CONTAINER: '1', POND_HOST_ALIAS: '127.0.0.2', PORT: '18787', POND_HOST_MACHINE: 'box', POND_LOCAL_PROBE: 'off', OPEN_DOTS_DATA_DIR: path.join(os.tmpdir(), 'pond-container-test') },
  stdio: 'inherit',
});
const code = await new Promise((r) => child.on('exit', r));
assert.equal(code, 0, 'container checks');

// Not in a container: nothing changes.
const plain = await import('../lib/container.js');
assert.equal(plain.IN_CONTAINER, false);
assert.equal(plain.hostUrl('http://127.0.0.1:8000/v1'), '');
console.log('container tests passed');
