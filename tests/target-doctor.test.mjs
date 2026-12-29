// CLI regression against the synced kit only. No real profile, credentials or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fixturePng } from '../core/tests/fixture-png.mjs';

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
  assert.equal(cli(10, 'doctor', '--browser', 'chrome', '--mode', 'review').code, 'CHROME_PROFILE_REQUIRED');
  cli(2, 'doctor', '--browser', 'chrome', '--chrome-profile', 'relative');
  const profile = path.join(cwd, 'dedicated-test-profile');
  const chrome = cli(11, 'doctor', demo, '--browser', 'chrome', '--chrome-profile', profile, '--mode', 'review');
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

test('Chrome CLI distinguishes missing review, missing profile and invalid paths in final JSON', () => isolated(({ cli, env }) => {
  const file = 'demo.json';
  cli(0, 'init', '--targets', 'toutiao.post,x.post', '--out', file);
  const dir = path.join(env.LOCALAPPDATA, 'publish-kit', 'chrome-test-profile');
  fs.mkdirSync(dir, { recursive: true });
  const browser = ['--browser', 'chrome'];
  const profile = [...browser, '--chrome-profile', dir];
  const review = ['--mode', 'review'];
  for (const cmd of [[], ['doctor'], ['validate'], ['submit']]) {
    const help = cli(0, ...cmd, '--help').help;
    assert.match(help, /Join-Path \$env:LOCALAPPDATA 'publish-kit\/chrome-test-profile'/);
    assert.match(help, /--browser chrome --chrome-profile "\$dir" --mode review/);
    assert.doesNotMatch(help, /e\.g\. chrome-test-profile|[A-Z]:[\\/]Users[\\/]/i);
  }
  for (const mode of [[], ['--mode', 'draft'], ['--mode', 'auto']]) {
    const opts = [...profile, ...mode];
    const doctor = cli(11, 'doctor', file, ...opts);
    assert.ok(doctor.checks.every(c => c.transport === 'chrome' && c.hint.includes('--mode review')));
    assert.equal(cli(10, 'doctor', '--targets', 'toutiao.post', ...opts).code, 'CHROME_REVIEW_ONLY');
    for (const cmd of [['validate', file], ['submit', file, '--dry-run']]) {
      const plan = cli(11, ...cmd, ...opts);
      assert.equal(plan.plan_slots.length, 0);
      assert.equal(plan.requested_mode, mode[1] ?? null);
      for (const id of ['toutiao.post', 'x.post']) {
        const [issue] = plan.targets[id].errors;
        assert.equal(issue.field_path, '--mode');
        assert.equal(issue.rule, 'CHROME_REVIEW_ONLY');
        assert.match(issue.fix_hint, /--mode review/);
        assert.deepEqual(plan.issues.filter(i => i.target === id && i.severity === 'error'), [issue]);
        assert.deepEqual(doctor.issues.filter(i => i.target === id && i.severity === 'error'), [issue]);
        assert.doesNotMatch(plan.targets[id].reason, /--chrome-profile/);
        assert.match(plan.blocked_slots.find(s => s.target === id).reason, /--mode review/);
      }
    }
  }
  const both = cli(11, 'validate', file, ...browser).targets['toutiao.post'].errors;
  assert.deepEqual(both.map(i => i.field_path), ['--mode', '--chrome-profile']);
  assert.match(both[0].fix_hint, /--mode review/);
  assert.match(both[1].fix_hint, /--chrome-profile.*专用绝对路径/);
  const noDir = cli(11, 'submit', file, ...browser, ...review, '--dry-run');
  assert.equal(noDir.targets['toutiao.post'].errors[0].rule, 'CHROME_PROFILE_REQUIRED');
  assert.match(cli(2, 'validate', file, ...browser, '--chrome-profile', 'relative', ...review).error, /absolute path/);
  assert.match(cli(2, 'validate', file, ...browser, dir).error, /--chrome-profile.*--mode review/);
  const invalid = cli(11, 'validate', file, ...browser, ...review, '--chrome-profile', path.join(dir, '..', 'chrome-my_test-profile'));
  assert.equal(invalid.targets['toutiao.post'].errors[0].rule, 'CHROME_PROFILE_INVALID');
  assert.match(invalid.targets['toutiao.post'].errors[0].fix_hint, /--chrome-profile.*专用绝对路径/);
  env.PUBLISH_KIT_BROWSER = 'chrome';
  env.PUBLISH_KIT_CHROME_PROFILE = dir;
  assert.equal(cli(11, 'validate', file).targets['x.post'].code, 'CHROME_REVIEW_ONLY');
  assert.equal(cli(0, 'validate', file, '--browser', 'ego-lite').targets['x.post'].transport, 'ego-lite');
  env.X_TRANSPORT = 'api';
  assert.equal(cli(0, 'validate', file, '--targets', 'x.post').targets['x.post'].transport, 'api');
  assert.deepEqual(fs.readdirSync(dir), []);
}));

