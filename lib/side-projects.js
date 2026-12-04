// Side projects: work Pond picks up by itself when it has nothing to do.
//   1. Ideas — every few hours of idle time Pond reads what you said lately and notes things you wished for
//      ("I'd like…", "it's a pain to…", "thinking of buying…") that it could prepare on its own.
//   2. Proposal — at most once a day it offers one in your chat. Nothing starts until you say yes
//      (the chat model calls the side_project tool).
//   3. Work — an accepted project gets its own chat and workspace folder. While Pond is idle (no reply running,
//      no routine running, nobody has talked to it for a while) it works on it one step at a time, and stops the
//      moment you start talking. It can search, read and write files and pages — nothing that needs your approval:
//      no email, no shell, no browser, no settings.
//   4. Report — it tells you at milestones and when it is done. A step with nothing to show says nothing.
// On by itself only with a local model (idle time is free there); "on"/"off" in Agent Hub → Proactive.
import { execFile } from 'node:child_process';
import { CONFIG, isKeyConfigured, isInQuietHours, apiKeyNeeded, tr, jsonLangNote } from './config.js';
import { readJson, updateJson, uid, logActivity, loadSession, loadSessionsIndex, createSession, updateSessionInfo, appendToSession, appendToActiveSession } from './storage.js';
import { resolveProfile } from './llm-config.js';
import { runAgentTurn, completeJson, buildSystemPrompt, buildLiveContext } from './llm.js';
import { getAllTools } from './tools.js';
import { getRunningSessionIds, onTurnEnd } from './turns.js';
import { getRunningJobIds } from './scheduler.js';
import { createWorkspace, getWorkspace, workspaceContext } from './workspaces.js';
import { broadcast, pushNotification } from './notifications.js';

const FILE = 'side-projects.json';
const IDLE_MIN = Math.max(0, Number(process.env.POND_SIDE_IDLE_MIN ?? 20)); // quiet minutes before Pond works for itself
const SCAN_EVERY_H = 6;              // look for new ideas this often
const PROPOSE_EVERY_H = 24;          // offer at most one idea a day
const PROPOSAL_TTL_H = 72;           // an unanswered offer is dropped after this
export const MAX_STEPS = 10;         // work steps per project before it pauses and asks
const STEP_ROUNDS = 40;
// What an unattended step may use: look things up, read, write files and pages. Nothing Sentinel would ask about.
const ALLOWED_TOOLS = new Set(['web_search', 'web_fetch', 'read_file', 'write_file', 'edit_file', 'share_file', 'save_artifact', 'edit_artifact', 'read_artifact', 'list_recent_html', 'list_artifacts', 'list_skills', 'read_skill_file', 'recall_memory', 'list_notes', 'read_note', 'use_skill']);

const now = () => new Date().toISOString();
const hoursSince = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 3_600_000 : Infinity);
let lastTurnAt = Date.now(); // boot counts as activity: don't start working the second Pond starts
onTurnEnd(() => { lastTurnAt = Date.now(); });
let working = null; // { projectId, abort }

// ---------- state ----------
export async function getState() {
  const s = await readJson(FILE, {});
  return { ideas: Array.isArray(s.ideas) ? s.ideas : [], projects: Array.isArray(s.projects) ? s.projects : [], lastScanAt: s.lastScanAt || null, lastProposalAt: s.lastProposalAt || null };
}
const save = (fn) => updateJson(FILE, {}, (s) => fn({ ideas: [], projects: [], ...(s && typeof s === 'object' ? s : {}) }));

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
function gpuBusy(baseUrl) {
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
  return out.slice(-30);
}
async function recentUserLines(sinceMs) {
  const idx = await loadSessionsIndex();
  const lines = [];
  for (const meta of (idx.sessions || []).filter((m) => Date.parse(m.updatedAt || 0) > sinceMs && !String(m.title || '').startsWith('⚡')).slice(0, 12)) {
    const s = await loadSession(meta.id);
    for (const m of s?.messages || []) {
      if (m.role !== 'user' || m.routine || m.toolImage || m.cancelled || Date.parse(m.ts || 0) <= sinceMs) continue;
      const text = String(m.content || '').replace(/\s+/g, ' ').trim();
      if (text.length > 3) lines.push(`- ${text.slice(0, 400)}`);
    }
  }
  return lines.slice(-80);
}
async function scanForIdeas(state) {
  const sinceMs = state.lastScanAt ? Date.parse(state.lastScanAt) : Date.now() - 3 * 86_400_000;
  const lines = await recentUserLines(sinceMs);
  await save((s) => ({ ...s, lastScanAt: now() }));
  if (!lines.length) return 0;
  const res = await completeJson({
    system: `You look through things a person said to their assistant and pick out wishes the assistant could prepare for them ON ITS OWN, in spare time, without acting in the world: research with a written summary, a comparison, a small page or dashboard, a script or config file, a design with a parts list, a plan. Only things they would be glad to find done. Not errands that need their accounts, money, messages to other people, or a decision only they can make. Not things already done in the conversation.
Return JSON: {"ideas":[{"title":"short name","plan":"what you would make, in one or two sentences","said":"their words that prompted it"}]} with 0 to 3 ideas. Zero is a fine answer.${jsonLangNote()}`,
    user: `What they said lately:\n${lines.join('\n')}\n\nAlready noted (do not repeat): ${[...state.ideas, ...state.projects].map((x) => x.title).join('; ') || '(nothing)'}`,
    maxTokens: 700,
    fast: true,
    timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000,
    source: 'side-project',
  }).catch(() => null);
  let added = 0;
  await save((s) => {
    const merged = mergeIdeas(s.ideas || [], res?.ideas, s.projects || []);
    added = merged.length - (s.ideas || []).length;
    return { ...s, ideas: merged };
  });
  return Math.max(0, added);
}

