// Live browser: watch and drive Pond's browser from the phone or another computer, two ways:
//  - 'cdp': Pond's own browser window (Playwright MCP, 'own' mode) also listens for DevTools on 127.0.0.1:<cdpPort>
//    (lib/browser-setup.js). Its current tab streams as JPEG frames (Page.startScreencast); taps, typing and
//    scrolling become input events.
//  - 'mcp': no such port — your everyday Chrome through the extension, or a browser that ignored the flag. The
//    Playwright MCP server itself takes a screenshot about once a second and clicks / scrolls / types by
//    coordinates (--caps vision). Only after Pond has used the browser, so it never opens one on its own.
// Nothing runs while no one is watching.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG, env } from './config.js';
import { connectCdp } from './cdp.js';
import { readJson } from './storage.js';
import { BROWSER_OUTPUT_DIR } from './browser-setup.js';
import { browserUsed, callBrowserTool } from './mcp.js';

export const cdpPort = () => Number(env.POND_BROWSER_CDP_PORT) || (Number(CONFIG.port) || 8787) + 1000;
const base = () => `http://127.0.0.1:${cdpPort()}`;
const FRAME_GAP_MS = 300; // at most ~3 frames a second per watcher

const watchers = new Set();
let cdp = null;
let current = null;   // the tab being shown
let pinnedId = null;  // a tab the watcher picked
let tabs = [];
let frame = null;     // { data, w, h }
let state = 'idle';
let poller = null;
let idleTimer = null;
let busy = false;
let driver = 'cdp'; // or 'mcp'
let mcpTicks = 0;
const FRAME_FILE = path.join(BROWSER_OUTPUT_DIR, 'live-frame.jpeg');

async function listPages() {
  try {
    const r = await fetch(`${base()}/json/list`, { signal: AbortSignal.timeout(2000) });
    const all = await r.json();
    return all
      .filter((t) => t.type === 'page' && t.webSocketDebuggerUrl && !/^(devtools|chrome-extension|chrome|edge):/.test(t.url))
      .map((t) => ({ id: t.id, url: t.url, title: t.title, ws: t.webSocketDebuggerUrl }));
  } catch { return null; } // the browser isn't open (or isn't Pond's own window)
}

const send = (w, event, data) => { try { w.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* gone */ } };
// 'own' = Pond's own browser window (the live view works); 'chrome' = your Chrome through the extension (it can't).
let mode = 'own';
async function readMode() {
  try {
    const b = (await readJson('mcp.json', [])).find((x) => x?.name === 'browser' || (x?.args || []).some((a) => String(a).includes('@playwright/mcp')));
    mode = (b?.args || []).includes('--extension') ? 'chrome' : 'own';
  } catch { /* keep */ }
}
const statusPayload = () => ({
  state,
  mode,
  driver,
  url: current?.url || '',
  title: current?.title || '',
  currentId: current?.id || null,
  tabs: tabs.map(({ id, url, title }) => ({ id, url, title })),
});
function broadcastStatus() { for (const w of watchers) send(w, 'status', statusPayload()); }

function pushFrame() {
  const now = Date.now();
  for (const w of watchers) {
    const wait = w.lastSent + FRAME_GAP_MS - now;
    if (wait <= 0) { w.lastSent = now; send(w, 'frame', frame); continue; }
    if (!w.pending) w.pending = setTimeout(() => { w.pending = null; w.lastSent = Date.now(); send(w, 'frame', frame); }, wait);
  }
}

function detach() {
  if (cdp) { try { cdp.close(); } catch { /* closed */ } }
  cdp = null;
  current = null;
}

