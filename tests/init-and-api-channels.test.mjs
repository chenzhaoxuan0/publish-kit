// tests/init-and-api-channels.test.mjs — v2.2.0 init CLI, YouTube/X API guards, and clean-env check:readme

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '../core/lib/bundle-validator.mjs';
import { uploadYoutubeVideo, buildMultipartRelatedBody, validateGoogleClientSecret } from '../platforms/youtube-video.mjs';
import { postToX, buildOAuth1Header, probeXCredentials, resolveXCredentials } from '../platforms/x-post.mjs';
import { loadOutOfRepoEnvFile, screenshotDir } from '../lib/config.mjs';

globalThis.__OP_NO_AUTORUN = true;
const { countXWeightedChars } = await import('../platforms/x-post-browser.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('init CLI: generates minimal valid v2 publish.json passing validateBundle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-init-cli-'));
  try {
    const outFile = path.join(tmp, 'publish.json');
    const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
    const r = spawnSync(process.execPath, [cli, 'init', '--targets', 'youtube.video,x.post,toutiao.post', '--out', outFile, '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.targets, ['youtube.video', 'x.post', 'toutiao.post']);

    const doc = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(doc.schema_version, '2.0');
    assert.equal(doc.targets['youtube.video'].fields.privacy_status, 'private');

    fs.mkdirSync(path.join(tmp, 'media'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'media', 'clip.mp4'),
      Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'), Buffer.alloc(64)])
    );
    const val = validateBundle(outFile, { stateless: true });
    assert.equal(val.ok, true, JSON.stringify(val.issues));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('youtube.video: mock-HTTP review mode forces privacyStatus=private', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-yt-api-'));
  const vid = path.join(tmp, 'demo.mp4');
  fs.writeFileSync(vid, Buffer.from('0000ftypmp42'));
  try {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
      if (String(url).includes('uploadType=resumable')) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://upload.example/s1' : null) },
        };
      }
      return { ok: true, status: 200, json: async () => ({ id: 'yt_mock_1' }) };
    };
    const res = await uploadYoutubeVideo(
      { video: vid, title: 'Review Private Guard', privacyStatus: 'public', mode: 'review' },
      { fetchImpl: mockFetch, env: { YOUTUBE_ACCESS_TOKEN: 'SYNTHETIC_TEST_TOKEN' } }
    );
    assert.equal(res.ok, true);
    assert.equal(res.privacyStatus, 'private');
    assert.equal(res.videoId, 'yt_mock_1');
    const initBody = JSON.parse(calls[0].body);
    assert.equal(initBody.status.privacyStatus, 'private');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('x.post: mock-HTTP review mode HARD-BLOCKS live POST /2/tweets', async () => {
  let liveHits = 0;
  const res = await postToX(
    { body: 'Review dry-run guard test', thread: ['Follow-up'], mode: 'review' },
    {
      fetchImpl: async () => {
        liveHits += 1;
        throw new Error('MUST NOT HIT LIVE API IN REVIEW MODE');
      },
      env: { X_ACCESS_TOKEN: 'SYNTHETIC_TEST_TOKEN' },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.code, 'API_DRY_RUN_READY');
  assert.equal(liveHits, 0);
  assert.equal(res.plan.tweetPayload.text, 'Review dry-run guard test');
});

test('check:readme passes deterministically under empty non-existent PUBLISH_KIT_HOME', () => {
  const emptyHome = path.join(os.tmpdir(), `pk-empty-home-${Date.now()}`);
  const env = { ...process.env, PUBLISH_KIT_HOME: emptyHome };
  delete env.OP_CONFIG_PATH;
  delete env.PUBLISH_KIT_CONFIG;
  delete env.OP_STATELESS;
  delete env.YOUTUBE_ACCESS_TOKEN;
  delete env.X_ACCESS_TOKEN;

  const r = spawnSync(
    process.execPath,
    [path.join(ROOT, 'core', 'gen-capability-matrix.mjs'), '--check-readme', path.join(ROOT, 'README.md')],
    { cwd: ROOT, env, encoding: 'utf8', windowsHide: true }
  );
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.match(r.stdout, /README_OK/);
  assert.equal(fs.existsSync(emptyHome), false);
});

function makeScrubbedEnv(pkHome) {
  const env = { ...process.env, PUBLISH_KIT_HOME: pkHome };
  for (const k of Object.keys(env)) {
    if (
      k === 'OP_CONFIG_PATH' ||
      k === 'PUBLISH_KIT_CONFIG' ||
      k === 'OP_STATELESS' ||
      k === 'OP_KEEP_STAGE' ||
      k.startsWith('X_') ||
      k.startsWith('YOUTUBE_') ||
      k.startsWith('WECHAT_')
    ) {
      delete env[k];
    }
  }
  return env;
}

test('v2.2.1 clean-env: text-only x.post submit --mode review exits 0 with API_DRY_RUN_READY, canonical receipt, clean dry-run', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-w6d-x-'));
  const pkHome = path.join(tmp, 'pk-home');
  const env = { ...makeScrubbedEnv(pkHome), X_TRANSPORT: 'api' };
  const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
  try {
    const pubPath = path.join(tmp, 'publish.json');
    fs.writeFileSync(
      pubPath,
      JSON.stringify({
        schema_version: '2.0',
        common: {},
        targets: { 'x.post': { enabled: true, fields: { body: 'Text-only v2.2.1 X review test.' } } },
      }),
      'utf8'
    );

    const dry = spawnSync(process.execPath, [cli, 'submit', pubPath, '--mode', 'review', '--dry-run', '--json'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(dry.status, 0, dry.stderr || dry.stdout);
    const dryOut = JSON.parse(dry.stdout);
    const xPlanSlot = dryOut.plan_slots.find((s) => s.target === 'x.post');
    assert.ok(xPlanSlot && !xPlanSlot.side_effect.includes('草稿箱'));
    assert.match(xPlanSlot.side_effect, /dry-run|不发帖/);
    assert.equal(fs.existsSync(pkHome), false, '--dry-run must leave PUBLISH_KIT_HOME clean');

    const r = spawnSync(process.execPath, [cli, 'submit', pubPath, '--mode', 'review', '--json'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.code, 'API_DRY_RUN_READY');
    assert.ok(out.staging_dir && out.staging_dir.startsWith(path.resolve(pkHome)));
    const recPath = out.receipt_paths['x-post'];
    assert.ok(recPath && fs.existsSync(recPath), `missing canonical receipt: ${recPath}`);
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    assert.equal(rec.code, 'API_DRY_RUN_READY');
    assert.equal(rec.dryRun, true);
    assert.equal(r.stdout.includes('op ledger'), false);
    const xLogs = (out.logs || []).join('\n');
    for (const forbidden of ['mp.weixin.qq.com', '永久素材', '素材库配额', '草稿箱', '台账']) {
      assert.equal(xLogs.includes(forbidden), false, `x.post logs must not contain ${forbidden}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.2.1 clean-env: youtube.video CREDENTIALS_REQUIRED surfaces verbatim env error, forcedPrivate=true, zero op ledger', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-w6d-yt-'));
  const pkHome = path.join(tmp, 'pk-home');
  const env = makeScrubbedEnv(pkHome);
  const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
  try {
    fs.mkdirSync(path.join(tmp, 'media'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'media', 'clip.mp4'),
      Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'), Buffer.alloc(2048)])
    );
    const pubPath = path.join(tmp, 'publish.json');
    fs.writeFileSync(
      pubPath,
      JSON.stringify({
        schema_version: '2.0',
        common: {},
        targets: {
          'youtube.video': {
            enabled: true,
            fields: { title: 'Clean Env YT', body: 'Testing verbatim CREDENTIALS_REQUIRED.' },
            assets: { video: 'media/clip.mp4' },
          },
        },
      }),
      'utf8'
    );
    const ytDry = spawnSync(process.execPath, [cli, 'submit', pubPath, '--mode', 'review', '--dry-run', '--json'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(ytDry.status, 0, ytDry.stderr || ytDry.stdout);
    const ytPlanSlot = JSON.parse(ytDry.stdout).plan_slots.find((s) => s.target === 'youtube.video');
    assert.ok(ytPlanSlot && !ytPlanSlot.side_effect.includes('草稿箱'));
    assert.match(ytPlanSlot.side_effect, /YouTube/i);
    assert.match(ytPlanSlot.side_effect, /private/i);

    const r = spawnSync(process.execPath, [cli, 'submit', pubPath, '--mode', 'review', '--json'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 10, r.stderr || r.stdout);
    const out = JSON.parse(r.stdout);
    assert.equal(out.code, 'CREDENTIALS_REQUIRED');
    assert.equal(out.next_action, 'CONFIGURE_API_CREDENTIALS');
    const ytRes = out.results.find((x) => x.slot === 'youtube-video');
    assert.ok(ytRes && ytRes.code === 'CREDENTIALS_REQUIRED');
    assert.match(ytRes.error, /YOUTUBE_ACCESS_TOKEN/);
    assert.equal(/退出码 10/.test(ytRes.error), false);
    const recPath = out.receipt_paths['youtube-video'];
    assert.ok(recPath && fs.existsSync(recPath));
    const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
    assert.equal(rec.forcedPrivate, true);
    assert.equal(rec.privacyOverridden, false);
    assert.equal(fs.existsSync(path.join(out.delivery_dir, 'video')), false);
    assert.equal(r.stdout.includes('op ledger'), false);
    const ytLogs = (out.logs || []).join('\n');
    for (const forbidden of ['mp.weixin.qq.com', '永久素材', '素材库配额', '草稿箱', '台账', '没写 covers']) {
      assert.equal(ytLogs.includes(forbidden), false, `youtube.video logs must not contain ${forbidden}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2.2.3: doctor --probe-api scrubbed, OAuth 1.0a HMAC-SHA1, X OAuth2 refresh, YouTube multipart captions', async () => {
  const emptyHome = path.join(os.tmpdir(), `pk-v223-probe-${Date.now()}`);
  const env = makeScrubbedEnv(emptyHome);
  const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');

  // 1) doctor --probe-api --json cleanly returns exit 10 + CREDENTIALS_REQUIRED (zero network)
  const docProbe = spawnSync(process.execPath, [cli, 'doctor', '--probe-api', '--json'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(docProbe.status, 10, docProbe.stderr || docProbe.stdout);
  const dp = JSON.parse(docProbe.stdout);
  assert.equal(dp.apiProbes.youtube.code, 'CREDENTIALS_REQUIRED');
  assert.equal(dp.apiProbes.x.code, 'CREDENTIALS_REQUIRED');
  assert.equal(fs.existsSync(emptyHome), false);

  // 2) OAuth 1.0a HMAC-SHA1 header includes real signature
  const o1 = buildOAuth1Header({
    method: 'GET',
    url: 'https://api.x.com/2/users/me',
    consumerKey: 'ck',
    consumerSecret: 'cs',
    token: 'tk',
    tokenSecret: 'ts',
    nonce: 'n1',
    timestamp: '1700000000',
  });
  assert.match(o1, /^OAuth .*oauth_signature="[^"]+".*oauth_signature_method="HMAC-SHA1"/);

  // 3) X_BEARER_TOKEN ignored + OAuth 2.0 refresh mock
  assert.equal(resolveXCredentials({ env: { X_BEARER_TOKEN: 'ignored' } }).mode, 'missing');
  const px = await probeXCredentials({
    env: { X_CLIENT_ID: 'cid', X_REFRESH_TOKEN: 'rt' },
    fetchImpl: async (url) =>
      String(url).includes('/2/oauth2/token')
        ? { ok: true, status: 200, json: async () => ({ access_token: 'tok_r' }) }
        : { ok: true, status: 200, json: async () => ({ data: { id: '1', username: 'u', name: 'N' } }) },
  });
  assert.equal(px.ok, true);
  assert.equal(px.code, 'AUTH_OK');
  assert.equal(px.authMode, 'oauth2_refresh');

  // 4) YouTube captions.insert multipart/related binary buffer
  const mp = buildMultipartRelatedBody({
    metadata: { snippet: { videoId: 'v1', language: 'en', name: 'EN' } },
    binaryBuffer: Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHi\n'),
    boundary: 'b_test',
  });
  assert.equal(mp.contentType, 'multipart/related; boundary=b_test');
  assert.ok(mp.body.includes(Buffer.from('Content-Type: application/octet-stream')));
  assert.ok(mp.body.includes(Buffer.from('Hi')));
});

test('v2.3.0: X browser-default dry-run, doctor envFilePath/envFilePresent, out-of-repo .env loader, client_secret guard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-v230-'));
  const pkHome = path.join(tmp, 'pk-home');
  const env = makeScrubbedEnv(pkHome);
  const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
  try {
    // 1) X browser-default --dry-run (zero creds -> ego-lite, $0 API cost)
    const pubPath = path.join(tmp, 'publish.json');
    fs.writeFileSync(
      pubPath,
      JSON.stringify({
        schema_version: '2.0',
        common: {},
        targets: { 'x.post': { enabled: true, fields: { body: 'Zero-cost browser default test.' } } },
      }),
      'utf8'
    );
    const bDry = spawnSync(process.execPath, [cli, 'submit', pubPath, '--mode', 'review', '--dry-run', '--json'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(bDry.status, 0, bDry.stderr || bDry.stdout);
    const bOut = JSON.parse(bDry.stdout);
    assert.equal(bOut.effective_endpoints['x.post'].transport, 'ego-lite');
    assert.match(bOut.plan_slots[0].side_effect, /零 API 成本|浏览器/);
    assert.equal(countXWeightedChars('你好ab'), 6);

    // 2) doctor --json exposes envFilePath & envFilePresent=false when absent
    const d1 = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true });
    assert.equal(d1.status, 0, d1.stderr || d1.stdout);
    const d1Out = JSON.parse(d1.stdout);
    assert.equal(d1Out.envFilePath, path.join(pkHome, '.env'));
    assert.equal(d1Out.envFilePresent, false);

    // 3) Out-of-repo .env loader populates missing keys without overriding process.env, refuses repo cwd
    fs.mkdirSync(pkHome, { recursive: true });
    fs.writeFileSync(path.join(pkHome, '.env'), 'FROM_ENV_FILE=yes\nOVERRIDE_CHECK=file\n', 'utf8');
    const bag = { OVERRIDE_CHECK: 'env' };
    const loaded = loadOutOfRepoEnvFile({ envDir: pkHome, targetEnv: bag, cwd: ROOT });
    assert.equal(loaded.loaded, true);
    assert.equal(bag.FROM_ENV_FILE, 'yes');
    assert.equal(bag.OVERRIDE_CHECK, 'env');
    assert.equal(loadOutOfRepoEnvFile({ envDir: ROOT, targetEnv: {}, cwd: ROOT }).refused, 'refused_repo_or_cwd_env_file');

    const d2 = spawnSync(process.execPath, [cli, 'doctor', '--json'], { cwd: ROOT, env, encoding: 'utf8', windowsHide: true });
    assert.equal(JSON.parse(d2.stdout).envFilePresent, true);

    // 4) client_secret paste-pollution guard
    assert.equal(validateGoogleClientSecret('GOCSPX-clean_123').ok, true);
    assert.equal(validateGoogleClientSecret('GOCSPX-bad Authorization code=xyz').code, 'invalid_client_secret_format');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bare PUBLISH_KIT_HOME screenshotDir never throws, __OP_ARGS__.screenshot_dir wins, installed skill headers match package version', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-v234-'));
  const pkHome = path.join(tmp, 'empty-pk-home');
  const bridgedShot = path.join(tmp, 'ipc-shots');
  const savedShot = process.env.OP_SCREENSHOT_DIR;
  const savedHome = process.env.PUBLISH_KIT_HOME;
  const savedStateless = process.env.OP_STATELESS;
  const savedCfg = process.env.PUBLISH_KIT_CONFIG;
  const savedOpCfg = process.env.OP_CONFIG_PATH;
  const hadArgs = '__OP_ARGS__' in globalThis;
  const savedArgs = globalThis.__OP_ARGS__;
  delete process.env.OP_SCREENSHOT_DIR;
  delete process.env.PUBLISH_KIT_CONFIG;
  delete process.env.OP_CONFIG_PATH;
  delete process.env.OP_STATELESS;
  delete globalThis.__OP_ARGS__;
  try {
    // 1) Bare PUBLISH_KIT_HOME (no OP_STATELESS, no config.yaml) MUST NOT throw & resolves to <pkHome>/screenshots
    process.env.PUBLISH_KIT_HOME = pkHome;
    const dir = screenshotDir();
    assert.equal(dir, path.join(pkHome, 'screenshots'));
    assert.equal(path.resolve(dir).toLowerCase().startsWith(path.resolve(ROOT).toLowerCase()), false, 'screenshotDir must NEVER resolve inside publish-kit repo');

    // 2) Empty env + globalThis.__OP_ARGS__.screenshot_dir (EgoLite IPC simulation)
    delete process.env.PUBLISH_KIT_HOME;
    globalThis.__OP_ARGS__ = { screenshot_dir: bridgedShot };
    assert.equal(screenshotDir(), path.resolve(bridgedShot));

    // 3) Check the installed headers, including both the description and title in SKILL.md.
    const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    delete globalThis.__OP_ARGS__;
    const skillOut = path.join(tmp, 'installed-skill');
    const cli = path.join(ROOT, 'bin', 'publish-kit.mjs');
    const r = spawnSync(process.execPath, [cli, 'install-skill', '--dir', skillOut, '--json'], {
      cwd: ROOT,
      env: makeScrubbedEnv(pkHome),
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const rels = ['SKILL.md', 'INSTALL.md', 'references/commands.md', 'references/troubleshooting.md'];
    const contents = rels.map((rel) => {
      const full = path.join(skillOut, rel);
      assert.equal(fs.existsSync(full), true, `missing installed skill file: ${rel}`);
      return fs.readFileSync(full, 'utf8');
    });
    for (let i = 0; i < rels.length; i++) {
      const head = contents[i].split(/\r?\n/).slice(0, 12).join('\n');
      const versions = head.match(/v\d+\.\d+\.\d+/g);
      const expected = Array(rels[i] === 'SKILL.md' ? 2 : 1).fill(`v${version}`);
      assert.deepEqual(versions, expected, `${rels[i]} should reflect v${version}`);
    }
    assert.equal(contents.some((c) => c.includes('schedule_at')), true, 'installed skill docs must mention schedule_at');
    assert.equal(contents[3].includes('invalid_client_secret_format'), true, 'troubleshooting.md must include invalid_client_secret_format');
  } finally {
    if (savedShot === undefined) delete process.env.OP_SCREENSHOT_DIR; else process.env.OP_SCREENSHOT_DIR = savedShot;
    if (savedHome === undefined) delete process.env.PUBLISH_KIT_HOME; else process.env.PUBLISH_KIT_HOME = savedHome;
    if (savedStateless === undefined) delete process.env.OP_STATELESS; else process.env.OP_STATELESS = savedStateless;
    if (savedCfg === undefined) delete process.env.PUBLISH_KIT_CONFIG; else process.env.PUBLISH_KIT_CONFIG = savedCfg;
    if (savedOpCfg === undefined) delete process.env.OP_CONFIG_PATH; else process.env.OP_CONFIG_PATH = savedOpCfg;
    if (hadArgs) globalThis.__OP_ARGS__ = savedArgs; else delete globalThis.__OP_ARGS__;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
