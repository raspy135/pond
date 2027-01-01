// The nightly dream (lib/dream.js): it reads chats even when the fast model's computer is off, and a chat it could not
// read waits for the next dream instead of being dropped.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pond-dream-'));
process.env.OPEN_DOTS_DATA_DIR = dir;

const calls = [];
let answerRead = () => '{"facts":[]}', answerSort = () => '{}', plan = { core: ['Ryo plays the cello'], docs: [], append: [], delete: [], summary: 'ok' };
const listen = (handler) => new Promise((ok) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => ok(s)); });
const main = await listen((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const { model, messages, max_tokens } = JSON.parse(body), reading = messages[0].content.startsWith('You read a conversation');
    calls.push({ model, reading, user: messages[1].content, max_tokens });
    const content = reading ? answerRead(messages[1].content) : messages[0].content.startsWith('You look over') ? answerSort() : JSON.stringify(plan);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
});
const gone = await listen(() => {});
const port = (s) => s.address().port;
const deadPort = port(gone);
await new Promise((ok) => gone.close(ok)); // the other computer is off

const { ensureData, readJson, writeJson, saveSession, saveSessionsIndex } = await import('../lib/storage.js');
const { completeText } = await import('../lib/llm.js');
const { runDream, undoLastDream, joinDocs } = await import('../lib/dream.js');
await ensureData();
const profile = (p, model) => ({ label: model, baseUrl: `http://127.0.0.1:${p}/v1`, apiKey: '', model, contextLength: 128000 });
const setModels = (profiles) => writeJson('llm.json', { activeProfile: 'main', fastProfile: 'fast', profiles });
await setModels({ main: profile(port(main), 'main-model'), fast: profile(deadPort, 'fast-model') });

