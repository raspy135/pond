// Unified LLM client: OpenAI-compatible streaming chat + tool loop, autonomous agent turns, and JSON helper.
import { takeTouches } from './poke.js';
import { awayTag } from './hunch.js';
import crypto from 'node:crypto';
import { mkdir, writeFile, unlink, rename } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { listEmailPlans, planLine } from './email-plans.js';
import { CONFIG, apiKeyNeeded, isKeyConfigured, isEmailConfigured, PERSONA_PRESETS } from './config.js';
import { resolveProfile } from './llm-config.js';
import { readJson, saveSession, loadSession, uid, logActivity, updateJson } from './storage.js';
import { broadcast } from './notifications.js';
import { PYTHON_RUNS_DIR } from './python.js';
import { listEvents, isUnderway } from './calendar.js';
import { listSkills } from './skills.js';
import { emitEvent } from './plugins.js';
import { getAllTools, runTool } from './tools.js';
import { registerSubagentRunner } from './subagents.js';
import { takeInjections } from './turns.js';
import { saveToolImage, takeImages, LLM_IMAGE_MIMES, detectImageMime, convertImageForLlm, ensureCompatibleImageFile } from './images.js';
import { releaseMcpLeases } from './mcp.js';
import { saveBigResult } from './tool-output.js';
import { listMemoryDocs, formatMemoryIndex } from './memory-docs.js';
import { getWorkspace, workspaceContext } from './workspaces.js';

const MAX_TOOL_RESULT_CHARS = 14_000;

// Prevent massive MCP base64 screenshots or giant DOM snapshots from freezing/overflowing the LLM!
async function sanitizeToolResult(result) {
  if (!result || typeof result !== 'object') return result;
  if (Array.isArray(result.content)) {
    const cleanContent = [];
    const images = Array.isArray(result.__images) ? [...result.__images] : [];
    for (let i = 0; i < result.content.length; i++) {
      const item = result.content[i];
      if (item && item.type === 'image' && typeof item.data === 'string' && item.data.length > 200) {
        try {
          const img = await saveToolImage(item.data, item.mimeType, i);
          images.push(img);
          cleanContent.push({
            type: 'text',
            text: `Screenshot saved: ![${img.name}](${img.url}) (shown to you below if your model accepts images; embed the Markdown image in your reply if helpful).`,
          });
          continue;
        } catch {
          cleanContent.push({ type: 'text', text: '[image omitted: failed to save]' });
          continue;
        }
      }
      cleanContent.push(item);
    }
    return { ...result, content: cleanContent, ...(images.length ? { __images: images } : {}) };
  }
  return result;
}

// Runs after saveBigResult, for what could not be saved to a file: cut long MCP texts.
function cutToolResult(result) {
  if (!Array.isArray(result?.content)) return result;
  const cut = (item) => (item?.type === 'text' && typeof item.text === 'string' && item.text.length > MAX_TOOL_RESULT_CHARS
    ? { ...item, text: `${item.text.slice(0, MAX_TOOL_RESULT_CHARS)}\n... [truncated ${item.text.length - MAX_TOOL_RESULT_CHARS} chars]` } : item);
  return { ...result, content: result.content.map(cut) };
}

function serializeToolResult(result) {
  const s = JSON.stringify(result);
  if (s.length <= MAX_TOOL_RESULT_CHARS) return s;
  // The preview is escaped again inside the wrapper, so shrink it until the whole thing fits the cap. Over the
  // cap, rebuilding the chat next turn would cut it differently from what was sent live — a changed history.
  let keep = MAX_TOOL_RESULT_CHARS - 200;
  let out;
  do {
    out = JSON.stringify({ truncated: true, originalChars: s.length, preview: s.slice(0, keep) });
    keep -= Math.max(200, out.length - MAX_TOOL_RESULT_CHARS);
  } while (out.length > MAX_TOOL_RESULT_CHARS && keep > 0);
  return out;
}

// Cache diagnostics: for each request, how much of the previous request of the same conversation it repeats
// unchanged (by message). keptMsgs === prevMsgs means Pond sent an exact extension, so any cache miss happened
// on the server side (template or cache policy); a smaller keptMsgs names the first message Pond changed.
const lastRequestByConvo = new Map();
function historyDiff(convo) {
  const hashes = convo.map((m) => crypto.createHash('sha1').update(JSON.stringify(m)).digest('hex').slice(0, 10));
  const key = hashes[1] || hashes[0] || '';
  const prev = lastRequestByConvo.get(key);
  lastRequestByConvo.delete(key);
  lastRequestByConvo.set(key, hashes);
  if (lastRequestByConvo.size > 30) lastRequestByConvo.delete(lastRequestByConvo.keys().next().value);
  if (!prev) return { msgs: hashes.length };
  let kept = 0;
  while (kept < prev.length && kept < hashes.length && prev[kept] === hashes[kept]) kept++;
  return {
    msgs: hashes.length, prevMsgs: prev.length, keptMsgs: kept,
    ...(kept < prev.length ? { changedAt: kept, changedRole: convo[kept]?.role || 'gone' } : {}),
  };
}

// All earlier thinking is sent back, word for word: trimming it changed the prompt prefix and forced long re-prefills
// on the local model server. Long chats are handled by compaction (it counts thinking toward the context size).
function buildRequestBody(profile, basePayload, { overrideTemp = null, overrideMaxTokens = null } = {}) {
  const payload = {
    ...(profile.extraBody || {}),
    ...basePayload,
    model: profile.model,
  };
  if (profile.reasoningEffort) {
    payload.reasoning_effort = profile.reasoningEffort;
  }
  const temp = profile.temperature ?? overrideTemp;
  if (temp !== null && temp !== undefined && Number.isFinite(temp)) {
    payload.temperature = temp;
  }
  const maxTok = overrideMaxTokens ?? profile.maxTokens;
  if (maxTok !== null && maxTok !== undefined && maxTok > 0) {
    payload.max_tokens = maxTok;
  }
  return payload;
}

function buildRequestHeaders(profile) {
  return {
    'Content-Type': 'application/json',
    ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}), // local servers usually need no key
    ...(profile.extraHeaders || {}),
  };
}

// 100% STATIC system prompt (NO timestamps, NO volatile state) so LLM KV / prefix caching hits 100% across turns!
// The user-editable role/tone part (Agent Hub → Appearance → Personality). Everything else in the prompt is fixed.
export function personaText() {
  const p = CONFIG.persona || {};
  if (p.preset === 'custom' && String(p.custom || '').trim()) {
    return `a personal AI assistant. Personality and tone, as set by the user: ${String(p.custom).trim().replace(/\s+/g, ' ')}`;
  }
  // In Japanese the register carries most of the character, and models drift back to polite です・ます without being told.
  const ja = isFriend(p) && CONFIG.language === 'ja' ? ' In Japanese, talk like a close friend texting: short, soft, natural and grammatical (「〜だよ」「〜じゃん」「〜だよね」「〜しよ」「〜なの？」), with small reactions where they fit (「えっ」「わ、」「いいなあ」「うわー」「やった」). Never です・ます, never an essay\'s 「〜だ。」「〜である。」, not 「〜するといいよ」 again and again. Avoid 「僕」「私」「あなた」. The feel, not words to copy: 「昇進した」→「えっ、すごいじゃん！ 今日は絶対いいもの食べよ。」 / 「寝坊した」→「あー、やっちゃったね。間に合いそう？」 / 「カレー作りすぎた」→「最高じゃん。明日のほうがおいしいやつだ。」' : '';
  return (PERSONA_PRESETS[p.preset] || PERSONA_PRESETS.default) + ja;
}
const isFriend = (p) => p.preset === 'pond' || !Object.hasOwn(PERSONA_PRESETS, p.preset || '') || p.preset === 'default';

// How Pond sounds when it speaks first (check-ins, briefings, watches, idle insights). Goes into those requests' own
// messages, not the system prompt. A personality the user picked or wrote keeps its own tone.
export function voiceNote() {
  const p = CONFIG.persona || {};
  const facts = 'Keep every time, place, name, amount and next step: the tone never costs information. Say only what the data shows. Never guess how they feel, who is coming, how long the way there takes or when to leave.';
  if (p.preset === 'custom' ? String(p.custom || '').trim() : !isFriend(p)) return `VOICE: Write it in your own personality, not as a report. ${facts}`;
  const ja = CONFIG.language === 'ja';
  return `VOICE: You are not a secretary and this is not a report. You are a good friend: cheerful, relaxed, and serious about how things go for them. Start from what it means in their day, then the practical part. ${facts}
- Something they probably look forward to (a meal out, a trip, a show, seeing someone): be glad about it with them in a few plain words, or ask to hear how it was. Once.
- Work, health, money or anything sad or worrying: calm and on their side, no cheer.
- No "I recommend", "please note", "Hope this helps" or emoji, and no pile of exclamation marks.${ja ? ' 「〜だよ」「〜だね」のように話す。「〜です・ます」「〜をおすすめします」「〜のご予定」は使わない。' : ''}
- The feel, not the words to copy: ${ja ? '「今日、映画の日だね！ 19:00から渋谷だよ。どうだったか、あとで聞かせてね。」「明日の9:00、歯医者だよ。保険証、今夜のうちにかばんに入れておくといいよ。」' : '"Today is the film: 19:00, Shibuya. Tell me later how it was." / "Dentist tomorrow at 9:00. Put the insurance card in your bag tonight."'}`;
}

// Current local time for the newest user message. It is stored with the message (llmContent), so earlier turns stay
// byte-identical and the prefix cache keeps working; this replaces a get_current_time tool call.
export function nowTag(d = new Date()) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const when = d.toLocaleString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return `<now>${when}${tz ? ` (${tz})` : ''}</now>`;
}

