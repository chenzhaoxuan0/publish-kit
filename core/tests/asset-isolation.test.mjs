// Run with node --test from either 06_tools/tests or the exported core/tests.
// Exercise real validation, staging, preflight and job dispatch. No browser or API.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-isolation-'));
const env = {
  PUBLISH_KIT_HOME: home,
  PUBLISH_KIT_CONFIG: path.join(home, 'config.yaml'),
  OP_CONFIG_PATH: path.join(home, 'config.yaml'),
  OP_KEEP_STAGE: '1',
  OP_LEDGER_AUTO_COMMIT: '0',
  OP_BROWSER_CONCURRENCY: '1',
};
const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
let submitBundle, validateBundle, createAssetStager;
before(async () => {
  // Set an isolated home before importing modules that auto-load runtime settings.
  fs.writeFileSync(env.OP_CONFIG_PATH, '{}\n');
  Object.assign(process.env, env);
  ({ submitBundle } = await import('../lib/publish-engine.mjs'));
  ({ validateBundle } = await import('../lib/bundle-validator.mjs'));
  ({ createAssetStager } = await import('../lib/materialize.mjs'));
});
after(() => {
  for (const [key, value] of previous) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

// Small signature fixtures with distinct bytes, including equal-length pairs.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const signatures = {
  '.png': png,
  '.jpg': Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex'),
  '.mp4': Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex'),
};
function fixture() {
  const root = fs.mkdtempSync(path.join(home, 'bundle-'));
  const original = new Map();
  function file(rel, bytes) {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const data = bytes === undefined
      ? Buffer.concat([signatures[path.extname(rel)], Buffer.from(rel)])
      : Buffer.from(bytes);
    original.set(rel, data);
    fs.writeFileSync(dest, data);
    return rel;
  }
  function bundle(targets, extra = {}) {
    return path.join(root, file('publish.json', JSON.stringify({ targets, ...extra })));
  }
  function verify(filePath, rel) {
    assert.deepEqual(fs.readFileSync(filePath), original.get(rel), rel);
  }
  async function run(targets) {
    const calls = [];
    const result = await submitBundle({
      bundlePath: bundle(targets), stateless: true, mode: 'review',
      catalogPath: path.join(root, 'empty-catalog.json'),
      _checkLogin: async () => ({ ok: true }),
      _runSlot: async (item) => {
        calls.push(item.args);
        return { ...item, ok: true, secs: 0, outcome: 'ready', sideEffect: 'none', gaps: [], raw: '', tail: '' };
      },
    });
    const diagnostic = JSON.stringify({ code: result.code, blocked: result.blocked_slots, logs: result.logs });
    assert.equal(calls.length, Object.keys(targets).length, diagnostic);
    const delivery = result.delivery_dir;
    const spec = YAML.parse(fs.readFileSync(path.join(delivery, 'delivery.yaml'), 'utf8'));
    const jobs = new Map();
    for (const args of calls) {
      const job = JSON.parse(fs.readFileSync(args.jobFile, 'utf8'));
      const entry = spec.platforms.find((p) => p.slot === job.slot);
      assert.equal(entry.jobFile, args.jobFile);
      assert.equal(path.dirname(args.jobFile), path.join(delivery, 'jobs'));
      jobs.set(job.target, { ...job, entry, args });
    }
    assert.deepEqual([...jobs.keys()].sort(), Object.keys(targets).sort(), diagnostic);
    for (const rel of original.keys()) verify(path.join(root, rel), rel);
    return { jobs, delivery };
  }
  return { file, bundle, verify, run };
}
function checkAlbum(f, run, target, key, expected) {
  const { assets, entry, args } = run.jobs.get(target);
  const files = assets[key];
  const dir = assets.media_dir;
  assert.equal(dir, path.join(run.delivery, entry.media));
  assert.equal(key === 'images' ? args.media : args.mediaDir, dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), files.map((p) => path.basename(p)));
  assert.equal(files.length, expected.length);
  assert.equal(new Set(files).size, expected.length);
  for (const [i, rel] of expected.entries()) {
    assert.equal(path.dirname(files[i]), dir);
    assert.equal(path.extname(files[i]), path.extname(rel));
    f.verify(files[i], rel);
  }
  if (key === 'images') {
    assert.equal(entry.count, expected.length);
    assert.equal(args.count, expected.length);
    assert.deepEqual(entry.images.map((p) => path.join(run.delivery, p)), files);
  }
  return dir;
}
const post = (body, assets) => ({ enabled: true, fields: { body }, assets });
const x = (assets) => ({ enabled: true, fields: { body: 'X text', transport: 'browser' }, assets });

for (const reverse of [false, true]) {
  test('target albums retain only their ordered bytes, reverse=' + reverse, async () => {
    const f = fixture();
    const a = [f.file('a/z.png'), f.file('a/b.jpg'), f.file('a/a.png')];
    const b = [f.file('b/z.png'), f.file('b/b.png')];
    const entries = [
      ['zhihu.pin', post('album A', { images: a })],
      ['weibo.post', post('album B', { images: b })],
      ['x.post', x(reverse ? { images: [] } : undefined)],
    ];
    const run = await f.run(Object.fromEntries(reverse ? entries.reverse() : entries));
    const dirA = checkAlbum(f, run, 'zhihu.pin', 'images', a);
    const dirB = checkAlbum(f, run, 'weibo.post', 'images', b);
    assert.notEqual(dirA, dirB);
    const text = run.jobs.get('x.post');
    assert.deepEqual(text.assets, {});
    assert.ok(!text.provided_fields.includes('images'));
    assert.equal(text.args.count, 0);
    assert.equal(text.args.media, undefined);
    assert.equal(text.args.video, undefined);
    assert.equal(fs.readFileSync(text.args.bodyFile, 'utf8'), 'X text');
  });
}

