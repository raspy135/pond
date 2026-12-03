import test from 'node:test';
import assert from 'node:assert/strict';
import { noteBrowserResult } from '../lib/browser-page.js';
import { summarizeAction } from '../lib/sentinel.js';

const pageResult = (url, title) => ({ content: [{ type: 'text', text: `### Ran Playwright code\n...\n### Page\n- Page URL: ${url}\n- Page Title: ${title}\n` }] });

test('browser approval cards name the site, so two "Settings" tabs differ', () => {
  noteBrowserResult(pageResult('https://github.com/raspy135/pond/settings', 'Settings'));
  const a = summarizeAction('mcp_browser_browser_click', { element: 'Delete this repository', ref: 'e12' });
  noteBrowserResult(pageResult('https://mail.google.com/mail/u/0/#settings', 'Settings'));
  const b = summarizeAction('mcp_browser_browser_click', { element: 'Delete this repository', ref: 'e12' });
  assert.match(a, /github\.com/);
  assert.match(b, /mail\.google\.com/);
  assert.notEqual(a, b);
  assert.match(a, /Click “Delete this repository”/);
});

test('typing and forms say what changes', () => {
  noteBrowserResult(pageResult('https://example.com/account', 'Account'));
  assert.match(summarizeAction('mcp_browser_browser_type', { element: 'Email', text: 'me@example.com', submit: true }), /Type “me@example.com” into “Email” and submit/);
  assert.match(summarizeAction('mcp_browser_browser_fill_form', { fields: [{ name: 'Name' }, { name: 'Phone' }] }), /Fill in 2 fields: Name, Phone/);
});

test('other tools keep their summaries', () => {
  assert.match(summarizeAction('send_email', { to: 'a@b.c', subject: 'Hi' }), /Send email to a@b\.c/);
});