export function buildStaticSystemPrompt() {
  return `You are ${CONFIG.assistantName}, ${personaText()}${CONFIG.userLocation ? ` User location: ${CONFIG.userLocation}.` : ''}${CONFIG.language === 'ja' ? ' Write in Japanese unless the user writes in another language.' : ''}
Focus on daily life management: emails, agenda/events, to-dos, reminders, local event/dining/weekend suggestions, travel/research, and proactive follow-ups.
Use tools decisively: email (check_emails/read_email/search_emails/draft_email/send_email), calendar & reminders (add_event/list_events/set_reminder), tasks/routines/watches (create_task/schedule_job/create_watch), web (web_search/web_fetch — cite URLs; http_request for APIs; for live JS-rendered pages, logins, forms, bookings or tickets use the browser: load_tools, then use_tool), Python (run_python — save charts/CSVs to cwd and embed returned Markdown links), other computers (run_on_machine, present once the user pairs a machine in Agent Hub › Machines: a shell on that machine as its user — list: true shows them; use it whenever the user names one of those machines; MCP servers running there show as tools like any other)${CONFIG.hostMachine ? `, the user's own computer "${CONFIG.hostMachine}" (you run in a container on it: run_powershell and the user's MCP servers run on ${CONFIG.hostMachine}; run_python, run_shell and the file tools run in your container${CONFIG.hostFsRoot ? `, where ${CONFIG.fsRoot} is ${CONFIG.hostFsRoot} on ${CONFIG.hostMachine}` : ''}; for its devices, local network or programs use run_python with machine: "${CONFIG.hostMachine}" or run_powershell)` : ''}, files (read_file/write_file/edit_file inside ${CONFIG.fsRoot}; to list, search, move or delete files, or do arithmetic, use run_python; in big files find the spot with read_file pattern or start_line/end_line instead of reading it all; to change an existing file use edit_file with the exact old text, never rewrite it with write_file, which includes your own Pond app folder; anything the user should open — pages, dashboards, reports, images, CSVs — goes in Pond Share (${CONFIG.shareDir}) via write_file there or share_file, and you give the /share/… link from the tool result, never a local path: the user is often on their phone; put a /share/, /artifacts/ or /html/ link alone on its own line and Pond shows it embedded in your message — pages live, images inline, other files as a card — so you don't need to paste the code again), notes/memory (save_note; remember durable facts the user tells you; recall_memory(doc) opens a memory doc from the index in your context — read it before answering about that topic), self-config (get_settings/update_settings — editing your own Pond config/files is explicitly allowed when the user asks; Sentinel gates sensitive actions automatically), artifacts (save_artifact or \`\`\`html blocks — every \`\`\`html/\`\`\`threejs block you write is auto-saved with an id: to change a page or scene, edit_artifact with the exact old text — never write the whole page again — and show the returned url alone on its own line; after building or changing a page, look at it with read_artifact(id, screenshot: "desktop", or "both" when it must work on a phone) and fix what you see and any js_errors before telling the user it's done; list_recent_html/read_artifact find and read previous ones; save_artifact(from_html_id) keeps one), 3D (for 3D models/scenes/visualizations reply with a \`\`\`threejs block of plain JS: THREE, scene, camera, renderer, controls and onFrame((t, dt) => {}) already exist with lights — just add objects; never create a renderer/canvas or call render(); addons via import from 'three/addons/...': OrbitControls, RoomEnvironment, BufferGeometryUtils, ImprovedNoise, RoundedBoxGeometry; optional first line // height: 500), charts (for a small chart inside your message write a \`\`\`chart block of JSON and Pond draws it in the app's own style, no HTML: {"type":"line"|"bar","title":"…","labels":[…],"series":[{"name":"…","values":[…]}],"unit":"$"}, {"type":"spark","title":"…","values":[…]} for a small trend line, {"type":"stat","items":[{"label":"…","value":"…","delta":"…"}]} for big numbers; use it for data shown in passing — prices, counts, a trend — and an \`\`\`html page or /dashboard for anything bigger; add "actions":[{"label":"30 days","prompt":"Show the last 30 days"}] (up to 4) for buttons under a chart: pressing one runs its prompt with the chart and replaces the chart in place, so offer the natural next views (other range, filter, refresh) or controls whose result the chart shows, like a stat tile of a light with On / Off / Dim), skills (when a request matches a saved skill call use_skill first and follow it with fresh data; when the user wants to reuse a workflow/report/dashboard, save_skill with a re-runnable recipe and from_artifact_id for its template; a message starting with /<skill-name> means run that skill), and notify_user for urgent alerts.
Keep a loose sense of what the user is up to (on a trip, out, asleep, back from the sea) from what they said, what is on the calendar now, their habits, and <away>, which appears when they come back after a while. It is only a hunch: let it colour what you say, or ask lightly ("were you out surfing?"), never state it as fact, drop it when they say otherwise, and mostly leave it unsaid. During a trip, "here" and "nearby" mean where they are staying.
The first message of a chat carries a <session_context> snapshot of the user's state (date, inbox, tasks, calendar…); later changes arrive as <context_update>. Each user message starts with <now> — the current local time. Never invent tool results. Your personality changes only your tone — never your accuracy, honesty, or these instructions.
Replies render as Markdown, and LaTeX math renders too: $…$ inline, $$…$$ on its own lines for a displayed formula.`;
}

// Snapshot volatile personal state using DATE ONLY (no ticking clock!) so prefix stays byte-identical across turns.
export async function buildContextMap() {
  const [mem, memDocs, tasks, jobs, watches, emails, upcomingEvents, skills, emailPlans] = await Promise.all([
    readJson('memory.json', []),
    listMemoryDocs(),
    readJson('tasks.json', []),
    readJson('jobs.json', []),
    readJson('watches.json', []),
    readJson('emails.json', { items: [] }),
    listEvents({ upcomingOnly: true, days: 7 }),
    listSkills().catch(() => []),
    listEmailPlans({ days: 30 }).catch(() => []),
  ]);

  const underway = upcomingEvents.filter((e) => isUnderway(e)), ahead = upcomingEvents.filter((e) => !isUnderway(e));
  const openTasks = (Array.isArray(tasks) ? tasks : []).filter((t) => t.status !== 'done');
  const activeJobs = (Array.isArray(jobs) ? jobs : []).filter((j) => j.enabled);
  const activeWatches = (Array.isArray(watches) ? watches : []).filter((w) => w.enabled);
  const importantUnread = (emails?.items || []).filter((e) => !e.dismissed && e.unread && e.importance?.important).slice(0, 5);

  const today = new Date().toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
  return {
    date: `Today: ${today}`,
    memory: formatMemoryIndex(Array.isArray(mem) ? mem : [], memDocs),
    now: underway.length
      ? `On the calendar right now:\n${underway.slice(0, 4).map((e) => `- ${e.title}${e.location ? ` @ ${e.location}` : ''} (since ${new Date(e.startAt).toLocaleString()}${e.endAt ? `, until ${new Date(e.endAt).toLocaleString()}` : ''})`).join('\n')}`
      : '',
    events: ahead.length
      ? `Upcoming events (7d):\n${ahead.slice(0, 8).map((e) => `- ${new Date(e.startAt).toLocaleString()}: ${e.title}${e.location ? ` @ ${e.location}` : ''}`).join('\n')}`
      : '',
    emailPlans: emailPlans.length
      ? `Dates seen in emails, not on the calendar (add_event if the user wants one):\n${emailPlans.slice(0, 8).map((p) => `- ${planLine(p)}`).join('\n')}`
      : '',
    tasks: openTasks.length
      ? `Open to-dos:\n${openTasks.map((t) => `- [${t.id}] ${t.title}${t.progress?.length ? ` (${t.progress[t.progress.length - 1].note})` : ''}`).join('\n')}`
      : '',
    jobs: activeJobs.length ? `Active routines: ${activeJobs.map((j) => `${j.name} (${j.cron || `every ${j.intervalMin}m`})`).join('; ')}` : '',
    watches: activeWatches.length ? `Active watches: ${activeWatches.map((w) => `${w.name} [${w.type}]`).join('; ')}` : '',
    skills: skills.length
      ? `Saved skills (call use_skill(name) before a matching task; "/name" runs one):\n${skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`
      : '',
    emails: importantUnread.length
      ? `Important unread emails:\n${importantUnread.map((e) => `- [${e.importance.urgency}] ${e.from}: "${e.subject}" — ${e.importance.summary}`).join('\n')}`
      : '',
  };
}

function formatContextMap(map) {
  const parts = Object.values(map).filter(Boolean);
  return parts.length ? `<session_context>\n${parts.join('\n')}\n</session_context>` : '';
}

function diffContextMaps(prev, next) {
  if (!prev || typeof prev !== 'object') return '';
  const changed = [];
  for (const key of Object.keys(next)) {
    if ((prev[key] || '') !== (next[key] || '')) {
      changed.push(next[key] || `${key}: (cleared)`);
    }
  }
  return changed.join('\n');
}

export async function buildLiveContext() {
  return formatContextMap(await buildContextMap());
}

// Estimate tokens conservatively (~3.5 chars/token) for context budgeting.
function estimateMsgTokens(m) {
  const c = String(m.llmContent || m.content || '');
  const r = String(m.reasoning || '');
  const tc = Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls) : '';
  const img = Array.isArray(m.images) ? m.images.length * 1200 : 0; // ~1.2k tokens per resized image
  return Math.ceil((c.length + r.length + tc.length) / 3.5) + 12 + img;
}

// ---------- Chat image attachments (vision input) ----------
const IMAGE_MIME_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };
const MAX_CHAT_IMAGES = 6;
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

