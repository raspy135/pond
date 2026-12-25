// End-to-end test suite for Pond v0.2 advanced personal AI agent server.
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { matchesCron, runDueJobs } from '../lib/scheduler.js';
import { CONFIG, isBackgroundSuspended } from '../lib/config.js';
import { runEmailMonitor, proactiveTick } from '../lib/proactive.js';
import { dreamTick } from '../lib/dream.js';
import { sideProjectTick } from '../lib/side-projects.js';
import { insightTick } from '../lib/insights.js';
import { rsiTick } from '../lib/rsi.js';
import { parseRawEmail, heuristicTriageEmail } from '../lib/email.js';
import { parseIcsText } from '../lib/calendar.js';
import { buildStaticSystemPrompt, sliceHistoryCacheFriendly, planTurnCompaction, estimateLlmMsgTokens } from '../lib/llm.js';
import { parseVerdict, continuationText } from '../lib/goals.js';

console.log('1) Running unit tests (cron, MIME email parser, iCal .ics, email triage)...');

// Cron tests
assert.equal(matchesCron('30 8 * * 1-5', new Date('2026-11-19T08:30:00')), true, 'Thursday 8:30 matches weekday cron');
assert.equal(matchesCron('30 8 * * 1-5', new Date('2026-11-21T08:30:00')), false, 'Saturday does not match 1-5');
assert.equal(matchesCron('*/15 * * * *', new Date('2026-11-19T12:45:00')), true, '*/15 matches :45');
assert.equal(matchesCron('*/15 * * * *', new Date('2026-11-19T12:46:00')), false, '*/15 rejects :46');
assert.equal(matchesCron('@daily', new Date('2026-11-19T09:00:00')), true, '@daily matches 9:00');

// MIME email parsing tests
const rawMime = [
  'From: =?UTF-8?B?QWxpY2UgU21pdGg=?= <alice@example.com>',
  'To: user@example.com',
  'Subject: =?UTF-8?Q?Flight_Confirmation_&_Gate_Update?=',
  'Date: Thu, 19 Nov 2026 10:00:00 +0000',
  'Content-Type: multipart/alternative; boundary="bnd123"',
  '',
  '--bnd123',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Hello! Your flight departs at 6:30 PM =E2=80=94 Gate B12.',
  '--bnd123',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Hello HTML</p>',
  '--bnd123--',
].join('\r\n');
const parsedMail = parseRawEmail(rawMime, { uid: 42, flags: [] });
assert.equal(parsedMail.from, 'Alice Smith <alice@example.com>');
assert.equal(parsedMail.subject, 'Flight Confirmation & Gate Update');
assert.ok(parsedMail.body.includes('Gate B12'), 'Decoded multipart text/plain');
assert.equal(parsedMail.unread, true);

// Heuristic email triage
const urgentTriage = heuristicTriageEmail({ from: 'airline@united.com', subject: 'Urgent flight gate change', snippet: 'Your flight was moved.' });
assert.equal(urgentTriage.important, true);
assert.equal(urgentTriage.urgency, 'critical');
const promoTriage = heuristicTriageEmail({ from: 'news@store.com', subject: 'Weekly newsletter sale', snippet: 'Unsubscribe anytime' });
assert.equal(promoTriage.important, false);

// iCalendar (.ics) parsing
const sampleIcs = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:ev-101@example.com',
  'DTSTART:20261120T190000Z',
  'DTEND:20261120T210000Z',
  'SUMMARY:Dinner at Nopa',
  'LOCATION:560 Divisadero St',
  'DESCRIPTION:Table for 2',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');
const icsEvents = parseIcsText(sampleIcs);
assert.equal(icsEvents.length, 1);
assert.equal(icsEvents[0].title, 'Dinner at Nopa');
assert.equal(icsEvents[0].location, '560 Divisadero St');

// KV / Prefix cache stability tests
const sys1 = buildStaticSystemPrompt();
const sys2 = buildStaticSystemPrompt();
assert.equal(sys1, sys2, 'Static system prompt must be 100% byte-identical');
assert.ok(!/Current local time:/i.test(sys1), 'Static system prompt must not contain volatile timestamps');

