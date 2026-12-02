// Update check: once a day, see whether a newer Pond is out and say so once per version — in the chat and the
// notification list (no push) — with what changed and the one line that updates this install.
//   Release installs (the default: the installer takes the latest GitHub release) compare tags and show the
//   release notes. Installs that follow a branch (POND_CHANNEL=main) compare commits.
// Git installs read git; zip installs read .pond-version, which the installer writes. Off with POND_UPDATE_CHECK=0.
// A dev checkout (ahead of GitHub, or with commits GitHub doesn't have) never triggers it.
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
const GH = { Accept: 'application/vnd.github+json', 'User-Agent': 'pond-update-check' };
const isTag = (v) => /^v?\d+\.\d+/.test(String(v || ''));

// This install's version: a release tag ("v0.3.0") or a commit.
export function localVersion() {
  const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (existsSync(path.join(ROOT, '.git'))) {
    try { return git(['describe', '--tags', '--exact-match', 'HEAD']); } catch { /* not on a tag */ }
    try { return git(['rev-parse', 'HEAD']); } catch { /* no git on PATH: fall through */ }
  }
  try { return readFileSync(path.join(ROOT, '.pond-version'), 'utf8').trim().split(/\s+/)[0]; } catch { return ''; }
}

// -1 / 0 / 1 for version tags like v0.3.0, 0.3.10, v1.0.0-beta.2 (a pre-release sorts before its release).
export function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = String(v).replace(/^v/, '').split('-', 2);
    return { nums: core.split('.').map((n) => Number(n) || 0), pre };
  };
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] || 0) - (y.nums[i] || 0);
    if (d) return Math.sign(d);
  }
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

// The line that updates this install: the installer again, pointed at this folder when it isn't the default,
// and kept on the branch when it follows one.
export function updateCommand({ channel = '' } = {}) {
  const win = process.platform === 'win32';
  const norm = (p) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
  const custom = norm(ROOT) !== norm(path.join(os.homedir(), 'pond'));
  const chanVar = channel === 'main' ? 'POND_CHANNEL' : 'POND_BRANCH';
  if (win) {
    const pre = [custom ? `$env:POND_HOME = "${ROOT}"; ` : '', channel ? `$env:${chanVar} = "${channel}"; ` : ''].join('');
    return `${pre}irm https://raw.githubusercontent.com/${REPO}/main/install.ps1 | iex`;
  }
  const vars = [custom ? `POND_HOME="${ROOT}"` : '', channel ? `${chanVar}=${channel}` : ''].filter(Boolean).join(' ');
  return `curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | ${vars ? `${vars} ` : ''}bash`;
}

async function tell({ key, title, lines, short, behind }) {
  const text = lines.join('\n');
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Update' });
  broadcast({ type: 'proactive', text, tag: 'Update', sessionId: session?.id });
  await pushNotification({
    title, body: short, urgency: 'low', category: 'system', sessionId: session?.id, tag: 'pond-update',
    silent: true, // in the list, not on the lock screen
  });
  await writeJson(STATE, { ...(await readJson(STATE, {})), notified: key, behind });
  await logActivity({ kind: 'system', title: `Update available: ${key}`, detail: short.slice(0, 300) }).catch(() => {});
}

const howTo = (cmd) => [
  tr('To update, run the install line again — your settings and chats stay:', '更新するには、インストールのときの1行をもう一度実行してください。設定と履歴はそのまま残ります：'),
  '```', cmd, '```',
  tr('Then close Pond and start it again (the desktop shortcut, or start.bat / start.sh).', '終わったら Pond を閉じて、起動し直してください（デスクトップのショートカット、または start.bat / start.sh）。'),
];

