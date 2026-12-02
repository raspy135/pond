#!/usr/bin/env node
// Pond first-run setup: creates .env, makes the login password (shown at the end), and points Pond at a model server.
//   node scripts/setup.mjs                 interactive (auto-detects local servers)
//   node scripts/setup.mjs --yes           non-interactive: just make sure .env exists
//   node scripts/setup.mjs --base-url http://localhost:11434/v1 --model llama3.1 [--api-key KEY] [--location "Tokyo"]
//   --lang ja|en   language for setup, the app and Pond's own messages (default: POND_LANG, else the OS language)
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { migrateBrowserServers, isPlaywrightEntry, playwrightEntry, playwrightBrowser, installBrowserCommand, PLAYWRIGHT_PKG } from '../lib/browser-setup.js';
import { findBlender, blenderSupported, blenderMcpBin, isBlenderEntry, blenderEntry, installBlenderMcp, BLENDER_ADDON_PAGE } from '../lib/blender-setup.js';
import { ensureAuth, passwordBanner } from '../lib/auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = path.join(ROOT, '.env');
const EXAMPLE = path.join(ROOT, '.env.example');
const C = { c: (s) => `\x1b[36m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` };

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const key = a.slice(2);
  const next = process.argv[i + 1];
  if (next && !next.startsWith('--')) { args[key] = next; i++; } else args[key] = true;
}

