// tests/stateless-submit.test.mjs — Default --stateless CLI, zero config, zero ledger, dry-run

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as cfg from '../lib/config.mjs';
import { submitBundle } from '../core/lib/publish-engine.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('stateless: config.mjs falls back cleanly without config.yaml and disables implicit declareAi', () => {
  const missingHome = path.join(os.tmpdir(), `pk-no-home-${Date.now()}`);
  const prevHome = process.env.PUBLISH_KIT_HOME;
  const prevCfg = process.env.PUBLISH_KIT_CONFIG;
  const prevOpCfg = process.env.OP_CONFIG_PATH;
  const prevSt = process.env.OP_STATELESS;
  const prevArgs = globalThis.__OP_ARGS__;
  try {
    delete globalThis.__OP_ARGS__;
    delete process.env.PUBLISH_KIT_CONFIG;
    delete process.env.OP_CONFIG_PATH;
    process.env.PUBLISH_KIT_HOME = missingHome;
    process.env.OP_STATELESS = '1';
    cfg.reload();
    assert.equal(cfg.isStateless(), true);
    assert.equal(cfg.declareAi(), false);
    assert.equal(cfg.bool('shipinhao', 'hide_location'), false);
    assert.equal(cfg.hint('wechat', 'app_id'), '');
  } finally {
    if (prevHome === undefined) delete process.env.PUBLISH_KIT_HOME; else process.env.PUBLISH_KIT_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.PUBLISH_KIT_CONFIG; else process.env.PUBLISH_KIT_CONFIG = prevCfg;
    if (prevOpCfg === undefined) delete process.env.OP_CONFIG_PATH; else process.env.OP_CONFIG_PATH = prevOpCfg;
    if (prevSt === undefined) delete process.env.OP_STATELESS; else process.env.OP_STATELESS = prevSt;
    globalThis.__OP_ARGS__ = prevArgs;
    if (fs.existsSync(cfg.paths.CONFIG_PATH)) cfg.reload();
  }
});

test('stateless: submitBundle dry-run runs with inline body and leaves repo untouched', async () => {
  const example = path.join(ROOT, 'docs', 'publish.example.json');
  const res = await submitBundle({ bundlePath: example, stateless: true, dryRun: true, mode: 'review' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(fs.existsSync(path.join(ROOT, 'deliveries')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'ledger')), false);
});

test('stateless: publish-kit CLI smoke (version, schema list, validate, submit --dry-run)', () => {
  const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
  const ver = spawnSync(process.execPath, [cli, '--version', '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(ver.status, 0, ver.stderr);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(JSON.parse(ver.stdout).version, pkg.version);

  const sch = spawnSync(process.execPath, [cli, 'schema', 'list', '--json'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.equal(sch.status, 0, sch.stderr);
  assert.equal(JSON.parse(sch.stdout).count, 22);

  const sub = spawnSync(process.execPath, [cli, 'submit', 'docs/publish.example.json', '--dry-run', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(sub.status, 0, sub.stderr || sub.stdout);
  assert.equal(JSON.parse(sub.stdout).ok, true);
});