test('two targets can order the same inputs differently without copying extra media', async () => {
  const f = fixture();
  const a = [f.file('left/fig.png'), f.file('right/fig.png')];
  const b = [...a].reverse();
  const run = await f.run({
    'x.post': x({ images: a }),
    'zhihu.pin': post('second album', { images: b }),
  });
  const dirA = checkAlbum(f, run, 'x.post', 'images', a);
  const dirB = checkAlbum(f, run, 'zhihu.pin', 'images', b);
  assert.notEqual(dirA, dirB);
  const first = run.jobs.get('x.post').assets.images[0];
  const second = run.jobs.get('zhihu.pin').assets.images[1];
  // Only require inode reuse where the temporary filesystem supports hard links.
  try {
    fs.linkSync(first, path.join(home, 'link-probe'));
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(err.code)) return;
    throw err;
  }
  assert.equal(fs.statSync(first, { bigint: true }).ino, fs.statSync(second, { bigint: true }).ino);
});

test('inline images with identical basenames stay ordered within and across articles', async () => {
  const f = fixture();
  const a = [f.file('a/fig.png'), f.file('b/fig.png'), f.file('c/fig.jpg')];
  const b = [f.file('d/fig.png'), a[0]];
  const markdown = f.file('body.md', 'A\n\n' + a.map((rel) => '![](' + rel + ')').join('\n\n'));
  const html = f.file('body.html', '<p>B</p><img src="d/fig.png"><img src=\'a/fig.png\'>');
  const run = await f.run({
    'weibo.article': { enabled: true, fields: { title: 'Article A', body_file: markdown }, assets: { inline_images: a } },
    'zhihu.article': { enabled: true, fields: { title: 'Article B', body_file: html }, assets: { inline_images: b } },
  });
  const dirA = checkAlbum(f, run, 'weibo.article', 'inline_images', a);
  const dirB = checkAlbum(f, run, 'zhihu.article', 'inline_images', b);
  assert.notEqual(dirA, dirB);
  for (const { fields, assets } of run.jobs.values()) {
    const staged = fs.readFileSync(path.join(run.delivery, fields.body_file), 'utf8');
    const refs = [...staged.matchAll(/<img\b[^>]*\ssrc="([^"]+)"/gi)];
    assert.deepEqual(refs.map((m) => path.join(run.delivery, m[1])), assets.inline_images);
  }
});

for (const empty of [false, true]) {
  test('X single video with ' + (empty ? 'empty' : 'omitted') + ' images and a same-name video job', async () => {
    const f = fixture();
    const video = f.file('x/clip.mp4');
    const other = f.file('y/clip.mp4');
    const run = await f.run({
      'x.post': x(empty ? { images: [], video } : { video }),
      'toutiao.video': { enabled: true, fields: { title: 'Clip', body: 'Other video' }, assets: { video: other } },
    });
    const one = run.jobs.get('x.post');
    const two = run.jobs.get('toutiao.video');
    assert.deepEqual(Object.keys(one.assets), ['video']);
    assert.ok(!one.provided_fields.includes('images'));
    assert.equal(one.args.count, 0);
    assert.equal(one.args.media, undefined);
    assert.equal(one.assets.video, path.join(run.delivery, one.entry.video));
    assert.equal(one.args.video, one.assets.video);
    assert.equal(two.args.video, two.assets.video.path);
    assert.notEqual(one.assets.video, two.assets.video.path);
    f.verify(one.assets.video, video);
    f.verify(two.assets.video.path, other);
  });
}

test('reject mixed media and multiple videos on X before dispatch', () => {
  const f = fixture();
  const video = f.file('clip.mp4');
  const images = [f.file('fig.png')];
  for (const [assets, rule] of [[{ images, video }, 'x_media_conflict'], [{ video: [video, video] }, 'invalid_type']]) {
    const report = validateBundle(f.bundle({ 'x.post': x(assets) }), { stateless: true });
    assert.equal(report.targets['x.post'].ok, false);
    assert.ok(report.issues.some((i) => i.rule === rule && i.field_path === 'targets.x.post.assets.video' && i.severity === 'error'));
  }
});

test('reject escaping delivery names and refuse to replace an occupied asset', () => {
  const f = fixture();
  for (const content_id of ['..', '../outside', '..\\outside']) {
    const report = validateBundle(f.bundle({ 'x.post': x() }, { content_id }), { stateless: true });
    assert.ok(report.issues.some((i) => i.field_path === 'content_id' && i.severity === 'error'));
  }
  const stageDir = fs.mkdtempSync(path.join(home, 'stage-'));
  const stage = createAssetStager(stageDir);
  const first = f.bundle({ 'x.post': x() });
  const second = path.join(home, 'second.txt');
  fs.writeFileSync(second, 'unrelated');
  stage(first, 'body/item.txt');
  assert.throws(() => stage(second, 'body/item.txt'), /重复/);
  assert.throws(() => stage(second, '../escaped.txt'), /越界/);
  assert.equal(fs.existsSync(path.join(home, 'escaped.txt')), false);
  f.verify(path.join(stageDir, 'body/item.txt'), 'publish.json');
});
