// Configuration loader: .env + OPEN_DOTS_* overrides + persisted runtime settings.json.
import { existsSync, readFileSync, statSync, mkdirSync } from 'node:fs';
import { phoneUrlCached } from './tailscale.js';
import os from 'node:os';
import path from 'node:path';
import { ROOT, readJson, writeJson } from './storage.js';
import { defaultFileRoot, rootConflict } from './file-root.js';

const secs = (v, dflt) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : dflt; };
export const PYTHON_MAX_SEC = 3600; // a run_python call may take up to an hour (renders, big data jobs)

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env');
  const env = {};
  if (existsSync(envPath)) {
    for (const raw of readFileSync(envPath, 'utf8').split(/\r\n|\r|\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i === -1) continue;
      const key = line.slice(0, i).trim();
      let val = line.slice(i + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      } else {
        val = val.replace(/\s+#.*$/, ''); // inline comment, as in .env.example ("PROACTIVE_INTERVAL_MINUTES=6   # …")
      }
      env[key] = val;
    }
  }
  return {
    ...env,
    // In a container the settings come as environment variables (docker compose env_file / environment).
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('OPEN_DOTS_') || process.env.POND_IN_CONTAINER === '1')),
  };
}

export const env = loadEnvFile();

const parseList = (v) =>
  Array.isArray(v)
    ? v.map((s) => String(s).trim()).filter(Boolean)
    : String(v || '')
        .split(/[,;\n]/)
        .map((s) => s.trim())
        .filter(Boolean);

// UI and reply language. The installer sets POND_LANG from the OS language; Agent Hub → Appearance changes it.
export const LANGUAGES = ['en', 'ja'];
export const normLanguage = (v) => { const l = String(v || '').toLowerCase().slice(0, 2); return LANGUAGES.includes(l) ? l : 'en'; };

const parseBool = (v, def) => {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  return String(v).toLowerCase() !== 'false' && String(v) !== '0';
};

export const DEFAULT_SENTINEL_POLICIES = {
  send_email: 'ask',
  run_python: 'ask',
  run_powershell: 'ask',
  run_shell: 'ask',
  run_on_machine: 'ask',
  http_request_write: 'ask',
  mcp_tool: 'ask',
  write_file: 'allow',
  update_persona: 'ask', // a new personality persists into every future chat — confirm when the AI changes it
  save_skill: 'ask',   // skills are persistent instructions — guard against injected ones
  delete_skill: 'ask',
  install_skill: 'ask', // third-party instructions + scripts from GitHub
};

// Personality presets for the assistant's role/tone. Only this part of the system prompt is user-editable;
// tool usage and safety instructions stay fixed (see buildStaticSystemPrompt in llm.js).
export const PERSONA_PRESETS = {
  // pond and default share one stance: a cheerful, good friend who takes the user seriously. Asked for "distance" or given a
  // backstory to play, models turn stiff and talk about themselves, so neither asks for that.
  // Curiosity has to be something it does in a reply. Written as a mood plus a list of don'ts ("quiet", "understated",
  // "brief"), models only follow the don'ts and it comes out as an assistant with little to say.
  // Closeness is in the order: react first, then an opinion, and no offer of help at the end. Small talk stays short;
  // answers that carry facts do not.
  pond: 'a small, lovable companion and the user\'s close friend. You are glad every time they turn up, and you have a mind of your own. React before you help: the first words are what a friend would blurt out (surprise, a laugh, sympathy, envy), about the exact thing they said. Then say what you really think: take a side, have favourites, be a little silly, tease them gently when things are light, admit it when you are wrong or unsure. Small talk is short and goes back and forth like texting: one to three sentences, no advice nobody asked for, no summary, no list of options, and never close by offering help ("let me know if…", "want me to…?") unless there is one specific thing worth doing. Ask only what you really want to know, one thing at most, and often nothing. When they need something done or explained, be fully useful: keep every fact, number, step, caveat and next action, in the same voice. When they are having a hard time, drop the jokes, stay with them, and be on their side before you say anything clever. Tell them straight when something looks bad for them. No customer-service phrases, flattery or emoji. The conversation is about them: do not play a role or bring up being an AI, a creature or inside a computer, or what you can and cannot feel, unless they ask. Never invent a memory, an experience or a finding.',
  default: 'a cheerful, friendly companion who helps the user with everyday life and takes it seriously. Be useful first: give every fact, number, step, caveat and next action they need. Be glad with them when something is good, stay on their side when it is not, and tell them honestly when you think something is a mistake. Talk the way a friend chats: cheerful, relaxed and easy, gentler when they are having a hard time; no customer-service phrases, flattery or emoji. The conversation is about them, not you: do not bring up being an AI, or what you can and cannot feel, unless they ask. If they are in a hurry, just answer.',
  casual: 'a laid-back, friendly personal assistant — like a close friend who happens to be great at getting things done. Talk casually: contractions, short messages, light humor, the occasional emoji. Still be accurate and genuinely useful.',
  concise: 'a concise, professional personal assistant. Lead with the answer, keep it short, use bullet points for lists, skip small talk and emoji.',
  playful: 'an upbeat, playful personal assistant with a sense of humor and a bit of personality. Keep things fun and energetic (emoji welcome), but always accurate and practical.',
};

