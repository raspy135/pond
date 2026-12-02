// Update check with a fake GitHub: tells once per new version, quiet when up to date / ahead / a local-only commit.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

process.env.OPEN_DOTS_DATA_DIR ||= mkdtempSync(path.join(os.tmpdir(), 'pond-update-test-'));
const { CONFIG } = await import('../lib/config.js');
const { checkForUpdate, updateCommand, compareVersions } = await import('../lib/update-check.js');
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
assert.match(msg, /Pond の新しい版があります\*\*（main に更新 2 件）/);
assert.match(msg, /- Japanese notifications\n- Web search: DuckDuckGo fallback/);
assert.ok(msg.includes(updateCommand({ channel: 'main' })) && /POND_CHANNEL/.test(updateCommand({ channel: 'main' })));
console.log('ok   branch install behind → one message with changes and the update line that stays on main (Japanese)');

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

// Release installs: compare tags with the latest release, show its notes.
assert.equal(compareVersions('v0.10.0', 'v0.9.3'), 1);
assert.equal(compareVersions('v1.0.0', 'v1.0.0-beta.2'), 1);
assert.equal(compareVersions('0.3.0', 'v0.3.0'), 0);
reply = { status: 200, body: { tag_name: 'v0.3.0', body: '', html_url: 'https://github.com/raspy135/pond/releases/tag/v0.3.0' } };
r = await checkForUpdate({ force: true, local: 'v0.3.0' });
assert.equal(r.upToDate, true);
assert.match(urls.at(-1), /\/releases\/latest$/);
reply = { status: 200, body: { tag_name: 'v0.4.0', body: '## What\'s new\r\n- Faster search\r\n- Getting started', html_url: 'https://github.com/raspy135/pond/releases/tag/v0.4.0' } };
r = await checkForUpdate({ force: true, local: 'v0.3.0' });
assert.equal(r.notified, true);
const relMsg = (await getActiveSession()).session.messages.at(-1).content;
assert.match(relMsg, /Pond v0\.4\.0 が出ました\*\*（今は v0\.3\.0）/);
assert.match(relMsg, /- Faster search/);
assert.match(relMsg, /releases\/tag\/v0\.4\.0/);
assert.ok(relMsg.includes(updateCommand()) && !/POND_CHANNEL/.test(updateCommand()));
r = await checkForUpdate({ force: true, local: 'v0.3.0' });
assert.equal(r.alreadyTold, true);
reply = { status: 404, body: {} };
r = await checkForUpdate({ force: true, local: 'v0.3.0' });
assert.equal(r.skipped, 'no-release');
console.log('ok   release install: newer tag → its release notes, once; same or no release → quiet');
console.log('update check tests passed');
