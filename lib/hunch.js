// A loose sense of what the user is up to: on a trip, out surfing, asleep. Nothing is tracked and no model is asked:
// Pond only gets the clues (what is on the calendar right now, how long they have been gone, what they said last) and
// makes a guess as a friend would. Nothing is saved either; it is read from the chats, so a deleted chat is gone here too.
import { loadSessionsIndex, loadSession } from './storage.js';

const AWAY_MS = 2 * 3_600_000; // a shorter break is not worth a remark
const LOOK_AT = 6;             // chats to look through, the most recently used first
const WORDS_MAX = 140;

const typed = (m) => m?.role === 'user' && !m.fromAgent && !m.cancelled && !m.toolImage && Date.parse(m.ts || '') > 0;
const lastTyped = (s) => (s && !s.subagent ? (s.messages || []).findLast(typed) : null);

// → { at, text } of the last thing the user wrote in any chat, or null. `current` is a chat already in memory.
export async function lastHeard(current = null) {
  let best = lastTyped(current) || null;
  const metas = ((await loadSessionsIndex()).sessions || [])
    .filter((m) => m.id !== current?.id && !String(m.title || '').startsWith('⚡')) // routine chats: not typed by the user
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  for (const meta of metas.slice(0, LOOK_AT)) {
    if (best && Date.parse(meta.updatedAt || 0) <= Date.parse(best.ts)) break;
    const m = lastTyped(await loadSession(meta.id));
    if (m && (!best || Date.parse(m.ts) > Date.parse(best.ts))) best = m;
  }
  if (!best) return null;
  const text = String(best.content || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return { at: Date.parse(best.ts), text: text.length > WORDS_MAX ? `${text.slice(0, WORDS_MAX - 1)}…` : text };
}

const ago = (ms) => { const h = Math.round(ms / 3_600_000); return h < 48 ? `${h}h` : `${Math.round(h / 24)} days`; };

// "9h ago (Sat 6:10 AM), saying: "…"", or '' when they were here a moment ago.
export async function awayClue(current = null, now = Date.now()) {
  const last = await lastHeard(current).catch(() => null);
  if (!last || now - last.at < AWAY_MS) return '';
  const when = new Date(last.at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return `${ago(now - last.at)} ago (${when})${last.text ? `, saying: "${last.text}"` : ''}`;
}

export const awayTag = async (current = null, now = Date.now()) => {
  const clue = await awayClue(current, now);
  return clue ? `<away>They last wrote ${clue}</away>` : '';
};
