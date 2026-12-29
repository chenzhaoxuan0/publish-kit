// Real bundle -> plan -> job -> scheduler. No Playwright, browser or network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-routing-'));
const profile = path.join(root, 'publish-kit', 'chrome-review-profile');
const config = path.join(root, 'empty.yaml');
fs.writeFileSync(config, '{}\n');
const isolated = {
  LOCALAPPDATA: root, PUBLISH_KIT_HOME: path.join(root, 'home'), OP_CONFIG_PATH: config,
  PUBLISH_KIT_CONFIG: config, OP_LEDGER_AUTO_COMMIT: '0', OP_BROWSER_CONCURRENCY: '8',
  PUBLISH_KIT_BROWSER: 'chrome', PUBLISH_KIT_CHROME_PROFILE: profile,
};
const before = Object.keys(isolated).map(key => [key, process.env[key]]);
Object.assign(process.env, isolated);
after(() => {
  for (const [key, value] of before) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});
const { submitBundle, validateBundlePlan } = await import('../lib/publish-engine.mjs');
const { inspectChrome, chromeTaskError } = await import('../lib/chrome-preflight.mjs');
const { getTargetSpec } = await import('../lib/schema-loader.mjs');
const { inspectTargets } = await import('../lib/target-doctor.mjs');
const article = { enabled: true, fields: { title: 'Test', body: 'Text', recommend_enabled: false } };
const text = { enabled: true, fields: { body: 'Test' } };
const x = transport => ({ enabled: true, fields: { body: 'Test', transport } });
function simulation(targets) {
  const dir = fs.mkdtempSync(path.join(root, 'case-'));
  const bundlePath = path.join(dir, 'publish.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ schema_version: '2.0', targets }));
  const calls = [];
  let active = 0, peak = 0;
  const options = {
    bundlePath, stateless: true, mode: 'review', catalogPath: path.join(root, 'absent'),
    _checkChromeInstallation: () => ({ ok: true, code: 'SIMULATED' }),
    _checkLogin: () => assert.fail('Ego login must not run'),
    _probeRunner: () => assert.fail('Ego probe must not run'),
    _runSlot: async (item, attempt) => {
      const job = JSON.parse(fs.readFileSync(item.args.jobFile, 'utf8'));
      calls.push({ job, item, attempt });
      if (!item.isApi) peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      if (!item.isApi) active--;
      return { ...item, ok: true, secs: 0, gaps: [], raw: '', tail: '', sideEffect: 'none', resJson: { status: 'ready' } };
    },
  };
  return { options, calls, peak: () => peak };
}

test('review routes through one serial Chrome lane, X API and Ego remain independent', async () => {
  const f = simulation({ 'toutiao.post': text, 'wechat.article': article, 'x.post': x('api') });
  const val = await validateBundlePlan(f.options);
  const dry = await submitBundle({ ...f.options, dryRun: true, browser: 'chrome', chromeProfile: profile });
  assert.equal(val.ok, true, JSON.stringify(val.issues));
  assert.deepEqual(val.targets, dry.targets);
  assert.equal(val.targets['x.post'].transport, 'api');
  assert.equal(val.targets['toutiao.post'].transport, 'chrome');
  assert.equal(val.targets['wechat.article'].endpoint, 'handoff');
  assert.equal(f.calls.length, 0);
  assert.equal(fs.existsSync(profile), false);
  const ego = await validateBundlePlan({ ...f.options, browser: 'ego-lite' });
  assert.equal(ego.targets['toutiao.post'].transport, 'ego-lite');
  const result = await submitBundle(f.options);
  assert.equal(result.exit_code, 0, JSON.stringify(result.blocked_slots));
  assert.equal(f.calls.length, 3);
  assert.equal(f.peak(), 1);
  for (const { item, job, attempt } of f.calls) {
    assert.equal(attempt, 1);
    assert.equal(item.transport, val.targets[job.target].transport);
    assert.equal(job.transport, item.transport);
    assert.equal(job.allowed_endpoint, item.isApi ? 'draft' : 'handoff');
    assert.ok(!item.args.autoPublish && !item.args.spaceId);
    assert.equal(Object.hasOwn(job, 'chromeProfile'), false);
  }
});

test('Chrome rejects mode, paid settings, unavailable dependencies and occupied profiles before dispatch', async () => {
  const f = simulation({ 'toutiao.post': text });
  const scriptPath = path.join(fileURLToPath(new URL('../../', import.meta.url)), getTargetSpec('douyin.image').script);
  for (const field of ['paid_switch', 'trial', 'schedule_at', 'auto_publish', 'takeover']) {
    assert.equal(chromeTaskError({ scriptPath, target: 'douyin.image', fields: { [field]: true },
      mode: 'review', endpoint: 'handoff' }).code, 'CHROME_REVIEW_ONLY');
  }
  for (const mode of ['auto', 'draft']) {
    const blocked = await submitBundle({ ...f.options, mode });
    assert.equal(blocked.exit_code, 11);
    assert.equal(blocked.blocked_slots[0].code, mode === 'draft' ? 'UNSUPPORTED_MODE' : 'CHROME_REVIEW_ONLY');
    assert.match(blocked.blocked_slots[0].reason, /review/);
  }
  const missing = { ok: false, code: 'CHROME_DEPENDENCY_MISSING', hint: 'need playwright-core' };
  const failed = await submitBundle({ ...f.options, _checkChromeInstallation: () => missing });
  assert.equal(failed.blocked_slots[0].code, missing.code);
  assert.equal(inspectChrome({ chromeProfile: path.join(root, 'Default'), mode: 'review' }).code, 'CHROME_PROFILE_INVALID');
  assert.equal(f.calls.length, 0);
  fs.mkdirSync(profile, { recursive: true });
  const lock = path.join(profile, 'SingletonLock');
  fs.writeFileSync(lock, 'busy');
  try {
    const mixed = simulation({ 'toutiao.post': text, 'x.post': x('api') });
    const preview = await validateBundlePlan(mixed.options);
    assert.equal(preview.targets['toutiao.post'].code, 'CHROME_PROFILE_BUSY');
    assert.equal(inspectTargets({ plan: preview }).find(c => c.target === 'toutiao.post').code, 'CHROME_PROFILE_BUSY');
    const real = await submitBundle(mixed.options);
    assert.equal(real.exit_code, 20);
    assert.deepEqual(mixed.calls.map(c => c.job.target), ['x.post']);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'busy');
  } finally { fs.unlinkSync(lock); }
});

