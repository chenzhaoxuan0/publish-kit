// tests/schema-and-validator.test.mjs — 22 SSOT target schemas & publish.json v2 validation

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTargets, getTargetSpec } from '../core/lib/schema-loader.mjs';
import { validateBundle } from '../core/lib/bundle-validator.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('schemas: 22 SSOT targets (19 auto + 3 manual) with rewritten platform scripts', () => {
  const targets = listTargets();
  assert.equal(targets.length, 22);
  const auto = targets.filter((t) => t.automation === 'auto');
  const manual = targets.filter((t) => t.automation !== 'auto');
  assert.equal(auto.length, 19);
  assert.equal(manual.length, 3);

  for (const item of auto) {
    const t = getTargetSpec(item.target);
    assert.ok(t?.script && t.script.startsWith('platforms/'), `expected rewritten script for ${item.target}, got ${t?.script}`);
    assert.ok(fs.existsSync(path.join(ROOT, t.script)), `missing driver file ${t.script}`);
  }

  const zv = getTargetSpec('zhihu.video');
  assert.equal(zv.assets.video.min_bytes, 102400);
  assert.equal(zv.assets.cover.aspect, '16:9');
});

test('validator: docs/publish.example.json v2 single-file validates cleanly', () => {
  const example = path.join(ROOT, 'docs', 'publish.example.json');
  const res = validateBundle(example, { stateless: true });
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

test('validator: negative cases catch path traversal and missing required body', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-val-neg-'));
  try {
    const p1 = path.join(tmp, 'missing-body.json');
    fs.writeFileSync(p1, JSON.stringify({ schema_version: '2.0', targets: { 'toutiao.post': { enabled: true, fields: {} } } }));
    const r1 = validateBundle(p1, { stateless: true });
    assert.equal(r1.ok, false);
    assert.ok(r1.issues.length > 0);

    const p2 = path.join(tmp, 'escape.json');
    fs.writeFileSync(
      p2,
      JSON.stringify({
        schema_version: '2.0',
        targets: { 'zhihu.video': { enabled: true, assets: { video: '../outside.mp4' }, fields: { body: 'hi' } } },
      })
    );
    const r2 = validateBundle(p2, { stateless: true });
    assert.equal(r2.ok, false);
    assert.ok(r2.issues.some((i) => /path|traversal|escape|outside/i.test(`${i.rule} ${i.fix_hint} ${i.actual}`)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
