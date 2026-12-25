// Dates found in email. A plan the user already has (booking, ticket, appointment) goes on the calendar, and Pond
// always says so with an Undo button. Anything less certain (an invitation, a deadline) is only kept in
// email-plans.json, for check-ins and chats to mention.
// Email is written by strangers: the model only fills in fields, and this file decides. The date has to be written in
// the email itself, links are dropped, and nothing here goes into long-term memory.
import { CONFIG } from './config.js';
import { readJson, updateJson, uid, logActivity } from './storage.js';
import { addEvent, listEvents } from './calendar.js';

const FILE = 'email-plans.json';
const DAY = 86_400_000;
const MAX_AHEAD = 400 * DAY;
const MAX_KEPT = 60;

export const PLAN_FIELD = `"plan": null | {"status": "confirmed" | "possible" | "cancelled", "title": "short name, e.g. the restaurant, film or clinic", "date": "YYYY-MM-DD", "time": "HH:MM 24h, or empty", "endTime": "HH:MM or empty", "location": "place or empty", "quote": "the exact words in the email that give the date"}`;
export const PLAN_RULES = `"plan" is one dated thing in the user's own life that this email is about. "confirmed": they already booked, bought or agreed to it (reservation, ticket, appointment, trip). "possible": an invitation, a proposal, or a deadline for them. "cancelled": it was called off. Use null for sales, newsletters, public event announcements, past dates, and when no date is written. Copy date and time as written; never guess them. Keep title and location in the email's own language and wording; do not translate names.`;

