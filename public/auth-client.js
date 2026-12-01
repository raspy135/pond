// Pond login, browser side. Loaded first: every request this page makes to Pond's API carries the X-Pond-Client
// header (the server refuses changes without it, so other sites can't act through your cookie), and a 401 means the
// session ended — go to the login page and come back here afterwards.
(() => {
  const realFetch = window.fetch.bind(window);
  let leaving = false;
  const isPondApi = (u) => { try { const x = new URL(u, location.href); return x.origin === location.origin && x.pathname.startsWith('/api/'); } catch { return false; } };
  window.pondGoToLogin = () => {
    if (leaving) return;
    leaving = true;
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search + location.hash)}`;
  };
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (!isPondApi(url)) return realFetch(input, init);
    const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
    headers.set('X-Pond-Client', '1');
    const res = await realFetch(input, { ...init, headers });
    if (res.status === 401 && !new URL(url, location.href).pathname.startsWith('/api/auth/')) window.pondGoToLogin();
    return res;
  };
})();
