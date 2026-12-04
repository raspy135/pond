// Part of `npm run check`: every tool runTool handles must be in the tool list the model sees.
// (Uses a throwaway data folder so the check never touches the real one.)
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OPEN_DOTS_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'pond-check-'));
const { toolsMissingDefinition } = await import('../lib/tools.js');
const missing = toolsMissingDefinition();
if (missing.length) {
  console.error(`check-tools: handled in runTool but missing from BASE_TOOLS: ${missing.join(', ')}`);
  process.exit(1);
}
console.log('check-tools: ok');
process.exit(0);
