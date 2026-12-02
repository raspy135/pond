// Web search (Tavily, SearXNG, DeepSeek native, keyless Bing → DuckDuckGo), readable web fetch, RSS/Atom parser, and HTTP client.
import { CONFIG } from './config.js';

export const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

export function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

export const stripTags = (s) =>
  decodeEntities(
    String(s)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();

// Tavily search API (https://docs.tavily.com) — 1 credit per basic search.
async function webSearchTavily(query, maxResults) {
  const resp = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${CONFIG.search.tavilyApiKey}` },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: CONFIG.search.tavilyDepth || 'basic', include_answer: false }),
    signal: AbortSignal.timeout(25_000),
  });
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => '')).slice(0, 200);
    throw new Error(`Tavily search failed (HTTP ${resp.status})${resp.status === 401 ? ': check the API key' : resp.status === 432 || resp.status === 433 ? ': plan / credit limit reached' : ''} ${detail}`.trim());
  }
  const data = await resp.json();
  return (data.results || []).slice(0, maxResults).map((r) => ({
    url: r.url,
    title: r.title,
    snippet: String(r.content || '').replace(/\s+/g, ' ').slice(0, 500),
    ...(r.published_date ? { published: r.published_date } : {}),
  }));
}

// auto: Tavily (key) → SearXNG (your own instance) → DeepSeek (key) → keyless (DuckDuckGo, then Bing; Google News first for news).
export function activeSearchBackend() {
  const b = CONFIG.search.backend;
  if (b !== 'auto') return b;
  if (CONFIG.search.tavilyApiKey) return 'tavily';
  if (CONFIG.search.searxngUrl) return 'searxng';
  if (CONFIG.search.deepseekApiKey) return 'deepseek';
  return 'duckduckgo';
}

const isJa = () => CONFIG.language === 'ja';

async function webSearchDeepSeek(query, maxResults) {
  const { deepseekApiKey, deepseekBaseUrl, deepseekModel } = CONFIG.search;
  const resp = await fetch(`${deepseekBaseUrl}/messages`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'x-api-key': deepseekApiKey,
      authorization: `Bearer ${deepseekApiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      'user-agent': 'pond/0.2.0',
    },
    body: JSON.stringify({
      model: deepseekModel,
      max_tokens: 4096,
      messages: [{ role: 'user', content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }] }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
      thinking: { type: 'disabled' },
    }),
  });
  if (!resp.ok) {
    const detail = (await resp.text().catch(() => '')).slice(0, 300);
    throw new Error(`DeepSeek search failed (HTTP ${resp.status}): ${detail}`);
  }
  const data = await resp.json();
  const blocks = data.content || [];
  const snippets = new Map();
  for (const b of blocks) {
    if (b.type !== 'text') continue;
    for (const c of b.citations ?? []) {
      if (c.url && c.cited_text && !snippets.has(c.url)) snippets.set(c.url, c.cited_text);
    }
  }
  const seen = new Set();
  const sources = [];
  for (const b of blocks) {
    if (b.type !== 'web_search_tool_result') continue;
    for (const item of b.content ?? []) {
      if (item.type !== 'web_search_result' || !item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      sources.push({ url: item.url, title: item.title, snippet: snippets.get(item.url), publishedAt: item.page_age });
      if (sources.length >= maxResults) return sources;
    }
  }
  if (!sources.length) throw new Error('DeepSeek returned no web_search_tool_result blocks');
  return sources;
}

