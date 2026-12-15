import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OPEN_DOTS_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'pond-insights-'));
const ins = await import('../lib/insights.js');

test('parseReflection: returns null when found is false, missing evidence, or malformed', () => {
  assert.equal(ins.parseReflection({ found: false, reason: 'Nothing worth mentioning.' }), null);
  assert.equal(ins.parseReflection('{"found": false}'), null);
  assert.equal(ins.parseReflection('not json at all'), null);
  // Missing concrete evidence is rejected even if found=true
  assert.equal(ins.parseReflection({ found: true, title: 'Monitor deal', message: 'Your monitor might be cheaper now.', evidence: '' }), null);
  // Valid verified insight parses cleanly (including fenced JSON)
  const parsed = ins.parseReflection('```json\n{"found": true, "category": "purchase", "topicKey": "dell-u2723qe-price-drop", "title": "モニターが$120値下がり", "message": "先週買ったDell U2723QEが現在$479に値下がりしています。価格保証の対象か確認する価値ありです。", "evidence": "Order #1234 ($599 on Dec 7) vs current Dell.com price $479"}\n```');
  assert.equal(parsed.category, 'purchase');
  assert.equal(parsed.topicKey, 'dell u2723qe price drop');
  assert.equal(parsed.title, 'モニターが$120値下がり');
});

test('isDuplicateInsight: blocks repeats within 30 days (pending, delivered, or rejected), allows after expiry', () => {
  const nowMs = Date.UTC(2026, 11, 14, 20, 0, 0);
  const daysAgo = (d) => new Date(nowMs - d * 86_400_000).toISOString();
  const state = {
    pending: [{ topicKey: 'hokkaido camp', title: '北海道キャンプ連休' }],
    history: [
      { topicKey: 'monitor drop', title: 'モニター値下がり', status: 'delivered', at: daysAgo(5) },
      { topicKey: 'guitar friday', title: '金曜午後のギター練習', status: 'rejected', at: daysAgo(10) },
      { topicKey: 'old topic', title: '昔のネタ', status: 'rejected', at: daysAgo(45) },
    ],
  };
  assert.equal(ins.isDuplicateInsight({ topicKey: 'hokkaido-camp', title: '別のタイトル' }, state, nowMs), true);
  assert.equal(ins.isDuplicateInsight({ topicKey: 'other', title: 'モニター値下がり!' }, state, nowMs), true);
  assert.equal(ins.isDuplicateInsight({ topicKey: 'guitar friday', title: '金曜にギター' }, state, nowMs), true);
  assert.equal(ins.isDuplicateInsight({ topicKey: 'old topic', title: '昔のネタ' }, state, nowMs), false);
  assert.equal(ins.isDuplicateInsight({ topicKey: 'brand new', title: '新しい気づき' }, state, nowMs), false);
});

test('parseInsightVerdict: strictly accepts notify or silent and fails closed on anything else', () => {
  assert.equal(ins.parseInsightVerdict(null), null);
  assert.equal(ins.parseInsightVerdict({}), null);
  assert.equal(ins.parseInsightVerdict({ verdict: 'maybe', reason: 'unsure' }), null);
  assert.deepEqual(ins.parseInsightVerdict({ verdict: 'silent', reason: 'Too generic.' }), { verdict: 'silent', reason: 'Too generic.' });
  assert.deepEqual(ins.parseInsightVerdict({ verdict: 'notify', reason: 'Verified $120 price drop.' }), { verdict: 'notify', reason: 'Verified $120 price drop.' });
});

test('pickDueInsights: only delivers during daytime window (09:00–21:00) once deliverAfter passes', () => {
  const local = (h, m = 0) => new Date(2026, 11, 14, h, m, 0, 0).getTime();
  const iso = (h, m = 0) => new Date(local(h, m)).toISOString();
  const state = {
    pending: [
      { id: 'a', title: 'Due', deliverAfter: iso(13, 0) },
      { id: 'b', title: 'Later', deliverAfter: iso(16, 0) },
    ],
  };
  assert.deepEqual(ins.pickDueInsights(state, local(5, 30)), []);
  assert.deepEqual(ins.pickDueInsights(state, local(22, 0)), []);
  assert.deepEqual(ins.pickDueInsights(state, local(14, 0)).map((x) => x.id), ['a']);
  assert.deepEqual(ins.pickDueInsights(state, local(16, 30)).map((x) => x.id), ['a', 'b']);
});
