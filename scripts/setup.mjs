#!/usr/bin/env node
// Pond first-run setup: creates .env, makes the login password (shown at the end), and points Pond at a model server.
//   node scripts/setup.mjs                 interactive (auto-detects local servers)
//   node scripts/setup.mjs --yes           non-interactive: just make sure .env exists
//   node scripts/setup.mjs --base-url http://localhost:11434/v1 --model llama3.1 [--api-key KEY] [--location "Tokyo"]
//   --lang ja|en   language for setup, the app and Pond's own messages (default: POND_LANG, else the OS language)
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { migrateBrowserServers, isPlaywrightEntry, playwrightEntry, playwrightBrowser, installBrowserCommand, PLAYWRIGHT_PKG, findChrome, browserMode, BRIDGE_EXTENSION_URL } from '../lib/browser-setup.js';
import { findBlender, blenderSupported, blenderMcpBin, isBlenderEntry, blenderEntry, installBlenderMcp, BLENDER_ADDON_PAGE } from '../lib/blender-setup.js';
import { ensureAuth, passwordBanner } from '../lib/auth.js';
import { isStorePath, isStorePython, installedPythons } from '../lib/python-store.js';
import { SMALLTIDE_URL, SMALLTIDE_MODEL, SMALLTIDE_CONTEXT, SMALLTIDE_DOWNLOAD_GB, defaultSmalltideHome, findSmalltideGpu, smalltideUp,
  smalltideInstalled, installSmalltide, startSmalltide, waitForSmalltide, isSmalltideUrl } from '../lib/smalltide.js';
