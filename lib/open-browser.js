// Open a URL in the default browser (start.bat / start.sh pass --open once the server is listening).
import { spawn } from 'node:child_process';

export function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [url]]
    : process.platform === 'darwin' ? ['open', [url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* no browser here — the banner shows the address */ });
    child.unref();
  } catch { /* ignore */ }
}
