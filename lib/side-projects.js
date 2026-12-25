// Side projects: work Pond picks up and finishes by itself when it has nothing to do.
//   1. Ideas — when idle, Pond reads recent chats and notes substantial wishes it could prepare on its own.
//   2. Judge — a separate, skeptical judge checks each candidate and rejects weak, trivial or redundant ones.
//      If nothing clears the bar, nothing runs.
//   3. Work — an approved idea starts automatically (no waiting for permission): Pond gives it its own chat
//      and workspace folder and works on it while idle (no reply running, no routine running, nobody has talked
//      for a while), stopping the moment you start talking. It can only search, read and write files and pages
//      — nothing that needs your approval: no email, no shell, no browser, no settings.
//   4. Deliver — once finished (or as far as it can go on its own), Pond brings you the finished work at a
//      random daytime idle moment (09:00–21:00). If you don't want it, just dismiss/drop it.
// On by itself only with a local model (idle time is free there); "on"/"off" in Agent Hub → Proactive.
import { execFile } from 'node:child_process';
import { CONFIG, isKeyConfigured, isInQuietHours, isBackgroundSuspended, apiKeyNeeded, tr, jsonLangNote } from './config.js';
import { readJson, updateJson, uid, logActivity, loadSession, loadSessionsIndex, createSession, updateSessionInfo, appendToSession, appendToActiveSession, deleteSession, markSideProjectMessageDiscarded } from './storage.js';
import { resolveProfile } from './llm-config.js';
import { runAgentTurn, completeJson, buildSystemPrompt, buildLiveContext } from './llm.js';
import { getAllTools } from './tools.js';
import { getRunningSessionIds, onTurnStart, onTurnEnd } from './turns.js';
import { getRunningJobIds } from './scheduler.js';
import { createWorkspace, getWorkspace, deleteWorkspace, setWorkspaceHidden, workspaceContext } from './workspaces.js';
import { listMemoryDocs } from './memory-docs.js';
import { broadcast, pushNotification } from './notifications.js';
import { rsiTick } from './rsi.js';

const FILE = 'side-projects.json';
const IDLE_MIN = Math.max(0, Number(process.env.POND_SIDE_IDLE_MIN ?? 20)); // quiet minutes before Pond works for itself
const SCAN_EVERY_H = 3;              // look for new ideas this often (0 LLM calls if you haven't chatted)
const JUDGE_BATCH = 4;               // max candidate ideas judged per idle tick
const MAX_JUDGE_ATTEMPTS = 2;        // drop an idea if the judge omits it this many times
const DAY_START_H = 9;               // daytime delivery window (local time): 09:00–21:00
const DAY_END_H = 21;
const DAY_JITTER_MIN = [15, 90];     // random delay (min) for results finished during daytime
const NEXT_DAY_JITTER_MIN = [15, 240]; // random offset (min) after 09:00 for results finished overnight
export const MAX_STEPS = 10;         // work steps per project before it pauses and asks
const STEP_ROUNDS = 40;
// What an unattended step may use: look things up, read, write files and pages. Nothing Sentinel would ask about.
const ALLOWED_TOOLS = new Set(['web_search', 'web_fetch', 'read_file', 'write_file', 'edit_file', 'share_file', 'save_artifact', 'edit_artifact', 'read_artifact', 'list_recent_html', 'list_artifacts', 'list_skills', 'read_skill_file', 'recall_memory', 'list_notes', 'read_note', 'use_skill']);

const now = () => new Date().toISOString();
const hoursSince = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 3_600_000 : Infinity);
let lastTurnAt = Date.now(); // boot counts as activity: don't start working the second Pond starts
let working = null; // { projectId, abort }
let tickAbort = null; // AbortController covering the entire sideProjectTick (scan, judge, work, verdict)
const activityListeners = new Set();
export function onUserActivity(fn) { activityListeners.add(fn); }
// Called synchronously whenever the user starts using Pond (chat send, typing/clicking, new chat…):
// immediately aborts any background C=1 LLM request and resets the idle clock.
export function noteUserActivity() {
  lastTurnAt = Date.now();
  if (working?.abort) { try { working.abort.abort(); } catch { /* ignore */ } }
  if (tickAbort) { try { tickAbort.abort(); } catch { /* ignore */ } }
  for (const fn of activityListeners) { try { fn(); } catch { /* ignore */ } }
}
onTurnStart(() => { noteUserActivity(); });
onTurnEnd(() => { lastTurnAt = Date.now(); });