async function attach(target) {
  detach();
  const c = await connectCdp(target.ws);
  cdp = c;
  current = target;
  c.on('close', () => { if (cdp === c) { cdp = null; current = null; } });
  c.on('Page.screencastFrame', (p) => {
    c.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
    frame = { data: p.data, w: p.metadata?.deviceWidth || frame?.w || 1280, h: p.metadata?.deviceHeight || frame?.h || 800 };
    pushFrame();
  });
  c.on('Page.frameNavigated', (p) => { if (!p.frame?.parentId && current) { current = { ...current, url: p.frame.url }; broadcastStatus(); } });
  await c.send('Page.enable');
  // A first picture right away; the screencast only sends frames when something changes.
  const m = await c.send('Page.getLayoutMetrics').catch(() => ({}));
  const vp = m.cssVisualViewport || m.layoutViewport || {};
  const shot = await c.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }).catch(() => null);
  if (shot?.data) { frame = { data: shot.data, w: vp.clientWidth || 1280, h: vp.clientHeight || 800 }; pushFrame(); }
  await c.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 1600, everyNthFrame: 1 });
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    await readMode();
    const pages = await listPages();
    if (!pages) {
      tabs = [];
      if (cdp) detach();
      if (browserUsed()) { driver = 'mcp'; await mcpTick(); return; }
      driver = 'cdp';
      if (state !== 'no-browser') { frame = null; state = 'no-browser'; broadcastStatus(); }
      return;
    }
    driver = 'cdp';
    tabs = pages;
    const want = pages.find((p) => p.id === pinnedId) || pages.find((p) => p.id === current?.id) || pages[0];
    if (!want) { if (state !== 'no-tab') { detach(); state = 'no-tab'; broadcastStatus(); } return; }
    if (!cdp || want.id !== current?.id) {
      try { await attach(want); state = 'live'; } catch (err) { state = 'error'; detach(); }
      broadcastStatus();
    } else {
      const fresh = pages.find((p) => p.id === current.id);
      if (fresh && (fresh.title !== current.title || fresh.url !== current.url)) { current = { ...current, title: fresh.title, url: fresh.url }; }
      broadcastStatus();
    }
  } finally { busy = false; }
}

// 'mcp' driver: one screenshot per tick (the file is overwritten each time), the URL and title every few ticks.
const resultText = (r) => (r?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
function evalResult(r) {
  const m = resultText(r).match(/### Result\n([\s\S]*?)(?:\n### |$)/);
  try { return m ? JSON.parse(m[1]) : null; } catch { return null; }
}
async function mcpTick() {
  try {
    if (mcpTicks++ % 4 === 0 || !frame) {
      const info = evalResult(await callBrowserTool('browser_evaluate', { function: '() => [location.href, document.title, innerWidth, innerHeight]' }));
      if (Array.isArray(info)) {
        current = { id: 'mcp', url: String(info[0] || ''), title: String(info[1] || '') };
        frame = { ...(frame || {}), w: Number(info[2]) || frame?.w || 1280, h: Number(info[3]) || frame?.h || 800 };
      }
    }
    const shot = await callBrowserTool('browser_take_screenshot', { type: 'jpeg', filename: FRAME_FILE });
    if (shot?.isError) throw new Error(resultText(shot).slice(0, 200) || 'screenshot failed');
    const data = (await readFile(FRAME_FILE)).toString('base64');
    frame = { w: frame?.w || 1280, h: frame?.h || 800, data };
    if (state !== 'live') { state = 'live'; broadcastStatus(); } else if (mcpTicks % 4 === 1) broadcastStatus();
    pushFrame();
  } catch (err) {
    const missing = /missing-tool/.test(String(err?.message));
    const s = missing ? 'needs-restart' : 'no-browser';
    if (state !== s) { state = s; frame = null; broadcastStatus(); }
  }
}

function start() {
  clearTimeout(idleTimer); idleTimer = null;
  if (!poller) { poller = setInterval(() => tick().catch(() => {}), 1000); tick().catch(() => {}); }
}
function stopSoon() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (watchers.size) return;
    clearInterval(poller); poller = null;
    if (cdp) cdp.send('Page.stopScreencast').catch(() => {});
    detach(); frame = null; state = 'idle'; pinnedId = null;
  }, 15_000);
}

