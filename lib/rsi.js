// RSI (opt-in — off by default, settings.rsi.enabled): while Pond is idle it studies by itself.
//   1. Look at recent chats for something Pond got wrong (a tool error, a retry, a dead end).
//   2. Turn that into ONE small, checkable task — a real one found on the web if there is a suitable one,
//      otherwise one written for the occasion.
//   3. Try it for real with tools (web_search / web_fetch / read_file / write_file / run_python / http_request).
//      The trial runs on settings.rsi.profile's model profile: point that at the Tsuki proxy and the whole
//      episode lands in Tsuki's waking logs, where its nightly distill + dream learn from it.
//   4. Keep a short record of the run in data/rsi.json (the last MAX_RUNS runs).
// Runs inside the side-projects idle tick (lib/side-projects.js), never while the user is active.
import { CONFIG, isBackgroundSuspended, tr } from './config.js';
import { readJson, updateJson, loadSessionsIndex, loadSession, logActivity } from './storage.js';
import { runAgentTurn, completeJson } from './llm.js';
import { getAllTools } from './tools.js';

const FILE = 'rsi.json';
const MIN_GAP_MIN = 45;   // at most one study session per this many minutes
const MAX_RUNS = 40;      // runs kept in data/rsi.json
const MAX_STEPS = 14;     // tool rounds for one study session
const SCAN_SESSIONS = 25; // recent chats to look through for weaknesses
// What an study session may use: look things up, read/write files, run sandboxed Python. Nothing private.
const RSI_TOOLS = new Set(['web_search', 'web_fetch', 'read_file', 'write_file', 'run_python', 'http_request']);

const now = () => new Date().toISOString();
const hoursSince = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 3_600_000 : Infinity);

export async function rsiOn() {
  return Boolean(CONFIG.rsi?.enabled);
}

// A tool result that failed, by what the tool itself reported (not the word "error" inside data).
export function toolErrorText(content) {
  let text = content;
  if (Array.isArray(text)) text = text.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  text = String(text ?? '').trim();
  if (!text) return '';
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const v = JSON.parse(text);
      if (v && !Array.isArray(v)) {
        if (typeof v.error === 'string' && v.error.trim()) return v.error.trim();
        if (v.ok === false) return String(v.message || v.reason || 'failed');
        if (typeof v.exitCode === 'number' && v.exitCode !== 0) return `exit code ${v.exitCode}`;
      }
    } catch { /* not JSON: fall through */ }
  }
  if (/^(error|failed|exception)\b/i.test(text)) return text.split('\n')[0].slice(0, 200);
  return '';
}

function findToolCall(msgs, idx, callId) {
  for (let j = idx - 1; j >= 0 && j >= idx - 12; j--) {
    const m = msgs[j];
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      if (!callId || tc.id === callId) {
        const fn = tc.function || {};
        return { name: fn.name || m.name || '', args: fn.arguments || '' };
      }
    }
  }
  return null;
}

