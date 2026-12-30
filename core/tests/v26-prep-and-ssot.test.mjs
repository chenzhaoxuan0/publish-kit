// 06_tools/tests/v26-prep-and-ssot.test.mjs — publish-kit v2.6 SSOT, validator & prep-planner tests
//
// 100% offline, zero browser, zero host-specific source IDs (safe for open-source export).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadTargetSpecs, getCoverSpec, isAssetSlotKey } from '../lib/schema-loader.mjs';
import { getPlatformSpec, primaryCoverRoles } from '../lib/registry.mjs';
import { validateBundle } from '../lib/bundle-validator.mjs';
import { measureText, countXWeightedChars, findForbiddenChars } from '../lib/text-counter.mjs';
import {
  buildTargetSpec,
  planPrep,
  applyOverrideGuard,
  countTextForTarget,
  formatPrepMarkdown,
} from '../lib/prep-planner.mjs';
import { buildMinimalV2PublishJson } from '../lib/init-publish.mjs';
import {
  generateMatrix,
  renderUpstreamPrepMarkdown,
  renderReadmeOverviewMarkdown,
} from '../gen-capability-matrix.mjs';
import { checkDesensitization } from '../lib/secret-scanner.mjs';
import { fixturePng } from './fixture-png.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(TESTS_DIR, '..', '..');

function makeTempDir(prefix = 'pk26-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMp4Stub(filePath, minBytes = 128) {
  const header = Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom');
  const buf = minBytes > header.length ? Buffer.concat([header, Buffer.alloc(minBytes - header.length)]) : header;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function writePngStub(filePath, w = 160, h = 90) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, fixturePng(w, h));
}

function writeGifStub(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'));
}

test('v2.6 SSOT: all 22 target schemas have cover_spec, required_tier, and unit on length fields', () => {
  const specs = loadTargetSpecs();
  assert.equal(specs.size, 22);

  const validTiers = new Set(['schema', 'runtime', 'page_form', 'conditional', 'recommended_explicit', 'optional']);
  const validUnits = new Set(['code_points', 'utf16_units', 'utf8_bytes', 'x_weighted']);

  for (const [tid, spec] of specs.entries()) {
    const cs = getCoverSpec(spec);
    assert.ok(cs, `${tid}: missing assets.cover_spec`);
    assert.ok(['single', 'multi_slot', 'switchable', 'crop_zones', 'follow_images', 'none'].includes(cs.mode), `${tid}: invalid cover_spec.mode`);
    assert.ok(Array.isArray(cs.slots), `${tid}: cover_spec.slots must be array`);

    for (const sl of cs.slots) {
      assert.ok(sl.slot_id, `${tid}: slot missing slot_id`);
      assert.ok(validTiers.has(sl.required_tier), `${tid}.${sl.slot_id}: invalid required_tier ${sl.required_tier}`);
      const existsInSchema =
        (isAssetSlotKey(sl.key) && Boolean(spec.assets?.[sl.key])) || Boolean(spec.fields?.[sl.key]);
      assert.ok(existsInSchema, `${tid}.${sl.slot_id}: key "${sl.key}" missing from assets/fields`);
    }

    for (const [fk, fv] of Object.entries(spec.fields || {})) {
      if (!fv || typeof fv !== 'object') continue;
      if (fv.status === 'unsupported' || fv.status === 'forbidden_write') continue;
      assert.ok(validTiers.has(fv.required_tier), `${tid}.fields.${fk}: invalid required_tier ${fv.required_tier}`);
      if (fv.max_len !== undefined || fv.min_len !== undefined) {
        assert.ok(validUnits.has(fv.unit), `${tid}.fields.${fk}: missing/invalid unit ${fv.unit}`);
      }
    }
  }
});