// ---------- .env helpers (keep comments and order, replace or append keys) ----------
const createdEnv = !existsSync(ENV);
if (createdEnv) {
  if (existsSync(EXAMPLE)) copyFileSync(EXAMPLE, ENV);
  else writeFileSync(ENV, 'OPENAI_API_KEY=\nOPENAI_BASE_URL=https://api.openai.com/v1\nMODEL=gpt-4o-mini\nPORT=8787\n');
}
let envText = readFileSync(ENV, 'utf8');
const getEnv = (k) => envText.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.replace(/\s+#.*$/, '').trim() ?? '';
const setEnv = (k, v) => {
  const line = `${k}=${v}`;
  envText = new RegExp(`^#?\\s*${k}=.*$`, 'm').test(envText) ? envText.replace(new RegExp(`^#?\\s*${k}=.*$`, 'm'), line) : `${envText.replace(/\n*$/, '\n')}${line}\n`;
};
const save = () => writeFileSync(ENV, envText);

// ---------- language: --lang, else POND_LANG (the installer passes it), else what .env has, else the OS ----------
// Sets the app's language and the language Pond writes its own messages in (Agent Hub → Appearance changes it later).
const pickLang = (v) => (/^ja/i.test(v || '') ? 'ja' : /^en/i.test(v || '') ? 'en' : '');
const osLang = () => pickLang([process.env.LC_ALL, process.env.LC_MESSAGES, process.env.LANG].find((v) => v && !/^(C|POSIX)\b/.test(v)))
  || pickLang(Intl.DateTimeFormat().resolvedOptions().locale) || 'en';
const LANG = pickLang(typeof args.lang === 'string' ? args.lang : '') || pickLang(process.env.POND_LANG) || pickLang(getEnv('POND_LANG')) || osLang();
if (getEnv('POND_LANG') !== LANG) { setEnv('POND_LANG', LANG); save(); }
const L = (en, ja) => (LANG === 'ja' ? ja : en);
if (createdEnv) console.log(C.g(L('✓ Created .env', '✓ .env を作成しました')));

// ---------- login password (first install only) ----------
// Made now, shown last (whichever way setup ends), so it isn't scrolled away by the steps below.
const firstPassword = await ensureAuth();
if (firstPassword) process.on('exit', () => console.log(passwordBanner(firstPassword, { port: Number(getEnv('PORT')) || 8787, lang: LANG })));

// ---------- model server probing ----------
async function listModels(baseUrl, apiKey) {
  try {
    const r = await fetch(`${baseUrl.replace(/\/+$/, '')}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return { ok: false, status: r.status };
    const j = await r.json().catch(() => ({}));
    return { ok: true, models: (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean) };
  } catch (err) {
    return { ok: false, error: String(err?.cause?.code || err?.message || err) };
  }
}
const LOCAL = [
  ['Ollama', 'http://localhost:11434/v1'],
  ['LM Studio', 'http://localhost:1234/v1'],
  ['vLLM / SGLang', 'http://localhost:8000/v1'],
  ['llama.cpp server', 'http://localhost:8080/v1'],
];

function applyConfig({ baseUrl, apiKey, model, location }) {
  if (baseUrl) setEnv('OPENAI_BASE_URL', baseUrl.replace(/\/+$/, ''));
  if (apiKey !== undefined) setEnv('OPENAI_API_KEY', apiKey || ''); // empty is fine for local servers
  if (model) setEnv('MODEL', model);
  if (location) setEnv('USER_LOCATION', location);
  save();
}

// ---------- non-interactive ----------
const interactive = !args.yes && (process.stdin.isTTY || args.interactive);
if (args['base-url'] || args.model || args['api-key'] || args.location) {
  applyConfig({ baseUrl: args['base-url'], apiKey: args['api-key'] ?? (args['base-url'] ? '' : undefined), model: args.model, location: args.location });
  console.log(C.g(L('✓ Saved model settings to .env', '✓ モデルの設定を .env に保存しました')));
}
// ---------- Python (required): Pond's own environment in .venv with a data toolkit ----------
const PY_KIT = ['pandas', 'matplotlib', 'openpyxl', 'pypdf'];
const VENV = path.join(ROOT, '.venv');
const VENV_PY = process.platform === 'win32' ? path.join(VENV, 'Scripts', 'python.exe') : path.join(VENV, 'bin', 'python');
function runPy(bin, args, opts = {}) {
  try { return spawnSync(bin, args, { encoding: 'utf8', timeout: 15000, windowsHide: true, ...opts }); } catch { return { status: -1 }; }
}
function findPython() {
  const cands = process.platform === 'win32'
    ? [['py', ['-3']], ['python', []], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [bin, pre] of cands) {
    const r = runPy(bin, [...pre, '--version']);
    const m = `${r.stdout || ''}${r.stderr || ''}`.match(/Python (3\.(\d+)(?:\.\d+)?)/);
    if (r.status === 0 && m && Number(m[2]) >= 9) return { bin, pre, version: m[1] }; // the Windows Store "python" stub fails this
  }
  return null;
}
async function ensurePython() {
  const py = findPython();
  if (!py) {
    console.log(`\n${C.y(L('Python 3.9+ was not found.', 'Python 3.9 以上が見つかりません。'))} ${L('Pond needs it to analyze data, read spreadsheets and PDFs, and run scripts.', 'Pond はデータ分析、スプレッドシートや PDF の読み込み、スクリプトの実行に使います。')}`);
    const cmd = process.platform === 'win32' ? 'winget install -e --id Python.Python.3.12' : process.platform === 'darwin' ? 'brew install python' : 'sudo apt install python3 python3-venv';
    console.log(C.d(L(`  Install it with: ${cmd}   then run setup again.`, `  インストール方法： ${cmd}   そのあと、もう一度セットアップを実行してください。`)));
    return false;
  }
  if (!existsSync(VENV_PY)) {
    process.stdout.write(C.d(L(`Creating Pond's Python environment (.venv) with Python ${py.version}… `, `Pond 用の Python 環境（.venv）を Python ${py.version} で作成中… `)));
    const r = runPy(py.bin, [...py.pre, '-m', 'venv', VENV], { timeout: 180000 });
    if (r.status !== 0 || !existsSync(VENV_PY)) {
      console.log(C.y(L('failed', '失敗')));
      console.log(C.d(`  ${String(r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' ')}`));
      if (process.platform === 'linux') console.log(C.d(L('  On Debian/Ubuntu: sudo apt install python3-venv   then run setup again.', '  Debian/Ubuntu の場合： sudo apt install python3-venv   そのあと、もう一度セットアップを実行してください。')));
      console.log(C.d(L(`  Pond will use the system Python (${py.version}) for now.`, `  今はシステムの Python（${py.version}）を使います。`)));
      return true;
    }
    console.log(C.g(L('done', '完了')));
  }
  const missing = PY_KIT.filter((m) => runPy(VENV_PY, ['-c', `import ${m}`]).status !== 0);
  if (missing.length) {
    console.log(C.d(L(`Installing Python packages for Pond: ${missing.join(', ')} (one-time, ~1–2 min)…`, `Pond 用の Python パッケージをインストール中：${missing.join(', ')}（初回のみ、1〜2分）…`)));
    const r = spawnSync(VENV_PY, ['-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', ...missing], { stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) { console.log(C.y(L(`Couldn't install ${missing.join(', ')} — Pond still works; retry by running setup again.`, `${missing.join(', ')} をインストールできませんでした。Pond は使えます。もう一度セットアップを実行すると再試行します。`))); return true; }
  }
  console.log(`${C.g('✓')} ${L('Python ready', 'Python の準備完了')} — ${PY_KIT.join(', ')} (${path.relative(process.cwd(), VENV) || '.venv'})`);
  return true;
}

// ---------- Browser automation (optional): Playwright MCP, loaded on demand ----------
const DATA_DIR = process.env.OPEN_DOTS_DATA_DIR ? path.resolve(process.env.OPEN_DOTS_DATA_DIR) : path.join(ROOT, 'data');
const MCP_FILE = path.join(DATA_DIR, 'mcp.json');
function readMcp() { try { const j = JSON.parse(readFileSync(MCP_FILE, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; } }
function saveMcp(list) { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(MCP_FILE, JSON.stringify(list, null, 2)); }
const npx = (args, opts = {}) => spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', args, { windowsHide: true, shell: process.platform === 'win32', ...opts });
async function ensureBrowser({ canAsk }) {
  let list = readMcp();
  const migrated = migrateBrowserServers(list);
  if (migrated) { list = migrated; saveMcp(list); console.log(C.d(L('Switched browser tools from Chrome DevTools to Playwright.', 'ブラウザツールを Chrome DevTools から Playwright に切り替えました。'))); }
  const later = L('Turn it on later: Agent Hub → MCP & API → Browser (Playwright).', 'あとでオンにするには：エージェントハブ → MCP と API → ブラウザ（Playwright）。');
  if (!list.some(isPlaywrightEntry)) {
    if (!canAsk) { console.log(C.d(`${L('Browser automation is off. ', 'ブラウザ操作はオフです。')}${later}`)); return; }
    console.log(`\n${L('Pond can use a real browser for web tasks: unsubscribe from mail, fill forms, read sites that need JavaScript or a login.', 'Pond は本物のブラウザで Web の作業ができます：メルマガの解除、フォーム入力、JavaScript やログインが必要なサイトの読み取りなど。')}`);
    if ((await ask(L('Turn on browser automation (Playwright)? (Y/n)', 'ブラウザ操作（Playwright）をオンにしますか？ (Y/n)'), 'Y')).toLowerCase() === 'n') {
      console.log(C.d(`  ${L('Skipped. ', 'スキップしました。')}${later}`));
      return;
    }
    list.push(playwrightEntry());
    saveMcp(list);
  }
  const browser = playwrightBrowser();
  process.stdout.write(C.d(L('Downloading the browser tools (one-time)… ', 'ブラウザツールをダウンロード中（初回のみ）… ')));
  const warm = npx(['-y', PLAYWRIGHT_PKG, '--version'], { encoding: 'utf8', timeout: 180000 });
  console.log(warm.status === 0 ? C.g(L('done', '完了')) : C.y(L('skipped (Pond will fetch them when first needed)', 'スキップ（最初に必要になったときに取得します）')));
  if (browser.needsDownload) {
    console.log(C.d(L(`No Chrome found — downloading ${browser.label} for Pond (one-time, ~150 MB)…`, `Chrome が見つからないため、Pond 用に ${browser.label} をダウンロード中（初回のみ、約150 MB）…`)));
    const [cmd, cargs] = installBrowserCommand();
    const r = npx(cargs, { stdio: 'inherit', timeout: 600000 });
    if (r.status !== 0) console.log(C.y(L(`  Couldn't download it now. Retry later: ${[cmd, ...cargs].join(' ')}`, `  今はダウンロードできませんでした。あとで再試行：${[cmd, ...cargs].join(' ')}`)));
  }
  console.log(`${C.g('✓')} ${L(`Browser automation on (${browser.label}) — Pond loads it only when a task needs a browser.`, `ブラウザ操作オン（${browser.label}）— ブラウザが必要な作業のときだけ読み込みます。`)}`);
}

// ---------- Blender (optional): the official Blender Lab MCP server, when Blender 5.1+ is installed ----------
async function ensureBlender({ canAsk }) {
  const blender = findBlender();
  if (!blender) return; // no Blender here: nothing to offer
  const list = readMcp();
  const have = list.find(isBlenderEntry);
  if (have && existsSync(have.command)) { console.log(`${C.g('✓')} ${L('Blender connected (needs the MCP Server add-on running in Blender)', 'Blender 接続済み（Blender で MCP Server アドオンを動かしておく必要があります）')}`); return; }
  const v = blender.version.join('.') || '?';
  if (!blenderSupported(blender)) { console.log(C.d(L(`Blender ${v} found — Pond's Blender connection needs Blender 5.1 or newer.`, `Blender ${v} が見つかりました。Pond との連携には Blender 5.1 以降が必要です。`))); return; }
  if (!canAsk) { console.log(C.d(L(`Blender ${v} found. To let Pond work in it, run setup again and say yes to Blender.`, `Blender ${v} が見つかりました。Pond に操作させるには、セットアップをもう一度実行して Blender で「はい」を選んでください。`))); return; }
  if ((await ask(L(`Blender ${v} found. Let Pond work in your open Blender scenes? (Y/n)`, `Blender ${v} が見つかりました。開いている Blender のシーンを Pond に操作させますか？ (Y/n)`), 'Y')).toLowerCase() === 'n') return;
  if (!existsSync(VENV_PY)) { console.log(C.y(L('  Pond\'s Python environment is missing — finish the Python step first, then run setup again.', '  Pond の Python 環境がありません。先に Python の手順を終えてから、もう一度セットアップを実行してください。'))); return; }
  console.log(C.d(L('Installing the official Blender MCP server into Pond\'s Python (downloads from blender.org; can take a minute)…', '公式の Blender MCP サーバーを Pond の Python にインストール中（blender.org からダウンロード、1分ほどかかることがあります）…')));
  const r = installBlenderMcp(VENV_PY);
  const bin = blenderMcpBin(VENV);
  if (!r.ok || !existsSync(bin)) { console.log(C.y(L('Blender server install failed.', 'Blender サーバーのインストールに失敗しました。'))); console.log(C.d(`  ${r.error || 'blender-mcp was not installed'}`)); return; }
  saveMcp([...list.filter((x) => !isBlenderEntry(x)), blenderEntry(bin)]);
  console.log(`${C.g('✓')} ${L('Blender connected — Pond loads it only when a task needs Blender.', 'Blender 接続完了 — Blender が必要な作業のときだけ読み込みます。')}`);
  console.log(`  ${C.c(L('One step in Blender (once):', 'Blender で一度だけ必要な手順：'))} ${L(`open ${BLENDER_ADDON_PAGE}`, `${BLENDER_ADDON_PAGE} を開き、`)}`);
  console.log(L('  and drag the "Drag and Drop into Blender" box into Blender twice (1st adds the Blender Lab repository, 2nd installs the add-on).', '  「Drag and Drop into Blender」のボックスを Blender に2回ドラッグします（1回目で Blender Lab のリポジトリが追加され、2回目でアドオンがインストールされます）。'));
  console.log(L('  Also turn on Preferences → System → Network → Allow Online Access. Keep Blender open while Pond works in it.', '  さらに Preferences → System → Network → Allow Online Access をオンにしてください。Pond が作業している間は Blender を開いたままにします。'));
}

if (!interactive) {
  if (!args['base-url']) console.log(C.d(L('Skipping interactive setup (no terminal). Edit .env or use Agent Hub → LLM Engine later.', '対話式のセットアップはスキップしました（ターミナルがありません）。あとで .env を編集するか、エージェントハブ → LLMエンジンで設定してください。')));
  await ensurePython();
  await ensureBrowser({ canAsk: false });
  await ensureBlender({ canAsk: false });
  process.exit(0);
}

// ---------- interactive ----------
// One short-lived readline per question, so hidden input can take over stdin cleanly in between.
async function ask(q, def = '') {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return ((await rl.question(def ? `${q} ${C.d(`[${def}]`)} ` : `${q} `)).trim() || def); } finally { rl.close(); }
}
// Hidden input (API keys): raw mode, prints * per character. Falls back to a normal prompt without a terminal.
function askSecret(q) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return ask(q);
  return new Promise((resolve) => {
    process.stdout.write(`${q} `);
    const stdin = process.stdin;
    let value = '';
    stdin.setRawMode(true); stdin.resume(); stdin.setEncoding('utf8');
    const done = (v) => { stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause(); process.stdout.write('\n'); resolve(v.trim()); };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }        // Ctrl+C
        if (ch === '\u007f' || ch === '\b') { if (value) { value = value.slice(0, -1); process.stdout.write('\b \b'); } continue; }
        if (ch === '\u0015') { process.stdout.write('\b \b'.repeat(value.length)); value = ''; continue; } // Ctrl+U
        if (ch < ' ') continue;
        value += ch; process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}

console.log(`\n${C.c(L('◉ Pond setup', '◉ Pond のセットアップ'))} — ${L('connect a model (any OpenAI-compatible endpoint works)', 'モデルを接続します（OpenAI 互換のエンドポイントならどれでも使えます）')}\n`);
const curBase = getEnv('OPENAI_BASE_URL');
const curKey = getEnv('OPENAI_API_KEY');
const curModel = getEnv('MODEL');
const CLOUD = /(^|\.)(openai\.com|openrouter\.ai|deepseek\.com|anthropic\.com|googleapis\.com|groq\.com|together\.(ai|xyz)|mistral\.ai|fireworks\.ai|x\.ai|cerebras\.ai)$/i;
const isCloud = (u) => { try { return CLOUD.test(new URL(u).hostname); } catch { return false; } };
const hasKey = curKey && !curKey.startsWith('sk-your');
if (curBase && curModel && (hasKey || !isCloud(curBase))) {
  const keep = (await ask(L(`Current: ${C.c(curModel)} at ${C.c(curBase)}. Keep it? (Y/n)`, `現在の設定：${C.c(curBase)} の ${C.c(curModel)}。このまま使いますか？ (Y/n)`), 'Y')).toLowerCase();
  if (keep !== 'n') { console.log(C.g(L('✓ Keeping current model settings', '✓ 現在のモデル設定をそのまま使います'))); await ensurePython(); await ensureBrowser({ canAsk: true }); await ensureBlender({ canAsk: true }); process.exit(0); }
}

process.stdout.write(C.d(L('Looking for local model servers… ', 'ローカルのモデルサーバーを探しています… ')));
const found = [];
await Promise.all(LOCAL.map(async ([name, url]) => {
  const r = await listModels(url);
  if (r.ok) found.push({ name, url, models: r.models });
  else if (r.status === 401 || r.status === 403) found.push({ name, url, locked: true }); // running, but wants a key
}));
console.log(found.length ? C.g(L(`found ${found.map((f) => f.name).join(', ')}`, `見つかりました：${found.map((f) => f.name).join(', ')}`)) : L('none running', '起動中のものはありません'));

const choices = [
  ...found.map((f) => ({ label: `${f.name} — ${f.url} ${f.locked ? C.y(L('(needs API key)', '（API キーが必要）')) : L(`(${f.models.length} model${f.models.length === 1 ? '' : 's'})`, `（モデル ${f.models.length} 個）`)}`, baseUrl: f.url, local: true, locked: f.locked, models: f.models })),
  { label: 'OpenAI (api.openai.com)', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  { label: L('Another server or cloud API (a GPU box on your network, OpenRouter, DeepSeek…)', '別のサーバーかクラウド API（ネットワーク上の GPU マシン、OpenRouter、DeepSeek など）'), custom: true },
  { label: L('Skip for now (configure later in Agent Hub → LLM Engine)', '今はスキップ（あとでエージェントハブ → LLMエンジンで設定）'), skip: true },
];
choices.forEach((c, i) => console.log(`  ${C.c(String(i + 1))}) ${c.label}`));
const pick = choices[Math.max(0, Math.min(choices.length - 1, Number(await ask(L('Choose', '番号を選んでください'), '1')) - 1))];
if (pick.skip) { console.log(C.y(L('Skipped. Pond will start, but needs a model before it can chat.', 'スキップしました。Pond は起動しますが、チャットするにはモデルの設定が必要です。'))); await ensurePython(); await ensureBrowser({ canAsk: true }); await ensureBlender({ canAsk: true }); process.exit(0); }

let baseUrl = pick.baseUrl;
if (pick.custom) {
  while (!baseUrl) baseUrl = (await ask(L('Server URL (e.g. http://192.168.1.50:8000/v1 or https://openrouter.ai/api/v1):', 'サーバー URL（例：http://192.168.1.50:8000/v1 や https://openrouter.ai/api/v1）：'), '')).replace(/\/+$/, '');
  if (baseUrl && !/^https?:\/\//i.test(baseUrl)) baseUrl = `http://${baseUrl}`;
  if (baseUrl && !/\/v\d+$/.test(baseUrl)) { const r = await listModels(`${baseUrl}/v1`); if (r.ok || r.status === 401 || r.status === 403) baseUrl = `${baseUrl}/v1`; }
}

// API key: always asked. Required when the server says so (401/403) or it's a cloud API; optional otherwise.
let apiKey = '';
let models = pick.models;
const probe = pick.locked ? { ok: false, status: 401 } : (models ? { ok: true, models } : await listModels(baseUrl));
const keyRequired = pick.locked || pick.needsKey || isCloud(baseUrl) || probe.status === 401 || probe.status === 403;
if (probe.ok) models = probe.models;
for (let attempt = 0; attempt < 3; attempt++) {
  apiKey = await askSecret(keyRequired ? L('API key (this server needs one):', 'API キー（このサーバーには必要です）：') : L('API key (press Enter if your server doesn\'t use one):', 'API キー（使わないサーバーなら Enter）：'));
  if (!apiKey) {
    if (keyRequired) console.log(C.y(L('  No key — Pond won\'t be able to use this server until you add one (Agent Hub → LLM Engine).', '  キーがないため、追加するまで Pond はこのサーバーを使えません（エージェントハブ → LLMエンジン）。')));
    break;
  }
  const r = await listModels(baseUrl, apiKey);
  if (r.ok) { models = r.models; console.log(C.g(L(`  ✓ Key works${r.models.length ? ` — ${r.models.length} model${r.models.length === 1 ? '' : 's'} available` : ''}`, `  ✓ キーを確認しました${r.models.length ? ` — モデル ${r.models.length} 個が使えます` : ''}`))); break; }
  if (r.status === 401 || r.status === 403) { console.log(C.y(L(`  That key was rejected (HTTP ${r.status}). Try again, or press Enter to skip.`, `  キーが拒否されました（HTTP ${r.status}）。もう一度入力するか、Enter でスキップしてください。`))); continue; }
  console.log(C.y(L(`  Couldn't check the key (${r.status ? `HTTP ${r.status}` : r.error}) — keeping it.`, `  キーを確認できませんでした（${r.status ? `HTTP ${r.status}` : r.error}）— このまま使います。`)));
  break;
}
if (!models && !probe.ok && !keyRequired) console.log(C.y(L(`Couldn't list models (${probe.status || probe.error}). You can type the model name.`, `モデル一覧を取得できませんでした（${probe.status || probe.error}）。モデル名を直接入力できます。`)));
let model = '';
if (models?.length) {
  const shown = models.slice(0, 15);
  shown.forEach((m, i) => console.log(`  ${C.c(String(i + 1))}) ${m}`));
  if (models.length > shown.length) console.log(C.d(L(`  …and ${models.length - shown.length} more (type the name)`, `  …ほか ${models.length - shown.length} 個（名前を入力）`)));
  const ans = await ask(L('Model (number or name):', 'モデル（番号か名前）：'), '1');
  model = /^\d+$/.test(ans) ? shown[Number(ans) - 1] || shown[0] : ans;
} else {
  model = await ask(L('Model name:', 'モデル名：'), pick.needsKey ? 'gpt-5-mini' : '');
}
const location = await ask(L('Your city, for local suggestions (Enter to skip):', '住んでいる地域（近くの提案に使います。Enter でスキップ）：'), '');

applyConfig({ baseUrl, apiKey, model, location });
console.log(`\n${C.g(L('✓ Saved to .env', '✓ .env に保存しました'))}: ${C.c(model)} — ${C.c(baseUrl)}${location ? ` · ${location}` : ''}`);
await ensurePython();
await ensureBrowser({ canAsk: true });
await ensureBlender({ canAsk: true });
