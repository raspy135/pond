// Install Agent Skills from GitHub, with the same sources `npx skills add` takes:
//   owner/repo                         every skill in the repo (asks which one when there are several)
//   owner/repo --skill name            one of them (also owner/repo@name)
//   owner/repo/path/to/skill           a sub-folder
//   https://github.com/owner/repo[/tree/<ref>/<path>]
//   npx skills add …                   the README one-liner, pasted as is (-g, -a, -y are ignored)
// One HTTPS download of the repo tarball, unpacked with built-ins (zlib + a small tar reader) — no git, no npm,
// no GitHub API rate limit. The skill folder is copied whole into data/skills/<name>/ (references/, assets/,
// scripts/ included) with a hidden .source.json so the same command updates it later.
import { mkdir, writeFile, rm, rename, stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { SKILLS_DIR, skillSlug, parseSkillMd } from './skills.js';
import { uid } from './storage.js';
import { CONFIG } from './config.js';

const MAX_TARBALL_BYTES = 150 * 1024 * 1024;
const MAX_SKILL_BYTES = 60 * 1024 * 1024;
const MAX_SKILL_FILES = 3000;
const SKIP_SEGMENTS = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store']);

// ---------- source parsing ----------
export function parseSkillSource(input, opts = {}) {
  let text = String(input || '').trim().replace(/^[`$>\s]+|`+$/g, '');
  let skill = opts.skill ? String(opts.skill).trim() : '';
  // The pasted CLI line: "npx skills add <src> [--skill x] [-g] [-a agent] [-y]" (also "npx skills@latest add", "skills add").
  const tokens = text.split(/\s+/).filter(Boolean);
  if (/^(npx|pnpx|bunx)$/i.test(tokens[0] || '')) tokens.shift();
  if (/^(-y|--yes)$/i.test(tokens[0] || '')) tokens.shift();
  if (/^skills(@[\w.-]+)?$/i.test(tokens[0] || '') && /^(add|install|a|i)$/i.test(tokens[1] || '')) tokens.splice(0, 2);
  let src = '';
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--skill' || t === '-s') { skill = skill || String(tokens[++i] || ''); continue; }
    if (t.startsWith('--skill=')) { skill = skill || t.slice(8); continue; }
    if (t === '-a' || t === '--agent') { i++; continue; }
    if (t.startsWith('-')) continue;
    if (!src) src = t;
  }
  src = src.replace(/^["']|["']$/g, '');
  if (!src) return { error: 'Give a GitHub source, e.g. owner/repo or https://github.com/owner/repo' };

  let owner, repo, ref = '', sub = '';
  const url = src.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)(.*)$/i);
  if (url) {
    [owner, repo] = [url[1], url[2]];
    const rest = url[3].replace(/[?#].*$/, '');
    const tree = rest.match(/^\/(?:tree|blob)\/([^/]+)(?:\/(.*))?$/);
    if (tree) { ref = tree[1]; sub = tree[2] || ''; }
  } else if (/^[a-z]+:\/\//i.test(src) || src.startsWith('git@')) {
    return { error: 'Only GitHub sources are supported (owner/repo or a github.com URL).' };
  } else {
    const m = src.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:@([A-Za-z0-9_.:-]+))?(?:#([^/\s]+))?(?:\/(.+))?$/);
    if (!m) return { error: `Not a GitHub source: "${src}" (expected owner/repo)` };
    [, owner, repo] = m;
    if (owner.includes('.')) return { error: 'Only GitHub sources are supported (owner/repo or a github.com URL).' }; // gitlab.com/…, a host
    if (m[3]) skill = skill || m[3];
    if (m[4]) ref = m[4];
    if (m[5]) sub = m[5];
  }
  repo = repo.replace(/\.git$/i, '');
  sub = sub.replace(/\/?SKILL\.md$/i, '').replace(/^\/+|\/+$/g, '');
  if (sub.split('/').some((p) => p === '..')) return { error: 'Invalid path in source' };
  const id = `${owner}/${repo}${sub ? `/${sub}` : ''}`;
  return { owner, repo, ref, sub, skill: skill.replace(/^["']|["']$/g, ''), id };
}

// ---------- tar reader (ustar + pax + GNU long names; regular files only) ----------
export function readTar(buf) {
  const files = [];
  let off = 0, paxPath = null, longName = null;
  const str = (a, b) => buf.toString('utf8', a, b).replace(/\0.*$/s, '');
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(str(off + 124, off + 136).trim() || '0', 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    let name = str(off, off + 100);
    const prefix = buf.toString('latin1', off + 257, off + 263).startsWith('ustar') ? str(off + 345, off + 500) : '';
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x') { // pax extended header for the next entry
      for (const rec of data.toString('utf8').split('\n')) { const m = rec.match(/^\d+ path=(.*)$/); if (m) paxPath = m[1]; }
      continue;
    }
    if (type === 'g') continue; // global pax header (GitHub puts the commit id here)
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
    const full = paxPath || longName || name;
    paxPath = null; longName = null;
    if (type === '0' || type === '\0' || type === '7') files.push({ path: full, data });
  }
  return files;
}

// ---------- discovery ----------
// Every folder holding a SKILL.md is a skill, except folders inside another skill (their files belong to it).
export function findSkillsInTree(files, sub = '') {
  const inSub = sub ? files.filter((f) => f.path === sub || f.path.startsWith(`${sub}/`)) : files;
  const dirs = inSub.filter((f) => /(^|\/)SKILL\.md$/.test(f.path) && !f.path.split('/').some((s) => SKIP_SEGMENTS.has(s)))
    .map((f) => path.posix.dirname(f.path)).map((d) => (d === '.' ? '' : d))
    .sort((a, b) => a.length - b.length);
  const top = [];
  for (const d of dirs) if (!top.some((t) => t === '' || d === t || d.startsWith(`${t}/`))) top.push(d);
  return top.map((dir) => {
    const md = files.find((f) => f.path === (dir ? `${dir}/SKILL.md` : 'SKILL.md')).data.toString('utf8');
    const { meta } = parseSkillMd(md);
    return { dir, name: skillSlug(meta.name) || skillSlug(path.posix.basename(dir)), description: meta.description || '' };
  });
}

async function download(src, { fetchImpl = fetch, token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || CONFIG.githubToken || '' } = {}) {
  const ref = src.ref || 'HEAD';
  // With a token, the API endpoint also reaches private repos; without one the public archive URL has no API limit.
  const url = token
    ? `https://api.github.com/repos/${src.owner}/${src.repo}/tarball/${encodeURIComponent(ref)}`
    : `https://github.com/${src.owner}/${src.repo}/archive/${ref === 'HEAD' ? 'HEAD' : encodeURIComponent(ref)}.tar.gz`;
  const res = await fetchImpl(url, { headers: { 'User-Agent': 'pond-skills', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, redirect: 'follow' });
  if (token && (res.status === 401 || res.status === 403)) return download(src, { fetchImpl, token: '' }); // stale token: public route
  if (res.status === 404) throw new Error(`GitHub repo not found: ${src.owner}/${src.repo}${src.ref ? ` (ref ${src.ref})` : ''}${token ? '' : ' — private repos need GITHUB_TOKEN in .env'}`);
  if (!res.ok) throw new Error(`GitHub download failed: HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_TARBALL_BYTES) throw new Error(`Repository archive too large (${Math.round(len / 1048576)} MB)`);
  const gz = Buffer.from(await res.arrayBuffer());
  if (gz.length > MAX_TARBALL_BYTES) throw new Error('Repository archive too large');
  const commit = String(res.url || '').match(/\/([0-9a-f]{40})(?:\.tar\.gz)?$/)?.[1] || '';
  return { tar: gunzipSync(gz, { maxOutputLength: MAX_TARBALL_BYTES * 3 }), commit };
}

// Strip GitHub's "<repo>-<sha>/" top folder from every entry.
function stripTop(entries) {
  const out = [];
  let commit = '';
  for (const e of entries) {
    const i = e.path.indexOf('/');
    if (i < 0) continue;
    if (!commit) commit = e.path.slice(0, i).match(/-([0-9a-f]{40})$/)?.[1] || '';
    const rel = e.path.slice(i + 1);
    if (rel && !rel.endsWith('/')) out.push({ path: rel, data: e.data });
  }
  return { files: out, commit };
}

async function writeSkill(found, files, src, commit) {
  const prefix = found.dir ? `${found.dir}/` : '';
  const mine = files.filter((f) => !prefix || f.path.startsWith(prefix))
    .map((f) => ({ rel: f.path.slice(prefix.length), data: f.data }))
    .filter((f) => f.rel && !f.rel.split('/').some((s) => SKIP_SEGMENTS.has(s) || s === '..' || s === '.source.json'));
  if (mine.length > MAX_SKILL_FILES) throw new Error(`Skill "${found.name}" has too many files (${mine.length})`);
  const bytes = mine.reduce((n, f) => n + f.data.length, 0);
  if (bytes > MAX_SKILL_BYTES) throw new Error(`Skill "${found.name}" is too large (${Math.round(bytes / 1048576)} MB)`);

  const dest = path.join(SKILLS_DIR, found.name);
  if (!dest.startsWith(SKILLS_DIR + path.sep)) throw new Error('Invalid skill name');
  let existing = null;
  try { await stat(path.join(dest, 'SKILL.md')); existing = 'skill'; } catch { /* new */ }
  if (existing) {
    let prev = null;
    try { prev = JSON.parse(await readFile(path.join(dest, '.source.json'), 'utf8')); } catch { /* hand-made */ }
    if (!prev) throw new Error(`A skill named "${found.name}" already exists and wasn't installed from GitHub. Delete or rename it first.`);
  }
  // Unpack beside it, then swap, so a failed install never leaves half a skill behind.
  const tmp = path.join(SKILLS_DIR, `.install-${uid()}`);
  try {
    for (const f of mine) {
      const out = path.resolve(tmp, ...f.rel.split('/'));
      if (!out.startsWith(tmp + path.sep)) continue;
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, f.data);
    }
    const sourceCmd = `${src.owner}/${src.repo}${found.dir ? `/${found.dir}` : ''}`;
    await writeFile(path.join(tmp, '.source.json'), JSON.stringify({
      source: sourceCmd, url: `https://github.com/${src.owner}/${src.repo}${found.dir ? `/tree/${src.ref || 'HEAD'}/${found.dir}` : ''}`,
      owner: src.owner, repo: src.repo, ref: src.ref || null, path: found.dir, commit: commit || null, installedAt: new Date().toISOString(),
    }, null, 2), 'utf8');
    if (existing) await rm(dest, { recursive: true, force: true });
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  return { name: found.name, description: found.description, files: mine.length, bytes, updated: Boolean(existing), path: `data/skills/${found.name}/SKILL.md` };
}

// install({ source, skill?, list? }) → { ok, installed:[…] } | { choose: true, skills:[…] } | { error }
// skill: one name, a comma list, or "*" for all. list: only report what the repo has.
export async function installSkill({ source, skill, list = false } = {}, { fetchImpl } = {}) {
  const src = parseSkillSource(source, { skill });
  if (src.error) return src;
  let tar, commit;
  try { ({ tar, commit } = await download(src, { fetchImpl })); } catch (e) { return { error: e.message, source: src.id }; }
  const stripped = stripTop(readTar(tar));
  commit = commit || stripped.commit;
  const found = findSkillsInTree(stripped.files, src.sub);
  if (!found.length) return { error: `No SKILL.md found in ${src.id}`, source: src.id };
  const brief = found.map(({ name, description }) => ({ name, description: description.slice(0, 200) }));
  if (list) return { source: src.id, skills: brief };

  let pick = found;
  if (src.skill && src.skill !== '*' && src.skill.toLowerCase() !== 'all') {
    const want = src.skill.split(',').map((s) => skillSlug(s)).filter(Boolean);
    pick = found.filter((f) => want.includes(f.name) || want.includes(skillSlug(path.posix.basename(f.dir))));
    if (!pick.length) return { error: `No skill named "${src.skill}" in ${src.id}`, source: src.id, skills: brief };
  } else if (!src.skill && found.length > 1) {
    return { choose: true, source: src.id, skills: brief, note: 'This repo has several skills: pass skill (a name, a comma list, or "*" for all).' };
  }
  await mkdir(SKILLS_DIR, { recursive: true });
  const installed = [];
  for (const f of pick) {
    try { installed.push(await writeSkill(f, stripped.files, src, commit)); } catch (e) { return { error: e.message, source: src.id, installed }; }
  }
  return { ok: true, source: src.id, commit: commit || undefined, installed };
}
