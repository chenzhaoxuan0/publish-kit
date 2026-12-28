// CLI regression against the synced kit only. No real profile, credentials or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function isolated(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-doctor-'));
  const cwd = path.join(tmp, 'input');
  const home = path.join(tmp, 'isolated');
  fs.mkdirSync(cwd);
  const env = {
    PUBLISH_KIT_HOME: home,
    PUBLISH_KIT_CONFIG: path.join(home, 'config.yaml'),
    EGO_BROWSER_EXE: path.join(tmp, 'absent-ego.exe'),
    LOCALAPPDATA: path.join(tmp, 'local'),
    OP_LEDGER_AUTO_COMMIT: '0',
  };
  for (const key of ['SystemRoot', 'PATH', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const cli = (status, ...args) => {
    const result = spawnSync(process.execPath, [path.join(root, 'bin/publish-kit.mjs'), ...args, '--json'], {
      env, cwd, timeout: 15000, windowsHide: true, encoding: 'utf8',
    });
    assert.equal(result.status, status, result.stderr + result.stdout);
    const data = JSON.parse(result.stdout);
    assert.equal(data.exitCode, status);
    assert.equal(data.ok, status === 0);
    return data;
  };
  try {
    fn({ cwd, home, env, cli });
    assert.equal(fs.existsSync(home), false, 'offline commands must not stage or persist user data');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('README starter and shipped example validate and preview without media or credentials', () => isolated(({ cli, cwd }) => {
  const demo = 'browser-demo.json';
  const starter = cli(0, 'init', '--targets', 'toutiao.post,x.post', '--out', demo);
  assert.deepEqual(starter.required_files, []);
  assert.equal(starter.next_action, 'VALIDATE');
  for (const file of [demo, path.join(root, 'docs/publish.example.json')]) {
    const valid = cli(0, 'validate', file);
    const dry = cli(0, 'submit', file, '--dry-run');
    assert.equal(valid.code, 'VALIDATE_OK');
    assert.equal(dry.code, 'DRY_RUN_OK');
    assert.deepEqual(valid.targets, dry.targets);
    assert.equal(valid.targets['toutiao.post'].transport, 'ego-lite');
  }
  const browser = cli(10, 'doctor', demo);
  assert.ok(browser.checks.every((row) => row.code === 'BROWSER_REQUIRED'));
  assert.equal(cli(10, 'doctor', '--browser', 'chrome').code, 'CHROME_PROFILE_REQUIRED');
  cli(2, 'doctor', '--browser', 'chrome', '--chrome-profile', 'relative');
  const profile = path.join(cwd, 'dedicated-test-profile');
  const chrome = cli(11, 'doctor', demo, '--browser', 'chrome', '--chrome-profile', profile);
  assert.ok(chrome.checks.every((row) => !row.ok && row.code === 'CHROME_PROFILE_INVALID' && row.hint.includes('--chrome-profile')));
  assert.ok(!JSON.stringify(chrome).includes(profile));
  assert.equal(fs.existsSync(profile), false);
  const blocked = cli(11, 'submit', demo, '--browser', 'chrome', '--dry-run');
  assert.equal(blocked.plan_slots.length, 0);
  assert.ok(blocked.issues.some((i) => i.rule === 'CHROME_PROFILE_REQUIRED'));
}));

test('init lists exact missing media without creating any, mixed and fully blocked previews exit 11', () => isolated(({ cli, cwd }) => {
  const file = 'media-demo.json';
  const init = cli(0, 'init', '--targets', 'youtube.video,weibo.post,toutiao.post', '--out', file);
  assert.equal(init.next_action, 'PROVIDE_MEDIA');
  assert.deepEqual(init.required_files.map(f => [f.field_path, f.file, f.present]), [
    ['targets.youtube.video.assets.video', 'media/clip.mp4', false],
    ['targets.weibo.post.assets.images', 'media/img-01.png', false],
  ]);
  assert.deepEqual(fs.readdirSync(cwd), [file]);
  const dry = cli(11, 'submit', file, '--dry-run');
  assert.equal(dry.code, 'PARTIAL_PLAN_BLOCKED');
  assert.deepEqual(dry.plan_slots.map(s => s.target), ['toutiao.post']);
  for (const entry of init.required_files) {
    assert.ok(dry.targets[entry.target].errors.some(e => e.field_path === entry.field_path && e.actual === entry.file));
  }
  assert.deepEqual(cli(11, 'validate', file).targets, dry.targets);
  assert.equal(cli(11, 'submit', file, '--targets', 'youtube.video,weibo.post', '--dry-run').code, 'PLAN_BLOCKED');
  assert.deepEqual(fs.readdirSync(cwd), [file]);
}));

test('doctor distinguishes local API credentials, request preview, and manual targets', () => isolated(({ cli, env }) => {
  const ids = 'youtube.video,wechat.newspic,wechat.article';
  const missing = cli(10, 'doctor', '--targets', ids);
  assert.equal(missing.checks.length, 3);
  assert.ok(missing.checks.every((c) => c.transport === 'api' && c.code === 'CREDENTIALS_REQUIRED'));
  env.YOUTUBE_ACCESS_TOKEN = 'EXAMPLE_OFFLINE_ONLY';
  env.WECHAT_APP_ID = 'EXAMPLE_ID';
  env.WECHAT_APP_SECRET = 'EXAMPLE_OFFLINE_ONLY';
  env.X_TRANSPORT = 'api';
  const ready = cli(0, 'doctor', '--targets', ids + ',x.post,xiaohongshu.note');
  assert.ok(!JSON.stringify(ready).includes('EXAMPLE_OFFLINE_ONLY'));
  assert.equal(ready.checks[3].code, 'PREVIEW_ONLY');
  assert.equal(ready.checks[4].code, 'MANUAL_ONLY');
  assert.ok(!ready.checks.some((c) => c.browser));
}));

test('synced kit includes the optional runtime, registered offline suites and Chrome CLI guards', () => isolated(({ cli, env }) => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.optionalDependencies['playwright-core'], '^1.51.0');
  assert.equal(lock.packages['node_modules/playwright-core'].optional, true);
  const runner = fs.readFileSync(path.join(root, 'tests/run-all.mjs'), 'utf8');
  for (const file of ['contract', 'routing']) {
    assert.ok(runner.includes('core/tests/chrome-' + file + '.test.mjs'));
  }
  for (const file of ['host', 'worker', 'browser', 'pages', 'task']) {
    assert.ok(fs.statSync(path.join(root, 'lib/chrome-' + file + '.mjs')).isFile());
  }
  const profile = path.join(env.LOCALAPPDATA, 'publish-kit', 'chrome-test-profile');
  const flags = ['--browser', 'chrome', '--chrome-profile', profile];
  env.X_TRANSPORT = 'api';
  const api = cli(0, 'doctor', '--targets', 'x.post,xiaohongshu.note', ...flags);
  assert.deepEqual(api.checks.map(c => c.transport), ['api', 'none']);
  assert.equal(cli(10, 'doctor', '--targets', 'toutiao.post', ...flags, '--mode', 'auto').code, 'CHROME_REVIEW_ONLY');
  cli(0, 'init', '--targets', 'toutiao.post');
  fs.mkdirSync(profile, { recursive: true });
  const lockFile = path.join(profile, 'SingletonLock');
  fs.writeFileSync(lockFile, 'reserved');
  assert.equal(cli(11, 'doctor', 'publish.json', ...flags).code, 'CHROME_PROFILE_BUSY');
  for (const args of [['validate', 'publish.json'], ['submit', 'publish.json', '--dry-run']]) {
    const blocked = cli(11, ...args, ...flags);
    assert.equal(blocked.targets['toutiao.post'].transport, 'chrome');
    assert.equal(blocked.targets['toutiao.post'].code, 'CHROME_PROFILE_BUSY');
    assert.equal(blocked.staging_dir, undefined);
  }
  assert.equal(fs.readFileSync(lockFile, 'utf8'), 'reserved');
}));

test('missing init files are actionable, a blocked submit has no staging, and doctor follows the actual route', () => isolated(({ cli, cwd }) => {
  const file = 'publish.json';
  const init = cli(0, 'init', '--targets', 'wechat.article,weibo.video,shipinhao.video');
  assert.ok(init.required_files.some((f) => f.file === 'media/cover.png' && !f.present));
  const valid = cli(11, 'validate', file);
  assert.match(valid.targets['wechat.article'].reason, /media\/cover\.png/);
  assert.deepEqual(cli(11, 'submit', file, '--dry-run').blocked_slots, valid.blocked_slots);
  assert.equal(cli(11, 'submit', file).code, 'PLAN_BLOCKED');
  fs.writeFileSync(path.join(cwd, file), JSON.stringify({ targets: {
    'wechat.article': { enabled: true, fields: { title: 'Test', body: 'Test', recommend_enabled: false } },
  } }));
  assert.equal(cli(10, 'doctor', file).checks[0].code, 'BROWSER_REQUIRED');
  assert.equal(cli(11, 'validate', file, '--mode', 'draft').blocked_slots[0].code, 'UNSUPPORTED_MODE');
}));
