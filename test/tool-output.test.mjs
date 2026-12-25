// Big tool results are saved to a file, and read_file can read all of it back without losing any. Run: node test/tool-output.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'pond-tool-output-'));
process.env.OPEN_DOTS_DATA_DIR = path.join(tmp, 'data');
await mkdir(path.join(tmp, 'files', '.pond-tool-results'), { recursive: true });
const { CONFIG } = await import('../lib/config.js');
CONFIG.fsRoot = path.join(tmp, 'files'); // set here: POND_FS_ROOT is only read from .env, and that is the real folder
const { saveBigResult } = await import('../lib/tool-output.js');
const { runTool } = await import('../lib/tools.js');
const len = (r) => JSON.stringify(r).length;
const saved = (r) => readFile(r.saved_to_file, 'utf8');
try {
  // Clean-up only takes our own old files.
  const dir = path.join(tmp, 'files', '.pond-tool-results'), old = new Date(Date.now() - 20 * 86_400_000);
  for (const n of ['20200101-000000-web_fetch-abcdef.txt', 'mine.txt']) { await writeFile(path.join(dir, n), 'x'); await utimes(path.join(dir, n), old, old); }

  const small = { ok: true, text: 'a'.repeat(3000) };
  assert.equal(await saveBigResult('web_fetch', {}, small), small, 'small results stay as they are');

  const page = Array.from({ length: 900 }, (_, i) => `line ${i + 1}: "quoted" \\ text 日本語`).join('\n');
  const a = await saveBigResult('web_fetch', {}, { ok: true, url: 'https://example.com', title: 'T', text: page });
  assert.equal(await saved(a), page); assert.equal(a.url, 'https://example.com'); assert.equal(a.lines, 900); assert.ok(a.preview_end.includes('line 900'));
  assert.ok(len(a) < 4000, `what the model gets is small (${len(a)})`);

  const list = { ok: true, results: Array.from({ length: 40 }, (_, i) => ({ title: `Result ${i}`, url: `https://example.com/${i}`, snippet: 's'.repeat(400) })) };
  const b = await saveBigResult('web_search', {}, list);
  assert.deepEqual(JSON.parse(await saved(b)), list); assert.ok(b.preview.includes('Result 5') && b.preview.includes('https://example.com/5')); assert.ok(len(b) < 4000);

  const two = { stdout: 'o'.repeat(9000), stderr: 'e'.repeat(2000), code: 1 }; // the shorter text must not disappear
  assert.deepEqual(JSON.parse(await saved(await saveBigResult('run_shell', {}, two))), two);

  const c = await saveBigResult('use_tool', { tool: 'Get Scene/../x' }, { content: [{ type: 'text', text: page }, { type: 'text', text: 'second' }] });
  assert.equal(await saved(c), `${page}\nsecond`); assert.equal(path.dirname(c.saved_to_file), dir, 'a tool name cannot leave the folder');

  for (const name of ['read_file', 'use_skill', 'load_tools']) { const r = { content: page }; assert.equal(await saveBigResult(name, {}, r), r, `${name} is never saved`); }
  const noReader = { text: page }; assert.equal(await saveBigResult('web_fetch', {}, noReader, { canRead: false }), noReader);

  // Reading it back in pieces gives every character, and each piece fits what llm.js passes on (14,000).
  let got = '', offset = 0, calls = 0;
  for (;;) { const r = await runTool('read_file', { path: a.saved_to_file, offset }); assert.ok(len(r) <= 14_000, `piece fits (${len(r)})`); got += r.content; calls++; if (!r.truncated) break; offset = r.next_offset; }
  assert.equal(got, page); assert.ok(calls > 1);
  let rows = 0, from = 1;
  for (;;) { const r = await runTool('read_file', { path: a.saved_to_file, start_line: from }); assert.ok(len(r) <= 14_000); rows += r.content.split('\n').length; if (!r.truncated) break; from = r.next_start_line; }
  assert.equal(rows, 900);
  const hit = await runTool('read_file', { path: a.saved_to_file, pattern: 'line 777:' }); assert.equal(hit.matches, 1); assert.ok(hit.content.includes('line 777:'));
  await writeFile(path.join(tmp, 'files', 'min.js'), `${'x'.repeat(50_000)}needle${'y'.repeat(50_000)}`);
  const long = await runTool('read_file', { path: 'min.js', pattern: 'needle' }); assert.ok(long.content.includes('needle') && len(long) < 4000, 'a match in a huge line is shown, not the line');

  const left = await readdir(dir); assert.ok(!left.includes('20200101-000000-web_fetch-abcdef.txt') && left.includes('mine.txt'));
  console.log('✅ tool-output: all passed');
} finally { await rm(tmp, { recursive: true, force: true }); }
process.exit(0);
