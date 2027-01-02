// First start after the update that brought the Windows sandbox: the file root, Pond Share and the one message.
// The step itself is plain file work, so it runs here on any system, on folders made for the test.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pond-sandbox-upgrade-'));
process.env.OPEN_DOTS_DATA_DIR = path.join(tmp, 'data');
const { CONFIG, loadRuntimeSettings } = await import('../lib/config.js');
const { sandboxUpgrade, announceSandboxUpgrade, moveShare } = await import('../lib/sandbox-upgrade.js');
const { getActiveSession, readJson } = await import('../lib/storage.js');

const home = path.join(tmp, 'home');
const root = path.join(home, 'Pond');
const share = path.join(root, 'Pond Share');
const oldShare = path.join(home, 'Documents', 'Pond Share');
const forget = () => rmSync(path.join(process.env.OPEN_DOTS_DATA_DIR, 'sandbox-upgrade.json'), { force: true });
const messages = async () => (await getActiveSession()).session.messages.length;
const base = { applies: true, home, root, share, shareSet: false };
await loadRuntimeSettings();

// not Windows, in a container, or POND_SANDBOX=off: nothing
assert.equal(await sandboxUpgrade({ ...base, applies: false, existing: true, rootSet: false }), null);

// a first run: nothing to move, nothing to say
let s = await sandboxUpgrade({ ...base, existing: false, rootSet: false });
assert.equal(s.kind, 'new');
assert.equal(await announceSandboxUpgrade(), false);
console.log('ok   first run: quiet');

// an install that had Documents by default: Pond Share moves, the root is saved, one message
forget();
mkdirSync(path.join(oldShare, 'trip'), { recursive: true });
writeFileSync(path.join(oldShare, 'trip', 'index.html'), '<p>page</p>');
writeFileSync(path.join(home, 'Documents', 'taxes.txt'), 'mine');
mkdirSync(share, { recursive: true }); // made empty by an earlier start
s = await sandboxUpgrade({ ...base, existing: true, rootSet: false });
assert.equal(s.kind, 'moved-root');
assert.equal(s.share, 'moved');
assert.equal(readFileSync(path.join(share, 'trip', 'index.html'), 'utf8'), '<p>page</p>', 'Pond Share came along');
assert.ok(!existsSync(oldShare), 'and left Documents');
assert.equal(readFileSync(path.join(home, 'Documents', 'taxes.txt'), 'utf8'), 'mine', 'the rest of Documents is untouched');
assert.equal((await readJson('settings.json', {})).fsRoot, root, 'the file root is saved');
assert.equal(CONFIG.fsRoot, root);
let before = await messages();
assert.equal(await announceSandboxUpgrade(), true);
let msg = (await getActiveSession()).session.messages.at(-1).content;
assert.ok(msg.includes(path.join(home, 'Documents')) && msg.includes(root) && /Pond Share moved with it/.test(msg) && /POND_SANDBOX=off/.test(msg), msg);
assert.equal(await announceSandboxUpgrade(), false, 'said once');
assert.equal(await messages(), before + 1);
assert.deepEqual(await sandboxUpgrade({ ...base, existing: true, rootSet: false }), { ...s, told: true }, 'and decided once');
console.log('ok   Documents by default → Pond\'s folder, Pond Share moved, one message');

// the new place already has files: Pond Share stays, and the message says where it is
forget();
mkdirSync(oldShare, { recursive: true });
writeFileSync(path.join(oldShare, 'old.txt'), 'old');
s = await sandboxUpgrade({ ...base, existing: true, rootSet: false });
assert.equal(s.share, 'kept');
assert.equal(readFileSync(path.join(oldShare, 'old.txt'), 'utf8'), 'old');
assert.ok(existsSync(path.join(share, 'trip', 'index.html')), 'nothing overwritten');
CONFIG.language = 'ja';
assert.equal(await announceSandboxUpgrade(), true);
msg = (await getActiveSession()).session.messages.at(-1).content;
assert.ok(/Pond Share は移動できず/.test(msg) && msg.includes(oldShare), msg);
CONFIG.language = 'en';
console.log('ok   Pond Share stays when the new place has files (Japanese message)');

// POND_SHARE_DIR in .env: Pond Share is not touched
forget();
s = await sandboxUpgrade({ ...base, existing: true, rootSet: false, shareSet: true });
assert.equal(s.share, 'none');
assert.ok(existsSync(path.join(oldShare, 'old.txt')));

// a file root the user set: it stays; one message. Already Pond's folder (back from the container): quiet
forget();
const mine = path.join(home, 'Work');
mkdirSync(mine, { recursive: true });
s = await sandboxUpgrade({ ...base, existing: true, rootSet: true, root: mine, share: path.join(mine, 'Pond Share') });
assert.equal(s.kind, 'own-root');
assert.ok(existsSync(path.join(oldShare, 'old.txt')), 'nothing moved');
before = await messages();
assert.equal(await announceSandboxUpgrade(), true);
msg = (await getActiveSession()).session.messages.at(-1).content;
assert.ok(msg.includes(mine) && /home folder or a drive is refused/.test(msg) && !/moved/.test(msg), msg);
forget();
s = await sandboxUpgrade({ ...base, existing: true, rootSet: true });
assert.equal(s.kind, 'ready');
assert.equal(await announceSandboxUpgrade(), false);
console.log('ok   a file root the user set stays (one message); Pond\'s folder already: quiet');

