// The chat loop with a model server that misbehaves: an empty reply, a dropped connection, a busy server, an error
// reported inside the stream. The reply carries on when the next try works, and fails with the reason — handing
// over the steps it finished — when it does not.
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

process.env.OPEN_DOTS_DATA_DIR ||= mkdtempSync(path.join(os.tmpdir(), 'pond-chat-retry-test-'));
const { CONFIG } = await import('../lib/config.js');
const { streamChat, transientLlmError } = await import('../lib/llm.js');
CONFIG.timeouts.retryWaitMs = 1;

const profile = { profileKey: 'test', model: 'mock', baseUrl: 'http://model.test/v1', apiKey: 'k', contextLength: 128000 };
const sse = (...events) => ({
  ok: true, status: 200,
  body: (async function* () { for (const e of events) yield new TextEncoder().encode(e === '[DONE]' ? 'data: [DONE]\n\n' : `data: ${JSON.stringify(e)}\n\n`); })(),
});
const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const text = (t) => sse(delta({ content: t }), delta({}, 'stop'), '[DONE]');
const empty = () => sse(delta({}, 'stop'), '[DONE]');
const thinking = () => sse(delta({ reasoning_content: 'hmm' }), delta({}, 'stop'), '[DONE]');
const toolCall = () => sse(delta({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'calculate', arguments: '{"expression":"6*7"}' } }] }), delta({}, 'tool_calls'), '[DONE]');
const http = (status, body = 'busy') => ({ ok: false, status, body: null, text: async () => body });

let script = [];
let requests = [];
globalThis.fetch = async (url, init) => {
  requests.push(JSON.parse(init.body));
  const next = script.shift();
  if (!next) throw new Error('test: the model was called more often than expected');
  if (next instanceof Error) throw next;
  return next;
};
async function chat(replies) {
  script = [...replies]; requests = [];
  const out = { text: '', record: null, error: null, events: [] };
  try {
    for await (const ev of streamChat([{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], { profile, requestId: 'r1' })) {
      out.events.push(ev.type);
      if (ev.type === 'token') out.text += ev.text;
      if (ev.type === 'record') out.record = ev.entries;
    }
  } catch (err) { out.error = String(err.message); }
  assert.equal(script.length, 0, 'every scripted reply was used');
  return out;
}

// an empty reply: asked again as it was, and the answer arrives
let r = await chat([empty(), text('Here you go')]);
assert.equal(r.error, null);
assert.equal(r.text, 'Here you go');
assert.deepEqual(requests[1].messages, requests[0].messages, 'the second try is the same request');
assert.deepEqual(r.record.map((e) => e.role), ['assistant']);
console.log('ok   empty reply → asked again, answered');

// thinking only, twice: the third try asks it to carry on; that line is not kept
r = await chat([thinking(), thinking(), text('Done')]);
assert.equal(r.text, 'Done');
assert.deepEqual(requests[1].messages, requests[0].messages);
assert.match(requests[2].messages.at(-1).content, /no text and no tool call/);
assert.equal(requests[2].messages.at(-2).reasoning_content, 'hmm', 'with its own thinking before it');
assert.equal(r.record.length, 1);
assert.equal(r.record[0].content, 'Done');
console.log('ok   thinking only → third try asks it to carry on; the chat keeps only the answer');

// a tool call, then the connection drops and the server is busy once each: the reply carries on
const dropped = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
r = await chat([toolCall(), dropped, http(503), text('42')]);
assert.equal(r.error, null);
assert.equal(r.text, '42');
assert.deepEqual(r.record.map((e) => e.role), ['assistant', 'tool', 'assistant']);
assert.equal(requests[3].messages.at(-1).role, 'tool', 'tried again after the tool result, nothing added');
console.log('ok   dropped connection and a busy server → tried again');

// the server keeps failing: the reply fails with the reason, and the finished steps are handed over first
r = await chat([toolCall(), http(503), http(503), http(503, 'still busy')]);
assert.match(r.error, /LLM request failed \(503\): still busy/);
assert.deepEqual(r.record.map((e) => e.role), ['assistant', 'tool'], 'the tool step is not lost');
assert.equal(r.events.at(-1), 'record');
console.log('ok   still failing after three tries → error, with the finished steps');

// always empty: an error that says so, not a silent end
r = await chat([empty(), empty(), empty()]);
assert.match(r.error, /empty reply three times/);
assert.deepEqual(r.record, []);

// an error reported inside the stream is an error (once: tried again), not an empty reply
r = await chat([sse({ error: { message: 'Overloaded' } }), text('ok now')]);
assert.equal(r.text, 'ok now');
r = await chat([sse({ error: { message: 'This model\'s maximum context length is 8192 tokens' } })]);
assert.match(r.error, /reported an error: This model's maximum context length/);
console.log('ok   always empty → says so; an error inside the stream is reported');

// not tried again: a wrong key, and a call that fails after its text began
r = await chat([http(401, 'bad key')]);
assert.match(r.error, /LLM request failed \(401\)/);
const cutOff = { ok: true, status: 200, body: (async function* () { yield new TextEncoder().encode(`data: ${JSON.stringify(delta({ content: 'Half an ans' }))}\n\n`); throw new TypeError('terminated'); })() };
r = await chat([cutOff]);
assert.equal(r.text, 'Half an ans');
assert.match(r.error, /terminated/);
assert.equal(transientLlmError(new Error('Stopped by user')), false);
assert.equal(transientLlmError(new Error('The model stopped sending for 10 min (timeouts.stallSec)')), false);
assert.equal(transientLlmError(new Error('fetch failed (ECONNREFUSED)')), true);
assert.equal(transientLlmError(new Error('LLM request failed (429): slow down')), true);
assert.equal(transientLlmError(new Error('LLM request failed (400): bad request')), false);
console.log('ok   a wrong key and a reply cut off after its text began are not tried again');

console.log('chat retry tests passed');
process.exit(0);
