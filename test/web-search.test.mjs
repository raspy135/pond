// Web search backends with a fake fetch: keyless fallback (Bing → DuckDuckGo), DuckDuckGo parsing, SearXNG, language.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

// Never touch the real data/ folder.
process.env.OPEN_DOTS_DATA_DIR ||= mkdtempSync(path.join(os.tmpdir(), 'pond-web-test-'));
const { CONFIG } = await import('../lib/config.js');
const { webSearch } = await import('../lib/web.js');

const DDG = `<div class="result results_links results_links_deep web-result ">
 <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">Example <b>One</b></a></h2>
 <a class="result__snippet" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">First <b>snippet</b> &amp; more</a></div>
<div class="result result--ad"><h2><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example">Ad</a></h2></div>
<div class="result"><h2 class="result__title"><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2F" class="result__a">Second</a></h2>
 <a class="result__snippet">Second snippet</a></div>`;

const calls = [];
let mode = 'bing-down';
globalThis.fetch = async (url) => {
  const u = String(url);
  calls.push(u);
  const res = (status, body, json) => ({ ok: status < 400, status, text: async () => body, json: async () => json });
  if (u.includes('bing.com')) return mode === 'bing-down' ? res(503, '') : res(200, '<html>no results</html>');
  if (u.includes('duckduckgo.com')) return res(200, DDG);
  if (u.startsWith('http://searx.local')) return res(200, '', { results: [{ url: 'https://s.example/1', title: 'S1', content: 'c1' }, { title: 'no url' }] });
  return res(404, '');
};

CONFIG.search.backend = 'auto'; CONFIG.search.tavilyApiKey = ''; CONFIG.search.deepseekApiKey = ''; CONFIG.search.searxngUrl = '';
CONFIG.language = 'ja';
let r = await webSearch('天気', 5);
assert.equal(r.backend, 'duckduckgo');
assert.equal(r.fallbackFrom, 'bing');
assert.deepEqual(r.results.map((x) => x.url), ['https://example.com/a?x=1', 'https://example.org/']);
assert.equal(r.results[0].title, 'Example One');
assert.equal(r.results[0].snippet, 'First snippet & more');
assert.ok(calls.some((c) => c.includes('bing.com') && c.includes('setlang=ja')), 'Bing asked in Japanese');
assert.ok(calls.some((c) => c.includes('kl=jp-jp')), 'DuckDuckGo region follows the language');
console.log('ok   Bing down → DuckDuckGo, parsed (ads skipped), Japanese results');

mode = 'bing-empty'; CONFIG.language = 'en';
r = await webSearch('weather', 5);
assert.equal(r.backend, 'duckduckgo');
assert.match(r.note, /bing: no results/);
console.log('ok   Bing with no results → DuckDuckGo');

CONFIG.search.searxngUrl = 'http://searx.local';
r = await webSearch('weather', 5);
assert.equal(r.backend, 'searxng');
assert.deepEqual(r.results, [{ url: 'https://s.example/1', title: 'S1', snippet: 'c1' }]);
console.log('ok   auto picks your SearXNG when SEARXNG_URL is set');

globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '', json: async () => ({}) });
CONFIG.search.searxngUrl = '';
await assert.rejects(() => webSearch('weather', 3), /Web search failed .*browser tool/);
console.log('ok   everything down → clear error that points to the browser');
console.log('web search tests passed');
