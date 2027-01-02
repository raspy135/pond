// The file root of installs from earlier versions, settled before the server starts.
//
// Every start: a file root that holds a Pond (lib/file-root.js) is left for a folder of Pond's own. v0.6.0 to
// v0.7.7 had %USERPROFILE%\Pond as the default, which is the install folder %USERPROFILE%\pond on Windows, so
// scripts could read .env and data/ and change Pond. Pond Share moves along; other files stay, and Pond says once
// which ones. An install whose %USERPROFILE%\Pond is a folder of its own keeps it.
//
// Once, for installs from before the Windows sandbox (lib/sandbox.js). Their file root was Documents unless they
// had set one; with the sandbox the default is a folder of Pond's own (%USERPROFILE%\PondFiles), because the
// sandbox can use nothing else. So on the first start after the update:
//   - file root from the old default: it is now Pond's folder, saved in the settings so it stays, and Pond Share
//     moves there from Documents with everything in it (pages, workspaces and /share links keep working);
//   - file root the user set (Agent Hub › Sentinel, or POND_FS_ROOT): it stays, and is what the sandbox can use;
// and Pond says once in the chat what changed. First runs and installs already on Pond's folder hear nothing.
import { statSync } from 'node:fs';
import { mkdir, readdir, rename, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CONFIG, env, tr, hadSettings, saveRuntimeSettings } from './config.js';
import { defaultFileRoot, inside, rootConflict } from './file-root.js';
import { readJson, writeJson, appendToActiveSession, logActivity } from './storage.js';
import { broadcast, pushNotification } from './notifications.js';
import { IN_CONTAINER } from './container.js';

const STATE = 'sandbox-upgrade.json';
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// What an install folder has of its own (now or in an earlier version), to tell the user's files from them.
const PONDS_OWN = new Set(['claude.md', 'data', 'docs', 'dockerfile', 'docker-compose.yml', 'install.ps1', 'install.sh', 'lib', 'license',
  'node_modules', 'package.json', 'package-lock.json', 'plugins', 'pond share', 'probe', 'public', 'readme.md', 'rebuild.bat', 'scripts', 'server.js', 'skills',
  'start.bat', 'start.sh', 'test']);
async function usersFiles(dir) {
  const names = await readdir(dir).catch(() => []);
  return names.filter((n) => !n.startsWith('.') && !/^(container|family)-.*\.bat$/i.test(n) && !PONDS_OWN.has(n.toLowerCase()));
}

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

