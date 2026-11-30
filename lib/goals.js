// Goals (/goal): a standing objective for one chat that Pond keeps working toward over many replies (Hermes-style).
// After every reply in a chat with an active goal:
//   1. quality gates run first — shell commands the owner added that must exit 0. A failing gate skips the judge and
//      its output becomes the next continuation message;
//   2. otherwise a separate judge (the fast model) reads the goal and the end of the reply and answers
//      done / continue / blocked / wait. The working model never marks its own goal done.
// "continue" posts a continuation message to the chat and starts the next reply by itself, up to a turn budget.
// Goals live in data/goals.json keyed by chat (not in the chat file, which a running reply saves wholesale), so they
// survive restarts and show on every device. Continuation messages ride in user messages: the system prompt and tool
// list never change.
import { exec } from 'node:child_process';
import os from 'node:os';
import { loadSession, readJson, updateJson, logActivity, uid } from './storage.js';
import { broadcast } from './notifications.js';
import { getRunningTurn, onTurnEnd } from './turns.js';
import { hasPendingSubagents } from './subagents.js';
import { completeJson } from './llm.js';

export const GOAL_MAX_TURNS = 20;      // continuation turns before the goal pauses (/goal resume gives 20 more)
const GATE_RETRIES = 3;                // a gate failing this many times in a row pauses the goal
const GATE_TIMEOUT_MS = 5 * 60_000;
const WAIT_MIN_SEC = 30;
const WAIT_MAX_SEC = 30 * 60;
const REPLY_TAIL = 4000;               // how much of the reply's end the judge reads
const MAX_OBJECTIVE = 4000;

let starter = null; // (sessionId, text, extra) => Promise<boolean|void> — server.js runBackgroundChatTurn
export function registerGoalStarter(fn) { starter = fn; }

const timers = new Map();      // sessionId -> timeout of a goal parked on a timer
const evaluating = new Set();  // sessionIds being judged right now
const now = () => new Date().toISOString();

// ---------- state ----------
const GOALS_FILE = 'goals.json';
export async function getGoal(sessionId) {
  const all = await readJson(GOALS_FILE, {});
  return (sessionId && all[sessionId]) || null;
}
async function saveGoal(sessionId, goal) {
  const next = goal ? { ...goal, updatedAt: now() } : null;
  await updateJson(GOALS_FILE, {}, (all) => {
    if (next) all[sessionId] = next;
    else delete all[sessionId];
    return all;
  });
  if (!next || next.status !== 'parked' || next.wait?.kind !== 'timer') clearTimer(sessionId);
  broadcast({ type: 'goal', sessionId, goal: next });
  return next;
}
function clearTimer(sessionId) {
  const t = timers.get(sessionId);
  if (t) { clearTimeout(t); timers.delete(sessionId); }
}
function scheduleWake(sessionId, goal) {
  clearTimer(sessionId);
  const ms = Math.max(1000, Date.parse(goal.wait?.until || 0) - Date.now());
  const t = setTimeout(() => {
    timers.delete(sessionId);
    wake(sessionId, goal.id).catch((err) => console.error('goal wake failed:', err?.message || err));
  }, ms);
  t.unref?.();
  timers.set(sessionId, t);
}

async function pause(sessionId, goal, reason) {
  const g = await saveGoal(sessionId, { ...goal, status: 'paused', wait: null, pausedReason: reason });
  await logActivity({ kind: 'goal', title: 'Goal paused', detail: `${reason} — ${goal.objective.slice(0, 200)}` }).catch(() => {});
  return g;
}
async function park(sessionId, goal, wait, reason) {
  const g = await saveGoal(sessionId, { ...goal, status: 'parked', wait, verdict: { verdict: 'wait', reason, at: now() } });
  if (wait.kind === 'timer') scheduleWake(sessionId, g);
  return g;
}

