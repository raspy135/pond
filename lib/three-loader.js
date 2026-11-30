// three.js for 3D scenes, fetched from npm instead of kept in the repo. Every time Pond starts it asks npm for the
// latest `three` release; if it's newer than the copy on disk it downloads the package (verified against npm's
// sha512), unpacks the files the browser needs into data/vendor/three-<version>/, and switches to it. Offline or if
// anything fails, the copy already on disk is used. Served at /vendor/three/… (see server.js):
//   three.module.js, three.core.js, three.webgpu.js, three.tsl.js …  ← package/build/
//   addons/…                                                        ← package/examples/jsm/
// Zero npm dependencies: fetch + zlib + a small tar reader.
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readFile, writeFile, mkdir, rm, rename, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { DATA, logActivity } from './storage.js';

const ROOT = path.join(DATA, 'vendor');
const POINTER = path.join(ROOT, 'three-current.txt');
const REGISTRY = process.env.THREE_REGISTRY_URL || 'https://registry.npmjs.org/three/latest';

const state = { version: null, dir: null, error: null, ready: null };

// Which package files to keep, and where they go.
function destFor(name) {
  const p = name.replace(/^[^/]+\//, ''); // drop the "package/" folder
  if (/^build\/[\w.-]+\.js$/.test(p) && !p.endsWith('.cjs')) return p.slice('build/'.length);
  if (p.startsWith('examples/jsm/')) return `addons/${p.slice('examples/jsm/'.length)}`;
  if (p === 'LICENSE') return 'LICENSE';
  return null;
}

// Minimal tar reader (ustar + pax/GNU long names): yields { name, data } for regular files.
function* untar(buf) {
  let off = 0;
  let longName = null;
  let paxPath = null;
  const str = (o, n) => buf.toString('utf8', o, o + n).replace(/\0.*$/s, '');
  while (off + 512 <= buf.length) {
    if (buf[off] === 0) break; // end of archive
    const size = parseInt(str(off + 124, 12).trim() || '0', 8) || 0;
    const type = String.fromCharCode(buf[off + 156] || 48);
    const prefix = str(off + 345, 155);
    let name = str(off, 100);
    if (prefix) name = `${prefix}/${name}`;
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
    if (type === 'x') { const m = data.toString('utf8').match(/\d+ path=([^\n]*)\n/); paxPath = m ? m[1] : null; continue; }
    if (type === 'g') continue;
    const full = paxPath || longName || name;
    paxPath = null; longName = null;
    if (type === '0' || type === '\0' || type === '7') yield { name: full, data };
  }
}

async function exists(p) { try { await stat(p); return true; } catch { return false; } }

async function useOnDisk() {
  try {
    const v = (await readFile(POINTER, 'utf8')).trim();
    const dir = path.join(ROOT, `three-${v}`);
    if (v && await exists(path.join(dir, 'three.module.js'))) { state.version = v; state.dir = dir; return true; }
  } catch { /* nothing yet */ }
  return false;
}

async function install(meta) {
  const res = await fetch(meta.dist.tarball, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const tgz = Buffer.from(await res.arrayBuffer());
  const [algo, want] = String(meta.dist.integrity || '').split('-');
  if (algo !== 'sha512' || createHash('sha512').update(tgz).digest('base64') !== want) throw new Error('download did not match npm\'s checksum');
  const dir = path.join(ROOT, `three-${meta.version}`);
  const tmp = `${dir}.tmp`;
  await rm(tmp, { recursive: true, force: true });
  let files = 0;
  for (const { name, data } of untar(gunzipSync(tgz))) {
    const dest = destFor(name);
    if (!dest || dest.split('/').some((s) => s === '..' || s === '')) continue;
    const out = path.join(tmp, ...dest.split('/'));
    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, data);
    files++;
  }
  if (!await exists(path.join(tmp, 'three.module.js'))) throw new Error('package had no build/three.module.js');
  await writeFile(path.join(tmp, 'VERSION.txt'), `three.js ${meta.version} from npm (${meta.dist.tarball}), MIT — see LICENSE.\n`);
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  await writeFile(POINTER, meta.version);
  const previous = state.version;
  state.version = meta.version;
  state.dir = dir;
  // keep the copy we just replaced (in case the new release breaks something), remove older ones
  for (const d of await readdir(ROOT).catch(() => [])) {
    const m = d.match(/^three-(.+?)(\.tmp)?$/);
    if (m && d !== `three-${meta.version}` && m[1] !== previous && d !== 'three-current.txt') await rm(path.join(ROOT, d), { recursive: true, force: true }).catch(() => {});
  }
  return { files, previous };
}

async function refresh() {
  await mkdir(ROOT, { recursive: true });
  await useOnDisk();
  let meta;
  try {
    const r = await fetch(REGISTRY, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`npm registry ${r.status}`);
    meta = await r.json();
  } catch (err) {
    state.error = state.dir ? null : `three.js is not downloaded yet and npm can't be reached (${err.message})`;
    console.warn(`[three] could not check npm for the latest three.js: ${err.message}${state.dir ? ` — using ${state.version}` : ''}`);
    return;
  }
  if (meta.version === state.version) { console.log(`[three] three.js ${state.version} (latest)`); return; }
  try {
    const { files, previous } = await install(meta);
    state.error = null;
    console.log(`[three] three.js ${previous ? `${previous} → ` : ''}${meta.version} (${files} files)`);
    await logActivity({ kind: 'system', title: `three.js ${previous ? 'updated' : 'downloaded'}: ${meta.version}`, detail: previous ? `Previous copy ${previous} kept in data/vendor.` : 'For 3D scenes.' }).catch(() => {});
  } catch (err) {
    state.error = state.dir ? null : `three.js download failed: ${err.message}`;
    console.warn(`[three] could not install three.js ${meta.version}: ${err.message}${state.dir ? ` — using ${state.version}` : ''}`);
  }
}

// Start (once per boot); safe to call again.
export function ensureThree() {
  if (!state.ready) state.ready = refresh().catch((err) => { state.error = String(err?.message || err); });
  return state.ready;
}

// Path of /vendor/three/<rel> on disk, waiting (up to a minute) for the first download if needed; null if missing.
export async function threeFile(rel) {
  ensureThree();
  if (!state.dir) await Promise.race([state.ready, new Promise((r) => setTimeout(r, 60_000))]);
  if (!state.dir) return null;
  const parts = String(rel).split('/').filter(Boolean);
  if (!parts.length || parts.some((s) => s === '..' || s.startsWith('.'))) return null;
  const full = path.join(state.dir, ...parts);
  return full.startsWith(state.dir + path.sep) ? full : null;
}

export const threeStatus = () => ({ version: state.version, error: state.error });