import { findTailscale, tailscaleStatus, tailscaleRunning, servedUrl, freeHttpsPort, runTailscale, installTailscale } from '../lib/tailscale.js';
import os from 'node:os';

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
// Work in LF: a CRLF .env (git on Windows checks .env.example out that way) made ^ match after a lone \r,
// so keys got glued onto the line above and the app never saw them.
let envText = readFileSync(ENV, 'utf8').replace(/\r\n?/g, '\n');
const getEnv = (k) => envText.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.replace(/\s+#.*$/, '').trim() ?? '';
const setEnv = (k, v) => {
  const line = `${k}=${v}`;
  const re = new RegExp(`^#?[ \\t]*${k}=.*$`, 'm'); // [ \t], not \s: \s would run across line breaks
  envText = re.test(envText) ? envText.replace(re, line) : `${envText.replace(/\n*$/, '\n')}${line}\n`;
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
// The installer passes POND_PASSWORD_FILE and shows it itself, as the very last thing it prints.
const firstPassword = await ensureAuth();
let handedOver = false;
if (firstPassword && process.env.POND_PASSWORD_FILE) {
  try { writeFileSync(process.env.POND_PASSWORD_FILE, firstPassword, { mode: 0o600 }); handedOver = true; } catch { /* show it here instead */ }
}
if (firstPassword && !handedOver) process.on('exit', () => console.log(passwordBanner(firstPassword, { port: Number(getEnv('PORT')) || 8787, lang: LANG })));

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
    ? [['py', ['-3']], ['python', []], ['python3', []], ...installedPythons().map((p) => [p, []])]
    : [['python3', []], ['python', []]];
  let store = null; // the Microsoft Store's Python: only when there is no other (lib/python-store.js)
  for (const [bin, pre] of cands) {
    const r = runPy(bin, [...pre, '--version']);
    const m = `${r.stdout || ''}${r.stderr || ''}`.match(/Python (3\.(\d+)(?:\.\d+)?)/);
    if (r.status !== 0 || !m || Number(m[2]) < 9) continue; // also the "python" stub that only opens the Store
    const py = { bin, pre, version: m[1] };
    if (!isStorePython(bin, pre)) return py;
    store ||= { ...py, store: true };
  }
  return store;
}
// The Python that .venv was made with, when it is the Microsoft Store's: its version ("3.12"), else ''.
function storeVenv() {
  try {
    const cfg = readFileSync(path.join(VENV, 'pyvenv.cfg'), 'utf8');
    return process.platform === 'win32' && isStorePath(cfg) ? cfg.match(/^\s*version\s*=\s*(\d+\.\d+)/mi)?.[1] || 'unknown' : '';
  } catch { return ''; }
}
async function ensurePython() {
  const py = findPython();
  if (!py) {
    console.log(`\n${C.y(L('Python 3.9+ was not found.', 'Python 3.9 以上が見つかりません。'))} ${L('Pond needs it to analyze data, read spreadsheets and PDFs, and run scripts.', 'Pond はデータ分析、スプレッドシートや PDF の読み込み、スクリプトの実行に使います。')}`);
    const cmd = process.platform === 'win32' ? 'winget install -e --id Python.Python.3.12' : process.platform === 'darwin' ? 'brew install python' : 'sudo apt install python3 python3-venv';
    console.log(C.d(L(`  Install it with: ${cmd}   then run setup again.`, `  インストール方法： ${cmd}   そのあと、もう一度セットアップを実行してください。`)));
    return false;
  }
  if (py.store) {
    console.log(`\n${C.y(L("Only the Microsoft Store's Python was found. It can't run in Pond's sandbox, so Pond's run_python won't work.", 'Microsoft Store 版の Python しか見つかりません。Pond のサンドボックスでは動かないため、Pond の Python 実行は使えません。'))}`);
    console.log(C.d(L('  Install the regular one with: winget install -e --id Python.Python.3.12   then run setup again.', '  通常版のインストール方法： winget install -e --id Python.Python.3.12   そのあと、もう一度セットアップを実行してください。')));
  }
  const fromStore = py.store ? '' : storeVenv();
  if (fromStore) {
    console.log(C.d(L(`Switching Pond's Python environment (.venv) from the Microsoft Store's Python to Python ${py.version}…`, `Pond 用の Python 環境（.venv）を Microsoft Store 版から Python ${py.version} に切り替え中…`)));
    // Same version: the packages in it still fit. Another one: start it over (they are installed again below).
    const same = py.version.startsWith(`${fromStore}.`);
    const r = runPy(py.bin, [...py.pre, '-m', 'venv', ...(same ? ['--upgrade', '--without-pip'] : ['--clear']), VENV], { timeout: 180000 });
    if (r.status !== 0) {
      console.log(C.y(L("Couldn't switch it: close Pond, delete the .venv folder and run setup again.", '切り替えられませんでした。Pond を閉じて .venv フォルダを削除し、もう一度セットアップを実行してください。')));
      console.log(C.d(`  ${String(r.stderr || r.stdout || '').trim().split('\n').slice(-2).join(' ')}`));
    }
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
    // With Google Chrome here, Pond drives your everyday Chrome (your sign-ins; sites see a normal browser) through
    // the Playwright MCP Bridge extension. Without it, Pond's own window.
    const chrome = findChrome();
    if (chrome && !chrome.chromium) {
      console.log(`\n${L('Pond will use your own Chrome, so it is signed in where you are. One step in Chrome:', 'Pond はあなたの Chrome を使います（ログイン済みのサイトもそのまま使えます）。Chrome で1つだけ準備：')}`);
      console.log(`  1. ${L('Add the "Playwright MCP Bridge" extension:', '拡張機能「Playwright MCP Bridge」を追加：')} ${C.c(BRIDGE_EXTENSION_URL)}`);
      console.log(`  2. ${L('Click the extension and copy its token (optional — without it Chrome asks "allow?" each time Pond connects).', '拡張機能のアイコンを押してトークンをコピー（任意。なしでも動きますが、Pond が接続するたびに Chrome が許可を求めます）。')}`);
      const token = (await ask(L('Paste the token (Enter to skip)', 'トークンを貼り付け（Enter でスキップ）'), '')).trim();
      list.push(playwrightEntry({ mode: 'chrome', token }));
    } else {
      list.push(playwrightEntry());
    }
    saveMcp(list);
  }
  const entry = list.find(isPlaywrightEntry);
  if (browserMode(entry) === 'chrome') {
    process.stdout.write(C.d(L('Downloading the browser tools (one-time)… ', 'ブラウザツールをダウンロード中（初回のみ）… ')));
    const warm = npx(['-y', PLAYWRIGHT_PKG, '--version'], { encoding: 'utf8', timeout: 180000 });
    console.log(warm.status === 0 ? C.g(L('done', '完了')) : C.y(L('skipped (Pond will fetch them when first needed)', 'スキップ（最初に必要になったときに取得します）')));
    console.log(`${C.g('✓')} ${L('Browser automation on (your Chrome, through the extension). Switch to a separate Pond window any time: Agent Hub → MCP & API → Browser.', 'ブラウザ操作オン（あなたの Chrome・拡張機能経由）。Pond 専用ウィンドウへの切り替え：エージェントハブ → MCP と API → ブラウザ。')}`);
    return;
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

// ---------- SmallTide (optional): Inkling-2-Mini on this PC's own GPU, installed with SmallTide's installer ----------
// On a first install the model goes into .env (the app builds data/llm.json from it on first start); on a re-run
// data/llm.json already exists, so SmallTide becomes a profile there and the other profiles stay as they are.
function useSmalltideProfile() {
  const file = path.join(DATA_DIR, 'llm.json');
  if (!existsSync(file)) {
    applyConfig({ baseUrl: SMALLTIDE_URL, apiKey: '', model: SMALLTIDE_MODEL });
    if (!getEnv('LLM_CONTEXT_LENGTH')) { setEnv('LLM_CONTEXT_LENGTH', String(SMALLTIDE_CONTEXT)); save(); }
    return;
  }
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.profiles = cfg.profiles || {};
  cfg.profiles.smalltide = {
    label: 'SmallTide (Inkling-2-Mini)', baseUrl: SMALLTIDE_URL, apiKey: 'none', model: SMALLTIDE_MODEL,
    contextLength: SMALLTIDE_CONTEXT, reasoningEffort: '', temperature: null, maxTokens: null,
    inputTypes: ['text', 'image'], extraHeaders: {}, extraBody: {}, ...(cfg.profiles.smalltide || {}),
  };
  cfg.activeProfile = 'smalltide';
  writeFileSync(file, JSON.stringify(cfg, null, 2));
}
async function setupSmalltide() {
  const home = getEnv('SMALLTIDE_HOME') || process.env.SMALLTIDE_HOME || defaultSmalltideHome();
  if (!smalltideInstalled(home)) {
    console.log(`\n${C.c(L('Installing SmallTide… (the model download takes a while)', 'SmallTide をインストール中…（モデルのダウンロードに時間がかかります）'))}`);
    if (!installSmalltide({ home, lang: LANG })) {
      console.log(C.y(L('SmallTide was not installed. You can connect another model server instead.', 'SmallTide はインストールされませんでした。代わりに別のモデルサーバーをつなげます。')));
      return false;
    }
  }
  setEnv('SMALLTIDE_HOME', home); save();
  useSmalltideProfile();
  if (!(await smalltideUp())) {
    startSmalltide(home, path.join(DATA_DIR, 'smalltide.log'));
    process.stdout.write(C.d(L('Starting SmallTide and loading the model… ', 'SmallTide を起動してモデルを読み込み中… ')));
    const ready = await waitForSmalltide(10 * 60_000, () => process.stdout.write(C.d('.')));
    console.log(ready ? C.g(L(' ready', ' 準備完了')) : C.y(L(' still loading — Pond connects as soon as it is ready', ' まだ読み込み中です。準備ができしだい Pond がつながります')));
  }
  console.log(`${C.g('✓')} ${L(`Pond uses Inkling-2-Mini on SmallTide (${SMALLTIDE_URL}) and starts it together with Pond.`, `Pond は SmallTide の Inkling-2-Mini（${SMALLTIDE_URL}）を使い、Pond と一緒に起動します。`)}`);
  return true;
}

// ---------- Email (optional): Gmail with an app password, or Microsoft 365 / Outlook with Microsoft sign-in ----------
function openUrl(url) {
  try {
    const [cmd, a] = process.platform === 'win32' ? ['explorer.exe', [url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const child = spawn(cmd, a, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* no browser: the URL is printed too */ }
}
// Signs in over IMAP and out again, to check an address + app password before saving them.
function imapLogin({ host, port = 993, user, pass }) {
  return new Promise((resolve) => {
    let buf = '';
    let stage = 0;
    const q = (v) => `"${String(v).replace(/(["\\])/g, '\\$1')}"`;
    const sock = tls.connect({ host, port, servername: host });
    const done = (ok, msg = '') => { sock.destroy(); resolve({ ok, msg }); };
    sock.setTimeout(20000, () => done(false, 'timeout'));
    sock.on('error', (e) => done(false, e.code || e.message));
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      if (stage === 0 && /^\* (OK|PREAUTH)/m.test(buf)) { stage = 1; buf = ''; sock.write(`a1 LOGIN ${q(user)} ${q(pass)}\r\n`); return; }
      const m = stage === 1 && buf.match(/^a1 (OK|NO|BAD)\s*(.*)$/m);
      if (m) { sock.write('a2 LOGOUT\r\n'); done(m[1] === 'OK', m[2].trim()); }
    });
  });
}
function readData(name) { try { return JSON.parse(readFileSync(path.join(DATA_DIR, name), 'utf8')); } catch { return null; } }
const emailConfigured = () => Boolean((getEnv('IMAP_HOST') && getEnv('IMAP_PASS')) || readData('ms365.json')?.enabled || readData('settings.json')?.email?.imapUser);
async function setupGmail() {
  console.log(L('  Gmail needs an app password (it needs 2-Step Verification on your Google account).', '  Gmail には「アプリ パスワード」が必要です（Google アカウントで2段階認証をオンにしておく必要があります）。'));
  console.log(L('  Opening https://myaccount.google.com/apppasswords — type "Pond", press Create, and copy the 16 letters.', '  https://myaccount.google.com/apppasswords を開きます。「Pond」と入力して「作成」を押し、表示された16文字をコピーしてください。'));
  openUrl('https://myaccount.google.com/apppasswords');
  const user = await ask(L('  Gmail address:', '  Gmail のアドレス：'), '');
  if (!user) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const pass = (await askSecret(L('  App password (16 letters):', '  アプリ パスワード（16文字）：'))).replace(/\s+/g, '');
    if (!pass) break;
    process.stdout.write(C.d(L('  Checking… ', '  確認中… ')));
    const r = await imapLogin({ host: 'imap.gmail.com', user, pass });
    if (r.ok) {
      const vals = { EMAIL_ENABLED: 'true', IMAP_HOST: 'imap.gmail.com', IMAP_PORT: '993', IMAP_USER: user, IMAP_PASS: pass, IMAP_TLS: 'true',
        SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '465', SMTP_USER: user, SMTP_PASS: pass, SMTP_SECURE: 'true', EMAIL_FROM: user };
      for (const [k, v] of Object.entries(vals)) setEnv(k, v);
      save();
      console.log(C.g(L(`✓ Gmail connected (${user})`, `✓ Gmail を接続しました（${user}）`)));
      return;
    }
    console.log(C.y(L(`didn't work (${r.msg || 'sign-in failed'}). Check the address and the 16 letters.`, `うまくいきませんでした（${r.msg || 'サインイン失敗'}）。アドレスと16文字を確かめてください。`)));
  }
  console.log(C.d(L('  Skipped. Connect it later: Agent Hub → Email.', '  スキップしました。あとでエージェントハブ → メールからつなげます。')));
}
async function setupMicrosoft() {
  const { startMs365DeviceLogin, getMs365State, POND_MS365_APP_ID } = await import('../lib/ms365.js');
  let clientId = POND_MS365_APP_ID;
  if (!clientId) {
    console.log(L('  Microsoft sign-in needs an app ID from Microsoft Entra (one time, a few minutes): https://entra.microsoft.com →',
      '  Microsoft のサインインには Microsoft Entra のアプリ ID が必要です（最初の一度だけ、数分）：https://entra.microsoft.com →'));
    console.log(L('  App registrations → New registration → name it "Pond" → Register; then Authentication → Allow public client flows = Yes → Save.',
      '  アプリの登録 → 新規登録 → 名前を「Pond」にして登録 → Authentication で Allow public client flows = Yes → 保存。'));
    clientId = (await ask(L('  Application (client) ID (Enter to do it later in Agent Hub → Email):', '  アプリケーション（クライアント）ID（Enter であとでエージェントハブ → メールから）：'), '')).trim();
    if (!clientId) return;
  }
  let info;
  try {
    info = await startMs365DeviceLogin({ clientId, tenantId: clientId === POND_MS365_APP_ID ? 'common' : 'organizations' });
  } catch (err) {
    console.log(C.y(`  ${err.message || err}`));
    return;
  }
  console.log(`  ${L('Sign in at', 'サインインするページ：')} ${C.c(info.verificationUri)}   ${L('code:', 'コード：')} ${C.c(info.userCode)}`);
  openUrl(info.verificationUri);
  process.stdout.write(C.d(L('  Waiting for you to sign in… ', '  サインインを待っています… ')));
  const until = Date.now() + (info.expiresIn || 900) * 1000;
  while (Date.now() < until) {
    await new Promise((res) => setTimeout(res, 3000));
    const st = await getMs365State();
    if (st.enabled && (st.accessToken || st.refreshToken)) { console.log(C.g(L(`✓ connected (${st.accountEmail || 'Microsoft'})`, `✓ 接続しました（${st.accountEmail || 'Microsoft'}）`))); return; }
    if (st.lastError) { console.log(C.y(st.lastError)); return; }
  }
  console.log(C.y(L('timed out — sign in later from Agent Hub → Email.', 'タイムアウトしました。あとでエージェントハブ → メールからサインインしてください。')));
}
async function setupEmail() {
  if (emailConfigured()) return;
  console.log(`\n${L('Connect your email? Pond watches for important mail, sums it up and drafts replies.', 'メールをつなぎますか？ 大事なメールを見張って要約し、返信の下書きもします。')}`);
  console.log(`  ${C.c('1')}) Gmail`);
  console.log(`  ${C.c('2')}) ${L('Microsoft 365 / Outlook (work, school or personal)', 'Microsoft 365 / Outlook（仕事・学校・個人）')}`);
  console.log(`  ${C.c('3')}) ${L('Not now (Agent Hub → Email later)', '今はしない（あとでエージェントハブ → メール）')}`);
  const n = await ask(L('Choose', '番号を選んでください'), '3');
  if (n === '1') await setupGmail();
  else if (n === '2') await setupMicrosoft();
}

// ---------- Phone & away from home (optional): Tailscale + `tailscale serve` → https://<pc>.<tailnet>.ts.net ----------
function phoneBanner(url) {
  // Run by the installer: it prints the phone steps itself, last, under the password.
  if (process.env.POND_PASSWORD_FILE) { try { writeFileSync(`${process.env.POND_PASSWORD_FILE}.phone`, `${url}/app/`); return; } catch { /* show it here */ } }
  const line = '─'.repeat(52);
  process.on('exit', () => console.log([ // right under the password box
    `  ${L('\x1b[1mOn your phone\x1b[0m (anywhere):', '\x1b[1mスマホから\x1b[0m（外出先でも）：')}`,
    L('   1) Install the Tailscale app and sign in with the same account', '   1) Tailscale アプリを入れて、同じアカウントでサインイン'),
    `   2) ${L('Open', '開く：')} ${C.c(`${url}/app/`)}`,
    L('   3) iPhone: Share → Add to Home Screen — then notifications reach you too', '   3) iPhone は 共有 →「ホーム画面に追加」で、通知も届くようになります'),
    `  ${C.c(line)}`, '',
  ].join('\n')));
}
async function setupRemote({ canAsk }) {
  const port = Number(getEnv('PORT')) || 8787;
  let bin = findTailscale();
  let st = bin ? tailscaleStatus(bin) : null;
  const earlier = bin && tailscaleRunning(st) ? servedUrl(bin, port) : '';
  if (earlier) { phoneBanner(earlier); return; } // done earlier
  if (canAsk) {
    console.log(`\n${L('Use Pond from your phone too, even away from home? Tailscale links your phone and this PC privately — no one else can reach Pond — and gives it HTTPS, so notifications work. Free for personal use.',
      'スマホからも、外出先でも使いますか？ Tailscale がスマホとこのPCを非公開でつなぎます（他の人からは見えません）。HTTPS になるので通知も届きます。個人利用は無料です。')}`);
    if ((await ask(L('Set up Tailscale? (Y/n)', 'Tailscale を設定しますか？ (Y/n)'), 'Y')).toLowerCase() === 'n') return;
  } else if (process.env.POND_TAILSCALE !== '1') return;
  const failed = (why) => console.log(C.y(L(`Tailscale isn't set up (${why}). Run setup again any time: node scripts/setup.mjs`, `Tailscale は設定できませんでした（${why}）。いつでもセットアップをやり直せます：node scripts/setup.mjs`)));
  if (!bin) {
    if (process.platform === 'darwin') {
      console.log(L('  Install Tailscale from https://tailscale.com/download (opening it now), then run setup again.', '  https://tailscale.com/download から Tailscale をインストールして（今開きます）、セットアップをもう一度実行してください。'));
      openUrl('https://tailscale.com/download');
      return;
    }
    console.log(C.d(L('Installing Tailscale… (Windows may ask for permission)', 'Tailscale をインストール中…（Windows が許可を求めることがあります）')));
    if (!installTailscale()) return failed(L('install failed', 'インストールに失敗'));
    bin = findTailscale();
    for (let i = 0; i < 10 && !tailscaleStatus(bin); i++) await new Promise((res) => setTimeout(res, 1000)); // service starting
  }
  const linuxUser = process.platform === 'linux' && process.getuid?.() !== 0;
  st = tailscaleStatus(bin);
  if (!tailscaleRunning(st)) {
    console.log(L('Sign in to Tailscale in your browser (a Google, Microsoft, GitHub or Apple account works)…', 'ブラウザで Tailscale にサインインしてください（Google・Microsoft・GitHub・Apple のアカウントが使えます）…'));
    // On Linux, --operator lets this user run `tailscale serve` without sudo from now on.
    await runTailscale(bin, ['up', ...(linuxUser ? [`--operator=${os.userInfo().username}`] : [])], { sudo: linuxUser, onUrl: openUrl });
    st = tailscaleStatus(bin);
    if (!tailscaleRunning(st)) return failed(L('not signed in', 'サインインしていません'));
  }
  console.log(L('Giving Pond an HTTPS address on your tailnet… (the first time, Tailscale may open a page to allow HTTPS — press Enable)', 'tailnet 上に Pond の HTTPS アドレスを作っています…（初回は HTTPS を許可するページが開くことがあります。「Enable」を押してください）'));
  // Port 443 may already serve something else on this PC (another app's tailscale serve): never take it over.
  const https = freeHttpsPort(bin);
  const serveArgs = ['serve', '--bg', ...(https === 443 ? [] : [`--https=${https}`]), String(port)];
  let r = await runTailscale(bin, serveArgs, { onUrl: openUrl });
  if (!r.ok && linuxUser) r = await runTailscale(bin, serveArgs, { sudo: true, onUrl: openUrl });
  const url = servedUrl(bin, port);
  if (!url) return failed((r.out || '').trim().split('\n').pop() || 'tailscale serve');
  console.log(`${C.g('✓')} ${L('Pond on your tailnet:', 'tailnet 上の Pond：')} ${C.c(`${url}/app/`)}`);
  phoneBanner(url);
}

// ---------- the end of every path: where you live, email, phone, Python, browser, Blender ----------
// ---------- web search: works with no key (Bing, then DuckDuckGo); a Tavily key is optional ----------
async function setupSearch({ canAsk }) {
  let key = getEnv('TAVILY_API_KEY');
  if (canAsk && !key) {
    console.log(`\n${C.c(L('Web search', 'Web 検索'))} — ${L('works without a key (DuckDuckGo, then Bing; Google News for news). A Tavily API key gives cleaner results (free tier at tavily.com).', 'キーなしでも使えます（DuckDuckGo → Bing、ニュースは Google News）。Tavily の API キーがあると結果がきれいになります（tavily.com に無料枠あり）。')}`);
    key = await askSecret(L('  Tavily API key (Enter to skip):', '  Tavily の API キー（Enter でスキップ）：'));
    if (key) { setEnv('TAVILY_API_KEY', key); save(); }
  }
  // One quick search, so a blocked network shows up now rather than in the first chat.
  try {
    const { CONFIG } = await import('../lib/config.js');
    const { webSearch } = await import('../lib/web.js');
    CONFIG.language = LANG;
    if (key) CONFIG.search.tavilyApiKey = key;
    const r = await Promise.race([webSearch('weather', 3), new Promise((_, no) => setTimeout(() => no(new Error('timed out')), 20_000))]);
    const name = { tavily: 'Tavily', searxng: 'SearXNG', deepseek: 'DeepSeek', bing: 'Bing', duckduckgo: 'DuckDuckGo', news: 'Google News' }[r.backend] || r.backend;
    if (r.fallbackFrom === 'tavily') console.log(C.y(L(`  ⚠ Tavily didn't answer (${r.note || 'check the key'}) — using ${name} for now. Change the key in Agent Hub → MCP & API.`, `  ⚠ Tavily が応答しませんでした（${r.note || 'キーを確認してください'}）。今は ${name} を使います。キーはエージェントハブ → MCP & API で変更できます。`)));
    else console.log(C.g(L(`  ✓ Web search works (${name})`, `  ✓ Web 検索が使えます（${name}）`)));
  } catch (err) {
    console.log(C.y(L(`  ⚠ Web search didn't work just now (${String(err?.message || err).slice(0, 220)}). Pond can still use the browser; try Agent Hub → MCP & API → Test search later.`, `  ⚠ 今は Web 検索ができませんでした（${String(err?.message || err).slice(0, 220)}）。ブラウザ操作は使えます。あとでエージェントハブ → MCP & API → 検索テストで確認してください。`)));
  }
}

async function finish({ canAsk }) {
  if (canAsk && !getEnv('USER_LOCATION')) {
    const location = await ask(L('\nYour city, for local suggestions (Enter to skip):', '\n住んでいる地域（近くの提案に使います。Enter でスキップ）：'), '');
    if (location) applyConfig({ location });
  }
  if (canAsk) await setupEmail();
  await setupSearch({ canAsk });
  await setupRemote({ canAsk });
  await ensurePython();
  await ensureBrowser({ canAsk });
  await ensureBlender({ canAsk });
  process.exit(0);
}

if (!interactive && args.update) {
  // Updating an existing install (the installer passes --update): keep every setting, just bring the environment up to date.
  console.log(C.g(L('✓ Updated — your settings and chats are kept.', '✓ 更新しました。設定と履歴はそのままです。')));
  await ensurePython();
  await ensureBrowser({ canAsk: false });
  await ensureBlender({ canAsk: false });
  process.exit(0);
}

if (!interactive) {
  if (process.env.POND_SMALLTIDE === '1' && !args['base-url']) await setupSmalltide();
  else if (!args['base-url']) console.log(C.d(L('Skipping interactive setup (no terminal). Edit .env or use Agent Hub → LLM Engine later.', '対話式のセットアップはスキップしました（ターミナルがありません）。あとで .env を編集するか、エージェントハブ → LLMエンジンで設定してください。')));
  await finish({ canAsk: false });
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
  if (keep !== 'n') { console.log(C.g(L('✓ Keeping current model settings', '✓ 現在のモデル設定をそのまま使います'))); await finish({ canAsk: true }); }
}

process.stdout.write(C.d(L('Looking for local model servers… ', 'ローカルのモデルサーバーを探しています… ')));
const found = [];
await Promise.all(LOCAL.map(async ([name, url]) => {
  const r = await listModels(url);
  if (r.ok) found.push({ name: isSmalltideUrl(url) && r.models.some((m) => /inkling/i.test(m)) ? 'SmallTide' : name, url, models: r.models });
  else if (r.status === 401 || r.status === 403) found.push({ name, url, locked: true }); // running, but wants a key
}));
console.log(found.length ? C.g(L(`found ${found.map((f) => f.name).join(', ')}`, `見つかりました：${found.map((f) => f.name).join(', ')}`)) : L('none running', '起動中のものはありません'));

// Nothing on SmallTide's port and a GPU it can use: offer to set the whole thing up.
if (!found.some((f) => isSmalltideUrl(f.url))) {
  const gpu = findSmalltideGpu();
  if (gpu) {
    console.log(`\n${C.c(L('This PC can run a model on its own GPU:', 'このPCの GPU でモデルを動かせます：'))} ${gpu.name} (${gpu.gb} GB)`);
    console.log(L(`SmallTide runs Inkling-2-Mini (text and images) on it — free and private, nothing leaves this PC. Download: about ${SMALLTIDE_DOWNLOAD_GB} GB.`,
      `SmallTide がこの GPU で Inkling-2-Mini（テキストと画像）を動かします。無料で、データはこのPCから出ません。ダウンロードは約 ${SMALLTIDE_DOWNLOAD_GB} GB です。`));
    if ((await ask(L('Install SmallTide and use it? (Y/n)', 'SmallTide をインストールして使いますか？ (Y/n)'), 'Y')).toLowerCase() !== 'n') {
      if (await setupSmalltide()) await finish({ canAsk: true });
    }
  }
}

const choices = [
  ...found.map((f) => ({ label: `${f.name} — ${f.url} ${f.locked ? C.y(L('(needs API key)', '（API キーが必要）')) : L(`(${f.models.length} model${f.models.length === 1 ? '' : 's'})`, `（モデル ${f.models.length} 個）`)}`, baseUrl: f.url, local: true, locked: f.locked, models: f.models })),
  { label: 'OpenAI (api.openai.com)', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  { label: L('Another server or cloud API (a GPU box on your network, OpenRouter, DeepSeek…)', '別のサーバーかクラウド API（ネットワーク上の GPU マシン、OpenRouter、DeepSeek など）'), custom: true },
  { label: L('Skip for now (configure later in Agent Hub → LLM Engine)', '今はスキップ（あとでエージェントハブ → LLMエンジンで設定）'), skip: true },
];
choices.forEach((c, i) => console.log(`  ${C.c(String(i + 1))}) ${c.label}`));
const pick = choices[Math.max(0, Math.min(choices.length - 1, Number(await ask(L('Choose', '番号を選んでください'), '1')) - 1))];
if (pick.skip) { console.log(C.y(L('Skipped. Pond will start, but needs a model before it can chat.', 'スキップしました。Pond は起動しますが、チャットするにはモデルの設定が必要です。'))); await finish({ canAsk: true }); }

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
applyConfig({ baseUrl, apiKey, model });
console.log(`\n${C.g(L('✓ Saved to .env', '✓ .env に保存しました'))}: ${C.c(model)} — ${C.c(baseUrl)}`);
await finish({ canAsk: true });