// ---------- messages Pond reads ----------
function criteriaBlock(goal) {
  return goal.subgoals?.length ? `\nRequired as well:\n${goal.subgoals.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '';
}
const REPORT_ASK = 'End every reply with where things stand: what is done, with concrete evidence (tool output, numbers, links, file paths), and what is left. Say plainly when the goal is fully met, or that it cannot be met and why. If progress depends on something that finishes by itself (a sub-agent, a running process, a time of day), say what and roughly how long.';

export function kickoffText(goal) {
  return `Goal: ${goal.objective}${criteriaBlock(goal)}\n\n<goal_mode>\nThe user set this as a goal: work toward it on your own over as many replies as it takes — after each reply you will be prompted to continue, so do not stop to ask for confirmation unless you truly need the user's decision. A separate checker reads the end of each reply to decide whether the goal is met. ${REPORT_ASK}\n</goal_mode>`;
}
export function continuationText(goal, { reason = '', gate = null } = {}) {
  const parts = [`<goal_continue turn="${goal.turns}/${goal.maxTurns}">`, `Goal: ${goal.objective}${criteriaBlock(goal)}`];
  if (gate) {
    parts.push(`\nA quality gate failed, so the goal is not done yet:\n\`${gate.cmd}\` → exit ${gate.code}\n\`\`\`\n${gate.tail || '(no output)'}\n\`\`\`\nFix the cause; the gate runs again after this reply.`);
  } else if (reason) {
    parts.push(`\nChecker's note on your last reply: ${reason}`);
  }
  parts.push('</goal_continue>', `Keep working toward the goal. ${REPORT_ASK}`);
  return parts.join('\n');
}

// ---------- judge ----------
const JUDGE_SYSTEM = `You check whether an AI assistant has finished a goal its user set. You get the goal, any extra required criteria, and the end of the assistant's latest reply. Judge only from what the reply shows — you cannot run anything.
Answer with one line of JSON and nothing else: {"verdict": "done" | "continue" | "blocked" | "wait", "reason": "<one sentence>", "wait_seconds": <number, only for wait>}
- "done": the reply clearly states the goal AND every extra criterion are met, backed by concrete evidence (tool output, results, numbers, links). A bare claim is not enough.
- "continue": more work is needed. reason = the most useful next step.
- "blocked": the reply explains the goal cannot be achieved (impossible, no access, needs the user's decision). reason = why.
- "wait": progress depends on something that finishes by itself (a running process, a timer, an outside event) and working now would not help. Give wait_seconds between ${WAIT_MIN_SEC} and ${WAIT_MAX_SEC}.
Be conservative: when unsure between done and continue, answer continue.`;

