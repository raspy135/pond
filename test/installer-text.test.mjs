// install.ps1 keeps its Japanese text as \uXXXX escapes (PowerShell 5.1 misreads BOM-less UTF-8). Check that every
// message decodes, that its {n} placeholders match the English one, and that no code line has non-ASCII text.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../install.ps1', import.meta.url), 'utf8');
const calls = [...src.matchAll(/\bT\s+'((?:[^']|'')*)'\s+'((?:[^']|'')*)'/g)];
assert.ok(calls.length > 10, `found only ${calls.length} T '…' '…' messages`);
const holes = (s) => [...s.matchAll(/\{(\d+)\}/g)].map((m) => m[1]).sort().join(',');
for (const [, en, ja] of calls) {
  const decoded = ja.replace(/\\u([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  assert.ok(/[぀-ヿ一-鿿]/.test(decoded), `not Japanese after decoding: ${ja.slice(0, 60)}`);
  assert.equal(holes(decoded), holes(en), `placeholders differ: ${en}`);
}
const codeLines = src.split(/\r?\n/).filter((l) => !/^\s*#/.test(l));
const bad = codeLines.filter((l) => /[^\x00-\x7F]/.test(l));
assert.deepEqual(bad, [], 'non-ASCII outside comments (PowerShell 5.1 would misread it)');
console.log(`ok   install.ps1: ${calls.length} Japanese messages decode, placeholders match, code is ASCII`);