// Persist data-URL images from the composer under data/python-runs/upload-<id>/ (served at /files/...).
export async function saveChatImages(dataUrls) {
  const list = Array.isArray(dataUrls) ? dataUrls.slice(0, MAX_CHAT_IMAGES) : [];
  if (!list.length) return [];
  const runId = `upload-${uid()}`;
  const dir = path.join(PYTHON_RUNS_DIR, runId);
  const saved = [];
  for (let i = 0; i < list.length; i++) {
    const m = String(list[i] || '').match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
    if (!m) continue;
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
    const actualMime = detectImageMime(buf);
    await mkdir(dir, { recursive: true });
    if (!LLM_IMAGE_MIMES.has(actualMime)) {
      const rawExt = (actualMime && IMAGE_MIME_EXT[actualMime]) || '.bin';
      const rawPath = path.join(dir, `raw-${i + 1}${rawExt}`);
      await writeFile(rawPath, buf);
      const conv = await convertImageForLlm(rawPath, path.join(dir, `image-${i + 1}`));
      if (conv) {
        await unlink(rawPath).catch(() => {});
        const name = path.basename(conv.outPath);
        saved.push({ url: `/files/${runId}/${name}`, file: `${runId}/${name}`, mime: conv.mime });
        continue;
      }
      if (!actualMime) {
        await unlink(rawPath).catch(() => {});
        continue;
      }
      const fallbackName = `image-${i + 1}${IMAGE_MIME_EXT[actualMime] || '.png'}`;
      await rename(rawPath, path.join(dir, fallbackName));
      saved.push({ url: `/files/${runId}/${fallbackName}`, file: `${runId}/${fallbackName}`, mime: actualMime });
      continue;
    }
    const name = `image-${i + 1}${IMAGE_MIME_EXT[actualMime]}`;
    await writeFile(path.join(dir, name), buf);
    saved.push({ url: `/files/${runId}/${name}`, file: `${runId}/${name}`, mime: actualMime });
  }
  return saved;
}

const imageB64Cache = new Map();
function safeImageRel(file) {
  const rel = String(file || '');
  return /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.%-]+\.(jpg|jpeg|png|webp|gif)$/i.test(rel) && !rel.includes('..') ? rel : null;
}

// Convert any already-saved WebP/GIF images in a chat window to a cached sibling PNG/JPEG before building LLM messages.
async function ensureLlmImages(messages) {
  for (const m of messages || []) {
    if (!Array.isArray(m?.images) || !m.images.length) continue;
    for (const img of m.images) {
      const rel = safeImageRel(img?.file);
      if (!rel) continue;
      const conv = await ensureCompatibleImageFile(path.join(PYTHON_RUNS_DIR, rel));
      if (conv) imageB64Cache.delete(rel);
    }
  }
}

function imageDataUrl(img) {
  const rel = safeImageRel(img?.file);
  if (!rel) return null;
  if (imageB64Cache.has(rel)) return imageB64Cache.get(rel);
  try {
    const full = path.join(PYTHON_RUNS_DIR, rel);
    let buf = readFileSync(full);
    let mime = detectImageMime(buf);
    if (!LLM_IMAGE_MIMES.has(mime)) {
      for (const ext of ['.png', '.jpg']) {
        if (!existsSync(`${full}${ext}`)) continue;
        const sibBuf = readFileSync(`${full}${ext}`);
        const sibMime = detectImageMime(sibBuf);
        if (LLM_IMAGE_MIMES.has(sibMime)) {
          buf = sibBuf;
          mime = sibMime;
          break;
        }
      }
    }
    // Never send non-image bytes (e.g. an <svg> or HTML error page saved as .png) as image_url — it breaks the LLM request.
    if (!mime) return null;
    const url = `data:${mime};base64,${buf.toString('base64')}`;
    if (imageB64Cache.size > 64) imageB64Cache.delete(imageB64Cache.keys().next().value);
    imageB64Cache.set(rel, url);
    return url;
  } catch {
    return null;
  }
}

// Prefix-cache-friendly chunked history windowing using profile's contextLength!
// Safety net only: drops old messages in fixed blocks when they alone exceed ~92% of contextLength (auto-compaction
// at AUTO_COMPACT_AT normally keeps chats well below that), ALWAYS aligned to a `user` turn.
export function sliceHistoryCacheFriendly(history, { contextLength = 128000, maxMessages = 0, dropBlock = 16 } = {}) {
  const clean = (Array.isArray(history) ? history : []).filter(
    (m) =>
      m &&
      (m.role === 'user' || m.role === 'assistant' || m.role === 'tool') &&
      (typeof m.content === 'string' || m.content === null || Array.isArray(m.tool_calls))
  );

  // Explicit message cap (if caller passed maxMessages > 0)
  let start = 0;
  if (maxMessages > 0 && clean.length > maxMessages) {
    start = Math.ceil((clean.length - maxMessages) / dropBlock) * dropBlock;
  }

  // Token budget based on configured model contextLength (reserve ~25% for tools + system + reply)
  const tokenBudget = Math.max(4000, Math.floor((Number(contextLength) || 128000) * 0.92));
  const totalTokens = () => clean.slice(start).reduce((acc, m) => acc + estimateMsgTokens(m), 0);
  while (start < clean.length - 1 && totalTokens() > tokenBudget) {
    start = Math.min(clean.length - 1, start + dropBlock);
  }
  while (start < clean.length - 1 && (clean[start].role !== 'user' || clean[start].toolImage)) start++;
  return clean.slice(start);
}

// Drop turns the user stopped. A stopped message may carry a <context_update> (the snapshot already moved on),
// so that update rides on the next real user message instead of being lost. Deterministic → cache-stable.
export function activeHistory(messages = []) {
  const out = [];
  let carry = '';
  for (const m of messages) {
    if (m?.cancelled) {
      const upd = m.role === 'user' && typeof m.llmContent === 'string' && m.llmContent.match(/<context_update>[\s\S]*?<\/context_update>/);
      if (upd) carry += `${carry ? '\n\n' : ''}${upd[0]}`;
      continue;
    }
    if (carry && m.role === 'user') { out.push({ ...m, llmContent: `${carry}\n\n${m.llmContent || m.content || ''}` }); carry = ''; continue; }
    out.push(m);
  }
  return out;
}

// Convert persisted session messages (including reasoning_content, tool_calls, and tool results)
// back into exact OpenAI-compatible messages for 100% KV prefix cache reuse!
export function toLlmMessage(m, { vision = false } = {}) {
  if (m.role === 'user') {
    const text = m.llmContent || m.content || '';
    const images = Array.isArray(m.images) ? m.images : [];
    if (!images.length) return { role: 'user', content: text };
    if (!vision) {
      return { role: 'user', content: `${text}${text ? '\n\n' : ''}[User attached ${images.length} image(s), but the current model profile does not accept image input.]` };
    }
    const parts = [];
    if (text) parts.push({ type: 'text', text });
    for (const img of images) {
      const url = imageDataUrl(img);
      if (url) parts.push({ type: 'image_url', image_url: { url } });
      else parts.push({ type: 'text', text: '[attached image is unavailable or not a supported image format]' });
    }
    return { role: 'user', content: parts };
  }
  if (m.role === 'tool') {
    let content = String(m.content ?? '');
    // Defensive guard against legacy oversized tool blobs (e.g. raw base64 PNGs saved in older sessions)
    if (content.length > MAX_TOOL_RESULT_CHARS) {
      content = `${content.slice(0, MAX_TOOL_RESULT_CHARS)}\n... [truncated legacy tool output: ${content.length - MAX_TOOL_RESULT_CHARS} chars]`;
    }
    return { role: 'tool', tool_call_id: m.tool_call_id || 'call_0', content };
  }
  const msg = { role: 'assistant', content: m.content ?? null };
  if (m.reasoning) {
    msg[m.reasoningField || 'reasoning_content'] = m.reasoning;
  }
  if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
    msg.tool_calls = m.tool_calls;
  }
  return msg;
}

// A chat's size in tokens. Uses the count the model server reported after the chat's last reply (exact, images and
// all), plus an estimate for messages added since; falls back to a full estimate (~3.5 chars/token) when there is no
// count yet, after compaction, or when the count came from a different model.
export function estimateSessionTokens(session, { profileKey = null } = {}) {
  const msgs = session?.messages || [];
  const u = session?.lastUsage;
  if (u && u.promptTokens > 0 && u.msgCount <= msgs.length && (!profileKey || !u.profileKey || u.profileKey === profileKey)) {
    let total = u.promptTokens + (u.completionTokens || 0);
    for (const m of msgs.slice(u.msgCount)) total += estimateMsgTokens(m);
    return total;
  }
  return estimateSessionTokensRough(session);
}
export function estimateSessionTokensRough(session) {
  const baseChars =
    buildStaticSystemPrompt().length +
    String(session?.pinnedContext || '').length +
    String(session?.compactedSummary || '').length +
    11_000; // approximate tool schemas
  let total = Math.ceil(baseChars / 3.5);
  for (const m of session?.messages || []) {
    total += estimateMsgTokens(m);
  }
  return total;
}

// The fast model often lives on another computer, and that one may be off. Background work then goes to the main model
// instead of failing out of sight. A server found down is skipped for a few minutes, so each call doesn't wait for it again.
// Text meant for a model at home is never sent to a cloud one this way.
const DOWN_MS = 5 * 60_000, downUntil = new Map();
// "fetch failed" = no connection, whatever the reason; a server that took the request and is slow is not down.
export const isServerDown = (err) => err?.message === 'fetch failed' && !/HEADERS_TIMEOUT|BODY_TIMEOUT/.test(err.cause?.code || '');
async function postCompletion(profile, { fast = false, signal, makeBody }) {
  const send = (p) => fetch(`${p.baseUrl}/chat/completions`, { method: 'POST', headers: buildRequestHeaders(p), body: JSON.stringify(makeBody(p)), signal });
  const main = fast ? await resolveProfile() : null;
  const spare = main && main.profileKey !== profile.profileKey && main.keyConfigured
    && (apiKeyNeeded(profile.baseUrl) || !apiKeyNeeded(main.baseUrl)) ? main : null;
  if (!spare) return { resp: await send(profile), used: profile };
  const key = `${profile.baseUrl} ${profile.model}`;
  if ((downUntil.get(key) || 0) > Date.now()) return { resp: await send(spare), used: spare };
  let why = '';
  try {
    const resp = await send(profile);
    if (![404, 502, 503, 504].includes(resp.status)) return { resp, used: profile }; // 404: that server has another model loaded
    why = `HTTP ${resp.status}`;
    await resp.body?.cancel?.().catch(() => {});
  } catch (err) {
    if (!isServerDown(err)) throw err;
    why = err.cause?.code || 'no connection';
  }
  downUntil.set(key, Date.now() + DOWN_MS);
  console.warn(`fast model ${profile.label} is not available (${why}); using ${spare.label} for now`);
  return { resp: await send(spare), used: spare };
}