test('draft JSON separates Chrome handoff from API drafts and manual preparation', () => isolated(({ cli, env, cwd }) => {
  const file = 'mixed.json';
  const opts = ['--browser', 'chrome', '--mode', 'draft', '--chrome-profile',
    path.join(env.LOCALAPPDATA, 'publish-kit', 'chrome-test-profile')];
  cli(0, 'init', '--targets', 'toutiao.post,wechat.article,wechat.newspic,xiaohongshu.note', '--out', file);
  fs.mkdirSync(path.join(cwd, 'media'));
  fs.writeFileSync(path.join(cwd, 'media/cover.png'), fixturePng(160, 90));
  fs.writeFileSync(path.join(cwd, 'media/img-01.png'), fixturePng(90, 90));
  const dry = cli(11, 'submit', file, '--dry-run', ...opts);
  const validation = cli(11, 'validate', file, ...opts);
  assert.equal(dry.code, 'PARTIAL_PLAN_BLOCKED');
  assert.equal(dry.requested_mode, 'draft');
  assert.deepEqual(validation.targets, dry.targets);
  const blocked = dry.targets['toutiao.post'];
  assert.deepEqual([blocked.status, blocked.transport, blocked.code], ['blocked', 'chrome', 'UNSUPPORTED_MODE']);
  const [issue] = blocked.errors;
  assert.equal(issue.field_path, '--mode');
  assert.equal(issue.rule, 'CHROME_REVIEW_ONLY');
  assert.match(issue.fix_hint, /不支持 --mode draft.*只支持 --mode review 人工交接.*--targets/);
  assert.ok(dry.blocked_slots[0].reason.includes(issue.fix_hint));
  assert.deepEqual(dry.issues.filter(i => i.severity === 'error'), [issue]);
  const doctor = cli(11, 'doctor', file, ...opts);
  assert.ok(doctor.checks.find(c => c.target === 'toutiao.post').hint.includes(issue.fix_hint));
  assert.deepEqual(doctor.issues.filter(i => i.severity === 'error'), [issue]);
  assert.deepEqual(dry.plan_slots.map(s => [s.target, s.transport, s.endpoint]).sort(), [
    ['wechat.article', 'api', 'draft'], ['wechat.newspic', 'api', 'draft'],
  ]);
  assert.deepEqual(dry.manual_slots, ['xiaohongshu']);
  assert.equal(dry.targets['xiaohongshu.note'].transport, 'none');
  assert.equal(dry.receipt_paths, undefined);
  assert.deepEqual(dry.slots.wait_human, []);
  const api = cli(0, 'submit', file, '--dry-run', '--targets', 'wechat.article,wechat.newspic', ...opts);
  assert.deepEqual(api.plan_slots, dry.plan_slots);
  const standalone = cli(10, 'doctor', '--targets', 'toutiao.post', ...opts);
  assert.equal(standalone.checks[0].code, 'CHROME_REVIEW_ONLY');
  assert.match(standalone.checks[0].hint, /不支持 --mode draft.*只支持 --mode review 人工交接.*--targets/);
  const reviewRes = spawnSync(process.execPath, [
    path.join(root, 'bin/publish-kit.mjs'), 'submit', file, '--dry-run', '--targets', 'toutiao.post',
    '--browser', 'chrome', '--mode', 'review', '--chrome-profile', opts.at(-1), '--json',
  ], { env, cwd, timeout: 15000, windowsHide: true, encoding: 'utf8' });
  const review = JSON.parse(reviewRes.stdout);
  assert.equal(reviewRes.status, review.ok ? 0 : 11, reviewRes.stderr + reviewRes.stdout);
  assert.equal(review.exitCode, reviewRes.status);
  assert.equal(review.targets['toutiao.post'].transport, 'chrome');
  assert.equal(review.targets['toutiao.post'].endpoint, 'handoff');
  assert.ok(review.targets['toutiao.post'].errors.every(i =>
    !['CHROME_REVIEW_ONLY', 'CHROME_PROFILE_REQUIRED', 'CHROME_PROFILE_INVALID'].includes(i.rule)));
  const adaptive = 'adaptive-mixed.json';
  fs.writeFileSync(path.join(cwd, adaptive), JSON.stringify({
    schema_version: '2.0',
    targets: {
      'wechat.article': { enabled: true, fields: { title: 'Test', body: 'Body', recommend_enabled: false } },
      'wechat.newspic': { enabled: true, fields: { title: 'Test', body: 'Body' }, assets: { images: ['media/img-01.png'] } },
      'xiaohongshu.note': { enabled: true, fields: { title: 'Test', body: 'Body' }, assets: { images: ['media/img-01.png'] } },
    },
  }));
  const adaptiveDry = cli(11, 'submit', adaptive, '--dry-run', ...opts);
  assert.equal(adaptiveDry.code, 'PARTIAL_PLAN_BLOCKED');
  assert.equal(adaptiveDry.targets['wechat.article'].transport, 'chrome');
  assert.equal(adaptiveDry.targets['wechat.article'].code, 'UNSUPPORTED_MODE');
  assert.match(adaptiveDry.targets['wechat.article'].errors[0].fix_hint, /不支持 --mode draft.*只支持 --mode review 人工交接.*--targets/);
  assert.deepEqual(adaptiveDry.plan_slots.map(s => [s.target, s.transport, s.endpoint]), [['wechat.newspic', 'api', 'draft']]);
  assert.deepEqual(adaptiveDry.manual_slots, ['xiaohongshu']);
  assert.equal(adaptiveDry.targets['xiaohongshu.note'].transport, 'none');
  assert.equal(adaptiveDry.receipt_paths, undefined);
  assert.deepEqual(adaptiveDry.slots.wait_human, []);
  assert.equal(fs.existsSync(opts.at(-1)), false);
}));

