// Login for Pond: one owner, one password. Everything that reads or changes your data needs a signed-in browser
// (cookie) or the API token (Authorization: Bearer …). Stored in data/auth.json: the password only as a scrypt
// hash, sessions only as SHA-256 hashes of their cookies, and the API token as-is (it's shown in Agent Hub).
// Zero dependencies: node:crypto and node:fs only, so setup and the reset script can use it without the server.
import { scrypt, randomBytes, randomInt, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, statSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Same rule as lib/storage.js (kept here so scripts can load this file without the rest of Pond).
const DATA = process.env.OPEN_DOTS_DATA_DIR ? path.resolve(process.env.OPEN_DOTS_DATA_DIR) : path.join(ROOT, 'data');
export const AUTH_FILE = path.join(DATA, 'auth.json');

const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };
const SESSION_DAYS = 180;
const SESSION_MAX = 50; // oldest sessions are dropped past this
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

// ---------- the file ----------
let cache = null; // { mtimeMs, data }
export function loadAuth() {
  let st = null;
  try { st = statSync(AUTH_FILE); } catch { cache = null; return null; }
  if (cache && cache.mtimeMs === st.mtimeMs) return cache.data;
  try {
    const data = JSON.parse(readFileSync(AUTH_FILE, 'utf8'));
    if (!Array.isArray(data.sessions)) data.sessions = [];
    cache = { mtimeMs: st.mtimeMs, data };
    return data;
  } catch { return null; }
}
function saveAuth(data) {
  mkdirSync(DATA, { recursive: true });
  const tmp = `${AUTH_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, AUTH_FILE);
  try { cache = { mtimeMs: statSync(AUTH_FILE).mtimeMs, data }; } catch { cache = null; }
}

// ---------- passwords ----------
export function generatePassword() {
  const pick = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${pick()}-${pick()}-${pick()}-${pick()}`; // ~79 bits, easy to type on a phone
}
export function generateApiToken() { return `pond_${randomBytes(24).toString('base64url')}`; }

function scryptAsync(pw, salt, p) {
  return new Promise((resolve, reject) => scrypt(String(pw).normalize('NFKC'), salt, p.keylen, { N: p.N, r: p.r, p: p.p, maxmem: 256 * p.N * p.r }, (err, key) => (err ? reject(err) : resolve(key))));
}
async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, SCRYPT);
  return { algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen, salt: salt.toString('base64'), hash: key.toString('base64'), changedAt: Date.now() };
}
async function verifyPassword(pw, rec) {
  if (!rec?.hash || !rec?.salt) return false;
  const want = Buffer.from(rec.hash, 'base64');
  const got = await scryptAsync(pw, Buffer.from(rec.salt, 'base64'), { N: rec.N, r: rec.r, p: rec.p, keylen: want.length });
  return got.length === want.length && timingSafeEqual(got, want);
}

export const PASSWORD_MIN = 8;

// Sets the password (signing out every device) and makes sure there's an API token. Returns the auth data.
export async function setPassword(pw, { keepSessionId = null } = {}) {
  if (String(pw).length < PASSWORD_MIN) throw new Error(`Use at least ${PASSWORD_MIN} characters.`);
  const cur = loadAuth() || { version: 1, sessions: [] };
  const next = { ...cur, version: 1, password: await hashPassword(pw), apiToken: cur.apiToken || generateApiToken(),
    pageSecret: randomBytes(32).toString('base64url'), // new password: old share links stop working too
    sessions: (cur.sessions || []).filter((s) => keepSessionId && s.id === keepSessionId) };
  saveAuth(next);
  return next;
}

// First run (setup or the first server start): make a password if there is none. Returns the new plain-text
// password once, so the caller can show it; null when one already exists. POND_PASSWORD sets it instead.
export async function ensureAuth() {
  const cur = loadAuth();
  if (cur?.password?.hash) {
    if (!cur.apiToken || !cur.pageSecret) saveAuth({ ...cur, apiToken: cur.apiToken || generateApiToken(), pageSecret: cur.pageSecret || randomBytes(32).toString('base64url') });
    return null;
  }
  const fromEnv = process.env.POND_PASSWORD;
  const pw = fromEnv && fromEnv.length >= PASSWORD_MIN ? fromEnv : generatePassword();
  await setPassword(pw);
  return fromEnv === pw ? null : pw;
}

export function passwordBanner(pw, { port = 8787, lang = 'en' } = {}) {
  const line = '─'.repeat(52);
  const ja = lang === 'ja';
  return [
    '', `  \x1b[36m${line}\x1b[0m`,
    ja ? '  \x1b[1mPond のログインパスワード\x1b[0m（表示は今回だけです。控えておいてください）：' : '  \x1b[1mPond login password\x1b[0m (shown once — write it down):',
    '', `      \x1b[1;33m${pw}\x1b[0m`, '',
    ja ? `  http://localhost:${port} でサインイン — 変更はエージェントハブ → Sentinel で。` : `  Sign in at http://localhost:${port} — change it in Agent Hub → Sentinel.`,
    ja ? '  忘れたときは：  node scripts/reset-password.mjs' : '  Forgot it? Run:  node scripts/reset-password.mjs',
    `  \x1b[36m${line}\x1b[0m`, '',
  ].join('\n');
}