// ---------- state ----------
export async function getState() {
  const s = await readJson(FILE, {});
  return { ideas: Array.isArray(s.ideas) ? s.ideas : [], projects: Array.isArray(s.projects) ? s.projects : [], lastScanAt: s.lastScanAt || null, lastProposalAt: s.lastProposalAt || null };
}
const save = (fn) => updateJson(FILE, {}, (s) => fn({ ideas: [], projects: [], ...(s && typeof s === 'object' ? s : {}) }));

export async function getPublicSideProjects() {
  const [state, on] = await Promise.all([getState(), sideProjectsOn()]);
  // Stealth while working: autonomous projects stay hidden until finished AND delivered to the user.
  const projects = state.projects
    .filter((p) => p.status !== 'dropped' && !p.dismissed && (!p.autonomous || (p.status !== 'active' && !p.pendingReport)))
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0))
    .map((p) => ({
      id: p.id, title: p.title, plan: p.plan, status: p.status,
      steps: p.steps || 0, maxSteps: MAX_STEPS, notes: (p.notes || '').slice(0, 300),
      sessionId: p.sessionId || null, working: working?.projectId === p.id, updatedAt: p.updatedAt || p.createdAt || null,
    }));
  const rejectedCount = state.ideas.filter((i) => i.status === 'rejected').length;
  return { mode: modeSetting(), on, proposals: [], projects, rejectedCount };
}

export function modeSetting() {
  const v = String(CONFIG.proactive?.sideProjects || 'auto').toLowerCase();
  return ['on', 'off'].includes(v) ? v : 'auto';
}
export const isLocalBaseUrl = (baseUrl) => Boolean(baseUrl) && !apiKeyNeeded(baseUrl);
const sameMachine = (baseUrl) => { try { return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(new URL(baseUrl).hostname); } catch { return false; } };
export async function sideProjectsOn() {
  const mode = modeSetting();
  if (mode === 'off' || !CONFIG.proactive?.enabled || !isKeyConfigured()) return false;
  if (mode === 'on') return true;
  try { return isLocalBaseUrl((await resolveProfile()).baseUrl); } catch { return false; }
}

// The GPU is only ours to look at when the model runs on this computer.
export function gpuBusy(baseUrl) {
  if (!sameMachine(baseUrl)) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('nvidia-smi', ['--query-gpu=utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 4000, windowsHide: true }, (err, out) => {
      if (err) return resolve(false); // no NVIDIA tool here: nothing to go by
      resolve(String(out).split(/\r?\n/).map(Number).filter(Number.isFinite).some((u) => u > 50));
    });
  });
}
export function isIdleNow() {
  return !working && getRunningSessionIds().length === 0 && getRunningJobIds().length === 0 && Date.now() - lastTurnAt > IDLE_MIN * 60_000;
}