const longHist = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` }));
const w1 = sliceHistoryCacheFriendly(longHist);
const w2 = sliceHistoryCacheFriendly([...longHist, { role: 'user', content: 'msg-50' }]);
assert.equal(w1[0].content, w2[0].content, 'Chunked history window keeps prefix start stable across turns');

// Every earlier thinking block is sent back unchanged (no trimming: it broke the prompt prefix cache)
{
  const m = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  for (let i = 0; i < 12; i++) m.push({ role: 'assistant', content: null, reasoning_content: `think ${i}`, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'x', arguments: '{}' } }] }, { role: 'tool', tool_call_id: `c${i}`, content: 'ok' });
  assert.equal(estimateLlmMsgTokens(m[2]) > estimateLlmMsgTokens({ ...m[2], reasoning_content: undefined }), true, 'thinking counts toward the context size (compaction)');
}

// Background suspension guard tests
{
  const prev = CONFIG.proactive.suspended;
  try {
    CONFIG.proactive.suspended = true;
    assert.equal(isBackgroundSuspended(), true);
    const em = await runEmailMonitor({ sync: false });
    assert.equal(em?.skipped, true);
    assert.equal(em?.reason, 'suspended');
    const pt = await proactiveTick();
    assert.equal(pt?.spoke, false);
    assert.equal(pt?.reason, 'suspended');
    assert.equal(await runDueJobs(), undefined);
    assert.equal(await dreamTick(), null);
    const sp = await sideProjectTick();
    assert.equal(sp?.skipped, true);
    const ins = await insightTick();
    assert.equal(ins?.skipped, true);
    assert.equal(await rsiTick(), null);
  } finally {
    CONFIG.proactive.suspended = prev;
  }
}

console.log('   Unit tests passed!\n');

// ---------- 2) Spin up local Mock LLM + Pond Server for Live Integration Tests ----------
console.log('2) Running live integration tests (SSE notifications, Email AI triage, Calendar, Jobs, Sentinel, Webhooks, OpenAI API)...');

const capturedChatRequests = [];
// Compaction during a reply: which part of a running reply gets folded
{
  const big = 'x'.repeat(35_000); // ~10k tokens
  const round = (i, payload = 'ok') => [
    { role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 't', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: `c${i}`, content: payload },
  ];
  const sys = { role: 'system', content: 'sys' };
  // One turn, 6 rounds of ~10k tokens, 100k context → keep the latest ~25k (2 rounds), fold the first 4
  const convo = [sys, { role: 'user', content: 'go' }, ...[0, 1, 2, 3, 4, 5].flatMap((i) => round(i, big))];
  const plan = planTurnCompaction(convo, 1, { contextLength: 100_000 });
  assert.equal(plan.earlierTurns, 0);
  assert.equal(plan.foldedSteps, 8, 'four rounds (assistant + tool) folded');
  assert.equal(convo[plan.keepFrom].tool_calls[0].id, 'c4', 'kept part starts at a round, never at a tool result');
  // Earlier turns fold even when the running reply fits
  const withHistory = [sys, { role: 'user', content: 'old' }, { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'go' }, ...round(0)];
  const p2 = planTurnCompaction(withHistory, 3, { contextLength: 100_000 });
  assert.deepEqual([p2.earlierTurns, p2.foldedSteps, p2.keepFrom], [2, 0, 4]);
  // A single huge round is still kept (the latest round always stays); nothing else to fold → null
  assert.equal(planTurnCompaction([sys, { role: 'user', content: 'go' }, ...round(0, 'y'.repeat(500_000))], 1, { contextLength: 100_000 }), null);
  assert.equal(planTurnCompaction([sys, { role: 'user', content: 'go' }], 1, {}), null, 'no rounds yet');
}

// /goal judge verdicts and continuation text
{
  assert.deepEqual(parseVerdict({ verdict: 'DONE', reason: ' all  good ' }), { verdict: 'done', reason: 'all good' });
  assert.equal(parseVerdict({ verdict: 'maybe' }), null, 'unknown verdict');
  assert.equal(parseVerdict({ verdict: 'wait', wait_seconds: 99999 }).waitSeconds, 1800, 'wait capped at 30 min');
  assert.equal(parseVerdict({ verdict: 'wait', wait_seconds: 1 }).waitSeconds, 30, 'wait at least 30 s');
  const ct = continuationText({ objective: 'Ship it', subgoals: ['tests pass'], turns: 2, maxTurns: 20 }, { gate: { cmd: 'npm test', code: 1, tail: 'FAIL x' } });
  assert.ok(ct.startsWith('<goal_continue turn="2/20">') && ct.includes('1. tests pass') && ct.includes('`npm test` → exit 1') && ct.includes('FAIL x'));
  console.log('   ✓ /goal verdict parsing + continuation text OK');
}

const capturedAgentRequests = [];
const capturedJudgeRequests = [];
const mockLlm = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404);
    return res.end();
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    if (parsed.stream) capturedChatRequests.push(parsed);
    const msgs = parsed.messages || [];
    const sys = msgs[0]?.content || '';
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content || '';
    const hasToolResult = msgs.some((m) => m.role === 'tool');

    if (!parsed.stream && /pressed the button/i.test(lastUser)) {
      // A chart button (lib/chart-actions.js): "Last 30 days" redraws the chart, anything else answers in a sentence.
      const content = /“Last 30 days”/.test(lastUser)
        ? 'Here it is.\n\n```chart\n{"type":"line","title":"30 days","labels":["a","b","c"],"values":[3,2,1],"actions":[{"label":"Last 30 days","prompt":"Show the last 30 days"}]}\n```'
        : 'Dining lights are off.';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'mock-chart', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    }

    if (!parsed.stream && /agent thinking test/i.test(lastUser)) {
      // Background agent loop (runAgentTurn): round 1 thinks and calls a tool (no id, on purpose); round 2 answers.
      capturedAgentRequests.push(parsed);
      const message = hasToolResult
        ? { role: 'assistant', content: 'Agent done', reasoning_content: 'Tasks listed.' }
        : { role: 'assistant', content: null, reasoning_content: 'I should list the tasks first.', tool_calls: [{ type: 'function', function: { name: 'list_tasks', arguments: '{}' } }] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ id: 'mock-agent', object: 'chat.completion', choices: [{ index: 0, message, finish_reason: hasToolResult ? 'stop' : 'tool_calls' }] }));
    }

    if (!parsed.stream) {
      let content = 'All good!';
      if (/You check whether an AI assistant has finished a goal/.test(sys)) {
        capturedJudgeRequests.push(lastUser);
        const reply = lastUser.split('<reply_end>')[1] || '';
        content = /nightly/.test(lastUser)
          ? JSON.stringify({ verdict: 'blocked', reason: 'There is no nightly report to pause.' })
          : /GOAL MET/.test(reply)
            ? JSON.stringify({ verdict: 'done', reason: 'Output shows 3/3.' })
            : JSON.stringify({ verdict: 'continue', reason: 'Run the last step.' });
      } else if (/Email Intelligence Triage Agent/i.test(sys)) {
        content = JSON.stringify({
          important: true,
          urgency: 'critical',
          category: 'travel',
          summary: 'Flight UA 418 boarding moved earlier to Gate B14.',
          suggestedAction: 'Want me to add a reminder to leave 30 minutes earlier?',
          shouldNotify: true,
        });
      } else if (/external webhook event/i.test(sys)) {
        content = JSON.stringify({
          notify: true,
          urgency: 'high',
          title: 'Package Out for Delivery',
          message: 'Your package from UPS is arriving today between 2–4 PM.',
        });
      } else if (/Scheduled Recurring Routine/i.test(lastUser)) {
        content = 'Good morning! You have 1 urgent flight email and 1 dinner reservation tonight.';
      } else if (/Autonomous Proactive Check-in/i.test(lastUser)) {
        content = JSON.stringify({
          speak: true,
          urgency: 'normal',
          tag: 'Daily Check-in',
          message: 'Quick heads-up: you have an open evening tonight — want me to suggest a nearby event?',
        });
      } else {
        content = `Pond reply: ${lastUser.slice(0, 60)}`;
      }
      const respBody = JSON.stringify({
        id: 'mock-cmpl',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(respBody);
    }

    // "broken model test": after its tool call comes back, the model server refuses the request.
    if (/broken model test/i.test(JSON.stringify(msgs)) && msgs.at(-1)?.role === 'tool') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'mock: request refused' } }));
    }

    // Streaming chat with Sentinel tool test
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    const chunk = (delta, finish = null) =>
      send({ id: 'mock-stream', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] });

    const all = JSON.stringify(msgs);
    if (/long chain test/i.test(all)) {
      // A chain of tool calls that crosses 80% of the context (768k) at round 2; after compaction it finishes.
      const tools = msgs.filter((m) => m.role === 'tool').length;
      if (/Earlier steps of this reply were folded/.test(all) || tools >= 4) {
        chunk({ content: 'Chain done' });
        chunk({}, 'stop');
        send({ id: 'mock-stream', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 5000, completion_tokens: 10 } });
      } else {
        chunk({ tool_calls: [{ index: 0, id: `call_chain_${tools}`, type: 'function', function: { name: 'list_tasks', arguments: JSON.stringify({ n: tools }) } }] });
        chunk({}, 'tool_calls');
        send({ id: 'mock-stream', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: tools >= 1 ? 650_000 : 100_000, completion_tokens: 20 } });
      }
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    if (typeof lastUser === 'string' && /<goal_mode>|<goal_continue/.test(lastUser)) {
      const answer = () => {
        const continued = /<goal_continue/.test(lastUser);
        const text = /gate goal test/.test(lastUser) ? 'GOAL MET (says the model)'
          : continued ? 'All three steps finished, output shows 3/3. GOAL MET' : 'Step 1 of 3 done.';
        chunk({ content: text });
        chunk({}, 'stop');
        res.write('data: [DONE]\n\n');
        res.end();
      };
      if (!/<goal_continue/.test(lastUser)) setTimeout(answer, 400); // first reply: time to add a criterion / gate
      else answer();
      return;
    }
    if (!hasToolResult && /send email/i.test(lastUser)) {
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_send_1',
            type: 'function',
            function: {
              name: 'send_email',
              arguments: JSON.stringify({ to: 'friend@example.com', subject: 'Dinner tonight', body: 'See you at 7!' }),
            },
          },
        ],
      });
      chunk({}, 'tool_calls');
    } else if (!hasToolResult && /broken model test/i.test(lastUser)) {
      chunk({ tool_calls: [{ index: 0, id: 'call_broken_1', type: 'function', function: { name: 'list_tasks', arguments: '{}' } }] });
      chunk({}, 'tool_calls');
    } else if (!hasToolResult && /calc prefix test/i.test(lastUser)) {
      chunk({ reasoning_content: 'Let me calculate 6 * 7 using calculate.' });
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_calc_1',
            type: 'function',
            function: { name: 'list_tasks', arguments: JSON.stringify({}) },
          },
        ],
      });
      chunk({}, 'tool_calls');
      send({ id: 'mock-stream', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 1200, completion_tokens: 300 } });
    } else {
      if (hasToolResult) chunk({ reasoning_content: 'The tool gave 42.' });
      const text = hasToolResult ? 'Result is 42 — handled cleanly.' : `Streamed reply to ${lastUser.slice(0, 40)}`;
      chunk({ content: text });
      chunk({}, 'stop');
      if (hasToolResult && /calc prefix test/i.test(JSON.stringify(msgs))) {
        send({ id: 'mock-stream', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: 1600, completion_tokens: 40 } });
      }
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

await new Promise((r) => mockLlm.listen(0, '127.0.0.1', r));
const mockPort = mockLlm.address().port;
const testPort = Number(process.env.POND_TEST_PORT) || 18789; // POND_TEST_PORT: when another program has 18789
const tempDataDir = await mkdtemp(path.join(os.tmpdir(), 'pond-test-data-'));

const child = spawn(process.execPath, ['server.js'], {
  env: {
    ...process.env,
    OPEN_DOTS_PORT: String(testPort),
    OPEN_DOTS_DATA_DIR: tempDataDir,
    OPEN_DOTS_OPENAI_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
    OPEN_DOTS_OPENAI_API_KEY: 'sk-test-mock-key',
    OPEN_DOTS_MODEL: 'mock-pond',
    POND_PASSWORD: 'test-password-123',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stderr.on('data', (d) => process.stderr.write('[server stderr] ' + d));
child.stdout.on('data', (d) => process.stdout.write('[server stdout] ' + d));

// Override baseUrl/model via temporary runtime? Wait: server reads .env; let's wait until listening and check health.
const base = `http://127.0.0.1:${testPort}`;

