// Skills: reusable, named procedures the agent can save and re-run (e.g. "rebuild my mission-control dashboard").
// Layout matches Claude / Hermes / OpenClaw skills, so they stay portable:
//   data/skills/<name>/SKILL.md      — frontmatter (name, description) + step-by-step instructions
//   data/skills/<name>/<files>       — optional resources, e.g. template.html, references/*.md, scripts/*.py
// Skills installed from GitHub (`npx skills add owner/repo` style, see skill-install.js) land in data/skills too,
// with a hidden .source.json. Skills installed by the real `npx skills add -g` CLI are read from the shared
// agent folders (~/.agents/skills, ~/.config/agents/skills) without copying.
import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA, ROOT, uid } from './storage.js';
import { CONFIG } from './config.js';
import { inside } from './file-root.js';

export const SKILLS_DIR = path.join(DATA, 'skills');          // user skills (private, editable)
export const SYSTEM_SKILLS_DIR = path.join(ROOT, 'skills');   // built-in skills shipped with Pond (read-only)
// Shared agent-skill folders written by `npx skills add -g` (universal / Codex / Cline / OpenCode …). Read-only here.
// POND_SKILL_DIRS adds more (separated by ; on Windows, : elsewhere); POND_SKILL_DIRS=none turns them all off.
export const EXTERNAL_SKILL_DIRS = (() => {
  const extra = String(process.env.POND_SKILL_DIRS ?? CONFIG.skillDirs ?? '').trim();
  if (extra.toLowerCase() === 'none') return [];
  const home = os.homedir();
  const dirs = [path.join(home, '.agents', 'skills'), path.join(home, '.config', 'agents', 'skills'),
    ...extra.split(path.delimiter).map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d.replace(/^~(?=$|[\\/])/, home)))];
  return [...new Set(dirs)];
})();
const SAFE_EXTS = new Set(['.md', '.txt', '.html', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.csv', '.py',
  '.svg', '.yaml', '.yml', '.toml', '.xml', '.sh', '.ps1', '.glsl', '.frag', '.vert', '.wgsl', '.ini', '.cfg', '.rst', '.tex']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MAX_FILE_CHARS = 400_000;
const MAX_READ_CHARS = 120_000;   // one read_skill_file result
const MAX_LISTED_FILES = 300;

export function skillSlug(name) {
  return String(name || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

function skillDir(name, base = SKILLS_DIR) {
  const slug = skillSlug(name);
  if (!slug) return null;
  const dir = path.join(base, slug);
  return dir.startsWith(base + path.sep) ? dir : null;
}
// Where skills come from, in priority order: a user skill wins over an external one, which wins over a built-in
// one with the same name (lets users customize a built-in).
const roots = () => [
  { base: SKILLS_DIR, kind: 'user' },
  ...EXTERNAL_SKILL_DIRS.map((base) => ({ base, kind: 'external' })),
  { base: SYSTEM_SKILLS_DIR, kind: 'builtin' },
];

// The skill folder that `dir` is or is in (run_powershell may work there), or null.
export function skillFolderOf(dir) {
  for (const { base } of roots()) {
    const top = inside(dir, base) && path.relative(base, dir).split(path.sep)[0];
    if (top && existsSync(path.join(base, top, 'SKILL.md'))) return path.join(base, top);
  }
  return null;
}

async function findSkill(name) {
  const slug = skillSlug(name);
  if (!slug) return null;
  for (const { base, kind } of roots()) {
    const dir = skillDir(name, base);
    if (dir) {
      try { await stat(path.join(dir, 'SKILL.md')); return { dir, kind, builtin: kind === 'builtin' }; } catch { /* next */ }
    }
    if (kind === 'external') { // folder names there are not always slugs ("My_Skill")
      let entries = [];
      try { entries = await readdir(base); } catch { continue; }
      for (const e of entries) {
        if (skillSlug(e) !== slug) continue;
        const d = path.join(base, e);
        try { await stat(path.join(d, 'SKILL.md')); return { dir: d, kind, builtin: false }; } catch { /* next */ }
      }
    }
  }
  return null;
}

function safeFileName(file) {
  const base = path.basename(String(file || '').trim());
  if (!base || base === 'SKILL.md' || base.startsWith('.')) return null;
  return SAFE_EXTS.has(path.extname(base).toLowerCase()) ? base : null;
}

// A path inside a skill folder, e.g. "references/look.md" or "assets/lib/paperkit-3d.js". No dot segments, no escape.
function safeSkillPath(dir, file) {
  const rel = String(file || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split('/').filter(Boolean);
  if (!parts.length || parts.some((p) => p === '..' || p.startsWith('.'))) return null;
  const full = path.resolve(dir, ...parts);
  return full.startsWith(dir + path.sep) ? { full, rel: parts.join('/') } : null;
}

// Every file of a skill as a relative posix path ("references/look.md"), SKILL.md and dot-files left out.
async function listSkillFiles(dir) {
  const out = [];
  async function walk(sub, depth) {
    if (out.length >= MAX_LISTED_FILES || depth > 6) return;
    let entries = [];
    try { entries = await readdir(path.join(dir, sub), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= MAX_LISTED_FILES) return;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const rel = sub ? `${sub}/${e.name}` : e.name;
      if (!sub && e.name === 'SKILL.md') continue;
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) { try { isDir = (await stat(path.join(dir, rel))).isDirectory(); } catch { continue; } }
      if (isDir) await walk(rel, depth + 1);
      else out.push(rel);
    }
  }
  await walk('', 0);
  return out;
}

async function readSource(dir) {
  try { return JSON.parse(await readFile(path.join(dir, '.source.json'), 'utf8')); } catch { return null; }
}

// Frontmatter: top-level `key: value` lines, plus YAML block scalars (`description: >-` / `|` with indented lines)
// and plain values continued on indented lines — the forms skill authors actually use. Nested maps are skipped.
export function parseSkillMd(md) {
  const text = String(md || '').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  const meta = {};
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = lines[i].match(/^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/);
      if (!kv) continue;
      let value = kv[2].trim();
      const cont = [];
      while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]) || (lines[i + 1].trim() === '' && /^[ \t]+\S/.test(lines[i + 2] || '')))) cont.push(lines[++i]);
      const block = value.match(/^([>|])([+-]?)\d*$/);
      if (block) {
        const indent = Math.min(...cont.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].length), Infinity);
        const body = cont.map((l) => l.slice(Number.isFinite(indent) ? indent : 0));
        value = block[1] === '|' ? body.join('\n') : body.map((l) => l.trim()).join(' ').replace(/ {2,}/g, ' ');
        value = value.trim();
      } else if (cont.length) {
        value = [value, ...cont.map((l) => l.trim())].filter(Boolean).join(' ');
      }
      if (/^(["']).*\1$/s.test(value)) value = value.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
      meta[kv[1]] = value;
    }
  }
  return { meta, body: (m ? m[2] : text).trim() };
}

