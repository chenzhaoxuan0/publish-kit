// Standalone offline tests. No browser, upload, external config or live account.
import test, { after } from 'node:test';
import { fixturePng } from './fixture-png.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'target-plan-'));
const home = path.join(root, 'home');
const config = path.join(root, 'empty.yaml');
fs.writeFileSync(config, '{}\n');
const env = {
  PUBLISH_KIT_HOME: home, PUBLISH_KIT_CONFIG: config, OP_CONFIG_PATH: config,
  OP_LEDGER_AUTO_COMMIT: '0', OP_KEEP_STAGE: '1', OP_BROWSER_CONCURRENCY: '1',
};
const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);
after(() => {
  for (const [k, v] of previous) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(root, { recursive: true, force: true });
});
const { submitBundle } = await import('../lib/publish-engine.mjs');
const { buildMinimalV2PublishJson } = await import('../lib/init-publish.mjs');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const landscape = fixturePng(160, 90);
const gif = Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex');
const video = Buffer.concat([Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex'), Buffer.alloc(102400)]);

function fixture(targets, { withMedia = true } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'input-'));
  const bundlePath = path.join(dir, 'publish.json');
  const writeBundle = (common = {}) => fs.writeFileSync(bundlePath, JSON.stringify({ schema_version: '2.0', common, targets }));
  writeBundle();
  function writeMedia(overrides = {}) {
    fs.mkdirSync(path.join(dir, 'media'));
    for (const [file, bytes] of Object.entries({
      'clip.mp4': video, 'cover.png': png, 'cover_3x4.png': png, 'cover_4x3.png': png,
      'img-01.png': png, 'motion.gif': gif, 'cover-16x9.png': landscape, 'portrait.png': fixturePng(90, 120),
      ...overrides,
    })) fs.writeFileSync(path.join(dir, 'media', file), bytes);
  }
  if (withMedia) writeMedia();
  const calls = [];
  const login = [];
  const submit = (options = {}) => submitBundle({
    bundlePath, stateless: true, catalogPath: path.join(root, 'absent.json'),
    _checkLogin: async (platforms) => { login.push(...platforms); return { ok: true }; },
    _runSlot: async (item) => {
      const job = JSON.parse(fs.readFileSync(item.args.jobFile, 'utf8'));
      calls.push({ item, job });
      return { ...item, ok: true, secs: 0, gaps: [], raw: '', tail: '', sideEffect: 'none', resJson: { status: 'ready' } };
    },
    ...options,
  });
  return { submit, calls, login, writeBundle, writeMedia };
}

async function compare(f, options = {}) {
  const validation = await f.submit({ ...options, validateOnly: true });
  const preview = await f.submit({ ...options, dryRun: true });
  assert.equal(validation.ok, preview.ok);
  assert.deepEqual(validation.targets, preview.targets);
  assert.deepEqual(validation.effective_endpoints, preview.effective_endpoints);
  assert.deepEqual(validation.blocked_slots, preview.blocked_slots);
  assert.equal(f.calls.length, 0);
  assert.equal(f.login.length, 0);
  return preview;
}

test('all blocked: missing primary covers never reserve, check login or dispatch', async () => {
  const { targets } = buildMinimalV2PublishJson('shipinhao.video,weibo.video,zhihu.video,bilibili.video,wechat.article');
  for (const entry of Object.values(targets)) {
    for (const key of Object.keys(entry.assets)) if (key.startsWith('cover')) delete entry.assets[key];
  }
  targets['bilibili.video'].assets.cover_16x9 = 'media/cover.png';
  const f = fixture(targets);
  const dry = await compare(f);
  assert.equal(dry.code, 'PLAN_BLOCKED');
  assert.equal(dry.exit_code, 11);
  assert.equal(dry.plan_slots.length, 0);
  assert.equal(dry.blocked_slots.length, 5);
  for (const [id, info] of Object.entries(dry.targets)) {
    assert.equal(info.status, 'blocked');
    assert.ok(info.errors.some((i) => i.rule === 'missing_required_cover' && i.field_path.startsWith('targets.' + id + '.assets.cover')));
  }
  const real = await f.submit();
  assert.equal(real.code, 'PLAN_BLOCKED');
  assert.deepEqual(real.blocked_slots, dry.blocked_slots);
  assert.equal(real.staging_dir, undefined);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.login, []);
  assert.equal(fs.existsSync(home), false);
});