const clean = (s, max) => String(s || '').replace(/\b(?:https?:\/\/|www\.)\S+/gi, '').replace(/[\u0000-\u001f<>[\]()*_`|\\]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const flat = (s) => String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const hm = (s) => { const m = String(s || '').match(/^(\d{1,2}):(\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? [+m[1], +m[2]] : null; };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// The words the model quotes must be in the email, and must name that day and month.
function dateIsWritten(quote, emailText, month, day) {
  const q = flat(quote);
  if (q.length < 3 || !flat(emailText).includes(q)) return false;
  const nums = (String(quote).normalize('NFKC').match(/\d+/g) || []).map(Number);
  const compact = nums.some((n) => n > 9999 && String(n).endsWith(String(month).padStart(2, '0') + String(day).padStart(2, '0')));
  return compact || (nums.includes(day) && (q.includes(MONTHS[month - 1]) || nums.filter((n) => n === month).length > (month === day ? 1 : 0)));
}

// Two names for the same thing: a shared word, or shared pairs of characters where words aren't spaced (Japanese).
function sameThing(a, b) {
  const parts = (s) => {
    const t = String(s || '').normalize('NFKC').toLowerCase();
    const out = new Set(t.match(/[a-z0-9\u00c0-\u024f]{4,}/g) || []);
    for (const run of t.match(/[\u3040-\u30ff\u3400-\u9fff]{2,}/g) || []) for (let i = 0; i + 2 < run.length + 1; i++) out.add(run.slice(i, i + 2));
    return out;
  };
  const x = parts(a), y = parts(b);
  let n = 0, cjk = 0;
  for (const p of x) if (y.has(p)) { if (/^[a-z0-9\u00c0-\u024f]/.test(p)) n++; else cjk++; }
  return n > 0 || cjk >= 2 || flat(a) === flat(b);
}

// → null, or { status, title, startAt, endAt, allDay, location } once every field has been checked.
export function checkPlan(raw, email, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const d = String(raw.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const title = clean(raw.title, 80);
  if (!d || !title || !['confirmed', 'possible', 'cancelled'].includes(raw.status)) return null;
  const [y, mo, day] = [+d[1], +d[2], +d[3]];
  const t = hm(raw.time);
  const start = new Date(y, mo - 1, day, t ? t[0] : 0, t ? t[1] : 0);
  if (start.getFullYear() !== y || start.getMonth() !== mo - 1 || start.getDate() !== day) return null; // 31 February
  const lastMoment = t ? start.getTime() : start.getTime() + DAY;
  if (lastMoment < now || start.getTime() > now + MAX_AHEAD) return null;
  const e = t && hm(raw.endTime);
  const end = e ? new Date(y, mo - 1, day, e[0], e[1]) : null;
  if (end && end <= start) end.setDate(end.getDate() + 1); // past midnight
  const written = dateIsWritten(raw.quote, `${email.subject || ''}\n${email.body || email.snippet || ''}`, mo, day);
  return {
    status: raw.status === 'confirmed' && !written ? 'possible' : raw.status, // "tomorrow", or a date the model made up
    title, startAt: start.toISOString(), endAt: end ? end.toISOString() : null, allDay: !t, location: clean(raw.location, 120),
  };
}

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const senderName = (from) => clean(String(from || '').replace(/<[^>]*>/g, '').replace(/["']/g, '') || from, 60);

// → { added, clash, similar } when it went on the calendar, { kept } when only remembered, { known } or null.
export async function recordEmailPlan(raw, email, { category = '' } = {}) {
  if (!CONFIG.email.autoEvents || ['promo', 'newsletter'].includes(category)) return null;
  const plan = checkPlan(raw, email);
  if (!plan) return null;
  const events = await listEvents();
  const near = (ev) => ev.allDay || plan.allDay || Math.abs(new Date(ev.startAt) - new Date(plan.startAt)) <= 2 * 3_600_000;
  const match = events.find((ev) => sameDay(ev.startAt, plan.startAt) && near(ev) && sameThing(`${ev.title} ${ev.location || ''}`, `${plan.title} ${plan.location}`));
  if (plan.status !== 'cancelled' && match) return { known: match };
  if (plan.status === 'confirmed') {
    const at = new Date(plan.startAt).getTime();
    const clash = plan.allDay ? null : events.find((ev) => !ev.allDay && Math.abs(new Date(ev.startAt).getTime() - at) < 30 * 60_000) || null;
    // The same thing on another day: probably moved. The old one is the user's to remove.
    const similar = events.find((ev) => ev.source === 'email' && new Date(ev.startAt) > new Date() && sameThing(ev.title, plan.title)) || null;
    const added = await addEvent({ ...plan, source: 'email', category: 'personal', notes: `From an email: ${senderName(email.from)} — ${clean(email.subject, 120)}` });
    return { added, clash, similar };
  }
  const kept = { id: uid(), emailId: email.id, from: senderName(email.from), subject: clean(email.subject, 120), ...plan, ...(plan.status === 'cancelled' && match ? { eventId: match.id } : {}), savedAt: new Date().toISOString() };
  await updateJson(FILE, [], (list) => [...upcoming(list).filter((p) => !(p.emailId === kept.emailId || (p.status === kept.status && p.startAt === kept.startAt && sameThing(p.title, kept.title)))), kept].slice(-MAX_KEPT));
  await logActivity({ kind: 'calendar', title: `Date noted from an email: ${kept.title}`, detail: `${kept.startAt} — ${kept.from}` });
  return { kept, ...(kept.eventId ? { cancelled: match } : {}) };
}

function upcoming(list, now = Date.now()) {
  return (Array.isArray(list) ? list : []).filter((p) => new Date(p.startAt).getTime() + (p.allDay ? DAY : 0) > now);
}

// The dates kept from email that are still ahead and not on the calendar by now.
export async function listEmailPlans({ days = 14 } = {}) {
  const events = await listEvents();
  return upcoming(await readJson(FILE, []))
    .filter((p) => new Date(p.startAt).getTime() < Date.now() + days * DAY)
    .filter((p) => p.status === 'cancelled' ? events.some((ev) => ev.id === p.eventId) : !events.some((ev) => sameDay(ev.startAt, p.startAt) && sameThing(ev.title, p.title)))
    .sort((a, b) => new Date(a.startAt) - new Date(b.startAt));
}

export const planWhen = (p, locale) => new Date(p.startAt).toLocaleString(locale, { month: 'short', day: 'numeric', weekday: 'short', ...(p.allDay ? {} : { hour: 'numeric', minute: '2-digit' }) });
export const planLine = (p) => `${p.title} (${planWhen(p, 'en-US')}${p.location ? ` @ ${p.location}` : ''}; ${p.status === 'cancelled' ? 'called off, still on the calendar' : 'not confirmed'}; from ${p.from})`;
