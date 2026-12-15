// Running chat turns, owned by their *session* — not by the browser tab that started them.
// Every streamed event is buffered, so any view (after switching chats, reopening the window, or on
// another device) can attach to a running turn, replay its progress so far, and follow it live.
import { broadcast } from './notifications.js';

const turns = new Map();     // requestId -> turn
const bySession = new Map(); // sessionId -> requestId (at most one running turn per chat)
const MAX_EVENTS = 5000;

// Messages the user sends while a reply is running ("add to the running reply"): the reply picks them up at its next
// step — after its current tool calls, or before it would finish — instead of being stopped.
const injections = new Map(); // requestId -> [{ text, ts }]
export function queueInjection(sessionId, text) {
  const id = bySession.get(sessionId);
  const t = id && turns.get(id);
  if (!t || t.done || !t.acceptsInjections) return null;
  if (!injections.has(id)) injections.set(id, []);
  injections.get(id).push({ text: String(text), ts: new Date().toISOString() });
  return id;
}
export function takeInjections(requestId) {
  const list = injections.get(requestId) || [];
  injections.delete(requestId);
  return list;
}

// Stop buttons for turns that aren't /api/chat requests (sub-agents): requestId -> AbortController.
const aborters = new Map();
export function registerTurnAbort(requestId, ctrl) { aborters.set(requestId, ctrl); }
export function abortTurn(requestId) {
  const c = aborters.get(requestId);
  if (!c) return false;
  c.abort();
  aborters.delete(requestId);
  return true;
}

export function getRunningTurn(sessionId) {
  const id = bySession.get(sessionId);
  const t = id && turns.get(id);
  return t && !t.done ? { requestId: t.requestId, startedAt: t.startedAt, clientId: t.clientId, usage: t.usage || null } : null;
}

// Chats with a reply running right now (the sidebar marks them).
export function getRunningSessionIds() {
  return [...bySession.entries()].filter(([, id]) => turns.get(id) && !turns.get(id).done).map(([sid]) => sid);
}

// Called synchronously the instant a chat turn starts (so idle background LLM work aborts immediately on C=1 servers).
const startListeners = new Set();
export function onTurnStart(fn) { startListeners.add(fn); }

export function startTurn({ sessionId, requestId, clientId = null, acceptsInjections = false }) {
  const t = { sessionId, requestId, clientId, startedAt: Date.now(), events: [], subs: new Set(), done: false, acceptsInjections };
  turns.set(requestId, t);
  if (sessionId) bySession.set(sessionId, requestId);
  for (const fn of startListeners) { try { fn({ sessionId, requestId, clientId }); } catch { /* ignore */ } }
  broadcast({ type: 'turn_started', sessionId, requestId, clientId });
  return t;
}

export function pushTurnEvent(t, ev) {
  if (!t || t.done || !ev || ev.type === 'record') return;
  if (ev.type === 'error') t.error = String(ev.message || 'error');
  // The model server's count after the turn's latest request: the chat's real size while the turn runs.
  if (ev.type === 'usage') t.usage = { promptTokens: ev.promptTokens, completionTokens: ev.completionTokens || 0 };
  const last = t.events[t.events.length - 1];
  // Coalesce text deltas so the replay buffer stays small (viewers rebuild from the buffer anyway).
  if (last && (ev.type === 'token' || ev.type === 'reasoning') && last.type === ev.type) last.text += ev.text;
  else if (t.events.length < MAX_EVENTS) t.events.push({ ...ev });
  for (const fn of t.subs) { try { fn(ev); } catch { /* viewer gone */ } }
}

// Called after every reply ends (goals.js judges the reply and may start the next one).
const endListeners = new Set();
export function onTurnEnd(fn) { endListeners.add(fn); }

export function endTurn(t, status = 'done') {
  if (!t || t.done) return;
  t.done = true;
  t.status = status;
  for (const fn of t.subs) { try { fn({ type: 'done', status }); } catch { /* ignore */ } }
  t.subs.clear();
  if (bySession.get(t.sessionId) === t.requestId) bySession.delete(t.sessionId);
  aborters.delete(t.requestId);
  injections.delete(t.requestId);
  broadcast({ type: 'turn_finished', sessionId: t.sessionId, requestId: t.requestId, status });
  for (const fn of endListeners) { try { fn({ sessionId: t.sessionId, requestId: t.requestId, status, error: t.error || null }); } catch { /* ignore */ } }
  setTimeout(() => turns.delete(t.requestId), 60_000).unref?.(); // late attachers just reload the saved chat
}

// Attach a viewer: returns the buffered events so far + live updates via onEvent. null if unknown/finished.
export function attachTurn(requestId, onEvent) {
  const t = turns.get(requestId);
  if (!t) return null;
  if (t.done) return { replay: [], done: true, unsubscribe() {} };
  t.subs.add(onEvent);
  return { replay: t.events.map((e) => ({ ...e })), done: false, sessionId: t.sessionId, unsubscribe: () => t.subs.delete(onEvent) };
}
