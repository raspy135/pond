// Update check with a fake GitHub: tells once per new version, quiet when up to date / ahead / a local-only commit.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

process.env.OPEN_DOTS_DATA_DIR ||= mkdtempSync(path.join(os.tmpdir(), 'pond-update-test-'));
const { CONFIG } = await import('../lib/config.js');
const { checkForUpdate, updateCommand } = await import('../lib/update-check.js');
const { getActiveSession } = await import('../lib/storage.js');

let reply = { status: 200, body: { status: 'identical', behind_by: 0, commits: [] } };
const urls = [];
globalThis.fetch = async (url) => { urls.push(String(url)); return { ok: reply.status < 400, status: reply.status, json: async () => reply.body }; };
const A = 'a'.repeat(40);

let r = await checkForUpdate({ force: true, local: A });
assert.equal(r.upToDate, true);
assert.match(urls[0], new RegExp(`/compare/${A}\\.\\.\\.main$`));

reply = { status: 404, body: {} };
r = await checkForUpdate({ force: true, local: A });
assert.equal(r.skipped, 'local-only');

CONFIG.language = 'ja';
reply = { status: 200, body: { status: 'behind', behind_by: 2, commits: [
  { sha: 'b'.repeat(40), commit: { message: 'Web search: DuckDuckGo fallback\n\nlong text' } },
  { sha: 'c'.repeat(40), commit: { message: 'Japanese notifications' } },
] } };
r = await checkForUpdate({ force: true, local: A });
assert.equal(r.notified, true);
const { session: s } = await getActiveSession();
const msg = s.messages.at(-1).content;
assert.match(msg, /Pond の新しい版があります\*\*（更新 2 件）/);
assert.match(msg, /- Japanese notifications\n- Web search: DuckDuckGo fallback/);
assert.ok(msg.includes(updateCommand()));
console.log('ok   behind → one message with changes and the update line (Japanese)');

r = await checkForUpdate({ local: A });          // same day: doesn't ask GitHub again
assert.equal(r.skipped, 'recent');
const before = s.messages.length;
r = await checkForUpdate({ force: true, local: A }); // same latest commit: not told twice
assert.equal(r.alreadyTold, true);
assert.equal((await getActiveSession()).session.messages.length, before);
console.log('ok   once a day, and once per version');

reply = { status: 200, body: { status: 'ahead', behind_by: 0, commits: [] } };
r = await checkForUpdate({ force: true, local: A });
assert.equal(r.upToDate, true);
r = await checkForUpdate({ force: true, local: '' });
assert.equal(r.skipped, 'unknown-version');
console.log('ok   ahead (dev checkout) and unknown version stay quiet');
console.log('update check tests passed');