// ---------- 2. proposal ----------
export function pickProposal(state) {
  if (hoursSince(state.lastProposalAt) < PROPOSE_EVERY_H) return null;
  if (state.ideas.some((i) => i.status === 'proposed' && hoursSince(i.proposedAt) < PROPOSAL_TTL_H)) return null; // one open offer at a time
  return state.ideas.filter((i) => i.status === 'idea').slice(-1)[0] || null; // the newest wish
}
async function propose(idea) {
  const text = tr(
    `I had a quiet moment and remembered this: ${idea.said ? `“${idea.said}”` : idea.title}\n\n**${idea.title}** — ${idea.plan}\n\nWant me to work on it when I'm free? Say yes and I'll start; no and I'll drop it. _(side project ${idea.id})_`,
    `手が空いたので思い出しました：${idea.said ? `「${idea.said}」` : idea.title}\n\n**${idea.title}** — ${idea.plan}\n\n空いている時間に進めておきましょうか？「いいよ」で始めます。いらなければ捨てます。_（サイドプロジェクト ${idea.id}）_`
  );
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Side project' });
  broadcast({ type: 'proactive', text, tag: 'Side project', sessionId: session?.id });
  await pushNotification({ title: tr(`Idea: ${idea.title}`, `提案：${idea.title}`), body: idea.plan.slice(0, 200), urgency: 'normal', category: 'proactive', sessionId: session?.id, tag: `side-${idea.id}` });
  await save((s) => ({ ...s, lastProposalAt: now(), ideas: (s.ideas || []).map((i) => (i.id === idea.id ? { ...i, status: 'proposed', proposedAt: now() } : i)) }));
  await logActivity({ kind: 'system', title: `Side project offered: ${idea.title}`, detail: idea.plan });
}

// ---------- the chat's side (side_project tool) ----------
export async function sideProjectCommand(args = {}) {
  const action = String(args.action || 'list').toLowerCase();
  const state = await getState();
  const find = (id) => state.projects.find((p) => p.id === id) || state.ideas.find((i) => i.id === id);
  if (action === 'list') {
    return {
      mode: modeSetting(), on: await sideProjectsOn(),
      projects: state.projects.map((p) => ({ id: p.id, title: p.title, status: p.status, steps: p.steps || 0, notes: (p.notes || '').slice(0, 300), chat: p.sessionId || null })),
      ideas: state.ideas.filter((i) => ['idea', 'proposed'].includes(i.status)).map((i) => ({ id: i.id, title: i.title, plan: i.plan, status: i.status })),
    };
  }
  if (action === 'start') {
    let idea = args.id ? find(String(args.id)) : null;
    if (idea && state.projects.includes(idea)) {
      await save((s) => ({ ...s, projects: s.projects.map((p) => (p.id === idea.id ? { ...p, status: 'active', steps: 0, updatedAt: now() } : p)) }));
      return { ok: true, id: idea.id, title: idea.title, note: 'Resumed. Pond works on it when idle.' };
    }
    if (!idea) {
      const title = String(args.title || '').trim().slice(0, 80);
      const plan = String(args.plan || args.idea || '').trim().slice(0, 600);
      if (!title || !plan) return { error: 'Give the id of an offered idea, or a title and a plan for a new one.' };
      idea = { id: uid(), title, plan, said: '' };
    }
    const project = { id: idea.id, title: idea.title, plan: idea.plan, said: idea.said || '', status: 'active', steps: 0, notes: '', createdAt: now(), updatedAt: now() };
    await save((s) => ({ ...s, ideas: (s.ideas || []).filter((i) => i.id !== idea.id), projects: [...(s.projects || []), project] }));
    await logActivity({ kind: 'system', title: `Side project started: ${project.title}`, detail: project.plan });
    return { ok: true, id: project.id, title: project.title, note: `Accepted. Pond works on it by itself when nobody is using it (${IDLE_MIN}+ quiet minutes), reports at milestones, and only researches and writes files — nothing is sent or bought.${(await sideProjectsOn()) ? '' : ' Side projects are off right now: turn them on in Agent Hub → Proactive.'}` };
  }
  if (action === 'stop' || action === 'drop') {
    const x = args.id ? find(String(args.id)) : null;
    if (!x) return { error: 'No side project or idea with that id. Use action "list".' };
    if (working?.projectId === x.id) working.abort.abort();
    await save((s) => ({
      ...s,
      ideas: (s.ideas || []).map((i) => (i.id === x.id ? { ...i, status: 'dropped' } : i)),
      projects: (s.projects || []).map((p) => (p.id === x.id ? { ...p, status: action === 'drop' ? 'dropped' : 'paused', updatedAt: now() } : p)),
    }));
    return { ok: true, id: x.id, status: action === 'drop' ? 'dropped' : 'paused' };
  }
  return { error: 'action must be list, start, stop or drop' };
}