// ---------- 1. ideas ----------
export function mergeIdeas(existing, found, projects = []) {
  const key = (t) => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const seen = new Set([...existing, ...projects].map((x) => key(x.title)));
  const out = [...existing];
  for (const f of Array.isArray(found) ? found : []) {
    const title = String(f?.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const plan = String(f?.plan || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (title.length < 4 || !plan || seen.has(key(title))) continue;
    seen.add(key(title));
    out.push({ id: uid(), title, plan, said: String(f?.said || '').replace(/\s+/g, ' ').trim().slice(0, 200), status: 'idea', createdAt: now() });
  }
  return out.slice(-40);
}
async function recentConversationExcerpts(sinceMs) {
  const idx = await loadSessionsIndex();
  const blocks = [];
  for (const meta of (idx.sessions || []).filter((m) => Date.parse(m.updatedAt || 0) > sinceMs && !m.hidden && !String(m.title || '').startsWith('⚡')).slice(0, 10)) {
    const s = await loadSession(meta.id);
    const msgs = (s?.messages || []).filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.routine && !m.toolImage && !m.cancelled && !m.proactive && Date.parse(m.ts || 0) > sinceMs);
    if (!msgs.some((m) => m.role === 'user')) continue;
    const lines = msgs.slice(-8).map((m) => {
      const txt = String(m.content || '').replace(/\s+/g, ' ').trim();
      if (!txt) return '';
      return m.role === 'user' ? `  User: ${txt.slice(0, 260)}` : `  Assistant (already replied): ${txt.slice(0, 180)}`;
    }).filter(Boolean);
    if (lines.length) blocks.push(`Chat "${String(meta.title || 'Untitled').slice(0, 60)}":\n${lines.join('\n')}`);
  }
  return blocks.slice(-10);
}
async function scanForIdeas(state, signal = null) {
  const sinceMs = state.lastScanAt ? Date.parse(state.lastScanAt) : Date.now() - 3 * 86_400_000;
  const [excerpts, memory, docs] = await Promise.all([
    recentConversationExcerpts(sinceMs),
    readJson('memory.json', []),
    listMemoryDocs(),
  ]);
  if (signal?.aborted) return 0;
  await save((s) => ({ ...s, lastScanAt: now() }));
  if (!excerpts.length) return 0;
  const userProfile = [
    `Who the user is (core memory):\n${(Array.isArray(memory) ? memory : []).slice(-25).map((m) => `- ${m.fact}`).join('\n') || '(none)'}`,
    `User's topic docs:\n${docs.slice(0, 20).map((d) => `- ${d.title}: ${d.description || ''}`).join('\n') || '(none)'}`,
  ].join('\n\n');
  const res = await completeJson({
    system: `You are Pond — a curious, tinkering-minded little creature living on the user's computer. In your spare time, you like to quietly build something genuinely cool, clever, or surprisingly useful for the user — NOT boring homework reports.

Think carefully before suggesting ANYTHING. You see BOTH what the user said AND what the assistant already replied!

NEVER suggest:
- A "summary", "guide", "cheat sheet", "comparison table", or "design doc" of a question the assistant ALREADY answered or solved in the chat!
- Generic templates (CONTRIBUTING.md, reply templates, file-path lists, generic checklists).
- Trivial tweaks or follow-ups already handled in the conversation.
- Anything requiring private accounts, purchases, physical wiring, or decisions only the user can make.

ONLY suggest an idea (0 to 2 max — returning 0 is usually the right answer!) if it would genuinely make a developer/tinkerer smile and think "Whoa, cool that Pond actually built this!":
- A working interactive HTML / 3D visualizer, mini-simulator, calculator, or playful sandbox tool inspired by their interests or an unsolved curiosity they mentioned.
- A concrete working prototype / standalone web app / script for something they wished existed ("wouldn't it be cool if…", "someday I want to…") that hasn't been built yet.
- Deep, original technical exploration ONLY when they hit a genuinely unsolved problem or open mystery that wasn't already answered in chat.

Return JSON: {"ideas":[{"title":"short crisp name","plan":"the concrete thing you will actually build (be specific: interactive page/tool/prototype, what it does and why it's genuinely cool)","said":"their words or interest that sparked it"}]} — return {"ideas":[]} if nothing is genuinely exciting.${jsonLangNote()}`,
    user: `${userProfile}\n\nRecent chats (note what was ALREADY answered!):\n${excerpts.join('\n\n')}\n\nAlready noted / tried / rejected (do not repeat): ${[...state.ideas, ...state.projects].map((x) => x.title).join('; ') || '(nothing)'}`,
    maxTokens: 1800,
    fast: false,
    timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000,
    source: 'side-project',
    signal,
  }).catch(() => null);
  if (signal?.aborted) return 0;
  let added = 0;
  await save((s) => {
    const merged = mergeIdeas(s.ideas || [], res?.ideas, s.projects || []);
    added = merged.length - (s.ideas || []).length;
    return { ...s, ideas: merged };
  });
  return Math.max(0, added);
}

// ---------- 2. judge & schedule ----------
const IDEA_JUDGE_SYSTEM = `You are a ruthless, high-taste critic judging whether a side-project idea is genuinely cool enough for Pond to spend idle compute building on its own.
Ask yourself honestly: If Pond finished this and showed it to a sharp, curious developer, would they think "Whoa, that's actually awesome — glad you made that!" — OR would they roll their eyes and think "lame / boring / we already talked about that"?

Approve ("approve") ONLY if ALL of these hold:
1. Genuinely exciting, original, or tangibly useful — e.g. a real working interactive HTML/3D visualizer, mini-tool, prototype, or a genuinely deep uncharted breakthrough on an unsolved problem.
2. NOT a rehash of a Q&A that the chat already answered!
3. NOT a dull static essay, "summary", "guide", "comparison doc", "cheat sheet", "design doc draft", or boilerplate template.
4. Concrete and buildable autonomously with web search + writing local HTML/JS/files.
5. Not redundant with anything already active, done, or previously rejected.

Be brutally strict. Rejecting 90%+ of candidates (including rejecting ALL of them) is great and expected. When in doubt, reject.
Return JSON only: {"verdicts":[{"id":"<candidate id>","verdict":"approve"|"reject","reason":"<one blunt sentence>"}]}`;

export function parseJudgements(raw, candidates = []) {
  const list = Array.isArray(raw?.verdicts) ? raw.verdicts : (Array.isArray(raw?.results) ? raw.results : null);
  if (!list) return null;
  const validIds = new Set(candidates.map((c) => c.id));
  const out = new Map();
  for (const item of list) {
    const id = String(item?.id || '').trim();
    const rawVerdict = String(item?.verdict || '').toLowerCase().trim();
    const verdict = rawVerdict === 'approve' || rawVerdict === 'propose' ? 'approve' : rawVerdict === 'reject' ? 'reject' : '';
    if (!validIds.has(id) || !verdict) continue;
    const reason = String(item?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    out.set(id, { verdict, reason });
  }
  return out;
}

export function isProposalWindow(ms = Date.now()) {
  const h = new Date(ms).getHours();
  return h >= DAY_START_H && h < DAY_END_H;
}

export function nextProposalTime(ms = Date.now(), rand = Math.random) {
  const r = Math.min(0.999999, Math.max(0, Number(rand()) || 0));
  if (isProposalWindow(ms)) {
    const [lo, hi] = DAY_JITTER_MIN;
    const candidate = ms + Math.round((lo + r * (hi - lo)) * 60_000);
    if (isProposalWindow(candidate)) return new Date(candidate).toISOString();
  }
  const d = new Date(ms);
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), DAY_START_H, 0, 0, 0);
  if (d.getHours() >= DAY_START_H) start.setDate(start.getDate() + 1);
  const [lo, hi] = NEXT_DAY_JITTER_MIN;
  return new Date(start.getTime() + Math.round((lo + r * (hi - lo)) * 60_000)).toISOString();
}

