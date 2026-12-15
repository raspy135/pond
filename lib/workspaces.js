// Workspaces: a name and a folder in Pond Share, so what Pond makes for one topic lands in one place.
// A chat belongs to one (session.workspace = id; none = Home, which works as before). In a workspace chat:
// write_file's relative paths start in its folder (read_file / edit_file look there first), share_file copies
// there, run_python gets POND_WORKSPACE_DIR, and the chat's context tells the model — the system prompt and the
// tool list stay the same everywhere (prefix cache). Sub-agents and routines started from it inherit it.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';
import { readJson, updateJson, uid, loadSession } from './storage.js';
import { shareUrlFor } from './share.js';

const FILE = 'workspaces.json';
const folderName = (name) => String(name).trim().replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/^[-. ]+|[-. ]+$/g, '').slice(0, 60);
const withPaths = (w) => {
  const dir = path.join(CONFIG.shareDir, w.folder);
  return { ...w, dir, url: `${shareUrlFor(path.join(dir, '_')).slice(0, -1)}` }; // "/share/<folder>/"
};

export async function listWorkspaces({ includeHidden = false } = {}) {
  const list = await readJson(FILE, []);
  return (Array.isArray(list) ? list : [])
    .filter((w) => includeHidden || !w?.hidden)
    .map(withPaths);
}

export async function getWorkspace(id) {
  if (!id) return null;
  return (await listWorkspaces({ includeHidden: true })).find((w) => w.id === id) || null;
}

export async function workspaceForSession(sessionId) {
  if (!sessionId) return null;
  const s = await loadSession(sessionId);
  return getWorkspace(s?.workspace);
}

export async function createWorkspace(name, { hidden = false } = {}) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw new Error('Give the workspace a name');
  const base = folderName(n) || 'Workspace';
  let ws;
  await updateJson(FILE, [], (cur) => {
    const list = Array.isArray(cur) ? cur : [];
    let folder = base;
    for (let i = 2; list.some((w) => w.folder.toLowerCase() === folder.toLowerCase()); i++) folder = `${base} ${i}`;
    ws = { id: uid(), name: n, folder, ...(hidden ? { hidden: true } : {}), createdAt: new Date().toISOString() };
    return [...list, ws];
  });
  await mkdir(path.join(CONFIG.shareDir, ws.folder), { recursive: true });
  return withPaths(ws);
}

export async function setWorkspaceHidden(id, hidden = false) {
  if (!id) return null;
  let found = null;
  await updateJson(FILE, [], (cur) => (Array.isArray(cur) ? cur : []).map((w) => {
    if (w.id !== id) return w;
    const next = { ...w };
    if (hidden) next.hidden = true;
    else delete next.hidden;
    found = next;
    return next;
  }));
  return found ? withPaths(found) : null;
}

// Renaming keeps the folder (links to files in it keep working).
export async function renameWorkspace(id, name) {
  const n = String(name || '').trim().slice(0, 60);
  if (!n) throw new Error('Give the workspace a name');
  let found = null;
  await updateJson(FILE, [], (cur) => (Array.isArray(cur) ? cur : []).map((w) => (w.id === id ? (found = { ...w, name: n }) : w)));
  if (!found) throw new Error('No such workspace');
  return withPaths(found);
}

// Its chats go back to Home; its folder and files stay unless removeFiles is explicitly true.
export async function deleteWorkspace(id, { removeFiles = false } = {}) {
  let removed = null;
  await updateJson(FILE, [], (cur) => {
    const list = Array.isArray(cur) ? cur : [];
    removed = list.find((w) => w.id === id) || null;
    return list.filter((w) => w.id !== id);
  });
  if (removeFiles && removed?.folder) {
    const shareRoot = path.resolve(CONFIG.shareDir);
    const target = path.resolve(shareRoot, removed.folder);
    const rel = path.relative(shareRoot, target);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
    }
  }
}

// One line for the chat's context (and for routines / sub-agents working for a workspace chat).
export function workspaceContext(ws) {
  if (!ws) return '';
  return `Workspace: ${ws.name}. Save what you make for this chat in its folder ${ws.dir} (links: ${ws.url}…): relative write_file paths go there, read_file / edit_file look there first, share_file copies there, and run_python has it as os.environ["POND_WORKSPACE_DIR"].`;
}