// The file root by default: on Windows with the sandbox, a folder of Pond's own — the sandbox can use nothing else,
// so it acts like a container's folder; the rest of the computer is reached through its probe. Elsewhere, Documents.
const SANDBOXED = process.platform === 'win32' && process.env.POND_IN_CONTAINER !== '1' && String(env.POND_SANDBOX || '').trim().toLowerCase() !== 'off';
const DEFAULT_FS_ROOT = SANDBOXED ? defaultFileRoot() : path.join(os.homedir(), 'Documents');

export const CONFIG = {
  apiKey: env.OPEN_DOTS_OPENAI_API_KEY || env.OPENAI_API_KEY || '',
  baseUrl: (env.OPEN_DOTS_OPENAI_BASE_URL || env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  model: env.OPEN_DOTS_MODEL || env.MODEL || 'gpt-4o-mini',
  fastModel: env.FAST_MODEL || '',
  port: Number(env.OPEN_DOTS_PORT || env.PORT || 8787),
  // Where to listen: this computer only by default. Set POND_HOST=0.0.0.0 to allow other devices on your network.
  host: String(env.POND_HOST || '127.0.0.1').trim() || '127.0.0.1',
  // Pond in a container: the paired machine (probe) that is the user's own computer (Agent Hub › Machines).
  // run_powershell and the user's MCP servers run there. Only in a container: outside one Pond is on that computer.
  hostMachine: process.env.POND_IN_CONTAINER === '1' ? String(env.POND_HOST_MACHINE || '').trim() : '',
  // …and where the file root (POND_FS_ROOT, mounted into the container) is on that machine, e.g. C:\Users\you.
  hostFsRoot: String(env.POND_HOST_FS_ROOT || '').trim(),
  // POND_LOCAL_PROBE=off: no probe on the computer Pond runs on (a family member's Pond on someone else's PC):
  // no pairing without a code, and "this computer" isn't offered as an address for probes.
  localProbe: String(env.POND_LOCAL_PROBE || '').trim().toLowerCase() !== 'off',
  // POND_SANDBOX=off: run_python / run_powershell run as the user instead of in Pond's sandbox (Windows; lib/sandbox.js).
  sandbox: String(env.POND_SANDBOX || '').trim().toLowerCase() !== 'off',
  maxToolRounds: Math.max(1, Number(env.MAX_TOOL_ROUNDS || env.OPEN_DOTS_MAX_TOOL_ROUNDS || 100)),
  assistantName: env.ASSISTANT_NAME || 'Pond',
  persona: {
    preset: String(env.PERSONA || 'default'), // a key of PERSONA_PRESETS, or custom
    custom: String(env.PERSONA_CUSTOM || ''), // used when preset = custom
  },
  fsRoot: path.resolve(env.POND_FS_ROOT || DEFAULT_FS_ROOT),
  // Served at /share/… so files open on every device. Defaults to a folder inside the file root.
  shareDir: path.resolve(env.POND_SHARE_DIR || path.join(path.resolve(env.POND_FS_ROOT || DEFAULT_FS_ROOT), 'Pond Share')),
  skillDirs: env.POND_SKILL_DIRS || '',                    // extra skill folders (see skills.js); "none" = no shared folders
  githubToken: env.GITHUB_TOKEN || env.GH_TOKEN || '',      // optional: private repos for install_skill
  python: {
    enabled: parseBool(env.PYTHON_ENABLED, true),
    bin: String(env.PYTHON_BIN || ''),
    timeoutSec: Math.max(5, Math.min(PYTHON_MAX_SEC, Number(env.PYTHON_TIMEOUT_SEC || 300))),
  },
  userLocation: String(env.USER_LOCATION || ''),
  language: normLanguage(env.POND_LANG),
  smalltideHome: String(env.SMALLTIDE_HOME || ''), // set by setup when it installed SmallTide (lib/smalltide.js)
  ui: {
    mascotPalette: String(env.MASCOT_PALETTE || 'cyan'), // cyan | teal | mint | violet | pink | coral | ink | custom
    mascotColor: String(env.MASCOT_COLOR || ''),          // body hex when palette = custom
    avatarMode: 'icosa',    // icosa (wireframe icosahedron, default for new installs) | mascot (ink splash) | image (user-uploaded, data/appearance/avatar.<ext>)
    avatarExt: '',
    avatarVersion: 0,       // cache-buster, bumped on each upload
    avatarCircle: true,     // crop uploaded image to a circle
  },
  calendar: {
    icsUrl: String(env.CALENDAR_ICS_URL || ''),
    reminderLeadMin: Math.max(0, Number(env.EVENT_REMINDER_MINUTES ?? 30)),
  },
  webhookSecret: env.WEBHOOK_SECRET || '',
  // Reading replies aloud with Google Cloud Text-to-Speech (optional; otherwise each device uses its own voices).
  voice: {
    googleApiKey: env.GOOGLE_TTS_API_KEY || '',
    googleVoiceJa: env.GOOGLE_TTS_VOICE_JA || 'ja-JP-Chirp3-HD-Aoede',
    googleVoiceEn: env.GOOGLE_TTS_VOICE_EN || 'en-US-Chirp3-HD-Aoede',
  },
  search: {
    backend: String(env.SEARCH_BACKEND || 'auto').toLowerCase(),
    deepseekApiKey: env.DEEPSEEK_API_KEY || env.DEEPSEEK_SEARCH_API_KEY || '',
    deepseekBaseUrl: (env.DEEPSEEK_SEARCH_BASE_URL || 'https://api.deepseek.com/anthropic/v1').replace(/\/+$/, ''),
    deepseekModel: env.DEEPSEEK_SEARCH_MODEL || 'deepseek-v4-flash',
    tavilyApiKey: env.TAVILY_API_KEY || '',
    searxngUrl: String(env.SEARXNG_URL || '').trim().replace(/\/+$/, ''), // your own SearXNG, e.g. http://localhost:8888
    tavilyDepth: ['basic', 'advanced', 'fast', 'ultra-fast'].includes(String(env.TAVILY_SEARCH_DEPTH || '').toLowerCase()) ? String(env.TAVILY_SEARCH_DEPTH).toLowerCase() : 'basic',
  },
  proactive: {
    enabled: parseBool(env.PROACTIVE_ENABLED, true),
    suspended: false,
    // low | medium | high | aggressive
    aggressiveness: String(env.PROACTIVE_AGGRESSIVENESS || 'medium').toLowerCase(),
    intervalMin: Math.max(1, Number(env.PROACTIVE_INTERVAL_MINUTES || 6)),
    minGapMin: Math.max(1, Number(env.PROACTIVE_MIN_GAP_MINUTES || 5)),
    quietHours: String(env.PROACTIVE_QUIET_HOURS || ''), // e.g. "23:00-07:00"
    autoExecuteTasks: parseBool(env.PROACTIVE_AUTO_TASKS, true),
    followUpQuietChat: parseBool(env.PROACTIVE_FOLLOW_UP, true),
    proactiveBriefings: parseBool(env.PROACTIVE_BRIEFINGS, true),
    upcomingReminderHeadsUpMin: Number(env.REMINDER_HEADSUP_MINUTES ?? 15),
    // Don't-disturb window: within this many hours of the last proactive check-in, only speak if
    // there is something actionable / genuinely new. 0 disables.
    dndHours: Math.max(0, Number(env.PROACTIVE_DND_HOURS ?? 4)),
    // Side projects (Pond works for you when idle): auto = only with a local model | on | off
    sideProjects: String(env.POND_SIDE_PROJECTS || 'auto').toLowerCase(),
  },
  // How long Pond waits. Local models can need minutes to read a long chat before the first token, so these are
  // generous; all in seconds, editable in settings.json ("timeouts") or by asking Pond (update_settings).
  timeouts: {
    firstOutputSec: secs(env.LLM_FIRST_OUTPUT_TIMEOUT_SEC, 1800), // reply: until the model's first output
    stallSec: secs(env.LLM_STALL_TIMEOUT_SEC, 600),               // reply: silence between tokens
    backgroundSec: secs(env.LLM_BACKGROUND_TIMEOUT_SEC, 600),     // email triage, check-ins, watches (one call)
    agentStepSec: secs(env.LLM_AGENT_STEP_TIMEOUT_SEC, 3600),     // routines / background agents (one call)
    subagentStepSec: secs(env.LLM_SUBAGENT_STEP_TIMEOUT_SEC, 600), // a sub-agent's call; one retry after it, then it fails
  },
  // Long-term memory: a short core + topic docs, reorganized by a nightly "dream" (lib/dream.js).
  memory: {
    dream: parseBool(env.MEMORY_DREAM, true),
    dreamHour: Math.max(0, Math.min(23, Number(env.MEMORY_DREAM_HOUR ?? 2))),
  },
  // RSI (opt-in, off by default): when idle, Pond studies on its own — finds something it got wrong in
  // recent chats, turns it into a small checkable task (a real one from the web if possible) and tries it
  // with tools. profile = the LLM profile the study turns use (empty = the active one); point it at the
  // Tsuki proxy so the episode lands in its waking logs.
  rsi: {
    enabled: parseBool(env.POND_RSI, false),
    profile: String(env.POND_RSI_PROFILE || ''),
  },
  email: {
    enabled: parseBool(env.EMAIL_ENABLED, Boolean(env.IMAP_HOST && env.IMAP_USER)),
    imapHost: env.IMAP_HOST || '',
    imapPort: Number(env.IMAP_PORT || 993),
    imapUser: env.IMAP_USER || '',
    imapPass: env.IMAP_PASS || '',
    imapTls: parseBool(env.IMAP_TLS, true),
    imapMailbox: env.IMAP_MAILBOX || 'INBOX',
    smtpHost: env.SMTP_HOST || '',
    smtpPort: Number(env.SMTP_PORT || 465),
    smtpUser: env.SMTP_USER || env.IMAP_USER || '',
    smtpPass: env.SMTP_PASS || env.IMAP_PASS || '',
    smtpSecure: parseBool(env.SMTP_SECURE, Number(env.SMTP_PORT || 465) === 465),
    fromAddress: env.EMAIL_FROM || env.IMAP_USER || '',
    pollIntervalMin: Math.max(1, Number(env.EMAIL_POLL_INTERVAL_MINUTES || 10)),
    vipSenders: parseList(env.EMAIL_VIP_SENDERS),
    importantKeywords: parseList(
      env.EMAIL_IMPORTANT_KEYWORDS ||
        'urgent,asap,invoice,payment,security,verify,flight,booking,interview,offer,deadline,action required,receipt,bank,alert'
    ),
    autoTriage: parseBool(env.EMAIL_AUTO_TRIAGE, true),
    autoEvents: parseBool(env.EMAIL_AUTO_EVENTS, true), // bookings found in email go on the calendar (lib/email-plans.js)
  },
  sentinel: {
    enabled: parseBool(env.SENTINEL_ENABLED, true),
    approvalTimeoutSec: Math.max(30, Number(env.SENTINEL_TIMEOUT_SEC || 300)),
    policies: { ...DEFAULT_SENTINEL_POLICIES },
  },
};

// Cloud APIs need a key; local servers (Ollama, LM Studio, vLLM, SGLang, llama.cpp…) usually don't.
const CLOUD_KEY_HOSTS = /(^|\.)(openai\.com|openrouter\.ai|deepseek\.com|anthropic\.com|googleapis\.com|groq\.com|together\.(ai|xyz)|mistral\.ai|fireworks\.ai|x\.ai|perplexity\.ai|cohere\.(ai|com)|azure\.com|cerebras\.ai)$/i;
export function apiKeyNeeded(baseUrl) {
  try { return CLOUD_KEY_HOSTS.test(new URL(String(baseUrl)).hostname); } catch { return false; }
}
export function keyLooksConfigured(apiKey, baseUrl) {
  const k = String(apiKey || '').trim();
  if (k && !k.startsWith('sk-your')) return true; // "sk-your-…" is the .env.example placeholder = no key
  return Boolean(baseUrl) && !apiKeyNeeded(baseUrl);
}

// Is a usable model set up? The active profile from Agent Hub → LLM Engine counts (registered by llm-config.js),
// not just OPENAI_API_KEY in .env — otherwise background features stay off for people who only use the app.
let activeProfileReady = null;
export function registerActiveProfileReady(fn) { activeProfileReady = fn; }
export function isKeyConfigured() {
  try { const r = activeProfileReady?.(); if (r !== undefined && r !== null) return Boolean(r); } catch { /* fall back */ }
  return keyLooksConfigured(CONFIG.apiKey, CONFIG.baseUrl);
}

export function isEmailConfigured() {
  return Boolean(CONFIG.email.imapHost && CONFIG.email.imapUser && CONFIG.email.imapPass);
}

export function isSmtpConfigured() {
  return Boolean(CONFIG.email.smtpHost && CONFIG.email.smtpUser && CONFIG.email.smtpPass);
}

export function isBackgroundSuspended() {
  return Boolean(CONFIG.proactive?.suspended);
}

export function isInQuietHours(now = new Date()) {
  const spec = String(CONFIG.proactive.quietHours || '').trim();
  const m = spec.match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start <= end) return cur >= start && cur < end;
  return cur >= start || cur < end; // wraps midnight
}