export function parseVerdict(raw) {
  const verdict = String(raw?.verdict || '').toLowerCase().trim();
  if (!['done', 'continue', 'blocked', 'wait'].includes(verdict)) return null;
  const reason = String(raw?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const sec = Number(raw?.wait_seconds);
  const waitSeconds = Math.min(WAIT_MAX_SEC, Math.max(WAIT_MIN_SEC, Number.isFinite(sec) ? sec : 300));
  return { verdict, reason, ...(verdict === 'wait' ? { waitSeconds } : {}) };
}

async function judge(goal, replyTail) {
  const user = `<goal>\n${goal.objective}\n</goal>${goal.subgoals?.length ? `\n<criteria>\n${goal.subgoals.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n</criteria>` : ''}\n<reply_end>\n${replyTail || '(the reply had no text)'}\n</reply_end>`;
  try {
    const raw = await completeJson({ system: JUDGE_SYSTEM, user, maxTokens: 800, temperature: 0, fast: true, timeoutMs: 180_000, source: 'goal' });
    const v = parseVerdict(raw);
    if (v) return v;
  } catch (err) {
    console.error('goal judge failed:', err?.message || err);
  }
  return { verdict: 'continue', reason: 'The checker gave no verdict — keep going.', failedOpen: true }; // fail open; the turn budget is the backstop
}

// The text of the reply that just ended: assistant messages after the last real user/goal message.
function lastReplyText(session) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  let i = msgs.length - 1;
  while (i >= 0 && !(msgs[i].role === 'user' && !msgs[i].injected)) i--;
  const text = msgs.slice(i + 1)
    .filter((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim())
    .map((m) => m.content.trim())
    .join('\n\n');
  return text.slice(-REPLY_TAIL);
}

// ---------- gates ----------
export function runGate(cmd, { timeoutMs = GATE_TIMEOUT_MS, cwd = os.homedir() } = {}) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr ? `${stdout ? '\n' : ''}${stderr}` : ''}`.trim();
      const code = !err ? 0 : (err.killed ? 'timeout' : (typeof err.code === 'number' ? err.code : 1));
      resolve({ ok: !err, code, tail: out.slice(-1500) });
    });
  });
}

// ---------- the loop ----------
// Start the next reply toward the goal (counts against the turn budget).
async function continueGoal(sessionId, goal, { reason = '', gate = null } = {}) {
  if (goal.turns >= goal.maxTurns) {
    return pause(sessionId, goal, `Used its ${goal.maxTurns}-turn budget — /goal resume for ${goal.maxTurns} more`);
  }
  const g = await saveGoal(sessionId, { ...goal, status: 'active', wait: null, pausedReason: '', turns: goal.turns + 1 });
  if (!starter || getRunningTurn(sessionId)) return g; // a reply is already running: its end is judged
  const note = gate ? `Gate failed: ${gate.cmd} (exit ${gate.code})` : reason;
  Promise.resolve(starter(sessionId, continuationText(g, { reason, gate }), {
    fromAgent: 'goal', goalEvent: 'continue', goalTurn: g.turns, goalMax: g.maxTurns, ...(note ? { goalNote: note } : {}),
  })).then((started) => {
    if (started === false) return pause(sessionId, g, 'Could not start a reply (is the model set up?)');
  }).catch((err) => pause(sessionId, g, `Could not start a reply: ${err?.message || err}`).catch(() => {}));
  return g;
}

// Called whenever a reply in any chat ends.
export async function evaluateGoal(sessionId, { status = 'done', error = null } = {}) {
  if (!sessionId || evaluating.has(sessionId)) return;
  evaluating.add(sessionId);
  try {
    const goal = await getGoal(sessionId);
    if (!goal) return;
    const onSubagents = goal.status === 'parked' && goal.wait?.kind === 'subagents';
    if (goal.status !== 'active' && !onSubagents) return;
    if (getRunningTurn(sessionId)) return; // another reply already started (the user typed): its end is judged
    if (status === 'stopped') return void await pause(sessionId, goal, 'You stopped the reply — /goal resume to carry on');
    if (error) return void await pause(sessionId, goal, `The reply failed: ${String(error).slice(0, 200)}`);
    if (hasPendingSubagents(sessionId)) return void await park(sessionId, goal, { kind: 'subagents' }, 'Waiting for sub-agent reports');

    // Gates and the judge take a while: the user may pause, clear, replace or edit the goal meanwhile.
    const stillLive = async () => {
      const fresh = await getGoal(sessionId);
      const live = fresh && fresh.id === goal.id && (fresh.status === 'active' || (fresh.status === 'parked' && fresh.wait?.kind === 'subagents'));
      return live ? fresh : null;
    };

    // 1) Quality gates: deterministic checks first. A failure skips the judge.
    const gates = (goal.gates || []).map((x) => ({ ...x }));
    let failed = null;
    for (const gate of gates) {
      const r = await runGate(gate.cmd);
      Object.assign(gate, { ok: r.ok, lastCode: r.code, lastRun: now() });
      if (r.ok) { gate.failures = 0; continue; }
      gate.failures = (gate.failures || 0) + 1;
      failed = { gate, run: r };
      break;
    }
    if (gates.length) {
      const fresh = await stillLive();
      if (!fresh) return;
      // keep gates the user added or removed meanwhile; carry over the results of the ones that ran
      const merged = (fresh.gates || []).map((x) => gates.find((y) => y.cmd === x.cmd) || x);
      if (failed) {
        const { gate, run } = failed;
        const g = { ...fresh, gates: merged, verdict: { verdict: 'gate', reason: `Gate failed (${gate.failures}/${GATE_RETRIES}): ${gate.cmd} → exit ${run.code}`, at: now() } };
        if (gate.failures >= GATE_RETRIES) return void await pause(sessionId, g, `Gate kept failing (${GATE_RETRIES}×): ${gate.cmd}`);
        return void await continueGoal(sessionId, g, { gate: { cmd: gate.cmd, code: run.code, tail: run.tail } });
      }
      goal.gates = merged;
    }

    // 2) The judge.
    const v = await judge(goal, lastReplyText(await loadSession(sessionId)));
    const fresh = await stillLive();
    if (!fresh) return;
    const g = { ...fresh, gates: goal.gates || fresh.gates, verdict: { verdict: v.verdict, reason: v.reason, at: now() } };
    if (v.verdict === 'done') {
      await saveGoal(sessionId, { ...g, status: 'achieved', wait: null, achievedAt: now() });
      await logActivity({ kind: 'goal', title: 'Goal achieved', detail: `${g.objective.slice(0, 200)} — ${v.reason}` }).catch(() => {});
      return;
    }
    if (v.verdict === 'blocked') return void await pause(sessionId, g, `Blocked: ${v.reason || 'the goal cannot be met as stated'}`);
    if (v.verdict === 'wait') {
      return void await park(sessionId, g, { kind: 'timer', until: new Date(Date.now() + v.waitSeconds * 1000).toISOString(), reason: v.reason }, v.reason || 'Waiting');
    }
    await continueGoal(sessionId, g, { reason: v.reason });
  } finally {
    evaluating.delete(sessionId);
  }
}

// A goal parked on a timer: the wait is over.
async function wake(sessionId, goalId) {
  const goal = await getGoal(sessionId);
  if (!goal || goal.id !== goalId || goal.status !== 'parked') return;
  if (!(await loadSession(sessionId))) return void await saveGoal(sessionId, null); // the chat was deleted
  await continueGoal(sessionId, goal, { reason: `The wait is over (${goal.wait?.reason || 'waited'}) — check on it and carry on.` });
}

onTurnEnd(({ sessionId, status, error }) => {
  evaluateGoal(sessionId, { status, error }).catch((err) => console.error('goal evaluation failed:', err?.message || err));
});

// At boot: timers come back; a goal that was mid-reply when Pond stopped waits for /goal resume.
export async function restoreGoals() {
  const all = await readJson(GOALS_FILE, {});
  for (const [sessionId, g] of Object.entries(all)) {
    if (!(await loadSession(sessionId).catch(() => null))) { await saveGoal(sessionId, null); continue; } // chat deleted
    if (!['active', 'parked'].includes(g?.status)) continue;
    if (g.status === 'parked' && g.wait?.kind === 'timer') scheduleWake(sessionId, g);
    else await pause(sessionId, g, 'Pond restarted while working on this goal — /goal resume to carry on');
  }
}

// ---------- /goal command ----------
const STATUS_WORDS = new Set(['', 'status', 'show']);
const CLEAR_WORDS = new Set(['clear', 'stop', 'done', 'cancel', 'off', 'reset', 'none']);
const RESUME_WORDS = new Set(['resume', 'continue', 'unpause']);

export function describeGoal(goal) {
  if (!goal) return 'No goal in this chat. Set one with `/goal <what done looks like>`.';
  const label = {
    active: `working · turn ${goal.turns}/${goal.maxTurns}`,
    parked: `waiting${goal.wait?.kind === 'timer' && goal.wait.until ? ` until ${new Date(goal.wait.until).toLocaleTimeString()}` : ' for sub-agents'}`,
    paused: 'paused',
    achieved: 'achieved',
  }[goal.status] || goal.status;
  const lines = [`**Goal** — ${label}`, '', goal.objective];
  if (goal.subgoals?.length) lines.push('', '**Also required**', ...goal.subgoals.map((s, i) => `${i + 1}. ${s}`));
  if (goal.gates?.length) lines.push('', '**Gates**', ...goal.gates.map((x, i) => `${i + 1}. ${x.ok === true ? '✓' : x.ok === false ? `✗ (${x.failures || 0}/${GATE_RETRIES})` : '·'} \`${x.cmd}\``));
  if (goal.status === 'paused' && goal.pausedReason) lines.push('', `Paused: ${goal.pausedReason}`);
  if (goal.verdict?.reason) lines.push('', `Checker: ${goal.verdict.reason}`);
  return lines.join('\n');
}

