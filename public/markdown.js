// Minimal, safe Markdown renderer for Pond.
// - Escapes all raw HTML, then applies markdown transforms.
// - ```html fenced blocks become sandboxed iframes (srcdoc) — Muse-style artifacts.
// - ```threejs fenced blocks become sandboxed 3D viewports (vendored three.js, orbit controls).
// - Images and links restricted to http(s)/data:image URLs.
(function () {
  // ---------- ```threejs → sandboxed WebGL viewport ----------
  // The model writes only scene content; this harness provides THREE, scene, camera, renderer,
  // controls (OrbitControls), lights and onFrame((t, dt) => {}). Runs in an opaque-origin sandbox.
  function rewriteImports(code) {
    // Static imports are illegal inside the async wrapper -> turn them into await import()/THREE aliases.
    return code.replace(/^[ \t]*import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"];?[ \t]*$/gm, (m, clause, spec) => {
      clause = clause.trim();
      if (spec === 'three') {
        if (/^\*\s+as\s+THREE$/.test(clause)) return '';
        if (/^\*\s+as\s+(\w+)$/.test(clause)) return `const ${clause.split(/\s+/).pop()} = THREE;`;
        if (clause.startsWith('{')) return `const ${clause.replace(/\s+as\s+/g, ': ')} = THREE;`;
        return '';
      }
      if (/^\*\s+as\s+(\w+)$/.test(clause)) return `const ${clause.split(/\s+/).pop()} = await import('${spec}');`;
      if (clause.startsWith('{')) return `const ${clause.replace(/\s+as\s+/g, ': ')} = await import('${spec}');`;
      return `const { default: ${clause} } = await import('${spec}');`;
    }).replace(/^[ \t]*import\s+['"][^'"]+['"];?[ \t]*$/gm, '');
  }
  function threeSrcdoc(code) {
    const origin = location.origin;
    const user = rewriteImports(code).replace(/<\/script/gi, '<\\/script');
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#0f1117}canvas{display:block;width:100%;height:100%;touch-action:none}
#err{position:absolute;left:8px;top:8px;right:8px;color:#ff9b9b;font:12px ui-monospace,monospace;white-space:pre-wrap;pointer-events:none}</style>
<script type="importmap">{"imports":{"three":"${origin}/vendor/three/three.module.js","three/addons/":"${origin}/vendor/three/addons/","three/webgpu":"${origin}/vendor/three/three.webgpu.js","three/tsl":"${origin}/vendor/three/three.tsl.js"}}<\/script>
</head><body><script type="module">
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
const showErr = (e) => { let d = document.getElementById('err'); if (!d) { d = document.createElement('div'); d.id = 'err'; document.body.appendChild(d); } d.textContent = '3D error: ' + (e && e.message || e); };
addEventListener('error', (e) => showErr(e.error || e.message));
addEventListener('unhandledrejection', (e) => showErr(e.reason));
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
document.body.appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0f1117);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 5000);
camera.position.set(4, 3, 6);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
scene.add(new THREE.HemisphereLight(0xffffff, 0x3a4250, 1.4));
const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(5, 10, 7); scene.add(sun);
const frameFns = []; const onFrame = (fn) => { frameFns.push(fn); };
const resize = () => { const w = innerWidth, h = innerHeight; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); };
addEventListener('resize', resize); resize();
const timer = new THREE.Timer();
renderer.setAnimationLoop(() => {
  timer.update(); const dt = timer.getDelta(), t = timer.getElapsed();
  for (const f of frameFns) { try { f(t, dt); } catch (e) { showErr(e); frameFns.length = 0; } }
  controls.update();
  renderer.render(scene, camera);
});
try {
  await (async () => {
${user}
  })();
} catch (e) { showErr(e); }
<\/script></body></html>`;
  }

  // Same FNV-1a id as lib/htmlcache.js — links a rendered block to its auto-saved copy (/html/<id>).
  function htmlId(code) {
    code = code.replace(/\r/g, '');
    let h = 0x811c9dc5;
    for (let i = 0; i < code.length; i++) { h ^= code.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return 'h' + (h >>> 0).toString(16).padStart(8, '0');
  }

  // Prelude injected into ```html previews: follow Pond's light/dark theme (live) and resolve `import 'three'`
  // to Pond's vendored three.js. The saved copy (/html/<id>) keeps the model's original code.
  function htmlPrelude() {
    const theme = document.documentElement.getAttribute('data-theme') || 'light';
    const o = location.origin;
    return `<script>document.documentElement.setAttribute('data-theme','${theme}');addEventListener('message',function(e){if(e.data&&e.data.pondTheme)document.documentElement.setAttribute('data-theme',e.data.pondTheme)});`
      + `(function(){var last=0;function post(){var d=document.documentElement,h=Math.ceil(d.getBoundingClientRect().height)||d.scrollHeight;if(Math.abs(h-last)>4){last=h;parent.postMessage({pondFrameHeight:h},'*');}}addEventListener('load',function(){post();if(window.ResizeObserver)new ResizeObserver(post).observe(document.body);setTimeout(post,1500);});})();<\/script>`
      + `<script type="importmap">{"imports":{"three":"${o}/vendor/three/three.module.js","three/addons/":"${o}/vendor/three/addons/","three/webgpu":"${o}/vendor/three/three.webgpu.js","three/tsl":"${o}/vendor/three/three.tsl.js"}}<\/script>`;
  }
  function withPrelude(code) {
    const pre = htmlPrelude();
    if (/<head[^>]*>/i.test(code)) return code.replace(/<head[^>]*>/i, (m) => m + pre);
    if (/<!doctype[^>]*>/i.test(code)) return code.replace(/<!doctype[^>]*>/i, (m) => m + pre);
    return pre + code;
  }

  // The installed app opens pages in a window with no address bar — this is how to get a page's link.
  // A saved page (artifact or Pond Share .html) opens as an app of its own: /apps/<key>/ — outside Pond's app scope,
  // so it opens in the browser with a real address, and the browser can install it (see lib/apps.js).
  const appUrl = (url) => {
    const u = String(url || '').split(/[?#]/)[0];
    let m = u.match(/^\/artifacts\/([A-Za-z0-9_-]+)$/);
    if (m) return `/apps/a-${m[1]}/`;
    m = u.match(/^\/share\/(.+\.html?)$/i);
    if (m) {
      try {
        const b = btoa(unescape(encodeURIComponent(decodeURIComponent(m[1])))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return `/apps/s-${b}/`;
      } catch { return null; }
    }
    return null;
  };
  if (typeof window !== 'undefined') window.pondAppUrl = appUrl;
  function htmlTitle(code) {
    const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    const t = code.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
      || code.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1]
      || code.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1];
    return (t && strip(t).slice(0, 100)) || 'Untitled HTML';
  }
  function threeTitle(code) {
    const c = code.match(/^\s*\/\/\s*(?:title:\s*)?(?!height:)(.+)$/m)?.[1];
    return (c && c.trim().slice(0, 100)) || '3D scene';
  }
  const pinArtifactBtn = (url, title = '') => {
    const canon = String(url || '').split(/[?#]/)[0];
    const pinned = typeof window !== 'undefined' && Boolean(window.pondPinnedUrls?.has(canon));
    const svg = typeof window !== 'undefined' && window.flatIcon ? window.flatIcon('pin', 12) : 'Pin';
    const label = pinned ? 'Unpin from sidebar' : 'Pin to sidebar';
    return `<button type="button" class="artifact-btn artifact-pin${pinned ? ' on' : ''}" data-act="pin" data-url="${esc(canon)}" data-title="${esc(title)}" title="${label}" aria-label="${label}" aria-pressed="${pinned ? 'true' : 'false'}">${svg}</button>`;
  };
  const copyLinkBtn = (url) => `<button type="button" class="artifact-btn" data-act="copy-link" data-url="${esc(url)}" title="Copy this page's link">Copy link</button>`;
  const esc = (s) =>
    String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const safeUrl = (url, { allowDataImage = false } = {}) => {
    const u = String(url).trim();
    if (/^https?:\/\//i.test(u)) return u;
    if (allowDataImage && /^data:image\/(png|gif|jpe?g|webp|svg\+xml);/i.test(u)) return u;
    if (u.startsWith('/') || u.startsWith('#') || u.startsWith('./') || u.startsWith('../')) return u;
    return null;
  };

  // Bare URLs in (already escaped) text. URL characters are ASCII only, so a link written right before Japanese text
  // ("https://example.comを参照") stops at the right place; trailing punctuation and unbalanced brackets stay outside.
  const BARE_URL = /(?<![A-Za-z0-9@\/._%-])(?:https?:\/\/|www\.)[A-Za-z0-9\-._~:\/?#\[\]@!$&'()*+,;=%]+/g;
  const count = (str, ch) => str.split(ch).length - 1;
  function linkifyUrl(m) {
    let url = m;
    let tail = '';
    const ent = url.search(/&(?:lt|gt|quot|#39);/); // <url> or "url" in the text
    if (ent !== -1) { tail = url.slice(ent); url = url.slice(0, ent); }
    for (;;) {
      if (url.endsWith('&amp;')) { tail = '&amp;' + tail; url = url.slice(0, -5); continue; }
      const last = url.slice(-1);
      if (".,;:!?'*".includes(last) && last) { tail = last + tail; url = url.slice(0, -1); continue; }
      if (last === ')' && count(url, '(') < count(url, ')')) { tail = last + tail; url = url.slice(0, -1); continue; }
      if (last === ']' && count(url, '[') < count(url, ']')) { tail = last + tail; url = url.slice(0, -1); continue; }
      break;
    }
    if (!/^(?:https?:\/\/|www\.)[A-Za-z0-9]/.test(url) || !/[A-Za-z0-9]\.[A-Za-z]|localhost|\d+\.\d+|:\d/.test(url.replace(/^https?:\/\//, ''))) return m;
    const href = url.startsWith('www.') ? `https://${url}` : url;
    return `<a href="${href}" target="_blank" rel="noopener noreferrer">${url}</a>${tail}`;
  }
  function autolink(html) {
    return html
      .split(/(<a\b[\s\S]*?<\/a>|<code>[\s\S]*?<\/code>|<[^>]+>)/)
      .map((part, i) => (i % 2 ? part : part.replace(BARE_URL, linkifyUrl)))
      .join('');
  }

  // ---------- Math (LaTeX): $…$ / \(…\) inline, $$…$$ / \[…\] as a block — rendered with KaTeX ----------
  // KaTeX (public/vendor/katex, ~270 KB + fonts) loads the first time a message has math. Until then the formula shows
  // as its source in a placeholder, which is typeset as soon as KaTeX is ready.
  let katexState = typeof window !== 'undefined' && window.katex ? 'ready' : 'none';
  function loadKatex() {
    if (katexState !== 'none' || typeof document === 'undefined') return;
    katexState = 'loading';
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = '/vendor/katex/katex.min.css';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = '/vendor/katex/katex.min.js';
    js.onload = () => { katexState = 'ready'; typesetMath(document); };
    js.onerror = () => { katexState = 'failed'; };
    document.head.appendChild(js);
  }
  function mathHtml(tex, display) {
    if (katexState === 'ready' && window.katex) {
      try {
        return window.katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
      } catch { /* fall through to the source */ }
    }
    loadKatex();
    const tag = display ? 'div' : 'span';
    return `<${tag} class="math-pending${display ? ' math-block' : ''}" data-tex="${esc(tex)}">${esc(display ? `$$${tex}$$` : `$${tex}$`)}</${tag}>`;
  }
  function typesetMath(root) {
    if (katexState !== 'ready' || !window.katex) return;
    for (const el of root.querySelectorAll('.math-pending')) {
      const display = el.classList.contains('math-block');
      try {
        const html = window.katex.renderToString(el.dataset.tex || '', { displayMode: display, throwOnError: false, strict: 'ignore', output: 'htmlAndMathml' });
        const box = document.createElement(display ? 'div' : 'span');
        if (display) box.className = 'math-display';
        box.innerHTML = html;
        el.replaceWith(box);
      } catch { el.classList.remove('math-pending'); }
    }
  }
  if (typeof window !== 'undefined') window.pondTypesetMath = typesetMath;

  // Inline math, pandoc-style: $x$ needs a non-space right after the opening $ and right before the closing $, and
  // no digit right after it — so prices ("$5 and $10") stay plain text. \$ is a literal dollar sign.
  const INLINE_MATH = /\\\((.+?)\\\)|\$\$([^$\n]+?)\$\$|(?<![\\$\w])\$(?!\s)([^$\n]*?[^\s\\])\$(?![\d$\w])/g;

  function inline(text) {
    // Code spans and math are cut out first (so * _ ~ inside them aren't treated as formatting) and put back last.
    const keep = [];
    const hold = (html) => `\u0010${keep.push(html) - 1}\u0011`;
    let raw = String(text).replace(/`([^`\n]+)`/g, (_, c) => hold(`<code>${esc(c)}</code>`));
    raw = raw.replace(INLINE_MATH, (m, paren, dbl, single) => {
      const tex = paren ?? dbl ?? single;
      if (!tex || !tex.trim()) return m;
      return hold(`<span class="math-inline">${mathHtml(tex.trim(), dbl !== undefined && dbl !== null)}</span>`);
    });
    raw = raw.replace(/\\\$/g, '$');
    let s = esc(raw);
    // images
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
      const u = safeUrl(url, { allowDataImage: true });
      return u ? `<img alt="${esc(alt)}" src="${esc(u)}" loading="lazy">` : esc(alt);
    });
    // links
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, url) => {
      const u = safeUrl(url);
      return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
    });
    // bare Pond Share paths (/share/…) become links too
    s = s.replace(/(^|[\s(])(\/share\/[^\s<)]*[^\s<).,;:!?])/g, (_, pre, u) => `${pre}<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
    // bare web addresses (https://…, www.…) become links — outside existing links, code and tags
    s = autolink(s);
    // bold / italic / strikethrough
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    if (keep.length) s = s.replace(/\u0010(\d+)\u0011/g, (_, n) => keep[Number(n)] ?? '');
    return s;
  }

  function renderTable(lines) {
    const rows = lines.map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    const header = rows[0];
    const body = rows.slice(2); // skip separator row
    let html = '<table><thead><tr>' + header.map((c) => `<th>${inline(c)}</th>`).join('') + '</tr></thead><tbody>';
    for (const r of body) html += '<tr>' + r.map((c) => `<td>${inline(c)}</td>`).join('') + '</tr>';
    return html + '</tbody></table>';
  }

  // A link to a Pond-served file, alone on its own line, is shown in place:
  //   /share/report.html   ![Sales](/share/sales.html)   [Q3 deck](/artifacts/abc)   /html/h1a2b3c4d   /share/chart.png
  // Pages → live (sandboxed) preview, images → image, audio/video → player, anything else → file card.
  const POND_PATH = /^\/(?:share\/[^\s()<>"]+|artifacts\/[A-Za-z0-9_-]+|html\/h[0-9a-f]{8}|files\/[A-Za-z0-9_-]+\/[^\s()<>"\/]+)$/;
  const EMBED_LINE = /^\s*(?:!?\[([^\]]*)\]\(([^)\s]+)\)|<?([^\s<>]+?)>?)\s*$/;
  function embedFor(line) {
    const mm = line.match(EMBED_LINE);
    if (!mm) return null;
    const url = mm[2] || mm[3];
    if (!url || !POND_PATH.test(url)) return null;
    let name = url.split('/').pop();
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    const title = (mm[1] || '').trim() || name;
    const ext = (/\.([a-z0-9]+)$/i.exec(url.split('?')[0]) || [])[1]?.toLowerCase() || '';
    const u = esc(url);
    const app = appUrl(url);
    const open = `${pinArtifactBtn(url, title)}${copyLinkBtn(app || url)}<a class="artifact-btn" href="${esc(app || url)}" target="_blank" rel="noopener" title="${app ? 'Open in your browser — install it from there to get it as an app' : 'Open full page'}">Open ↗</a>`;
    if (/^(png|jpe?g|gif|webp|svg|avif)$/.test(ext)) {
      return `<figure class="embed-img"><a href="${u}" target="_blank" rel="noopener"><img src="${u}" alt="${esc(title)}" loading="lazy"></a>${mm[1] ? `<figcaption>${esc(title)}</figcaption>` : ''}</figure>`;
    }
    if (/^(mp4|webm|mov)$/.test(ext)) return `<video class="embed-media" src="${u}" controls preload="metadata" playsinline></video>`;
    if (/^(mp3|wav|m4a|ogg)$/.test(ext)) return `<audio class="embed-media" src="${u}" controls preload="metadata"></audio>`;
    const isPage = /^(html?)$/.test(ext) || /^\/(artifacts|html)\//.test(url);
    if (isPage) {
      const theme = (typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme')) || 'light';
      const src = `${url}${url.includes('?') ? '&' : '?'}embed=1&theme=${theme}`;
      return `<div class="artifact artifact-embed"><div class="artifact-bar"><span class="artifact-title">${esc(title)}</span><span class="artifact-actions">${open}</span></div><iframe sandbox="allow-scripts allow-forms allow-popups" loading="lazy" src="${esc(src)}"></iframe></div>`;
    }
    const kind = ext ? ext.toUpperCase() : 'FILE';
    return `<div class="embed-file-wrap"><a class="embed-file" href="${u}" target="_blank" rel="noopener"><span class="embed-file-kind">${esc(kind)}</span><span class="embed-file-name">${esc(title)}</span><span class="embed-file-open">Open ↗</span></a>${copyLinkBtn(url)}</div>`;
  }

  // opts.streaming: a reply still arriving — pages / 3D / embeds are shown as plain code or links until it's done,
  // so live iframes aren't rebuilt on every token.

  // ```chart blocks: a small JSON spec drawn in the app's own style, as part of the message (no iframe, no script).
  //   {"type":"line"|"bar","title":"…","labels":[…],"series":[{"name":"…","values":[…]}],"unit":"$"}   (or "values":[…] for one series)
  //   {"type":"spark","title":"…","values":[…],"unit":"$"}      a small trend line with the latest value
  //   {"type":"stat","items":[{"label":"…","value":"…","delta":"…"}]}   big-number tiles
  // Returns null when the JSON is not usable (the caller shows it as code); while streaming, a quiet placeholder.
  function chartHtml(code, streaming) {
    let d;
    try { d = JSON.parse(code); } catch { return streaming ? '<div class="pond-chart pc-pending">…</div>' : null; }
    if (!d || typeof d !== 'object') return null;
    const type = String(d.type || 'line').toLowerCase();
    const unit = String(d.unit || '').slice(0, 6);
    const pre = /^[$€£¥₩]/.test(unit);
    const nf = (v, compact) => {
      const a = Math.abs(v);
      const t = compact && a >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : compact && a >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : v.toLocaleString(undefined, { maximumFractionDigits: a < 10 ? 2 : a < 1000 ? 1 : 0 });
      return pre ? `${unit}${t}` : `${t}${unit}`;
    };
    const nums = (arr) => (Array.isArray(arr) ? arr.slice(0, 400).map((v) => (v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))) : []);
    const title = d.title ? `<div class="pc-title">${esc(String(d.title).slice(0, 120))}</div>` : '';

    if (type === 'stat') {
      const items = (Array.isArray(d.items) ? d.items : []).slice(0, 6).filter((x) => x && x.value !== undefined);
      if (!items.length) return null;
      return `<div class="pond-chart pc-stats">${items.map((x) => {
        const delta = x.delta === undefined || x.delta === '' ? '' : String(x.delta).slice(0, 24);
        return `<div class="pc-stat"><span class="pc-l">${esc(String(x.label || '').slice(0, 40))}</span><b>${esc(String(x.value).slice(0, 24))}</b>${delta ? `<i class="${/^\s*[-−▼↓]/.test(delta) ? 'down' : 'up'}">${esc(delta)}</i>` : ''}</div>`;
      }).join('')}</div>`;
    }

    let series = Array.isArray(d.series) && d.series.length
      ? d.series.slice(0, 4).map((x, i) => ({ name: String(x?.name || `Series ${i + 1}`).slice(0, 40), values: nums(x?.values) }))
      : [{ name: '', values: nums(d.values) }];
    series = series.filter((x) => x.values.some((v) => v !== null));
    if (!series.length) return null;
    const all = series.flatMap((x) => x.values).filter((v) => v !== null);
    const n = Math.max(...series.map((x) => x.values.length));
    const labels = Array.isArray(d.labels) ? d.labels.map((x) => String(x ?? '').slice(0, 24)) : [];
    const COLORS = ['var(--accent)', 'var(--text-soft)', 'var(--muted)', 'var(--warn)'];
    const DASH = ['', '6 4', '2 4', '8 3 2 3'];

    if (type === 'spark') {
      const v = series[0].values.filter((x) => x !== null);
      const lo = Math.min(...v), hi = Math.max(...v), W = 120, H = 32;
      const pts = v.map((y, i) => [2 + (i * (W - 6)) / Math.max(1, v.length - 1), 4 + (H - 8) * (hi === lo ? 0.5 : 1 - (y - lo) / (hi - lo))]);
      const last = pts[pts.length - 1];
      return `<div class="pond-chart pc-spark">${d.title ? `<span class="pc-l">${esc(String(d.title).slice(0, 60))}</span>` : ''}<svg role="img" aria-label="${esc(String(d.title || 'Trend'))}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"><polyline points="${pts.map((p) => p.map((q) => q.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.6" fill="var(--accent)"/></svg><b>${esc(d.value !== undefined ? String(d.value).slice(0, 24) : nf(v[v.length - 1]))}</b></div>`;
    }

    const bar = type === 'bar';
    const labelW = Math.max(0, ...labels.slice(0, n).map((t) => [...t].reduce((w, c) => w + (c.charCodeAt(0) > 0x2e7f ? 11 : 6.2), 0)));
    // Bars with names too long to sit under them: lie the bars down, names on the left, values at the ends.
    if (bar && series.length === 1 && labelW > (640 - 60) / Math.max(1, n) - 6) {
      const vals = series[0].values.slice(0, 40), rows = vals.length, RH = 24, LW = Math.min(220, Math.ceil(labelW) + 8), VW = 64, W2 = 640;
      const top = Math.max(0, ...vals.filter((v) => v !== null)), bot = Math.min(0, ...vals.filter((v) => v !== null)), span = top - bot || 1;
      const x0 = LW + 8 + ((0 - bot) / span) * (W2 - LW - 8 - VW);
      const out = vals.map((v, i) => {
        const cy = i * RH + RH / 2;
        const name = labels[i] || '';
        const len = v === null ? 0 : (Math.abs(v) / span) * (W2 - LW - 8 - VW);
        const bx = v !== null && v < 0 ? x0 - len : x0;
        return `<text x="${LW}" y="${cy + 4}" text-anchor="end">${esc(name)}</text>` + (v === null ? '' : `<rect x="${bx.toFixed(1)}" y="${cy - 7}" width="${Math.max(1, len).toFixed(1)}" height="14" rx="1.5" fill="var(--accent)"/><text class="pc-v" x="${(bx + Math.max(1, len) + 6).toFixed(1)}" y="${cy + 4}">${esc(nf(v))}</text>`);
      });
      return `<div class="pond-chart">${title}<svg role="img" aria-label="${esc(String(d.title || 'Chart'))}" viewBox="0 0 ${W2} ${rows * RH}" preserveAspectRatio="xMidYMid meet">${out.join('')}</svg></div>`;
    }
    const W = 640, H = 240, L = 48, R = 12, T = 10, B = 26, pw = W - L - R, ph = H - T - B;
    let lo = Math.min(...all), hi = Math.max(...all);
    if (bar || d.zero === true || lo === hi) lo = Math.min(0, lo);
    if (hi === lo) hi = lo + 1;
    const raw = (hi - lo) / 4, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 5, 10].map((k) => k * mag).find((k) => k >= raw) || raw;
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const y = (v) => T + ph * (1 - (v - lo) / (hi - lo));
    const g = [];
    for (let v = lo, k = 0; v <= hi + step / 2 && k < 12; v += step, k++) {
      g.push(`<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--border)" stroke-width="1"/><text x="${L - 6}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(nf(+v.toFixed(6), true))}</text>`);
    }
    const band = pw / Math.max(1, n), xl = (i) => (bar ? L + band * (i + 0.5) : L + (n > 1 ? (pw * i) / (n - 1) : pw / 2));
    const every = Math.max(1, Math.ceil(n / 8), Math.ceil((labelW + 10) / (pw / Math.max(1, bar ? n : n - 1)))); // never let names run into each other
    for (let i = 0; i < n; i++) {
      if (labels[i] && i % every === 0) {
        g.push(`<text x="${xl(i).toFixed(1)}" y="${H - 8}" text-anchor="${!bar && i === 0 ? 'start' : !bar && i === n - 1 ? 'end' : 'middle'}">${esc(labels[i])}</text>`);
      }
    }
    series.forEach((sr, si) => {
      if (bar) {
        const bw = Math.min(46, (band * 0.72) / series.length);
        sr.values.forEach((v, i) => {
          if (v === null) return;
          const x = xl(i) - (bw * series.length) / 2 + bw * si, y0 = y(Math.max(lo, 0)), y1 = y(v);
          g.push(`<rect x="${(x + 1).toFixed(1)}" y="${Math.min(y0, y1).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${Math.max(1, Math.abs(y1 - y0)).toFixed(1)}" rx="1.5" fill="${COLORS[si]}"${si ? ' opacity=".8"' : ''}><title>${esc(`${labels[i] || ''} ${sr.name} ${nf(v)}`.trim())}</title></rect>`);
        });
      } else {
        const runs = []; let cur = [];
        sr.values.forEach((v, i) => { if (v === null) { if (cur.length) runs.push(cur); cur = []; } else cur.push(`${xl(i).toFixed(1)},${y(v).toFixed(1)}`); });
        if (cur.length) runs.push(cur);
        for (const r of runs) g.push(`<polyline points="${r.join(' ')}" fill="none" stroke="${COLORS[si]}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"${DASH[si] ? ` stroke-dasharray="${DASH[si]}"` : ''}/>`);
        const li = sr.values.length - 1 - [...sr.values].reverse().findIndex((v) => v !== null);
        if (sr.values[li] !== null && sr.values[li] !== undefined) g.push(`<circle cx="${xl(li).toFixed(1)}" cy="${y(sr.values[li]).toFixed(1)}" r="3" fill="${COLORS[si]}"><title>${esc(`${labels[li] || ''} ${sr.name} ${nf(sr.values[li])}`.trim())}</title></circle>`);
      }
    });
    const legend = series.length > 1 ? `<div class="pc-legend">${series.map((sr, si) => `<span><i style="background:${COLORS[si]}"></i>${esc(sr.name)}</span>`).join('')}</div>` : '';
    return `<div class="pond-chart">${title}${legend}<svg role="img" aria-label="${esc(String(d.title || 'Chart'))}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${g.join('')}</svg></div>`;
  }

  // A chart with its buttons ("actions": [{"label", "prompt"}], up to 4). data-chart is the block's place among the
  // message's ```chart blocks: the server finds the chart by it (lib/chart-actions.js). Buttons wait until the
  // reply is saved (off while streaming).
  function chartBlock(code, streaming, n) {
    const html = chartHtml(code, streaming);
    if (!html) return null;
    let acts = [];
    try { const d = JSON.parse(code); acts = Array.isArray(d?.actions) ? d.actions.slice(0, 4) : []; } catch { /* still arriving */ }
    const buttons = acts.map((a, k) => (a && a.label ? `<button type="button" class="pc-act" data-act="${k}"${streaming ? ' disabled' : ''}>${esc(String(a.label).slice(0, 40))}</button>` : '')).join('');
    return html.replace('<div class="pond-chart', `<div data-chart="${n}" class="pond-chart`) + (buttons ? `<div class="pc-actions" data-chart="${n}">${buttons}</div>` : '');
  }

  function renderMarkdown(src, opts = {}) {
    const streaming = Boolean(opts.streaming);
    let chartN = 0; // ```chart blocks so far: a chart's number in the message
    const views = opts.chartViews || null; // charts redrawn by their buttons: { n: json }
    const lines = String(src).split('\n');
    const out = [];
    let i = 0;
    let para = [];
    const flushPara = () => {
      if (para.length) {
        out.push('<p>' + inline(para.join(' ')) + '</p>');
        para = [];
      }
    };

    while (i < lines.length) {
      const line = lines[i];

      // fenced code block
      const fence = line.match(/^```(\w*)\s*$/);
      if (fence) {
        flushPara();
        const lang = (fence[1] || '').toLowerCase();
        const buf = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++; // skip closing fence
        const code = buf.join('\n');
        if (streaming && /^(threejs|three|html)$/.test(lang)) {
          out.push(`<pre class="streaming-artifact"><code class="lang-${esc(lang)}">${esc(code)}</code></pre>`);
        } else if (lang === 'threejs' || lang === 'three') {
          const hid = htmlId(code);
          const hm = code.match(/^\s*\/\/\s*height:\s*(\d{2,4})/);
          const h = Math.max(200, Math.min(900, hm ? Number(hm[1]) : 380));
          out.push(`<div class="artifact artifact-3d"><div class="artifact-bar"><span>3D · three.js · <span class="artifact-id">${hid}</span></span><span class="artifact-actions">${pinArtifactBtn(`/html/${hid}`, threeTitle(code))}${copyLinkBtn(`/html/${hid}`)}<a class="artifact-btn" href="/html/${hid}" target="_blank" rel="noopener" title="Open full page">Open ↗</a><button type="button" class="artifact-btn" data-act="expand" title="Expand">⤢</button><button type="button" class="artifact-btn" data-act="code" title="Show code">&lt;/&gt;</button></span></div><iframe sandbox="allow-scripts" loading="lazy" style="height:${h}px" srcdoc="${esc(threeSrcdoc(code))}"></iframe><pre class="artifact-code" hidden><code class="lang-js">${esc(code)}</code></pre></div>`);
        } else if (lang === 'html') {
          const hid = htmlId(code);
          const hm = code.match(/^\s*<!--\s*height:\s*(\d{2,4})\s*-->/i);
          const hstyle = hm ? ` style="height:${Math.max(200, Math.min(1400, Number(hm[1])))}px"` : '';
          out.push(`<div class="artifact"><div class="artifact-bar"><span>html · <span class="artifact-id" title="Auto-saved id — ask Pond to reuse or edit it">${hid}</span></span><span class="artifact-actions">${pinArtifactBtn(`/html/${hid}`, htmlTitle(code))}${copyLinkBtn(`/html/${hid}`)}<a class="artifact-btn" href="/html/${hid}" target="_blank" rel="noopener" title="Open full page">Open ↗</a></span></div><iframe sandbox="allow-scripts" loading="lazy"${hstyle} srcdoc="${esc(withPrelude(code))}"></iframe></div>`);
        } else if (lang === 'chart') {
          const n = chartN++;
          const spec = views && typeof views[n] === 'string' ? views[n] : code;
          out.push(chartBlock(spec, streaming, n) || `<pre><code class="lang-json">${esc(code)}</code></pre>`);
        } else {
          out.push(`<pre><code class="lang-${esc(lang)}">${esc(code)}</code></pre>`);
        }
        continue;
      }

      // display math: $$ … $$ or \[ … \] (on their own lines, or on one line)
      const mOpen = line.match(/^\s*(\$\$|\\\[)(.*)$/);
      if (mOpen) {
        const close = mOpen[1] === '$$' ? '$$' : '\\]';
        const first = mOpen[2];
        const buf = [];
        let closed = false;
        const endAt = (str) => { const k = str.indexOf(close); return k; };
        if (endAt(first) !== -1) { buf.push(first.slice(0, endAt(first))); closed = true; i++; }
        else {
          if (first.trim()) buf.push(first);
          let j = i + 1;
          while (j < lines.length && endAt(lines[j]) === -1) { buf.push(lines[j]); j++; }
          if (j < lines.length) { buf.push(lines[j].slice(0, endAt(lines[j]))); closed = true; i = j + 1; }
        }
        if (closed && buf.join('').trim()) {
          flushPara();
          out.push(`<div class="math-display">${mathHtml(buf.join('\n').trim(), true)}</div>`);
          continue;
        }
        if (!closed && streaming) { flushPara(); out.push(`<div class="math-display math-streaming">${esc(lines.slice(i).join('\n'))}</div>`); break; }
        // not closed: plain text
      }

      // blank line
      if (/^\s*$/.test(line)) { flushPara(); i++; continue; }

      // heading
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) { flushPara(); const level = h[1].length; out.push(`<h${level}>${inline(h[2])}</h${level}>`); i++; continue; }

      // horizontal rule
      if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushPara(); out.push('<hr>'); i++; continue; }

      // blockquote
      if (/^>\s?/.test(line)) {
        flushPara();
        const buf = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; }
        out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
        continue;
      }

      // table: header | sep | rows
      if (line.includes('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        flushPara();
        const tbl = [line];
        i++;
        while (i < lines.length && lines[i].includes('|')) { tbl.push(lines[i]); i++; }
        out.push(renderTable(tbl));
        continue;
      }

      // unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        flushPara();
        out.push('<ul>');
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { out.push(`<li>${inline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`); i++; }
        out.push('</ul>');
        continue;
      }

      // ordered list
      if (/^\s*\d+[.)]\s+/.test(line)) {
        flushPara();
        out.push('<ol>');
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { out.push(`<li>${inline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`); i++; }
        out.push('</ol>');
        continue;
      }

      // a Pond file link alone on its line → embedded preview
      const embed = streaming ? null : embedFor(line);
      if (embed) { flushPara(); out.push(embed); i++; continue; }

      para.push(line);
      i++;
    }
    flushPara();
    return out.join('\n');
  }

  window.renderMarkdown = renderMarkdown;
  window.pondThreeSrcdoc = threeSrcdoc;
  window.pondLinkify = (text) => autolink(esc(text)); // plain text (an email body) with clickable links // /html/<id> of a saved 3D scene builds its page with this
})();