test('draft blocks browser-routed WeChat, keeps X API preview and never starts Chrome', async () => {
  const f = simulation({ 'wechat.article': article, 'x.post': x('api') });
  const options = { ...f.options, mode: 'draft', _checkChromeInstallation: () => assert.fail('mode must block first') };
  const preview = await submitBundle({ ...options, dryRun: true });
  assert.equal(preview.code, 'PARTIAL_PLAN_BLOCKED');
  const blocked = preview.targets['wechat.article'];
  assert.equal(blocked.transport, 'chrome');
  assert.equal(blocked.code, 'UNSUPPORTED_MODE');
  const error = blocked.errors.find(i => i.rule === 'CHROME_REVIEW_ONLY');
  assert.equal(error.field_path, '--mode');
  assert.match(error.fix_hint, /不支持 --mode draft.*只支持 --mode review 人工交接.*--targets/);
  assert.deepEqual(preview.plan_slots.map(s => [s.target, s.transport, s.endpoint]), [['x.post', 'api', 'draft']]);
  assert.equal(f.calls.length, 0);
  const result = await submitBundle(options);
  assert.equal(result.exit_code, 20);
  assert.deepEqual(f.calls.map(c => [c.job.target, c.job.transport, c.job.allowed_endpoint]), [['x.post', 'api', 'draft']]);
});

test('missing explicit review blocks only Chrome, including when selected by environment', async () => {
  const f = simulation({ 'toutiao.post': text, 'x.post': x('api') });
  const options = { ...f.options, mode: undefined };
  const preview = await validateBundlePlan(options);
  assert.equal(preview.targets['toutiao.post'].code, 'CHROME_REVIEW_ONLY');
  assert.equal(preview.targets['x.post'].transport, 'api');
  const result = await submitBundle(options);
  assert.equal(result.exit_code, 20);
  assert.deepEqual(f.calls.map(c => c.job.transport), ['api']);
  const ego = await validateBundlePlan({ ...options, browser: 'ego-lite' });
  assert.equal(ego.targets['toutiao.post'].transport, 'ego-lite');
  assert.equal(ego.ok, true);
});

test('the Chrome worker receives the configuration path chosen by its host layout', async () => {
  const kitConfig = path.join(root, 'kit-only.yaml');
  fs.writeFileSync(kitConfig, '{}\n');
  const inKit = path.basename(fileURLToPath(new URL('../', import.meta.url))) === 'core';
  const f = simulation({ 'toutiao.post': text });
  const captured = [];
  process.env.PUBLISH_KIT_CONFIG = kitConfig;
  try {
    await submitBundle({
      ...f.options, _runSlot: undefined,
      _browserRunners: {
        createChromeRunner: () => ({
          async run({ args }) {
            captured.push([args.configPath, args.stateless]);
            throw new Error('CHROME_REVIEW_BLOCKED');
          },
          close() {},
        }),
        runEgoScript: async () => { captured.push('unexpected Ego call'); },
      },
    });
    assert.deepEqual(captured, [[inKit ? kitConfig : config, true]]);
  } finally {
    process.env.PUBLISH_KIT_CONFIG = config;
  }
});

test('a Chrome guard error fails the slot without retries, API fallback or Ego probes', async () => {
  const f = simulation({ 'x.post': x('browser') });
  const run = f.options._runSlot;
  const result = await submitBundle({ ...f.options, _runSlot: async (...args) => ({
    ...await run(...args), ok: false, code: 'CHROME_REVIEW_BLOCKED', error: 'CHROME_REVIEW_BLOCKED',
    failureClass: 'transient', resJson: { status: 'error' },
  }) });
  assert.equal(result.ok, false);
  assert.equal(result.results[0].code, 'CHROME_REVIEW_BLOCKED');
  assert.deepEqual(f.calls.map(c => c.job.transport), ['chrome']);
});
