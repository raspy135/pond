// Cron & interval job scheduler + autonomous background task runner.
import { CONFIG, isKeyConfigured, isBackgroundSuspended, tr } from './config.js';
import { readJson, updateJson, appendToActiveSession, appendToSession, clearSession, createSession, loadSession, logActivity, updateSessionInfo } from './storage.js';
import { getWorkspace, workspaceContext } from './workspaces.js';
import { getRunningTurn } from './turns.js';
import { runAgentTurn, buildSystemPrompt, buildLiveContext } from './llm.js';
import { broadcast, pushNotification } from './notifications.js';

// ---------- Pure-JS 5-field Cron Matcher ----------
const CRON_ALIASES = {
  '@hourly': '0 * * * *',
  '@daily': '0 9 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 9 * * 1',
  '@monthly': '0 9 1 * *',
};

function matchCronField(field, value, min, max) {
  const f = String(field).trim();
  if (f === '*') return true;
  for (const part of f.split(',')) {
    const [rangeStr, stepStr] = part.trim().split('/');
    const step = stepStr ? Math.max(1, Number(stepStr)) : 1;
    if (rangeStr === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }
    if (rangeStr.includes('-')) {
      const [aStr, bStr] = rangeStr.split('-');
      const a = Number(aStr);
      const b = Number(bStr);
      if (Number.isFinite(a) && Number.isFinite(b) && value >= a && value <= b && (value - a) % step === 0) {
        return true;
      }
      continue;
    }
    const exact = Number(rangeStr);
    if (Number.isFinite(exact) && value === exact) return true;
  }
  return false;
}

export function matchesCron(expr, date = new Date()) {
  if (!expr) return false;
  const normalized = CRON_ALIASES[String(expr).trim().toLowerCase()] || String(expr).trim();
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) return false;
  const [minF, hourF, domF, monF, dowF] = fields;
  return (
    matchCronField(minF, date.getMinutes(), 0, 59) &&
    matchCronField(hourF, date.getHours(), 0, 23) &&
    matchCronField(domF, date.getDate(), 1, 31) &&
    matchCronField(monF, date.getMonth() + 1, 1, 12) &&
    (matchCronField(dowF, date.getDay(), 0, 6) || (date.getDay() === 0 && matchCronField(dowF, 7, 0, 7)))
  );
}

const runningJobs = new Map(); // id -> { id, name, startedAt, manual, abort }
export function getRunningJobIds() { return [...runningJobs.keys()]; }
export function getRunningJobs() { return [...runningJobs.values()].map(({ id, name, startedAt }) => ({ id, name, startedAt })); }

let taskWorkerAbort = null;
export function abortRunningBackgroundJobs() {
  for (const job of runningJobs.values()) {
    if (!job.manual && job.abort) {
      try { job.abort.abort(); } catch { /* ignore */ }
    }
  }
  if (taskWorkerAbort) {
    try { taskWorkerAbort.abort(); } catch { /* ignore */ }
  }
}

// Most recent minute (within lookbackMin) that matches the cron expression — lets a routine that was missed
// while Pond was off or the PC asleep run once when Pond is back.
export function lastScheduledTime(expr, now = new Date(), lookbackMin = 720) {
  const t = new Date(now); t.setSeconds(0, 0);
  for (let i = 0; i <= lookbackMin; i++) {
    if (matchesCron(expr, t)) return new Date(t);
    t.setMinutes(t.getMinutes() - 1);
  }
  return null;
}

// Each routine has its own chat ("⚡ <name>"): the latest run is recorded there — what started it, every tool step,
// and the result — so the user can see what it did and ask follow-up questions. The chat is emptied at the start of
// each run (unless the user is mid-reply in it), so it never grows into one endless thread.
async function routineSessionId(job) {
  if (job.sessionId && (await loadSession(job.sessionId))) return job.sessionId;
  const s = await createSession(`⚡ ${job.name}`, { activate: false });
  if (job.workspace) await updateSessionInfo(s.id, { patch: { workspace: job.workspace } }); // made from a workspace chat
  await updateJson('jobs.json', [], (list) => (Array.isArray(list) ? list : []).map((j) => (j.id === job.id ? { ...j, sessionId: s.id } : j)));
  return s.id;
}
async function recordRoutineSteps(sessionId, toolTrace = []) {
  for (const [i, t] of toolTrace.slice(0, 60).entries()) {
    const id = `rt_${Date.now().toString(36)}_${i}`;
    let result = '';
    try { result = typeof t.result === 'string' ? t.result : JSON.stringify(t.result); } catch { result = String(t.result); }
    await appendToSession(sessionId, { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args || {}) } }] });
    await appendToSession(sessionId, { role: 'tool', tool_call_id: id, name: t.name, args: t.args || {}, content: result.length > 2000 ? `${result.slice(0, 2000)}…` : result });
  }
}