// Background calls: the main model steps in when the fast one's server is off, but text never goes from home to a cloud model
answerRead = () => 'hello';
assert.equal(await completeText({ system: 'You read a conversation', user: 'x' }), 'hello');
assert.equal(calls.at(-1).model, 'main-model');
await setModels({ main: { ...profile(port(main), 'main-model'), baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test' }, fast: profile(deadPort, 'fast-two') });
await assert.rejects(completeText({ system: 's', user: 'x' }), /fetch failed/);
await setModels({ main: profile(port(main), 'main-model'), fast: profile(deadPort, 'fast-model') });

const ago = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
const chats = [['a', 'I play the cello', 2], ['b', 'My sister is Mina', 3], ['old', 'I moved to Kyoto', 24 * 5]];
for (const [id, content, h] of chats) await saveSession({ id, title: id, createdAt: ago(h), updatedAt: ago(h), messages: [{ role: 'user', content, ts: ago(h) }] });
await saveSessionsIndex({ activeId: 'a', sessions: chats.map(([id, , h]) => ({ id, title: id, createdAt: ago(h), updatedAt: ago(h) })) });
const fact = (f) => JSON.stringify({ facts: [{ fact: f, topic: 't', kind: 'profile' }] });
const readNow = () => calls.splice(0).filter((c) => c.reading).map((c) => c.user.match(/Chat "(\w+)"/)[1]);

// One chat gets no usable answer: it is reported and kept
await writeJson('dream-state.json', { lastDreamAt: ago(24), unread: [] });
calls.length = 0;
answerRead = (u) => (u.includes('sister') ? '' : fact('Ryo plays the cello'));
let run = await runDream();
assert.equal(run.ok, true);
assert.deepEqual([run.stats.chats, run.stats.facts, run.stats.unread], [1, 1, 1]);
assert.ok(calls.filter((c) => c.reading).every((c) => c.max_tokens >= 8000), 'room for a model that thinks first');
assert.deepEqual(readNow(), ['a', 'b']);

// The next dream reads only that one; after that nothing is left
answerRead = () => fact('Mina is the sister of Ryo');
run = await runDream();
assert.deepEqual(readNow(), ['b']);
assert.equal(run.stats.unread, 0);
await runDream();
assert.deepEqual(readNow(), []);

// Undo puts the chats it read back on the list
await writeJson('dream-state.json', { lastDreamAt: ago(24), unread: [] });
await runDream(); calls.length = 0;
await undoLastDream();
await runDream();
assert.deepEqual(readNow().sort(), ['a', 'b']);

// A chat that never works is given up on after three dreams
await writeJson('dream-state.json', { lastDreamAt: ago(2.5), unread: [] });
answerRead = () => 'no json here';
for (let i = 0; i < 4; i++) await runDream();
assert.deepEqual(readNow(), ['a', 'a', 'a']);

// State from before the list existed, with the signs of lost chats: recent ones are read again, once
answerRead = () => fact('Ryo lives in Kyoto');
await writeJson('dream-state.json', { lastDreamAt: ago(1), lastRun: { ok: true, stats: { chats: 1, facts: 0 } } });
await runDream();
assert.deepEqual(readNow(), ['a', 'b', 'old']);
await runDream();
assert.deepEqual(readNow(), []);

// Joining docs: by code, every line kept, links follow; nonsense from the model is ignored
const doc = (name, content) => ({ name, title: name.toUpperCase(), description: `about ${name}`, content });
const four = [doc('cat', '- Mugi, see [[vet]]'), doc('vet', '- Aoba clinic'), doc('work', '- printer, not [[cat]]'), doc('big', 'x'.repeat(7990))];
let j = joinDocs(four, [{ into: 'cat', title: 'Mugi', description: 'the cat', from: ['cat', 'vet', 'nope'] }, { into: 'work', from: ['vet', 'work'] }, { into: 'work', from: ['work', 'big'] }, { into: 'big', from: ['work', 'cat'] }, null, { from: 'x' }]);
assert.deepEqual([j.docs.map((d) => d.name).sort(), j.joined, j.gone], [['big', 'cat', 'work'], ['cat'], ['vet']]);
assert.equal(j.docs.find((d) => d.name === 'cat').content, '## CAT\n- Mugi, see [[cat]]\n\n## VET\n- Aoba clinic');
assert.equal(joinDocs(four, 'nonsense').docs.length, 4);
j = joinDocs(four, [{ into: 'home', from: ['vet', 'work'] }]);
assert.deepEqual(j.gone.sort(), ['vet', 'work']);
assert.match(j.relink('see [[vet]]'), /\[\[home\]\]/);

// A quiet night sorts once; the contradictions reach the rewrite; a core fact keeps its id when its link moves; undo brings all back
const { writeMemoryDoc, listMemoryDocs, readMemoryDoc } = await import('../lib/memory-docs.js');
for (const d of four) await writeMemoryDoc(d);
await writeJson('memory.json', [{ id: 'keep', fact: 'The vet is in [[vet]]', createdAt: ago(900), source: 'chat' }]);
await writeJson('dream-state.json', { lastDreamAt: ago(0), unread: [] });
answerSort = () => JSON.stringify({ groups: [{ into: 'cat', title: 'Mugi', description: 'the cat', from: ['cat', 'vet'] }], conflicts: [{ facts: ['born 2020', 'born 2021'], where: ['cat', 'core'], keep: '' }] });
plan = { core: ['The vet is in [[vet]]'], docs: [], append: [{ name: 'cat', lines: ['- eats fish'] }], delete: [], summary: 'ok' };
calls.length = 0;
run = await runDream({ reason: 'nightly' });
assert.deepEqual([run.ok, run.stats.docsJoined, run.stats.conflicts], [true, 1, 1]);
assert.match(calls.at(-1).user, /JUST JOINED[^\n]*cat[\s\S]*"born 2020" \(cat\) vs "born 2021" \(core\) → nothing shows which is right/);
assert.deepEqual((await listMemoryDocs()).map((d) => d.name), ['big', 'cat', 'work']);
assert.match((await readMemoryDoc('cat')).content, /Aoba clinic[\s\S]*eats fish/);
assert.match((await readMemoryDoc('work')).content, /\[\[cat\]\]/);
const [kept] = await readJson('memory.json', []);
assert.deepEqual([kept.id, kept.fact], ['keep', 'The vet is in [[cat]]']);
calls.length = 0;
assert.equal((await runDream({ reason: 'nightly' })).skipped, true);
assert.equal(calls.length, 0, 'the next quiet night costs nothing');
await undoLastDream();
assert.deepEqual((await listMemoryDocs()).map((d) => d.name), ['big', 'cat', 'vet', 'work']);
assert.equal((await readMemoryDoc('cat')).content, '- Mugi, see [[vet]]');

// The sorting answer is unusable: the dream goes on without it
answerSort = () => 'hmm';
await writeJson('dream-state.json', { lastDreamAt: ago(0), unread: [] });
plan = { core: ['The vet is in [[vet]]'], docs: [], append: [], delete: [], summary: 'ok' };
run = await runDream({ reason: 'nightly' });
assert.deepEqual([run.ok, run.stats.docsJoined], [true, 0]);
assert.ok(!(await readJson('dream-state.json', {})).sortedAt, 'the next dream sorts');
let n = 0;
answerSort = () => (n++ ? '{"groups":[],"conflicts":[]}' : '{"groups":[');
run = await runDream({ reason: 'nightly' });
assert.deepEqual([n, run.stats.sorted], [2, true]);
assert.ok((await readJson('dream-state.json', {})).sortedAt);

// No model at all: the dream fails as a whole (and is tried again that night), and nothing counts as read
await writeJson('dream-state.json', { lastDreamAt: ago(24), unread: [] });
await setModels({ main: profile(deadPort, 'main-gone'), fast: profile(deadPort, 'fast-model') });
run = await runDream();
assert.equal(run.ok, false);
assert.ok(Math.abs(Date.parse((await readJson('dream-state.json', {})).lastDreamAt) - (Date.now() - 24 * 3_600_000)) < 60_000);

main.close();
rmSync(dir, { recursive: true, force: true });
console.log('dream: ok');
process.exit(0);