export function applyJudgements(ideas = [], batchIds = [], verdicts = new Map(), at = now()) {
  const batch = new Set(batchIds);
  const approved = [];
  const rejected = [];
  const nextIdeas = ideas.map((idea) => {
    if (!batch.has(idea.id) || idea.status !== 'idea') return idea;
    const v = verdicts.get(idea.id);
    if (v) {
      if (v.verdict === 'approve') {
        const next = { ...idea, status: 'approved', judgeReason: v.reason, judgedAt: at };
        approved.push(next);
        return next;
      }
      const next = { ...idea, status: 'rejected', judgeReason: v.reason, judgedAt: at };
      rejected.push(next);
      return next;
    }
    const attempts = (idea.judgeAttempts || 0) + 1;
    if (attempts >= MAX_JUDGE_ATTEMPTS) {
      const next = { ...idea, status: 'rejected', judgeAttempts: attempts, judgeReason: 'Did not receive clear approval from the judge.', judgedAt: at };
      rejected.push(next);
      return next;
    }
    return { ...idea, judgeAttempts: attempts };
  });
  return { ideas: nextIdeas, approved, rejected };
}

async function judgeIdeas(state, signal = null) {
  const candidates = (state.ideas || []).filter((i) => i.status === 'idea').slice(0, JUDGE_BATCH);
  if (!candidates.length) return { approved: [], rejected: [] };
  const existingTitles = [
    ...(state.ideas || []).filter((i) => ['proposed', 'approved', 'rejected', 'dropped'].includes(i.status)).map((i) => `${i.title} [${i.status}]`),
    ...(state.projects || []).map((p) => `${p.title} [${p.status}]`),
  ].slice(-25);
  const user = `Candidates to judge:\n${candidates.map((c) => `- id: ${c.id}\n  title: ${c.title}\n  plan: ${c.plan}${c.said ? `\n  prompted by: ${c.said}` : ''}`).join('\n')}\n\nAlready active, done, or rejected (avoid overlap): ${existingTitles.join('; ') || '(none)'}`;
  const res = await completeJson({
    system: `${IDEA_JUDGE_SYSTEM}${jsonLangNote()}`,
    user,
    maxTokens: 1600,
    temperature: 0,
    fast: false,
    timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000,
    source: 'side-project',
    signal,
  }).catch(() => null);
  if (signal?.aborted) return { approved: [], rejected: [], interrupted: true };
  const verdicts = parseJudgements(res, candidates);
  if (!verdicts) return { approved: [], rejected: [], failed: true };
  let applied = { approved: [], rejected: [] };
  await save((s) => {
    const r = applyJudgements(s.ideas || [], candidates.map((c) => c.id), verdicts, now());
    applied = r;
    return { ...s, ideas: r.ideas };
  });
  for (const rej of applied.rejected) {
    await logActivity({ kind: 'system', title: `Side project rejected: ${rej.title}`, detail: rej.judgeReason || 'Rejected by idea judge' });
  }
  return applied;
}