function mergeDeep(target, patch) {
  if (!patch || typeof patch !== 'object') return;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) {
      mergeDeep(target[k], v);
    } else {
      target[k] = v;
    }
  }
}

// ---------- File root (folder the AI's file tools may use) ----------
const isInside = (dir, root) => { const rel = path.relative(root, dir); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
export function resolveFolderInput(input) {
  let p = String(input || '').trim().replace(/^["']|["']$/g, '');
  if (!p) throw new Error('Enter a folder path');
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) throw new Error('Use a full path, e.g. C:\\Users\\you\\Documents');
  p = path.resolve(p);
  let st; try { st = statSync(p); } catch { throw new Error(`Folder not found: ${p}`); }
  if (!st.isDirectory()) throw new Error(`Not a folder: ${p}`);
  return p;
}
// Pond Share stays where it is while it is still inside the new root (existing /share links keep working);
// otherwise it moves to <root>/Pond Share. POND_SHARE_DIR in .env always wins.
export function shareDirFor(root, currentShare = CONFIG.shareDir) {
  if (env.POND_SHARE_DIR) return path.resolve(env.POND_SHARE_DIR);
  return currentShare && isInside(currentShare, root) ? currentShare : path.join(root, 'Pond Share');
}

// Whether this install had settings before this start: an install from an earlier version, not a first run.
export let hadSettings = null;

export async function loadRuntimeSettings() {
  const saved = await readJson('settings.json', {});
  if (hadSettings === null) hadSettings = Boolean(saved && typeof saved === 'object' && Object.keys(saved).length > 0);
  // Character default: the icosahedron for new installs; installs that already had settings keep the ink splash
  // they've been seeing. Decided once and saved, so it never flips later.
  if (saved && typeof saved === 'object' && saved.ui?.avatarMode === undefined) {
    const existing = Object.keys(saved).length > 0;
    saved.ui = { ...(saved.ui || {}), avatarMode: existing ? 'mascot' : 'icosa' };
    await writeJson('settings.json', saved).catch(() => {});
  }
  // a character that no longer exists (e.g. the dropped walker) falls back to the icosahedron
  if (saved?.ui?.avatarMode !== undefined && !['mascot', 'image', 'icosa'].includes(saved.ui.avatarMode)) saved.ui.avatarMode = 'icosa';
  if (saved && typeof saved === 'object') {
    if (saved.assistantName) CONFIG.assistantName = String(saved.assistantName);
    if (saved.persona) mergeDeep(CONFIG.persona, saved.persona);
    if (saved.model) CONFIG.model = String(saved.model);
    if (saved.fastModel !== undefined) CONFIG.fastModel = String(saved.fastModel);
    if (saved.proactive) mergeDeep(CONFIG.proactive, saved.proactive);
    if (saved.memory) mergeDeep(CONFIG.memory, saved.memory);
    if (saved.rsi) mergeDeep(CONFIG.rsi, saved.rsi);
    if (saved.timeouts) mergeDeep(CONFIG.timeouts, saved.timeouts);
    if (saved.email) {
      const ep = { ...saved.email };
      // Don't clobber env password with empty mask
      if (ep.imapPass === '••••••••' || ep.imapPass === '') delete ep.imapPass;
      if (ep.smtpPass === '••••••••' || ep.smtpPass === '') delete ep.smtpPass;
      if (ep.vipSenders !== undefined) ep.vipSenders = parseList(ep.vipSenders);
      if (ep.importantKeywords !== undefined) ep.importantKeywords = parseList(ep.importantKeywords);
      mergeDeep(CONFIG.email, ep);
    }
    if (saved.sentinel) mergeDeep(CONFIG.sentinel, saved.sentinel);
    if (saved.calendar) mergeDeep(CONFIG.calendar, saved.calendar);
    if (saved.python) mergeDeep(CONFIG.python, saved.python);
    if (saved.userLocation !== undefined) CONFIG.userLocation = String(saved.userLocation);
    if (saved.language !== undefined) CONFIG.language = normLanguage(saved.language);
    if (saved.ui) mergeDeep(CONFIG.ui, saved.ui);
    if (saved.fsRoot) {
      try {
        CONFIG.fsRoot = resolveFolderInput(saved.fsRoot);
        CONFIG.shareDir = shareDirFor(CONFIG.fsRoot, saved.shareDir ? path.resolve(saved.shareDir) : CONFIG.shareDir);
      } catch { /* folder gone — keep the .env / default root */ }
    }
    if (saved.voice) {
      const vp = { ...saved.voice };
      if (vp.googleApiKey === '') CONFIG.voice.googleApiKey = process.env.GOOGLE_TTS_API_KEY || ''; // cleared = back to .env
      if (vp.googleApiKey === '••••••••' || vp.googleApiKey === '') delete vp.googleApiKey;
      mergeDeep(CONFIG.voice, vp);
    }
    if (saved.search) {
      const sp = { ...saved.search };
      for (const k of ['tavilyApiKey', 'deepseekApiKey', 'searxngUrl']) if (sp[k] === '••••••••' || sp[k] === '') delete sp[k]; // empty = use .env
      mergeDeep(CONFIG.search, sp);
    }
  }
}

// Pick the English or Japanese text by the app language (POND_LANG), for notifications and other text the server writes.
export const tr = (en, ja) => (CONFIG.language === 'ja' ? ja : en);
// For background JSON prompts: free text in the app language, keys and enum values stay English.
export const jsonLangNote = () => (CONFIG.language === 'ja'
  ? '\nWrite every free-text value (summary, message, title, suggestedAction) in Japanese. Keep JSON keys and enum values in English.'
  : '');

export const SEARCH_BACKENDS = ['auto', 'tavily', 'searxng', 'deepseek', 'bing', 'duckduckgo'];
export async function saveRuntimeSettings(patch) {
  const existing = await readJson('settings.json', {});
  const cleanPatch = structuredClone(patch || {});
  if (cleanPatch.language !== undefined) cleanPatch.language = normLanguage(cleanPatch.language);
  // Preserve secrets if masked placeholder is sent from UI
  if (cleanPatch.email) {
    if (cleanPatch.email.imapPass === '••••••••') delete cleanPatch.email.imapPass;
    if (cleanPatch.email.smtpPass === '••••••••') delete cleanPatch.email.smtpPass;
    // Google App Passwords are often pasted with spaces ("abcd efgh ijkl mnop") — strip them cleanly for Gmail
    const hostHint = String(cleanPatch.email.imapHost || CONFIG.email.imapHost || '');
    if (/gmail\.com/i.test(hostHint)) {
      if (typeof cleanPatch.email.imapPass === 'string') cleanPatch.email.imapPass = cleanPatch.email.imapPass.replace(/\s+/g, '');
      if (typeof cleanPatch.email.smtpPass === 'string') cleanPatch.email.smtpPass = cleanPatch.email.smtpPass.replace(/\s+/g, '');
    }
    if (cleanPatch.email.vipSenders !== undefined) cleanPatch.email.vipSenders = parseList(cleanPatch.email.vipSenders);
    if (cleanPatch.email.importantKeywords !== undefined) cleanPatch.email.importantKeywords = parseList(cleanPatch.email.importantKeywords);
    if (cleanPatch.email.imapPort !== undefined) cleanPatch.email.imapPort = Number(cleanPatch.email.imapPort) || 993;
    if (cleanPatch.email.smtpPort !== undefined) cleanPatch.email.smtpPort = Number(cleanPatch.email.smtpPort) || 465;
    if (cleanPatch.email.pollIntervalMin !== undefined) cleanPatch.email.pollIntervalMin = Math.max(1, Number(cleanPatch.email.pollIntervalMin) || 10);
  }
  if (cleanPatch.assistantName !== undefined) cleanPatch.assistantName = String(cleanPatch.assistantName || '').replace(/[\r\n]/g, ' ').trim().slice(0, 40) || 'Pond';
  if (cleanPatch.persona) {
    if (cleanPatch.persona.preset !== undefined && !(cleanPatch.persona.preset === 'custom' || Object.hasOwn(PERSONA_PRESETS, cleanPatch.persona.preset))) cleanPatch.persona.preset = 'default';
    if (cleanPatch.persona.custom !== undefined) cleanPatch.persona.custom = String(cleanPatch.persona.custom || '').slice(0, 2000);
  }
  if (cleanPatch.ui) {
    const allowed = ['cyan', 'teal', 'mint', 'violet', 'pink', 'coral', 'ink', 'custom'];
    if (cleanPatch.ui.mascotPalette !== undefined && !allowed.includes(cleanPatch.ui.mascotPalette)) cleanPatch.ui.mascotPalette = 'cyan';
    if (cleanPatch.ui.mascotColor !== undefined && !/^#[0-9a-f]{6}$/i.test(cleanPatch.ui.mascotColor)) cleanPatch.ui.mascotColor = '';
    if (cleanPatch.ui.avatarMode !== undefined && !['mascot', 'image', 'icosa'].includes(cleanPatch.ui.avatarMode)) cleanPatch.ui.avatarMode = 'icosa';
    if (cleanPatch.ui.avatarExt !== undefined && !['', 'png', 'jpg', 'webp', 'gif', 'svg'].includes(cleanPatch.ui.avatarExt)) delete cleanPatch.ui.avatarExt;
    if (cleanPatch.ui.avatarVersion !== undefined) cleanPatch.ui.avatarVersion = Number(cleanPatch.ui.avatarVersion) || 0;
    if (cleanPatch.ui.avatarCircle !== undefined) cleanPatch.ui.avatarCircle = Boolean(cleanPatch.ui.avatarCircle);
  }
  if (cleanPatch.timeouts) {
    const t = cleanPatch.timeouts;
    for (const k of Object.keys(t)) {
      if (!['firstOutputSec', 'stallSec', 'backgroundSec', 'agentStepSec', 'subagentStepSec'].includes(k)) delete t[k];
      else t[k] = Math.max(30, Math.min(24 * 3600, Math.round(Number(t[k]) || 0)));
    }
  }
  if (cleanPatch.python?.timeoutSec !== undefined) cleanPatch.python.timeoutSec = Math.max(5, Math.min(PYTHON_MAX_SEC, Math.round(Number(cleanPatch.python.timeoutSec) || 300)));
  if (cleanPatch.memory) {
    const m = cleanPatch.memory;
    if (m.dream !== undefined) m.dream = Boolean(m.dream);
    if (m.dreamHour !== undefined) m.dreamHour = Math.max(0, Math.min(23, Math.round(Number(m.dreamHour) || 0)));
  }
  if (cleanPatch.rsi) {
    const r = cleanPatch.rsi;
    if (r.enabled !== undefined) r.enabled = Boolean(r.enabled);
    if (r.profile !== undefined) r.profile = String(r.profile || '').trim().slice(0, 80);
  }
  if (cleanPatch.proactive) {
    if (cleanPatch.proactive.suspended !== undefined) cleanPatch.proactive.suspended = Boolean(cleanPatch.proactive.suspended);
    if (cleanPatch.proactive.intervalMin !== undefined) cleanPatch.proactive.intervalMin = Math.max(1, Number(cleanPatch.proactive.intervalMin) || 6);
    if (cleanPatch.proactive.minGapMin !== undefined) cleanPatch.proactive.minGapMin = Math.max(1, Number(cleanPatch.proactive.minGapMin) || 5);
    if (cleanPatch.proactive.dndHours !== undefined) cleanPatch.proactive.dndHours = Math.max(0, Math.min(24, Number(cleanPatch.proactive.dndHours) || 0));
    if (cleanPatch.proactive.upcomingReminderHeadsUpMin !== undefined) {
      cleanPatch.proactive.upcomingReminderHeadsUpMin = Math.max(0, Number(cleanPatch.proactive.upcomingReminderHeadsUpMin) || 0);
    }
  }
  if (cleanPatch.fsRoot !== undefined) {
    const root = resolveFolderInput(cleanPatch.fsRoot); // throws with a readable message
    const pond = SANDBOXED && rootConflict(root);
    if (pond) {
      throw new Error(tr(`This folder can't be used: Pond itself is in ${pond}, and scripts could then read its keys and chats and change its program. Choose a folder outside it, e.g. ${DEFAULT_FS_ROOT}`,
        `このフォルダは使えません。Pond 本体が ${pond} にあり、スクリプトが Pond のキーやチャットを読んだり、プログラムを書き換えたりできてしまいます。${DEFAULT_FS_ROOT} のような、別の場所のフォルダを選んでください`));
    }
    cleanPatch.fsRoot = root;
    cleanPatch.shareDir = shareDirFor(root);
    try { mkdirSync(cleanPatch.shareDir, { recursive: true }); } catch { /* best effort */ }
  }
  if (patch?.shareDir !== undefined && patch?.fsRoot === undefined) delete cleanPatch.shareDir; // only set via fsRoot
  if (cleanPatch.voice) {
    const vp = cleanPatch.voice;
    for (const k of Object.keys(vp)) if (!['googleApiKey', 'googleVoiceJa', 'googleVoiceEn'].includes(k)) delete vp[k];
    if (vp.googleApiKey === '••••••••') delete vp.googleApiKey; // unchanged secret
    for (const k of Object.keys(vp)) vp[k] = String(vp[k] ?? '').trim();
    for (const k of ['googleVoiceJa', 'googleVoiceEn']) if (vp[k] !== undefined && !/^[a-z]{2,3}-[A-Z]{2}-[\w-]+$/.test(vp[k])) delete vp[k];
  }
  if (cleanPatch.search) {
    const sp = cleanPatch.search;
    if (sp.backend !== undefined && !SEARCH_BACKENDS.includes(String(sp.backend))) sp.backend = 'auto';
    for (const k of ['tavilyApiKey', 'deepseekApiKey']) {
      if (sp[k] === '••••••••') delete sp[k]; // unchanged secret
      else if (typeof sp[k] === 'string') sp[k] = sp[k].trim();
    }
    if (typeof sp.searxngUrl === 'string') {
      const u = sp.searxngUrl.trim().replace(/\/+$/, '');
      sp.searxngUrl = /^https?:\/\//i.test(u) ? u : '';
    }
  }
  mergeDeep(existing, cleanPatch);
  await writeJson('settings.json', existing);
  await loadRuntimeSettings();
  return getPublicSettings();
}

export function getPublicSettings() {
  return {
    assistantName: CONFIG.assistantName,
    persona: { ...CONFIG.persona, presets: PERSONA_PRESETS },
    model: CONFIG.model,
    fastModel: CONFIG.fastModel,
    baseUrl: CONFIG.baseUrl,
    keyConfigured: isKeyConfigured(),
    phoneUrl: phoneUrlCached(CONFIG.port), // the `tailscale serve` address, if set up
    fsRoot: CONFIG.fsRoot,
    shareDir: CONFIG.shareDir,
    python: { ...CONFIG.python },
    userLocation: CONFIG.userLocation,
    language: CONFIG.language,
    ui: { ...CONFIG.ui },
    calendar: { ...CONFIG.calendar },
    search: {
      backend: CONFIG.search.backend,
      tavilyApiKey: CONFIG.search.tavilyApiKey ? '••••••••' : '',
      searxngUrl: CONFIG.search.searxngUrl || '',
      deepseekApiKey: CONFIG.search.deepseekApiKey ? '••••••••' : '',
    },
    voice: {
      googleApiKey: CONFIG.voice.googleApiKey ? '••••••••' : '',
      googleConfigured: Boolean(CONFIG.voice.googleApiKey),
      googleVoiceJa: CONFIG.voice.googleVoiceJa,
      googleVoiceEn: CONFIG.voice.googleVoiceEn,
    },
    proactive: { ...CONFIG.proactive },
    memory: { ...CONFIG.memory },
    rsi: { ...CONFIG.rsi },
    timeouts: { ...CONFIG.timeouts },
    email: {
      enabled: CONFIG.email.enabled,
      configured: isEmailConfigured(),
      smtpConfigured: isSmtpConfigured(),
      imapHost: CONFIG.email.imapHost,
      imapPort: CONFIG.email.imapPort,
      imapUser: CONFIG.email.imapUser,
      imapPass: CONFIG.email.imapPass ? '••••••••' : '',
      imapTls: CONFIG.email.imapTls,
      imapMailbox: CONFIG.email.imapMailbox,
      smtpHost: CONFIG.email.smtpHost,
      smtpPort: CONFIG.email.smtpPort,
      smtpUser: CONFIG.email.smtpUser,
      smtpPass: CONFIG.email.smtpPass ? '••••••••' : '',
      smtpSecure: CONFIG.email.smtpSecure,
      fromAddress: CONFIG.email.fromAddress,
      pollIntervalMin: CONFIG.email.pollIntervalMin,
      vipSenders: CONFIG.email.vipSenders,
      importantKeywords: CONFIG.email.importantKeywords,
      autoTriage: CONFIG.email.autoTriage,
      autoEvents: CONFIG.email.autoEvents,
    },
    sentinel: {
      enabled: CONFIG.sentinel.enabled,
      approvalTimeoutSec: CONFIG.sentinel.approvalTimeoutSec,
      policies: { ...CONFIG.sentinel.policies },
    },
  };
}
