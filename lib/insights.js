// Idle Insights: true proactive reflection while Pond is idle.
//   1. Think — every few hours of idle time (free on local models, zero interference with chats), Pond looks across
//      core memory, topic memory docs, recent chats (14d), recent emails including read/purchase emails (30d), and
//      calendar history + upcoming schedule (past 30d + next 45d). Using strictly READ-ONLY tools (recall_memory,
//      read_email, search_emails, web_search, web_fetch…), it checks if anything genuinely thoughtful stands out:
//        • "By the way" recall: a casual wish or interest colliding with a timely event, holiday, release or deal.
//        • Post-purchase care: a recent order/receipt with a verified price drop, recall, firmware fix, or return deadline.
//        • Pattern shifts: an unobvious change in schedule, habits, subscriptions, or stalled goals.
//   2. Judge — a separate, strict, skeptical judge (temperature 0) checks the candidate and its verified evidence.
//      If it is obvious, generic, unverified, repetitive, or just "meh", it is silently dropped — NO notification.
//   3. Deliver — only judge-approved insights are scheduled for a random daytime idle moment (09:00–21:00).
import { CONFIG, isKeyConfigured, isInQuietHours, isBackgroundSuspended, jsonLangNote } from './config.js';
import { readJson, updateJson, uid, logActivity, loadSession, loadSessionsIndex, appendToActiveSession } from './storage.js';
import { listMemoryDocs } from './memory-docs.js';
import { getEmailStore } from './email.js';
import { listEvents } from './calendar.js';
import { resolveProfile } from './llm-config.js';
import { runAgentTurn, completeJson, buildSystemPrompt, buildLiveContext } from './llm.js';
import { getAllTools } from './tools.js';
import { getRunningSessionIds } from './turns.js';
import { getRunningJobIds } from './scheduler.js';
import { broadcast, pushNotification } from './notifications.js';
import { isIdleNow, isLocalBaseUrl, gpuBusy, isProposalWindow, nextProposalTime, onUserActivity } from './side-projects.js';

const FILE = 'insights.json';
const THINK_EVERY_H = Math.max(1, Number(process.env.POND_INSIGHT_HOURS ?? 4)); // at most one reflection every N idle hours
const DEDUP_DAYS = 30;
const THINK_ROUNDS = 12;

// Strictly read-only tools: can research and verify facts, never send/write/run/notify.
const READ_ONLY_TOOLS = new Set([
  'recall_memory', 'list_notes', 'read_note',
  'check_emails', 'read_email', 'search_emails',
  'web_search', 'web_fetch', 'read_file',
  'list_reminders', 'list_events', 'list_tasks', 'list_jobs', 'list_watches',
  'list_artifacts', 'read_artifact',
]);

const PURCHASE_RE = /\b(order|receipt|invoice|shipped|shipment|delivered|delivery|purchase|confirmation|warranty|return|refund|subscription|renewal|charged|billing|flight|booking|itinerary|reservation)\b|注文|領収書|発送|配送|購入|返品|保証|更新|請求|予約/i;

const now = () => new Date().toISOString();
const hoursSince = (iso) => (iso ? (Date.now() - Date.parse(iso)) / 3_600_000 : Infinity);
const normKey = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

let thinking = false;
let insightAbort = null;
export const isInsightThinking = () => thinking;
onUserActivity(() => { if (insightAbort) { try { insightAbort.abort(); } catch { /* ignore */ } } });

// ---------- state ----------
export async function getInsightsState() {
  const s = await readJson(FILE, {});
  return {
    pending: Array.isArray(s.pending) ? s.pending : [],
    history: Array.isArray(s.history) ? s.history : [],
    lastThinkAt: s.lastThinkAt || null,
    lastDeliveredAt: s.lastDeliveredAt || null,
  };
}
const save = (fn) => updateJson(FILE, {}, (s) => fn({ pending: [], history: [], ...(s && typeof s === 'object' ? s : {}) }));

export function insightsMode() {
  const v = String(process.env.POND_INSIGHTS || CONFIG.proactive?.sideProjects || 'auto').toLowerCase();
  return ['on', 'off'].includes(v) ? v : 'auto';
}
export async function insightsOn() {
  const mode = insightsMode();
  if (mode === 'off' || !CONFIG.proactive?.enabled || !isKeyConfigured()) return false;
  if (mode === 'on') return true;
  try { return isLocalBaseUrl((await resolveProfile()).baseUrl); } catch { return false; }
}

