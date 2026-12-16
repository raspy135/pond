import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'pond-side-'));
process.env.OPEN_DOTS_DATA_DIR = tempRoot;
const { CONFIG } = await import('../lib/config.js');
CONFIG.shareDir = path.join(tempRoot, 'share');
const sp = await import('../lib/side-projects.js');
const storage = await import('../lib/storage.js');
const workspaces = await import('../lib/workspaces.js');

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

test('judge: parses valid verdicts, ignores unknown ids, and fails closed on bad output', () => {
  const candidates = [{ id: 'a', title: 'Deep study' }, { id: 'b', title: 'File path cheat sheet' }, { id: 'c', title: 'Legacy approve' }];
  assert.equal(sp.parseJudgements(null, candidates), null);
  assert.equal(sp.parseJudgements({}, candidates), null);
  const parsed = sp.parseJudgements({
    verdicts: [
      { id: 'a', verdict: 'approve', reason: 'Substantial and high-value.' },
      { id: 'b', verdict: 'reject', reason: 'Too trivial.' },
      { id: 'c', verdict: 'propose', reason: 'Also accepted.' },
      { id: 'unknown', verdict: 'approve', reason: 'Should be ignored.' },
      { id: 'a2', verdict: 'maybe', reason: 'Invalid verdict.' },
    ],
  }, candidates);
  assert.equal(parsed.size, 3);
  assert.deepEqual(parsed.get('a'), { verdict: 'approve', reason: 'Substantial and high-value.' });
  assert.deepEqual(parsed.get('b'), { verdict: 'reject', reason: 'Too trivial.' });
  assert.deepEqual(parsed.get('c'), { verdict: 'approve', reason: 'Also accepted.' });
});

test('judge: approves good ideas, rejects weak ones, and drops repeatedly omitted ones', () => {
  const idea = (id, extra = {}) => ({ id, title: id, plan: 'p', status: 'idea', ...extra });
  const verdicts = new Map([
    ['good', { verdict: 'approve', reason: 'Strong idea.' }],
    ['weak', { verdict: 'reject', reason: 'Low value.' }],
  ]);
  const r1 = sp.applyJudgements([idea('good'), idea('weak'), idea('omitted')], ['good', 'weak', 'omitted'], verdicts, '2026-12-14T00:00:00Z');
  assert.deepEqual(r1.approved.map((x) => x.id), ['good']);
  assert.deepEqual(r1.rejected.map((x) => x.id), ['weak']);
  assert.equal(r1.ideas.find((x) => x.id === 'omitted').status, 'idea');
  assert.equal(r1.ideas.find((x) => x.id === 'omitted').judgeAttempts, 1);
  // Second omission rejects so it never loops forever
  const r2 = sp.applyJudgements(r1.ideas, ['omitted'], new Map(), '2026-12-14T01:00:00Z');
  assert.deepEqual(r2.rejected.map((x) => x.id), ['omitted']);
  assert.equal(r2.ideas.find((x) => x.id === 'omitted').status, 'rejected');
  // Rejected titles cannot be re-added by mergeIdeas
  const merged = sp.mergeIdeas(r2.ideas, [{ title: 'weak', plan: 'try again' }]);
  assert.equal(merged.length, r2.ideas.length);
});

test('proposal timing: daytime window (09:00–21:00) with randomized scheduling', () => {
  const local = (day, h, m = 0) => new Date(2026, 11, day, h, m, 0, 0).getTime();
  assert.equal(sp.isProposalWindow(local(14, 5, 50)), false);
  assert.equal(sp.isProposalWindow(local(14, 9, 0)), true);
  assert.equal(sp.isProposalWindow(local(14, 15, 30)), true);
  assert.equal(sp.isProposalWindow(local(14, 21, 0)), false);

  // Early morning (05:30) → same day between 09:15 and 13:00
  const fromEarly = new Date(sp.nextProposalTime(local(14, 5, 30), () => 0.5));
  assert.equal(fromEarly.getDate(), 14);
  assert.equal(sp.isProposalWindow(fromEarly.getTime()), true);
  assert.ok(fromEarly.getHours() >= 9 && fromEarly.getHours() <= 13);

  // Late night (22:30) → next day between 09:15 and 13:00
  const fromNight = new Date(sp.nextProposalTime(local(14, 22, 30), () => 0.25));
  assert.equal(fromNight.getDate(), 15);
  assert.equal(sp.isProposalWindow(fromNight.getTime()), true);

  // Daytime (14:00) → 15 to 90 min later on the same day
  const dayLow = Date.parse(sp.nextProposalTime(local(14, 14, 0), () => 0));
  const dayHigh = Date.parse(sp.nextProposalTime(local(14, 14, 0), () => 0.99));
  assert.equal(Math.round((dayLow - local(14, 14, 0)) / 60_000), 15);
  assert.ok(dayHigh > dayLow && Math.round((dayHigh - local(14, 14, 0)) / 60_000) <= 90);

  // Near end of daytime (20:40 + ~90m crosses 21:00) → wraps to next day daytime
  const wrapped = new Date(sp.nextProposalTime(local(14, 20, 40), () => 0.9));
  assert.equal(wrapped.getDate(), 15);
  assert.equal(sp.isProposalWindow(wrapped.getTime()), true);
});