// GET /api/browser/live — a server-sent event stream of 'status' and 'frame' events while the page is open.
export function addLiveWatcher(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 2000\n\n');
  const w = { res, lastSent: 0, pending: null };
  watchers.add(w);
  send(w, 'status', statusPayload());
  if (frame) { w.lastSent = Date.now(); send(w, 'frame', frame); }
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 20_000);
  req.on('close', () => { clearInterval(ping); clearTimeout(w.pending); watchers.delete(w); if (!watchers.size) stopSoon(); });
  start();
}

const KEYS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Backspace: { code: 'Backspace', keyCode: 8 }, Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 }, ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
};

// POST /api/browser/input — { type: 'tap', x, y } (0..1 of the picture) | { type: 'scroll', x, y, dy } |
// { type: 'text', text } | { type: 'key', key } | { type: 'back' } | { type: 'tab', id }
export async function liveInput(ev = {}) {
  if (ev.type === 'tab') { pinnedId = String(ev.id || '') || null; await tick(); return { ok: true }; }
  if (driver === 'mcp' && frame) return mcpInput(ev);
  if (!cdp || !frame) return { ok: false, error: 'The browser isn’t open right now.' };
  const at = () => ({ x: Math.round(Math.max(0, Math.min(1, Number(ev.x) || 0)) * frame.w), y: Math.round(Math.max(0, Math.min(1, Number(ev.y) || 0)) * frame.h) });
  switch (ev.type) {
    case 'tap': {
      const { x, y } = at();
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      return { ok: true };
    }
    case 'scroll': {
      const { x, y } = at();
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: Math.max(-4000, Math.min(4000, Number(ev.dy) || 0)) });
      return { ok: true };
    }
    case 'text': {
      const text = String(ev.text || '').slice(0, 2000);
      if (text) await cdp.send('Input.insertText', { text });
      return { ok: true };
    }
    case 'key': {
      const k = KEYS[ev.key];
      if (!k) return { ok: false, error: 'Unknown key' };
      const base2 = { key: ev.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode };
      await cdp.send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base2, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base2 });
      return { ok: true };
    }
    case 'back': {
      const h = await cdp.send('Page.getNavigationHistory');
      const prev = h.entries?.[h.currentIndex - 1];
      if (prev) await cdp.send('Page.navigateToHistoryEntry', { entryId: prev.id });
      return { ok: true };
    }
    default: return { ok: false, error: 'Unknown input' };
  }
}

// The same input through the Playwright MCP server (coordinates in CSS pixels of the viewport).
async function mcpInput(ev) {
  const at = () => ({ x: Math.round(Math.max(0, Math.min(1, Number(ev.x) || 0)) * frame.w), y: Math.round(Math.max(0, Math.min(1, Number(ev.y) || 0)) * frame.h) });
  const run = async (tool, args) => { const r = await callBrowserTool(tool, args); if (r?.isError) throw new Error(resultText(r).slice(0, 200)); };
  switch (ev.type) {
    case 'tap': await run('browser_mouse_click_xy', at()); break;
    case 'scroll': await run('browser_mouse_move_xy', at()); await run('browser_mouse_wheel', { deltaX: 0, deltaY: Math.max(-4000, Math.min(4000, Number(ev.dy) || 0)) }); break;
    case 'text': {
      const text = String(ev.text || '').slice(0, 2000);
      if (text) {
        await run('browser_evaluate', { function: `() => { const t = ${JSON.stringify(text)}; const el = document.activeElement; if (document.execCommand('insertText', false, t)) return true; if (el && 'value' in el) { el.value += t; el.dispatchEvent(new Event('input', { bubbles: true })); return true; } return false; }` });
      }
      break;
    }
    case 'key': if (!KEYS[ev.key]) return { ok: false, error: 'Unknown key' }; await run('browser_press_key', { key: ev.key }); break;
    case 'back': await run('browser_navigate_back', {}); break;
    default: return { ok: false, error: 'Unknown input' };
  }
  setTimeout(() => tick().catch(() => {}), 150); // show the result right away
  return { ok: true };
}
