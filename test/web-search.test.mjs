// Web search backends with a fake fetch: keyless order (DuckDuckGo → Bing, Google News for news), off-topic
// detection, DuckDuckGo parsing, SearXNG, language.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

// Never touch the real data/ folder.
process.env.OPEN_DOTS_DATA_DIR ||= mkdtempSync(path.join(os.tmpdir(), 'pond-web-test-'));
const { CONFIG } = await import('../lib/config.js');
const { webSearch, looksRelevant } = await import('../lib/web.js');

const DDG = `<div class="result results_links results_links_deep web-result ">
 <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">Pond local <b>agent</b> review</a></h2>
 <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">A proactive local <b>agent</b> &amp; more</a></div>
<div class="result result--ad"><h2><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Ad</a></h2></div>
<div class="result"><h2 class="result__title"><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F" class="result__a">Second local agent</a></h2>
 <a class="result__snippet">Pond agent snippet</a></div>`;
const BING_JUNK = `<li class="b_algo"><h2><a href="https://tophat.com/">Top Hat | Interactive Learning</a></h2><p>Top Hat LMS</p></li>
<li class="b_algo"><h2><a href="https://dictionary.cambridge.org/top">TOP | English meaning</a></h2><p>the highest place</p></li>`;
const NEWS = `<rss><channel><item><title>Big story - Example Times</title><link>https://news.google.com/rss/articles/abc</link><pubDate>Wed, 02 Dec 2026 15:00:00 GMT</pubDate></item></channel></rss>`;

const calls = [];
let mode = {};
globalThis.fetch = async (url) => {
  const u = String(url);
  calls.push(u);
  const res = (status, body, json) => ({ ok: status < 400, status, text: async () => body, json: async () => json });
  if (u.includes('news.google.com')) return res(200, NEWS);
  if (u.includes('bing.com')) return mode.bing === 'down' ? res(503, '') : res(200, mode.bing === 'junk' ? BING_JUNK : '<html></html>');
  if (u.includes('duckduckgo.com')) return mode.ddg === 'down' ? res(503, '') : res(200, DDG);
  if (u.startsWith('http://searx.local')) return res(200, '', { results: [{ url: 'https://s.example/1', title: 'S1', content: 'c1' }, { title: 'no url' }] });
  return res(404, '');
};
CONFIG.search.backend = 'auto'; CONFIG.search.tavilyApiKey = ''; CONFIG.search.deepseekApiKey = ''; CONFIG.search.searxngUrl = '';

CONFIG.language = 'ja';
let r = await webSearch('pond local agent', 5);
assert.equal(r.backend, 'duckduckgo');
assert.deepEqual(r.results.map((x) => x.url), ['https://example.com/a?x=1', 'https://example.org/']);
assert.equal(r.results[0].title, 'Pond local agent review');
assert.equal(r.results[0].snippet, 'A proactive local agent & more');
assert.ok(calls.some((c) => c.includes('kl=jp-jp')), 'DuckDuckGo region follows the language');
console.log('ok   keyless starts with DuckDuckGo: parsed, ads skipped, Japanese region');

CONFIG.language = 'en'; mode = { ddg: 'down', bing: 'junk' };
r = await webSearch('top news today December 2026', 5);
assert.equal(r.backend, 'news');
assert.equal(r.results[0].title, 'Big story - Example Times');
console.log('ok   news questions go to Google News first');

r = await webSearch('top rated espresso grinders 2026', 5);
assert.equal(r.backend, 'bing');
assert.match(r.note, /off-topic/);
assert.ok(!looksRelevant('top rated espresso grinders 2026', [{ title: 'Top Hat', snippet: 'LMS', url: 'https://tophat.com/' }]));
assert.ok(looksRelevant('ローカル エージェント', [{ title: 'ローカルで動くエージェント', url: 'https://x' }]));
console.log('ok   off-topic results are flagged (only answer left → returned with a note); CJK queries handled');

mode = { ddg: 'down', bing: 'down' };
await assert.rejects(() => webSearch('espresso grinder review', 3), /Web search failed .*browser tool/);
console.log('ok   everything down → clear error that points to the browser');

mode = {}; CONFIG.search.searxngUrl = 'http://searx.local';
r = await webSearch('weather', 5);
assert.equal(r.backend, 'searxng');
assert.deepEqual(r.results, [{ url: 'https://s.example/1', title: 'S1', snippet: 'c1' }]);
console.log('ok   auto picks your SearXNG when SEARXNG_URL is set');
console.log('web search tests passed');