test('mixed batch dispatches only valid text and API targets and retains the exact missing file', async () => {
  const { targets } = buildMinimalV2PublishJson('toutiao.post,weibo.video,youtube.video');
  targets['weibo.video'].assets.cover_3x4 = 'media/not-here.png';
  delete targets['youtube.video'].fields.body;
  const f = fixture(targets);
  const dry = await compare(f);
  assert.equal(dry.code, 'PARTIAL_PLAN_BLOCKED');
  assert.equal(dry.exit_code, 11);
  assert.equal(dry.ok, false);
  assert.deepEqual(dry.plan_slots.map((s) => s.target), ['toutiao.post', 'youtube.video']);
  const err = dry.targets['weibo.video'].errors.find((i) => i.rule === 'file_missing');
  assert.equal(err.field_path, 'targets.weibo.video.assets.cover_3x4');
  assert.equal(err.actual, 'media/not-here.png');
  const real = await f.submit();
  assert.equal(real.exit_code, 20, JSON.stringify(real.blocked_slots));
  assert.equal(real.code, 'PARTIAL_BLOCKED_AND_COMPLETED');
  assert.equal(real.targets['weibo.video'].reason, dry.targets['weibo.video'].reason);
  assert.deepEqual(real.effective_endpoints, dry.effective_endpoints);
  assert.deepEqual(f.login, ['toutiao']);
  assert.deepEqual(f.calls.map((c) => c.job.target).sort(), ['toutiao.post', 'youtube.video']);
  assert.equal(f.calls.find((c) => c.job.target === 'toutiao.post').item.args.media, undefined);
  assert.equal(f.calls.find((c) => c.job.target === 'youtube.video').item.isApi, true);
});

test('init and alternate video covers map to the primary argument; no login for API drafts', async () => {
  const { targets } = buildMinimalV2PublishJson('weibo.video,shipinhao.video,bilibili.video,zhihu.video');
  assert.equal(targets['zhihu.video'].assets.cover, 'media/cover-16x9.png');
  targets['weibo.video'].assets = { video: 'media/clip.mp4', cover: 'media/cover.png' };
  const f = fixture(targets);
  const dry = await compare(f);
  assert.equal(dry.ok, true, JSON.stringify(dry.blocked_slots));
  await f.submit();
  assert.equal(f.calls.length, 4);
  for (const { item, job } of f.calls) {
    assert.equal(item.args.cover, job.assets.cover_3x4 || job.assets.cover_4x3 || job.assets.cover);
    assert.deepEqual(fs.readFileSync(item.args.cover), job.target === 'zhihu.video' ? landscape : png);
  }
  const api = fixture(buildMinimalV2PublishJson('wechat.article,wechat.newspic').targets);
  const preview = await compare(api, { mode: 'draft' });
  assert.equal(preview.ok, true, JSON.stringify(preview.blocked_slots));
  await api.submit({ mode: 'draft' });
  assert.deepEqual(api.login, []);
  assert.equal(api.calls.length, 2);
  assert.ok(api.calls.every(({ item, job }) => item.isApi && job.allowed_endpoint === 'draft'));
});

test('Zhihu enforces 16:9 for cover and the legacy cover_3x4 alias before login', async () => {
  for (const role of ['cover', 'cover_3x4']) {
    const { targets } = buildMinimalV2PublishJson('zhihu.video');
    targets['zhihu.video'].assets = { video: 'media/clip.mp4', [role]: 'media/portrait.png' };
    const bad = fixture(targets);
    const issue = (await compare(bad)).issues.find(i => i.rule === 'cover_aspect_mismatch');
    assert.equal(issue.field_path, 'targets.zhihu.video.assets.' + role);
    assert.equal(issue.actual.expected_ratio, '16:9');
    assert.equal((await bad.submit()).exit_code, 11);
    assert.deepEqual(bad.calls, []);
    assert.deepEqual(bad.login, []);
    targets['zhihu.video'].assets[role] = 'media/cover-16x9.png';
    const good = fixture(targets);
    assert.equal((await good.submit()).exit_code, 0);
    assert.equal(good.calls.length, 1);
    const { item, job } = good.calls[0];
    assert.equal(item.args.cover, job.assets[role]);
    assert.deepEqual(fs.readFileSync(item.args.cover), landscape);
  }
});

test('WeChat browser controls and rendered length select the same route at validation and dispatch', async () => {
  for (const overrides of [
    { recommend_enabled: false }, { topics: ['测试'] }, { collection: '指定合集' },
    { ai_generated: false }, { original: true }, { claim_source: '测试声明' }, { body: '文'.repeat(20001) },
  ]) {
    const f = fixture({ 'wechat.article': { enabled: true, fields: { title: '文章', body: '<p>正文</p>', ...overrides } } });
    const dry = await compare(f);
    assert.equal(dry.ok, true, JSON.stringify(dry.blocked_slots));
    assert.equal(dry.targets['wechat.article'].transport, 'ego-lite');
    assert.equal(dry.targets['wechat.article'].endpoint, 'handoff');
    const draft = await f.submit({ mode: 'draft', dryRun: true });
    assert.equal(draft.exit_code, 11);
    assert.equal(draft.blocked_slots[0].code, 'UNSUPPORTED_MODE');
    await f.submit();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].item.browserLongform, true);
    assert.equal(f.calls[0].job.transport, 'ego-lite');
    assert.match(f.calls[0].item.script, /wechat-article-browser\.mjs$/);
  }
});

