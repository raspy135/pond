// Nightly "dream": Pond re-reads the day's chats and reorganizes its long-term memory while you sleep.
//
//   1. Extract  — for each chat that changed since the last dream, pull out what's worth keeping (user-stated
//                 facts only), one small model call per chat.
//   2. Sort     — one call that looks only for docs that belong together and facts that contradict each other. Docs are
//                 joined by code, text untouched, so nothing gets lost in a rewrite; the contradictions go to step 3.
//   3. Consolidate — one call that sees the core list, the topic docs and the new facts, and returns a new
//                 short core plus new/changed docs: duplicates merged, conflicts resolved toward the newer fact,
//                 detail moved out of the core into docs that link to each other with [[name]].
//   4. Commit   — the old memory is backed up first (data/memory/.dreams/<time>/); "Undo last dream" restores it.
//
// Runs once a night in a window starting at CONFIG.memory.dreamHour (default 2 am, local time), and on demand.
import path from 'node:path';
import { mkdir, readdir, readFile, rm, copyFile } from 'node:fs/promises';
import { CONFIG, isBackgroundSuspended } from './config.js';
import { DATA, uid, readJson, writeJson, updateJson, loadSessionsIndex, loadSession, logActivity } from './storage.js';
import { completeText, parseJsonReply, isServerDown } from './llm.js';
import { resolveProfile } from './llm-config.js';
import {
  listMemoryDocs, readMemoryDoc, writeMemoryDoc, deleteMemoryDoc, memoryDocsDir, slugifyDoc, MAX_DOC_CHARS,
} from './memory-docs.js';
import { listSkills } from './skills.js';
import { broadcast } from './notifications.js';

const STATE_FILE = 'dream-state.json';
const CORE_MAX = 30;          // hard cap on the always-loaded list
const CORE_TARGET = 23;       // what a dream leaves, so facts saved during the day have room before the cap
const CORE_TIDY_AT = CORE_TARGET; // a core bigger than this gets tidied even on a night with nothing new
const OVERFLOW_DOC = 'more-facts'; // core facts past the target that the model didn't move anywhere go here, never lost
const MAX_CHATS = 12;         // chats read per dream (most recently active first)
const CHAT_CHARS = 12_000;    // transcript budget per chat (most recent part)
const KEEP_BACKUPS = 10;
const WINDOW_HOURS = 4;       // the dream may start any time in [dreamHour, dreamHour + 4h)
const MAX_TRIES_PER_NIGHT = 8;
const RETRY_GAP_MS = 30 * 60_000; // a model server that's down at 2:00 often isn't at 2:30 — spread tries over the window
const FIRST_LOOKBACK_DAYS = 7;   // the very first dream reads the last week of chats
const CATCH_UP_DAYS = 14;        // see sinceForChats
const MAX_READ_TRIES = 3;        // a chat the model can't read is left alone after this many dreams

let running = null;

const dreamsDir = () => path.join(memoryDocsDir(), '.dreams');
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export async function getDreamStatus() {
  const st = await readJson(STATE_FILE, {});
  return {
    enabled: CONFIG.memory?.dream !== false,
    hour: Number(CONFIG.memory?.dreamHour ?? 2),
    running: Boolean(running),
    lastRun: st.lastRun || null,
    canUndo: Boolean(st.lastChange?.backup && !st.lastChange?.undone),
  };
}

// ---------- 1. what happened since the last dream ----------
// A chat that could not be read stays on the list (state.unread: [{ id, since, tries }]) until a later dream reads it.
// Dreams before this list existed dropped such chats without a word. If the last one looks like that (it read chats and
// found nothing), the recent chats are read again, once.
function sinceForChats(st, sinceMs) {
  const lost = !st.unread && st.lastDreamAt && st.lastRun?.stats?.chats > 0 && !st.lastRun.stats.facts;
  return lost ? Math.min(sinceMs, Date.now() - CATCH_UP_DAYS * 86_400_000) : sinceMs;
}