// v0.6.0 to v0.7.7: the default file root was ~/Pond, which on Windows is the install folder ~/pond
const { rootConflict, defaultFileRoot } = await import('../lib/file-root.js');
const { writeJson } = await import('../lib/storage.js');
const makePond = (dir) => {
  for (const d of ['lib', 'data', 'Pond Share']) mkdirSync(path.join(dir, d), { recursive: true });
  for (const f of ['server.js', '.env', 'lib/appcontainer_sandbox.py', 'Pond Share/page.html', 'budget.xlsx']) writeFileSync(path.join(dir, f), 'x');
};
const home2 = path.join(tmp, 'home2');
const app = path.join(home2, 'Pond');
makePond(app);
const where = { app, data: path.join(app, 'data') };
const files = path.join(home2, 'PondFiles');
for (const bad of [app, home2, path.join(app, 'data'), path.join(app, 'data', 'x'), path.join(app, 'lib')]) assert.ok(rootConflict(bad, where), bad);
for (const good of [files, path.join(home2, 'Pond2'), path.join(app, 'my files')]) assert.equal(rootConflict(good, where), '', good);
if (process.platform === 'win32') assert.ok(rootConflict(path.join(home2, 'pOnD'), where), 'case does not matter on Windows');
const other = { app: path.join(tmp, 'else'), data: path.join(tmp, 'else', 'data') };
assert.ok(rootConflict(app, other), "another Pond's folder");
assert.equal(defaultFileRoot(home2, where), files);
assert.equal(defaultFileRoot(home2, { app: files, data: path.join(files, 'data') }), path.join(home2, 'Pond Files'), 'installed in ~/PondFiles');

const old = { kind: 'new', root: app, told: true };
const now = { applies: true, existing: true, home: home2, root: files, share: path.join(files, 'Pond Share'), shareSet: false, where };
await writeJson('sandbox-upgrade.json', old);
s = await sandboxUpgrade({ ...now, rootSet: false });
assert.equal(s.kind, 'left-pond');
assert.equal(s.share, 'moved');
assert.deepEqual(s.left, ['budget.xlsx'], "the user's own files are named, Pond's are not");
assert.ok(existsSync(path.join(files, 'Pond Share', 'page.html')) && existsSync(path.join(app, 'budget.xlsx')) && existsSync(path.join(app, '.env')));
assert.equal(CONFIG.fsRoot, files);
assert.equal(CONFIG.shareDir, path.join(files, 'Pond Share'));
assert.equal(await announceSandboxUpgrade(), true);
msg = (await getActiveSession()).session.messages.at(-1).content;
assert.ok(msg.includes(app) && msg.includes(files) && msg.includes('budget.xlsx'), msg);
assert.equal(await announceSandboxUpgrade(), false, 'said once');
assert.equal((await sandboxUpgrade({ ...now, rootSet: true })).kind, 'left-pond', 'settled');
assert.equal(CONFIG.fsRoot, files);
console.log('ok   a file root that is the install folder: a new folder, Pond Share moved, one message');

// the same, with the folder saved in the settings (updated from before v0.6.0) and a second Pond there
rmSync(files, { recursive: true });
mkdirSync(path.join(app, 'Pond Share'), { recursive: true });
writeFileSync(path.join(app, 'Pond Share', 'page.html'), 'x');
await writeJson('sandbox-upgrade.json', { ...old, kind: 'moved-root' });
s = await sandboxUpgrade({ ...now, root: app, share: path.join(app, 'Pond Share'), rootSet: true, where: other });
assert.equal(s.kind, 'left-pond');
assert.ok(existsSync(path.join(files, 'Pond Share', 'page.html')));

// ~/Pond as a folder of its own (Pond installed elsewhere) stays, though the default has another name now
const home3 = path.join(tmp, 'home3');
mkdirSync(path.join(home3, 'Pond'), { recursive: true });
await writeJson('sandbox-upgrade.json', { ...old, root: path.join(home3, 'Pond') });
s = await sandboxUpgrade({ ...now, home: home3, root: path.join(home3, 'PondFiles'), rootSet: false, where: other });
assert.equal(s.kind, 'new');
assert.equal(CONFIG.fsRoot, path.join(home3, 'Pond'));
console.log('ok   second Pond; a ~/Pond that holds no Pond stays');

// moveShare on its own
assert.equal(await moveShare(path.join(tmp, 'nothing'), path.join(tmp, 'x')), 'none');
mkdirSync(path.join(tmp, 'empty'));
assert.equal(await moveShare(path.join(tmp, 'empty'), path.join(tmp, 'x')), 'none', 'an empty folder is left alone');
assert.ok(existsSync(path.join(tmp, 'empty')) && !existsSync(path.join(tmp, 'x')));

rmSync(tmp, { recursive: true, force: true });
console.log('sandbox upgrade tests passed');
