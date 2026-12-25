// An approval answered the moment it appears must reach the waiting tool (it used to be lost while Pond was still
// sending the notifications, and the tool then waited until the timeout).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pond-sentinel-'));
process.env.OPEN_DOTS_DATA_DIR = dir;
const { ensureData } = await import('../lib/storage.js');
const { requestApproval, listPendingApprovals, decideApproval } = await import('../lib/sentinel.js');
await ensureData();

for (const [decision, allowed] of [['deny', false], ['approve_once', true]]) {
  const answer = requestApproval('send_email', { to: 'a@example.com', subject: decision });
  let pending = [];
  while (!pending.length) pending = await listPendingApprovals().catch(() => []);
  await decideApproval(pending[0].id, decision);
  const r = await Promise.race([answer, new Promise((ok) => setTimeout(() => ok({ allowed: 'never answered' }), 3000))]);
  assert.equal(r.allowed, allowed, `${decision}: the tool got the answer`);
}
rmSync(dir, { recursive: true, force: true });
console.log('✓ sentinel answers');
process.exit(0);