async function gatherChats(sinceMs, unread = []) {
  const waiting = new Map(unread.map((u) => [u.id, u]));
  const from = (m) => Math.min(sinceMs, Date.parse(waiting.get(m.id)?.since || '') || sinceMs);
  const idx = await loadSessionsIndex();
  const metas = (idx.sessions || [])
    .filter((m) => Date.parse(m.updatedAt || 0) > from(m) && !String(m.title || '').startsWith('⚡')) // routine chats: output, not you
    .sort((a, b) => waiting.has(b.id) - waiting.has(a.id)); // the ones left over from last time first
  const chats = [], later = [];
  for (const meta of metas) {
    const since = from(meta), tries = waiting.get(meta.id)?.tries || 0;
    if (chats.length >= MAX_CHATS) { later.push({ id: meta.id, since: new Date(since).toISOString(), tries }); continue; }
    const s = await loadSession(meta.id);
    if (!s?.messages) continue;
    const msgs = s.messages.filter((m) => !m.cancelled && !m.toolImage && Date.parse(m.ts || 0) > since);
    if (!msgs.some((m) => m.role === 'user' && String(m.content || '').trim())) continue;
    const lines = [];
    for (const m of msgs) {
      const text = String(m.content || '').replace(/\s+\n/g, '\n').trim();
      if (!text) continue;
      if (m.role === 'user') lines.push(`user: ${text.slice(0, 1500)}`);
      else if (m.role === 'assistant') lines.push(`pond${m.proactive ? ' (check-in)' : ''}: ${text.slice(0, 700)}`);
    }
    let transcript = lines.join('\n');
    if (transcript.length > CHAT_CHARS) transcript = `…\n${transcript.slice(-CHAT_CHARS)}`;
    chats.push({ since, tries, id: s.id, title: s.title || 'Chat', date: localDay(new Date(Date.parse(meta.updatedAt) || Date.now())), transcript });
  }
  return { chats, later };
}

const FACT_KINDS = ['profile', 'preference', 'person', 'project', 'plan', 'temporary'];

const EXTRACT_SYSTEM = `You read a conversation between a user and their personal assistant, Pond, and pick out what is worth remembering about the user long-term: what would still be true and useful a month from now, in a conversation about something else.

Keep:
- who they are, their work and what they build; the people in their life and how they relate
- ongoing projects: what they are, decisions made, constraints, slow-changing status
- stable preferences: how they like things done and how Pond should behave. When the user corrects Pond, keep the correction.
- deletions, reversals, or corrections: when the user cancels a routine or plan, stops a project, changes a preference, or says an earlier memory was wrong
- places, routines, and dated commitments that are not already on their calendar

Do NOT keep:
- what Pond read rather than what the user said: emails, calendar entries, web pages, files, search results. Those can be looked up again. Keep it only when the user said something about it ("promo mail from X is never urgent", "I won't join that").
- routine run outputs, daily snapshots (prices, download/like counts, leaderboard/search dumps), resolved debugging/fix changelogs, or procedural details that already live in a skill or script (keep only the durable decision or non-obvious rule)
- Pond's suggestions, research or plans, unless the user clearly adopted them; then keep the decision, not the details
- one-off tasks finished in the chat, today's errands, the state of a draft or a file ("the banner is done", "fixed the bug"), small talk
- guesses. A question is not a fact about the user: asking about a word, a phrase, a person or a product does not mean they are learning it, know them or own it. When unsure what the user meant, leave it out.
- passwords, card or account numbers, government IDs

Write each fact as one self-contained sentence in the language the user used. Never write "today", "now" or "this week": the chat's date is given, so write the date when timing matters.
"kind" is one of: profile (identity, work, skills), preference, person, project, plan (a commitment or intention with a date), temporary (useful for days, not months: a pending decision, an open question).
Most chats have 0-3 facts worth keeping; many have none.
Reply with ONLY JSON: {"facts":[{"fact":"...","topic":"short topic, e.g. a project or person name","kind":"..."}]}, or {"facts":[]}.`;

async function extractFacts(chat) {
  const raw = await completeText({
    system: EXTRACT_SYSTEM,
    user: `Chat "${chat.title}" (${chat.date}):\n${chat.transcript}`,
    maxTokens: 8000, // a cap, not a target: a model that thinks first spends most of it before the JSON
    temperature: 0.2,
    fast: true,
    timeoutMs: (CONFIG.timeouts?.backgroundSec || 600) * 1000,
    source: 'dream',
  });
  const parsed = parseJsonReply(raw);
  if (!Array.isArray(parsed?.facts)) throw new Error(raw ? 'the reply was not the JSON asked for' : 'the reply was empty'); // not the same as "nothing worth keeping"
  const facts = parsed.facts;
  return facts
    .map((f) => (typeof f === 'string' ? { fact: f, topic: '', kind: '' } : { fact: String(f?.fact || ''), topic: String(f?.topic || ''), kind: String(f?.kind || '') }))
    .map((f) => ({
      fact: f.fact.replace(/\s+/g, ' ').trim().slice(0, 400),
      topic: f.topic.trim().slice(0, 60),
      kind: FACT_KINDS.includes(f.kind.trim().toLowerCase()) ? f.kind.trim().toLowerCase() : '',
      date: chat.date,
    }))
    .filter((f) => f.fact.length > 3)
    .slice(0, 30);
}

// ---------- 2. sort: what belongs together, what contradicts ----------
const SORT_MIN_DOCS = 4;
const GROUP_MAX_CHARS = 8000; // a joined doc is opened as a whole, so it must stay readable

