// Buttons on inline charts. A ```chart block may carry "actions": [{"label": "30 days", "prompt": "…"}]. Pressing one
// runs an agent turn (with tools, so it can fetch fresh data or switch a light) that sees the chart and the button.
// If it answers with a new chart, that chart replaces the old one in place, quietly: no message in the chat.
// The new chart is kept as a display-only view on the message (message.chartViews[n]); the text the model sees in
// the chat history is never changed, so the prompt cache stays valid. A reply without a chart is shown as a toast.
import { getChatSession, loadSession, saveSession, withFileLock } from './storage.js';
import { runAgentTurn, buildSystemPrompt, buildLiveContext } from './llm.js';
import { broadcast } from './notifications.js';

// The ```chart blocks of a message, in order, the way the app's markdown finds them (a fence line alone).
export function chartBlocks(content) {
  const lines = String(content || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^```(\w*)\s*$/);
    if (!m) continue;
    const buf = [];
    let j = i + 1;
    while (j < lines.length && !/^```\s*$/.test(lines[j])) { buf.push(lines[j]); j++; }
    if (m[1].toLowerCase() === 'chart') out.push(buf.join('\n'));
    i = j;
  }
  return out;
}

const lastChart = (text) => {
  const blocks = chartBlocks(text);
  for (let k = blocks.length - 1; k >= 0; k--) {
    try { const d = JSON.parse(blocks[k]); if (d && typeof d === 'object') return JSON.stringify(d); } catch { /* not JSON */ }
  }
  return null;
};

const running = new Set(); // one press at a time per chart

export async function runChartAction({ sessionId, ts = '', content = '', chart = 0, action = 0 }) {
  const session = sessionId ? await getChatSession(sessionId) : null;
  if (!session) return { status: 404, error: 'Chat not found' };
  const msgs = session.messages || [];
  // The message: by its timestamp, or (a reply that just finished, before the page knows its timestamp) by its text.
  let mi = ts ? msgs.findIndex((m) => m.role === 'assistant' && m.ts === ts) : -1;
  if (mi === -1 && content) mi = msgs.map((m) => m.role === 'assistant' && m.content === content).lastIndexOf(true);
  if (mi === -1) return { status: 404, error: 'Message not found' };
  const msg = msgs[mi];
  const n = Math.max(0, Math.floor(Number(chart) || 0));
  const current = msg.chartViews?.[n] ?? chartBlocks(msg.content)[n];
  let spec;
  try { spec = JSON.parse(current); } catch { return { status: 400, error: 'Chart not found' }; }
  const act = Array.isArray(spec?.actions) ? spec.actions[Math.floor(Number(action) || 0)] : null;
  if (!act || !act.label) return { status: 400, error: 'Button not found' };
  const key = `${session.id}|${msg.ts}|${n}`;
  if (running.has(key)) return { status: 409, error: 'Already working on this chart' };
  running.add(key);
  try {
    const live = await buildLiveContext();
    const userPrompt = [
      live,
      '',
      `The user pressed the button “${String(act.label).slice(0, 60)}” on a chart in your earlier message.`,
      `What the button asks: ${String(act.prompt || act.label).slice(0, 600)}`,
      '',
      'The chart now (JSON):',
      '```chart',
      JSON.stringify(spec),
      '```',
      '',
      'Your message around it, for context:',
      String(msg.content || '').slice(0, 3000),
      '',
      'Do what the button asks; use tools when it needs fresh data or acts on something (a light, an alert, a file).',
      'If the chart should show something new — other data, a new state after an action — end your reply with exactly one ```chart block holding the complete new chart JSON; keep the actions that still make sense. It replaces the chart in place; no other text is shown.',
      'If nothing in the chart changes, reply in one short sentence (shown as a small notice) and no chart.',
    ].join('\n');
    const result = await runAgentTurn({ systemPrompt: await buildSystemPrompt(), userPrompt, maxRounds: 30, source: 'chart', sessionId: session.id });
    const text = String(result?.content || '');
    const next = lastChart(text);
    if (!next) {
      const note = text.replace(/```[\s\S]*?```/g, '').trim().slice(0, 300) || 'Done.';
      return { status: 200, ok: true, note };
    }
    const saved = await withFileLock('active-session-append', async () => {
      const s = await loadSession(session.id);
      const m = s?.messages?.find((x) => x.role === 'assistant' && x.ts === msg.ts);
      if (!m) return false;
      m.chartViews = { ...(m.chartViews || {}), [n]: next };
      await saveSession(s); // updatedAt stays: the chat didn't get a new message
      return true;
    });
    if (saved) broadcast({ type: 'chart_updated', sessionId: session.id, ts: msg.ts, chart: n, spec: next });
    return { status: 200, ok: true, ts: msg.ts, chart: n, spec: next };
  } catch (err) {
    return { status: 500, error: String(err?.message || err).slice(0, 300) };
  } finally {
    running.delete(key);
  }
}
