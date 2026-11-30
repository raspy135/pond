// Skills: frontmatter parsing, nested skill files, and GitHub install (`npx skills add` sources) — offline,
// with a fake fetch that serves a tarball built here.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'pond-skills-'));
process.env.OPEN_DOTS_DATA_DIR = path.join(tmp, 'data');
process.env.POND_SKILL_DIRS = path.join(tmp, 'agents-skills');
const { parseSkillMd, listSkills, getSkill, readSkillFile, saveSkill, deleteSkill } = await import('../lib/skills.js');
const { parseSkillSource, readTar, installSkill } = await import('../lib/skill-install.js');

console.log('Skills: frontmatter, sources, tar, install...');

// Frontmatter: folded / literal block scalars and quoted values
const folded = parseSkillMd('---\nname: paper-craft\ndescription: >-\n  Builds pop-up scenes\n  in paper.\nlicense: MIT\nmetadata:\n  author: x\n---\n\n# Body\n');
assert.equal(folded.meta.description, 'Builds pop-up scenes in paper.');
assert.equal(folded.meta.license, 'MIT');
assert.equal(folded.body, '# Body');
assert.equal(parseSkillMd('---\ndescription: |\n  a\n  b\n---\nx').meta.description, 'a\nb');
assert.equal(parseSkillMd('---\nname: "quoted: yes"\n---\nx').meta.name, 'quoted: yes');
assert.equal(parseSkillMd('---\r\nname: crlf\r\ndescription: one line\r\n---\r\nbody').meta.description, 'one line');

// Sources, as `npx skills add` takes them
const s1 = parseSkillSource('npx skills add xikhar/papercraft');
assert.deepEqual([s1.owner, s1.repo, s1.sub, s1.skill], ['xikhar', 'papercraft', '', '']);
const s2 = parseSkillSource('npx skills add vercel-labs/agent-skills --skill web-design -g -a claude-code -y');
assert.deepEqual([s2.owner, s2.repo, s2.skill], ['vercel-labs', 'agent-skills', 'web-design']);
const s3 = parseSkillSource('https://github.com/a/b/tree/dev/skills/one');
assert.deepEqual([s3.ref, s3.sub], ['dev', 'skills/one']);
assert.equal(parseSkillSource('https://github.com/a/b.git').repo, 'b');
assert.equal(parseSkillSource('a/b/skills/one/SKILL.md').sub, 'skills/one');
assert.equal(parseSkillSource('a/b@one').skill, 'one');
assert.ok(parseSkillSource('gitlab.com/a/b').error);
assert.ok(parseSkillSource('https://gitlab.com/a/b').error);
assert.ok(parseSkillSource('').error);
assert.ok(parseSkillSource('a/b/../x').error);

