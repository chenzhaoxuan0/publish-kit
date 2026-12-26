// tests/scaffold-target.test.mjs — Temp-dir isolated tests for scaffold-target & CLI delegation

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scaffoldTarget } from '../core/scaffold-target.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS_DIR, '..');
const BIN = path.join(ROOT, 'bin', 'publish-kit.mjs');

function makeTempKitRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-scaffold-'));
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'platforms'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'schemas', 'targets'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'lib', 'driver-contract.mjs'), '// stub\n', 'utf8');
  return dir;
}

test('scaffoldTarget dry-run plans 3 files without writing in publish-kit layout', () => {
  const tmp = makeTempKitRoot();
  try {
    const res = scaffoldTarget({
      target: 'demo.post',
      url: 'https://example.invalid/editor',
      outDir: tmp,
      dryRun: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.layout, 'publish-kit');
    assert.equal(res.dryRun, true);
    assert.equal(res.files.length, 3);
    for (const f of res.files) {
      assert.equal(fs.existsSync(path.join(tmp, f.path)), false, `dry-run must not write ${f.path}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('scaffoldTarget writes schema, driver, and test safely and rejects overwrite without --force', () => {
  const tmp = makeTempKitRoot();
  try {
    const res = scaffoldTarget({
      target: 'demo.post',
      slot: 'demo-post',
      url: 'https://example.invalid/editor',
      outDir: tmp,
    });
    assert.equal(res.ok, true);
    assert.equal(res.layout, 'publish-kit');

    const schemaPath = path.join(tmp, 'schemas', 'targets', 'demo.post.json');
    const driverPath = path.join(tmp, 'platforms', 'demo-post.mjs');
    const testPath = path.join(tmp, 'tests', 'demo-post-scaffold.test.mjs');
    assert.equal(fs.existsSync(schemaPath), true);
    assert.equal(fs.existsSync(driverPath), true);
    assert.equal(fs.existsSync(testPath), true);

    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    assert.equal(schema.target, 'demo.post');
    assert.equal(schema.script, 'platforms/demo-post.mjs');

    const driver = fs.readFileSync(driverPath, 'utf8');
    assert.match(driver, /clickVerified/);
    assert.match(driver, /verifySchedule/);
    assert.doesNotMatch(driver, /page\.mouse\.click\(/);

    const syn = spawnSync(process.execPath, ['--check', driverPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(syn.status, 0, syn.stderr);

    const again = scaffoldTarget({ target: 'demo.post', slot: 'demo-post', url: 'https://example.invalid/editor', outDir: tmp });
    assert.equal(again.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('publish-kit CLI delegates scaffold-target --help and --dry-run --json', () => {
  const tmp = makeTempKitRoot();
  try {
    const help = spawnSync(process.execPath, [BIN, 'scaffold-target', '--help'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /scaffold-target/);

    const dry = spawnSync(
      process.execPath,
      [BIN, 'scaffold-target', 'sample.video', '--out-dir', tmp, '--dry-run', '--json'],
      { cwd: ROOT, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(dry.status, 0, dry.stderr);
    const parsed = JSON.parse(dry.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.target, 'sample.video');
    assert.equal(parsed.dryRun, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