// ---------- 3. work ----------
async function ensureHome(project) {
  if (project.sessionId && (await loadSession(project.sessionId))) return project;
  const ws = await createWorkspace(`Side - ${project.title}`.slice(0, 60)).catch(() => null);
  const s = await createSession(`⚡ ${tr('Side project', 'サイドプロジェクト')} · ${project.title}`.slice(0, 80), { activate: false });
  if (ws) await updateSessionInfo(s.id, { patch: { workspace: ws.id } });
  const next = { ...project, sessionId: s.id, workspace: ws?.id || null };
  await save((st) => ({ ...st, projects: st.projects.map((p) => (p.id === project.id ? next : p)) }));
  broadcast({ type: 'sessions' });
  return next;
}
async function workStep(project) {
  project = await ensureHome(project);
  const abort = new AbortController();
  working = { projectId: project.id, abort };
  // Someone started talking to Pond: its time is theirs again.
  const watch = setInterval(() => { if (getRunningSessionIds().some((id) => id !== project.sessionId) || getRunningJobIds().length) abort.abort(); }, 3000);
  const step = (project.steps || 0) + 1;
  broadcast({ type: 'proactive_status', running: true, phase: `Side project: ${project.title}` });
  try {
    const ws = await getWorkspace(project.workspace);
    const exclude = getAllTools().map((t) => t.function.name).filter((n) => !ALLOWED_TOOLS.has(n));
    const brief = `[Side project you chose to work on in your spare time: "${project.title}"]
What you set out to make: ${project.plan}${project.said ? `\nWhat the user said that prompted it: "${project.said}"` : ''}
${ws ? `${workspaceContext(ws)}\n` : ''}Your notes so far: ${project.notes || '(none yet — this is the first step)'}
This is work step ${step} of at most ${MAX_STEPS}. You are on your own: nobody is here to answer, and you can only look things up and read and write files and pages. Do the next useful piece now and save what you make as files in the project folder (a README.md that says what is there and what is left helps you next time). If a real-world step is needed (buying, flashing, wiring, signing in), prepare everything up to it and write down exactly what the user has to do. Finish with a short plain account of what you did this step and what is left.`;
    await appendToSession(project.sessionId, { role: 'user', content: `▶ ${tr('Work step', '作業ステップ')} ${step}/${MAX_STEPS}\n\n${project.plan}`, routine: true });
    const [sys, live] = await Promise.all([buildSystemPrompt(), buildLiveContext()]);
    const res = await runAgentTurn({ systemPrompt: sys, userPrompt: `${live}\n\n${brief}`, sessionId: project.sessionId, maxRounds: STEP_ROUNDS, source: 'side-project', excludeTools: exclude, signal: abort.signal });
    const output = String(res.content || '').trim() || '(no text)';
    await appendToSession(project.sessionId, { role: 'assistant', content: output, proactive: true, tag: 'Side project' });
    broadcast({ type: 'sessions_updated', sessionId: project.sessionId });
    const verdict = await completeJson({
      system: `You keep the log of a project an assistant works on by itself. From its account of the latest step, return JSON: {"status":"working"|"done"|"blocked","notes":"running notes for its next step: what exists (file names), what is decided, what is left — under 120 words","milestone":"one sentence worth telling the user now, or empty if this step produced nothing they would care to hear yet"}. "done" = what it set out to make exists and is usable. "blocked" = it cannot go further without the user.${jsonLangNote()}`,
      user: `Project: ${project.title} — ${project.plan}\nEarlier notes: ${project.notes || '(none)'}\n\nLatest step (${step}):\n${output.slice(-3500)}`,
      maxTokens: 500, fast: true, timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000, source: 'side-project',
    }).catch(() => null);
    let status = ['done', 'blocked'].includes(verdict?.status) ? verdict.status : 'active';
    if (status === 'active' && step >= MAX_STEPS) status = 'paused';
    const notes = String(verdict?.notes || project.notes || '').slice(0, 1200);
    await save((s) => ({ ...s, projects: s.projects.map((p) => (p.id === project.id ? { ...p, steps: step, notes, status, updatedAt: now() } : p)) }));
    const milestone = String(verdict?.milestone || '').trim();
    if (milestone || status !== 'active') await report({ ...project, status }, milestone, ws);
    return { ok: true, status };
  } catch (err) {
    if (abort.signal.aborted) return { ok: false, interrupted: true }; // picked up again next idle stretch
    const msg = String(err?.message || err);
    await logActivity({ kind: 'system', level: 'error', title: `Side project step failed: ${project.title}`, detail: msg });
    await save((s) => ({ ...s, projects: s.projects.map((p) => (p.id === project.id ? { ...p, errors: (p.errors || 0) + 1, status: (p.errors || 0) >= 2 ? 'paused' : p.status, updatedAt: now() } : p)) }));
    return { ok: false, error: msg };
  } finally {
    clearInterval(watch);
    working = null;
    broadcast({ type: 'proactive_status', running: false, phase: 'idle' });
  }
}

