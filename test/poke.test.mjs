// Poking the companion (lib/poke.js): the answer for the bubble, what the next message is told, and the react tool.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pond-poke-'));
process.env.OPEN_DOTS_DATA_DIR = dir;
const { ensureData } = await import('../lib/storage.js');
const { answerPoke, takeTouches, cleanSay, cleanFeeling } = await import('../lib/poke.js');
const { prepareSessionChatTurn, buildStaticSystemPrompt } = await import('../lib/llm.js');
const { runTool, getAllTools } = await import('../lib/tools.js');
await ensureData();

// The engine sees the chat, the state and the pokes; its answer is cleaned
let seen = null;
const ask = async (req) => { seen = req; return { feeling: 'joy', say: '**Dentist** at 9 tomorrow <b>!</b> https://evil.example/x' }; };
let r = await answerPoke({ sessionId: 's1', count: 4, messages: [{ role: 'user', content: 'I bought a keyboard' }, { role: 'tool', content: 'SECRET' }], context: 'CTX', now: 'NOW', persona: 'a friend.' }, ask);
assert.deepEqual(r, { feeling: 'joy', say: 'Dentist at 9 tomorrow !' });
assert.match(seen.user, /NOW\nCTX[\s\S]*User: I bought a keyboard[\s\S]*Pokes just now: 4/);
assert.ok(!seen.user.includes('SECRET'), 'tool output is not passed on');

// Straight after, no second call; the pokes still count
seen = null;
assert.equal(await answerPoke({ sessionId: 's1', count: 3 }, ask), null);
assert.equal(seen, null);

// The next message hears about it once, in the message and not in the system prompt
const sys = buildStaticSystemPrompt(), tools = JSON.stringify(getAllTools());
const session = { id: 's1', messages: [], title: 'x' };
const profile = { contextLength: 128000, vision: false };
let msgs = await prepareSessionChatTurn(session, 'hi', { profile });
assert.match(session.messages[0].llmContent, /poked your on-screen body 7 times\. You answered in your speech bubble: "Dentist at 9 tomorrow !"/);
assert.equal(session.messages[0].content, 'hi', 'the visible message is untouched');
assert.equal(msgs[0].content, sys);
const first = session.messages[0].llmContent;
msgs = await prepareSessionChatTurn(session, 'again', { profile });
assert.ok(!session.messages[1].llmContent.includes('<touch>'));
assert.equal(session.messages[0].llmContent, first);
assert.equal(JSON.stringify(getAllTools()), tools);
assert.equal(takeTouches('never'), '');

// The react tool: only known gestures, short words
assert.ok(getAllTools().some((t) => t.function.name === 'react'));
assert.deepEqual(await runTool('react', { feeling: 'laugh', say: 'ha' }), { ok: true, feeling: 'laugh', say: 'ha' });
assert.equal((await runTool('react', { feeling: 'constructor' })).feeling, 'nod');
assert.equal(cleanFeeling('__proto__'), 'nod');
assert.ok(cleanSay('x'.repeat(500)).length <= 70);

rmSync(dir, { recursive: true, force: true });
console.log('poke: ok');
process.exit(0);