export async function checkForUpdate({ force = false, local: localOverride } = {}) {
  if (/^(0|false|off|no)$/i.test(String(env.POND_UPDATE_CHECK || ''))) return { skipped: 'off' };
  const state = await readJson(STATE, {});
  if (!force && state.checkedAt && Date.now() - Date.parse(state.checkedAt) < DAY) return { skipped: 'recent' };
  const local = localOverride ?? localVersion();
  await writeJson(STATE, { ...state, checkedAt: new Date().toISOString() });

  // Release install: compare with the latest release.
  if (isTag(local)) {
    const resp = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: GH, signal: AbortSignal.timeout(15_000) });
    if (resp.status === 404) return { skipped: 'no-release' };
    if (!resp.ok) throw new Error(`GitHub releases failed (HTTP ${resp.status})`);
    const rel = await resp.json();
    const latest = String(rel.tag_name || '');
    if (!latest || compareVersions(latest, local) <= 0) return { upToDate: true, latest };
    if (state.notified === latest) return { latest, alreadyTold: true }; // once per version, even when forced
    const notes = String(rel.body || '').replace(/\r/g, '').split('\n').filter((l) => l.trim()).slice(0, 14).join('\n').slice(0, 1400);
    await tell({
      key: latest,
      behind: 1,
      title: tr(`⬆️ Pond ${latest} is out`, `⬆️ Pond ${latest} が出ました`),
      short: notes.replace(/[#*_`>]/g, '').replace(/\s+/g, ' ').slice(0, 200),
      lines: [
        tr(`**⬆️ Pond ${latest} is out** (you have ${local})`, `**⬆️ Pond ${latest} が出ました**（今は ${local}）`),
        '',
        notes || tr('(No release notes.)', '（リリースノートはありません）'),
        rel.html_url ? `\n${tr('Release notes', 'リリースノート')}: ${rel.html_url}` : '',
        '',
        ...howTo(updateCommand()),
      ],
    });
    return { latest, notified: true };
  }

  // Branch install: compare commits with the branch.
  if (!/^[0-9a-f]{7,40}$/i.test(local)) return { skipped: 'unknown-version' };
  const resp = await fetch(`https://api.github.com/repos/${REPO}/compare/${local}...${BRANCH}`, { headers: GH, signal: AbortSignal.timeout(15_000) });
  if (resp.status === 404) return { skipped: 'local-only' }; // local commits GitHub doesn't have (a dev checkout)
  if (!resp.ok) throw new Error(`GitHub compare failed (HTTP ${resp.status})`);
  const data = await resp.json();
  const behind = Number(data.behind_by || 0);
  if (!behind || !['behind', 'diverged'].includes(data.status)) return { upToDate: true, status: data.status };
  const latest = data.commits?.at(-1)?.sha || '';
  if (latest && state.notified === latest) return { behind, alreadyTold: true };
  const changes = (data.commits || []).map((c) => String(c.commit?.message || '').split('\n')[0].trim()).filter(Boolean).reverse().slice(0, 6);
  const more = behind > changes.length ? tr(`\n- …and ${behind - changes.length} more`, `\n- …ほか ${behind - changes.length} 件`) : '';
  await tell({
    key: latest,
    behind,
    title: tr(`⬆️ Pond update available (${behind})`, `⬆️ Pond の更新があります（${behind} 件）`),
    short: changes.slice(0, 3).join(' · '),
    lines: [
      tr(`**⬆️ A new version of Pond is out** (${behind} update${behind === 1 ? '' : 's'} on ${BRANCH})`, `**⬆️ Pond の新しい版があります**（${BRANCH} に更新 ${behind} 件）`),
      '',
      changes.map((m) => `- ${m}`).join('\n') + more,
      '',
      ...howTo(updateCommand({ channel: BRANCH })),
    ],
  });
  return { behind, notified: true };
}

export function startUpdateChecks(timers) {
  const run = () => checkForUpdate().catch((err) => logActivity({ kind: 'system', level: 'warn', title: 'Update check failed', detail: String(err?.message || err) }).catch(() => {}));
  timers.push(setTimeout(run, 2 * 60_000));      // a couple of minutes after start
  timers.push(setInterval(run, 6 * 3_600_000));  // then a few times a day; it only asks GitHub once a day
}