const SORT_SYSTEM = `You look over the long-term memory of a personal assistant: short CORE facts and topic DOCS. You do not rewrite anything. You only report two things.

1. "groups": docs that should be one doc.
- Join docs about the same person, pet, project, place, job or activity, and small docs that are parts of one area of life (e.g. the members of one family and what concerns them; an app, its design and its release; several hobbies with two or three facts each).
- Someone looking for a fact should have one obvious doc to open. Two docs where you would hesitate which one holds it belong together. A doc with only a few facts should join its nearest neighbour.
- Do not join docs that only share a word, or two big docs that each stand on their own. Keep different projects apart.
- Each doc may appear in one group only. "into" is the slug for the joined doc: reuse the best existing one, or make a new general one (lowercase-hyphen).

2. "conflicts": facts that cannot both be true, anywhere in core and docs, also between a doc and the core.
- Same thing, different value: dates, numbers, days of the week, names, places, versions, tools, rules for how the assistant should behave.
- Facts that can both be true are not a conflict: a left and a right knee, two pets, a plan and its result, an old value that is marked as old, one line that already says it is unconfirmed.
- "keep": the fact that should stay, copied exactly, ONLY if the memory itself shows which one is right: a later date, words like "switched", "moved", "stopped", or other facts that support it. If nothing shows it, "keep" is "". Never guess.

Reply with ONLY JSON:
{"groups":[{"into":"slug","title":"Title","description":"one line: what is inside, with names","from":["slug","slug"]}],
 "conflicts":[{"facts":["fact as written","other fact as written"],"where":["core or doc slug","core or doc slug"],"keep":"","why":"a few words"}]}
Use empty lists when there is nothing. Write titles and descriptions in the language of the docs.`;

async function sortMemory({ core, docs, budget }) {
  let left = budget;
  const blocks = docs.map((d) => {
    const fits = d.content.length < left;
    if (fits) left -= d.content.length;
    return `### ${d.name} — ${d.title}\n> ${d.description}\n${fits ? d.content : '(content not shown)'}`;
  });
  const coreLines = core.map((m) => `- ${m.fact}${Date.parse(m.createdAt || 0) ? `   (added ${localDay(new Date(m.createdAt))})` : ''}`);
  const ask = async () => parseJsonReply(await completeText({
    system: SORT_SYSTEM,
    user: `Today: ${localDay()}\n\nCORE (${core.length}):\n${coreLines.join('\n') || '(empty)'}\n\nDOCS (${docs.length}):\n${blocks.join('\n\n')}`,
    maxTokens: 16_000,
    temperature: 0.1,
    fast: false,
    timeoutMs: (CONFIG.timeouts?.agentStepSec || 3600) * 1000,
    source: 'dream',
  }));
  const plan = (await ask()) || (await ask()); // a slip in the JSON is rare and rarely repeats
  if (!plan) throw new Error('the reply was not the JSON asked for');
  return plan;
}

// Join each group into one doc: the texts one after the other under their titles. Returns the new doc list and what moved.
export function joinDocs(docs, groups) {
  const byName = new Map(docs.map((d) => [d.name, d])), moved = new Map(), joined = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    const into = slugifyDoc(g?.into);
    const from = [...new Set((Array.isArray(g?.from) ? g.from : []).map(slugifyDoc).concat(byName.has(into) ? into : []))]
      .filter((n) => byName.has(n) && !moved.has(n));
    if (!into || from.length < 2 || joined.some((d) => d.name === into) || (byName.has(into) && !from.includes(into))) continue;
    const parts = from.sort((a, b) => (b === into) - (a === into)).map((n) => byName.get(n));
    const content = parts.map((d) => `## ${d.title}\n${d.content}`).join('\n\n');
    if (content.length > GROUP_MAX_CHARS) continue;
    const description = String(g.description || parts.map((d) => d.description).join(' / ')).replace(/\s+/g, ' ').trim().slice(0, 240);
    for (const n of from) moved.set(n, into);
    joined.push({ name: into, title: String(g.title || byName.get(into)?.title || into).trim().slice(0, 100), description, content });
  }
  const relink = (text) => String(text || '').replace(/\[\[([^\]|]+)\]\]/g, (all, n) => (moved.has(slugifyDoc(n)) ? `[[${moved.get(slugifyDoc(n))}]]` : all));
  const next = [...docs.filter((d) => !moved.has(d.name)), ...joined].map((d) => ({ ...d, content: relink(d.content) }));
  return { docs: next, joined: joined.map((d) => d.name), gone: [...moved.keys()].filter((n) => !joined.some((d) => d.name === n)), relink };
}

function formatConflicts(list) {
  return (Array.isArray(list) ? list : []).slice(0, 30).map((c) => {
    const facts = (Array.isArray(c?.facts) ? c.facts : []).map((f) => String(f || '').replace(/\s+/g, ' ').trim().slice(0, 300)).filter(Boolean);
    if (facts.length < 2) return '';
    const keep = String(c.keep || '').replace(/\s+/g, ' ').trim().slice(0, 300), where = Array.isArray(c.where) ? c.where : [];
    return `- ${facts.map((f, i) => `"${f}"${where[i] ? ` (${where[i]})` : ''}`).join(' vs ')} → ${keep ? `keep "${keep}"${c.why ? ` (${String(c.why).slice(0, 160)})` : ''}` : 'nothing shows which is right: keep as unconfirmed'}`;
  }).filter(Boolean);
}

