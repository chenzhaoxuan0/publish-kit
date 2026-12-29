// Pure offline regressions for G1 (per-attempt receipts), G2 (results[] attempt mapping),
// and G3 (runtime transport/isApi/browser evidence on receipts). No browser or network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixturePng } from './fixture-png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-attempt-rec-'));
const home = path.join(tmpRoot, 'home');
const config = path.join(tmpRoot, 'empty.yaml');
fs.writeFileSync(config, '{}\n');
const isolatedEnv = {
  LOCALAPPDATA: tmpRoot,
  PUBLISH_KIT_HOME: home,
  PUBLISH_KIT_CONFIG: config,
  OP_CONFIG_PATH: config,
  OP_LEDGER_AUTO_COMMIT: '0',
  OP_KEEP_STAGE: '1',
  OP_BROWSER_CONCURRENCY: '1',
  PUBLISH_KIT_BROWSER: 'ego-lite',
};
const savedEnv = Object.keys(isolatedEnv).map((k) => [k, process.env[k]]);
Object.assign(process.env, isolatedEnv);
after(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const { submitBundle } = await import('../lib/publish-engine.mjs');
const { attemptPath } = await import('../publish-all.mjs');
const { buildMinimalV2PublishJson } = await import('../lib/init-publish.mjs');
const { buildSlotResult, writeSlotResult } = await import('../../lib/driver-contract.mjs');

const videoBytes = Buffer.concat([
  Buffer.from('000000186674797069736f6d0000000069736f6d6d703432', 'hex'),
  Buffer.alloc(2048),
]);

test('G1/G2: retry writes attempt2 job and receipt without overwriting attempt1 failure evidence', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'g1-g2-'));
  const { targets } = buildMinimalV2PublishJson('douyin.image,toutiao.post');
  const bundlePath = path.join(dir, 'publish.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ schema_version: '2.0', targets }));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'media', 'img-01.png'), fixturePng(90, 90));

  assert.equal(attemptPath('/x/douyin.attempt1.receipt.json', 1), '/x/douyin.attempt1.receipt.json');
  assert.equal(attemptPath('/x/douyin.attempt1.receipt.json', 2), '/x/douyin.attempt2.receipt.json');
  assert.equal(attemptPath('/x/douyin.attempt1.job.json', 2), '/x/douyin.attempt2.job.json');
  assert.equal(attemptPath('/x/douyin.receipt.json', 1), '/x/douyin.receipt.json');
  assert.equal(attemptPath('/x/douyin.receipt.json', 2), '/x/douyin.attempt2.receipt.json');

  const seenCalls = [];
  const res = await submitBundle({
    bundlePath,
    stateless: true,
    mode: 'review',
    catalogPath: path.join(tmpRoot, 'absent.json'),
    _checkLogin: async () => ({ ok: true }),
    _runSlot: async (item, attempt) => {
      const job = JSON.parse(fs.readFileSync(item.args.jobFile, 'utf8'));
      seenCalls.push({ slot: item.slot, attempt, jobFile: item.args.jobFile, jobAttempt: job.attempt, receiptFile: job.receipt_file });
      if (item.slot === 'douyin' && attempt === 1) {
        writeSlotResult({
          receiptFile: job.receipt_file,
          job,
          status: 'error',
          ok: false,
          spaceId: '101',
          sideEffect: 'none',
          failure: { message: 'SYNTH first attempt readback mismatch', class: 'transient' },
          extra: { code: 'FIELD_UNVERIFIED' },
        });
        return {
          ...item,
          ok: false,
          code: 'FIELD_UNVERIFIED',
          secs: '6.2',
          space: '101',
          sideEffect: 'none',
          failureClass: 'transient',
          error: 'SYNTH first attempt readback mismatch',
          gaps: [],
          raw: 'FIELD_UNVERIFIED',
          tail: 'FIELD_UNVERIFIED',
        };
      }
      writeSlotResult({
        receiptFile: job.receipt_file,
        job,
        status: 'ready',
        ok: true,
        spaceId: item.slot === 'douyin' ? '102' : '103',
        sideEffect: 'draft',
        extra: { code: 'HANDOFF_READY' },
      });
      return {
        ...item,
        ok: true,
        code: 'HANDOFF_READY',
        secs: item.slot === 'douyin' ? '9.5' : '4.0',
        space: item.slot === 'douyin' ? '102' : '103',
        sideEffect: 'draft',
        gaps: [],
        raw: '',
        tail: '',
        resJson: { status: 'ready', code: 'HANDOFF_READY' },
      };
    },
  });

  assert.equal(res.exit_code, 0, JSON.stringify(res.results));
  const dyCalls = seenCalls.filter((c) => c.slot === 'douyin');
  assert.equal(dyCalls.length, 2);
  assert.equal(dyCalls[0].jobAttempt, 1);
  assert.equal(dyCalls[1].jobAttempt, 2);
  assert.notEqual(dyCalls[0].jobFile, dyCalls[1].jobFile);
  assert.notEqual(dyCalls[0].receiptFile, dyCalls[1].receiptFile);
  assert.match(dyCalls[0].receiptFile, /\.attempt1\.receipt\.json$/);
  assert.match(dyCalls[1].receiptFile, /\.attempt2\.receipt\.json$/);

  const rec1 = JSON.parse(fs.readFileSync(dyCalls[0].receiptFile, 'utf8'));
  const rec2 = JSON.parse(fs.readFileSync(dyCalls[1].receiptFile, 'utf8'));
  assert.deepEqual([rec1.attempt, rec1.ok, rec1.status, rec1.transport, rec1.isApi, rec1.browser], [1, false, 'error', 'ego-lite', false, 'ego-lite']);
  assert.equal(rec1.failure.message, 'SYNTH first attempt readback mismatch');
  assert.deepEqual([rec2.attempt, rec2.ok, rec2.status, rec2.transport, rec2.isApi, rec2.browser], [2, true, 'ready', 'ego-lite', false, 'ego-lite']);

  const dyRes = res.results.find((r) => r.slot === 'douyin');
  assert.equal(dyRes.attempt, 2);
  assert.equal(dyRes.attempts, 2);
  assert.equal(dyRes.retried, true);
  assert.equal(dyRes.retries, 1);
  assert.equal(dyRes.first_error, 'SYNTH first attempt readback mismatch');
  assert.equal(dyRes.receipt_file, dyCalls[1].receiptFile);
  assert.deepEqual(dyRes.attempt_receipts, [dyCalls[0].receiptFile, dyCalls[1].receiptFile]);
  assert.deepEqual(dyRes.attempt_history.map((h) => [h.attempt, h.ok, h.receipt_file]), [
    [1, false, dyCalls[0].receiptFile],
    [2, true, dyCalls[1].receiptFile],
  ]);
  assert.equal(res.receipt_paths.douyin, dyCalls[1].receiptFile);
  assert.deepEqual(res.attempt_receipts.douyin, [dyCalls[0].receiptFile, dyCalls[1].receiptFile]);

  const ttRes = res.results.find((r) => r.slot === 'toutiao-post');
  assert.equal(ttRes.attempt, 1);
  assert.equal(ttRes.attempts, 1);
  assert.equal(ttRes.retried, false);
  assert.equal(ttRes.retries, 0);
  assert.match(ttRes.receipt_file, /\.attempt1\.receipt\.json$/);
  assert.deepEqual(ttRes.attempt_receipts, [ttRes.receipt_file]);
  assert.equal(res.receipt_paths['toutiao-post'], ttRes.receipt_file);
  assert.deepEqual(res.attempt_receipts['toutiao-post'], [ttRes.receipt_file]);
});

