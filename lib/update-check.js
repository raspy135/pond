// Update check: once a day, compare this install with GitHub's main branch. When it's behind, Pond says so once
// per new version, in the chat and the notification list (no push), with what changed and the one line that
// updates it. Git installs compare HEAD; zip installs use the commit the installer wrote to .pond-version.
// Off with POND_UPDATE_CHECK=0. Ahead or unpushed local commits (a dev checkout) never trigger it.
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, env, tr } from './config.js';
import { ROOT, readJson, writeJson, appendToActiveSession, logActivity } from './storage.js';
import { broadcast, pushNotification } from './notifications.js';

const REPO = env.POND_REPO || 'raspy135/pond';
const BRANCH = env.POND_BRANCH || 'main';
const STATE = 'update-state.json';
const DAY = 24 * 3_600_000;

export function localCommit() {
  try {
    if (existsSync(path.join(ROOT, '.git'))) {
      return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 10_000 }).trim();
    }
  } catch { /* no git on PATH: fall through */ }
  try { return readFileSync(path.join(ROOT, '.pond-version'), 'utf8').trim().split(/\s+/)[0]; } catch { return ''; }
}

// The line that updates this install: the installer again, pointed at this folder when it isn't the default.
export function updateCommand() {
  const win = process.platform === 'win32';
  const norm = (p) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
  const custom = norm(ROOT) !== norm(path.join(os.homedir(), 'pond'));
  if (win) {
    const cmd = `irm https://raw.githubusercontent.com/${REPO}/${BRANCH}/install.ps1 | iex`;
    return custom ? `$env:POND_HOME = "${ROOT}"; ${cmd}` : cmd;
  }
  return `curl -fsSL https://raw.githubusercontent.com/${REPO}/${BRANCH}/install.sh | ${custom ? `POND_HOME="${ROOT}" ` : ''}bash`;
}

export async function checkForUpdate({ force = false, local: localOverride } = {}) {
  if (/^(0|false|off|no)$/i.test(String(env.POND_UPDATE_CHECK || ''))) return { skipped: 'off' };
  const state = await readJson(STATE, {});
  if (!force && state.checkedAt && Date.now() - Date.parse(state.checkedAt) < DAY) return { skipped: 'recent' };
  const local = localOverride ?? localCommit();
  await writeJson(STATE, { ...state, checkedAt: new Date().toISOString() });
  if (!/^[0-9a-f]{7,40}$/i.test(local)) return { skipped: 'unknown-version' };

  const resp = await fetch(`https://api.github.com/repos/${REPO}/compare/${local}...${BRANCH}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'pond-update-check' },
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status === 404) return { skipped: 'local-only' }; // local commits GitHub doesn't have (a dev checkout)
  if (!resp.ok) throw new Error(`GitHub compare failed (HTTP ${resp.status})`);
  const data = await resp.json();
  const behind = Number(data.behind_by || 0);
  if (!behind || !['behind', 'diverged'].includes(data.status)) return { upToDate: true, status: data.status };

  const latest = data.commits?.at(-1)?.sha || '';
  if (latest && state.notifiedSha === latest) return { behind, alreadyTold: true }; // once per version, even when forced

  const changes = (data.commits || []).map((c) => String(c.commit?.message || '').split('\n')[0].trim()).filter(Boolean).reverse().slice(0, 6);
  const more = behind > changes.length ? tr(`\n- …and ${behind - changes.length} more`, `\n- …ほか ${behind - changes.length} 件`) : '';
  const cmd = updateCommand();
  const text = [
    tr(`**⬆️ A new version of Pond is out** (${behind} update${behind === 1 ? '' : 's'})`, `**⬆️ Pond の新しい版があります**（更新 ${behind} 件）`),
    '',
    changes.map((m) => `- ${m}`).join('\n') + more,
    '',
    tr('To update, run the install line again — your settings and chats stay:', '更新するには、インストールのときの1行をもう一度実行してください。設定と履歴はそのまま残ります：'),
    '```',
    cmd,
    '```',
    tr('Then close Pond and start it again (the desktop shortcut, or start.bat / start.sh).', '終わったら Pond を閉じて、起動し直してください（デスクトップのショートカット、または start.bat / start.sh）。'),
  ].join('\n');

  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Update' });
  broadcast({ type: 'proactive', text, tag: 'Update', sessionId: session?.id });
  await pushNotification({
    title: tr(`⬆️ Pond update available (${behind})`, `⬆️ Pond の更新があります（${behind} 件）`),
    body: changes.slice(0, 3).join(' · '),
    urgency: 'low',
    category: 'system',
    sessionId: session?.id,
    tag: 'pond-update',
    silent: true, // in the list, not on the lock screen
  });
  await writeJson(STATE, { ...(await readJson(STATE, {})), notifiedSha: latest, behind });
  await logActivity({ kind: 'system', title: `Update available (${behind} commits behind)`, detail: changes.join(' · ').slice(0, 300) }).catch(() => {});
  return { behind, notified: true };
}

export function startUpdateChecks(timers) {
  const run = () => checkForUpdate().catch((err) => logActivity({ kind: 'system', level: 'warn', title: 'Update check failed', detail: String(err?.message || err) }).catch(() => {}));
  timers.push(setTimeout(run, 2 * 60_000));      // a couple of minutes after start
  timers.push(setInterval(run, 6 * 3_600_000));  // then a few times a day; it only asks GitHub once a day
}