const oneLine = (s, max) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

async function scanDir(base, kind) {
  let entries = [];
  try { entries = await readdir(base, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || !(e.isDirectory() || e.isSymbolicLink())) continue; // npx skills links agent folders
    const dir = path.join(base, e.name);
    const name = kind === 'external' ? skillSlug(e.name) : e.name;
    if (!name) continue;
    try {
      const md = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
      const { meta } = parseSkillMd(md);
      const files = await listSkillFiles(dir);
      const st = await stat(path.join(dir, 'SKILL.md'));
      const src = kind === 'user' ? await readSource(dir) : null;
      out.push({
        name, title: meta.name || name, description: meta.description || '', files, updatedAt: st.mtime.toISOString(),
        builtin: kind === 'builtin', kind, ...(kind === 'external' ? { dir } : {}),
        ...(src ? { source: src.source, url: src.url, installedAt: src.installedAt, commit: src.commit } : {}),
      });
    } catch { /* not a skill folder */ }
  }
  return out;
}

export async function listSkills() {
  const byName = new Map();
  for (const { base, kind } of roots().reverse()) { // lowest priority first, so higher ones replace them
    for (const s of await scanDir(base, kind)) {
      const prev = byName.get(s.name);
      byName.set(s.name, prev ? { ...s, overridesBuiltin: prev.builtin || prev.overridesBuiltin || undefined, overrides: prev.kind } : s);
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function getSkill(name) {
  const found = await findSkill(name);
  if (!found) return null;
  const { dir, kind, builtin } = found;
  try {
    const md = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
    const { meta, body } = parseSkillMd(md);
    const files = await listSkillFiles(dir);
    const src = kind === 'user' ? await readSource(dir) : null;
    const name = skillSlug(path.basename(dir));
    return {
      name, title: meta.name || name, description: meta.description || '', instructions: body, files, markdown: md,
      builtin, kind, dir, ...(meta.compatibility ? { compatibility: meta.compatibility } : {}),
      ...(src ? { source: src.source, url: src.url, installedAt: src.installedAt, commit: src.commit } : {}),
    };
  } catch {
    return null;
  }
}

// file is a path relative to the skill folder ("template.html", "references/look.md"). Images come back as
// { image: <absolute path> } so the caller can show them to the model.
export async function readSkillFile(name, file, { offset = 0 } = {}) {
  const dir = (await findSkill(name))?.dir;
  if (!dir) return { error: `Skill "${skillSlug(name)}" not found` };
  const p = safeSkillPath(dir, file);
  if (!p) return { error: 'Invalid file name (use a path inside the skill folder, e.g. references/guide.md)' };
  const ext = path.extname(p.full).toLowerCase();
  const nameOut = skillSlug(path.basename(dir));
  try {
    const st = await stat(p.full);
    if (st.isDirectory()) return { error: `"${p.rel}" is a folder`, files: (await listSkillFiles(dir)).filter((f) => f.startsWith(`${p.rel}/`)) };
    if (IMAGE_EXTS.has(ext)) return { name: nameOut, file: p.rel, image: p.full };
    if (!SAFE_EXTS.has(ext) && path.basename(p.full) !== 'SKILL.md') return { error: `"${p.rel}" is not a text file`, path: p.full };
    const text = await readFile(p.full, 'utf8');
    const start = Math.max(0, Math.min(text.length, Math.floor(Number(offset) || 0)));
    const end = Math.min(text.length, start + MAX_READ_CHARS);
    return {
      name: nameOut, file: p.rel, content: text.slice(start, end),
      ...(end < text.length || start ? { totalChars: text.length, truncated: end < text.length, ...(end < text.length ? { next_offset: end } : {}) } : {}),
    };
  } catch {
    const files = await listSkillFiles(dir);
    return { error: `File "${p.rel}" not found in skill "${nameOut}"`, files: files.slice(0, 60) };
  }
}

export async function saveSkill({ name, description = '', instructions = '', files = {} } = {}) {
  const slug = skillSlug(name) || `skill-${uid()}`;
  const dir = path.join(SKILLS_DIR, slug);
  const body = String(instructions || '').trim();
  if (!body) return { error: 'instructions are required' };
  await mkdir(dir, { recursive: true });
  const md = `---\nname: ${slug}\ndescription: ${oneLine(description, 300)}\nupdated: ${new Date().toISOString()}\n---\n\n${body}\n`;
  await writeFile(path.join(dir, 'SKILL.md'), md, 'utf8');
  await rm(path.join(dir, '.source.json'), { force: true }); // edited here → yours now; reinstalling won't overwrite it
  const written = [];
  for (const [fname, content] of Object.entries(files && typeof files === 'object' ? files : {})) {
    const base = safeFileName(fname);
    if (!base || typeof content !== 'string') continue;
    await writeFile(path.join(dir, base), content.slice(0, MAX_FILE_CHARS), 'utf8');
    written.push(base);
  }
  return { ok: true, name: slug, files: written, path: `data/skills/${slug}/SKILL.md` };
}

export async function deleteSkill(name) {
  const dir = skillDir(name);
  if (!dir) return { error: 'Invalid skill name' };
  try { await stat(path.join(dir, 'SKILL.md')); } catch {
    const other = await findSkill(name);
    if (other?.kind === 'external') return { error: `"${skillSlug(name)}" lives in ${path.dirname(other.dir)} (installed with npx skills); remove it with \`npx skills remove ${skillSlug(name)} -g\`.` };
    return other?.builtin ? { error: 'Built-in skills cannot be deleted (save a skill with the same name to customize it).' } : { error: 'Skill not found' };
  }
  await rm(dir, { recursive: true, force: true });
  return { ok: true, deleted: path.basename(dir) };
}
