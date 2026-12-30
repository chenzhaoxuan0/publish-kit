// tests/v26-cli-prep-and-skill.test.mjs — CLI integration tests for v2.6 spec/prep/count & install-skill
//
// 100% offline, zero browser, zero host-specific identifiers.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fixturePng } from '../core/tests/fixture-png.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TESTS_DIR, '..');
const BIN = path.join(ROOT, 'bin', 'publish-kit.mjs');
const INSTALL_BIN = path.join(ROOT, 'bin', 'install-skill.mjs');

function runCli(args, { cwd = ROOT } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15_000,
  });
}

function writeMp4Stub(filePath, minBytes = 110_000) {
  const header = Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom');
  const buf = minBytes > header.length ? Buffer.concat([header, Buffer.alloc(minBytes - header.length)]) : header;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function writePngStub(filePath, w = 160, h = 90) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, fixturePng(w, h));
}

test('CLI help includes spec, prep, and count commands', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\bspec\b/);
  assert.match(r.stdout, /\bprep\b/);
  assert.match(r.stdout, /\bcount\b/);
});

test('CLI spec: single target, CSV multi-target, and unknown target handling', () => {
  const single = runCli(['spec', 'zhihu.video', '--json']);
  assert.equal(single.status, 0, single.stderr || single.stdout);
  const sData = JSON.parse(single.stdout);
  assert.equal(sData.ok, true);
  assert.equal(sData.code, 'SPEC_OK');
  assert.equal(sData.exitCode, 0);
  assert.equal(sData.target, 'zhihu.video');
  assert.equal('page_controls' in sData, false);
  assert.equal(sData.cover_spec.slots[0].recommended_aspect, '16:9');

  const multi = runCli(['spec', 'bilibili.video,zhihu.video', '--json']);
  assert.equal(multi.status, 0, multi.stderr || multi.stdout);
  const mData = JSON.parse(multi.stdout);
  assert.equal(mData.ok, true);
  assert.equal(mData.code, 'SPEC_OK');
  assert.equal(mData.count, 2);
  assert.ok(mData.targets['bilibili.video']);
  assert.ok(mData.targets['zhihu.video']);

  const bad = runCli(['spec', 'nonexistent.target', '--json']);
  assert.equal(bad.status, 2);
  const bData = JSON.parse(bad.stdout);
  assert.equal(bData.ok, false);
  assert.equal(bData.code, 'UNKNOWN_TARGET');
});

