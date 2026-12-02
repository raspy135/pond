// Pond UI translation.
// The app is written in English. When the page's <html lang> is another language (the server sets it from
// Agent Hub → Appearance → Language, which the installer first sets from the OS language), this swaps English
// text for that language's dictionary (public/i18n-<lang>.js) — on load and whenever the app changes the page.
// Strings are looked up by their English text, so app code needs no keys; anything missing stays English.
//   text: { "English": "訳" }            exact text nodes and placeholder / title / aria-label attributes
//         { "Saved {0} settings": "{0} の設定を保存しました" }   {n} matches any text (or a plural "s" after a letter)
//   html: { "<English innerHTML>": "<訳>" } whole blocks that mix text with <a>/<code>/<strong>…
// Chat messages (.msg-body), code and anything inside [data-no-i18n] are never touched.
(() => {
  const lang = (document.documentElement.getAttribute('lang') || 'en').toLowerCase().split('-')[0];
  const dict = lang === 'en' ? null : (window.POND_I18N || {})[lang] || null;
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  const fmt = (s, args) => s.replace(/\{(\d+)\}/g, (m, i) => (args[i] !== undefined ? String(args[i]) : m));
  window.POND_LANG = lang;
  // For code that builds a message itself: t('Saved {0} settings', name)
  window.t = (en, ...args) => fmt((dict && dict.text && dict.text[en]) || en, args);
  if (!dict) return;

  // Dates and times follow the chosen language even when the browser's own language differs.
  const locale = { ja: 'ja-JP' }[lang] || lang;
  for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
    const orig = Date.prototype[name];
    Date.prototype[name] = function (locales, opts) {
      const none = locales === undefined || (Array.isArray(locales) && !locales.length);
      return orig.call(this, none ? locale : locales, opts);
    };
  }

  const exact = new Map();
  const patterns = [];
  const rich = new Map();
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [en, out] of Object.entries(dict.text || {})) {
    const key = norm(en);
    if (!/\{\d+\}/.test(key)) { exact.set(key, out); continue; }
    const order = [];
    const parts = key.split(/(\{\d+\})/);
    const src = parts.map((p, i) => {
      const m = p.match(/^\{(\d+)\}$/);
      if (!m) return esc(p);
      order.push(m[1]);
      return /[A-Za-z]$/.test(parts[i - 1] || '') ? '([a-z]{0,3})' : '(.+?)'; // "event{1}" → plural suffix only
    }).join('');
    patterns.push({ re: new RegExp(`^${src}$`, 's'), order, out });
  }
  for (const [en, out] of Object.entries(dict.html || {})) rich.set(norm(en), out);

  function tr(s, depth = 0) {
    if (!s || !/[A-Za-z]/.test(s)) return null;
    const key = norm(s);
    let hit = exact.get(key);
    if (hit === undefined) {
      for (const p of patterns) {
        const m = p.re.exec(key);
        if (!m) continue;
        const vals = {};
        p.order.forEach((n, i) => { const v = m[i + 1] || ''; vals[n] = (depth < 1 ? tr(v, depth + 1) : exact.get(norm(v))) ?? v; });
        hit = p.out.replace(/\{(\d+)\}/g, (x, n) => vals[n] ?? '');
        break;
      }
    }
    if (hit === undefined) return null;
    return s.match(/^\s*/)[0] + hit + s.match(/\s*$/)[0]; // keep the spacing around the original text
  }
  // alert / confirm / prompt messages, a line at a time when the whole message isn't in the dictionary.
  const trMessage = (s) => (typeof s !== 'string' ? s : tr(s) ?? s.split('\n').map((l) => tr(l) ?? l).join('\n'));
  for (const k of ['alert', 'confirm', 'prompt']) {
    const orig = window[k];
    if (typeof orig === 'function') window[k] = (msg, ...rest) => orig.call(window, trMessage(msg), ...rest);
  }
  const SKIP = '.msg-body, [data-no-i18n], code, pre, kbd, textarea, script, style, .katex, [contenteditable="true"]';
  const ATTRS = ['placeholder', 'title', 'aria-label', 'label', 'alt'];
  const INLINE = new Set(['A', 'CODE', 'STRONG', 'EM', 'B', 'I', 'BR']);
  const skipped = (el) => !el || !!el.closest(SKIP);

  function doText(node) {
    const v = tr(node.nodeValue);
    if (v !== null && v !== node.nodeValue) node.nodeValue = v;
  }
  function doAttr(el, a) {
    const v = el.getAttribute(a);
    if (!v) return;
    const out = tr(v);
    if (out !== null && out !== v) el.setAttribute(a, out);
  }
  function doRich(el) {
    if (!rich.size) return false;
    let text = false, inline = false;
    for (const c of el.childNodes) {
      if (c.nodeType === 3) { if (/[A-Za-z]{2}/.test(c.nodeValue)) text = true; }
      else if (c.nodeType === 1) { if (!INLINE.has(c.tagName)) return false; inline = true; }
    }
    if (!text || !inline) return false;
    const out = rich.get(norm(el.innerHTML));
    if (out === undefined) return false;
    el.innerHTML = out;
    return true;
  }
  // node: a subtree whose ancestors were already checked against SKIP
  function walk(node) {
    if (node.nodeType === 3) return doText(node);
    if (node.nodeType !== 1 || node.matches(SKIP)) return;
    for (const a of ATTRS) if (node.hasAttribute(a)) doAttr(node, a);
    if ((node.tagName === 'INPUT') && /^(button|submit)$/i.test(node.type) && node.value) {
      const v = tr(node.value); if (v !== null) node.value = v;
    }
    if (doRich(node)) return;
    for (const c of Array.from(node.childNodes)) walk(c);
  }

  walk(document.documentElement);
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'childList') {
        if (skipped(r.target.nodeType === 1 ? r.target : r.target.parentElement)) continue;
        if (r.target.nodeType === 1 && doRich(r.target)) continue;
        for (const n of r.addedNodes) if (n.isConnected) walk(n);
      } else if (r.type === 'characterData') {
        if (!skipped(r.target.parentElement)) doText(r.target);
      } else if (r.type === 'attributes') {
        if (!skipped(r.target)) doAttr(r.target, r.attributeName);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
})();
