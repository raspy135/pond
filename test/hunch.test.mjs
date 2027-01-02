// What Pond is told about what the user is up to (lib/hunch.js): events under way, how long they were gone, last words.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pond-hunch-'));
process.env.OPEN_DOTS_DATA_DIR = dir;
const { ensureData, createSession, saveSession, saveSessionsIndex, loadSessionsIndex, deleteSession } = await import('../lib/storage.js');
const { addEvent, listEvents, isUnderway } = await import('../lib/calendar.js');
const { awayTag, awayClue } = await import('../lib/hunch.js');
const { prepareSessionChatTurn, buildContextMap, buildStaticSystemPrompt } = await import('../lib/llm.js');
await ensureData();

const H = 3_600_000, iso = (h) => new Date(Date.now() + h * H).toISOString();
const put = async (title, messages, extra = {}) => {
  const s = { ...(await createSession(title)), messages, ...extra };
  await saveSession(s);
  const idx = await loadSessionsIndex();
  idx.sessions.find((m) => m.id === s.id).updatedAt = messages.at(-1)?.ts || iso(0);
  await saveSessionsIndex(idx);
  return s;
};

// A trip stays visible after its first hour; what is over does not
await addEvent({ title: 'Trip to Kyoto', startAt: iso(-30), endAt: iso(40), location: 'Kyoto' });
await addEvent({ title: 'Old dinner', startAt: iso(-5), endAt: iso(-3) });
await addEvent({ title: 'Lunch', startAt: iso(20) });
assert.deepEqual((await listEvents({ upcomingOnly: true })).map((e) => e.title), ['Trip to Kyoto', 'Lunch']);
assert.ok(isUnderway({ startAt: iso(-10), allDay: true }) && !isUnderway({ startAt: iso(-25), allDay: true }));
assert.ok(!isUnderway({ startAt: iso(-2) }) && !isUnderway({ startAt: iso(1) }));
const map = await buildContextMap();
assert.match(map.now, /On the calendar right now:\n- Trip to Kyoto @ Kyoto/);
assert.ok(!map.events.includes('Kyoto') && map.events.includes('Lunch'));

// Nobody has written yet; then the last words, from whichever chat they were in
assert.equal(await awayTag(), '');
const sea = await put('Sea', [{ role: 'user', content: '海行ってくる <b>', ts: iso(-5) }, { role: 'assistant', content: 'Have fun', proactive: true, ts: iso(-1) }]);
await put('⚡ Routine', [{ role: 'user', content: 'ROUTINE', ts: iso(-3) }]);
await put('Goal', [{ role: 'user', content: 'older', ts: iso(-9) }, { role: 'user', content: 'GOAL', fromAgent: 'goal', ts: iso(-3) }]);
await put('Helper', [{ role: 'user', content: 'HELPER', ts: iso(-3) }], { subagent: { parentId: sea.id } });
assert.match(await awayClue(), /^5h ago \(.+\), saying: "海行ってくる b"$/);

// It rides on the first message after the break, not on the next one, and never in the system prompt
const sys = buildStaticSystemPrompt(), profile = { contextLength: 128000, vision: false };
const chat = await createSession();
await prepareSessionChatTurn(chat, 'auto', { profile, extra: { fromAgent: 'goal' } });
assert.ok(!chat.messages[0].llmContent.includes('<away>'), 'a turn Pond starts itself is not a return');
const msgs = await prepareSessionChatTurn(chat, 'ただいま', { profile });
assert.match(chat.messages[1].llmContent, /<\/now>\n<away>They last wrote 5h ago/);
assert.equal(chat.messages[1].content, 'ただいま');
assert.equal(msgs[0].content, sys);
await prepareSessionChatTurn(chat, 'again', { profile });
assert.ok(!chat.messages[2].llmContent.includes('<away>'));

// A deleted chat is forgotten
await deleteSession(chat.id);
await deleteSession(sea.id);
assert.match(await awayClue(), /^9h ago .+"older"$/);

rmSync(dir, { recursive: true, force: true });
console.log('hunch: ok');
process.exit(0);
