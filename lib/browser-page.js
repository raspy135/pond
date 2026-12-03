// The page the browser tools last reported (Playwright MCP ends each result with "Page URL" / "Page Title"), so an
// approval card can say which site an action is for: two tabs both titled "Settings" look alike, their domains don't.
let last = null; // { url, title, at }

export function noteBrowserResult(result) {
  const text = (result?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');
  const url = text.match(/Page URL:\s*(\S+)/)?.[1];
  if (!url) return;
  const title = (text.match(/Page Title:\s*(.*)/)?.[1] || '').trim();
  last = { url, title, at: Date.now() };
}

export const lastBrowserPage = () => last;

export function hostOf(url) {
  try { const u = new URL(url); return u.host || u.protocol.replace(':', ''); } catch { return String(url || '').slice(0, 60); }
}
