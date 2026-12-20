// Images the AI can look at: image files read with read_file, and screenshots that tools return (browser, Blender…).
// They are copied under data/python-runs/<id>/ (served at /files/...) and handed to the model as an image message
// right after the tool results, when the active model accepts images.
// Non-PNG/JPEG formats (WebP, GIF, …) are converted to PNG (or JPEG when large) because many vision model servers
// only accept PNG and JPEG.
import { existsSync } from 'node:fs';
import { mkdir, writeFile, copyFile, stat, open, unlink, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { PYTHON_RUNS_DIR, runPythonCode, detectPython } from './python.js';
import { uid } from './storage.js';

export const IMAGE_EXT_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
export const LLM_IMAGE_MIMES = new Set(['image/png', 'image/jpeg']);
export const isImagePath = (p) => Boolean(IMAGE_EXT_MIME[path.extname(String(p || '')).toLowerCase()]);
const MAX_SEND_BYTES = 8 * 1024 * 1024;
const SHRINK_ABOVE_BYTES = 1_200_000; // big photos → shrink to 1600px so the model reads them quickly

// Sniff the actual image format from file magic bytes (tools and downloads sometimes mislabel the MIME/extension,
// e.g. saving an <svg> or HTML error page as .png).
export function detectImageMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.length >= 6) {
    const h6 = buf.subarray(0, 6).toString('ascii');
    if (h6 === 'GIF87a' || h6 === 'GIF89a') return 'image/gif';
  }
  return null;
}

function looksLikeMarkup(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false;
  const head = buf.subarray(0, 64).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return head.startsWith('<svg') || head.startsWith('<?xml') || head.startsWith('<!doctype') || head.startsWith('<html');
}

