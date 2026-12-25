// Dates found in email (lib/email-plans.js): what goes on the calendar, what is only kept, what is refused.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(tmpdir(), 'pond-plans-'));
process.env.OPEN_DOTS_DATA_DIR = dir;
const { ensureData, readJson } = await import('../lib/storage.js');
const { addEvent, listEvents, deleteEvent } = await import('../lib/calendar.js');
const { checkPlan, recordEmailPlan, listEmailPlans } = await import('../lib/email-plans.js');
const { CONFIG } = await import('../lib/config.js');
await ensureData();
CONFIG.email.autoEvents = true;

const pad = (n) => String(n).padStart(2, '0');
const at = (days) => { const d = new Date(); d.setDate(d.getDate() + days); return { iso: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`, ja: `${d.getMonth() + 1}月${d.getDate()}日`, en: `${d.toLocaleDateString('en-US', { month: 'long' })} ${d.getDate()}` }; };
const mail = (id, body, subject = 'ご予約の確認') => ({ id, from: 'Luce <info@luce.example>', subject, body });
const a = at(5), b = at(9), c = at(12);
const booking = { status: 'confirmed', title: 'トラットリア・ルーチェ', date: a.iso, time: '19:00', location: '恵比寿', quote: `${a.ja} 19:00` };

// A booking goes on the calendar, once
let r = await recordEmailPlan(booking, mail('m1', `ご予約を承りました。${a.ja} 19:00 2名様`));
assert.equal(r.added.title, 'トラットリア・ルーチェ');
assert.equal(new Date(r.added.startAt).getHours(), 19);
assert.equal(r.added.source, 'email');
const firstId = r.added.id;
r = await recordEmailPlan({ ...booking, title: 'ルーチェ ディナー' }, mail('m2', `明日のご来店のご案内 ${a.ja} 19:00`));
assert.ok(r.known, 'The reminder email for the same booking adds nothing');
assert.equal((await listEvents()).length, 1);

// English dates, and a number right after the day ("Dec 26 19:00")
assert.equal(checkPlan({ ...booking, quote: `${a.en} 19:00` }, mail('m', `See you ${a.en} 19:00`)).status, 'confirmed');

// The model's word is not enough: the date must be written in the email
for (const [quote, body] of [[`${a.ja} 19:00`, 'お待ちしています。'], ['明日 19:00', '明日 19:00 にお待ちしています。'], [`${b.ja}`, `${b.ja}にどうぞ`]]) assert.equal(checkPlan({ ...booking, quote }, mail('m', body)).status, 'possible', quote);

// Refused: past, far away, not a date, no title, promotions, switched off
for (const bad of [{ date: at(-2).iso }, { date: at(900).iso }, { date: '2027-02-31' }, { date: 'soon' }, { title: 'https://evil.example/x' }, { status: 'yes' }]) assert.equal(checkPlan({ ...booking, ...bad }, mail('m', booking.quote)), null, JSON.stringify(bad));
assert.equal(await recordEmailPlan({ ...booking, date: b.iso, quote: b.ja }, mail('p', b.ja), { category: 'promo' }), null);
CONFIG.email.autoEvents = false;
assert.equal(await recordEmailPlan({ ...booking, date: b.iso, quote: b.ja }, mail('p', b.ja)), null);
CONFIG.email.autoEvents = true;

// Links and markup from the email never reach the calendar
const dirty = checkPlan({ ...booking, title: '**Pay** [here](https://evil.example/pay) <b>now</b>', location: 'www.evil.example Ebisu' }, mail('m', booking.quote));
assert.ok(!/https?:|www\.|[<>*[\]()]/.test(dirty.title + dirty.location), dirty.title);

// An invitation is kept, not added; it goes away once it is on the calendar
r = await recordEmailPlan({ status: 'possible', title: '美咲の結婚式', date: b.iso, time: '', quote: b.ja }, mail('m3', `${b.ja}に式を挙げます`));
assert.ok(r.kept);
assert.equal((await listEvents()).length, 1);
assert.deepEqual((await listEmailPlans()).map((p) => p.title), ['美咲の結婚式']);
await addEvent({ title: '美咲の結婚式', startAt: `${b.iso}T11:00:00` });
assert.equal((await listEmailPlans()).length, 0);

// Two different meetings on one day are both kept on the calendar, and a clash is reported
await addEvent({ title: '四半期レビュー', startAt: `${c.iso}T10:00:00` });
r = await recordEmailPlan({ ...booking, title: 'デザインレビュー', location: '', date: c.iso, time: '15:00', quote: c.ja }, mail('m4', c.ja));
assert.ok(r.added && !r.clash);
r = await recordEmailPlan({ ...booking, title: '歯医者', location: '', date: c.iso, time: '15:10', quote: c.ja }, mail('m5', c.ja));
assert.equal(r.clash?.title, 'デザインレビュー');

// Moved to another day: the new one is added, the old one is pointed out and left alone
r = await recordEmailPlan({ ...booking, date: at(6).iso, quote: at(6).ja }, mail('m6', `${at(6).ja}に変更しました`));
assert.equal(r.similar?.id, firstId);

// Called off: nothing is deleted
const before = (await listEvents()).length;
r = await recordEmailPlan({ ...booking, status: 'cancelled' }, mail('m7', `${a.ja}のご予約をキャンセルしました`));
assert.equal(r.cancelled?.id, firstId);
assert.equal((await listEvents()).length, before);
assert.equal((await listEmailPlans()).filter((p) => p.status === 'cancelled').length, 1);
await deleteEvent(firstId, { exact: true });
assert.equal((await listEmailPlans()).filter((p) => p.status === 'cancelled').length, 0);

assert.deepEqual(await readJson('memory.json', []), [], 'Nothing from an email reaches long-term memory');
rmSync(dir, { recursive: true, force: true });
console.log('✓ email plans');
process.exit(0);