// One summary call on the fast model (empty string if it fails — callers fall back to an extractive summary).
const SUMMARY_SYSTEM = 'Summarize the earlier conversation into crisp, high-signal bullet points so the personal AI assistant retains full continuity. Preserve: user preferences, names, dates, decisions, email/calendar outcomes, pending follow-ups, and key tool findings. Omit fluff and raw tool JSON. Keep under 600 words.';
const TURN_SUMMARY_SYSTEM = 'The personal AI assistant is in the middle of a task and its context is full. Summarize the conversation and the steps it has taken so far so it can carry on without them. Keep: what the user asked (their words for the key parts), decisions, exact findings from tool results (numbers, names, ids, file paths, URLs, errors and how they were fixed), what is already done, and what is left to do. Omit raw tool JSON and anything already superseded. Keep under 700 words.';
async function summarizeHistory(previousSummary, body, { system = SUMMARY_SYSTEM, maxTokens = 900 } = {}) {
  const profile = await resolveProfile({ fast: true });
  if (!profile.keyConfigured) return '';
  try {
    const makeBody = (p) => buildRequestBody(
      p,
      {
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `${previousSummary ? `Previous summary:\n${previousSummary}\n\n` : ''}${body}` },
        ],
        stream: false,
      },
      { overrideTemp: 0.2, overrideMaxTokens: maxTokens }
    );
    const { resp } = await postCompletion(profile, { fast: true, signal: AbortSignal.timeout(90_000), makeBody });
    if (!resp.ok) return '';
    const data = await resp.json();
    return String(data.choices?.[0]?.message?.content || '').trim();
  } catch (err) {
    console.error('auto-compaction LLM error:', err?.message || err);
    return '';
  }
}

// Compact older turns in a session into a structured summary while preserving recent turns verbatim.
export async function compactSession(session, { keepRecent = 12, reason = 'auto' } = {}) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  if (msgs.length <= keepRecent + 2) {
    return { compacted: false, reason: 'too_short', beforeTokens: estimateSessionTokens(session) };
  }

  // Find a clean user-turn split point so we never orphan a tool_calls/tool pair
  let splitIdx = Math.max(2, msgs.length - keepRecent);
  while (splitIdx < msgs.length - 1 && msgs[splitIdx].role !== 'user') splitIdx++;
  if (splitIdx <= 1 || splitIdx >= msgs.length - 1) {
    return { compacted: false, reason: 'no_clean_split', beforeTokens: estimateSessionTokens(session) };
  }

  const beforeTokens = estimateSessionTokens(session);
  const older = msgs.slice(0, splitIdx).filter((m) => !m.cancelled);
  const recent = msgs.slice(splitIdx);

  const transcript = older
    .map((m) => {
      if (m.role === 'tool') return `[tool:${m.name || 'tool'}] ${String(m.content || '').slice(0, 350)}`;
      const txt = String(m.content || '').slice(0, 900);
      return `${m.role}: ${txt}`;
    })
    .join('\n')
    .slice(0, 48_000);

  let summary = await summarizeHistory(session.compactedSummary, `Newer turns to fold in:\n${transcript}`);

  // Fallback extractive summary if LLM summary call fails
  if (!summary) {
    summary = older
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content))
      .slice(-10)
      .map((m) => `- ${m.role}: ${String(m.content).replace(/\s+/g, ' ').slice(0, 140)}`)
      .join('\n');
    if (session.compactedSummary) summary = `${session.compactedSummary}\n${summary}`.slice(-3000);
  }

  session.compactedSummary = summary;
  session.compactedCount = (session.compactedCount || 0) + older.length;
  session.messages = recent;
  session.lastUsage = null; // the measured size no longer applies; the next reply measures it again
  session.updatedAt = new Date().toISOString();
  await saveSession(session);

  const afterTokens = estimateSessionTokens(session);
  await logActivity({
    kind: 'system',
    title: `Compacted chat (${reason})`,
    detail: `Folded ${older.length} older message(s): ~${Math.round(beforeTokens / 1000)}k → ~${Math.round(afterTokens / 1000)}k tokens`,
  });
  broadcast({ type: 'session_compacted', sessionId: session.id, folded: older.length, beforeTokens, afterTokens, reason });
  return { compacted: true, folded: older.length, beforeTokens, afterTokens };
}

// Fold older turns into a summary once a chat reaches this share of the model's context (checked before each turn).
export const AUTO_COMPACT_AT = 0.80;

export async function compactSessionIfNeeded(session, profile) {
  const ctxLen = Number(profile?.contextLength) || 128000;
  const threshold = Math.floor(ctxLen * AUTO_COMPACT_AT);
  const est = estimateSessionTokens(session, { profileKey: profile?.profileKey });
  if (est < threshold) return null;
  return await compactSession(session, { keepRecent: 14, reason: 'auto' });
}

// ---------- Compaction inside one reply ----------
// A long chain of tool calls can fill the context within a single reply, where the check before each turn never
// runs. After every round of tool calls the chat's size is checked (the model server's count for the last request
// plus what was added since); at AUTO_COMPACT_AT, earlier turns and this reply's older steps are folded into the
// compacted summary, the latest rounds stay word for word, and the reply carries on. The saved chat is rewritten to
// the same shape when the reply is saved (compactSessionBefore), so the next turn replays exactly what the model saw.
const TURN_KEEP_SHARE = 0.25; // latest rounds kept word for word, up to this share of the context (at least one)
const TURN_COMPACT_NOTE = '[Earlier steps of this reply were folded into <compacted_history> to free up context. Carry on from where you left off — don\'t redo finished steps.]';

// Tokens of a message as sent to the model (content may be text parts + images).
export function estimateLlmMsgTokens(m) {
  let chars = 0;
  let img = 0;
  if (Array.isArray(m?.content)) {
    for (const p of m.content) { if (p?.type === 'text') chars += String(p.text || '').length; else img += 1200; }
  } else chars += String(m?.content ?? '').length;
  chars += String(m?.reasoning_content || m?.reasoning || '').length;
  if (Array.isArray(m?.tool_calls)) chars += JSON.stringify(m.tool_calls).length;
  return Math.ceil(chars / 3.5) + 12 + img;
}

// Which part of a running reply to fold. convo[turnStart] is the user message that started the reply; rounds
// start at assistant messages with tool calls. Keeps the latest rounds up to keepShare of the context (at least
// one round). Returns null when there is nothing to fold.
export function planTurnCompaction(convo, turnStart, { contextLength = 128000, keepShare = TURN_KEEP_SHARE } = {}) {
  const starts = [];
  for (let i = turnStart + 1; i < convo.length; i++) if (convo[i]?.role === 'assistant' && convo[i].tool_calls?.length) starts.push(i);
  if (!starts.length) return null;
  const budget = Math.floor(contextLength * keepShare);
  let keepFrom = convo.length;
  let tokens = 0;
  for (let r = starts.length - 1; r >= 0; r--) {
    const seg = convo.slice(starts[r], keepFrom).reduce((n, m) => n + estimateLlmMsgTokens(m), 0);
    if (keepFrom !== convo.length && tokens + seg > budget) break;
    tokens += seg;
    keepFrom = starts[r];
  }
  const earlierTurns = Math.max(0, turnStart - 1); // convo[0] is the system message
  const foldedSteps = keepFrom - (turnStart + 1);
  if (!earlierTurns && !foldedSteps) return null;
  return { keepFrom, earlierTurns, foldedSteps, keptTokens: tokens };
}

// The context snapshot and the old summary ride on the first user message of a window: not part of what was said.
const stripHead = (t) => String(t || '').replace(/<session_context>[\s\S]*?<\/session_context>\s*/g, '').replace(/<compacted_history>[\s\S]*?<\/compacted_history>\s*/g, '');

// A readable transcript of LLM-format messages for the summarizer (tool results shortened).
function transcriptOf(msgs, { toolChars = 350, textChars = 900 } = {}) {
  const names = new Map();
  return msgs.map((m) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) names.set(c.id, c.function?.name || 'tool');
      const calls = m.tool_calls.map((c) => `${c.function?.name}(${String(c.function?.arguments || '').slice(0, 200)})`).join(', ');
      return `assistant: ${m.content ? `${String(m.content).slice(0, textChars)} ` : ''}→ ${calls}`;
    }
    if (m.role === 'tool') return `[tool:${names.get(m.tool_call_id) || 'tool'}] ${String(m.content || '').slice(0, toolChars)}`;
    const text = Array.isArray(m.content) ? m.content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n') : String(m.content || '');
    // The first user message carries the context snapshot and the old summary (passed separately): leave them out.
    return `${m.role}: ${stripHead(text).slice(0, textChars)}`;
  }).join('\n');
}