// Recent tool failures in the user's chats, newest chats first, de-duplicated by tool + error.
export async function findWeaknesses(limit = 6) {
  const idx = await loadSessionsIndex();
  const metas = (idx.sessions || [])
    .filter((m) => !m.hidden && !String(m.title || '').startsWith('⚡'))
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
    .slice(0, SCAN_SESSIONS);
  const out = [];
  const seen = new Set();
  for (const meta of metas) {
    if (out.length >= limit) break;
    const s = await loadSession(meta.id).catch(() => null);
    const msgs = s?.messages || [];
    for (let i = 0; i < msgs.length && out.length < limit; i++) {
      const m = msgs[i];
      if (m.role !== 'tool') continue;
      const err = toolErrorText(m.content);
      if (!err) continue;
      const call = findToolCall(msgs, i, m.tool_call_id);
      const tool = m.name || call?.name || 'tool';
      if (!RSI_TOOLS.has(tool) && !['run_powershell', 'run_on_machine', 'edit_file', 'read_artifact', 'edit_artifact', 'share_file', 'use_tool', 'browser'].includes(tool)) continue;
      const key = `${tool}:${err.slice(0, 48)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Did Pond recover right after? The next assistant turn without an error is the interesting part.
      out.push({
        tool,
        args: String(call?.args || '').slice(0, 200),
        error: err.slice(0, 200),
        chat: String(meta.title || '').slice(0, 60),
        ts: m.ts || '',
      });
    }
  }
  return out;
}

const PLANNER_SYSTEM = `You plan a short self-study session for an AI assistant called Pond. You are given real mistakes Pond made in recent chats (tool calls that failed). Pick ONE small, checkable task that practises the same kind of problem.

Rules:
- Same kind of problem as the weakness (same tool, same failure mode — e.g. a page that needs fetching past a block, a path that was wrong, a parsing error, a command that failed).
- Prefer a REAL task that exists online: a GitHub issue, a coding kata with tests, a public tool-use benchmark item, a Q&A with a known answer. Give a web search query that will find one. The worker will search; if it finds a suitable, self-contained one, it uses that — otherwise it writes a small task itself.
- Self-contained only: doable on this computer with web_search, web_fetch, read_file, write_file, run_python, http_request. No private accounts, no purchases, no email, no big repositories.
- Must be checkable: the answer can be verified by actually running a check (a test snippet, an exact value, a fetched fact).
- Never put personal or private information about the user in the task.

Return JSON only: {"title":"short name","why":"one sentence tying it to the weakness","search_query":"web search query for a real similar task, or empty","task":"the task for the worker, 2-5 sentences","check":"how the worker verifies the answer"} — or {"skip":true,"reason":"..."} if nothing is suitable.`;

const WORKER_SYSTEM = `You are Pond, practising on your own in your spare time (a self-study session). You work alone with a few tools: web_search, web_fetch, read_file, write_file, run_python, http_request. You do not have the user's notes, memory, email or calendar — do not look for them.
Be concrete and actually do the work: look things up, run code, run the check. When you are done, end your reply with one line of JSON: {"source_url":"...","task":"...","answer":"...","verified":true|false,"check_output":"..."}.`;

export async function rsiTick(signal = null) {
  if (isBackgroundSuspended() || !(await rsiOn())) return null;
  if (signal?.aborted) return null;
  const state = await readJson(FILE, { lastRunAt: null, runs: [] });
  if (hoursSince(state.lastRunAt) < MIN_GAP_MIN / 60) return null;
  const profileKey = String(CONFIG.rsi?.profile || '').trim() || null;
  const timeoutMs = (CONFIG.timeouts?.backgroundSec || 600) * 1000;
  try {
    const weaknesses = await findWeaknesses(6);
    if (!weaknesses.length) return null;
    const recent = (state.runs || []).slice(0, 12).map((r) => `- ${r.title || ''}`).join('\n') || '(none)';
    const plan = await completeJson({
      profileKey,
      fast: !profileKey,
      system: PLANNER_SYSTEM,
      user: `Recent mistakes Pond made (newest first):\n${weaknesses.map((w, i) => `${i + 1}. [${w.tool}] ${w.error} (args: ${w.args})`).join('\n')}\n\nAlready studied (do not repeat):\n${recent}`,
      maxTokens: 900,
      timeoutMs,
      source: 'rsi',
      signal,
    }).catch((err) => { if (signal?.aborted) return null; throw err; });
    if (signal?.aborted || !plan || plan.skip || !plan.task) return { ran: false, skipped: true, reason: plan?.reason || 'no plan' };
    const weakness = weaknesses[0];
    const brief = [
      '[Self-study session — Pond is studying alone in its spare time]',
      `Mistake from a recent chat: ${weakness.tool} failed with: ${weakness.error} (args: ${weakness.args})`,
      `Planned task: ${plan.task}`,
      plan.check ? `How to verify: ${plan.check}` : '',
      plan.search_query ? `Search the web for a real, similar task first: "${plan.search_query}" — if you find a self-contained one you can verify here (a GitHub issue, a kata with tests, a benchmark item, a Q&A with a known answer), use it and keep its URL. Otherwise write a small task yourself in the same spirit.` : 'Write a small task yourself in the same spirit.',
      '',
      'Then solve it for real with tools (run_python to run code and tests, web_fetch to read pages). Actually run the check.',
      'Finish with one line of JSON: {"source_url":"...","task":"...","answer":"...","verified":true|false,"check_output":"..."}',
    ].filter(Boolean).join('\n');
    const exclude = getAllTools().map((t) => t.function.name).filter((n) => !RSI_TOOLS.has(n));
    const res = await runAgentTurn({
      systemPrompt: WORKER_SYSTEM,
      userPrompt: brief,
      maxRounds: MAX_STEPS,
      source: 'rsi',
      profileKey,
      excludeTools: exclude,
      signal,
    }).catch((err) => { if (signal?.aborted) return null; throw err; });
    if (signal?.aborted || !res) return { ran: false, interrupted: true };
    const output = String(res.content || '').trim();
    const tail = output.match(/\{[^{}]*"verified"[^{}]*\}\s*$/m) || output.match(/\{[\s\S]*\}\s*$/);
    let verdict = null;
    try { verdict = tail ? JSON.parse(tail[0]) : null; } catch { verdict = null; }
    const toolCalls = Array.isArray(res.toolTrace) ? res.toolTrace.length : 0;
    const run = {
      ts: now(),
      title: String(plan.title || '').slice(0, 120),
      why: String(plan.why || '').slice(0, 300),
      weakness: { tool: weakness.tool, error: weakness.error },
      sourceUrl: String(verdict?.source_url || '').slice(0, 300),
      verified: verdict?.verified === true,
      answer: String(verdict?.answer || output.slice(-400)).slice(0, 600),
      toolCalls,
    };
    await updateJson(FILE, { lastRunAt: null, runs: [] }, (st) => ({ ...(st || {}), lastRunAt: now(), runs: [run, ...((st && st.runs) || [])].slice(0, MAX_RUNS) }));
    await logActivity({ kind: 'system', level: 'info', title: `RSI study: ${run.title}`, detail: `${run.verified ? 'verified' : 'unverified'}${run.sourceUrl ? ` — ${run.sourceUrl}` : ''}` });
    return { ran: true, run };
  } catch (err) {
    const msg = String(err?.message || err);
    await logActivity({ kind: 'system', level: 'error', title: 'RSI study session failed', detail: msg.slice(0, 300) }).catch(() => {});
    await updateJson(FILE, { lastRunAt: null, runs: [] }, (st) => ({ ...(st || {}), lastErrorAt: now(), lastError: msg.slice(0, 300) })).catch(() => {});
    return { ran: false, error: msg };
  }
}

export async function getRsiState() {
  const s = await readJson(FILE, { lastRunAt: null, runs: [] });
  return { enabled: await rsiOn(), lastRunAt: s.lastRunAt || null, runs: (s.runs || []).slice(0, 10) };
}
