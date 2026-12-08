// One step, once, for installs from before the Windows sandbox (lib/sandbox.js). Their file root was Documents
// unless they had set one; with the sandbox the default is a folder of Pond's own (%USERPROFILE%\Pond), because
// the sandbox can use nothing else. So on the first start after the update:
//   - file root from the old default: it is now Pond's folder, saved in the settings so it stays, and Pond Share
//     moves there from Documents with everything in it (pages, workspaces and /share links keep working);
//   - file root the user set (Agent Hub › Sentinel, or POND_FS_ROOT): it stays, and is what the sandbox can use;
// and Pond says once in the chat what changed. First runs and installs already on Pond's folder hear nothing.
import { statSync } from 'node:fs';
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, env, tr, hadSettings, saveRuntimeSettings } from './config.js';
import { readJson, writeJson, appendToActiveSession, logActivity } from './storage.js';
import { broadcast, pushNotification } from './notifications.js';
import { IN_CONTAINER } from './container.js';

const STATE = 'sandbox-upgrade.json';
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// 'moved', 'none' (nothing to move) or 'kept' (still at `from`: the new place has files, or the move failed).
export async function moveShare(from, to) {
  if (same(from, to) || !isDir(from) || !(await readdir(from)).length) return 'none';
  try {
    if (isDir(to)) {
      if ((await readdir(to)).length) return 'kept';
      await rmdir(to);
    }
    await mkdir(path.dirname(to), { recursive: true });
    await rename(from, to); // same drive: at once, whatever the size; another drive or an open file: stays
    return 'moved';
  } catch {
    return 'kept';
  }
}

// At start-up, after the settings are loaded. Returns what was decided (also kept in data/sandbox-upgrade.json).
export async function sandboxUpgrade({
  applies = process.platform === 'win32' && !IN_CONTAINER && CONFIG.sandbox,
  existing = hadSettings,
  home = os.homedir(),
  root = CONFIG.fsRoot,
  share = CONFIG.shareDir,
  rootSet,                                // the file root came from the settings or .env
  shareSet = Boolean(env.POND_SHARE_DIR), // Pond Share has its own place in .env
} = {}) {
  if (!applies) return null;
  const done = await readJson(STATE, null);
  if (done) return done;
  if (rootSet === undefined) rootSet = Boolean(env.POND_FS_ROOT || (await readJson('settings.json', {})).fsRoot);
  const state = { kind: 'new', root, told: true };
  if (existing && rootSet) {
    state.kind = same(root, path.join(home, 'Pond')) ? 'ready' : 'own-root'; // ready: already Pond's folder
    state.told = state.kind === 'ready';
  } else if (existing) {
    const oldRoot = path.join(home, 'Documents');
    const oldShare = path.join(oldRoot, 'Pond Share');
    Object.assign(state, { kind: 'moved-root', oldRoot, oldShare, share: shareSet ? 'none' : await moveShare(oldShare, share), told: false });
    await mkdir(root, { recursive: true });
    await saveRuntimeSettings({ fsRoot: root }); // stays Pond's folder, with or without POND_SANDBOX=off later
  }
  await writeJson(STATE, state);
  return state;
}

const code = (p) => `\`${p}\``;

