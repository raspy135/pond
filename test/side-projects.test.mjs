import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OPEN_DOTS_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'pond-side-'));
const sp = await import('../lib/side-projects.js');

test('local model check: local servers yes, cloud APIs no', () => {
  assert.equal(sp.isLocalBaseUrl('http://localhost:11434/v1'), true);
  assert.equal(sp.isLocalBaseUrl('http://192.168.11.206:8000/v1'), true);
  assert.equal(sp.isLocalBaseUrl('https://api.openai.com/v1'), false);
  assert.equal(sp.isLocalBaseUrl(''), false);
});

test('ideas: new ones are added once, junk and repeats are dropped', () => {
  const a = sp.mergeIdeas([], [{ title: 'Smart bulb control', plan: 'A plugin that switches Hue bulbs.', said: 'thinking of buying a smart bulb' }, { title: 'x', plan: 'too short a title' }, { title: 'No plan' }]);
  assert.equal(a.length, 1);
  assert.equal(a[0].status, 'idea');
  const b = sp.mergeIdeas(a, [{ title: 'smart bulb  control!', plan: 'again' }, { title: 'GPU price history', plan: 'A chart of daily prices.' }]);
  assert.deepEqual(b.map((x) => x.title), ['Smart bulb control', 'GPU price history']);
  const c = sp.mergeIdeas(b, [{ title: 'NAS backup plan', plan: 'p' }], [{ title: 'NAS backup plan' }]); // already a project
  assert.equal(c.length, 2);
});

test('proposal: one a day, one open offer at a time, newest wish first', () => {
  const idea = (id, status, extra = {}) => ({ id, title: id, plan: 'p', status, ...extra });
  const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
  assert.equal(sp.pickProposal({ ideas: [idea('a', 'idea'), idea('b', 'idea')], projects: [], lastProposalAt: null }).id, 'b');
  assert.equal(sp.pickProposal({ ideas: [idea('a', 'idea')], projects: [], lastProposalAt: hoursAgo(3) }), null);
  assert.equal(sp.pickProposal({ ideas: [idea('a', 'idea'), idea('b', 'proposed', { proposedAt: hoursAgo(30) })], projects: [], lastProposalAt: hoursAgo(30) }), null);
  assert.equal(sp.pickProposal({ ideas: [idea('a', 'idea'), idea('b', 'dropped')], projects: [], lastProposalAt: hoursAgo(30) }).id, 'a');
});

test('the chat can hand over, list, pause, resume and drop a project', async () => {
  assert.ok((await sp.sideProjectCommand({ action: 'start' })).error);
  const started = await sp.sideProjectCommand({ action: 'start', title: 'Microwave remote', plan: 'ESP32 design, parts list and firmware.' });
  assert.equal(started.ok, true);
  let list = await sp.sideProjectCommand({ action: 'list' });
  assert.deepEqual(list.projects.map((p) => [p.title, p.status]), [['Microwave remote', 'active']]);
  assert.equal((await sp.sideProjectCommand({ action: 'stop', id: started.id })).status, 'paused');
  assert.equal((await sp.sideProjectCommand({ action: 'start', id: started.id })).ok, true);
  assert.equal((await sp.sideProjectCommand({ action: 'drop', id: started.id })).status, 'dropped');
  list = await sp.sideProjectCommand({ action: 'list' });
  assert.equal(list.projects[0].status, 'dropped');
  assert.ok((await sp.sideProjectCommand({ action: 'stop', id: 'nope' })).error);
});

test('not idle right after start-up, so nothing begins the moment Pond boots', () => {
  assert.equal(sp.isIdleNow(), false);
});

test('every tool with a handler is in the list the model sees', async () => {
  const tools = await import('../lib/tools.js');
  assert.deepEqual(tools.toolsMissingDefinition(), []);
});