// ---------- 3. consolidate ----------
const consolidateSystem = () => `You maintain the long-term memory of Pond, a personal assistant, during its nightly "dream".
Memory has two layers:
1. CORE: at most ${CORE_TARGET} short facts loaded into every chat (Pond adds facts during the day on top, up to ${CORE_MAX}). Who the user is, how they want Pond to behave, the people and projects that come up all the time, and what they are focused on now. When the core has more than ${CORE_TARGET}, move the facts least needed in every chat into docs until it fits.
2. DOCS: one Markdown document per topic (a person, a project, a place, an interest, preferences for one area...). Each has a name (lowercase-hyphen slug), a title, a one-line description and content. The description is shown in an index every chat sees, so it must say what is inside (names, projects, places). Docs hold the details; link related docs with [[name]].

Each core fact shows the date it was added, and "saved in chat" when Pond saved it during a conversation. Each new fact shows its kind, topic and the date of its chat. Today's date and CURRENT POND STATE (active routines and skills) are in the input.

Tonight, fold the NEW facts into memory AND actively audit ALL existing core facts and docs for anything outdated, contradictory, or not worth keeping.

Core is precious: it is read in every chat.
- A fact belongs in CORE only if it would matter in most chats a month from now. Everything else goes into a doc.
- Keep each core fact short (one sentence, under 200 characters). Detail lives in the doc; core keeps the gist and points at it, e.g. "Building Pond, a self-hosted AI assistant (see [[pond]])".
- Don't say the same thing in core and in a doc; core points, the doc explains.
- Content Pond read rather than the user said (emails, alerts, accounts that send mail, calendar entries) does not belong in core.
- Appointments and other dated one-off plans never go in core: they belong in a doc until their date passes.

Prune outdated and low-value memory (in BOTH core and docs):
- "temporary" facts never go into core. Drop them once they are more than 14 days old.
- Drop plans and appointments whose date has passed, unless they recur.
- Drop outdated status, superseded baselines, and resolved TODOs/blockers ("the banner is finished", "working on X this week", old price tables, open issues that a newer fact solved, old file paths that were replaced).
- Drop things not worth remembering long-term, even if previously saved in chat: routine run logs, volatile snapshots (prices, download/like counts, search/news/email dumps), one-off completed tasks, temporary test artifacts, step-by-step fix changelogs (keep only durable gotchas or rules that prevent future mistakes), and full procedures that already live in a skill or script (keep only the pointer and non-obvious user rules).
- Do not drop genuinely durable user facts (identity, people, ongoing projects, standing preferences/rules) unless contradicted or superseded — move them into a doc if they don't fit in core. Never invent facts.

Audit for contradictions and false claims:
- Check across core facts, doc bodies, doc descriptions, AND CURRENT POND STATE.
- If memory claims a routine or skill is active/scheduled that is NOT in CURRENT POND STATE, remove or update that claim (keep a "do not recreate deleted routine X" note only when the user explicitly asked for that rule).
- Merge duplicates across core and docs. When facts conflict, keep the newer or better-verified one; note the old value only if history matters ("lives in X (moved from Y)").
- CONTRADICTIONS FOUND in the input lists pairs found beforehand. Settle every one of them, in every place it appears, and look for more.
- When the memory shows which fact is right (a later date, "switched to", "moved"), keep that one and remove the other.
- When nothing shows it, do not pick one: a wrong guess is worse than a question. Merge them into a single line in the doc that says both and that it is unconfirmed, e.g. "Born in 2021 (also noted as 2020; unconfirmed, ask when it comes up)", and remove the other line. When a new fact or something the user said settles an unconfirmed line, write the right value and drop the note. For a rule about how Pond should behave, the one added later counts.
- Look for claims that cannot both be true, or that look like a misreading of the user (e.g. "is a native speaker of X" next to "is learning X"). Keep the better-supported one, drop the other, and say so in the summary.
- "saved in chat" facts: reword, merge, move into a doc, or drop them freely when they are duplicate, outdated, superseded, contradicted, or not worth remembering long-term as above.
- After your edits, remove any empty headings left in rewritten docs, delete docs that have nothing durable left via "delete", and update every changed doc's description so it matches its remaining content (never advertise deleted topics or routines).

Docs:
- Group related facts into one doc rather than many tiny ones; a doc needs at least a few facts or a clear future use. Put new facts into an existing doc whenever one fits.
- JUST JOINED in the input lists docs that were put together from several a moment ago. Rewrite each as one clean doc: say each thing once, sort facts under a few short headings where it helps, keep every distinct lasting fact.
- When you write a new fact that can change (job, habit, place, version, plan), add the month you learned it, e.g. "(2026-12)", so a later contradiction can be settled.
- "content" is the body only. Don't start it with the title as a heading: the title is stored separately.
- Keep each fact in the language it was written in.
- Never store passwords, card or account numbers, or government IDs.

Reply with ONLY one JSON object:
{
  "core": ["fact", "..."],
  "docs": [{"name": "slug", "title": "Title", "description": "what is inside", "content": "full Markdown body"}],
  "append": [{"name": "slug", "lines": ["- fact"]}],
  "delete": ["slug"],
  "summary": "at most two short sentences (under 300 characters): what changed, and anything you dropped as stale, contradictory, or low-value"
}
"core" is the complete new core list. "docs" lists ONLY docs you create or change, each with its full content — omit unchanged docs. Docs marked (content not shown) must not be rewritten: add to them with "append". "delete" removes docs whose facts you merged elsewhere or pruned away.`;