async function readHead(filePath, n = 64) {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export async function sniffImageMime(filePath) {
  const head = await readHead(filePath, 16);
  return head ? detectImageMime(head) : null;
}

// Convert any Pillow-readable image to PNG (crisp for screenshots/UI) or JPEG (when shrinking or when the PNG is big).
// Writes `${outBase}.png` or `${outBase}.jpg` and returns `{ outPath, ext, mime }`, or null if Python/Pillow is unavailable.
export async function convertImageForLlm(srcPath, outBase, { shrink = false } = {}) {
  if (!(await detectPython())) return null;
  const outPng = `${outBase}.png`;
  const outJpg = `${outBase}.jpg`;
  const r = await runPythonCode({
    code: [
      'import os',
      'from PIL import Image',
      `src = ${JSON.stringify(srcPath)}`,
      `out_png = ${JSON.stringify(outPng)}`,
      `out_jpg = ${JSON.stringify(outJpg)}`,
      `shrink = ${shrink ? 'True' : 'False'}`,
      `cap = ${SHRINK_ABOVE_BYTES}`,
      `max_bytes = ${MAX_SEND_BYTES}`,
      'def to_rgb(im):',
      "    if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):",
      "        rgba = im.convert('RGBA')",
      "        bg = Image.new('RGB', rgba.size, (255, 255, 255))",
      '        bg.paste(rgba, mask=rgba.split()[-1])',
      '        return bg',
      "    return im.convert('RGB')",
      'with Image.open(src) as im:',
      '    if shrink:',
      '        im.thumbnail((1600, 1600))',
      "        to_rgb(im).save(out_jpg, 'JPEG', quality=85)",
      "        print('JPEG')",
      '    else:',
      "        png_im = im if im.mode in ('RGB', 'RGBA', 'L', 'LA') else im.convert('RGBA')",
      "        png_im.save(out_png, 'PNG', optimize=True)",
      '        if os.path.getsize(out_png) <= cap:',
      "            print('PNG')",
      '        else:',
      '            os.remove(out_png)',
      "            to_rgb(im).save(out_jpg, 'JPEG', quality=85)",
      '            if os.path.getsize(out_jpg) > max_bytes:',
      '                im.thumbnail((1600, 1600))',
      "                to_rgb(im).save(out_jpg, 'JPEG', quality=85)",
      "            print('JPEG')",
    ].join('\n'),
    timeoutSec: 30,
    trusted: true, // reads the image wherever it is (uploads in data/), outside the sandbox
  }).catch(() => null);
  if (!r?.ok) return null;
  const fmt = String(r.stdout || '').trim().split(/\s+/).pop();
  if (fmt === 'PNG' && existsSync(outPng)) return { outPath: outPng, ext: '.png', mime: 'image/png' };
  if (fmt === 'JPEG' && existsSync(outJpg)) return { outPath: outJpg, ext: '.jpg', mime: 'image/jpeg' };
  return null;
}

// For already-saved non-PNG/JPEG files (e.g. a WebP from an earlier chat), create a cached sibling `.png`/`.jpg`
// once on disk so the LLM gets PNG/JPEG deterministically while the original URL keeps working in the UI.
export async function ensureCompatibleImageFile(fullPath) {
  const head = await readHead(fullPath, 64);
  if (!head || !head.length) return null;
  const actualMime = detectImageMime(head);
  if (LLM_IMAGE_MIMES.has(actualMime)) return null;
  for (const [ext, mime] of [['.png', 'image/png'], ['.jpg', 'image/jpeg']]) {
    const sib = `${fullPath}${ext}`;
    if (existsSync(sib) && (await sniffImageMime(sib)) === mime) return { outPath: sib, ext, mime };
  }
  if (!actualMime && looksLikeMarkup(head)) return null;
  return await convertImageForLlm(fullPath, fullPath, { shrink: false });
}

// /files/<run>/<name> → path under python-runs (images the AI made itself, e.g. charts)
export function runFileFromUrl(p) {
  const m = String(p || '').match(/^\/?files\/([A-Za-z0-9_-]+)\/([^/\\]+)$/);
  if (!m) return null;
  const full = path.resolve(PYTHON_RUNS_DIR, m[1], decodeURIComponent(m[2]));
  return full.startsWith(PYTHON_RUNS_DIR + path.sep) ? full : null;
}

// Copy (and convert/shrink if needed) an image file into python-runs so the model can be shown it. → { url, file, mime, name }
export async function stageImageForModel(srcPath) {
  const ext = path.extname(srcPath).toLowerCase();
  const extMime = IMAGE_EXT_MIME[ext];
  if (!extMime) throw new Error('Not an image (png, jpg, webp, gif).');
  const st = await stat(srcPath);
  const head = await readHead(srcPath, 64);
  if (!head || !head.length) throw new Error('Image file is empty.');
  const actualMime = detectImageMime(head);
  if (!actualMime && looksLikeMarkup(head)) {
    throw new Error('File has an image extension, but its contents are SVG/XML/HTML text rather than a raster image (PNG, JPEG, WebP, or GIF).');
  }
  const runId = `view-${uid()}`;
  const dir = path.join(PYTHON_RUNS_DIR, runId);
  await mkdir(dir, { recursive: true });
  const base = path.basename(srcPath).replace(/[^A-Za-z0-9_.-]/g, '_').slice(-80) || `image${ext}`;
  const stem = base.replace(/\.[^.]+$/, '') || 'image';
  const needsShrink = st.size > SHRINK_ABOVE_BYTES;
  const needsConvert = !LLM_IMAGE_MIMES.has(actualMime);
  if (needsShrink || needsConvert) {
    const conv = await convertImageForLlm(srcPath, path.join(dir, stem), { shrink: needsShrink });
    if (conv) {
      const outName = path.basename(conv.outPath);
      return { url: `/files/${runId}/${encodeURIComponent(outName)}`, file: `${runId}/${outName}`, mime: conv.mime, name: path.basename(srcPath) };
    }
  }
  if (!actualMime) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error('File is not a valid image (unsupported or corrupted format; PNG, JPEG, WebP, or GIF expected).');
  }
  if (st.size > MAX_SEND_BYTES) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Image too large to view (${Math.round(st.size / 1e6)} MB).`);
  }
  const outExt = actualMime === 'image/jpeg' ? '.jpg' : actualMime === 'image/png' ? '.png' : ext;
  const outName = LLM_IMAGE_MIMES.has(actualMime) ? `${stem}${outExt}` : base;
  await copyFile(srcPath, path.join(dir, outName));
  return { url: `/files/${runId}/${encodeURIComponent(outName)}`, file: `${runId}/${outName}`, mime: actualMime, name: path.basename(srcPath) };
}

// Base64 image from an MCP tool → saved file entry (normalized to PNG/JPEG when needed).
export async function saveToolImage(b64, mimeType = 'image/png', i = 0) {
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw new Error('Tool returned an empty image.');
  const actualMime = detectImageMime(buf);
  if (!actualMime && looksLikeMarkup(buf)) {
    throw new Error('Tool returned SVG/XML/HTML markup instead of a raster image.');
  }
  const runId = `mcp-${uid()}`;
  const dir = path.join(PYTHON_RUNS_DIR, runId);
  await mkdir(dir, { recursive: true });
  if (!LLM_IMAGE_MIMES.has(actualMime) || buf.length > MAX_SEND_BYTES) {
    const rawExt = actualMime === 'image/webp' ? '.webp' : actualMime === 'image/gif' ? '.gif' : actualMime === 'image/jpeg' ? '.jpg' : actualMime === 'image/png' ? '.png' : '.bin';
    const rawPath = path.join(dir, `raw-${i + 1}${rawExt}`);
    await writeFile(rawPath, buf);
    const conv = await convertImageForLlm(rawPath, path.join(dir, `screenshot-${i + 1}`), { shrink: buf.length > MAX_SEND_BYTES });
    if (conv) {
      await unlink(rawPath).catch(() => {});
      const name = path.basename(conv.outPath);
      return { url: `/files/${runId}/${name}`, file: `${runId}/${name}`, mime: conv.mime, name };
    }
    if (!actualMime) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw new Error(`Unsupported or invalid image data (hinted ${mimeType}).`);
    }
    const fallbackName = `screenshot-${i + 1}${rawExt}`;
    await rename(rawPath, path.join(dir, fallbackName));
    return { url: `/files/${runId}/${fallbackName}`, file: `${runId}/${fallbackName}`, mime: actualMime, name: fallbackName };
  }
  const ext = actualMime === 'image/jpeg' ? '.jpg' : '.png';
  const name = `screenshot-${i + 1}${ext}`;
  await writeFile(path.join(dir, name), buf);
  return { url: `/files/${runId}/${name}`, file: `${runId}/${name}`, mime: actualMime, name };
}

// Tool results carry images as result.__images; pull them out so the text result stays small.
export function takeImages(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.__images) || !result.__images.length) return { result, images: [] };
  const { __images, ...rest } = result;
  return { result: rest, images: __images.slice(0, 4) };
}
