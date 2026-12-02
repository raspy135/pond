#!/usr/bin/env node
// Forgot Pond's login password? Run this on the computer running Pond:
//   node scripts/reset-password.mjs
// It makes a new password, shows it once, and signs out every device. The API token stays the same.
// Pond doesn't need a restart.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setPassword, generatePassword, passwordBanner } from '../lib/auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let port = 8787, lang = 'en';
try {
  const env = readFileSync(path.join(ROOT, '.env'), 'utf8');
  port = Number(env.match(/^PORT=(\d+)/m)?.[1]) || 8787;
  lang = /^POND_LANG=ja/m.test(env) ? 'ja' : 'en';
} catch { /* no .env */ }

const pw = generatePassword();
await setPassword(pw);
console.log(passwordBanner(pw, { port, lang }));