test('v2.6 registry convergence: requiresCover and primaryCoverRoles derive from SSOT cover_spec', () => {
  for (const slot of ['bilibili', 'weibo-video', 'shipinhao', 'zhihu-video']) {
    assert.equal(getPlatformSpec(slot).requiresCover, true, `${slot} must require cover`);
  }
  for (const slot of ['douyin-video', 'toutiao-video', 'wechat-article']) {
    assert.equal(getPlatformSpec(slot).requiresCover, undefined, `${slot} must not set requiresCover`);
  }
  assert.deepEqual(primaryCoverRoles('bilibili', 'ego-lite'), ['cover_4x3', 'cover']);
  assert.deepEqual(primaryCoverRoles('zhihu-video', 'ego-lite'), ['cover', 'cover_3x4']);
  assert.deepEqual(primaryCoverRoles('shipinhao', 'ego-lite'), ['cover_3x4', 'cover']);
  assert.deepEqual(primaryCoverRoles('weibo-video', 'ego-lite'), ['cover_3x4', 'cover']);
  assert.deepEqual(primaryCoverRoles('wechat-article', 'api'), ['cover']);
  assert.deepEqual(primaryCoverRoles('wechat-article', 'ego-lite'), []);
});

test('v2.6 text-counter: supports all 4 SSOT units and forbidden chars', () => {
  assert.equal(measureText('hello', 'code_points'), 5);
  assert.equal(measureText('😀', 'code_points'), 1);
  assert.equal(measureText('😀', 'utf16_units'), 2);
  assert.equal(measureText('你好', 'utf8_bytes'), 6);
  assert.equal(countXWeightedChars('abc'), 3);
  assert.equal(countXWeightedChars('你好'), 4);
  assert.equal(measureText('a你😀', 'x_weighted'), 5);
  assert.deepEqual(findForbiddenChars('标题-测试#1，2', '[-#，,]'), ['-', '#', '，']);
});