// ---------- 4. report ----------
async function report(project, milestone, ws) {
  const head = project.status === 'done' ? tr('Had some free time, so I finished this:', '手が空いていたので、仕上げておきました：')
    : project.status === 'blocked' ? tr('I got as far as I can on my own with this:', '自分だけで進められるところまでやりました：')
      : project.status === 'paused' ? tr(`I've put ${MAX_STEPS} work sessions into this and paused — say "keep going" for more:`, `${MAX_STEPS} 回分作業して、いったん止めました。続けるなら「続けて」と言ってください：`)
        : tr('Had some free time, so I worked on this:', '手が空いていたので、進めておきました：');
  const text = `${head}\n\n**${project.title}** — ${milestone || project.plan}${ws ? `\n\n${tr('Files', 'ファイル')}: ${ws.url}` : ''}\n\n_${tr('Details are in the chat', '詳細はチャット')} “⚡ ${tr('Side project', 'サイドプロジェクト')} · ${project.title}”. (side project ${project.id})_`;
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Side project' });
  broadcast({ type: 'proactive', text, tag: 'Side project', sessionId: session?.id });
  await pushNotification({ title: tr(`Side project: ${project.title}`, `サイドプロジェクト：${project.title}`), body: (milestone || head).slice(0, 220), urgency: 'normal', category: 'proactive', sessionId: session?.id, tag: `side-${project.id}`, silent: isInQuietHours() });
}

// ---------- the loop (called every few minutes from proactive.js) ----------
let ticking = false;
export async function sideProjectTick() {
  if (ticking || !isIdleNow() || !(await sideProjectsOn())) return { skipped: true };
  ticking = true;
  try {
    const profile = await resolveProfile();
    if (await gpuBusy(profile.baseUrl)) return { skipped: true, reason: 'gpu_busy' };
    let state = await getState();
    // expire offers nobody answered
    if (state.ideas.some((i) => i.status === 'proposed' && hoursSince(i.proposedAt) >= PROPOSAL_TTL_H)) {
      await save((s) => ({ ...s, ideas: s.ideas.map((i) => (i.status === 'proposed' && hoursSince(i.proposedAt) >= PROPOSAL_TTL_H ? { ...i, status: 'expired' } : i)) }));
      state = await getState();
    }
    const active = state.projects.filter((p) => p.status === 'active').sort((a, b) => Date.parse(a.updatedAt || 0) - Date.parse(b.updatedAt || 0))[0];
    if (active) return { worked: active.id, ...(await workStep(active)) };
    if (hoursSince(state.lastScanAt) >= SCAN_EVERY_H) { await scanForIdeas(state); state = await getState(); }
    if (!isIdleNow()) return { skipped: true };
    const idea = isInQuietHours() ? null : pickProposal(state);
    if (idea) { await propose(idea); return { proposed: idea.id }; }
    return { idle: true };
  } finally {
    ticking = false;
  }
}
