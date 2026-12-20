// Image normalization for vision models: WebP/GIF tool screenshots, staged files, chat uploads,
// and already-persisted session WebP images are converted to PNG/JPEG so PNG/JPEG-only servers accept them.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile, readdir } from 'node:fs/promises';

const tmpData = mkdtempSync(path.join(os.tmpdir(), 'pond-images-test-'));
process.env.OPEN_DOTS_DATA_DIR = tmpData;

const { detectImageMime, saveToolImage, stageImageForModel } = await import('../lib/images.js');
const { saveChatImages, prepareSessionChatTurn } = await import('../lib/llm.js');
const { PYTHON_RUNS_DIR, runPythonCode, detectPython } = await import('../lib/python.js');

const py = await detectPython();
assert.ok(py, 'Python is needed for image conversion tests');

// Generate tiny real PNG, JPEG, WebP, and GIF fixtures in tmpData using Pillow.
const fixturesDir = path.join(tmpData, 'fixtures');
await mkdir(fixturesDir, { recursive: true });
const gen = await runPythonCode({
  code: [
    'from PIL import Image',
    `d = ${JSON.stringify(fixturesDir)}`,
    "im = Image.new('RGBA', (24, 24), (20, 120, 220, 200))",
    "im.save(d + '/sample.png', 'PNG')",
    "im.save(d + '/sample.webp', 'WEBP')",
    "im.convert('RGB').save(d + '/sample.jpg', 'JPEG')",
    "im.convert('P').save(d + '/sample.gif', 'GIF')",
    "im.convert('RGB').save(d + '/sample.bmp', 'BMP')",
  ].join('\n'),
  timeoutSec: 30,
  trusted: true,
});
assert.equal(gen.ok, true, `Fixture generation failed: ${gen.stderr}`);

const pngBuf = readFileSync(path.join(fixturesDir, 'sample.png'));
const jpgBuf = readFileSync(path.join(fixturesDir, 'sample.jpg'));
const webpBuf = readFileSync(path.join(fixturesDir, 'sample.webp'));
const gifBuf = readFileSync(path.join(fixturesDir, 'sample.gif'));

// 1) Magic-byte detection
assert.equal(detectImageMime(pngBuf), 'image/png');
assert.equal(detectImageMime(jpgBuf), 'image/jpeg');
assert.equal(detectImageMime(webpBuf), 'image/webp');
assert.equal(detectImageMime(gifBuf), 'image/gif');
assert.equal(detectImageMime(Buffer.from('not an image')), null);
console.log('ok   detectImageMime identifies PNG, JPEG, WebP, GIF');

// 2) saveToolImage: WebP (and mislabeled WebP) → converted to PNG, temp raw file cleaned up
for (const hinted of ['image/webp', 'image/png']) {
  const saved = await saveToolImage(webpBuf.toString('base64'), hinted, 1);
  assert.equal(saved.mime, 'image/png', `expected image/png for hinted ${hinted}`);
  assert.match(saved.name, /^screenshot-2\.png$/);
  const full = path.join(PYTHON_RUNS_DIR, saved.file);
  assert.equal(detectImageMime(readFileSync(full)), 'image/png');
  const files = await readdir(path.dirname(full));
  assert.deepEqual(files, ['screenshot-2.png'], 'raw temp webp removed');
}
console.log('ok   saveToolImage converts WebP (even mislabeled) to PNG');

// 3) saveToolImage: normal PNG / JPEG pass through unchanged
const savedPng = await saveToolImage(pngBuf.toString('base64'), 'image/png', 0);
assert.equal(savedPng.mime, 'image/png');
assert.equal(detectImageMime(readFileSync(path.join(PYTHON_RUNS_DIR, savedPng.file))), 'image/png');
const savedJpg = await saveToolImage(jpgBuf.toString('base64'), 'image/jpeg', 0);
assert.equal(savedJpg.mime, 'image/jpeg');
assert.equal(detectImageMime(readFileSync(path.join(PYTHON_RUNS_DIR, savedJpg.file))), 'image/jpeg');
console.log('ok   saveToolImage keeps PNG and JPEG as-is');

// 4) stageImageForModel: WebP and GIF converted to PNG
for (const name of ['sample.webp', 'sample.gif']) {
  const staged = await stageImageForModel(path.join(fixturesDir, name));
  assert.equal(staged.mime, 'image/png', `expected PNG for staged ${name}`);
  assert.equal(detectImageMime(readFileSync(path.join(PYTHON_RUNS_DIR, staged.file))), 'image/png');
}
console.log('ok   stageImageForModel converts WebP and GIF to PNG');

// 5) saveChatImages: WebP data URL converted to PNG
const uploaded = await saveChatImages([`data:image/webp;base64,${webpBuf.toString('base64')}`]);
assert.equal(uploaded.length, 1);
assert.equal(uploaded[0].mime, 'image/png');
assert.equal(detectImageMime(readFileSync(path.join(PYTHON_RUNS_DIR, uploaded[0].file))), 'image/png');
console.log('ok   saveChatImages converts WebP data URL to PNG');