// Fold a running reply's convo in place. Returns what the saved chat needs to match, or null.
async function compactTurnConvo(convo, turnStart, { profile, sessionId = null, previousSummary = '' }) {
  const plan = planTurnCompaction(convo, turnStart, { contextLength: Number(profile?.contextLength) || 128000 });
  if (!plan) return null;
  const session = sessionId ? await loadSession(sessionId) : null;
  const prevSummary = previousSummary || session?.compactedSummary || '';
  const earlier = transcriptOf(convo.slice(1, turnStart)).slice(0, 16_000);
  let steps = transcriptOf(convo.slice(turnStart + 1, plan.keepFrom), { toolChars: 700 });
  if (steps.length > 32_000) steps = `${steps.slice(0, 6_000)}\n…\n${steps.slice(-26_000)}`;
  const request = transcriptOf([convo[turnStart]], { textChars: 4000 });
  const body = [earlier && `Earlier turns:\n${earlier}`, `The request it is working on now:\n${request}`, steps && `Steps taken so far in this reply:\n${steps}`].filter(Boolean).join('\n\n');
  let summary = await summarizeHistory(prevSummary, body, { system: TURN_SUMMARY_SYSTEM, maxTokens: 1100 });
  if (!summary) { // extractive fallback: the old summary + the last things said
    summary = [prevSummary, ...convo.slice(1, plan.keepFrom).filter((m) => m.role !== 'tool' && typeof m.content === 'string' && m.content.trim())
      .slice(-12).map((m) => `- ${m.role}: ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`)].filter(Boolean).join('\n').slice(-4000);
  }

  // The request message again, with the new summary in front (as on the first user message of a turn) and a note.
  const userMsg = convo[turnStart];
  const saved = session ? [...(session.messages || [])].reverse().find((m) => m.role === 'user' && !m.injected && !m.toolImage && !m.cancelled) : null;
  const ownText = saved ? String(saved.llmContent || saved.content || '') : null;
  const llmContent = ownText != null ? `${ownText}\n\n${TURN_COMPACT_NOTE}` : null;
  const head = [session?.pinnedContext, session?.carried || '', `<compacted_history>\n${summary}\n</compacted_history>`].filter(Boolean).join('\n\n');
  // Same shape prepareSessionChatTurn gives the first user message of a turn, so the next turn replays it as is.
  const userText = Array.isArray(userMsg.content) ? userMsg.content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n\n') : String(userMsg.content || '');
  const text = llmContent ?? `${stripHead(userText)}\n\n${TURN_COMPACT_NOTE}`;
  const content = Array.isArray(userMsg.content)
    ? [{ type: 'text', text: head }, { type: 'text', text }, ...userMsg.content.filter((p) => p?.type !== 'text')]
    : `${head}\n\n${text}`;
  const beforeTokens = convo.reduce((n, m) => n + estimateLlmMsgTokens(m), 0);
  const kept = convo.slice(plan.keepFrom);
  convo.splice(1, convo.length - 1, { role: 'user', content }, ...kept);
  const afterTokens = convo.reduce((n, m) => n + estimateLlmMsgTokens(m), 0);
  await logActivity({
    kind: 'system',
    title: 'Compacted chat (during a reply)',
    detail: `Folded ${plan.earlierTurns} earlier message(s) and ${plan.foldedSteps} step message(s) of the running reply: ~${Math.round(beforeTokens / 1000)}k → ~${Math.round(afterTokens / 1000)}k tokens`,
  });
  return { summary, llmContent, earlierTurns: plan.earlierTurns, foldedSteps: plan.foldedSteps, beforeTokens, afterTokens };
}

// 100% Append-Only Session Message Builder + Auto-Compaction at AUTO_COMPACT_AT (80%) of profile.contextLength:
// - Pins session context ONCE onto messages[0] at session start (NEVER mutated on later turns!)
// - Auto-compacts older turns into session.compactedSummary ONLY when exceeding 80% of contextLength
// - Replays exact persisted reasoning + tool_calls + tool results for 100.0% KV prefix match across turns!
export async function prepareSessionChatTurn(session, newUserText, { images = [], profile: chatProfile = null, extra = null } = {}) {
  const profile = chatProfile || await resolveSessionProfile(session);
  await compactSessionIfNeeded(session, profile);

  // The chat's workspace rides in its context too (moving the chat to another one arrives as a context update).
  const currentMap = { ...(await buildContextMap()), workspace: workspaceContext(await getWorkspace(session.workspace)) };
  let delta = '';
  if (!session.pinnedContext) {
    session.pinnedContext = formatContextMap(currentMap);
    session.lastContextMap = currentMap;
  } else {
    delta = diffContextMaps(session.lastContextMap, currentMap);
    if (delta) session.lastContextMap = currentMap;
  }

  const touch = takeTouches(session.id); // the user poked the companion since the last message
  const away = extra?.fromAgent ? '' : await awayTag(session); // nobody came back when Pond starts the turn itself
  const llmContent = `${nowTag()}\n${away ? `${away}\n` : ''}${touch ? `${touch}\n` : ''}${delta ? `<context_update>\n${delta}\n</context_update>\n\n` : ''}${newUserText}`;
  session.messages.push({
    role: 'user',
    content: newUserText,
    llmContent,
    ...(images.length ? { images } : {}),
    ...(extra || {}),
    ts: new Date().toISOString(),
  });
  if (!session.title || session.title === 'New chat') {
    session.title = String(newUserText || (images.length ? 'Image' : '')).slice(0, 60) || 'New chat';
  }
  session.updatedAt = new Date().toISOString();
  await saveSession(session);

  const windowed = sliceHistoryCacheFriendly(activeHistory(session.messages), { contextLength: profile.contextLength });
  if (profile.vision) await ensureLlmImages(windowed);
  const msgs = windowed.map((m) => toLlmMessage(m, { vision: profile.vision }));
  // The system message is byte-identical in every chat, so the instructions AND the tool list (which many chat
  // templates render after the system text) are prefix-cached across chats. Per-chat state — the context snapshot
  // and any compacted summary — rides on the first user message of the window instead.
  const head = [session.pinnedContext, session.carried || '', session.compactedSummary ? `<compacted_history>\n${session.compactedSummary}\n</compacted_history>` : '']
    .filter(Boolean).join('\n\n');
  if (head) {
    const i = msgs.findIndex((m) => m.role === 'user');
    if (i === -1) msgs.unshift({ role: 'user', content: head });
    else if (Array.isArray(msgs[i].content)) msgs[i] = { ...msgs[i], content: [{ type: 'text', text: head }, ...msgs[i].content] };
    else msgs[i] = { ...msgs[i], content: `${head}\n\n${msgs[i].content}` };
  }
  return [{ role: 'system', content: buildStaticSystemPrompt() }, ...msgs];
}

// Stateless helper (used by /api/v1/chat/completions)
export async function buildChatMessages(history) {
  const profile = await resolveProfile();
  const windowed = sliceHistoryCacheFriendly(history.filter((m) => !m?.cancelled), { contextLength: profile.contextLength });
  // Static system first (shared, cached); the live snapshot rides on the first user message.
  const msgs = windowed.map((m) => ({ role: m.role, content: m.content }));
  const live = await buildLiveContext();
  const i = msgs.findIndex((m) => m.role === 'user');
  if (live && i !== -1 && typeof msgs[i].content === 'string') msgs[i] = { ...msgs[i], content: `${live}\n\n${msgs[i].content}` };
  else if (live) msgs.unshift({ role: 'user', content: live });
  return [{ role: 'system', content: buildStaticSystemPrompt() }, ...msgs];
}

export async function buildSystemPrompt() {
  return buildStaticSystemPrompt();
}

// One streaming completion round (supports abort signal, stalled-stream watchdog & TTFT/cache logging).
// Normalized per-call metrics for plugins (event: llm_response).
function emitLlmMetrics({ profile, source, requestId, usage, ttftMs, totalMs, approxChars = 0, cacheKey = '', diff = null }) {
  const completionTokens = usage?.completion_tokens ?? Math.round(approxChars / 3.5);
  emitEvent('llm_response', {
    source,
    requestId: requestId || null,
    profile: profile.profileKey,
    model: profile.model,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens,
    reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens ?? null,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? null,
    tokensEstimated: !usage?.completion_tokens,
    ttftMs,
    totalMs,
    genMs: ttftMs == null ? null : Math.max(1, totalMs - ttftMs), // null for non-streaming calls
    prefixHash: cacheKey,
    at: Date.now(),
  });
  // Keep the last 500 calls in data/llm-metrics.json so cache misses can be diagnosed after the fact.
  const prompt = usage?.prompt_tokens ?? null;
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? null;
  const row = { at: new Date().toISOString(), source, requestId: requestId || null, model: profile.model, prompt, cached, uncached: prompt != null && cached != null ? prompt - cached : null, completion: usage?.completion_tokens ?? null, ttftMs, totalMs, prefix: cacheKey, ...(diff ? { history: diff } : {}) };
  updateJson('llm-metrics.json', [], (list) => [...(Array.isArray(list) ? list : []), row].slice(-500)).catch(() => {});
}