test('warn about Weibo mixed layout but preserve Zhihu GIF bytes', async () => {
  const article = { enabled: true, fields: { title: '文章', body: '<p>正文</p><img src="motion.gif"><p>后文</p>' },
    assets: { inline_images: ['media/motion.gif'] } };
  const f = fixture({ 'weibo.article': article, 'zhihu.article': article });
  const dry = await compare(f);
  assert.equal(dry.ok, true, JSON.stringify(dry.issues));
  assert.ok(dry.targets['weibo.article'].warnings.some((w) => w.rule === 'weibo_mixed_layout_review'));
  assert.ok(!dry.targets['zhihu.article'].warnings.some((w) => w.rule === 'weibo_mixed_layout_review'));
  await f.submit();
  const zh = f.calls.find((c) => c.job.target === 'zhihu.article').job;
  assert.equal(path.extname(zh.assets.inline_images[0]), '.gif');
  assert.deepEqual(fs.readFileSync(zh.assets.inline_images[0]), gif);
});

test('missing filter and disabled-only bundles fail closed; manual targets never dispatch', async () => {
  const f = fixture(buildMinimalV2PublishJson('xiaohongshu.note').targets);
  assert.equal((await compare(f, { targets: ['wrong.target'] })).exit_code, 11);
  assert.equal((await compare(f)).targets['xiaohongshu.note'].status, 'manual');
  assert.equal((await f.submit()).code, 'MANUAL_HANDOFF_ONLY');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.login, []);
  const disabled = fixture({ 'toutiao.post': { enabled: false } });
  assert.equal((await compare(disabled)).exit_code, 11);
});

test('a blocked browser choice does not block API drafts or remove manual material', async () => {
  const f = fixture(buildMinimalV2PublishJson('toutiao.post,wechat.newspic,xiaohongshu.note').targets);
  const opts = { browser: 'chrome', chromeProfile: path.join(root, 'unused-profile'), mode: 'review' };
  const dry = await compare(f, opts);
  assert.equal(dry.targets['toutiao.post'].status, 'blocked');
  assert.equal(dry.targets['wechat.newspic'].transport, 'api');
  assert.equal(dry.targets['xiaohongshu.note'].status, 'manual');
  process.env.OP_KEEP_STAGE = '0';
  try {
    const actual = await f.submit(opts);
    assert.equal(actual.exit_code, 20);
    assert.deepEqual(f.login, []);
    assert.deepEqual(f.calls.map(({ job }) => job.target), ['wechat.newspic']);
    assert.equal(fs.existsSync(opts.chromeProfile), false);
    assert.equal(fs.existsSync(f.calls[0].job.assets.images[0]), false);
    assert.deepEqual(fs.readFileSync(path.join(actual.delivery_dir, 'media/xiaohongshu/img-01.png')), png);
  } finally {
    process.env.OP_KEEP_STAGE = '1';
  }
});

// Expected routes are fixed independently of init, the schema loader and the planner.
const batches = {
  text: { browser: ['toutiao.post', 'x.post'] },
  image: {
    browser: ['douyin.image', 'weibo.post', 'zhihu.pin'],
    api: ['wechat.newspic'], manual: { 'xiaohongshu.note': 'xiaohongshu' },
    titleLimits: { 'douyin.image': 20, 'xiaohongshu.note': 20 },
  },
  video: {
    browser: ['bilibili.video', 'douyin.video', 'shipinhao.video', 'toutiao.video', 'weibo.video', 'zhihu.video'],
    api: ['youtube.video'], manual: { 'xiaohongshu.video': 'xiaohongshu-video' },
    titleLimits: { 'douyin.video': 30, 'shipinhao.video': 16, 'weibo.video': 30, 'xiaohongshu.video': 20 },
  },
  longform: {
    browser: ['bilibili.article', 'douyin.article', 'toutiao.article', 'weibo.article', 'zhihu.article'],
    api: ['wechat.article'], manual: { 'xiaohongshu.card_pack': 'xiaohongshu-card' },
  },
};

