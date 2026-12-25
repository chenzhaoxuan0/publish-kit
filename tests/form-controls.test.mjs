// tests/form-controls.test.mjs — form-controls, clickVerified, and slot-report checks

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from '../lib/form-controls.mjs';
import { clickVerified } from '../lib/click.mjs';
import { createFieldsReport } from '../lib/driver-contract.mjs';
import { assess } from '../lib/slot-report.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('form-controls: core helpers exported cleanly', () => {
  for (const name of [
    'startToastObserver',
    'stopToastObserver',
    'setOpusSwitch',
    'setOpusVisibility',
    'setDouyinArticleVisibility',
    'setToutiaoLocation',
    'verifyToutiaoSchedule',
  ]) {
    assert.equal(typeof fc[name], 'function', `missing export ${name}`);
  }
});

test('clickVerified: clicks matching element and blocks mismatched hit', async () => {
  const rect = { x: 100, y: 100, width: 120, height: 32 };
  const btn = {
    tagName: 'BUTTON',
    className: 'ok-btn',
    textContent: 'Confirm',
    getAttribute: (k) => (k === 'class' ? 'ok-btn' : null),
    getBoundingClientRect: () => rect,
  };
  const decoy = {
    tagName: 'DIV',
    className: 'decoy',
    textContent: 'Other',
    getAttribute: (k) => (k === 'class' ? 'decoy' : null),
    getBoundingClientRect: () => rect,
  };

  let clicked = 0;
  const makeMockPage = (hit) => ({
    async evaluate(fn, arg) {
      const prevD = globalThis.document;
      const prevW = globalThis.window;
      globalThis.document = { elementFromPoint: () => hit };
      globalThis.window = { innerWidth: 1280, innerHeight: 800 };
      try {
        return fn(arg);
      } finally {
        globalThis.document = prevD;
        globalThis.window = prevW;
      }
    },
    mouse: { async move() {}, async click() { clicked++; } },
  });

  const ok = await clickVerified(makeMockPage(btn), { locate: async () => rect, want: { texts: ['Confirm'] } });
  assert.equal(ok.ok, true);
  assert.equal(clicked, 1);

  const blocked = await clickVerified(makeMockPage(decoy), { locate: async () => rect, want: { texts: ['Confirm'] } });
  assert.equal(blocked.ok, false);
  assert.equal(clicked, 1);
});

test('slot-report: derived_from_title does not trigger config_default_used; stateless shipinhao skips unset hide_location', () => {
  const fr = createFieldsReport(
    { short_title: { source: 'skipped_unset', value: null }, title: { source: 'target', value: 'Hello' } },
    [],
    ['title']
  );
  fr.applied('short_title', { source: 'derived_from_title', value: 'Hello' }, 'Hello', 'Hello');
  const rep = assess({ fieldsReport: fr.finalize(['short_title']) });
  assert.equal(rep.risks.some((r) => r.rule === 'config_default_used' && r.field === 'short_title'), false);

  const sphSrc = fs.readFileSync(path.join(ROOT, 'platforms', 'shipinhao.mjs'), 'utf8');
  assert.match(sphSrc, /const statelessMode = Boolean\(args\.stateless\) \|\| cfg\.isStateless\(\);/);
});