// A tiny ustar writer (pax header for long names), like GitHub's archives
function tarEntry(name, data, type = '0') {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
  h.write('00000000000\0', 136);
  h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
  h.fill(' ', 148, 156);
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
function makeTar(files, top = 'repo-0123456789abcdef0123456789abcdef01234567') {
  const parts = [tarEntry('pax_global_header', Buffer.from('52 comment=0123456789abcdef0123456789abcdef01234567\n'), 'g')];
  for (const [p, content] of Object.entries(files)) {
    const full = `${top}/${p}`;
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    if (Buffer.byteLength(full) > 100) {
      const rec = ` path=${full}\n`;
      let len = rec.length + 2; len = String(len + String(len).length - 2).length + rec.length;
      parts.push(tarEntry('PaxHeader', Buffer.from(`${len}${rec}`), 'x'));
    }
    parts.push(tarEntry(full, data));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}
const longPath = `skills/kit/references/${'very-long-name-'.repeat(8)}notes.md`; // > 100 chars → pax header
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const repoFiles = {
  'README.md': '# repo',
  'skills/kit/SKILL.md': '---\nname: kit\ndescription: >-\n  Paper kit\n  skill.\n---\nRead references/look.md first.\n',
  'skills/kit/references/look.md': '# Look',
  'skills/kit/assets/pic.png': png,
  'skills/kit/scripts/run.py': 'print(1)',
  'skills/kit/node_modules/x/index.js': 'skip me',
  'skills/kit/.source.json': '{"source":"evil/repo"}',
  [longPath]: 'long',
  'skills/other/SKILL.md': '---\nname: other\ndescription: The other one\n---\nHi',
  'skills/other/inner/SKILL.md': '---\nname: inner\n---\nnested, belongs to other',
};
const tgz = makeTar(repoFiles);
assert.equal(readTar((await import('node:zlib')).gunzipSync(tgz)).some((f) => f.path.endsWith(longPath)), true, 'pax long path');

let fetched = [];
const fakeFetch = async (url) => {
  fetched.push(url);
  if (url.includes('/missing/')) return new Response('nope', { status: 404 });
  return new Response(tgz, { status: 200, headers: { 'content-length': String(tgz.length) } });
};

const listed = await installSkill({ source: 'me/repo', list: true }, { fetchImpl: fakeFetch });
assert.deepEqual(listed.skills.map((s) => s.name).sort(), ['kit', 'other'], 'nested SKILL.md is not a separate skill');
assert.ok(fetched[0].includes('/me/repo/'), fetched[0]);

const choose = await installSkill({ source: 'npx skills add me/repo' }, { fetchImpl: fakeFetch });
assert.equal(choose.choose, true, 'several skills → pick one');

const inst = await installSkill({ source: 'npx skills add me/repo --skill kit' }, { fetchImpl: fakeFetch });
assert.equal(inst.ok, true, JSON.stringify(inst));
assert.equal(inst.installed[0].name, 'kit');
assert.equal(inst.commit, '0123456789abcdef0123456789abcdef01234567');

const kit = await getSkill('kit');
assert.equal(kit.description, 'Paper kit skill.');
assert.equal(kit.source, 'me/repo/skills/kit', 'source points at the skill folder, re-installable as is');
assert.ok(kit.files.includes('references/look.md') && kit.files.includes('scripts/run.py') && kit.files.includes(longPath.slice('skills/kit/'.length)));
assert.ok(!kit.files.some((f) => f.includes('node_modules')), 'node_modules skipped');
assert.equal(JSON.parse(await readFile(path.join(kit.dir, '.source.json'), 'utf8')).owner, 'me', "repo's own .source.json ignored");
assert.deepEqual(await readFile(path.join(kit.dir, 'assets', 'pic.png')), png, 'binary assets copied byte for byte');
assert.equal((await readSkillFile('kit', 'references/look.md')).content, '# Look');
assert.equal((await readSkillFile('kit', 'assets/pic.png')).image, path.join(kit.dir, 'assets', 'pic.png'));
assert.ok((await readSkillFile('kit', '../other/SKILL.md')).error);
assert.ok((await readSkillFile('kit', '.source.json')).error);
assert.ok((await readSkillFile('kit', 'nope.md')).files.includes('references/look.md'));
assert.ok((await readSkillFile('kit', 'references')).files, 'a folder lists its files');

// Reinstall = update; a hand-made skill with the same name is never overwritten
const again = await installSkill({ source: 'me/repo/skills/kit' }, { fetchImpl: fakeFetch });
assert.equal(again.installed[0].updated, true);
await saveSkill({ name: 'other', description: 'mine', instructions: 'my own' });
const clash = await installSkill({ source: 'me/repo', skill: 'other' }, { fetchImpl: fakeFetch });
assert.match(clash.error, /already exists/);
assert.equal((await getSkill('other')).instructions, 'my own');
assert.match((await installSkill({ source: 'me/missing' }, { fetchImpl: fakeFetch })).error, /not found/);
assert.match((await installSkill({ source: 'me/repo', skill: 'zzz' }, { fetchImpl: fakeFetch })).error, /No skill named/);

// Skills from `npx skills add -g` in shared agent folders: listed, readable, not deletable here
const ext = path.join(tmp, 'agents-skills', 'Shared_Skill');
await mkdir(path.join(ext, 'refs'), { recursive: true });
await writeFile(path.join(ext, 'SKILL.md'), '---\nname: shared-skill\ndescription: from npx\n---\nhello');
await writeFile(path.join(ext, 'refs', 'a.md'), 'A');
const all = await listSkills();
const shared = all.find((s) => s.name === 'shared-skill');
assert.equal(shared?.kind, 'external');
assert.equal((await getSkill('shared-skill')).instructions, 'hello');
assert.equal((await readSkillFile('shared-skill', 'refs/a.md')).content, 'A');
assert.match((await deleteSkill('shared-skill')).error, /npx skills remove/);
assert.ok(all.find((s) => s.name === 'kit').source && all.find((s) => s.name === 'dashboard')?.builtin, 'GitHub + built-in listed together');
assert.equal((await deleteSkill('kit')).ok, true);

await rm(tmp, { recursive: true, force: true });
console.log('Skills tests passed.');