test('autonomous start & daytime delivery: starts approved ideas directly, delivers finished work during daytime', () => {
  const local = (h, m = 0) => new Date(2026, 11, 14, h, m, 0, 0).getTime();
  const iso = (h, m = 0) => new Date(local(h, m)).toISOString();
  const idea = (id, status) => ({ id, title: id, plan: 'p', status });
  const proj = (id, status, pendingReport = null) => ({ id, title: id, plan: 'p', status, pendingReport });

  // Picks approved idea when nothing is active; waits while another project is active
  assert.equal(sp.pickNextToStart({ ideas: [idea('raw', 'idea'), idea('rej', 'rejected'), idea('ok', 'approved')], projects: [] }).id, 'ok');
  assert.equal(sp.pickNextToStart({ ideas: [idea('ok', 'approved')], projects: [proj('busy', 'active')] }), null);
  assert.equal(sp.pickNextToStart({ ideas: [idea('raw', 'idea'), idea('rej', 'rejected')], projects: [] }), null);

  // Finished work reports only during daytime once reportAfter passes, never for dropped projects
  const state = {
    ideas: [],
    projects: [
      proj('due1', 'done', { milestone: 'Built it', reportAfter: iso(13, 10) }),
      proj('later', 'done', { milestone: 'Later', reportAfter: iso(15, 0) }),
      proj('dropped', 'dropped', { milestone: 'Gone', reportAfter: iso(12, 0) }),
    ],
  };
  assert.deepEqual(sp.pickPendingReports(state, local(5, 30)), []);
  assert.deepEqual(sp.pickPendingReports(state, local(14, 0)).map((x) => x.id), ['due1']);
  assert.deepEqual(sp.pickPendingReports(state, local(15, 10)).map((x) => x.id), ['due1', 'later']);
});

test('discard removes the dedicated session, workspace folder/files, and marks the report card discarded', async () => {
  const reportChat = await storage.createSession('Main chat', { activate: true });
  const spSession = await storage.createSession('⚡ Side project · Cleanup test', { activate: false });
  const ws = await workspaces.createWorkspace('Side - Cleanup test');
  const noteFile = path.join(ws.dir, 'summary.md');
  writeFileSync(noteFile, '# Done\n', 'utf8');
  assert.equal(existsSync(noteFile), true);

  const started = await sp.sideProjectCommand({ action: 'start', title: 'Cleanup test', plan: 'Write a summary.' });
  await storage.appendToSession(reportChat.id, {
    role: 'assistant', content: 'Ready', proactive: true, tag: 'Side project',
    sideProject: { id: started.id, sessionId: spSession.id, title: 'Cleanup test', discarded: false },
  });
  // Attach session/workspace/reportSessionId onto the stored project as workStep + deliverReport do
  await storage.updateJson('side-projects.json', {}, (s) => ({
    ...s,
    projects: (s.projects || []).map((p) => (p.id === started.id ? { ...p, sessionId: spSession.id, workspace: ws.id, reportSessionId: reportChat.id, status: 'done' } : p)),
  }));

  const res = await sp.sideProjectCommand({ action: 'discard', id: started.id });
  assert.equal(res.ok, true);
  assert.equal(res.discardedSessionId, spSession.id);
  assert.equal(await storage.loadSession(spSession.id), null, 'Side project session deleted');
  assert.equal(await workspaces.getWorkspace(ws.id), null, 'Side project workspace deleted');
  assert.equal(existsSync(ws.dir), false, 'Side project workspace folder and files removed');
  const updatedMain = await storage.loadSession(reportChat.id);
  const spMsg = updatedMain.messages.find((m) => m.sideProject?.id === started.id);
  assert.equal(spMsg?.sideProject?.discarded, true, 'Report card marked discarded');
});