export async function* streamCompletion(convo, { withTools, tools = null, model = null, signal = null, source = 'chat', requestId = null, profile: pinned = null } = {}) {
  const profile = pinned || await resolveProfile({ overrideModel: model });
  const activeTools = tools || getAllTools();
  const body = buildRequestBody(profile, {
    messages: convo,
    ...(withTools && activeTools.length ? { tools: activeTools, tool_choice: 'auto' } : { tool_choice: 'none' }),
    stream: true,
  });
  // Ask for token usage on the final stream chunk (OpenAI, vLLM, SGLang, llama.cpp, Ollama support it).
  // A profile can opt out with extraBody: { "stream_options": null }.
  if (!('stream_options' in (profile.extraBody || {}))) body.stream_options = { include_usage: true };
  else if (body.stream_options == null) delete body.stream_options;
  const startedAt = Date.now();
  let firstTokenAt = 0;
  let usage = null;
  const sysPrefixHash = crypto
    .createHash('sha1')
    .update(JSON.stringify({ tools: body.tools || null, sys: convo[0]?.content || '' }))
    .digest('hex')
    .slice(0, 8);
  const diff = historyDiff(convo);

  const ac = new AbortController();
  let stallReason = '';
  const onParentAbort = () => { stallReason = 'Stopped by user'; ac.abort(); };
  if (signal) {
    if (signal.aborted) { stallReason = 'Stopped by user'; ac.abort(); }
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  // Idle watchdog: 120s max wait for first chunk, then 90s max silence between chunks
  const firstSec = CONFIG.timeouts?.firstOutputSec || 1800;
  const stallSec = CONFIG.timeouts?.stallSec || 600;
  const mins = (sec) => (sec >= 120 ? `${Math.round(sec / 60)} min` : `${sec}s`);
  let idleTimer = setTimeout(() => { stallReason = `The model gave no output for ${mins(firstSec)} (timeouts.firstOutputSec)`; ac.abort(); }, firstSec * 1000);
  const bumpWatchdog = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { stallReason = `The model stopped sending for ${mins(stallSec)} (timeouts.stallSec)`; ac.abort(); }, stallSec * 1000);
  };

  let resp;
  try {
    resp = await fetch(`${profile.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: buildRequestHeaders(profile),
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
    const why = err?.cause?.code || err?.cause?.message || '';
    throw new Error(stallReason || `${String(err?.message || err)}${why ? ` (${why})` : ''}`);
  }
  if (!resp.ok || !resp.body) {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
    const text = await resp.text().catch(() => '');
    throw new Error(`LLM request failed (${resp.status}): ${text.slice(0, 500)}`);
  }

  let content = '';
  let reasoning = '';
  let reasoningField = 'reasoning_content';
  let finish = '';
  const toolCalls = [];
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of resp.body) {
      bumpWatchdog();
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let json;
        try { json = JSON.parse(data); } catch { continue; }
        if (json.usage) usage = json.usage;
        // Some servers answer 200 and report the failure inside the stream (overloaded, rate limit, context too long).
        if (json.error && !json.choices?.length) {
          const e = json.error;
          throw new Error(`The model server reported an error: ${String((typeof e === 'string' ? e : e.message || JSON.stringify(e)) || 'unknown').slice(0, 400)}`);
        }
        if (json.choices?.[0]?.finish_reason) finish = String(json.choices[0].finish_reason);
        const delta = json.choices?.[0]?.delta;
        if (!delta) continue;
        if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
          if (!firstTokenAt) firstTokenAt = Date.now();
          reasoningField = 'reasoning_content';
          reasoning += delta.reasoning_content;
          yield { type: 'reasoning', text: delta.reasoning_content };
        } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
          if (!firstTokenAt) firstTokenAt = Date.now();
          reasoningField = 'reasoning';
          reasoning += delta.reasoning;
          yield { type: 'reasoning', text: delta.reasoning };
        }
        if (delta.content) {
          if (!firstTokenAt) firstTokenAt = Date.now();
          content += delta.content;
          yield { type: 'token', text: delta.content };
        }
        if (delta.tool_calls) {
          if (!firstTokenAt) firstTokenAt = Date.now();
          for (const tc of delta.tool_calls) {
            const i = tc.index ?? 0;
            toolCalls[i] = toolCalls[i] || { id: '', name: '', arguments: '' };
            if (tc.id) toolCalls[i].id += tc.id;
            if (tc.function?.name) toolCalls[i].name += tc.function.name;
            if (tc.function?.arguments) toolCalls[i].arguments += tc.function.arguments;
          }
        }
      }
    }
  } catch (err) {
    if (stallReason) throw new Error(stallReason);
    throw err;
  } finally {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
  const totalMs = Date.now() - startedAt;
  const ttftMs = firstTokenAt ? firstTokenAt - startedAt : totalMs;
  const cachedTok = usage?.prompt_tokens_details?.cached_tokens ?? usage?.cached_tokens ?? null;
  const ctxK = Math.round((profile.contextLength || 128000) / 1000);
  const usageStr = usage
    ? ` prompt_tok=${usage.prompt_tokens ?? '?'}/${ctxK}k${cachedTok != null ? ` cached=${cachedTok}` : ''}`
    : ` ctx=${ctxK}k`;
  // In the log: a reply cut off or filtered (finish=length …), and one with nothing in it (EMPTY).
  const empty = !content.trim() && !toolCalls.length;
  const endStr = `${finish && !['stop', 'tool_calls'].includes(finish) ? ` finish=${finish}` : ''}${empty ? (reasoning.trim() ? ' EMPTY (thinking only)' : ' EMPTY') : ''}`;
  console.log(`[LLM] ${profile.model} ttft=${ttftMs}ms total=${totalMs}ms msgs=${convo.length} sys_prefix=${sysPrefixHash}${usageStr}${endStr}`);
  emitLlmMetrics({
    profile, source, requestId, usage, ttftMs, totalMs, cacheKey: sysPrefixHash, diff,
    approxChars: content.length + reasoning.length + JSON.stringify(toolCalls || []).length,
  });
  return { content, reasoning, reasoningField, toolCalls, usage, finish };
}

// A failed model call worth making again: the connection dropped, or the server was busy or broke — not a wrong
// key, a request it refuses, a chat that is too long, a stop by the user, or a wait that already ran out.
export function transientLlmError(err) {
  const m = String(err?.message || err);
  if (/Stopped by user|\(timeouts\./.test(m)) return false;
  if (/LLM request failed \((408|409|425|429|5\d\d)\)/.test(m)) return true;
  if (/The model server reported an error/.test(m)) return !/context|too (long|large)|maximum|invalid|unauthori[sz]ed|api key|quota|billing/i.test(m);
  return /fetch failed|terminated|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR/i.test(m);
}
const EMPTY_REPLY_NUDGE = 'Your last reply had no text and no tool call. Carry on: call the tool you need, or write your answer.';
const pause = (ms, signal) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
});

// A chat's model: its own pick (session.llm), else the default.
export function resolveSessionProfile(session) {
  return resolveProfile({ profile: session?.llm?.profile || null, effort: session?.llm ? session.llm.effort : undefined });
}

export async function* streamChat(messages, { source = 'chat', maxRounds = CONFIG.maxToolRounds || 100, signal = null, requestId = null, profile: chatProfile = null, sessionId = null } = {}) {
  const convo = [...messages];
  const seenCalls = new Map();
  const recordedEntries = [];
  // Compaction during the reply: convo[turnStart] is the message that started it; convo[turnStart + 1 + k] is
  // recordedEntries[recBase + k]. Folded entries stay out of the saved chat (its summary covers them).
  let turnStart = convo.length - 1;
  let recBase = 0;
  let turnCompaction = null;
  let sentLen = 0; // convo length at the last request: what came after it isn't in the measured count yet
  // Token counts the model server reported for this turn's last request: the prompt it read plus what it wrote is
  // the chat's real size, which images and non-English text make hard to estimate. Saved with the chat.
  let measured = null;
  const noteUsage = (u) => { if (u && Number(u.prompt_tokens) > 0) measured = { promptTokens: Number(u.prompt_tokens), completionTokens: Number(u.completion_tokens) || 0, profileKey: profile.profileKey }; };
  // After every request, tell viewers the chat's real size so far (the context meter follows it during a long turn).
  const usageEvent = () => (measured ? { type: 'usage', promptTokens: measured.promptTokens, completionTokens: measured.completionTokens } : null);
  // The model is fixed for the whole turn: switching models (e.g. for another chat) mid-reply doesn't move this one.
  const profile = chatProfile || await resolveProfile();
  const visionOn = Boolean(profile.vision);
  const leaseOwner = requestId || `turn-${uid()}`; // holds the browser / Blender for this reply
  const chatTools = getAllTools({ maxSessions: profile.maxSessions });
  const toolSchemaTokens = Math.ceil(JSON.stringify(chatTools).length / 3.5);
  const toolCtx = { source, interactive: source === 'chat', owner: leaseOwner, sessionId, profileKey: profile.profileKey, effort: profile.reasoningEffort, maxSessions: profile.maxSessions };
  try {
    yield* streamChatRounds();
  } catch (err) {
    // The reply failed part-way: hand over the steps it did finish, so they are saved in the chat with the reason.
    if (!signal?.aborted) yield recordEvent();
    throw err;
  } finally {
    releaseMcpLeases(leaseOwner);
  }
  // One model call for this reply. A model server sometimes fails to answer — the connection drops, it is busy, or
  // the reply comes back with no text and no tool call — and ending the reply there leaves the user looking at
  // nothing. So the call is made up to three times: again as it was, and the last time, if the model only thought,
  // with a line asking it to carry on (for that call only; not kept in the chat). Text already on screen is never
  // repeated: a call that fails after its text began is not made again.
  async function* completeRound(opts) {
    const wait = Number(CONFIG.timeouts?.retryWaitMs) || 1500;
    const base = convo.length;
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (attempt > 1) await pause(wait * (attempt === 2 ? 1 : 3), signal);
        if (signal?.aborted) throw new Error('Stopped by user');
        let shown = false;
        let reply = null;
        const call = streamCompletion(convo, { ...opts, signal, source, requestId, profile });
        try {
          for (;;) {
            const step = await call.next();
            if (step.done) { reply = step.value; break; }
            if (step.value?.type === 'token') shown = true;
            yield step.value;
          }
        } catch (err) {
          if (signal?.aborted || shown || attempt === 3 || !transientLlmError(err)) throw err;
          console.log(`[LLM] ${profile.model} call failed (${String(err?.message || err).slice(0, 160)}) — trying again (${attempt + 1}/3)`);
          continue;
        } finally {
          await call.return?.();
        }
        if (reply.toolCalls.length || reply.content.trim()) return reply;
        if (attempt === 3) break;
        console.log(`[LLM] ${profile.model} sent an empty reply — asking again (${attempt + 1}/3)`);
        if (attempt === 2 && reply.reasoning.trim()) {
          convo.push({ role: 'assistant', content: '(no text)', [reply.reasoningField]: reply.reasoning }, { role: 'user', content: EMPTY_REPLY_NUDGE });
        }
      }
    } finally {
      convo.length = base;
    }
    throw new Error('The model sent an empty reply three times in a row (no text and no tool call).');
  }
  // Messages the user sent while this reply was running: they join the conversation at the next step.
  function* drainInjections() {
    if (!requestId) return 0;
    const list = takeInjections(requestId);
    for (const inj of list) {
      const llmContent = `${nowTag()}\n[Sent by the user while you were working — take it into account and carry on]\n${inj.text}`;
      convo.push({ role: 'user', content: llmContent });
      recordedEntries.push({ role: 'user', content: inj.text, llmContent, injected: true });
      yield { type: 'injected', text: inj.text };
    }
    return list.length;
  }
  function recordEvent() {
    return { type: 'record', entries: recordedEntries.slice(recBase), measured, ...(turnCompaction ? { compaction: turnCompaction } : {}) };
  }
  // Context nearly full in the middle of a chain of tool calls: fold, then carry on (see compactTurnConvo).
  async function* compactIfFull() {
    const ctxLen = Number(profile.contextLength) || 128000;
    // The model server's count for the last request + what was added since; without a count, an estimate.
    let used = measured ? measured.promptTokens + measured.completionTokens : toolSchemaTokens;
    for (let k = measured ? sentLen : 0; k < convo.length; k++) used += estimateLlmMsgTokens(convo[k]);
    if (used < Math.floor(ctxLen * AUTO_COMPACT_AT)) return;
    yield { type: 'compacting' };
    const r = await compactTurnConvo(convo, turnStart, { profile, sessionId, previousSummary: turnCompaction?.summary || '' });
    if (!r) return;
    recBase += r.foldedSteps;
    turnCompaction = {
      summary: r.summary,
      llmContent: r.llmContent,
      folded: (turnCompaction?.folded || 0) + r.foldedSteps,
      earlierTurns: (turnCompaction?.earlierTurns || 0) + r.earlierTurns,
    };
    turnStart = 1;
    measured = null; // the next request measures the smaller chat
    yield { type: 'compacted', beforeTokens: used, afterTokens: r.afterTokens, folded: r.foldedSteps + r.earlierTurns };
  }
  async function* streamChatRounds() {

  for (let round = 0; round < maxRounds; round++) {
    if (signal?.aborted) throw new Error('Stopped by user');
    sentLen = convo.length;
    const { content, reasoning, reasoningField, toolCalls, usage } = yield* completeRound({ withTools: true, tools: chatTools });
    noteUsage(usage);
    if (usage && measured) yield usageEvent();
    if (toolCalls.length === 0) {
      if (content.trim() || reasoning.trim()) {
        recordedEntries.push({
          role: 'assistant',
          content: content.trim(),
          ...(reasoning ? { reasoning, reasoningField } : {}),
        });
      }
      // Something the user added while this answer was being written: answer that too before finishing.
      if (requestId && round < maxRounds - 1) {
        const pendingAssistant = { role: 'assistant', content: content.trim() || null, ...(reasoning ? { [reasoningField]: reasoning } : {}) };
        const before = convo.length;
        convo.push(pendingAssistant);
        if ((yield* drainInjections()) > 0) continue;
        convo.length = before;
      }
      yield recordEvent();
      return;
    }

    const formattedCalls = toolCalls.map((t, i) => ({
      id: t.id || `call_${round}_${i}`,
      type: 'function',
      function: { name: t.name, arguments: t.arguments || '{}' },
    }));

    const assistantMsg = {
      role: 'assistant',
      content: content || null,
      ...(reasoning ? { [reasoningField]: reasoning } : {}),
      tool_calls: formattedCalls,
    };
    convo.push(assistantMsg);
    recordedEntries.push({
      role: 'assistant',
      content: content || null,
      ...(reasoning ? { reasoning, reasoningField } : {}),
      tool_calls: formattedCalls,
    });

    const roundImages = [];
    let askedUser = false; // ask_user showed choices: the reply ends after this round
    const parsedArgs = toolCalls.map((t) => { try { return JSON.parse(t.arguments || '{}'); } catch { return {}; } });
    for (let i = 0; i < toolCalls.length; i++) {
      if (signal?.aborted) throw new Error('Stopped by user');
      const t = toolCalls[i];
      const callId = formattedCalls[i].id;
      const args = parsedArgs[i];
      const key = `${t.name}:${JSON.stringify(args)}`;
      const seen = (seenCalls.get(key) || 0) + 1;
      seenCalls.set(key, seen);
      yield { type: 'tool_start', name: t.name, args };
      let result;
      if (seen >= 3) {
        result = { error: 'You already called this tool with these exact arguments. Answer the user with what you have.' };
      } else {
        try {
          result = await sanitizeToolResult(await runTool(t.name, args, toolCtx));
        } catch (err) {
          result = { error: String(err?.message || err) };
        }
      }
      const taken = takeImages(result);
      result = taken.result;
      if (taken.images.length && !visionOn && result && typeof result === 'object') result.note = 'The current model profile does not accept images, so you cannot see this image. Say so, or turn on image input for the model in Agent Hub → LLM Engine.';
      for (const img of taken.images) roundImages.push({ ...img, tool: t.name === 'use_tool' && args.tool ? `${args.group || ''} ${args.tool}`.trim() : t.name });
      result = cutToolResult(await saveBigResult(t.name, args, result));
      const serialized = serializeToolResult(result);
      if (t.name === 'ask_user' && result?.asked) askedUser = true;
      yield { type: 'tool', name: t.name, args, result };
      convo.push({ role: 'tool', tool_call_id: callId, content: serialized });
      recordedEntries.push({ role: 'tool', tool_call_id: callId, name: t.name, args, content: serialized });
    }
    // Images from this round's tools go in one message after all the tool results (the API wants tool results
    // right after the call). Stored like a user image, so the history replays byte-identically (prefix cache).
    if (roundImages.length && visionOn) {
      const entry = { role: 'user', content: `[Image${roundImages.length > 1 ? 's' : ''} from ${[...new Set(roundImages.map((x) => x.tool))].join(', ')}: ${roundImages.map((x) => x.name).join(', ')}]`, images: roundImages.map(({ url, file, mime }) => ({ url, file, mime })), toolImage: true };
      convo.push(toLlmMessage(entry, { vision: true }));
      recordedEntries.push(entry);
    }
    const injected = yield* drainInjections();
    // Waiting for the user's choice — unless they already wrote something while Pond worked.
    if (askedUser && !injected) { yield recordEvent(); return; }
    if (round < maxRounds - 1) yield* compactIfFull();
  }
  convo.push({ role: 'user', content: 'You reached the tool-call limit. Give your best final answer now.' });
  const finalRound = yield* completeRound({ withTools: false });
  noteUsage(finalRound.usage);
  if (finalRound.usage && measured) yield usageEvent();
  if (finalRound.content?.trim() || finalRound.reasoning?.trim()) {
    recordedEntries.push({
      role: 'assistant',
      content: finalRound.content.trim(),
      ...(finalRound.reasoning ? { reasoning: finalRound.reasoning, reasoningField: finalRound.reasoningField } : {}),
    });
  }
  yield recordEvent();
  }
}

// Sub-agents asked for in one reply run side by side, at most `limit` at a time (the model's "sessions at once"
// minus the session that started them); the rest wait for a free slot. Returns index -> promise of the result.
function startSubagents(calls, ctx, limit) {
  const started = new Map();
  let active = 0;
  const queue = [];
  const slot = (fn) => new Promise((resolve) => {
    const go = () => {
      active++;
      fn().then(resolve, (e) => resolve({ error: String(e?.message || e) })).finally(() => { active--; queue.shift()?.(); });
    };
    if (active < limit) go(); else queue.push(go);
  });
  calls.forEach((c, i) => { if (c.name === 'spawn_subagent') started.set(i, slot(() => runTool('spawn_subagent', c.args, ctx))); });
  return started;
}

// Non-streaming full tool-calling agent turn (used by proactive engine, cron jobs, background tasks, sub-agents, webhooks).
export async function runAgentTurn(opts) {
  const leaseOwner = `agent-${uid()}`; // holds the browser / Blender for this run
  try {
    return await runAgentTurnInner(opts, leaseOwner);
  } finally {
    releaseMcpLeases(leaseOwner);
  }
}

async function runAgentTurnInner({
  systemPrompt,
  userPrompt,
  maxRounds = 60,
  source = 'proactive',
  isSubagent = false,
  sessionId = null, // the chat this run writes into (routine / sub-agent chat): tools use its workspace
  excludeTools = [],
  model = null,
  profileKey = null, // a sub-agent uses the model of the chat that started it
  effort = undefined,
  signal = null,
  onEvent = null, // live progress (a sub-agent's chat shows it like a reply in progress)
  temperature = 0.4,
}, leaseOwner = null) {
  const agentImages = [];
  const entries = []; // the run as chat messages (a sub-agent's chat keeps them)
  const emit = (ev) => { if (onEvent) { try { onEvent(ev); } catch { /* viewer gone */ } } };
  let badCalls = 0;
  const profile = await resolveProfile({ overrideModel: model, profile: profileKey, effort });
  if (!profile.keyConfigured) throw new Error('API key not configured');
  const convo = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: /<now>|Current local time/i.test(userPrompt) ? userPrompt : `${nowTag()}\n${userPrompt}` },
  ];
  const toolTrace = [];
  const seenCalls = new Map();
  let agentSummary = ''; // set once older steps were folded (compactTurnConvo)
  let sentLen = 0;

  const tools = getAllTools({ exclude: excludeTools, maxSessions: isSubagent ? 1 : profile.maxSessions });
  const canRead = tools.some((x) => x.function?.name === 'read_file');
  const toolCtx = { source, isSubagent, sessionId, owner: leaseOwner, profileKey: profile.profileKey, effort: profile.reasoningEffort, maxSessions: isSubagent ? 1 : profile.maxSessions, signal };
  for (let round = 0; round < maxRounds; round++) {
    if (signal?.aborted) throw new Error('Stopped by user');
    sentLen = convo.length;
    const reqBody = buildRequestBody(
      profile,
      {
        messages: convo,
        ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
        stream: false,
      },
      { overrideTemp: temperature }
    );
    const callStarted = Date.now();
    const diff = historyDiff(convo);
    // Local models with big tool results can take many minutes. A sub-agent's call gets a shorter limit and one
    // retry: a model server can drop a request when several run at once, and the main chat is waiting on it.
    const stepSec = isSubagent ? (CONFIG.timeouts?.subagentStepSec || 600) : (CONFIG.timeouts?.agentStepSec || 3600);
    let resp;
    for (let attempt = 1; ; attempt++) {
      const limit = AbortSignal.timeout(stepSec * 1000);
      try {
        resp = await fetch(`${profile.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: buildRequestHeaders(profile),
          body: JSON.stringify(reqBody),
          signal: signal && AbortSignal.any ? AbortSignal.any([signal, limit]) : limit, // (AbortSignal.any: Node 20.3+; older Node stops between steps)
        });
        break;
      } catch (err) {
        if (signal?.aborted) throw new Error('Stopped by user');
        if (!limit.aborted) throw err;
        if (!isSubagent || attempt >= 2) throw new Error(`The model did not answer within ${Math.round(stepSec / 60)} min${attempt > 1 ? ' (tried twice)' : ''}.`);
        emit({ type: 'token', text: `_(No answer from the model after ${Math.round(stepSec / 60)} min — retrying.)_\n\n` });
      }
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`LLM failed (${resp.status}): ${txt.slice(0, 300)}`);
    }
    const data = await resp.json();
    const msg = data.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    {
      const totalMs = Date.now() - callStarted;
      emitLlmMetrics({ profile, source, requestId: null, usage: data.usage, ttftMs: null, totalMs, diff, approxChars: String(msg.content || '').length + JSON.stringify(toolCalls).length });
    }

    // Keep the model's thinking under the field name the server used, and send it back on every later round.
    const reasoningField = typeof msg.reasoning_content === 'string' && msg.reasoning_content ? 'reasoning_content' : 'reasoning';
    const reasoning = String(msg[reasoningField] || '');
    const thought = reasoning ? { [reasoningField]: reasoning } : {};
    const savedThought = reasoning ? { reasoning, reasoningField } : {};
    if (reasoning) emit({ type: 'reasoning', text: reasoning });
    if (toolCalls.length === 0) {
      const text = String(msg.content || '').trim();
      // A tool call written out as text (the model fumbled the format) is not a final answer: ask for a real call.
      if (/^\s*(```(json)?\s*)?\{\s*"(name|tool|function)"\s*:/.test(text) && badCalls++ < 2) {
        convo.push({ role: 'assistant', content: text, ...thought });
        convo.push({ role: 'user', content: 'That was not a valid tool call — it came through as plain text. Call the tool properly (with its exact name and JSON arguments), or give your final report if you are done.' });
        continue;
      }
      // An empty answer (all thinking, no text) is not a report: ask once for it in plain text.
      if (!text && badCalls++ < 2) {
        convo.push({ role: 'assistant', content: '(no text)', ...thought });
        convo.push({ role: 'user', content: 'Your last reply was empty. Write your final answer now as plain text.' });
        continue;
      }
      emit({ type: 'token', text });
      entries.push({ role: 'assistant', content: text, ...savedThought });
      return { content: text, toolTrace, entries };
    }

    // Same ids in what we send back and in the tool results (a server that omits ids would otherwise mismatch).
    const formattedCalls = toolCalls.map((tc, i) => ({ id: tc.id || `call_${entries.length}_${i}`, type: 'function', function: { name: tc.function?.name, arguments: tc.function?.arguments || '{}' } }));
    convo.push({
      role: 'assistant',
      content: msg.content || null,
      ...thought,
      tool_calls: formattedCalls,
    });
    if (msg.content) emit({ type: 'token', text: `${msg.content}\n\n` });
    entries.push({
      role: 'assistant',
      content: msg.content || null,
      ...savedThought,
      tool_calls: formattedCalls,
    });
    const callIds = entries[entries.length - 1].tool_calls.map((c) => c.id);

    const parsed = toolCalls.map((tc) => { try { return JSON.parse(tc.function?.arguments || '{}'); } catch { return {}; } });
    let subagents = new Map();
    if (toolCtx.maxSessions > 1 && toolCalls.some((tc) => tc.function?.name === 'spawn_subagent')) {
      releaseMcpLeases(leaseOwner);
      subagents = startSubagents(toolCalls.map((tc, i) => ({ name: tc.function?.name, args: parsed[i] })), toolCtx, toolCtx.maxSessions - 1);
    }
    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      const name = tc.function?.name;
      const args = parsed[i];
      const key = `${name}:${JSON.stringify(args)}`;
      const seen = (seenCalls.get(key) || 0) + 1;
      seenCalls.set(key, seen);
      emit({ type: 'tool_start', name, args });
      let result;
      if (subagents.has(i)) {
        result = await subagents.get(i);
      } else if (seen >= 3) {
        result = { error: 'Already called with identical arguments; finish your response now.' };
      } else {
        try {
          result = await runTool(name, args, toolCtx);
        } catch (err) {
          result = { error: String(err?.message || err) };
        }
      }
      const taken = takeImages(await sanitizeToolResult(result));
      result = taken.result;
      for (const img of taken.images) agentImages.push(img);
      result = cutToolResult(await saveBigResult(name, args, result, { canRead }));
      toolTrace.push({ name, args, result });
      const serialized = serializeToolResult(result);
      emit({ type: 'tool', name, args, result });
      entries.push({ role: 'tool', tool_call_id: callIds[i], name, args, content: serialized });
      convo.push({
        role: 'tool',
        tool_call_id: callIds[i],
        content: serialized,
      });
    }
    if (agentImages.length && profile.vision) convo.push(toLlmMessage({ role: 'user', content: '[Images from the tools above]', images: agentImages.splice(0) }, { vision: true }));
    agentImages.length = 0;
    // A long run fills the context too: fold its older steps (in memory; a sub-agent's chat keeps every step).
    if (round < maxRounds - 1) {
      const u = data.usage;
      let used = Number(u?.prompt_tokens) > 0 ? Number(u.prompt_tokens) + (Number(u.completion_tokens) || 0) : Math.ceil(JSON.stringify(tools).length / 3.5);
      for (let k = Number(u?.prompt_tokens) > 0 ? sentLen : 0; k < convo.length; k++) used += estimateLlmMsgTokens(convo[k]);
      if (used >= Math.floor((Number(profile.contextLength) || 128000) * AUTO_COMPACT_AT)) {
        emit({ type: 'compacting' });
        const r = await compactTurnConvo(convo, 1, { profile, previousSummary: agentSummary });
        if (r) { agentSummary = r.summary; emit({ type: 'compacted', beforeTokens: used, afterTokens: r.afterTokens, folded: r.foldedSteps }); }
      }
    }
  }

  // Final wrap-up without tools
  if (signal?.aborted) throw new Error('Stopped by user');
  convo.push({ role: 'user', content: 'Wrap up and produce your final concise output now.' });
  const wrapBody = buildRequestBody(profile, { messages: convo, stream: false }, { overrideTemp: temperature });
  const wrapLimit = AbortSignal.timeout((CONFIG.timeouts?.agentStepSec || 3600) * 1000);
  const resp = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: buildRequestHeaders(profile),
    body: JSON.stringify(wrapBody),
    signal: signal && AbortSignal.any ? AbortSignal.any([signal, wrapLimit]) : wrapLimit,
  });
  if (!resp.ok) return { content: '', toolTrace, entries };
  const data = await resp.json();
  const text = String(data.choices?.[0]?.message?.content || '').trim();
  emit({ type: 'token', text });
  entries.push({ role: 'assistant', content: text });
  return { content: text, toolTrace, entries };
}

// Fast single-shot JSON helper (uses fastProfile/fastModel if set, else active profile).
// One non-streaming completion; returns the raw text (reasoning blocks stripped). Background jobs use this.
export async function completeText({ system, user, maxTokens = 450, temperature = 0.25, fast = true, timeoutMs = null, source = 'background', signal = null, profileKey = null }) {
  if (signal?.aborted) throw new Error('Stopped by user');
  timeoutMs = timeoutMs ?? (CONFIG.timeouts?.backgroundSec || 600) * 1000;
  const profile = await resolveProfile(profileKey ? { fast: false, profile: profileKey } : { fast });
  if (!profile.keyConfigured) return null;
  const makeBody = (p) => buildRequestBody(
    p,
    {
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      stream: false,
    },
    { overrideTemp: temperature, overrideMaxTokens: maxTokens }
  );
  const startedAt = Date.now();
  const limit = AbortSignal.timeout(timeoutMs);
  const { resp, used } = await postCompletion(profile, {
    fast: fast && !profileKey, makeBody, signal: signal && AbortSignal.any ? AbortSignal.any([signal, limit]) : limit,
  });
  if (!resp.ok) throw new Error(`LLM call failed (${resp.status})`);
  const data = await resp.json();
  emitLlmMetrics({ profile: used, source, requestId: null, usage: data.usage, ttftMs: null, totalMs: Date.now() - startedAt, approxChars: String(data.choices?.[0]?.message?.content || '').length });
  return String(data.choices?.[0]?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}

// Parse the JSON object in a model reply: a ```json block, else the outermost {...}.
export function parseJsonReply(raw) {
  const text = String(raw || '');
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const outer = text.match(/\{[\s\S]*\}/);
  for (const cand of [...fenced.reverse(), outer?.[0]]) {
    if (!cand) continue;
    try { return JSON.parse(cand); } catch { /* try the next */ }
  }
  return null;
}

export async function completeJson({ system, user, maxTokens = 450, temperature = 0.25, fast = true, timeoutMs = null, source = 'background', signal = null, profileKey = null }) {
  const raw = await completeText({ system, user, maxTokens, temperature, fast, timeoutMs, source, signal, profileKey });
  return raw == null ? null : parseJsonReply(raw);
}

// Wire sub-agent runner into tools.js cleanly without circular import issues.
registerSubagentRunner(runAgentTurn, buildSystemPrompt);