// ---------- pure parsing, dedup & scheduling helpers ----------
export function parseReflection(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    const cleaned = raw.replace(/```json\s*|\s*```/gi, '').trim();
    const matches = cleaned.match(/\{[\s\S]*\}/g);
    if (!matches?.length) return null;
    try { obj = JSON.parse(matches[matches.length - 1]); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || obj.found !== true) return null;
  const title = String(obj.title || '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const message = String(obj.message || '').trim().slice(0, 900);
  const evidence = String(obj.evidence || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const catRaw = String(obj.category || 'other').toLowerCase().trim();
  const category = ['recall', 'purchase', 'pattern', 'other'].includes(catRaw) ? catRaw : 'other';
  const topicKey = normKey(obj.topicKey || title).slice(0, 80);
  if (title.length < 4 || message.length < 15 || evidence.length < 8 || !topicKey) return null;
  return { title, message, evidence, category, topicKey };
}

export function isDuplicateInsight(candidate, state, nowMs = Date.now()) {
  if (!candidate) return true;
  const cKey = normKey(candidate.topicKey);
  const cTitle = normKey(candidate.title);
  const cutoff = nowMs - DEDUP_DAYS * 86_400_000;
  for (const p of state?.pending || []) {
    if (normKey(p.topicKey) === cKey || normKey(p.title) === cTitle) return true;
  }
  for (const h of state?.history || []) {
    const t = Date.parse(h.at || h.deliveredAt || h.rejectedAt || 0);
    if (t && t < cutoff) continue;
    if (normKey(h.topicKey) === cKey || normKey(h.title) === cTitle) return true;
  }
  return false;
}

export function parseInsightVerdict(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const verdict = String(raw.verdict || '').toLowerCase().trim();
  if (verdict !== 'notify' && verdict !== 'silent') return null;
  const reason = String(raw.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return { verdict, reason };
}

export function pickDueInsights(state, nowMs = Date.now()) {
  if (!isProposalWindow(nowMs)) return [];
  return (state?.pending || []).filter((item) => !item.deliverAfter || Date.parse(item.deliverAfter) <= nowMs);
}

// ---------- cross-domain context builder ----------
async function buildReflectionContext(state) {
  const nowMs = Date.now();
  const [memory, docs, idx, emailStore, allEvents, tasks, reminders, notes, proactiveState] = await Promise.all([
    readJson('memory.json', []),
    listMemoryDocs(),
    loadSessionsIndex(),
    getEmailStore(),
    listEvents({ upcomingOnly: false }),
    readJson('tasks.json', []),
    readJson('reminders.json', []),
    readJson('notes.json', []),
    readJson('proactive-state.json', {}),
  ]);

  // Recent user chat snippets from the past 14 days (across chats, skipping ⚡ routine chats)
  const chatCutoff = nowMs - 14 * 86_400_000;
  const chatLines = [];
  for (const meta of (idx.sessions || []).filter((m) => Date.parse(m.updatedAt || 0) > chatCutoff && !String(m.title || '').startsWith('⚡')).slice(0, 14)) {
    const s = await loadSession(meta.id);
    for (const m of s?.messages || []) {
      if (m.role !== 'user' || m.routine || m.toolImage || m.cancelled || Date.parse(m.ts || 0) <= chatCutoff) continue;
      const txt = String(m.content || '').replace(/\s+/g, ' ').trim();
      if (txt.length > 4) chatLines.push(`- [${String(m.ts || '').slice(0, 10)}] ${txt.slice(0, 260)}`);
    }
  }

  // Recent emails from the past 30 days (including READ emails — purchases, receipts, bookings, subscriptions)
  const mailCutoff = nowMs - 30 * 86_400_000;
  const recentEmails = (emailStore.items || [])
    .filter((e) => !e.dismissed && Date.parse(e.date || e.receivedAt || 0) >= mailCutoff)
    .sort((a, b) => Date.parse(b.date || b.receivedAt || 0) - Date.parse(a.date || a.receivedAt || 0));
  const purchaseEmails = recentEmails.filter((e) => PURCHASE_RE.test(`${e.subject || ''} ${e.from || ''}`)).slice(0, 20);
  const purchaseIds = new Set(purchaseEmails.map((e) => e.id));
  const otherEmails = recentEmails.filter((e) => !purchaseIds.has(e.id)).slice(0, 15);
  const fmtMail = (e) => `- [${String(e.date || e.receivedAt || '').slice(0, 10)}] (id:${e.id}) ${String(e.from || '').slice(0, 60)}: "${String(e.subject || '').slice(0, 120)}"`;

  // Calendar: past 30 days (patterns) + next 45 days (upcoming free windows / holidays / trips)
  const pastCutoff = nowMs - 30 * 86_400_000;
  const futureCutoff = nowMs + 45 * 86_400_000;
  const pastEvents = allEvents.filter((e) => { const t = Date.parse(e.startAt || 0); return t >= pastCutoff && t < nowMs; }).slice(-25);
  const upcomingEvents = allEvents.filter((e) => { const t = Date.parse(e.startAt || 0); return t >= nowMs && t <= futureCutoff; }).slice(0, 25);
  const fmtEv = (e) => `- ${new Date(e.startAt).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}: ${e.title}${e.location ? ` @ ${e.location}` : ''}`;

  const openTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => t.status !== 'done').slice(0, 15);
  const openReminders = (Array.isArray(reminders) ? reminders : []).filter((r) => !r.done).slice(0, 10);
  const recentNotes = (Array.isArray(notes) ? notes : []).slice(-10);
  const recentHistory = (state.history || []).slice(-20);
  const recentSaid = (Array.isArray(proactiveState.recentSaid) ? proactiveState.recentSaid : []).slice(-10);

  return [
    `Current local time: ${new Date().toString()}`,
    `User location: ${CONFIG.userLocation || '(unknown)'}`,
    `Core memory:\n${(Array.isArray(memory) ? memory : []).slice(-40).map((m) => `- ${m.fact}`).join('\n') || '(none)'}`,
    `Topic memory docs (open with recall_memory if relevant):\n${docs.map((d) => `- [[${d.name}]] (${d.title}): ${d.description || '(no description)'}`).join('\n') || '(none)'}`,
    `Recent user chat snippets (last 14d):\n${chatLines.slice(-45).join('\n') || '(none)'}`,
    `Recent purchase / order / billing / travel emails (last 30d, use read_email to inspect details):\n${purchaseEmails.map(fmtMail).join('\n') || '(none)'}`,
    `Other recent emails (last 30d):\n${otherEmails.map(fmtMail).join('\n') || '(none)'}`,
    `Past 30 days calendar (for spotting rhythm/pattern shifts):\n${pastEvents.map(fmtEv).join('\n') || '(none)'}`,
    `Upcoming 45 days calendar (for spotting free stretches / holidays / conflicts):\n${upcomingEvents.map(fmtEv).join('\n') || '(none)'}`,
    `Open tasks: ${openTasks.map((t) => t.title).join('; ') || '(none)'}`,
    `Pending reminders: ${openReminders.map((r) => `${r.text} (${r.dueAt})`).join('; ') || '(none)'}`,
    `Notes: ${recentNotes.map((n) => n.title || String(n.content || '').slice(0, 60)).join('; ') || '(none)'}`,
    `Already shared or rejected insights (DO NOT repeat):\n${recentHistory.map((h) => `- [${h.status}] ${h.title}${h.reason ? ` (${h.reason})` : ''}`).join('\n') || '(none)'}`,
    `Already mentioned in proactive messages recently (DO NOT repeat):\n${recentSaid.map((r) => `- ${r.text}`).join('\n') || '(none)'}`,
  ].join('\n\n');
}

// ---------- 1. reflect (read-only tool-using pass) ----------
const REFLECT_PROMPT = `[Idle Proactive Reflection — Private Thinking Mode]
Nobody is talking to you right now. You have quiet spare time to think across the user's memory, topic docs, recent chats, recent emails (including read purchase/order/billing emails), and past+upcoming calendar — like a remarkably observant, thoughtful human assistant.

Look for AT MOST ONE genuinely high-signal, unobvious, thoughtful realization that the user did NOT explicitly ask you to track, such as:
1. "By the way" recall: something they casually wished for, mentioned wanting to try, or care about (in memory, topic docs, or past chats) that connects to something timely right now (an upcoming free stretch/long weekend, a new release, an event, a meaningful price drop).
2. Post-purchase care: a recent order/receipt/purchase email where checking right now reveals something genuinely useful — e.g., a significant verified price drop (possible price match), a recall or known defect/firmware update, or a return/warranty window about to expire.
3. Life/pattern insight: a real, concrete pattern shift across their calendar, emails, or tasks that opens a helpful suggestion tied to something they actually care about (not generic productivity advice).

STRICT RULES:
- VERIFY BEFORE CLAIMING. Use your read-only tools (read_email, recall_memory, web_search, web_fetch) to check exact prices, return policies, dates, specs, or details. Never guess or fabricate numbers, deals, or deadlines.
- Do NOT restate normal unread email alerts, imminent calendar reminders, daily weather/briefings, or things already mentioned.
- VOICE: Write with a calm, understated, slightly curious distance — like a small intelligent creature living on the user's computer, never a chipper customer-service bot (think: "Oh, that GPU you were looking at yesterday dropped in price." / "あ、昨日見てたGPU、安くなってるよ。"). No forced cheerfulness, no exclamation spam, no "Hope this helps!".
- Most idle reflections SHOULD find NOTHING worth interrupting the user for. Returning {"found": false, "reason": "..."} is the normal, good outcome! Only return found=true when you genuinely discovered something concrete and verified that would make the user think "Oh nice, I'm really glad Pond noticed that."

Your FINAL response MUST be ONLY a JSON object:
- If nothing clears the bar:
  {"found": false, "reason": "<brief internal note>"}
- If you found ONE concrete, verified, thoughtful insight:
  {"found": true, "category": "recall"|"purchase"|"pattern"|"other", "topicKey": "short-unique-key", "title": "short warm title", "message": "crisp, warm, concrete message (2-4 sentences, include exact facts/numbers/links you verified)", "evidence": "exact source/search result/email/date that verified this"}`;

// ---------- 2. strict skeptical judge ----------
const INSIGHT_JUDGE_SYSTEM = `You are a ruthless, skeptical notification gatekeeper for a personal AI assistant.
The assistant just ran an idle reflection and wants to send a proactive notification to the user's phone.
Your job is to protect the user's attention. Silence is a SUCCESS. Only let genuinely remarkable, thoughtful, verified insights through.

Return "notify" ONLY if ALL of these are true:
1. Truly thoughtful & unobvious — the user would genuinely smile or feel glad the AI noticed (e.g. a real verified price drop on something they recently bought, a return deadline coming up, a specific timely match for something they casually wished for, or a concrete pattern insight).
2. Concrete & verified — backed by specific evidence (actual email/order/date, verified price/news/URL from search, concrete calendar dates), NOT vague speculation ("might be cheaper", "maybe check out…", "you could consider…").
3. Not redundant — NOT a routine briefing, weather report, generic reminder, status recap, or restatement of something already alerted or previously rejected.
4. Respectful & helpful — not pushy, creepy, or nagging.

Return "silent" for everything else — mediocre ideas, weak connections, unverified claims, generic tips, or anything borderline. When in doubt, return "silent".
Return JSON only: {"verdict": "notify"|"silent", "reason": "<one concise sentence>"}`;

async function judgeInsight(candidate, state, recentSaid = [], signal = null) {
  const user = [
    `Proposed proactive message:`,
    `- Category: ${candidate.category}`,
    `- Title: ${candidate.title}`,
    `- Message:\n${candidate.message}`,
    `- Claimed evidence: ${candidate.evidence}`,
    `\nRecent proactive messages already sent (last 24h):\n${recentSaid.map((r) => `- ${r.text}`).join('\n') || '(none)'}`,
    `\nPreviously delivered or rejected insights:\n${(state.history || []).slice(-15).map((h) => `- [${h.status}] ${h.title}${h.reason ? ` (${h.reason})` : ''}`).join('\n') || '(none)'}`,
  ].join('\n');
  const res = await completeJson({
    system: `${INSIGHT_JUDGE_SYSTEM}${jsonLangNote()}`,
    user,
    maxTokens: 400,
    temperature: 0,
    fast: true,
    timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000,
    source: 'insight',
    signal,
  }).catch(() => null);
  return parseInsightVerdict(res);
}

// ---------- 3. deliver during daytime idle ----------
async function deliverInsight(item) {
  const text = `**${item.title}**\n\n${item.message}`;
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Insight' });
  broadcast({ type: 'proactive', text, tag: 'Insight', sessionId: session?.id });
  await pushNotification({
    title: item.title,
    body: item.message.replace(/[#*_`]/g, '').slice(0, 240),
    urgency: 'normal',
    category: 'proactive',
    sessionId: session?.id,
    tag: `insight-${item.id}`,
    silent: isInQuietHours(),
  });
  const at = now();
  await save((s) => ({
    ...s,
    lastDeliveredAt: at,
    pending: (s.pending || []).filter((p) => p.id !== item.id),
    history: [...(s.history || []), { id: item.id, topicKey: item.topicKey, title: item.title, category: item.category, status: 'delivered', at }].slice(-80),
  }));
  // Record in proactive-state recentSaid so proactiveTick won't repeat the same topic
  await updateJson('proactive-state.json', {}, (s) => {
    const recent = (Array.isArray(s.recentSaid) ? s.recentSaid : []).filter((r) => Date.now() - r.at < 24 * 3_600_000);
    return { ...s, recentSaid: [...recent, { at: Date.now(), text: `${item.title}: ${item.message}`.replace(/\s+/g, ' ').slice(0, 220) }].slice(-12) };
  }).catch(() => {});
  await logActivity({ kind: 'proactive', title: `Proactive insight delivered: ${item.title}`, detail: item.message.slice(0, 300) });
}

// ---------- main idle loop (called periodically from proactive.js) ----------
export async function insightTick() {
  if (thinking || isBackgroundSuspended() || !isIdleNow() || !(await insightsOn())) return { skipped: true };
  thinking = true;
  const abort = new AbortController();
  insightAbort = abort;
  const watch = setInterval(() => {
    if (getRunningSessionIds().length > 0 || getRunningJobIds().length > 0) abort.abort();
  }, 1000);
  try {
    const profile = await resolveProfile();
    if (abort.signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    if (await gpuBusy(profile.baseUrl)) return { skipped: true, reason: 'gpu_busy' };
    if (abort.signal.aborted || !isIdleNow()) return { skipped: true, reason: 'interrupted' };
    let state = await getInsightsState();

    // 1. Deliver any judge-approved insights whose randomized daytime slot has arrived
    if (!isInQuietHours()) {
      const due = pickDueInsights(state);
      if (due.length) {
        const delivered = [];
        for (const item of due) {
          if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };
          await deliverInsight(item);
          delivered.push(item.id);
        }
        return { delivered };
      }
    }

    // 2. Periodically run a quiet idle reflection (not if an insight is already waiting for daytime delivery)
    if (state.pending.length > 0) return { waiting: state.pending.length };
    if (hoursSince(state.lastThinkAt) < THINK_EVERY_H) return { skipped: true, reason: 'cooldown' };

    await save((s) => ({ ...s, lastThinkAt: now() }));
    const context = await buildReflectionContext(state);
    if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };

    const exclude = getAllTools().map((t) => t.function.name).filter((n) => !READ_ONLY_TOOLS.has(n));
    const [sys, live] = await Promise.all([buildSystemPrompt(), buildLiveContext()]);
    if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };
    const res = await runAgentTurn({
      systemPrompt: sys,
      userPrompt: `${live}\n\n${REFLECT_PROMPT}${jsonLangNote()}\n\n${context}`,
      maxRounds: THINK_ROUNDS,
      source: 'insight',
      temperature: 0.35,
      excludeTools: exclude,
      signal: abort.signal,
    });
    if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };

    const candidate = parseReflection(res?.content || '');
    if (!candidate) return { silent: true, reason: 'nothing_found' };
    if (isDuplicateInsight(candidate, state)) return { silent: true, reason: 'duplicate' };

    // 3. Strict skeptical judge — fail-closed (anything other than explicit "notify" stays completely silent)
    const proactiveState = await readJson('proactive-state.json', {});
    const recentSaid = Array.isArray(proactiveState.recentSaid) ? proactiveState.recentSaid : [];
    const verdict = await judgeInsight(candidate, state, recentSaid, abort.signal);
    if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };
    if (!verdict || verdict.verdict !== 'notify') {
      const reason = verdict?.reason || 'Judge did not approve (fail-closed silence)';
      await save((s) => ({
        ...s,
        history: [...(s.history || []), { id: uid(), topicKey: candidate.topicKey, title: candidate.title, category: candidate.category, status: 'rejected', reason, at: now() }].slice(-80),
      }));
      await logActivity({ kind: 'proactive', title: `Proactive insight suppressed: ${candidate.title}`, detail: reason });
      return { silent: true, reason: 'judge_rejected' };
    }

    // 4. Approved: schedule for a randomized daytime idle slot (never ping at night/early morning)
    const item = {
      id: uid(),
      ...candidate,
      judgeReason: verdict.reason,
      deliverAfter: nextProposalTime(),
      createdAt: now(),
    };
    await save((s) => ({ ...s, pending: [...(s.pending || []), item] }));
    await logActivity({ kind: 'proactive', title: `Proactive insight queued: ${item.title}`, detail: `Scheduled after ${item.deliverAfter} — ${verdict.reason}` });
    return { queued: item.id };
  } catch (err) {
    if (abort.signal.aborted) return { skipped: true, reason: 'interrupted' };
    console.error('insight tick:', err?.message || err);
    return { error: String(err?.message || err) };
  } finally {
    clearInterval(watch);
    insightAbort = null;
    thinking = false;
  }
}
