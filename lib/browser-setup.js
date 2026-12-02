// Browser automation for Pond = Microsoft's Playwright MCP server (loaded on demand, only when a task needs a browser).
// Shared by the server (startup migration) and scripts/setup.mjs. No Pond imports here, so setup can use it directly.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.OPEN_DOTS_DATA_DIR ? path.resolve(process.env.OPEN_DOTS_DATA_DIR) : path.join(ROOT, 'data');
// Page snapshots and screenshots the browser saves as files go here (not into the Pond folder itself).
export const BROWSER_OUTPUT_DIR = path.join(DATA, 'browser');

export const PLAYWRIGHT_PKG = '@playwright/mcp@latest';

// Pond's own browser window also listens for DevTools on 127.0.0.1:<port>, so the live view (lib/browser-live.js)
// can show it on your phone and pass your taps to it. Playwright MCP reads this file (--config); the server
// rewrites it with the real port on every start (Pond's port + 1000, or POND_BROWSER_CDP_PORT).
export const PLAYWRIGHT_CONFIG = path.join(BROWSER_OUTPUT_DIR, 'playwright-mcp.json');
export function writePlaywrightConfig(cdpPort = 9787, { onlyIfMissing = false } = {}) {
  if (onlyIfMissing && existsSync(PLAYWRIGHT_CONFIG)) return;
  try {
    mkdirSync(BROWSER_OUTPUT_DIR, { recursive: true });
    writeFileSync(PLAYWRIGHT_CONFIG, `${JSON.stringify({ browser: { launchOptions: { args: [`--remote-debugging-port=${cdpPort}`] } } }, null, 2)}\n`);
  } catch { /* the browser still works, just without the live view */ }
}

const which = (c) => {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [c], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? String(r.stdout).split(/\r?\n/)[0].trim() : '';
};

// Google Chrome (or a Linux Chromium) already on this computer, if any.
export function findChrome() {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    const p = roots.map((r) => path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')).find((f) => existsSync(f));
    return p ? { path: p, chromium: false } : null;
  }
  if (process.platform === 'darwin') {
    const p = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', path.join(process.env.HOME || '', 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')].find((f) => existsSync(f));
    return p ? { path: p, chromium: false } : null;
  }
  for (const c of ['google-chrome-stable', 'google-chrome']) { const p = which(c); if (p) return { path: p, chromium: false }; }
  for (const c of ['chromium', 'chromium-browser']) { const p = which(c); if (p) return { path: p, chromium: true }; }
  return null;
}

// Which browser Playwright drives: Chrome if installed; Edge on Windows (always there); otherwise Playwright's own
// Chromium build, which needs a one-time download (installBrowserCommand).
export function playwrightBrowser() {
  const chrome = findChrome();
  if (chrome && !chrome.chromium) return { args: [], label: 'Google Chrome', needsDownload: false };
  if (chrome?.chromium) return { args: ['--browser', 'chromium', '--executable-path', chrome.path], label: 'Chromium', needsDownload: false };
  if (process.platform === 'win32') return { args: ['--browser', 'msedge'], label: 'Microsoft Edge', needsDownload: false };
  return { args: ['--browser', 'chromium'], label: "Playwright's Chromium", needsDownload: true };
}
export const installBrowserCommand = () => ['npx', ['-y', PLAYWRIGHT_PKG, 'install-browser', 'chrome-for-testing']];

// Two ways to browse:
//  - 'own'    (default) Pond's own Chrome window with its own profile. Simple, but it is a browser launched for
//             automation and signed in to nothing, so many sites treat it as a bot and block it.
//  - 'chrome' your everyday Chrome, through the "Playwright MCP Bridge" extension (--extension): your sign-ins,
//             cookies and extensions, and to sites it is just your browser. The extension's token (shown in the
//             extension) skips the "allow this connection?" prompt in Chrome each time Pond connects.
export const EXTENSION_TOKEN_ENV = 'PLAYWRIGHT_MCP_EXTENSION_TOKEN';
export function playwrightEntry({ enabled = true, mode = 'own', token = '' } = {}) {
  const chrome = mode === 'chrome';
  if (!chrome) writePlaywrightConfig(9787, { onlyIfMissing: true });
  return {
    name: 'browser',
    transport: 'stdio',
    url: '',
    command: 'npx',
    args: ['-y', PLAYWRIGHT_PKG, ...(chrome ? ['--extension'] : [...playwrightBrowser().args, '--config', PLAYWRIGHT_CONFIG]), '--caps', 'vision', '--output-dir', BROWSER_OUTPUT_DIR],
    env: chrome && token ? { [EXTENSION_TOKEN_ENV]: String(token).trim() } : {},
    headers: {},
    enabled,
    createdAt: new Date().toISOString(),
  };
}

export const browserMode = (x) => ((x?.args || []).includes('--extension') ? 'chrome' : 'own');
export const isChromeDevtoolsEntry = (x) => (x?.args || []).some((a) => String(a).includes('chrome-devtools-mcp'));
export const isPlaywrightEntry = (x) => (x?.args || []).some((a) => String(a).includes('@playwright/mcp'));

// Browser entries made before the live view: Pond's own window gets the --config that opens its DevTools port, and
// both modes get --caps vision (screenshots + coordinate clicks: the live view's way in when there is no port, as
// with your Chrome through the extension). Returns the new list, or null if nothing changed.
export function addLiveView(list) {
  const arr = Array.isArray(list) ? list : [];
  let changed = false;
  const out = arr.map((x) => {
    if (!isPlaywrightEntry(x)) return x;
    const args = [...(x.args || [])];
    const at = () => { const i = args.indexOf('--output-dir'); return i === -1 ? args.length : i; };
    let touched = false;
    if (browserMode(x) !== 'chrome' && !args.includes('--config')) { args.splice(at(), 0, '--config', PLAYWRIGHT_CONFIG); touched = true; }
    if (!args.includes('--caps')) { args.splice(at(), 0, '--caps', 'vision'); touched = true; }
    if (!touched) return x;
    changed = true;
    return { ...x, args };
  });
  return changed ? out : null;
}

// Pond used to set up Chrome DevTools MCP; Playwright MCP replaces it. Returns the new list, or null if nothing changed.
export function migrateBrowserServers(list) {
  const arr = Array.isArray(list) ? list : [];
  if (!arr.some(isChromeDevtoolsEntry)) return null;
  const out = [];
  let havePw = arr.some(isPlaywrightEntry);
  for (const x of arr) {
    if (!isChromeDevtoolsEntry(x)) { out.push(x); continue; }
    if (!havePw) { out.push(playwrightEntry({ enabled: x.enabled !== false })); havePw = true; }
  }
  return out;
}
