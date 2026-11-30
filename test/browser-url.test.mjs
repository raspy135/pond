// Browser tool calls (Playwright MCP) get Pond's own links fixed before they reach the browser.
// The failing URLs below are the ones models actually sent.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'pond-browser-url-'));
const dataDir = path.join(tmp, 'data');
const shareDir = path.join(tmp, 'Pond Share');
process.env.OPEN_DOTS_DATA_DIR = dataDir;
process.env.OPEN_DOTS_PORT = '8787';
await mkdir(path.join(dataDir, 'artifacts'), { recursive: true });
await mkdir(shareDir, { recursive: true });
await writeFile(path.join(dataDir, 'artifacts', 'mx26tnel3pb6.json'), JSON.stringify({ id: 'mx26tnel3pb6', title: 'Toy', type: 'html', content: '<p>hi</p>' }));
await writeFile(path.join(shareDir, 'gummy-worms.html'), '<p>worms</p>');

const { fixBrowserUrl } = await import('../lib/tools.js');
const { CONFIG } = await import('../lib/config.js');
CONFIG.shareDir = shareDir; // config only takes OPEN_DOTS_* from the environment
const pond = 'http://127.0.0.1:8787';
try {
  // Relative Pond links (became https://artifacts/<id>)
  assert.equal((await fixBrowserUrl('/artifacts/mx26tnel3pb6')).url, `${pond}/artifacts/mx26tnel3pb6`);
  assert.equal((await fixBrowserUrl('artifacts/mx26tnel3pb6')).url, `${pond}/artifacts/mx26tnel3pb6`);
  assert.equal((await fixBrowserUrl('/html/abc123?embed=1')).url, `${pond}/html/abc123?embed=1`);
  assert.equal((await fixBrowserUrl('/share/gummy-worms.html')).url, `${pond}/share/gummy-worms.html`);
  // Guessed ports for a page Pond has
  for (const guess of ['http://localhost:3000', 'http://localhost:8080', 'http://127.0.0.1:8000']) {
    assert.equal((await fixBrowserUrl(`${guess}/artifacts/mx26tnel3pb6`)).url, `${pond}/artifacts/mx26tnel3pb6`, guess);
  }
  assert.equal((await fixBrowserUrl('http://localhost:3000/share/gummy-worms.html')).url, `${pond}/share/gummy-worms.html`);
  // file:// inside Pond Share -> its /share/ link; elsewhere -> a clear error pointing at share_file
  assert.equal((await fixBrowserUrl(pathToFileURL(path.join(shareDir, 'gummy-worms.html')).href)).url, `${pond}/share/gummy-worms.html`);
  const outside = await fixBrowserUrl(pathToFileURL(path.join(tmp, 'gummy-worms.html')).href);
  assert.ok(outside.error && /share_file/.test(outside.error), 'file:// outside Pond Share explains how to open it');
  // Left alone: real websites, other local apps, unknown ids, Pond's own correct address
  for (const keep of ['https://example.com/artifacts/x', 'http://localhost:3000/', 'http://localhost:3000/artifacts/nope', `${pond}/artifacts/mx26tnel3pb6`, 'about:blank']) {
    assert.equal((await fixBrowserUrl(keep)).url, keep, keep);
  }
  console.log('   ✓ Browser URLs for Pond pages fixed (relative, guessed ports, file://)');
} finally {
  await rm(tmp, { recursive: true, force: true });
}
process.exit(0);