test('explicit review with a dedicated path reaches only local installation checks', () => isolated(({ cli, env }) => {
  cli(0, 'init', '--targets', 'toutiao.post');
  const profile = path.join(env.LOCALAPPDATA, 'publish-kit', 'chrome-test-profile');
  const opts = ['--browser', 'chrome', '--chrome-profile', profile, '--mode', 'review'];
  // Local presence is enough for offline preflight. Nothing in this test launches a driver.
  const exe = process.platform === 'win32' ? path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
    : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome';
  if (process.platform === 'win32') {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, 'inert offline marker');
  }
  let unavailable;
  try { createRequire(import.meta.url).resolve('playwright-core'); } catch { unavailable = 'CHROME_DEPENDENCY_MISSING'; }
  if (!unavailable && Number(process.versions.node.split('.')[0]) < 20) unavailable = 'CHROME_NODE_VERSION';
  if (!unavailable && !fs.existsSync(exe)) unavailable = 'CHROME_NOT_FOUND';
  const status = unavailable ? 11 : 0;
  const checked = cli(status, 'doctor', 'publish.json', ...opts);
  assert.equal(checked.checks[0].code, unavailable || 'CHROME_LOCAL_CHECKS_OK');
  const valid = cli(status, 'validate', 'publish.json', ...opts);
  const dry = cli(status, 'submit', 'publish.json', '--dry-run', ...opts);
  assert.deepEqual(valid.targets, dry.targets);
  const target = dry.targets['toutiao.post'];
  assert.equal(target.transport, 'chrome');
  assert.equal(target.endpoint, 'handoff');
  assert.deepEqual(target.errors.map(i => i.rule), unavailable ? [unavailable] : []);
  assert.equal(fs.existsSync(profile), false);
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
  assert.equal(cli(11, 'doctor', 'publish.json', ...flags, '--mode', 'review').code, 'CHROME_PROFILE_BUSY');
  for (const args of [['validate', 'publish.json'], ['submit', 'publish.json', '--dry-run']]) {
    const blocked = cli(11, ...args, ...flags, '--mode', 'review');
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