function buildConsolidateInput({ core, docsFull, docsBrief, newFacts, sinceMs, pondState, joined = [], conflicts = [] }) {
  const coreLines = core.map((m) => {
    const t = Date.parse(m.createdAt || 0);
    const tags = [t ? `added ${localDay(new Date(t))}` : '', m.source !== 'dream' ? 'saved in chat' : '', t > sinceMs ? 'new' : ''].filter(Boolean);
    return `- ${m.fact}${tags.length ? `   (${tags.join(', ')})` : ''}`;
  });
  const docBlocks = [
    ...docsFull.map((d) => `### ${d.name} — ${d.title}\n> ${d.description}\n${d.content || '(empty)'}`),
    ...docsBrief.map((d) => `### ${d.name} — ${d.title}\n> ${d.description}\n(content not shown — use "append" to add to it)`),
  ];
  const facts = newFacts.map((f) => `- [${[f.kind || 'fact', f.topic, f.date].filter(Boolean).join(' · ')}] ${f.fact}`);
  const sections = [
    `Today: ${localDay()} (${new Date().toDateString()})`,
  ];
  if (pondState) sections.push(`CURRENT POND STATE (ground truth for routines and skills):\n${pondState}`);
  sections.push(
    `CURRENT CORE (${core.length}):\n${coreLines.join('\n') || '(empty)'}`,
    `CURRENT DOCS (${docBlocks.length}):\n${docBlocks.join('\n\n') || '(none yet)'}`,
    `NEW FACTS from chats since the last dream (${facts.length}):\n${facts.join('\n') || '(none — audit and tidy existing memory)'}`,
  );
  if (joined.length) sections.push(`JUST JOINED (rewrite each as one clean doc): ${joined.join(', ')}`);
  if (conflicts.length) sections.push(`CONTRADICTIONS FOUND (${conflicts.length}):\n${conflicts.join('\n')}`);
  return sections.join('\n\n');
}

async function gatherPondState() {
  const [jobs, skills] = await Promise.all([
    readJson('jobs.json', []).catch(() => []),
    listSkills().catch(() => []),
  ]);
  const routines = (Array.isArray(jobs) ? jobs : []).map((j) => {
    const sched = j.cron ? `cron ${j.cron}` : (j.intervalMin ? `every ${j.intervalMin}m` : 'unscheduled');
    const flags = [sched, j.enabled === false ? 'disabled' : '', j.notify === false ? 'silent' : 'notify'].filter(Boolean).join(', ');
    return `${j.name} (${flags})`;
  });
  const skillNames = (Array.isArray(skills) ? skills : []).map((s) => s.name).filter(Boolean);
  return [
    `- Active routines: ${routines.length ? routines.join('; ') : '(none)'}`,
    `- Installed skills: ${skillNames.length ? skillNames.join(', ') : '(none)'}`,
  ].join('\n');
}