async function webSearchBing(query, maxResults) {
  const lang = isJa() ? 'setlang=ja&cc=JP' : 'setlang=en';
  const resp = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&${lang}`, {
    headers: { 'User-Agent': WEB_UA, 'Accept-Language': isJa() ? 'ja-JP,ja;q=0.9,en;q=0.6' : 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`Bing search failed (HTTP ${resp.status})`);
  const html = await resp.text();
  const blocks = html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) || [];
  const out = [];
  for (const b of blocks) {
    const a = b.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    let url = decodeEntities(a[1]);
    try {
      const u = new URL(url);
      const enc = u.searchParams.get('u');
      if (enc && enc.startsWith('a1')) {
        const decoded = Buffer.from(enc.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
        if (/^https?:\/\//.test(decoded)) url = decoded;
      }
    } catch { /* keep original */ }
    out.push({ url, title: stripTags(a[2]), snippet: p ? stripTags(p[1]) : undefined });
    if (out.length >= maxResults) break;
  }
  return out;
}

// DuckDuckGo's HTML page — the second keyless backend.
async function webSearchDuckDuckGo(query, maxResults) {
  const region = isJa() ? 'jp-jp' : 'wt-wt';
  const resp = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=${region}`, {
    headers: { 'User-Agent': WEB_UA, 'Accept-Language': isJa() ? 'ja-JP,ja;q=0.9,en;q=0.6' : 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`DuckDuckGo search failed (HTTP ${resp.status})`);
  const html = await resp.text();
  const out = [];
  const titles = [...html.matchAll(/<a\b[^>]*class="[^"]*\bresult__a\b[^"]*"[^>]*>([\s\S]*?)<\/a>/g)];
  for (let i = 0; i < titles.length && out.length < maxResults; i++) {
    const tag = titles[i][0];
    const href = (tag.match(/href="([^"]+)"/) || [])[1];
    if (!href || /\/y\.js|ad_domain|ad_provider/.test(href)) continue; // ads
    let url = decodeEntities(href);
    try {
      const u = new URL(url.startsWith('//') ? `https:${url}` : url, 'https://duckduckgo.com');
      url = u.searchParams.get('uddg') || u.href;
    } catch { continue; }
    if (!/^https?:\/\//.test(url)) continue;
    const segment = html.slice(titles[i].index, titles[i + 1]?.index ?? titles[i].index + 4000);
    const sn = segment.match(/class="[^"]*\bresult__snippet\b[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/);
    out.push({ url, title: stripTags(titles[i][1]), snippet: sn ? stripTags(sn[1]) : undefined });
  }
  if (!out.length && /anomaly|captcha|challenge/i.test(html)) throw new Error('DuckDuckGo asked for a bot check');
  return out;
}

// Your own SearXNG instance (SEARXNG_URL). Its JSON output must be on: search.formats [html, json] in settings.yml.
async function webSearchSearxng(query, maxResults) {
  const base = CONFIG.search.searxngUrl;
  if (!base) throw new Error('SearXNG is selected but SEARXNG_URL is not set');
  const resp = await fetch(`${base}/search?q=${encodeURIComponent(query)}&format=json&language=${isJa() ? 'ja' : 'en'}`, {
    headers: { 'User-Agent': WEB_UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (resp.status === 403) throw new Error('SearXNG refused JSON — add json to search.formats in its settings.yml');
  if (!resp.ok) throw new Error(`SearXNG search failed (HTTP ${resp.status})`);
  const data = await resp.json();
  return (Array.isArray(data.results) ? data.results : []).filter((x) => x && x.url).slice(0, maxResults).map((x) => ({
    url: x.url,
    title: String(x.title || ''),
    snippet: String(x.content || '').replace(/\s+/g, ' ').slice(0, 500) || undefined,
    ...(x.publishedDate ? { published: x.publishedDate } : {}),
  }));
}

// Google News RSS search — keyless and reliable for "news / headlines / latest" questions.
async function webSearchGoogleNews(query, maxResults) {
  const loc = isJa() ? 'hl=ja&gl=JP&ceid=JP:ja' : 'hl=en-US&gl=US&ceid=US:en';
  const resp = await fetch(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&${loc}`, {
    headers: { 'User-Agent': WEB_UA },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`Google News failed (HTTP ${resp.status})`);
  return parseFeed(await resp.text()).slice(0, maxResults).map((it) => ({
    url: it.link,
    title: it.title,
    snippet: it.pubDate ? `${it.pubDate}` : undefined,
    ...(it.pubDate ? { published: it.pubDate } : {}),
  }));
}

const BACKENDS = { tavily: webSearchTavily, deepseek: webSearchDeepSeek, searxng: webSearchSearxng, bing: webSearchBing, duckduckgo: webSearchDuckDuckGo, news: webSearchGoogleNews };
const KEYLESS = ['bing', 'duckduckgo'];
const NEWS_INTENT = /\b(news|headlines?|breaking|latest)\b|ニュース|速報|最新/i;
const STOP = new Set(['the', 'and', 'for', 'with', 'what', 'how', 'who', 'are', 'was', 'from', 'this', 'that', 'about', 'into', 'your', 'you', 'can', 'does', 'today', 'latest', 'best']);

// Scraped engines sometimes answer bots with results for one word of the query ("top news today" → Top Hat).
// A result counts when it mentions enough of the query's words; CJK queries use 2-character pieces.
export function looksRelevant(query, results) {
  if (!results.length) return false;
  const q = String(query).toLowerCase();
  const words = (q.match(/[a-z0-9][a-z0-9.+#-]{2,}/g) || []).filter((w) => !STOP.has(w));
  const cjk = (q.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) || []).flatMap((run) => (run.length < 2 ? [run] : [...run].slice(0, -1).map((_, i) => run.slice(i, i + 2))));
  const tokens = [...new Set([...words, ...cjk])];
  if (tokens.length < 2) return true; // too short to judge
  const need = tokens.length >= 3 ? 2 : 1;
  const hits = results.filter((x) => {
    const text = `${x.title || ''} ${x.snippet || ''} ${x.url || ''}`.toLowerCase();
    return tokens.filter((t) => text.includes(t)).length >= need;
  }).length;
  return hits >= Math.max(1, Math.ceil(results.length * 0.3));
}

// Keyless search: DuckDuckGo then Bing (or the other way round), Google News first for news questions.
// An engine whose results look off-topic is skipped; if every engine is off-topic, the first answer is returned with a note.
async function keylessSearch(query, max, first = 'duckduckgo') {
  const order = [...(NEWS_INTENT.test(query) ? ['news'] : []), ...(first === 'bing' ? ['bing', 'duckduckgo'] : ['duckduckgo', 'bing'])];
  const problems = [];
  let offTopic = null;
  for (const name of order) {
    try {
      const results = await BACKENDS[name](query, max);
      if (!results.length) { problems.push(`${name}: no results`); continue; }
      if (name !== 'news' && !looksRelevant(query, results)) {
        problems.push(`${name}: results off-topic`);
        offTopic ||= { backend: name, results };
        continue;
      }
      return { backend: name, results, ...(problems.length ? { fallbackFrom: order[0], note: problems.join('; ').slice(0, 200) } : {}) };
    } catch (err) {
      problems.push(`${name}: ${String(err?.message || err)}`);
    }
  }
  if (offTopic) return { ...offTopic, note: `Results may be off-topic (${problems.join('; ').slice(0, 160)}). Try different words, or fetch a known site directly.` };
  throw new Error(`Web search failed (${problems.join('; ').slice(0, 300)}). Try again later, or open the page with the browser tool.`);
}

export async function webSearch(query, maxResults = 6) {
  const max = Math.max(1, Math.min(10, Number(maxResults) || 6));
  const backend = activeSearchBackend();
  if (KEYLESS.includes(backend) || !BACKENDS[backend]) return keylessSearch(query, max, backend);
  try {
    if (backend === 'tavily' && !CONFIG.search.tavilyApiKey) throw new Error('Tavily is selected but no API key is set');
    return { backend, results: await BACKENDS[backend](query, max) };
  } catch (err) {
    // Keyed / self-hosted backend failed (bad key, out of credits, outage) — fall back to keyless search so the agent can continue.
    const k = await keylessSearch(query, max);
    return { ...k, fallbackFrom: backend, note: String(err?.message || err).slice(0, 200) };
  }
}

export async function webFetch(url, maxChars = 8000) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
  const resp = await fetch(parsed, {
    headers: { 'User-Agent': WEB_UA },
    redirect: 'follow',
    signal: AbortSignal.timeout(18_000),
  });
  if (!resp.ok) throw new Error(`Fetch failed (HTTP ${resp.status})`);
  const contentType = resp.headers.get('content-type') || '';
  const raw = await resp.text();
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]) : undefined;
  const text = contentType.includes('json') || contentType.includes('text/plain') ? raw.trim() : stripTags(raw);
  return {
    url: resp.url || parsed.href,
    status: resp.status,
    contentType,
    ...(title ? { title } : {}),
    text: text.slice(0, maxChars),
    truncated: text.length > maxChars,
  };
}

export function parseFeed(xml) {
  const items = [];
  const itemMatches = xml.match(/<(item|entry)\b[\s\S]*?<\/\1>/gi) || [];
  const pick = (block, tag) => {
    const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (!m) return '';
    return m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim();
  };
  for (const block of itemMatches.slice(0, 25)) {
    const title = stripTags(pick(block, 'title'));
    let link = stripTags(pick(block, 'link'));
    if (!link) {
      const href = block.match(/<link[^>]+href=["']([^"']+)["']/i);
      if (href) link = decodeEntities(href[1]);
    }
    const id = stripTags(pick(block, 'guid') || pick(block, 'id') || link || title);
    const pubDate = stripTags(pick(block, 'pubDate') || pick(block, 'published') || pick(block, 'updated'));
    const summary = stripTags(pick(block, 'description') || pick(block, 'summary') || pick(block, 'content')).slice(0, 350);
    if (title || link) items.push({ id, title, link, pubDate, summary });
  }
  return items;
}

export async function httpRequest({ url, method = 'GET', headers = {}, body = null, timeoutMs = 15_000 }) {
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http(s) URLs are supported');
  const m = String(method || 'GET').toUpperCase();
  const reqHeaders = { 'User-Agent': 'Pond-Agent/0.2', ...headers };
  let payload;
  if (body !== null && body !== undefined && m !== 'GET' && m !== 'HEAD') {
    if (typeof body === 'object') {
      payload = JSON.stringify(body);
      if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        reqHeaders['Content-Type'] = 'application/json';
      }
    } else {
      payload = String(body);
    }
  }
  const resp = await fetch(parsed, {
    method: m,
    headers: reqHeaders,
    body: payload,
    signal: AbortSignal.timeout(Math.min(30_000, Number(timeoutMs) || 15_000)),
  });
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text */ }
  return {
    ok: resp.ok,
    status: resp.status,
    url: resp.url,
    contentType: resp.headers.get('content-type') || '',
    body: json ?? text.slice(0, 8000),
    truncated: !json && text.length > 8000,
  };
}
