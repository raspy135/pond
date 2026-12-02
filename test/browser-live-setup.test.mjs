import test from 'node:test';
import assert from 'node:assert/strict';
import { addLiveView, PLAYWRIGHT_CONFIG } from '../lib/browser-setup.js';

const own = { name: 'browser', transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest', '--browser', 'chrome', '--output-dir', 'x'] };
const ext = { name: 'browser', transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest', '--extension', '--output-dir', 'x'] };

test('own window gets --config and --caps vision before --output-dir', () => {
  const [e] = addLiveView([own]);
  assert.deepEqual(e.args.slice(-6), ['--config', PLAYWRIGHT_CONFIG, '--caps', 'vision', '--output-dir', 'x']);
});

test('your Chrome (extension) gets --caps vision only', () => {
  const [e] = addLiveView([ext]);
  assert.ok(!e.args.includes('--config'));
  assert.deepEqual(e.args.slice(-4), ['--caps', 'vision', '--output-dir', 'x']);
});

test('already migrated entries are left alone', () => {
  const once = addLiveView([own, ext]);
  assert.equal(addLiveView(once), null);
});