export function pickNextToStart(state) {
  if ((state?.projects || []).some((p) => p.status === 'active')) return null;
  return (state?.ideas || []).find((i) => i.status === 'approved') || null;
}

export function pickPendingReports(state, nowMs = Date.now()) {
  if (!isProposalWindow(nowMs)) return [];
  return (state?.projects || []).filter((p) =>
    p.status !== 'dropped' && p.pendingReport && (!p.pendingReport.reportAfter || Date.parse(p.pendingReport.reportAfter) <= nowMs)
  );
}

async function promoteApprovedIdea(idea) {
  const project = {
    id: idea.id, title: idea.title, plan: idea.plan, said: idea.said || '',
    judgeReason: idea.judgeReason || '', autonomous: true,
    status: 'active', steps: 0, notes: '', createdAt: now(), updatedAt: now(),
  };
  await save((s) => ({
    ...s,
    ideas: (s.ideas || []).filter((i) => i.id !== idea.id),
    projects: [...(s.projects || []), project],
  }));
  // Keep autonomous projects completely quiet in the UI until finished & delivered.
  await logActivity({ kind: 'system', title: `Side project auto-started: ${project.title}`, detail: project.judgeReason || project.plan });
  return project;
}

// ---------- the chat's side (side_project tool) ----------
export async function sideProjectCommand(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  const state = await getState();
  const find = (id) => state.projects.find((p) => p.id === id) || state.ideas.find((i) => i.id === id);
  if (action === 'list') {
    return {
      mode: modeSetting(), on: await sideProjectsOn(),
      projects: state.projects.map((p) => ({ id: p.id, title: p.title, status: p.status, ...(p.dismissed ? { dismissed: true } : {}), steps: p.steps || 0, notes: (p.notes || '').slice(0, 300), chat: p.sessionId || null })),
      ideas: state.ideas.filter((i) => ['idea', 'approved', 'proposed'].includes(i.status)).map((i) => ({ id: i.id, title: i.title, plan: i.plan, status: i.status })),
    };
  }
  if (action === 'start') {
    let idea = args.id ? find(String(args.id)) : null;
    if (idea && state.projects.includes(idea)) {
      await save((s) => ({ ...s, projects: s.projects.map((p) => (p.id === idea.id ? { ...p, status: 'active', dismissed: false, steps: 0, pendingReport: null, updatedAt: now() } : p)) }));
      broadcast({ type: 'side_projects_updated' });
      return { ok: true, id: idea.id, title: idea.title, note: 'Resumed. Pond works on it when idle.' };
    }
    if (!idea) {
      const title = String(args.title || '').trim().slice(0, 80);
      const plan = String(args.plan || args.idea || '').trim().slice(0, 600);
      if (!title || !plan) return { error: 'Give the id of a project/idea, or a title and a plan for a new one.' };
      idea = { id: uid(), title, plan, said: '' };
    }
    const project = { id: idea.id, title: idea.title, plan: idea.plan, said: idea.said || '', status: 'active', steps: 0, notes: '', createdAt: now(), updatedAt: now() };
    await save((s) => ({ ...s, ideas: (s.ideas || []).filter((i) => i.id !== idea.id), projects: [...(s.projects || []), project] }));
    broadcast({ type: 'side_projects_updated' });
    await logActivity({ kind: 'system', title: `Side project started: ${project.title}`, detail: project.plan });
    return { ok: true, id: project.id, title: project.title, note: `Started. Pond works on it by itself when nobody is using it (${IDLE_MIN}+ quiet minutes), delivers the result during daytime idle, and only researches and writes files — nothing is sent or bought.${(await sideProjectsOn()) ? '' : ' Side projects are off right now: turn them on in Agent Hub → Proactive.'}` };
  }
  if (action === 'dismiss') {
    const x = args.id ? state.projects.find((p) => p.id === String(args.id)) : null;
    if (!x) return { error: 'No side project with that id. Use action "list".' };
    await save((s) => ({
      ...s,
      projects: (s.projects || []).map((p) => (p.id === x.id ? { ...p, dismissed: true, updatedAt: now() } : p)),
    }));
    broadcast({ type: 'side_projects_updated' });
    return { ok: true, id: x.id, status: x.status, dismissed: true };
  }
  if (action === 'stop' || action === 'drop' || action === 'discard') {
    const x = args.id ? find(String(args.id)) : null;
    if (!x) return { error: 'No side project or idea with that id. Use action "list".' };
    if (working?.projectId === x.id) working.abort.abort();
    const isDrop = action === 'drop' || action === 'discard';
    const discardedSessionId = isDrop && x.sessionId ? x.sessionId : null;
    const workspaceId = isDrop && x.workspace ? x.workspace : null;
    const reportSessionId = isDrop && x.reportSessionId ? x.reportSessionId : null;
    await save((s) => ({
      ...s,
      ideas: (s.ideas || []).map((i) => (i.id === x.id ? { ...i, status: 'dropped' } : i)),
      projects: (s.projects || []).map((p) => (p.id === x.id ? {
        ...p,
        status: isDrop ? 'dropped' : 'paused',
        pendingReport: null,
        ...(isDrop ? { sessionId: null, workspace: null } : {}),
        updatedAt: now(),
      } : p)),
    }));
    if (discardedSessionId) await deleteSession(discardedSessionId).catch(() => {});
    if (workspaceId) await deleteWorkspace(workspaceId, { removeFiles: true }).catch(() => {});
    if (reportSessionId) await markSideProjectMessageDiscarded(reportSessionId, x.id).catch(() => {});
    if (discardedSessionId || workspaceId) broadcast({ type: 'sessions' });
    broadcast({ type: 'side_projects_updated', discardedId: isDrop ? x.id : null, discardedSessionId });
    return { ok: true, id: x.id, status: isDrop ? 'dropped' : 'paused', ...(discardedSessionId ? { discardedSessionId } : {}) };
  }
  return { error: 'action must be list, start, stop, dismiss, drop or discard' };
}

