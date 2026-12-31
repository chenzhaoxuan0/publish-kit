#!/usr/bin/env node
// tests/run-all.mjs — Cross-platform Node 18/20/22 offline test runner

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS_DIR, '..');

const SUITES = [
  'core/tests/v26-prep-and-ssot.test.mjs',
  'core/tests/asset-isolation.test.mjs',
  'core/tests/attempt-receipts-transport.test.mjs',
  'core/tests/chrome-contract.test.mjs',
  'core/tests/chrome-routing.test.mjs',
  'core/tests/pk235-receipts-isolation.test.mjs',
  'core/tests/target-preflight.test.mjs',
  'tests/target-doctor.test.mjs',
  'tests/desensitize.test.mjs',
  'tests/schema-and-validator.test.mjs',
  'tests/stateless-submit.test.mjs',
  'tests/form-controls.test.mjs',
  'tests/zhihu-video.test.mjs',
  'tests/zhihu-video-ad-recovery.test.mjs',
  'tests/config-userdir-fallback.test.mjs',
  'tests/scaffold-target.test.mjs',
  'tests/init-and-api-channels.test.mjs',
  'tests/v26-cli-prep-and-skill.test.mjs',
];

let failed = 0;
const t0 = Date.now();
console.log(`Running ${SUITES.length} publish-kit offline test suites...\n`);

for (let i = 0; i < SUITES.length; i++) {
  const rel = SUITES[i];
  const abs = path.join(ROOT, rel);
  const s0 = Date.now();
  const r = spawnSync(process.execPath, [abs], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  const ms = Date.now() - s0;
  const ok = r.status === 0;
  if (!ok) failed++;
  console.log(`  [${i + 1}/${SUITES.length}] ${ok ? 'PASS' : 'FAIL'}  ${rel} (${ms}ms)`);
  if (!ok) {
    const lines = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split(/\r?\n/);
    const maxLines = 200;
    const shown = lines.length > maxLines ? [...lines.slice(0, maxLines), `... (${lines.length - maxLines} more lines truncated)`] : lines;
    for (const line of shown) console.log(`         | ${line}`);
  }
}

console.log(`\nSummary: ${SUITES.length - failed}/${SUITES.length} suites passed (${failed} failed) in ${((Date.now() - t0) / 1000).toFixed(2)}s`);
process.exit(failed === 0 ? 0 : 1);