// 6) Existing persisted session with a saved .webp toolImage recovers cleanly on "continue"
const legacyRun = path.join(PYTHON_RUNS_DIR, 'mcp-legacy1');
await mkdir(legacyRun, { recursive: true });
const legacyWebp = path.join(legacyRun, 'screenshot-2.webp');
await writeFile(legacyWebp, webpBuf);

const session = {
  id: 'sess-webp-recovery',
  title: 'WebP recovery',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  messages: [
    { role: 'user', content: 'check page', llmContent: 'check page' },
    {
      role: 'user',
      content: '[Image from browser browser_take_screenshot: screenshot-2.webp]',
      images: [{ url: '/files/mcp-legacy1/screenshot-2.webp', file: 'mcp-legacy1/screenshot-2.webp', mime: 'image/webp' }],
      toolImage: true,
    },
  ],
};
const profile = { profileKey: 'test', model: 'mock', contextLength: 128000, vision: true };
const msgs1 = await prepareSessionChatTurn(session, 'continue', { profile });
const imgMsg1 = msgs1.find((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
assert.ok(imgMsg1, 'recovered image message present');
const part1 = imgMsg1.content.find((p) => p.type === 'image_url');
assert.match(part1.image_url.url, /^data:image\/png;base64,/, 'LLM receives PNG data URL');
const decoded1 = Buffer.from(part1.image_url.url.split(',')[1], 'base64');
assert.equal(detectImageMime(decoded1), 'image/png');
assert.ok(existsSync(legacyWebp), 'original .webp kept on disk for UI links');
assert.ok(existsSync(`${legacyWebp}.png`), 'cached sibling .png written once');

// Second turn reuses the exact same cached bytes (KV prefix cache stability)
const msgs2 = await prepareSessionChatTurn(session, 'next question', { profile });
const imgMsg2 = msgs2.find((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
const part2 = imgMsg2.content.find((p) => p.type === 'image_url');
assert.equal(part2.image_url.url, part1.image_url.url, 'subsequent turn replays byte-identical PNG');
console.log('ok   persisted WebP toolImage recovers to cached PNG and stays KV-cache stable');

// 7) SVG / markup saved with a .png extension is rejected at ingest (never poisons the chat)
const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><text>hi</text></svg>';
const svgAsPng = path.join(fixturesDir, 'misnamed.png');
await writeFile(svgAsPng, svgMarkup, 'utf8');
await assert.rejects(() => stageImageForModel(svgAsPng), /SVG\/XML\/HTML/);
await assert.rejects(() => saveToolImage(Buffer.from(svgMarkup).toString('base64'), 'image/png', 0), /SVG\/XML\/HTML/);
const badUpload = await saveChatImages([`data:image/png;base64,${Buffer.from(svgMarkup).toString('base64')}`]);
assert.equal(badUpload.length, 0, 'invalid SVG-as-PNG upload is dropped');
console.log('ok   SVG/HTML disguised as .png is rejected cleanly');

// 8) Non-standard raster (BMP) disguised as .png is converted to real PNG via Pillow
const bmpBuf = readFileSync(path.join(fixturesDir, 'sample.bmp'));
const bmpAsPng = path.join(fixturesDir, 'actually-bmp.png');
await writeFile(bmpAsPng, bmpBuf);
const stagedBmp = await stageImageForModel(bmpAsPng);
assert.equal(stagedBmp.mime, 'image/png');
assert.equal(detectImageMime(readFileSync(path.join(PYTHON_RUNS_DIR, stagedBmp.file))), 'image/png');
console.log('ok   BMP disguised as .png is converted to valid PNG');

// 9) Already-poisoned session with an <svg> saved as .png recovers (omits invalid image_url instead of 400)
const poisonedRun = path.join(PYTHON_RUNS_DIR, 'view-poisoned1');
await mkdir(poisonedRun, { recursive: true });
await writeFile(path.join(poisonedRun, 'bad.png'), svgMarkup, 'utf8');
const poisonedSession = {
  id: 'sess-poisoned-svg',
  title: 'Poisoned SVG-as-PNG recovery',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  messages: [
    { role: 'user', content: 'read file', llmContent: 'read file' },
    {
      role: 'user',
      content: '[Image from read_file: bad.png]',
      images: [{ url: '/files/view-poisoned1/bad.png', file: 'view-poisoned1/bad.png', mime: 'image/png' }],
      toolImage: true,
    },
  ],
};
const recoveredMsgs = await prepareSessionChatTurn(poisonedSession, 'continue', { profile });
const hasBadImageUrl = recoveredMsgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
assert.equal(hasBadImageUrl, false, 'invalid SVG-as-PNG is never sent as image_url');
const placeholderMsg = recoveredMsgs.find((m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'text' && /not a supported image format/.test(p.text)));
assert.ok(placeholderMsg, 'text placeholder emitted for invalid image');
console.log('ok   persisted SVG-as-PNG in session is omitted cleanly instead of breaking the LLM');