// Shorten at the last sentence end (or space) before the limit, so a long summary doesn't stop mid-word.
function clipText(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。'));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.5 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function validatePlan(plan, { core, docNames, hidden }) {
  if (!plan || typeof plan !== 'object') throw new Error('the model did not return a memory plan');
  const allCore = [...new Set((Array.isArray(plan.core) ? plan.core : [])
    .map((f) => String(typeof f === 'string' ? f : f?.fact || '').replace(/\s+/g, ' ').trim())
    .filter((f) => f.length > 2)
    .map((f) => f.slice(0, 400)))];
  // Over the target: the last ones move to a doc instead of being cut off.
  const newCore = allCore.slice(0, CORE_TARGET);
  const overflow = allCore.slice(CORE_TARGET);
  const docs = (Array.isArray(plan.docs) ? plan.docs : [])
    .map((d) => ({
      name: slugifyDoc(d?.name || d?.title),
      title: String(d?.title || d?.name || '').trim().slice(0, 100),
      description: String(d?.description || '').replace(/\s+/g, ' ').trim().slice(0, 240),
      content: String(d?.content || '').trim().slice(0, MAX_DOC_CHARS),
    }))
    .filter((d) => d.name && d.content);
  const append = (Array.isArray(plan.append) ? plan.append : [])
    .map((a) => ({ name: slugifyDoc(a?.name), lines: (Array.isArray(a?.lines) ? a.lines : [a?.lines]).map((l) => String(l || '').trim()).filter(Boolean) }))
    .filter((a) => a.name && a.lines.length);
  // a doc the model only saw as a one-liner can't be safely rewritten: add its text instead
  for (const d of docs.filter((x) => hidden.has(x.name))) append.push({ name: d.name, lines: d.content.split('\n').filter((l) => l.trim()) });
  const rewrites = docs.filter((d) => !hidden.has(d.name));
  const del = [...new Set((Array.isArray(plan.delete) ? plan.delete : []).map(slugifyDoc))]
    .filter((n) => n && docNames.has(n) && !rewrites.some((d) => d.name === n));

  // Guards against a bad night (truncated output, a confused small model): refuse rather than lose memory.
  if (core.length >= 3 && !newCore.length) throw new Error('the plan had an empty core');
  if (docNames.size >= 4 && del.length > docNames.size / 2) throw new Error(`the plan deleted ${del.length} of ${docNames.size} docs`);
  const before = core.length;
  if (before >= 8 && newCore.length < before / 4 && !rewrites.length) throw new Error('the plan dropped most of the core without moving it into docs');
  return { core: newCore, overflow, docs: rewrites, append, delete: del, summary: clipText(String(plan.summary || '').replace(/\s+/g, ' ').trim(), 500) };
}

// ---------- 4. backup / commit / undo ----------
async function backupMemory() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(dreamsDir(), stamp);
  await mkdir(dir, { recursive: true });
  await writeJson(path.relative(DATA, path.join(dir, 'memory.json')), await readJson('memory.json', []));
  for (const d of await listMemoryDocs()) await copyFile(path.join(memoryDocsDir(), `${d.name}.md`), path.join(dir, `${d.name}.md`));
  // prune old backups
  try {
    const all = (await readdir(dreamsDir())).sort();
    for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) await rm(path.join(dreamsDir(), old), { recursive: true, force: true });
  } catch { /* ignore */ }
  return stamp;
}

async function commitPlan(plan, { startedAt, sorted }) {
  if (sorted) { // the joined docs first, then what the plan changes in them
    for (const d of sorted.docs) if (sorted.joined.includes(d.name) || sorted.relinked.has(d.name)) await writeMemoryDoc(d);
    for (const n of sorted.gone) await deleteMemoryDoc(n);
  }
  for (const d of plan.docs) await writeMemoryDoc(d);
  for (const a of plan.append) {
    const doc = await readMemoryDoc(a.name);
    const base = doc || { title: a.name, description: '', content: '' };
    await writeMemoryDoc({ ...base, name: a.name, content: `${base.content}\n${a.lines.join('\n')}`.trim() });
  }
  for (const n of plan.delete) await deleteMemoryDoc(n);
  if (plan.overflow?.length) {
    const doc = await readMemoryDoc(OVERFLOW_DOC);
    await writeMemoryDoc({
      name: OVERFLOW_DOC,
      title: doc?.title || 'More facts',
      description: doc?.description || 'Facts moved out of the always-loaded core to keep it short; the next dream sorts them into topic docs',
      content: `${doc?.content || ''}\n${plan.overflow.map((f) => `- ${f}`).join('\n')}`.trim(),
    });
  }
  await updateJson('memory.json', [], (mem) => {
    const prev = Array.isArray(mem) ? mem : [];
    const byText = new Map(prev.map((m) => [(sorted ? sorted.relink(m.fact) : String(m.fact)).toLowerCase(), m]));
    const now = new Date().toISOString();
    const next = plan.core.map((fact) => {
      const old = byText.get(fact.toLowerCase());
      return old ? { ...old, fact } : { id: uid(), fact, createdAt: now, source: 'dream' };
    });
    // anything remembered while the dream was running stays
    for (const m of prev) if (Date.parse(m.createdAt || 0) > startedAt && !next.some((x) => x.id === m.id)) next.push(m);
    return next;
  });
}