// The file root is (in) a Pond's folder: a new one, with Pond Share.
async function leavePondFolder({ oldRoot, oldShare, pond, home, shareSet, where }) {
  const root = defaultFileRoot(home, where);
  const share = shareSet ? 'none' : await moveShare(oldShare, path.join(root, 'Pond Share'));
  const left = await usersFiles(oldRoot);
  await mkdir(root, { recursive: true });
  await saveRuntimeSettings({ fsRoot: root });
  return { kind: 'left-pond', root, oldRoot, oldShare, pond, share, left, told: false };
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
  where,                                  // { app, data }: this Pond's folders (tests)
} = {}) {
  if (!applies) return null;
  if (rootSet === undefined) rootSet = Boolean(env.POND_FS_ROOT || (await readJson('settings.json', {})).fsRoot);
  const done = await readJson(STATE, null);

  // The file root until now: the one that is set, or the default when this step first ran.
  const current = rootSet ? root : done?.root;
  const pond = current && rootConflict(current, where);
  if (pond) {
    const oldShare = rootSet ? share : path.join(current, 'Pond Share');
    const state = await leavePondFolder({ oldRoot: current, oldShare, pond, home, where, shareSet: shareSet || !inside(oldShare, current) });
    await writeJson(STATE, state);
    return state;
  }
  if (done) {
    // On the default of its version, and that was fine: it stays, whatever the default is now.
    if (!rootSet && same(done.root, path.join(home, 'Pond')) && isDir(done.root)) await saveRuntimeSettings({ fsRoot: done.root });
    return done;
  }

  const state = { kind: 'new', root, told: true };
  if (existing && rootSet) {
    state.kind = ['Pond', 'PondFiles'].some((n) => same(root, path.join(home, n))) ? 'ready' : 'own-root'; // ready: already Pond's folder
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

function leftPondNotice(state) {
  const share = path.join(state.root, 'Pond Share');
  const shown = state.left.slice(0, 12).map(code).join(', ');
  const more = state.left.length > 12 ? tr(` and ${state.left.length - 12} more`, ` ほか${state.left.length - 12}件`) : '';
  return [
    tr("**🛡️ Pond's files now have a folder of their own**", '**🛡️ Pond のファイル用フォルダを分けました**'),
    '',
    tr(`Until now Pond's file root was ${code(state.oldRoot)}, and Pond itself is in ${code(state.pond)}. Scripts running in the sandbox could therefore read Pond's keys and chats and change its program. From now on they can't.`,
      `これまで Pond のファイルルートは ${code(state.oldRoot)} で、Pond 本体は ${code(state.pond)} にありました。そのため、サンドボックス内のスクリプトが Pond のキーやチャットを読んだり、プログラムを書き換えたりできる状態でした。これからはできません。`),
    '',
    tr(`- The file root is now ${code(state.root)}.`, `- ファイルルートは ${code(state.root)} になりました。`),
    ...(state.share === 'moved' ? [tr(`- Pond Share moved with it, to ${code(share)}. Links to its pages and files still work.`,
      `- Pond Share も ${code(share)} に移動しました。ページやファイルへのリンクはそのまま使えます。`)] : []),
    ...(state.share === 'kept' ? [tr(`- Pond Share could not be moved and is still at ${code(state.oldShare)} (a file in it may be open, or the new place already has files). To keep its pages and files, close Pond, move what is in it to ${code(share)} and start Pond again.`,
      `- Pond Share は移動できず、${code(state.oldShare)} に残っています（中のファイルが開いているか、移動先にすでにファイルがあります）。ページやファイルを引き続き使うには、Pond を閉じて、中身を ${code(share)} に移してから起動し直してください。`)] : []),
    ...(state.left.length ? [tr(`- Everything else stayed where it was, and Pond no longer reads it: ${shown}${more}. Move what Pond should keep using to ${code(state.root)}.`,
      `- それ以外のファイルは元の場所に残してあり、Pond はもう読みません：${shown}${more}。Pond に引き続き使わせたいものは ${code(state.root)} に移してください。`)] : []),
    tr('- To use another folder: **Agent Hub → Sentinel**.', '- 別のフォルダを使うには **Agent Hub → Sentinel** で。'),
  ].join('\n');
}

export function upgradeNotice(state) {
  if (state.kind === 'left-pond') return leftPondNotice(state);
  const example = defaultFileRoot();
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
  const title = state.kind === 'left-pond'
    ? tr("🛡️ Pond's files now have a folder of their own", '🛡️ Pond のファイル用フォルダを分けました')
    : tr('🛡️ Python and PowerShell now run in a sandbox', '🛡️ Python と PowerShell はサンドボックスの中で動きます');
  const short = state.kind === 'moved-root' || state.kind === 'left-pond'
    ? tr(`Pond's file root is now ${state.root}`, `Pond のファイルルートは ${state.root} になりました`)
    : tr(`Scripts can use only ${state.root}`, `スクリプトが使えるのは ${state.root} だけです`);
  const session = await appendToActiveSession({ role: 'assistant', content: text, proactive: true, tag: 'Update' });
  broadcast({ type: 'proactive', text, tag: 'Update', sessionId: session?.id });
  await pushNotification({ title, body: short, urgency: 'low', category: 'system', sessionId: session?.id, tag: 'pond-sandbox', silent: true });
  await writeJson(STATE, { ...state, told: true });
  await logActivity({ kind: 'system', title: 'Sandbox: file root', detail: short }).catch(() => {});
  return true;
}