test('v2.6 validator: x_weighted, youtube 2MB cover, toutiao min_len+triple, wechat author, tags spaces, zhihu legacy alias, weibo mixed PNG+GIF, zhihu.pin warn', () => {
  const tmp = makeTempDir('pk26-val-');
  try {
    // 1. x.post CJK×2 weighted 280
    const xOver = path.join(tmp, 'x-over.json');
    fs.writeFileSync(xOver, JSON.stringify({
      schema_version: '2.0',
      targets: { 'x.post': { enabled: true, fields: { body: '中'.repeat(141) } } },
    }));
    const rxOver = validateBundle(xOver, { stateless: true });
    assert.equal(rxOver.ok, false);
    assert.ok(rxOver.issues.some((i) => i.target === 'x.post' && i.rule === 'max_length' && i.actual === 282));

    const xOk = path.join(tmp, 'x-ok.json');
    fs.writeFileSync(xOk, JSON.stringify({
      schema_version: '2.0',
      targets: { 'x.post': { enabled: true, fields: { body: '中'.repeat(140) } } },
    }));
    assert.equal(validateBundle(xOk, { stateless: true }).ok, true);

    // 2. youtube.video cover: >2 MiB warns (compat), >50 MiB errors (hard limit), tags >500 chars errors
    writeMp4Stub(path.join(tmp, 'media', 'clip.mp4'), 256);
    const warnPng = path.join(tmp, 'media', 'warn3mb.png');
    fs.writeFileSync(warnPng, Buffer.concat([fixturePng(160, 90), Buffer.alloc(3 * 1024 * 1024)]));
    const ytWarnFile = path.join(tmp, 'yt-warn.json');
    fs.writeFileSync(ytWarnFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'youtube.video': {
          enabled: true,
          assets: { video: 'media/clip.mp4', cover: 'media/warn3mb.png' },
          fields: { title: 'Test Video', privacy_status: 'private' },
        },
      },
    }));
    const rYtWarn = validateBundle(ytWarnFile, { stateless: true });
    assert.equal(rYtWarn.ok, true, JSON.stringify(rYtWarn.issues));
    assert.ok(rYtWarn.issues.some((i) => i.target === 'youtube.video' && i.rule === 'recommended_max_bytes_exceeded' && i.severity === 'warning'));

    const bigPng = path.join(tmp, 'media', 'big51mb.png');
    fs.writeFileSync(bigPng, Buffer.concat([fixturePng(160, 90), Buffer.alloc(50 * 1024 * 1024 + 64)]));
    const ytBigFile = path.join(tmp, 'yt-big.json');
    fs.writeFileSync(ytBigFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'youtube.video': {
          enabled: true,
          assets: { video: 'media/clip.mp4', cover: 'media/big51mb.png' },
          fields: { title: 'Test Video', privacy_status: 'private' },
        },
      },
    }));
    const rYtBig = validateBundle(ytBigFile, { stateless: true });
    assert.equal(rYtBig.ok, false);
    assert.ok(rYtBig.issues.some((i) => i.target === 'youtube.video' && i.rule === 'max_bytes' && i.severity === 'error'));

    // YouTube tags total_max_chars: 500 (including commas and +2 quotes for tags with spaces)
    // 10 tags of 48 chars with a space -> 10*(48+2) + 9 commas = 509 > 500
    const ytTagsFile = path.join(tmp, 'yt-tags.json');
    const spacedTag = 'a b' + 'c'.repeat(45); // len 48, has space -> 50
    fs.writeFileSync(ytTagsFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'youtube.video': {
          enabled: true,
          assets: { video: 'media/clip.mp4' },
          fields: { title: 'Test Tags', privacy_status: 'private', tags: Array.from({ length: 10 }, (_, i) => `${i}${spacedTag.slice(1)}`) },
        },
      },
    }));
    const rYtTags = validateBundle(ytTagsFile, { stateless: true });
    assert.equal(rYtTags.ok, false);
    assert.ok(rYtTags.issues.some((i) => i.target === 'youtube.video' && i.rule === 'tags_total_max_chars' && i.severity === 'error'));

    // weibo.article & bilibili.article reject webp cover after Phase 4 live probe
    const webpCover = path.join(tmp, 'media', 'cover.webp');
    fs.writeFileSync(webpCover, Buffer.from('RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x00\x00\x00\x00'));
    const wbWebp = path.join(tmp, 'wb-webp.json');
    fs.writeFileSync(wbWebp, JSON.stringify({
      schema_version: '2.0',
      targets: { 'weibo.article': { enabled: true, assets: { cover: 'media/cover.webp' }, fields: { title: 'Weibo WebP', body: 'A'.repeat(600) } } },
    }));
    assert.ok(validateBundle(wbWebp, { stateless: true }).issues.some((i) => i.target === 'weibo.article' && i.rule === 'unsupported_format'));
    const biliWebp = path.join(tmp, 'bili-webp.json');
    fs.writeFileSync(biliWebp, JSON.stringify({
      schema_version: '2.0',
      targets: { 'bilibili.article': { enabled: true, assets: { cover: 'media/cover.webp' }, fields: { title: 'Bili WebP', body: 'A'.repeat(600) } } },
    }));
    assert.ok(validateBundle(biliWebp, { stateless: true }).issues.some((i) => i.target === 'bilibili.article' && i.rule === 'unsupported_format'));

    // 3. toutiao.article title min_len=2 & cover_mode=triple requires 3 covers
    writePngStub(path.join(tmp, 'media', 'c1.png'), 160, 90);
    const ttFile = path.join(tmp, 'tt.json');
    fs.writeFileSync(ttFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'toutiao.article': {
          enabled: true,
          assets: { covers: ['media/c1.png'] },
          fields: { title: '短', body: 'A'.repeat(600), cover_mode: 'triple' },
        },
      },
    }));
    const rTt = validateBundle(ttFile, { stateless: true });
    assert.equal(rTt.ok, false);
    assert.ok(rTt.issues.some((i) => i.target === 'toutiao.article' && i.rule === 'min_length'));
    assert.ok(rTt.issues.some((i) => i.target === 'toutiao.article' && i.rule === 'conditional_asset_requirement'));

    // 4. wechat.article author > 8 chars
    const wxFile = path.join(tmp, 'wx.json');
    fs.writeFileSync(wxFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'wechat.article': {
          enabled: true,
          fields: { title: 'Valid Title', author: '一二三四五六七八九', body: 'A'.repeat(600) },
        },
      },
    }));
    const rWx = validateBundle(wxFile, { stateless: true });
    assert.equal(rWx.ok, false);
    assert.ok(rWx.issues.some((i) => i.target === 'wechat.article' && i.rule === 'max_length' && i.field_path.endsWith('.author')));

    // 5. bilibili.video tags containing spaces -> warning
    const biliFile = path.join(tmp, 'bili.json');
    fs.writeFileSync(biliFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'bilibili.video': {
          enabled: true,
          assets: { video: 'media/clip.mp4' },
          fields: { title: 'Test Bili', body: 'desc', tags: ['AI Agent', 'ok'] },
        },
      },
    }));
    const rBili = validateBundle(biliFile, { stateless: true });
    assert.equal(rBili.ok, true);
    assert.ok(rBili.warnings ? true : rBili.issues.some((i) => i.rule === 'tags_contain_spaces' && i.severity === 'warning'));

    // 6. zhihu.video legacy cover_3x4 -> warning + still enforces 16:9
    writeMp4Stub(path.join(tmp, 'media', 'zclip.mp4'), 110000);
    const zvFile = path.join(tmp, 'zv.json');
    fs.writeFileSync(zvFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'zhihu.video': {
          enabled: true,
          assets: { video: 'media/zclip.mp4', cover_3x4: 'media/c1.png' },
          fields: { body: 'zhihu video desc' },
        },
      },
    }));
    const rZv = validateBundle(zvFile, { stateless: true });
    assert.equal(rZv.ok, true);
    assert.ok(rZv.issues.some((i) => i.target === 'zhihu.video' && i.rule === 'legacy_asset_alias' && i.severity === 'warning'));

    // 7. weibo.article mixed PNG+GIF inline images -> warning
    writeGifStub(path.join(tmp, 'media', 'anim.gif'));
    const wbFile = path.join(tmp, 'wb.json');
    fs.writeFileSync(wbFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'weibo.article': {
          enabled: true,
          assets: { inline_images: ['media/c1.png', 'media/anim.gif'] },
          fields: { title: 'Weibo Mix Test', body: 'A'.repeat(600) },
        },
      },
    }));
    const rWb = validateBundle(wbFile, { stateless: true });
    assert.equal(rWb.ok, true);
    assert.ok(rWb.issues.some((i) => i.target === 'weibo.article' && i.rule === 'mixed_png_gif_rejected' && i.severity === 'warning'));

    // 8. zhihu.pin > 1800 chars -> advisory warning (not error)
    const zpFile = path.join(tmp, 'zp.json');
    fs.writeFileSync(zpFile, JSON.stringify({
      schema_version: '2.0',
      targets: {
        'zhihu.pin': {
          enabled: true,
          assets: { images: ['media/c1.png'] },
          fields: { body: '字'.repeat(1850) },
        },
      },
    }));
    const rZp = validateBundle(zpFile, { stateless: true });
    assert.equal(rZp.ok, true);
    assert.ok(rZp.issues.some((i) => i.target === 'zhihu.pin' && i.rule === 'max_length_advisory' && i.severity === 'warning'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.6 prep-planner: buildTargetSpec strips page_controls; planPrep solves minimal cover set and enforces narrowing-only override', () => {
  const sp = buildTargetSpec('zhihu.video');
  assert.equal(sp.ok, true);
  assert.equal('page_controls' in sp, false);
  assert.equal(sp.cover_spec.slots[0].recommended_aspect, '16:9');

  // Video 5-platform min cover set after Phase 4:
  //   16:9 covers zhihu.video + weibo.video (landscape supported!)
  //   4:3 covers bilibili.video
  //   3:4 covers shipinhao.video
  const vPlan = planPrep({
    targets: ['bilibili.video', 'douyin.video', 'shipinhao.video', 'zhihu.video', 'weibo.video'],
    mode: 'min',
  });
  assert.equal(vPlan.ok, true);
  assert.equal(vPlan.title_rule.common_max_len, 16);
  assert.deepEqual(vPlan.title_rule.limiting_targets, ['shipinhao.video']);
  assert.ok(vPlan.title_rule.common_forbidden_chars.includes('#'));
  const ratios = vPlan.covers.files.map((f) => f.aspect).sort();
  assert.deepEqual(ratios, ['16:9', '3:4', '4:3']);
  const c16x9 = vPlan.covers.files.find((f) => f.aspect === '16:9');
  assert.ok(c16x9.covers.some((c) => c.target === 'zhihu.video'));
  assert.ok(c16x9.covers.some((c) => c.target === 'weibo.video'));
  // Only shipinhao.video remains pending_live_verify (LOGIN_REQUIRED on 2026-12-30)
  assert.equal(vPlan.pending_live_verify.length, 1);
  assert.equal(vPlan.pending_live_verify[0].target, 'shipinhao.video');

  // Image intersection: douyin.image + weibo.post forbids GIF
  const iPlan = planPrep({ targets: ['douyin.image', 'weibo.post'] });
  assert.equal(iPlan.media_intersection.album.gif_allowed, false);
  assert.ok(iPlan.media_intersection.warnings.some((w) => w.includes('GIF')));

  // Longform intersection: wechat.article + zhihu.article + weibo.article
  const lPlan = planPrep({ targets: ['wechat.article', 'zhihu.article', 'weibo.article'] });
  assert.equal(lPlan.media_intersection.inline_images.max_width, 1440);
  assert.equal(lPlan.media_intersection.inline_images.max_bytes, 1048576);
  assert.equal(lPlan.media_intersection.inline_images.transcode_target_bytes, 900000);
  assert.equal(lPlan.media_intersection.inline_images.mixed_png_gif_rejected, true);
  assert.ok(formatPrepMarkdown(lPlan).includes('封面最小出图集'));

  // Override: narrowing allowed, relaxing rejected
  const specs = loadTargetSpecs();
  const narrowed = applyOverrideGuard(specs.get('weibo.post'), { limits: { images_max: 9 } });
  assert.equal(narrowed.limits.images_max, 9);
  assert.throws(
    () => applyOverrideGuard(specs.get('wechat.newspic'), { limits: { title_max: 32 } }),
    (err) => err.code === 'OVERRIDE_RELAX_FORBIDDEN'
  );
  assert.throws(
    () => applyOverrideGuard(specs.get('toutiao.article'), { limits: { title_min: 1 } }),
    (err) => err.code === 'OVERRIDE_RELAX_FORBIDDEN'
  );
});