export function upgradeNotice(state) {
  const example = path.join(os.homedir(), 'Pond');
  const lines = [
    tr('**🛡️ Python and PowerShell now run in a sandbox**', '**🛡️ Python と PowerShell はサンドボックスの中で動くようになりました**'),
    '',
  ];
  if (state.kind === 'moved-root') {
    lines.push(
      tr("From this version, the scripts Pond runs on Windows can use only Pond's own folder, the internet and your local network — not the rest of this computer.",
        'このバージョンから、Pond が Windows で実行するスクリプトは、Pond 専用のフォルダ、インターネット、ローカルネットワークだけを使えます。このPCのそれ以外の場所には届きません。'),
      '',
      tr(`- Pond's file root moved from ${code(state.oldRoot)} to ${code(state.root)}. Your Documents folder is as it was; Pond no longer reads or writes there.`,
        `- Pond のファイルルートは ${code(state.oldRoot)} から ${code(state.root)} に変わりました。ドキュメントフォルダはそのままです。Pond はもうそこを読み書きしません。`),
    );
    if (state.share === 'moved') {
      lines.push(tr(`- Pond Share moved with it, to ${code(path.join(state.root, 'Pond Share'))}. Links to its pages and files still work.`,
        `- Pond Share も ${code(path.join(state.root, 'Pond Share'))} に移動しました。ページやファイルへのリンクはそのまま使えます。`));
    } else if (state.share === 'kept') {
      lines.push(tr(`- Pond Share could not be moved and is still at ${code(state.oldShare)} (a file in it may be open). To keep its pages and files, close Pond, move what is in it to ${code(path.join(state.root, 'Pond Share'))} and start Pond again.`,
        `- Pond Share は移動できず、${code(state.oldShare)} に残っています（中のファイルが開いているのかもしれません）。ページやファイルを引き続き使うには、Pond を閉じて、中身を ${code(path.join(state.root, 'Pond Share'))} に移してから起動し直してください。`));
    }
  } else {
    lines.push(
      tr(`From this version, the scripts Pond runs on Windows can use only Pond's file root (${code(state.root)}), the internet and your local network — not the rest of this computer.`,
        `このバージョンから、Pond が Windows で実行するスクリプトは、Pond のファイルルート（${code(state.root)}）、インターネット、ローカルネットワークだけを使えます。このPCのそれ以外の場所には届きません。`),
      '',
      tr('- The first script gives the sandbox access to that folder; with a big folder this takes a moment.',
        '- 最初のスクリプト実行時に、サンドボックスにそのフォルダへのアクセスを与えます。大きなフォルダでは少し時間がかかります。'),
      tr(`- A file root that is your whole home folder or a drive is refused. Choose a folder of Pond's own instead, for example ${code(example)}.`,
        `- ホームフォルダ全体やドライブ全体はファイルルートにできません。${code(example)} のような Pond 専用のフォルダを選んでください。`),
    );
  }
  lines.push(
    tr('- For other folders and programs on this computer, add it under **Agent Hub → Machines**: Pond then works there through its probe, with your approval.',
      '- このPCのほかのフォルダやプログラムを使うには、**Agent Hub → Machines** でこのPCを追加してください。Pond はプローブ経由で、あなたの承認を得て作業します。'),
    tr('- To use another folder: **Agent Hub → Sentinel**. To run scripts as before, without the sandbox: `POND_SANDBOX=off` in `.env`, then start Pond again.',
      '- 別のフォルダを使うには **Agent Hub → Sentinel** で。サンドボックスなしで以前のように実行するには、`.env` に `POND_SANDBOX=off` を書いて Pond を起動し直してください。'),
  );
  return lines.join('\n');
}

// Once the server is up: say it in the chat and the notification list (no push), once.
export async function announceSandboxUpgrade() {
  const state = await readJson(STATE, null);
  if (!state || state.told) return false;
  const text = upgradeNotice(state);
  const title = tr('🛡️ Python and PowerShell now run in a sandbox', '🛡️ Python と PowerShell はサンドボックスの中で動きます');
  const short = state.kind === 'moved-root'
    ? tr(`Pond's file root is now ${state.root}`, `Pond のファイルルートは ${state.root} になりました`)
    : tr(`Scripts can use only ${state.root}`, `スクリプトが使えるのは ${state.root} だけです`);
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Update' });
  broadcast({ type: 'proactive', text, tag: 'Update', sessionId: session?.id });
  await pushNotification({ title, body: short, urgency: 'low', category: 'system', sessionId: session?.id, tag: 'pond-sandbox', silent: true });
  await writeJson(STATE, { ...state, told: true });
  await logActivity({ kind: 'system', title: 'Sandbox: file root', detail: short }).catch(() => {});
  return true;
}