const parseIndex = (s, len) => {
  const n = Number.parseInt(String(s || ''), 10);
  return Number.isInteger(n) && n >= 1 && n <= len ? n - 1 : -1;
};

// Run "/goal <args>" for a chat. Returns { ok, message, goal } or { error }.
export async function runGoalCommand(sessionId, rawArgs = '') {
  const session = await loadSession(sessionId);
  if (!session) return { error: 'Chat not found' };
  if (session.subagent) return { error: "A sub-agent's chat can't have a goal — set it in the chat that started it." };
  const goal = await getGoal(sessionId);
  const args = String(rawArgs || '').trim();
  if (args.startsWith('--')) return setGoal(session, args.slice(2).trim());
  const first = (args.split(/\s+/)[0] || '').toLowerCase();
  const rest = args.slice(first.length).trim();
  const need = () => ({ error: 'No goal in this chat yet. Set one with `/goal <what done looks like>`.' });

  if (STATUS_WORDS.has(first)) return { ok: true, message: describeGoal(goal), goal };

  if (first === 'pause') {
    if (!goal) return need();
    if (goal.status === 'paused' || goal.status === 'achieved') return { ok: true, message: `The goal is already ${goal.status}.`, goal };
    const g = await saveGoal(sessionId, { ...goal, status: 'paused', wait: null, pausedReason: 'Paused by you' });
    return { ok: true, message: 'Goal paused. The reply that is running (if any) finishes, then Pond stops. `/goal resume` to carry on.', goal: g };
  }

  if (RESUME_WORDS.has(first)) {
    if (!goal) return need();
    const g = { ...goal, status: 'active', turns: 0, wait: null, pausedReason: '', gates: (goal.gates || []).map((x) => ({ ...x, failures: 0 })) };
    if (getRunningTurn(sessionId)) {
      const saved = await saveGoal(sessionId, g);
      return { ok: true, message: 'Goal resumed — the turn budget starts over. Pond carries on after the reply that is running.', goal: saved };
    }
    const saved = await continueGoal(sessionId, g, { reason: goal.status === 'achieved' ? 'The user reopened this goal: check every criterion again.' : 'The user resumed the goal.' });
    return { ok: true, message: 'Goal resumed — the turn budget starts over.', goal: saved };
  }

  if (CLEAR_WORDS.has(first)) {
    if (!goal) return { ok: true, message: 'No goal to clear.', goal: null };
    await saveGoal(sessionId, null);
    return { ok: true, message: `Goal cleared: ${goal.objective}`, goal: null };
  }

  if (first === 'unwait') {
    if (!goal) return need();
    if (goal.status !== 'parked') return { ok: true, message: 'The goal is not waiting on anything.', goal };
    const g = await continueGoal(sessionId, goal, { reason: 'The user ended the wait — check on it and carry on.' });
    return { ok: true, message: 'Wait ended — Pond carries on.', goal: g };
  }

  if (first === 'add') {
    if (!goal) return need();
    if (!rest) return { error: 'Usage: /goal add <another thing that must be true>' };
    const g = await saveGoal(sessionId, { ...goal, subgoals: [...(goal.subgoals || []), rest.slice(0, 1000)] });
    return { ok: true, message: `Added criterion ${g.subgoals.length}: ${rest}${goal.status === 'achieved' ? '\n\nThe goal was already achieved — `/goal resume` to work on the new criterion.' : ''}`, goal: g };
  }
  if (first === 'subgoals' || first === 'criteria') {
    if (!goal) return need();
    return { ok: true, message: goal.subgoals?.length ? goal.subgoals.map((s, i) => `${i + 1}. ${s}`).join('\n') : 'No extra criteria. Add one with `/goal add <criterion>`.', goal };
  }
  if (first === 'remove') {
    if (!goal) return need();
    const list = goal.subgoals || [];
    if (/^all$/i.test(rest)) {
      const g = await saveGoal(sessionId, { ...goal, subgoals: [] });
      return { ok: true, message: 'Removed all extra criteria.', goal: g };
    }
    const i = parseIndex(rest, list.length);
    if (i < 0) return { error: `Usage: /goal remove <1–${list.length || 1}> or /goal remove all` };
    const g = await saveGoal(sessionId, { ...goal, subgoals: list.filter((_, j) => j !== i) });
    return { ok: true, message: `Removed: ${list[i]}`, goal: g };
  }

  if (first === 'gate' || first === 'gates') {
    if (!goal) return need();
    const sub = (rest.split(/\s+/)[0] || '').toLowerCase();
    const arg = rest.slice(sub.length).trim();
    const gates = goal.gates || [];
    if (!sub || sub === 'list') {
      return { ok: true, message: gates.length ? gates.map((x, i) => `${i + 1}. ${x.ok === true ? '✓' : x.ok === false ? '✗' : '·'} \`${x.cmd}\``).join('\n') : 'No gates. Add a command that must exit 0 with `/goal gate add <command>`.', goal };
    }
    if (sub === 'add') {
      if (!arg) return { error: 'Usage: /goal gate add <shell command that must exit 0>' };
      const g = await saveGoal(sessionId, { ...goal, gates: [...gates, { cmd: arg.slice(0, 2000), ok: null, failures: 0 }] });
      return { ok: true, message: `Gate ${g.gates.length} added: \`${arg}\` — it runs (in your home folder) after every reply, before the checker.`, goal: g };
    }
    if (sub === 'remove') {
      const i = parseIndex(arg, gates.length);
      if (i < 0) return { error: `Usage: /goal gate remove <1–${gates.length || 1}>` };
      const g = await saveGoal(sessionId, { ...goal, gates: gates.filter((_, j) => j !== i) });
      return { ok: true, message: `Gate removed: \`${gates[i].cmd}\``, goal: g };
    }
    if (sub === 'clear') {
      const g = await saveGoal(sessionId, { ...goal, gates: [] });
      return { ok: true, message: 'All gates removed.', goal: g };
    }
    return { error: 'Usage: /goal gate [list] · /goal gate add <command> · /goal gate remove <N> · /goal gate clear' };
  }

  return setGoal(session, args);
}