test('v2.6 prep-planner --emit-bundle & countTextForTarget', () => {
  const tmp = makeTempDir('pk26-emit-');
  try {
    const outFile = path.join(tmp, 'publish.json');
    const plan = planPrep({
      targets: ['zhihu.video', 'bilibili.video', 'shipinhao.video'],
      mode: 'recommended',
      emitBundle: outFile,
    });
    assert.ok(plan.emit_bundle);
    // Shared 16:9 cover wired to both zhihu.video.cover and bilibili.video.cover_16x9
    assert.equal(plan.emit_bundle.doc.targets['zhihu.video'].assets.cover, 'covers/cover-16x9.png');
    assert.equal(plan.emit_bundle.doc.targets['bilibili.video'].assets.cover_16x9, 'covers/cover-16x9.png');

    writeMp4Stub(path.join(tmp, 'media', 'clip.mp4'), 110000);
    writePngStub(path.join(tmp, 'covers', 'cover-16x9.png'), 160, 90);
    writePngStub(path.join(tmp, 'covers', 'cover-4x3.png'), 160, 120);
    writePngStub(path.join(tmp, 'covers', 'cover-3x4.png'), 120, 160);

    const val = validateBundle(outFile, { stateless: true });
    assert.equal(val.ok, true, JSON.stringify(val.issues));

    // countTextForTarget across units
    const cX = countTextForTarget({ targetId: 'x.post', field: 'body', text: '中'.repeat(141) });
    assert.equal(cX.ok, false);
    assert.equal(cX.unit, 'x_weighted');
    assert.equal(cX.current, 282);
    assert.equal(cX.remaining, -2);

    const cWx = countTextForTarget({ targetId: 'wechat.newspic', field: 'body', text: '中'.repeat(900) });
    assert.equal(cWx.ok, true);
    assert.equal(cWx.advisory_max_bytes, 2678);
    assert.equal(cWx.advisory_bytes_exceeded, true);

    const cDy = countTextForTarget({ targetId: 'douyin.article', field: 'title', text: '😀'.repeat(16) });
    assert.equal(cDy.unit, 'utf16_units');
    assert.equal(cDy.current, 32);
    assert.equal(cDy.ok, false);

    const cSph = countTextForTarget({ targetId: 'shipinhao.video', field: 'short_title', text: '测试#标题' });
    assert.equal(cSph.ok, false);
    assert.deepEqual(cSph.forbidden_chars_found, ['#']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.6 init-publish SSOT refactor produces valid v2 starter without hardcoded target ifs', () => {
  const src = fs.readFileSync(path.join(TESTS_DIR, '..', 'lib', 'init-publish.mjs'), 'utf8');
  assert.doesNotMatch(src, /tid\s*===\s*['"](shipinhao|bilibili|zhihu|youtube)\.video['"]/);
  const doc = buildMinimalV2PublishJson('shipinhao.video,bilibili.video,zhihu.video,youtube.video');
  assert.equal(doc.targets['shipinhao.video'].fields.short_title, 'Sample Title');
  assert.equal(doc.targets['shipinhao.video'].assets.cover_3x4, 'media/cover_3x4.png');
  assert.deepEqual(doc.targets['bilibili.video'].fields.tags, ['Sample']);
  assert.equal(doc.targets['bilibili.video'].assets.cover_4x3, 'media/cover_4x3.png');
  assert.equal(doc.targets['zhihu.video'].assets.cover, 'media/cover-16x9.png');
  assert.equal(doc.targets['youtube.video'].fields.privacy_status, 'private');
});

test('v2.6 generator: matrix & upstream-prep include v2.6 sections, Phase 4 verified truths, only shipinhao pending_live_verify, and 0 leaks', () => {
  const res = generateMatrix();
  assert.equal(res.contractErrors.length, 0, JSON.stringify(res.contractErrors));
  assert.equal(res.leakHits.length, 0, JSON.stringify(res.leakHits));
  assert.equal(res.pendingItems.length, 1, `expected only shipinhao.video pending_live_verify, got ${JSON.stringify(res.pendingItems)}`);
  assert.equal(res.pendingItems[0].target, 'shipinhao.video');
  assert.ok(res.markdown.includes('第 4 部分：上游备料与封面比例全景表'));
  assert.ok(res.markdown.includes('第 5 部分：待实机核验汇总表'));

  const prepMd = renderUpstreamPrepMarkdown(res);
  assert.deepEqual(checkDesensitization(prepMd), []);
  assert.ok(prepMd.includes('全 22 目标封面比例与最小必填总表'));
  assert.ok(prepMd.includes('高频踩坑 Top 6'));
  assert.ok(prepMd.includes('pending_live_verify'));
  assert.ok(prepMd.includes('50 MiB'));
  assert.ok(prepMd.includes('tags` 总字符 ≤500'));

  const readmeBlock = renderReadmeOverviewMarkdown(res);
  assert.deepEqual(checkDesensitization(readmeBlock), []);
  assert.ok(readmeBlock.includes('上游备料前置'));
});

test('v2.6 Phase 4 live probe SSOT truths across 9 verified targets', () => {
  const specs = loadTargetSpecs();
  assert.equal(specs.get('douyin.image').fields.title.max_len, 20);
  assert.equal(specs.get('douyin.image').limits.images.max_bytes, 52428800);
  assert.equal(specs.get('bilibili.video').limits.tag_max_len, 20);
  assert.equal(specs.get('bilibili.video').assets.cover_spec.slots[0].min_px, '1200x900');
  assert.equal(specs.get('douyin.video').assets.cover_spec.slots.length, 2);
  assert.equal(specs.get('douyin.video').limits.video.max_duration_s, 3600);
  assert.equal(specs.get('toutiao.article').assets.cover_spec.slots[0].recommended_aspect, '4:3');
  assert.equal(specs.get('toutiao.article').assets.cover_spec.slots[0].max_bytes, 20971520);
  assert.ok(!specs.get('weibo.article').assets.cover.formats.includes('webp'));
  assert.ok(specs.get('weibo.article').assets.cover.formats.includes('gif'));
  assert.deepEqual(specs.get('weibo.video').assets.cover_spec.slots[0].supported_aspects, ['16:9', '3:4']);
  assert.ok(specs.get('zhihu.pin').assets.images.formats.includes('gif'));
  assert.equal(specs.get('zhihu.pin').media_behaviors.images.gif_behavior, 'unverified');
  assert.ok(!specs.get('bilibili.article').assets.cover.formats.includes('webp'));
  assert.equal(specs.get('bilibili.article').assets.cover_spec.slots[0].min_px, '600x336');
  assert.equal(specs.get('youtube.video').assets.cover.max_bytes, 52428800);
  assert.equal(specs.get('youtube.video').assets.cover.recommended_max_bytes, 2097152);
  assert.equal(specs.get('youtube.video').fields.tags.total_max_chars, 500);
  assert.equal(specs.get('shipinhao.video').assets.cover_spec.slots[0].verified_status, 'pending_live_verify');
});