export async function undoLastDream() {
  if (running) throw new Error('a dream is running — try again when it finishes');
  const st = await readJson(STATE_FILE, {});
  const run = st.lastChange;
  if (!run?.backup || run.undone) throw new Error('there is no dream to undo');
  const dir = path.join(dreamsDir(), run.backup);
  let files;
  try { files = await readdir(dir); } catch { throw new Error('the backup for that dream is gone'); }
  const saved = await readJson(path.relative(DATA, path.join(dir, 'memory.json')), []);
  const current = await readJson('memory.json', []);
  for (const d of await listMemoryDocs()) await deleteMemoryDoc(d.name);
  await mkdir(memoryDocsDir(), { recursive: true });
  for (const f of files) if (f.endsWith('.md')) await copyFile(path.join(dir, f), path.join(memoryDocsDir(), f));
  const runAt = Date.parse(run.at || 0);
  const keepNew = (Array.isArray(current) ? current : []).filter((m) => Date.parse(m.createdAt || 0) > runAt && m.source !== 'dream');
  await writeJson('memory.json', [...saved, ...keepNew.filter((m) => !saved.some((s) => s.id === m.id))]);
  // the chats that dream read count as unread again, so the next dream looks at them
  const undone = { ...run, undone: true };
  await writeJson(STATE_FILE, { ...st, lastDreamAt: run.readSince || run.since || null, unread: run.unreadBefore || [], lastChange: undone, ...(st.lastRun?.at === run.at ? { lastRun: undone } : {}) });
  await logActivity({ kind: 'memory', title: 'Undid last dream', detail: run.summary || '' });
  broadcast({ type: 'memory_updated' });
  return { ok: true };
}

// ---------- run ----------
export function runDream({ reason = 'manual' } = {}) {
  if (running) return running;
  running = (async () => {
    const startedAt = Date.now();
    const st = await readJson(STATE_FILE, {});
    // (Date.parse(0) is a date in the year 2000, not NaN — so test for a missing value explicitly)
    const sinceMs = (st.lastDreamAt && Date.parse(st.lastDreamAt)) || startedAt - FIRST_LOOKBACK_DAYS * 86_400_000;
    broadcast({ type: 'memory_updated', running: true });
    let unread = st.unread || [];
    const readSince = sinceForChats(st, sinceMs);
    const record = async (lastRun) => {
      const full = { ...lastRun, since: new Date(sinceMs).toISOString(), ...(lastRun.backup ? { unreadBefore: st.unread || [], readSince: new Date(readSince).toISOString() } : {}) };
      // lastDreamAt is when it started: what you write while it runs is for the next one.
      // lastChange = the last dream that actually rewrote memory (what "Undo" restores); a quiet night doesn't replace it
      await updateJson(STATE_FILE, {}, (s) => ({ ...s, lastRun: full, ...(full.backup ? { lastChange: full } : {}), ...(full.ok ? { lastDreamAt: new Date(startedAt).toISOString(), unread, ...(full.backup ? (full.stats.sorted || (s.sortTries || 0) >= 2 ? { sortedAt: full.at, sortTries: 0 } : { sortTries: (s.sortTries || 0) + 1 }) : {}) } : {}) }));
      broadcast({ type: 'memory_updated' });
      return lastRun;
    };
    let modelUrl = '';
    try {
      const profile = await resolveProfile();
      modelUrl = profile.baseUrl || '';
      if (!profile.keyConfigured) throw new Error('no model is configured');
      const core = (await readJson('memory.json', [])).filter((m) => m && m.fact);
      const { chats, later } = await gatherChats(readSince, unread);
      const newFacts = [], failed = [];
      for (const chat of chats) {
        try { newFacts.push(...(await extractFacts(chat))); } catch (err) {
          if (isServerDown(err)) throw err; // no model at all: this dream is tried again later tonight
          console.error('dream extract:', err?.message || err);
          failed.push({ id: chat.id, since: new Date(chat.since).toISOString(), tries: chat.tries + 1 });
        }
      }
      unread = [...failed.filter((f) => f.tries < MAX_READ_TRIES), ...later];
      const chatsRead = chats.length - failed.length;
      const newCore = core.filter((m) => m.source !== 'dream' && Date.parse(m.createdAt || 0) > sinceMs);
      let docs = [];
      for (const d of await listMemoryDocs()) { const full = await readMemoryDoc(d.name); if (full) docs.push(full); }
      const hasMemory = core.length > 0 || docs.length > 0;
      if (!newFacts.length && !newCore.length && core.length <= CORE_TIDY_AT && (st.sortedAt || docs.length < SORT_MIN_DOCS) && (reason !== 'manual' || !hasMemory)) {
        const summary = `${!chats.length ? 'No new chats since the last dream.' : chatsRead ? `Read ${chatsRead} chat(s); nothing new worth keeping.` : ''}${failed.length ? ` The model gave no usable answer for ${failed.length} chat(s).` : ''}`.trim();
        return await record({ at: new Date().toISOString(), ok: true, reason, summary, stats: { chats: chatsRead, facts: 0, unread: unread.length }, skipped: true });
      }

      // Docs go in with full content while they fit; past that, as one-liners the model can only append to.
      const budget = Math.min(140_000, Math.floor(profile.contextLength * 3.2 * 0.5));
      const pondState = await gatherPondState();
      let sorted = null, conflicts = [];
      if (docs.length >= SORT_MIN_DOCS) {
        try {
          const found = await sortMemory({ core, docs, budget });
          conflicts = formatConflicts(found.conflicts);
          sorted = joinDocs(docs, found.groups);
          const before = new Map(docs.map((d) => [d.name, d.content]));
          sorted.relinked = new Set(sorted.docs.filter((d) => before.has(d.name) && before.get(d.name) !== d.content).map((d) => d.name));
          docs = sorted.docs;
          for (const m of core) m.fact = sorted.relink(m.fact);
        } catch (err) {
          if (isServerDown(err)) throw err;
          console.error('dream sort:', err?.message || err); // tidy without it
        }
      }
      let used = JSON.stringify(core).length + JSON.stringify(newFacts).length + pondState.length;
      const docsFull = [];
      const docsBrief = [];
      for (const d of docs) {
        if (used + d.content.length < budget) { docsFull.push(d); used += d.content.length; } else docsBrief.push(d);
      }
      const raw = await completeText({
        system: consolidateSystem(),
        user: buildConsolidateInput({ core, docsFull, docsBrief, newFacts, sinceMs, pondState, joined: sorted?.joined, conflicts }),
        maxTokens: Math.min(32_000, Math.max(4000, Math.floor(profile.contextLength / 4))),
        temperature: 0.2,
        fast: false,
        timeoutMs: (CONFIG.timeouts?.agentStepSec || 3600) * 1000,
        source: 'dream',
      });
      const plan = validatePlan(parseJsonReply(raw), {
        core,
        docNames: new Set(docs.map((d) => d.name)),
        hidden: new Set(docsBrief.map((d) => d.name)),
      });
      const backup = await backupMemory();
      if (sorted) for (const d of plan.docs) d.content = sorted.relink(d.content);
      if (sorted) plan.core = plan.core.map(sorted.relink);
      await commitPlan(plan, { startedAt, sorted });
      const stats = {
        chats: chatsRead,
        facts: newFacts.length,
        unread: unread.length,
        coreBefore: core.length,
        coreAfter: plan.core.length,
        docsWritten: plan.docs.length + plan.append.length,
        docsDeleted: plan.delete.length,
        sorted: Boolean(sorted) || docs.length < SORT_MIN_DOCS,
        docsJoined: sorted?.gone.length || 0,
        conflicts: conflicts.length,
        seconds: Math.round((Date.now() - startedAt) / 1000),
      };
      const summary = `${plan.summary || `Core ${core.length} → ${plan.core.length} facts; ${stats.docsWritten} doc(s) updated.`}${plan.overflow.length ? ` ${plan.overflow.length} more moved to [[${OVERFLOW_DOC}]].` : ''}`;
      await logActivity({ kind: 'memory', title: 'Dreamed: memory reorganized', detail: `${summary} (${stats.chats} chats, ${stats.facts} new facts, ${stats.seconds}s)` });
      return await record({ at: new Date().toISOString(), ok: true, reason, summary, stats, backup, changed: [...new Set([...(sorted?.joined || []), ...plan.docs.map((d) => d.name), ...plan.append.map((a) => a.name)])].filter((n) => !plan.delete.includes(n)) });
    } catch (err) {
      let msg = String(err?.message || err);
      if (isServerDown(err)) msg = `the model server${modelUrl ? ` (${modelUrl})` : ''} didn't answer — is it running?`;
      await logActivity({ kind: 'memory', level: 'error', title: 'Dream failed — memory left unchanged', detail: msg });
      return await record({ at: new Date().toISOString(), ok: false, reason, error: msg, summary: `Dream failed: ${msg}` });
    }
  })().finally(() => { running = null; });
  return running;
}