async function setGoal(session, objective) {
  if (!objective) return { error: 'Usage: /goal <what done looks like>' };
  if (objective.length > MAX_OBJECTIVE) return { error: `Keep the goal under ${MAX_OBJECTIVE} characters.` };
  if (getRunningTurn(session.id)) return { error: 'Pond is replying in this chat — wait for it or stop it, then set the goal.' };
  const goal = {
    id: uid(), objective, status: 'active', turns: 0, maxTurns: GOAL_MAX_TURNS,
    subgoals: [], gates: [], verdict: null, wait: null, pausedReason: '', createdAt: now(),
  };
  const prev = await getGoal(session.id);
  const replaced = prev && prev.status !== 'achieved' ? prev.objective : null;
  const g = await saveGoal(session.id, goal);
  await logActivity({ kind: 'goal', title: 'Goal set', detail: objective.slice(0, 300) }).catch(() => {});
  if (starter) {
    Promise.resolve(starter(session.id, kickoffText(g), { fromAgent: 'goal', goalEvent: 'set', goalObjective: objective }))
      .then((started) => { if (started === false) return pause(session.id, g, 'Could not start a reply (is the model set up?)'); })
      .catch((err) => pause(session.id, g, `Could not start a reply: ${err?.message || err}`).catch(() => {}));
  }
  return { ok: true, message: `${replaced ? 'Goal replaced' : 'Goal set'} — Pond is starting on it.`, goal: g };
}