// ---------- sessions ----------
export function cookieName(port) { return `pond_session_${port}`; }

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function login(pw, { ua = '' } = {}) {
  const auth = loadAuth();
  if (!auth?.password || !(await verifyPassword(pw, auth.password))) return null;
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  const sessions = [...(auth.sessions || []).filter((s) => s.expires > now), { id: sha256(token), created: now, lastSeen: now, expires: now + SESSION_DAYS * 864e5, ua: String(ua).slice(0, 200) }]
    .slice(-SESSION_MAX);
  saveAuth({ ...auth, sessions });
  return { token, maxAge: SESSION_DAYS * 86400 };
}

export function logout(sessionId) {
  const auth = loadAuth();
  if (!auth) return;
  saveAuth({ ...auth, sessions: auth.sessions.filter((s) => s.id !== sessionId) });
}
export function logoutOthers(sessionId) {
  const auth = loadAuth();
  if (!auth) return 0;
  const keep = auth.sessions.filter((s) => s.id === sessionId);
  saveAuth({ ...auth, sessions: keep });
  return auth.sessions.length - keep.length;
}
export async function changePassword(current, next, sessionId) {
  const auth = loadAuth();
  if (!auth?.password || !(await verifyPassword(current, auth.password))) throw new Error('Current password is wrong.');
  await setPassword(next, { keepSessionId: sessionId });
}
export function rotateApiToken() {
  const auth = loadAuth();
  const apiToken = generateApiToken();
  saveAuth({ ...auth, apiToken });
  return apiToken;
}
export function getApiToken() { return loadAuth()?.apiToken || null; }
export function listSessions(currentId) {
  const now = Date.now();
  return (loadAuth()?.sessions || []).filter((s) => s.expires > now)
    .map((s) => ({ created: s.created, lastSeen: s.lastSeen, ua: s.ua, current: s.id === currentId }));
}

// Who is asking: { kind: 'session', sessionId } | { kind: 'token' } | null.
export function identify(req, { port }) {
  const auth = loadAuth();
  if (!auth) return null;
  const bearer = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)/i)?.[1];
  if (bearer && auth.apiToken && safeEqual(bearer, auth.apiToken)) return { kind: 'token' };
  const raw = parseCookies(req.headers.cookie)[cookieName(port)];
  if (!raw) return null;
  const id = sha256(raw);
  const now = Date.now();
  const s = auth.sessions.find((x) => x.id === id);
  if (!s || s.expires <= now) return null;
  if (now - (s.lastSeen || 0) > 3600e3) { // touch at most hourly (keeps disk writes rare)
    s.lastSeen = now;
    try { saveAuth(auth); } catch { /* read-only disk: still signed in */ }
  }
  return { kind: 'session', sessionId: id };
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- Pond Share links ----------
// Share pages run sandboxed (opaque origin), so the browser doesn't send the login cookie with what they load
// (data.json, images, modules next to them). A signed-in browser is sent to /share/~<key>/<path> instead: the key
// in the path opens the Share folder (read only) for about a day, and relative links inside the page keep it.
const DAY = 864e5;
function shareKeyFor(day, secret) { return createHmac('sha256', secret).update(`share:${day}`).digest('base64url').slice(0, 24); }
export function shareKey() {
  const secret = loadAuth()?.pageSecret;
  return secret ? shareKeyFor(Math.floor(Date.now() / DAY), secret) : null;
}
export function checkShareKey(key) {
  const secret = loadAuth()?.pageSecret;
  if (!secret || !key) return false;
  const today = Math.floor(Date.now() / DAY);
  return [today, today - 1].some((d) => safeEqual(key, shareKeyFor(d, secret)));
}

// ---------- the request side ----------
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'tailscale-user-login'];
// A request made on this computer straight to Pond (not through Tailscale Serve or another proxy, and not a
// DNS-rebinding page): Pond's own screenshot browser and the browser tools open Pond's pages this way.
export function isDirectLocal(req) {
  if (!LOOPBACK.has(req.socket?.remoteAddress)) return false;
  if (PROXY_HEADERS.some((h) => req.headers[h] != null)) return false;
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}
export function isHttps(req) {
  return Boolean(req.socket?.encrypted) || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}
export function sessionCookie(req, port, value, maxAge) {
  return `${cookieName(port)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;
}

// Slow down password guessing: 5 free tries per client, then a growing wait (up to 15 min).
const fails = new Map(); // key -> { n, until }
export function clientKey(req) {
  const ip = req.socket?.remoteAddress || '?';
  return LOOPBACK.has(ip) ? String(req.headers['x-forwarded-for'] || ip).split(',')[0].trim() : ip;
}
export function loginBlockedFor(key) {
  const f = fails.get(key);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
}
export function noteLoginResult(key, ok) {
  if (ok) { fails.delete(key); return; }
  const f = fails.get(key) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n > 5) f.until = Date.now() + Math.min(15 * 60e3, 2 ** (f.n - 5) * 1000);
  fails.set(key, f);
  if (fails.size > 1000) fails.delete(fails.keys().next().value);
}