test('CLI prep: 5-video min cover set, --format md, --override guard, and --emit-bundle validation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-cli-prep-'));
  try {
    // 1. 5 video platforms min cover set
    const rMin = runCli([
      'prep',
      '--targets',
      'bilibili.video,douyin.video,shipinhao.video,zhihu.video,weibo.video',
      '--mode',
      'min',
      '--json',
    ]);
    assert.equal(rMin.status, 0, rMin.stderr || rMin.stdout);
    const minData = JSON.parse(rMin.stdout);
    assert.equal(minData.ok, true);
    assert.equal(minData.code, 'PREP_OK');
    assert.equal(minData.title_rule.common_max_len, 16);
    assert.deepEqual(minData.title_rule.limiting_targets, ['shipinhao.video']);
    assert.deepEqual(minData.covers.files.map((f) => f.aspect).sort(), ['16:9', '3:4', '4:3']);

    // 2. --format md human-readable Markdown output
    const rMd = runCli([
      'prep',
      '--targets',
      'bilibili.video,zhihu.video',
      '--mode',
      'recommended',
      '--format',
      'md',
    ]);
    assert.equal(rMd.status, 0, rMd.stderr || rMd.stdout);
    assert.match(rMd.stdout, /# 上游备料清单/);
    assert.match(rMd.stdout, /## 1\. 标题规则/);
    assert.match(rMd.stdout, /## 2\. 封面最小出图集/);

    // 3. --override narrowing succeeds, relaxing is rejected with exit 2
    const narrowOv = path.join(tmp, 'override-narrow.json');
    fs.writeFileSync(narrowOv, JSON.stringify({ targets: { 'weibo.post': { limits: { images_max: 9 } } } }), 'utf8');
    const rNarrow = runCli(['prep', '--targets', 'weibo.post', '--override', narrowOv, '--json']);
    assert.equal(rNarrow.status, 0, rNarrow.stderr || rNarrow.stdout);

    const relaxOv = path.join(tmp, 'override-relax.json');
    fs.writeFileSync(relaxOv, JSON.stringify({ targets: { 'wechat.newspic': { limits: { title_max: 32 } } } }), 'utf8');
    const rRelax = runCli(['prep', '--targets', 'wechat.newspic', '--override', relaxOv, '--json']);
    assert.equal(rRelax.status, 2, rRelax.stderr || rRelax.stdout);
    const relaxData = JSON.parse(rRelax.stdout);
    assert.equal(relaxData.ok, false);
    assert.equal(relaxData.code, 'OVERRIDE_RELAX_FORBIDDEN');

    // 4. --emit-bundle emits valid v2 publish.json wired to shared cover path
    const bundlePath = path.join(tmp, 'bundle', 'publish.json');
    const rEmit = runCli([
      'prep',
      '--targets',
      'zhihu.video,bilibili.video,shipinhao.video',
      '--mode',
      'recommended',
      '--emit-bundle',
      bundlePath,
      '--json',
    ]);
    assert.equal(rEmit.status, 0, rEmit.stderr || rEmit.stdout);
    const emitData = JSON.parse(rEmit.stdout);
    assert.ok(fs.existsSync(bundlePath));
    const doc = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    assert.equal(doc.schema_version, '2.0');
    assert.equal(doc.targets['zhihu.video'].assets.cover, 'covers/cover-16x9.png');
    assert.equal(doc.targets['bilibili.video'].assets.cover_16x9, 'covers/cover-16x9.png');
    assert.equal(emitData.emit_bundle.targets.length, 3);

    const bDir = path.dirname(bundlePath);
    writeMp4Stub(path.join(bDir, 'media', 'clip.mp4'));
    writePngStub(path.join(bDir, 'covers', 'cover-16x9.png'), 160, 90);
    writePngStub(path.join(bDir, 'covers', 'cover-4x3.png'), 160, 120);
    writePngStub(path.join(bDir, 'covers', 'cover-3x4.png'), 120, 160);

    const rVal = runCli(['validate', bundlePath, '--json']);
    assert.equal(rVal.status, 0, rVal.stderr || rVal.stdout);
    assert.equal(JSON.parse(rVal.stdout).code, 'VALIDATE_OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI count: x.post CJKx2, wechat.newspic UTF-8 bytes, douyin.article UTF-16, shipinhao.video forbidden chars', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-cli-count-'));
  try {
    // 1. x.post CJKx2 weighted 280 limit
    const xOk = runCli(['count', '--target', 'x.post', '--text', '中'.repeat(140), '--json']);
    assert.equal(xOk.status, 0, xOk.stderr || xOk.stdout);
    const xOkData = JSON.parse(xOk.stdout);
    assert.equal(xOkData.ok, true);
    assert.equal(xOkData.code, 'COUNT_OK');
    assert.equal(xOkData.unit, 'x_weighted');
    assert.equal(xOkData.current, 280);
    assert.equal(xOkData.remaining, 0);

    const xOver = runCli(['count', '--target', 'x.post', '--text', '中'.repeat(141), '--json']);
    assert.equal(xOver.status, 11, xOver.stderr || xOver.stdout);
    const xOverData = JSON.parse(xOver.stdout);
    assert.equal(xOverData.ok, false);
    assert.equal(xOverData.code, 'COUNT_EXCEEDED');
    assert.equal(xOverData.current, 282);
    assert.equal(xOverData.remaining, -2);

    // 2. wechat.newspic UTF-8 advisory bytes via --file
    const wxFile = path.join(tmp, 'wx-body.txt');
    fs.writeFileSync(wxFile, '中'.repeat(900), 'utf8');
    const wx = runCli(['count', '--target', 'wechat.newspic', '--file', wxFile, '--field', 'body', '--json']);
    assert.equal(wx.status, 0, wx.stderr || wx.stdout);
    const wxData = JSON.parse(wx.stdout);
    assert.equal(wxData.ok, true);
    assert.equal(wxData.current, 900);
    assert.equal(wxData.current_bytes, 2700);
    assert.equal(wxData.advisory_max_bytes, 2678);
    assert.equal(wxData.advisory_bytes_exceeded, true);

    // 3. douyin.article title UTF-16 units (16 astral emojis = 32 UTF-16 units > 30)
    const dy = runCli(['count', '--target', 'douyin.article', '--field', 'title', '--text', '😀'.repeat(16), '--json']);
    assert.equal(dy.status, 11, dy.stderr || dy.stdout);
    const dyData = JSON.parse(dy.stdout);
    assert.equal(dyData.ok, false);
    assert.equal(dyData.unit, 'utf16_units');
    assert.equal(dyData.current, 32);

    // 4. shipinhao.video short_title forbidden chars
    const sph = runCli(['count', '--target', 'shipinhao.video', '--field', 'short_title', '--text', '测试#标题', '--json']);
    assert.equal(sph.status, 11, sph.stderr || sph.stdout);
    const sphData = JSON.parse(sph.stdout);
    assert.equal(sphData.ok, false);
    assert.equal(sphData.code, 'COUNT_EXCEEDED');
    assert.deepEqual(sphData.forbidden_chars_found, ['#']);

    // 5. Invalid args (both --file and --text)
    const bad = runCli(['count', '--target', 'x.post', '--file', wxFile, '--text', 'hi', '--json']);
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-skill: installs references/upstream-prep.md idempotently into Chinese+space isolated path', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-skill-inst-'));
  try {
    const dest = path.join(tmp, '测试 中文 空格', 'skills', 'publish-kit');

    const r1 = spawnSync(process.execPath, [INSTALL_BIN, '--dir', dest, '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r1.status, 0, r1.stderr || r1.stdout);
    const d1 = JSON.parse(r1.stdout);
    assert.equal(d1.ok, true);
    assert.equal(d1.installed[0].target, dest);

    const skillMd = path.join(dest, 'SKILL.md');
    const prepMd = path.join(dest, 'references', 'upstream-prep.md');
    const cmdsMd = path.join(dest, 'references', 'commands.md');
    assert.equal(fs.existsSync(skillMd), true);
    assert.equal(fs.existsSync(prepMd), true);
    assert.equal(fs.existsSync(cmdsMd), true);
    assert.match(fs.readFileSync(skillMd, 'utf8'), /Step 0 上游备料前置/);
    assert.match(fs.readFileSync(prepMd, 'utf8'), /全 22 目标封面比例与最小必填总表/);

    // Second run via publish-kit install-skill wrapper is idempotent
    const r2 = runCli(['install-skill', '--dir', dest, '--json']);
    assert.equal(r2.status, 0, r2.stderr || r2.stdout);
    const d2 = JSON.parse(r2.stdout);
    assert.equal(d2.ok, true);
    assert.equal(d2.installed[0].fileCount, d1.installed[0].fileCount);
    assert.equal(fs.existsSync(prepMd), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