// Called every few minutes: dream once per night, in the window after CONFIG.memory.dreamHour.
export async function dreamTick(now = new Date()) {
  if (running || CONFIG.memory?.dream === false || isBackgroundSuspended()) return null;
  const hour = Math.max(0, Math.min(23, Number(CONFIG.memory?.dreamHour ?? 2)));
  const since = (now.getHours() - hour + 24) % 24;
  if (since >= WINDOW_HOURS) return null;
  const night = localDay(new Date(now.getTime() - since * 3_600_000)); // the calendar day the window started
  const st = await readJson(STATE_FILE, {});
  if (st.night?.key === night && (st.night.done || st.night.tries >= MAX_TRIES_PER_NIGHT)) return null;
  if (st.night?.key === night && st.night.lastTryAt && now.getTime() - Date.parse(st.night.lastTryAt) < RETRY_GAP_MS) return null;
  const tries = st.night?.key === night ? st.night.tries + 1 : 1;
  const lastTryAt = now.toISOString();
  await updateJson(STATE_FILE, {}, (s) => ({ ...s, night: { key: night, tries, done: false, lastTryAt } }));
  const run = await runDream({ reason: 'nightly' });
  await updateJson(STATE_FILE, {}, (s) => ({ ...s, night: { key: night, tries, done: Boolean(run?.ok), lastTryAt } }));
  return run;
}
