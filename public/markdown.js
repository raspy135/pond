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
    const open = `${copyLinkBtn(app || url)}<a class="artifact-btn" href="${esc(app || url)}" target="_blank" rel="noopener" title="${app ? 'Open in your browser — install it from there to get it as an app' : 'Open full page'}">Open ↗</a>`;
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
  function renderMarkdown(src, opts = {}) {
    const streaming = Boolean(opts.streaming);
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
          const hm = code.match(/^\s*\/\/\s*height:\s*(\d{2,4})/);
          const h = Math.max(200, Math.min(900, hm ? Number(hm[1]) : 380));
          out.push(`<div class="artifact artifact-3d"><div class="artifact-bar"><span>3D · three.js · <span class="artifact-id">${htmlId(code)}</span></span><span class="artifact-actions">${copyLinkBtn(`/html/${htmlId(code)}`)}<a class="artifact-btn" href="/html/${htmlId(code)}" target="_blank" rel="noopener" title="Open full page">Open ↗</a><button type="button" class="artifact-btn" data-act="expand" title="Expand">⤢</button><button type="button" class="artifact-btn" data-act="code" title="Show code">&lt;/&gt;</button></span></div><iframe sandbox="allow-scripts" loading="lazy" style="height:${h}px" srcdoc="${esc(threeSrcdoc(code))}"></iframe><pre class="artifact-code" hidden><code class="lang-js">${esc(code)}</code></pre></div>`);
        } else if (lang === 'html') {
          const hid = htmlId(code);
          const hm = code.match(/^\s*<!--\s*height:\s*(\d{2,4})\s*-->/i);
          const hstyle = hm ? ` style="height:${Math.max(200, Math.min(1400, Number(hm[1])))}px"` : '';
          out.push(`<div class="artifact"><div class="artifact-bar"><span>html · <span class="artifact-id" title="Auto-saved id — ask Pond to reuse or edit it">${hid}</span></span><span class="artifact-actions">${copyLinkBtn(`/html/${hid}`)}<a class="artifact-btn" href="/html/${hid}" target="_blank" rel="noopener" title="Open full page">Open ↗</a></span></div><iframe sandbox="allow-scripts" loading="lazy"${hstyle} srcdoc="${esc(withPrelude(code))}"></iframe></div>`);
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