async function waitForServer() {
  let lastErr;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return await r.json();
      lastErr = new Error(`HTTP ${r.status}`);
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not start in time: ${lastErr?.cause?.message || lastErr?.message || lastErr}`);
}

let createdIds = { jobs: [], watches: [], events: [] };

try {
  const health = await waitForServer();
  assert.equal(health.ok, true);
  assert.equal(health.version, '0.2.0');
  console.log('   ✓ /api/health OK');

  // Login: the API needs a signed-in browser or the API token
  assert.equal(health.auth, 'required', 'health hides details until signed in');
  assert.equal((await fetch(`${base}/api/state`)).status, 401, 'API refuses without login');
  assert.equal((await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope-nope' }) })).status, 401, 'wrong password');
  const loginRes = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'test-password-123' }) });
  assert.equal(loginRes.status, 200, 'right password signs in');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/, 'session cookie is HttpOnly');
  assert.match(setCookie, /SameSite=Lax/, 'session cookie is SameSite=Lax');
  const cookie = setCookie.split(';')[0];
  assert.equal((await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).status, 200, 'cookie works');
  assert.equal((await fetch(`${base}/api/sessions`, { method: 'POST', headers: { Cookie: cookie } })).status, 403, 'a change needs X-Pond-Client');
  assert.equal((await fetch(`${base}/api/notifications/read`, { method: 'POST', headers: { Cookie: cookie, 'X-Pond-Client': '1', 'Content-Type': 'application/json' }, body: '{}' })).status, 200, 'with the header it works');
  const apiToken = (await fetch(`${base}/api/auth/token`, { headers: { Cookie: cookie } }).then((r) => r.json())).token;
  assert.match(apiToken, /^pond_/, 'API token is readable when signed in');
  assert.equal((await fetch(`${base}/api/auth/token`, { headers: { Authorization: `Bearer ${apiToken}` } })).status, 401, 'the API token cannot read itself');
  assert.equal((await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${apiToken}` } }).then((r) => r.json())).model, 'mock-pond', 'bearer token works');
  const viaProxy = await fetch(`${base}/share/nothing.txt`, { headers: { 'X-Forwarded-For': '100.64.0.9' }, redirect: 'manual' });
  assert.equal(viaProxy.status, 302, 'pages through a proxy need login');
  assert.match(viaProxy.headers.get('location') || '', /^\/login\?next=/);
  assert.notEqual((await fetch(`${base}/share/nothing.txt`, { redirect: 'manual' })).status, 302, "Pond's own browser opens pages from this computer");
  const rebindStatus = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: testPort, path: '/share/nothing.txt', headers: { Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject));
  assert.equal(rebindStatus, 302, 'DNS rebinding gets no page');
  assert.equal((await fetch(`${base}/app/`)).status, 200, 'app shell loads (it asks for login itself)');
  const shareHop = await fetch(`${base}/share/`, { headers: { Cookie: cookie, 'X-Forwarded-For': '100.64.0.9' }, redirect: 'manual' });
  assert.equal(shareHop.status, 302, 'a signed-in browser opening Share gets a share key');
  const keyedUrl = shareHop.headers.get('location') || '';
  assert.match(keyedUrl, /^\/share\/~[A-Za-z0-9_-]{16,}\/$/);
  assert.equal((await fetch(`${base}${keyedUrl}`, { headers: { 'X-Forwarded-For': '100.64.0.9' }, redirect: 'manual' })).status, 200, 'the key opens Share without the cookie (sandboxed pages)');
  assert.equal((await fetch(`${base}/share/~AAAAAAAAAAAAAAAAAAAAAAAA/`, { headers: { 'X-Forwarded-For': '100.64.0.9' }, redirect: 'manual' })).status, 302, 'a wrong key does not');
  assert.equal((await fetch(`${base}/login`)).status, 200, 'login page loads');
  // The rest of the suite talks to Pond as an API client.
  const rawFetch = globalThis.fetch;
  globalThis.fetch = (u, o = {}) => rawFetch(u, { ...o, headers: { Authorization: `Bearer ${apiToken}`, ...(o.headers || {}) } });
  console.log('   ✓ Login: password, session cookie, CSRF header, API token, page access');

  // Open SSE stream to capture live notifications & alerts
  const sseEvents = [];
  const sseAbort = new AbortController();
  const ssePromise = fetch(`${base}/api/events`, { signal: sseAbort.signal }).then(async (resp) => {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.startsWith('data:')) {
            try { sseEvents.push(JSON.parse(l.slice(5).trim())); } catch {}
          }
        }
      }
    } catch { /* aborted cleanly */ }
  });
  await new Promise((r) => setTimeout(r, 200));

  // Test Notification push & SSE delivery
  const testNotif = await fetch(`${base}/api/notifications/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Test Alert', body: 'Hello browser notification!', urgency: 'high' }),
  }).then((r) => r.json());
  assert.equal(testNotif.ok, true);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(sseEvents.some((e) => e.type === 'notification' && e.notification?.title === 'Test Alert'), 'SSE delivered browser notification');
  console.log('   ✓ Browser notification push + SSE delivery OK');

  // Test Calendar API
  const evRes = await fetch(`${base}/api/calendar`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Jazz Night Downtown', startAt: new Date(Date.now() + 86_400_000).toISOString(), location: 'Blue Note' }),
  }).then((r) => r.json());
  assert.equal(evRes.ok, true);
  createdIds.events.push(evRes.event.id);
  const stateRes = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.ok(stateRes.events.some((e) => e.id === evRes.event.id), 'Calendar event appears in /api/state');
  console.log('   ✓ Personal calendar API OK');

  // Test Scheduled Job CRUD
  const jobRes = await fetch(`${base}/api/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Morning Brief', cron: '0 8 * * *', prompt: 'Summarize my day.' }),
  }).then((r) => r.json());
  assert.equal(jobRes.ok, true);
  createdIds.jobs.push(jobRes.job.id);
  console.log('   ✓ Scheduled jobs API OK');

  // A routine's chat holds only its latest run: each run empties it first.
  const runJobOnce = async () => {
    const before = (await fetch(`${base}/api/jobs`).then((r) => r.json())).jobs.find((j) => j.id === jobRes.job.id)?.lastRunAt || '';
    await fetch(`${base}/api/jobs/${jobRes.job.id}/run`, { method: 'POST' });
    for (let i = 0; i < 100; i++) {
      const j = (await fetch(`${base}/api/jobs`).then((r) => r.json())).jobs.find((x) => x.id === jobRes.job.id);
      if (j?.lastRunAt && j.lastRunAt !== before && j.sessionId) return j;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('routine run did not finish');
  };
  await runJobOnce();
  await new Promise((r) => setTimeout(r, 1100)); // a new run gets a different lastRunAt
  const ranJob = await runJobOnce();
  const routineChat = await fetch(`${base}/api/conversation?session=${ranJob.sessionId}`).then((r) => r.json());
  const runStarts = (routineChat.messages || []).filter((m) => m.role === 'user' && /Routine run/.test(String(m.content)));
  assert.equal(runStarts.length, 1, 'routine chat keeps only the latest run');
  assert.ok(routineChat.messages.some((m) => m.role === 'assistant' && m.tag === 'Routine'), 'latest run result is in the routine chat');
  console.log('   ✓ Routine chat is cleared before each run OK');

  // Test Watchers CRUD
  const watchRes = await fetch(`${base}/api/watches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Test Local Events', type: 'search', target: 'weekend events near me', intervalMin: 60 }),
  }).then((r) => r.json());
  assert.equal(watchRes.ok, true);
  createdIds.watches.push(watchRes.watch.id);
  console.log('   ✓ Proactive watchers API OK');

  // Test Settings GET + PATCH
  const curSet = await fetch(`${base}/api/settings`).then((r) => r.json());
  assert.ok(curSet.proactive && curSet.email && curSet.sentinel, 'Settings structure valid');
  console.log('   ✓ Runtime settings API OK');

  // Test LLM JSON config API (/api/llm) + reasoningEffort + /api/python/status
  const llmGet = await fetch(`${base}/api/llm`).then((r) => r.json());
  assert.ok(llmGet.profiles?.default, 'data/llm.json auto-bootstrapped');
  const llmPut = await fetch(`${base}/api/llm`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activeProfile: 'default',
      fastProfile: '',
      profiles: {
        default: {
          ...llmGet.profiles.default,
          contextLength: 768000,
          reasoningEffort: 'high',
        },
      },
    }),
  }).then((r) => r.json());
  assert.equal(llmPut.ok, true);
  assert.equal(llmPut.llm.resolved.contextLength, 768000);
  assert.equal(llmPut.llm.resolved.reasoningEffort, 'high');
  const compactRes = await fetch(`${base}/api/sessions/compact`, { method: 'POST' }).then((r) => r.json());
  assert.equal(compactRes.ok, true);
  const pyStatus = await fetch(`${base}/api/python/status`).then((r) => r.json());
  assert.equal(typeof pyStatus.available, 'boolean');
  console.log('   ✓ LLM JSON config (data/llm.json + reasoningEffort) & Python status API OK');

  // Test MCP Auto-Discovery API
  const mcpDisc = await fetch(`${base}/api/mcp/discover?ports=0`).then((r) => r.json());
  assert.ok(Array.isArray(mcpDisc.discovered) && Array.isArray(mcpDisc.presets) && mcpDisc.presets.length >= 4, 'MCP auto-discovery & presets returned');
  console.log('   ✓ MCP auto-discovery & presets API OK');

  // Test Email Ingest -> AI Importance Triage -> Instant Browser Notification + Proactive Chat!
  const emailIngest = await fetch(`${base}/api/emails/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'United Airlines <notifications@united.com>',
      subject: 'Flight UA 418 Gate Change',
      body: 'Your flight moved 35 minutes earlier to Gate B14.',
      source: 'test-suite',
    }),
  }).then((r) => r.json());
  assert.equal(emailIngest.ok, true);
  assert.equal(emailIngest.triage.alerted, 1, 'AI triage should alert on urgent flight email');
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(sseEvents.some((e) => e.type === 'email_alert'), 'SSE emitted email_alert');
  assert.ok(sseEvents.some((e) => e.type === 'notification' && e.notification?.category === 'email'), 'SSE emitted browser notification for email');
  console.log('   ✓ Email AI triage + instant browser notification OK');

  // Test 100% Byte-Identical Prefix Caching Across Reasoning + Tool-Call Turns!
  await fetch(`${base}/api/sessions`, { method: 'POST' });
  capturedChatRequests.length = 0;
  const turn1Sse = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Please run calc prefix test' }] }),
  }).then((r) => r.text());
  assert.ok(turn1Sse.includes('"type":"reasoning"'), 'Streamed reasoning tokens to UI');
  assert.ok(turn1Sse.includes('"type":"tool_start"'), 'Streamed tool_start for working animation');
  // The context meter follows the model server's exact count after every request of a running turn…
  const usageEvents = turn1Sse.split('\n').filter((l) => l.startsWith('data:') && l.includes('"type":"usage"')).map((l) => JSON.parse(l.slice(5)));
  assert.deepEqual(usageEvents.map((u) => u.promptTokens + u.completionTokens), [1500, 1640], 'usage event after each request of the turn');
  // …and once the turn is saved, /api/state reports that measured size for the chat
  const stateAfterTurn1 = await fetch(`${base}/api/state`).then((r) => r.json());
  assert.equal(stateAfterTurn1.sessionTokens, 1640, 'Context size after a turn = measured prompt + completion');

  await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Follow up question' }] }),
  }).then((r) => r.text());

  assert.equal(capturedChatRequests.length, 3, 'Turn 1 (2 rounds) + Turn 2 (1 round)');
  const [t1r1, t1r2, t2r1] = capturedChatRequests;
  assert.equal(JSON.stringify(t1r1.tools), JSON.stringify(t2r1.tools), 'Tool schemas byte-identical');
  // Every message present in Turn 1 Round 2 MUST be byte-for-byte identical at the start of Turn 2!
  for (let i = 0; i < t1r2.messages.length; i++) {
    assert.deepEqual(t2r1.messages[i], t1r2.messages[i], `Message[${i}] byte-identical in Turn 2 prefix`);
  }
  assert.equal(t2r1.messages[2].reasoning_content, 'Let me calculate 6 * 7 using calculate.', 'Reasoning replayed in Turn 2');
  assert.equal(t2r1.messages[3].role, 'tool', 'Tool result replayed in Turn 2');
  assert.equal(t2r1.messages[4].reasoning_content, 'The tool gave 42.', 'Final turn reasoning replayed in Turn 2');
  console.log('   ✓ 100% byte-identical reasoning + tool-call KV prefix replay verified!');

  // A reply that fails part-way: the steps it finished and the reason are saved in the chat, not only shown live
  await fetch(`${base}/api/sessions`, { method: 'POST' });
  const brokenSse = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Please run broken model test' }] }),
  }).then((r) => r.text());
  assert.ok(/"type":"error","message":"LLM request failed \(400\)/.test(brokenSse), 'the error reaches the open view');
  const brokenChat = await fetch(`${base}/api/conversation`).then((r) => r.json());
  const afterUser = brokenChat.messages.slice(brokenChat.messages.findLastIndex((m) => m.role === 'user') + 1);
  assert.deepEqual(afterUser.map((m) => m.role), ['assistant', 'tool', 'assistant'], 'tool step kept, then the note');
  assert.equal(afterUser[0].tool_calls[0].function.name, 'list_tasks');
  assert.match(afterUser[2].content, /The reply stopped here: LLM request failed \(400\).*mock: request refused/s);
  assert.match(afterUser[2].content, /The steps before this are saved/);
  console.log('   ✓ A reply that fails part-way keeps its finished steps and says why in the chat');

  // Compaction during a long chain of tool calls (context 768k from the settings test above)
  await fetch(`${base}/api/sessions`, { method: 'POST' });
  const say = (content) => fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content }] }) }).then((r) => r.text());
  await say('Warm up message');
  capturedChatRequests.length = 0;
  const chainSse = await say('Please run long chain test');
  assert.ok(chainSse.includes('"type":"compacting"') && chainSse.includes('"type":"compacted"'), 'compaction announced during the reply');
  assert.ok(chainSse.includes('Chain done'), 'the reply carried on after compaction');
  assert.equal(capturedChatRequests.length, 3, 'two tool rounds, then the answer');
  const afterCompact = capturedChatRequests[2].messages;
  assert.equal(afterCompact[0].role, 'system');
  assert.ok(afterCompact[1].content.includes('<compacted_history>') && afterCompact[1].content.includes('long chain test') && afterCompact[1].content.includes('Earlier steps of this reply were folded'), 'request message carries the summary and a note');
  assert.equal(afterCompact.filter((m) => m.role === 'user').length, 1, 'earlier turns folded');
  assert.equal(afterCompact.filter((m) => m.role === 'tool').length, 2, 'latest rounds kept word for word');
  const conv = await fetch(`${base}/api/conversation`).then((r) => r.json());
  const savedChat = JSON.parse(await readFile(path.join(tempDataDir, 'sessions', `${conv.sessionId}.json`), 'utf8'));
  assert.ok(savedChat.compactedSummary, 'summary saved with the chat');
  assert.equal(savedChat.messages[0].content, 'Please run long chain test', 'saved chat starts at the reply that compacted it');
  assert.deepEqual(savedChat.messages.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  // The next turn replays exactly what the model saw after compaction (prefix cache)
  await say('After the chain');
  const nextTurn = capturedChatRequests[3].messages;
  for (let i = 0; i < afterCompact.length; i++) assert.deepEqual(nextTurn[i], afterCompact[i], `message[${i}] replayed byte-identical after compaction`);
  console.log('   ✓ Compaction during a chain of tool calls (summary, saved chat, byte-identical replay) OK');

  // Test Sentinel Out-of-Band Approval Gate on send_email (fresh session)
  await fetch(`${base}/api/sessions`, { method: 'POST' });
  const chatPromise = fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Please send email to friend@example.com' }] }),
  }).then((r) => r.text());

  // Wait for Sentinel approval_required SSE event
  let approvalEvt = null;
  for (let i = 0; i < 30; i++) {
    approvalEvt = sseEvents.find((e) => e.type === 'approval_required' && e.approval?.tool === 'send_email');
    if (approvalEvt) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(approvalEvt, 'Sentinel paused send_email and emitted approval_required');
  const decideRes = await fetch(`${base}/api/approvals/${approvalEvt.approval.id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'deny' }),
  }).then((r) => r.json());
  assert.equal(decideRes.status, 'denied');
  const chatSseText = await chatPromise;
  assert.ok(chatSseText.includes('denied') || chatSseText.includes('handled cleanly'), 'Agent received Sentinel denial cleanly');
  console.log('   ✓ Sentinel out-of-band approval gate OK');

  // Test Inbound Webhook Triage
  const hookRes = await fetch(`${base}/api/webhooks/ups`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tracking: '1Z999', status: 'Out for Delivery' }),
  }).then((r) => r.json());
  assert.equal(hookRes.ok, true);
  assert.equal(hookRes.notified, true);
  console.log('   ✓ Inbound webhook AI triage OK');

  // Test OpenAI-Compatible Agent API (/api/v1/chat/completions)
  const oaiRes = await fetch(`${base}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'pond', messages: [{ role: 'user', content: 'Hello Pond API' }] }),
  }).then((r) => r.json());
  assert.ok(oaiRes.choices?.[0]?.message?.content?.includes('Pond reply'), 'OpenAI-compatible endpoint returned completion');
  console.log('   ✓ OpenAI-compatible /api/v1/chat/completions API OK');

  // Chart buttons: a press redraws the chart in place (a display-only view; the message text stays), or answers in a note
  {
    const chartSession = await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Chart test' }) }).then((r) => r.json());
    const sid = chartSession.id || chartSession.session?.id;
    const original = 'Prices:\n\n```chart\n{"type":"bar","title":"7 days","labels":["x","y"],"values":[1,2],"actions":[{"label":"Last 30 days","prompt":"Show the last 30 days"},{"label":"Lights off","prompt":"Turn the dining lights off"}]}\n```';
    const file = path.join(tempDataDir, 'sessions', `${sid}.json`);
    const sess = JSON.parse(await readFile(file, 'utf8'));
    sess.messages = [{ role: 'user', content: 'show prices', ts: '2026-12-05T10:00:00.000Z' }, { role: 'assistant', content: original, ts: '2026-12-05T10:00:01.000Z' }];
    await writeFile(file, JSON.stringify(sess));
    const press = (action, extra = {}) => fetch(`${base}/api/charts/action`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: sid, chart: 0, action, ...extra }) }).then((r) => r.json());
    const note = await press(1, { content: original }); // found by its text (a reply that just finished)
    assert.equal(note.note, 'Dining lights are off.', 'a press without a new chart answers in a note');
    const redraw = await press(0, { ts: '2026-12-05T10:00:01.000Z' });
    assert.ok(redraw.ok && JSON.parse(redraw.spec).title === '30 days', 'chart button returned the new chart');
    const after = JSON.parse(await readFile(file, 'utf8')).messages[1];
    assert.equal(after.content, original, 'message text unchanged (prompt cache)');
    assert.equal(JSON.parse(after.chartViews[0]).title, '30 days', 'new chart kept as a view');
    const missing = await press(5, { ts: '2026-12-05T10:00:01.000Z' });
    assert.ok(missing.error, 'unknown button refused');
    console.log('   ✓ Chart buttons (redraw in place, note, unknown button) OK');
  }

  // Probes: installer served with this Pond's address, polling needs a probe token, machines listed
  {
    const sh = await fetch(`${base}/probe/install.sh`).then((r) => r.text());
    assert.ok(sh.includes(`POND_URL="${base}"`), 'installer carries the Pond address');
    assert.equal((await fetch(`${base}/probe/poll`, { method: 'POST' })).status, 401, 'poll without a probe token refused');
    assert.equal((await fetch(`${base}/probe/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'NOPE' }) })).status, 403, 'bad pairing code refused');
    const pc = await fetch(`${base}/api/probes/pair-code`, { method: 'POST' }).then((r) => r.json());
    assert.ok(/^[A-Z0-9]{8}$/.test(pc.code), 'pairing code made');
    assert.deepEqual((await fetch(`${base}/api/probes`).then((r) => r.json())).machines, [], 'no machines yet');
    const pairLocal = (headers) => fetch(`${base}/probe/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ code: 'LOCAL', name: 'this-pc' }) });
    assert.equal((await pairLocal({})).status, 403, 'code-free pairing needs the probe header (keeps web pages out)');
    const lp = await pairLocal({ 'X-Pond-Probe': 'local' }).then((r) => r.json());
    assert.ok(lp.token && lp.name === 'this-pc', 'code-free pairing works from this computer');
    const ps = await fetch(`${base}/probe/install.ps1?code=LOCAL`).then((r) => r.text());
    assert.ok(ps.includes("$Code = 'LOCAL'") && ps.includes(`$PondUrl = '${base}'`), 'Windows installer filled in');
    await fetch(`${base}/api/probes/remove`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: lp.id }) });
    console.log('   ✓ Probe routes (installer, auth, pairing code) OK');
  }

  // Background agent loop must send the model's thinking back on the next round, with matching tool-call ids
  const agentRes = await fetch(`${base}/api/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'pond', messages: [{ role: 'user', content: 'agent thinking test' }] }),
  }).then((r) => r.json());
  assert.ok(agentRes.choices?.[0]?.message?.content?.includes('Agent done'), 'Agent loop finished');
  assert.equal(capturedAgentRequests.length, 2, 'Agent loop made two model calls');
  const round2 = capturedAgentRequests[1].messages;
  const toolAsk = round2.find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(toolAsk?.reasoning_content, 'I should list the tasks first.', 'Round-1 thinking sent back in round 2');
  const toolResult = round2.find((m) => m.role === 'tool');
  assert.ok(toolAsk.tool_calls[0].id, 'Tool call got an id');
  assert.equal(toolResult?.tool_call_id, toolAsk.tool_calls[0].id, 'Tool result id matches its tool call');
  console.log('   ✓ Agent loop replays thinking + matching tool-call ids OK');

  // /goal: judge after each reply, continuation turns, gates before the judge, blocked → paused
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const newChat = async () => (await fetch(`${base}/api/sessions`, { method: 'POST' }).then((r) => r.json())).session.id;
    const goal = (sessionId, args) => fetch(`${base}/api/goal`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId, args }) }).then((r) => r.json());
    const settle = async (sessionId, statuses, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
        const c = await fetch(`${base}/api/conversation?session=${sessionId}`).then((r) => r.json());
        if (c.goal && statuses.includes(c.goal.status) && !c.activeTurn) return c;
      }
      throw new Error(`goal in ${sessionId} never reached ${statuses}`);
    };
    const systemBefore = capturedChatRequests.at(-1).messages[0].content;

    const g1 = await newChat();
    assert.ok((await goal(g1, '')).message.includes('No goal'), 'status with no goal');
    const set = await goal(g1, 'Finish the 3-step job');
    assert.equal(set.ok, true);
    assert.equal(set.goal.status, 'active');
    assert.equal((await goal(g1, 'add output shows 3/3')).goal.subgoals.length, 1, 'criterion added while it runs');
    const c1 = await settle(g1, ['achieved']);
    assert.equal(c1.goal.turns, 1, 'one continuation turn, then the judge said done');
    assert.equal(c1.goal.verdict.verdict, 'done');
    const goalMsgs = c1.messages.filter((m) => m.fromAgent === 'goal');
    assert.deepEqual(goalMsgs.map((m) => m.goalEvent), ['set', 'continue']);
    assert.ok(goalMsgs[1].content.includes('<goal_continue turn="1/20">') && goalMsgs[1].content.includes('Run the last step') && goalMsgs[1].content.includes('1. output shows 3/3'), 'continuation carries the judge note and the criterion');
    assert.equal(capturedChatRequests.at(-1).messages[0].content, systemBefore, 'system prompt unchanged in goal turns (prefix cache)');
    assert.equal((await goal(g1, 'clear')).goal, null, 'cleared');

    const g2 = await newChat();
    await goal(g2, 'Pass the gate goal test');
    const judgedBefore = capturedJudgeRequests.length;
    assert.equal((await goal(g2, 'gate add node -e "process.exit(3)"')).goal.gates.length, 1);
    const c2 = await settle(g2, ['paused']);
    assert.match(c2.goal.pausedReason, /Gate kept failing/);
    assert.equal(c2.goal.gates[0].failures, 3);
    const conts = c2.messages.filter((m) => m.fromAgent === 'goal' && m.goalEvent === 'continue');
    assert.equal(conts.length, 2, 'two retries after the first failure, then paused');
    assert.ok(conts[0].content.includes('A quality gate failed') && conts[0].content.includes('exit 3'), 'gate output goes to the model');
    assert.equal(capturedJudgeRequests.length, judgedBefore, 'judge never asked while a gate fails, even though the model claimed success');
    assert.ok((await goal(g2, 'status')).message.includes('paused'));

    const g3 = await newChat();
    assert.equal((await goal(g3, '-- pause the nightly report')).goal.objective, 'pause the nightly report', '-- escapes control words');
    const c3 = await settle(g3, ['paused']);
    assert.match(c3.goal.pausedReason, /^Blocked: There is no nightly report/);
    console.log('   ✓ /goal loop (judge, continuation turns, criteria, gates, blocked) OK');
  }

  // Pinned artifacts API & sidebar placement
  {
    const bad = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/bad' }),
    });
    assert.equal(bad.status, 400, 'Rejects non-artifact URLs');

    const badShare = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/share/../secret.html' }),
    });
    assert.equal(badShare.status, 400, 'Rejects path traversal in /share/ pin');

    const pinHtml = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/html/h1234abcd', title: 'Budget Planner', pinned: true }),
    }).then((r) => r.json());
    assert.equal(pinHtml.ok, true);
    assert.equal(pinHtml.pinned, true);
    assert.equal(pinHtml.item.url, '/html/h1234abcd');
    assert.equal(pinHtml.item.title, 'Budget Planner');

    const pinShare = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/share/weekly.html', title: 'Weekly Dashboard', pinned: true }),
    }).then((r) => r.json());
    assert.equal(pinShare.ok, true);
    assert.equal(pinShare.item.url, '/share/weekly.html');
    assert.ok(pinShare.item.openUrl.startsWith('/apps/s-'), 'Share HTML opens via /apps/s-.../');

    const stateRes = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(stateRes.pinnedArtifacts.length, 2, 'State includes pinned artifacts');
    assert.equal(stateRes.pinnedArtifacts[0].url, '/share/weekly.html');
    assert.equal(stateRes.pinnedArtifacts[1].url, '/html/h1234abcd');

    const unpinRes = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '/html/h1234abcd', pinned: false }),
    }).then((r) => r.json());
    assert.equal(unpinRes.ok, true);
    assert.equal(unpinRes.pinned, false);
    assert.equal(unpinRes.items.length, 1);

    // Unpin remaining share item via toggle
    const toggleOff = await fetch(`${base}/api/artifacts/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: pinShare.item.openUrl }),
    }).then((r) => r.json());
    assert.equal(toggleOff.ok, true);
    assert.equal(toggleOff.pinned, false, 'Normalizing /apps/s-.../ matches canonical /share/ pin');
    assert.equal(toggleOff.items.length, 0);

    const htmlPage = await fetch(`${base}/`).then((r) => r.text());
    const idxTasks = htmlPage.indexOf('id="taskList"');
    const idxPinned = htmlPage.indexOf('id="pinnedArtifactList"');
    const idxJobs = htmlPage.indexOf('id="sideJobList"');
    assert.ok(idxTasks > 0 && idxPinned > idxTasks && idxJobs > idxPinned, 'Pinned Artifacts section sits between Things To Do and Routines');
    assert.ok(htmlPage.includes('id="sideProjectsSection"'), 'Sidebar includes Side Projects section');
    console.log('   ✓ Pinned artifacts API & sidebar placement OK');
  }

  // Side projects state & action API
  {
    const badAction = await fetch(`${base}/api/side-projects/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'bogus', id: 'x' }),
    });
    assert.equal(badAction.status, 400, 'Rejects invalid side project action');

    const started = await fetch(`${base}/api/side-projects/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'start', title: 'Test Side Research', plan: 'Compare lightweight local schedulers.' }),
    }).then((r) => r.json());
    assert.equal(started.ok, true);
    assert.equal(started.sideProjects.projects.length, 1);
    assert.equal(started.sideProjects.projects[0].status, 'active');

    const stateRes = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(stateRes.sideProjects.projects.length, 1, 'State includes sideProjects');

    const paused = await fetch(`${base}/api/side-projects/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop', id: started.result.id }),
    }).then((r) => r.json());
    assert.equal(paused.ok, true);
    assert.equal(paused.sideProjects.projects[0].status, 'paused');

    const dismissed = await fetch(`${base}/api/side-projects/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dismiss', id: started.result.id }),
    }).then((r) => r.json());
    assert.equal(dismissed.ok, true);
    assert.equal(dismissed.result.dismissed, true);
    assert.equal(dismissed.sideProjects.projects.length, 0, 'Dismissed project is hidden from sidebar');

    const dropped = await fetch(`${base}/api/side-projects/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'discard', id: started.result.id }),
    }).then((r) => r.json());
    assert.equal(dropped.ok, true);
    assert.equal(dropped.sideProjects.projects.length, 0);
    const actRes = await fetch(`${base}/api/activity`, { method: 'POST' }).then((r) => r.json());
    assert.equal(actRes.ok, true, '/api/activity acknowledges user interaction');
    console.log('   ✓ Side projects API OK');
  }

  // Background suspend toggle API & UI
  {
    const htmlPage = await fetch(`${base}/`).then((r) => r.text());
    assert.ok(htmlPage.includes('id="suspendBgBtn"'), 'Topbar includes background suspend toggle button');
    assert.ok(htmlPage.includes('id="setProactiveSuspended"'), 'Proactive settings include suspend checkbox');

    const pauseRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactive: { suspended: true } }),
    }).then((r) => r.json());
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.settings.proactive.suspended, true);

    const statePaused = await fetch(`${base}/api/state`).then((r) => r.json());
    assert.equal(statePaused.proactive.suspended, true, '/api/state exposes proactive.suspended=true');

    // Manual email sync still runs when explicitly requested by user
    const manualSync = await fetch(`${base}/api/emails/sync`, { method: 'POST' }).then((r) => r.json());
    assert.equal(manualSync.ok, true);
    assert.notEqual(manualSync.reason, 'suspended', 'Manual /api/emails/sync is not blocked while suspended');

    const resumeRes = await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proactive: { suspended: false } }),
    }).then((r) => r.json());
    assert.equal(resumeRes.ok, true);
    assert.equal(resumeRes.settings.proactive.suspended, false);
    console.log('   ✓ Background suspend toggle API & UI OK');
  }

  // Test Static UI assets served cleanly
  for (const asset of ['/', '/app.js', '/sw.js', '/styles.css', '/markdown.js']) {
    const r = await fetch(`${base}${asset}`);
    assert.equal(r.status, 200, `Static asset ${asset} should return 200`);
  }
  console.log('   ✓ Static PWA & Service Worker assets OK');

  // Cleanup test items
  for (const id of createdIds.events) await fetch(`${base}/api/calendar/${id}`, { method: 'DELETE' });
  for (const id of createdIds.jobs) await fetch(`${base}/api/jobs/${id}`, { method: 'DELETE' });
  for (const id of createdIds.watches) await fetch(`${base}/api/watches/${id}`, { method: 'DELETE' });
  await fetch(`${base}/api/notifications`, { method: 'DELETE' });

  sseAbort.abort();
  await ssePromise.catch(() => {});
  console.log('\n✅ All unit & integration tests passed!');
} finally {
  child.kill();
  mockLlm.close();
  await new Promise((r) => setTimeout(r, 200));
  await rm(tempDataDir, { recursive: true, force: true }).catch(() => {});
}