test('dismiss hides a side project from the sidebar without deleting session, files, or report card', async () => {
  const reportChat = await storage.createSession('Main chat dismiss', { activate: true });
  const spSession = await storage.createSession('⚡ Side project · Keep files test', { activate: false });
  const ws = await workspaces.createWorkspace('Side - Keep files test');
  const noteFile = path.join(ws.dir, 'notes.md');
  writeFileSync(noteFile, '# Keep me\n', 'utf8');

  const started = await sp.sideProjectCommand({ action: 'start', title: 'Keep files test', plan: 'Write notes.' });
  await storage.appendToSession(reportChat.id, {
    role: 'assistant', content: 'Ready', proactive: true, tag: 'Side project',
    sideProject: { id: started.id, sessionId: spSession.id, title: 'Keep files test', discarded: false },
  });
  await storage.updateJson('side-projects.json', {}, (s) => ({
    ...s,
    projects: (s.projects || []).map((p) => (p.id === started.id ? { ...p, sessionId: spSession.id, workspace: ws.id, reportSessionId: reportChat.id, status: 'done' } : p)),
  }));

  assert.equal((await sp.getPublicSideProjects()).projects.some((p) => p.id === started.id), true, 'Visible before dismiss');
  const res = await sp.sideProjectCommand({ action: 'dismiss', id: started.id });
  assert.equal(res.ok, true);
  assert.equal(res.dismissed, true);
  assert.equal(res.status, 'done');
  assert.equal((await sp.getPublicSideProjects()).projects.some((p) => p.id === started.id), false, 'Hidden from sidebar after dismiss');
  assert.ok(await storage.loadSession(spSession.id), 'Side project session preserved');
  assert.ok(await workspaces.getWorkspace(ws.id), 'Side project workspace preserved');
  assert.equal(existsSync(noteFile), true, 'Side project files preserved');
  const updatedMain = await storage.loadSession(reportChat.id);
  const spMsg = updatedMain.messages.find((m) => m.sideProject?.id === started.id);
  assert.equal(spMsg?.sideProject?.discarded, false, 'Report card not marked discarded');
  assert.ok((await sp.sideProjectCommand({ action: 'dismiss', id: 'nope' })).error);

  // Resuming via start clears dismissed and makes it visible again
  const resumed = await sp.sideProjectCommand({ action: 'start', id: started.id });
  assert.equal(resumed.ok, true);
  assert.equal((await sp.getPublicSideProjects()).projects.some((p) => p.id === started.id), true, 'Visible again after resume');
  await sp.sideProjectCommand({ action: 'discard', id: started.id });
});

test('the chat can hand over, list, pause, resume and drop a project', async () => {
  assert.ok((await sp.sideProjectCommand({ action: 'start' })).error);
  const started = await sp.sideProjectCommand({ action: 'start', title: 'Microwave remote', plan: 'ESP32 design, parts list and firmware.' });
  assert.equal(started.ok, true);
  let list = await sp.sideProjectCommand({ action: 'list' });
  assert.deepEqual(list.projects.filter((p) => p.id === started.id).map((p) => [p.title, p.status]), [['Microwave remote', 'active']]);
  assert.equal((await sp.sideProjectCommand({ action: 'stop', id: started.id })).status, 'paused');
  assert.equal((await sp.sideProjectCommand({ action: 'start', id: started.id })).ok, true);
  assert.equal((await sp.sideProjectCommand({ action: 'drop', id: started.id })).status, 'dropped');
  list = await sp.sideProjectCommand({ action: 'list' });
  assert.equal(list.projects.find((p) => p.id === started.id).status, 'dropped');
  assert.ok((await sp.sideProjectCommand({ action: 'stop', id: 'nope' })).error);
});

test('stealth & instant interrupt: hides autonomous in-progress work until delivered, and noteUserActivity fires synchronously', async () => {
  // Hidden workspace stays out of listWorkspaces() until revealed
  const ws = await workspaces.createWorkspace('Side - Secret build', { hidden: true });
  assert.equal((await workspaces.listWorkspaces()).some((w) => w.id === ws.id), false);
  assert.equal((await workspaces.getWorkspace(ws.id))?.id, ws.id);
  await workspaces.setWorkspaceHidden(ws.id, false);
  assert.equal((await workspaces.listWorkspaces()).some((w) => w.id === ws.id), true);
  await workspaces.deleteWorkspace(ws.id, { removeFiles: true });

  // Autonomous active or undelivered project is hidden from public sidebar state; delivered one is shown
  await storage.updateJson('side-projects.json', {}, (s) => ({
    ...s,
    projects: [
      { id: 'auto-wip', title: 'Hidden WIP', plan: 'p', autonomous: true, status: 'active' },
      { id: 'auto-wait', title: 'Hidden Waiting Delivery', plan: 'p', autonomous: true, status: 'done', pendingReport: { reportAfter: '2099-01-01T00:00:00Z' } },
      { id: 'auto-done', title: 'Delivered Build', plan: 'p', autonomous: true, status: 'done', pendingReport: null, reportedAt: '2026-12-14T20:00:00Z' },
    ],
  }));
  const pub = await sp.getPublicSideProjects();
  assert.deepEqual(pub.projects.map((p) => p.id), ['auto-done']);

  // noteUserActivity immediately notifies listeners (for C=1 abort) and marks not idle
  let notified = 0;
  sp.onUserActivity(() => { notified += 1; });
  sp.noteUserActivity();
  assert.equal(notified, 1);
  assert.equal(sp.isIdleNow(), false);
});

test('not idle right after start-up, so nothing begins the moment Pond boots', () => {
  assert.equal(sp.isIdleNow(), false);
});

test('every tool with a handler is in the list the model sees', async () => {
  const tools = await import('../lib/tools.js');
  assert.deepEqual(tools.toolsMissingDefinition(), []);
});
