// Big tool results go to a file instead of into the conversation. A page dump or a long log costs the model its attention
// and its context on every later round; a path, the small fields and a short preview let it read just the part it needs.
import path from 'node:path';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { CONFIG } from './config.js';

export const SPILL_OVER_CHARS = 4000; // results longer than this (as JSON) are saved
const FOLDER = '.pond-tool-results'; // in the file root: read_file and sandboxed scripts can both open it there
const KEEP_DAYS = 14;
const NAME = /^\d{8}-\d{6}-[a-z0-9_-]+-[0-9a-f]{6}\.(txt|json)$/; // only files named by us are ever cleaned up

// The model asked for exactly this text, in pieces it can choose, or has to follow all of it: never saved.
const KEEP_WHOLE = new Set(['read_file', 'read_artifact', 'read_note', 'recall_memory', 'use_skill', 'read_skill_file', 'load_tools', 'get_settings', 'ask_user', 'spawn_subagent']);

// The same data with long texts cut, so a list still shows what is in it (titles and links of search results, say).
function outline(v, depth = 0) {
  if (typeof v === 'string') return v.length > 140 ? `${v.slice(0, 140)}…` : v;
  if (!v || typeof v !== 'object') return v;
  if (depth >= 4) return Array.isArray(v) ? `[${v.length} items]` : '{…}';
  if (Array.isArray(v)) return v.slice(0, 12).map((x) => outline(x, depth + 1)).concat(v.length > 12 ? [`… ${v.length - 12} more`] : []);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, outline(x, depth + 1)]));
}

// What goes in the file: plain text when the result is mostly one text (a page, a log, an email), else readable JSON.
function split(result) {
  if (typeof result === 'string') return { ext: 'txt', text: result, rest: {} };
  const small = (o, skip) => Object.fromEntries(Object.entries(o).filter(([k, v]) => k !== skip && JSON.stringify(v ?? null).length <= 300));
  if (!Array.isArray(result) && Array.isArray(result.content) && result.content.length && result.content.every((c) => c?.type === 'text' && typeof c.text === 'string')) {
    return { ext: 'txt', text: result.content.map((c) => c.text).join('\n'), rest: small(result, 'content') }; // MCP
  }
  if (!Array.isArray(result)) {
    const total = JSON.stringify(result).length;
    const [key, text] = Object.entries(result).filter(([, v]) => typeof v === 'string').sort((a, b) => b[1].length - a[1].length)[0] || [];
    const rest = key ? small(result, key) : {};
    // Only when nothing else would be lost: every other field is small enough to stay in the reply.
    if (key && JSON.stringify(text).length > total * 0.6 && Object.keys(rest).length === Object.keys(result).length - 1) return { ext: 'txt', text, rest, field: key };
    return { ext: 'json', text: JSON.stringify(result, null, 1), rest: small(result) };
  }
  return { ext: 'json', text: JSON.stringify(result, null, 1), rest: {} };
}

let sweptAt = 0;
async function sweep(dir) {
  if (Date.now() - sweptAt < 6 * 3_600_000) return;
  sweptAt = Date.now();
  for (const name of await readdir(dir).catch(() => [])) {
    if (!NAME.test(name)) continue;
    const file = path.join(dir, name), st = await stat(file).catch(() => null);
    if (st?.isFile() && Date.now() - st.mtimeMs > KEEP_DAYS * 86_400_000) await unlink(file).catch(() => {});
  }
}

// Returns the result as it is, or what to tell the model instead. canRead: this run has read_file to open the file with.
export async function saveBigResult(name, args, result, { canRead = true } = {}) {
  if (!canRead || result === null || result === undefined || KEEP_WHOLE.has(name)) return result;
  const size = JSON.stringify(result)?.length || 0;
  if (size <= SPILL_OVER_CHARS) return result;
  try {
    const { ext, text, rest, field } = split(result);
    const dir = path.join(CONFIG.fsRoot, FOLDER);
    await mkdir(dir, { recursive: true });
    const label = String((name === 'use_tool' && args?.tool) || name).toLowerCase().replace(/[^a-z0-9_]+/g, '-').slice(0, 40) || 'tool';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const file = path.join(dir, `${stamp}-${label}-${randomBytes(3).toString('hex')}.${ext}`);
    await writeFile(file, text, 'utf8');
    sweep(dir).catch(() => {});
    const preview = ext === 'json'
      ? { preview: JSON.stringify(outline(result)).slice(0, 1800) }
      : { preview: text.slice(0, 1000), ...(text.length > 1500 ? { preview_end: text.slice(-400) } : {}) }; // logs say what went wrong at the end
    return {
      ...rest,
      saved_to_file: file,
      ...(field ? { saved_field: field } : {}),
      chars: text.length,
      lines: text.split('\n').length,
      note: `Big result: the full ${ext === 'json' ? 'JSON' : 'text'} is in saved_to_file and only a preview is shown here. If the preview is not enough, read what you need: read_file with this path and pattern (search) or start_line/end_line${ext === 'json' ? ', or json.load it in run_python' : ', or process it in run_python'}. Do not guess what the rest says.`,
      ...preview,
    };
  } catch {
    return result; // could not write (disk, permissions): the caller shortens it as before
  }
}