test('G3: receipts inherit explicit transport/isApi/browser and never guess from spaceId', async () => {
  const chromeRec = buildSlotResult({
    job: { run_id: 'r', job_id: 'j1', attempt: 1, input_digest: 'd', target: 'weibo.post', slot: 'weibo', allowed_endpoint: 'handoff', transport: 'chrome' },
    status: 'ready',
    ok: true,
    spaceId: '202',
  });
  assert.deepEqual([chromeRec.transport, chromeRec.isApi, chromeRec.browser], ['chrome', false, 'chrome']);

  const egoRec = buildSlotResult({
    job: { run_id: 'r', job_id: 'j2', attempt: 1, input_digest: 'd', target: 'douyin.image', slot: 'douyin', allowed_endpoint: 'handoff', transport: 'ego-lite' },
    status: 'ready',
    ok: true,
    spaceId: '101',
  });
  assert.deepEqual([egoRec.transport, egoRec.isApi, egoRec.browser], ['ego-lite', false, 'ego-lite']);

  const apiRec = buildSlotResult({
    job: { run_id: 'r', job_id: 'j3', attempt: 1, input_digest: 'd', target: 'youtube.video', slot: 'youtube-video', allowed_endpoint: 'draft', transport: 'api' },
    status: 'ready',
    ok: true,
  });
  assert.deepEqual([apiRec.transport, apiRec.isApi, apiRec.browser], ['api', true, 'none']);

  const legacyRec = buildSlotResult({
    job: { run_id: 'r', job_id: 'j4', attempt: 1, input_digest: 'd', target: 'weibo.post', slot: 'weibo', allowed_endpoint: 'handoff' },
    status: 'ready',
    ok: true,
    spaceId: '999',
  });
  assert.equal(Object.hasOwn(legacyRec, 'transport'), false);
  assert.equal(Object.hasOwn(legacyRec, 'isApi'), false);
  assert.equal(Object.hasOwn(legacyRec, 'browser'), false);

  // Mixed Chrome + API bundle writes matching channel metadata onto both receipts.
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'g3-mixed-'));
  const profile = path.join(tmpRoot, 'publish-kit', 'chrome-test-profile');
  const { targets } = buildMinimalV2PublishJson('weibo.post,youtube.video');
  const bundlePath = path.join(dir, 'publish.json');
  fs.writeFileSync(bundlePath, JSON.stringify({ schema_version: '2.0', targets }));
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'media', 'img-01.png'), fixturePng(90, 90));
  fs.writeFileSync(path.join(dir, 'media', 'clip.mp4'), videoBytes);

  const sub = await submitBundle({
    bundlePath,
    stateless: true,
    browser: 'chrome',
    chromeProfile: profile,
    mode: 'review',
    catalogPath: path.join(tmpRoot, 'absent.json'),
    _checkChromeInstallation: () => ({ ok: true, code: 'SIMULATED' }),
    _runSlot: async (item) => {
      const job = JSON.parse(fs.readFileSync(item.args.jobFile, 'utf8'));
      writeSlotResult({
        receiptFile: job.receipt_file,
        job,
        status: 'ready',
        ok: true,
        spaceId: item.isApi ? '' : '202',
        sideEffect: 'draft',
      });
      return {
        ...item,
        ok: true,
        secs: '2.0',
        space: item.isApi ? '' : '202',
        sideEffect: 'draft',
        gaps: [],
        raw: '',
        tail: '',
        resJson: { status: 'ready' },
      };
    },
  });
  assert.equal(sub.exit_code, 0, JSON.stringify(sub.blocked_slots));
  const weiboRec = JSON.parse(fs.readFileSync(sub.receipt_paths.weibo, 'utf8'));
  const ytRec = JSON.parse(fs.readFileSync(sub.receipt_paths['youtube-video'], 'utf8'));
  assert.deepEqual([weiboRec.transport, weiboRec.isApi, weiboRec.browser], ['chrome', false, 'chrome']);
  assert.deepEqual([ytRec.transport, ytRec.isApi, ytRec.browser], ['api', true, 'none']);

  // Verify every API driver explicitly marks transport/isApi/browser in writeSlotResult calls.
  for (const name of ['wechat-article.mjs', 'wechat.mjs', 'youtube-video.mjs', 'x-post.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, 'platforms/', name), 'utf8');
    const calls = src.match(/writeSlotResult\(\{[\s\S]*?\}\);/g) || [];
    assert.ok(calls.length > 0, `${name} should call writeSlotResult`);
    for (const block of calls) {
      assert.match(block, /transport:\s*'api'/, `${name} missing transport: 'api'`);
      assert.match(block, /isApi:\s*true/, `${name} missing isApi: true`);
      assert.match(block, /browser:\s*'none'/, `${name} missing browser: 'none'`);
    }
  }
});