export async function executeJob(job, { manual = false } = {}) {
  if (!isKeyConfigured()) return { ok: false, error: 'API key not configured' };
  if (runningJobs.has(job.id)) return { ok: false, error: 'Job already running' };
  const abort = new AbortController();
  runningJobs.set(job.id, { id: job.id, name: job.name, startedAt: Date.now(), manual, abort });
  const startedAt = new Date().toISOString();
  const minuteKey = startedAt.slice(0, 16);
  let finalStatus = 'error';
  let finalError = '';
  let sessionId = null;
  broadcast({ type: 'job_started', jobId: job.id, name: job.name, manual, startedAt: Date.now() });

  try {
    await logActivity({ kind: 'job', title: `Running job: ${job.name}`, detail: manual ? 'Manual trigger' : (job.cron || `every ${job.intervalMin}m`) });
    broadcast({ type: 'proactive_status', running: true, phase: `Running job: ${job.name}` });

    sessionId = await routineSessionId(job);
    if (!getRunningTurn(sessionId)) await clearSession(sessionId);
    await appendToSession(sessionId, { role: 'user', content: `▶ Routine run · ${manual ? 'started by you' : `scheduled (${job.cron || `every ${job.intervalMin}m`})`}\n\n${job.prompt}`, routine: true });
    broadcast({ type: 'sessions_updated', sessionId });
    const [sys, liveCtx] = await Promise.all([buildSystemPrompt(), buildLiveContext()]);
    const wsNote = workspaceContext(await getWorkspace((await loadSession(sessionId))?.workspace));
    const res = await runAgentTurn({
      systemPrompt: sys,
      sessionId,
      userPrompt: `${liveCtx}${wsNote ? `\n${wsNote}` : ''}\n\n[Scheduled Recurring Routine: "${job.name}"]\nUse your tools freely to gather fresh data and complete the instruction below thoroughly. Produce a crisp, high-signal result for the user:\n\n${job.prompt}`,
      maxRounds: 80,
      source: 'job',
      signal: abort.signal,
    });

    const output = res.content || '(Job completed with no text output.)';

    await updateJson('jobs.json', [], (jobs) =>
      (Array.isArray(jobs) ? jobs : []).map((j) =>
        j.id === job.id
          ? { ...j, lastRunAt: startedAt, lastRunMinuteKey: minuteKey, lastStatus: 'ok', lastOutput: output.slice(0, 1500) }
          : j
      )
    );

    await recordRoutineSteps(sessionId, res.toolTrace);
    const session = await appendToSession(sessionId, { role: 'assistant', content: output, proactive: true, tag: 'Routine' });
    broadcast({ type: 'proactive', routine: true, text: output, tag: `Routine · ${job.name}`, sessionId: session?.id || sessionId });

    if (job.notify !== false) {
      await pushNotification({
        title: `⚡ ${job.name}`,
        body: output.replace(/[#*_`]/g, '').slice(0, 240),
        urgency: 'high',
        category: 'job',
        sessionId: session?.id,
        tag: `job-${job.id}`,
      });
    }

    await logActivity({ kind: 'job', title: `Completed job: ${job.name}`, detail: output.slice(0, 300) });
    finalStatus = 'ok';
    return { ok: true, output, toolsUsed: res.toolTrace.map((t) => t.name) };
  } catch (err) {
    if (abort.signal.aborted) {
      finalStatus = 'paused';
      await logActivity({ kind: 'job', title: `Paused job: ${job.name}`, detail: 'Background work was suspended' }).catch(() => {});
      if (sessionId) await appendToSession(sessionId, { role: 'assistant', content: tr('⏸ Paused because background work was suspended.', '⏸ バックグラウンド動作を一時停止したため中断しました。'), proactive: true, tag: 'Routine' }).catch(() => {});
      return { ok: false, paused: true };
    }
    const msg = String(err?.message || err);
    await updateJson('jobs.json', [], (jobs) =>
      (Array.isArray(jobs) ? jobs : []).map((j) =>
        j.id === job.id
          ? { ...j, lastRunAt: startedAt, lastRunMinuteKey: minuteKey, lastStatus: 'error', lastOutput: msg }
          : j
      )
    );
    await logActivity({ kind: 'job', level: 'error', title: `Job failed: ${job.name}`, detail: msg });
    finalError = msg;
    if (sessionId) await appendToSession(sessionId, { role: 'assistant', content: tr(`⚠️ This run failed: ${msg}`, `⚠️ 今回の実行は失敗しました：${msg}`), proactive: true, tag: 'Routine' }).catch(() => {});
    // Don't fail silently: tell the user (push only if the routine notifies).
    await pushNotification({
      title: tr(`Routine failed: ${job.name}`, `ルーティンが失敗しました：${job.name}`),
      body: msg.slice(0, 200),
      urgency: 'normal',
      category: 'job',
      tag: `job-${job.id}-error`,
      sessionId,
      silent: job.notify === false,
    }).catch(() => {});
    return { ok: false, error: msg };
  } finally {
    runningJobs.delete(job.id);
    broadcast({ type: 'job_finished', jobId: job.id, name: job.name, status: finalStatus, error: finalError.slice(0, 200), sessionId });
    broadcast({ type: 'proactive_status', running: false, phase: 'idle' });
  }
}

export async function runDueJobs() {
  if (!isKeyConfigured() || isBackgroundSuspended()) return;
  const jobs = await readJson('jobs.json', []);
  const now = new Date();
  const minuteKey = now.toISOString().slice(0, 16);

  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (isBackgroundSuspended()) break;
    if (!job.enabled || runningJobs.has(job.id)) continue;
    let due = false;
    if (job.cron) {
      // Due if the latest scheduled time (up to 12h back) hasn't been covered by a run yet — this also catches
      // up once on a run missed while Pond was off. A manual run after the scheduled time counts as that run.
      const sched = lastScheduledTime(job.cron, now, 720);
      const lastRun = job.lastRunAt ? new Date(job.lastRunAt) : null;
      const created = job.createdAt ? new Date(job.createdAt) : null;
      if (sched && job.lastRunMinuteKey !== minuteKey && (!lastRun || lastRun < sched) && (!created || created <= sched)) due = true;
    } else if (job.intervalMin) {
      const last = job.lastRunAt ? new Date(job.lastRunAt).getTime() : 0;
      if (Date.now() - last >= Math.max(1, job.intervalMin) * 60_000) due = true;
    }
    if (due) {
      await executeJob(job, { manual: false });
    }
  }
}

// ---------- Autonomous Background Task Runner ----------
// Picks up open tasks with autoExecute !== false and actively advances them using tools!
let taskWorkerBusy = false;

export async function advanceBackgroundTasks({ force = false } = {}) {
  if (taskWorkerBusy || !isKeyConfigured() || !CONFIG.proactive.autoExecuteTasks) return null;
  if (!force && isBackgroundSuspended()) return null;
  taskWorkerBusy = true;
  const abort = force ? null : new AbortController();
  taskWorkerAbort = abort;
  try {
    const tasks = await readJson('tasks.json', []);
    const now = Date.now();
    const minCooldownMs = force ? 0 : (CONFIG.proactive.aggressiveness === 'aggressive' ? 4 : 10) * 60_000;
    const candidate = (Array.isArray(tasks) ? tasks : []).find((t) => {
      if (t.status === 'done' || t.autoExecute === false) return false;
      const lastWork = t.lastAutoWorkedAt ? new Date(t.lastAutoWorkedAt).getTime() : 0;
      return now - lastWork >= minCooldownMs;
    });
    if (!candidate) return null;

    broadcast({ type: 'proactive_status', running: true, phase: `Working on task: ${candidate.title}` });
    await logActivity({ kind: 'task', title: `Autonomously advancing: ${candidate.title}`, detail: 'Background worker executing next step' });

    await updateJson('tasks.json', [], (list) =>
      (Array.isArray(list) ? list : []).map((t) =>
        t.id === candidate.id ? { ...t, lastAutoWorkedAt: new Date().toISOString() } : t
      )
    );

    const [sys, liveCtx] = await Promise.all([buildSystemPrompt(), buildLiveContext()]);
    const prevProgress = (candidate.progress || []).map((p) => `- ${p.ts}: ${p.note}`).join('\n') || '(none yet)';
    const res = await runAgentTurn({
      systemPrompt: sys,
      userPrompt: `${liveCtx}\n\n[Autonomous Background Task Worker]\nAdvance this open task while the user is away. Use tools to make real concrete progress, call update_task() or complete_task(), then write a short status update (under 90 words).\n\nTask: ${candidate.title}\nPlan:\n${candidate.plan || '(create a concrete step and execute it)'}\nPrevious progress:\n${prevProgress}`,
      maxRounds: 60,
      source: 'task',
      signal: abort?.signal || null,
    });

    if (res.content) {
      const msg = tr(`**🛠️ Task Update — ${candidate.title}**`, `**🛠️ タスクの進捗 — ${candidate.title}**`) + `\n\n${res.content}`;
      const session = await appendToActiveSession({ role: 'assistant', content: msg, proactive: true, tag: 'Task milestone' });
      broadcast({ type: 'proactive', text: msg, tag: `Task · ${candidate.title}`, sessionId: session?.id });
      await pushNotification({
        title: `🛠️ ${candidate.title}`,
        body: res.content.replace(/[#*_`]/g, '').slice(0, 220),
        urgency: 'normal',
        category: 'task',
        sessionId: session?.id,
        tag: `task-${candidate.id}`,
      });
    }
    return { taskId: candidate.id, output: res.content };
  } catch (err) {
    if (abort?.signal?.aborted) return null;
    await logActivity({ kind: 'task', level: 'error', title: 'Background task worker error', detail: String(err?.message || err) });
    return null;
  } finally {
    if (taskWorkerAbort === abort) taskWorkerAbort = null;
    taskWorkerBusy = false;
    broadcast({ type: 'proactive_status', running: false, phase: 'idle' });
  }
}