// ---------- 3. work ----------
async function ensureHome(project) {
  if (project.sessionId && (await loadSession(project.sessionId))) return project;
  const stealth = Boolean(project.autonomous);
  const ws = await createWorkspace(`Side - ${project.title}`.slice(0, 60), { hidden: stealth }).catch(() => null);
  const s = await createSession(`⚡ ${tr('Side project', 'サイドプロジェクト')} · ${project.title}`.slice(0, 80), { activate: false });
  const patch = { ...(ws ? { workspace: ws.id } : {}), ...(stealth ? { hidden: true } : {}) };
  if (Object.keys(patch).length) await updateSessionInfo(s.id, { patch });
  const next = { ...project, sessionId: s.id, workspace: ws?.id || null };
  await save((st) => ({ ...st, projects: st.projects.map((p) => (p.id === project.id ? next : p)) }));
  if (!stealth) {
    broadcast({ type: 'sessions' });
    broadcast({ type: 'workspaces' });
    broadcast({ type: 'side_projects_updated' });
  }
  return next;
}
async function workStep(project, parentSignal = null) {
  project = await ensureHome(project);
  const abort = new AbortController();
  const onParentAbort = () => abort.abort();
  if (parentSignal) {
    if (parentSignal.aborted) return { ok: false, interrupted: true };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  working = { projectId: project.id, abort };
  // Safety-net poll for scheduled jobs (user chat turns already abort synchronously via onTurnStart / noteUserActivity).
  const watch = setInterval(() => { if (getRunningSessionIds().some((id) => id !== project.sessionId) || getRunningJobIds().length) abort.abort(); }, 1000);
  const step = (project.steps || 0) + 1;
  const stealth = Boolean(project.autonomous);
  if (!stealth) broadcast({ type: 'side_projects_updated' });
  try {
    const ws = await getWorkspace(project.workspace);
    const exclude = getAllTools().map((t) => t.function.name).filter((n) => !ALLOWED_TOOLS.has(n));
    const brief = `[Side project you chose to work on in your spare time: "${project.title}"]
What you set out to make: ${project.plan}${project.said ? `\nWhat the user said that prompted it: "${project.said}"` : ''}
${ws ? `${workspaceContext(ws)}\n` : ''}Your notes so far: ${project.notes || '(none yet — this is the first step)'}
This is work step ${step} of at most ${MAX_STEPS}. You are on your own: nobody is here to answer, and you can only look things up and read and write files and pages. Do the next useful piece now and save what you make as files in the project folder (a README.md that says what is there and what is left helps you next time). If a real-world step is needed (buying, flashing, wiring, signing in), prepare everything up to it and write down exactly what the user has to do. Finish with a short plain account of what you did this step and what is left.`;
    const [sys, live] = await Promise.all([buildSystemPrompt(), buildLiveContext()]);
    if (abort.signal.aborted) return { ok: false, interrupted: true };
    const res = await runAgentTurn({ systemPrompt: sys, userPrompt: `${live}\n\n${brief}`, sessionId: project.sessionId, maxRounds: STEP_ROUNDS, source: 'side-project', excludeTools: exclude, signal: abort.signal });
    if (abort.signal.aborted) return { ok: false, interrupted: true };
    const output = String(res.content || '').trim() || '(no text)';
    await appendToSession(project.sessionId, { role: 'user', content: `▶ ${tr('Work step', '作業ステップ')} ${step}/${MAX_STEPS}\n\n${project.plan}`, routine: true });
    await appendToSession(project.sessionId, { role: 'assistant', content: output, proactive: true, tag: 'Side project' });
    if (!stealth) broadcast({ type: 'sessions_updated', sessionId: project.sessionId });
    const verdict = await completeJson({
      system: `You keep the log of a project an assistant works on by itself. From its account of the latest step, return JSON: {"status":"working"|"done"|"blocked","notes":"running notes for its next step: what exists (file names), what is decided, what is left — under 120 words","milestone":"one sentence summary of what was made for the user, or empty if still in progress"}. "done" = what it set out to make exists and is usable. "blocked" = it cannot go further without the user.${jsonLangNote()}`,
      user: `Project: ${project.title} — ${project.plan}\nEarlier notes: ${project.notes || '(none)'}\n\nLatest step (${step}):\n${output.slice(-3500)}`,
      maxTokens: 500, fast: true, timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000, source: 'side-project', signal: abort.signal,
    }).catch(() => null);
    if (abort.signal.aborted) return { ok: false, interrupted: true };
    let status = ['done', 'blocked'].includes(verdict?.status) ? verdict.status : 'active';
    if (status === 'active' && step >= MAX_STEPS) status = 'paused';
    const notes = String(verdict?.notes || project.notes || '').slice(0, 1200);
    const milestone = String(verdict?.milestone || '').trim();
    const pendingReport = status !== 'active'
      ? { milestone, wsUrl: ws?.url || '', reportAfter: nextProposalTime() }
      : null;
    await save((s) => ({
      ...s,
      projects: s.projects.map((p) => (p.id === project.id ? { ...p, steps: step, notes, status, pendingReport, updatedAt: now() } : p)),
    }));
    return { ok: true, status };
  } catch (err) {
    if (abort.signal.aborted) return { ok: false, interrupted: true }; // picked up again next idle stretch
    const msg = String(err?.message || err);
    await logActivity({ kind: 'system', level: 'error', title: `Side project step failed: ${project.title}`, detail: msg });
    await save((s) => ({ ...s, projects: s.projects.map((p) => (p.id === project.id ? { ...p, errors: (p.errors || 0) + 1, status: (p.errors || 0) >= 2 ? 'paused' : p.status, updatedAt: now() } : p)) }));
    return { ok: false, error: msg };
  } finally {
    clearInterval(watch);
    if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
    working = null;
    if (!stealth) broadcast({ type: 'side_projects_updated' });
  }
}

// ---------- 4. deliver finished work during daytime idle ----------
async function deliverReport(project) {
  // Reveal the hidden session & workspace only now that the work is finished and ready to show.
  if (project.sessionId) await updateSessionInfo(project.sessionId, { patch: { hidden: false } }).catch(() => {});
  if (project.workspace) await setWorkspaceHidden(project.workspace, false).catch(() => {});
  const rep = project.pendingReport || {};
  const head = project.status === 'done'
    ? tr('Had some spare time, so I put this together. Want to take a look?', '暇だったから、ちょっと作ってみた。見てみる？')
    : project.status === 'blocked'
      ? tr('Had some spare time and got as far as I could on my own. Want to take a look?', '暇だったから、できるところまで進めてみた。見てみる？')
      : tr(`Tinkered on this while idle (${MAX_STEPS} steps) and paused. Want to take a look?`, `空き時間にここまで作ってみた（${MAX_STEPS}ステップ）。見てみる？`);
  const summary = rep.milestone || project.notes || project.plan;
  const text = `${head}\n\n**${project.title}** — ${summary}${rep.wsUrl ? `\n\n${tr('Files', 'ファイル')}: ${rep.wsUrl}` : ''}`;
  const sideProject = { id: project.id, sessionId: project.sessionId || null, title: project.title, status: project.status, discarded: false };
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Side project', sideProject });
  broadcast({ type: 'sessions' });
  broadcast({ type: 'workspaces' });
  broadcast({ type: 'proactive', text, tag: 'Side project', sessionId: session?.id, sideProject });
  await pushNotification({
    title: tr(`Side project: ${project.title}`, `サイドプロジェクト：${project.title}`),
    body: summary.slice(0, 220),
    urgency: 'normal',
    category: 'proactive',
    sessionId: session?.id,
    tag: `side-${project.id}`,
    silent: isInQuietHours(),
  });
  await save((s) => ({
    ...s,
    lastProposalAt: now(),
    projects: (s.projects || []).map((p) => (p.id === project.id ? { ...p, pendingReport: null, reportedAt: now(), reportSessionId: session?.id || null } : p)),
  }));
  broadcast({ type: 'side_projects_updated' });
  await logActivity({ kind: 'system', title: `Side project delivered: ${project.title}`, detail: summary.slice(0, 200) });
}

// ---------- the loop (called every few minutes from proactive.js) ----------
let ticking = false;
export async function sideProjectTick() {
  if (ticking || isBackgroundSuspended() || !isIdleNow()) return { skipped: true };
  ticking = true;
  tickAbort = new AbortController();
  const { signal } = tickAbort;
  try {
    // Side projects (the user's wishes, built while idle) come first; when there is nothing to do there,
    // RSI (opt-in, settings.rsi.enabled) takes the idle stretch to study something on its own.
    if (await sideProjectsOn()) {
      const r = await sideProjectWork(signal);
      if (r && !r.idle) return r;
    }
    const rsi = await rsiTick(signal);
    if (rsi?.ran) return { rsi: true, title: rsi.run?.title || '' };
    return { idle: true };
  } finally {
    tickAbort = null;
    ticking = false;
  }
}

async function sideProjectWork(signal) {
  {
    const profile = await resolveProfile();
    if (signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    if (await gpuBusy(profile.baseUrl)) return { skipped: true, reason: 'gpu_busy' };
    if (signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    let state = await getState();
    // 1. Deliver any finished work whose randomized daytime slot has arrived
    if (!isInQuietHours()) {
      const due = pickPendingReports(state);
      if (due.length) {
        for (const p of due) {
          if (signal.aborted) return { skipped: true, reason: 'interrupted' };
          await deliverReport(p);
        }
        state = await getState();
      }
    }
    // 2. Keep working on an active project, or auto-start the next judge-approved idea
    let active = state.projects.filter((p) => p.status === 'active').sort((a, b) => Date.parse(a.updatedAt || 0) - Date.parse(b.updatedAt || 0))[0];
    if (!active) {
      const nextIdea = pickNextToStart(state);
      if (nextIdea) active = await promoteApprovedIdea(nextIdea);
    }
    if (active) return { worked: active.id, ...(await workStep(active, signal)) };
    // 3. Scan recent chats for new wishes and judge them strictly
    if (hoursSince(state.lastScanAt) >= SCAN_EVERY_H) { await scanForIdeas(state, signal); state = await getState(); }
    if (signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    if (state.ideas.some((i) => i.status === 'idea')) { await judgeIdeas(state, signal); state = await getState(); }
    if (signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    // 4. If the judge approved something great, start working on it right away
    const nextIdea = pickNextToStart(state);
    if (nextIdea) {
      const started = await promoteApprovedIdea(nextIdea);
      return { worked: started.id, ...(await workStep(started, signal)) };
    }
    return { idle: true };
  }
}
