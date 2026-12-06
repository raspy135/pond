// Pond in a container (POND_IN_CONTAINER=1, set by the Dockerfile). The user's own programs live on the host
// computer, so "localhost" there means the host: a model server on 127.0.0.1:8000 (SmallTide, LM Studio, Ollama),
// a dev server the user asks about. Requests to localhost go to the host instead (host.docker.internal), except to
// Pond's own port. Imported first by server.js so every module's fetch sees it.
export const IN_CONTAINER = process.env.POND_IN_CONTAINER === '1';
export const HOST_ALIAS = String(process.env.POND_HOST_ALIAS || 'host.docker.internal').trim();

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const OWN_PORT = Number(process.env.OPEN_DOTS_PORT || process.env.PORT || 8787);

// The address to use from inside the container for a URL meant for the host ("" when it needs no change).
export function hostUrl(url) {
  if (!IN_CONTAINER || !HOST_ALIAS) return '';
  let u;
  try { u = new URL(String(url)); } catch { return ''; }
  if (!/^(https?|wss?):$/.test(u.protocol) || !LOOPBACK.has(u.hostname)) return '';
  const port = Number(u.port) || (/^(https|wss):$/.test(u.protocol) ? 443 : 80);
  if (port === OWN_PORT) return '';
  u.hostname = HOST_ALIAS;
  return u.toString();
}

if (IN_CONTAINER && typeof globalThis.fetch === 'function' && !globalThis.fetch.pondHostShim) {
  const original = globalThis.fetch;
  const shim = (input, init) => {
    try {
      const plain = typeof input === 'string' || input instanceof URL;
      const to = hostUrl(plain ? input : input?.url);
      if (to) input = plain ? to : new Request(to, input);
    } catch { /* leave it as it was */ }
    return original(input, init);
  };
  shim.pondHostShim = true;
  globalThis.fetch = shim;
}