for (const [group, { browser, api = [], manual = {}, titleLimits }] of Object.entries(batches)) {
  test('offline validate and preview across both browsers: ' + group, async (t) => {
    const profile = path.join(root, 'publish-kit', 'chrome-test-profile');
    const saved = ['LOCALAPPDATA', 'PUBLISH_KIT_BROWSER', 'PUBLISH_KIT_CHROME_PROFILE'].map(k => [k, process.env[k]]);
    t.after(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    process.env.LOCALAPPDATA = root;
    delete process.env.PUBLISH_KIT_BROWSER;
    delete process.env.PUBLISH_KIT_CHROME_PROFILE;
    const unexpected = [];
    const deny = what => { unexpected.push(what); throw new Error('unexpected offline access: ' + what); };
    t.mock.method(globalThis, 'fetch', () => deny('fetch'));
    t.mock.method(Socket.prototype, 'connect', () => deny('socket'));
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (/(^|[\\/])(?:\.env(?:\..*)?|credentials?\.json|client_secret.*\.json|tokens?\.json)$/i.test(String(file))) {
        return deny('credential file');
      }
      return read(file, ...args);
    });

    const ids = [...browser, ...api, ...Object.keys(manual)];
    const { targets } = buildMinimalV2PublishJson(ids);
    // Pin X before transport selection, so local credentials can never affect the oracle.
    if (group === 'text') targets['x.post'].fields.transport = 'browser';
    const f = fixture(targets, { withMedia: false });
    const preview = async (options = {}) => {
      const dry = await compare(f, options);
      assert.equal(dry.staging_dir, undefined);
      assert.equal(dry.receipt_paths, undefined);
      assert.equal(dry.results, undefined);
      assert.equal(dry.returned_to_queue, undefined);
      assert.deepEqual(dry.slots.wait_human, []);
      assert.ok(Object.values(dry.slots).every(bucket => bucket.length === 0));
      return dry;
    };

    if (group !== 'text') {
      const missing = await preview();
      const affected = group === 'longform' ? ['wechat.article'] : ids;
      const [field, file] = {
        image: ['images', 'media/img-01.png'], video: ['video', 'media/clip.mp4'], longform: ['cover', 'media/cover.png'],
      }[group];
      assert.equal(missing.exit_code, 11);
      assert.equal(missing.code, group === 'longform' ? 'PARTIAL_PLAN_BLOCKED' : 'PLAN_BLOCKED');
      assert.deepEqual(missing.blocked_slots.map(s => s.target).sort(), [...affected].sort());
      for (const id of affected) {
        const issue = missing.targets[id].errors.find(i => i.rule === 'file_missing' && i.actual === file);
        assert.equal(issue?.field_path, 'targets.' + id + '.assets.' + field, id);
        assert.ok(issue.fix_hint.includes(file));
      }
      f.writeMedia({
        'cover.png': landscape, 'cover_4x3.png': fixturePng(120, 90), 'cover_3x4.png': fixturePng(90, 120),
      });
    }
    if (titleLimits) {
      if (group === 'video') targets['bilibili.video'].fields.title = 'Offline';
      f.writeBundle({ title: 'T'.repeat(31) });
      const excessive = await preview();
      assert.equal(excessive.exit_code, 11);
      assert.deepEqual(excessive.blocked_slots.map(s => s.target).sort(), Object.keys(titleLimits).sort());
      for (const [id, limit] of Object.entries(titleLimits)) {
        const issue = excessive.targets[id].errors.find(i => i.rule === 'max_length');
        assert.equal(issue?.field_path, 'targets.' + id + '.fields.title', id);
        assert.equal(issue.actual, 31);
        assert.ok(issue.expected.startsWith('<= ' + limit + ' '));
      }
      if (group === 'video') targets['weibo.video'].fields.title = 'Offline';
    }
    if (group === 'longform') targets['xiaohongshu.card_pack'].assets = { cards: ['media/img-01.png'] };
    f.writeBundle();
    for (const transport of ['ego-lite', 'chrome']) {
      const dry = await preview(transport === 'chrome' ? {
        browser: 'chrome', chromeProfile: profile, mode: 'review',
        _checkChromeInstallation: () => ({ ok: true, code: 'OFFLINE' }),
      } : {});
      assert.equal(dry.exit_code, 0, JSON.stringify(dry.blocked_slots));
      assert.equal(dry.code, 'DRY_RUN_OK');
      assert.deepEqual(Object.keys(dry.targets).sort(), [...ids].sort());
      assert.deepEqual(dry.blocked_slots, []);
      assert.deepEqual(dry.plan_slots.map(s => s.target).sort(), [...browser, ...api].sort());
      assert.deepEqual(dry.manual_slots, Object.values(manual));
      for (const id of ids) {
        const route = id in manual ? ['manual', 'none', 'manual_handoff']
          : api.includes(id) ? ['planned', 'api', 'draft'] : ['planned', transport, 'handoff'];
        const target = dry.targets[id];
        assert.deepEqual([target.status, target.transport, target.endpoint], route, id);
        const slot = id in manual ? dry.effective_endpoints[id] : dry.plan_slots.find(s => s.target === id);
        assert.deepEqual([slot.transport, slot.endpoint], route.slice(1), id);
      }
    }
    assert.deepEqual(unexpected, []);
    assert.equal(fs.existsSync(profile), false);
  });
}
