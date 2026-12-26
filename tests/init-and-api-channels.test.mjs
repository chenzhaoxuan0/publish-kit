// tests/init-and-api-channels.test.mjs — v2.2.0 init CLI, YouTube/X API guards, and clean-env check:readme

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '../core/lib/bundle-validator.mjs';
import { uploadYoutubeVideo } from '../platforms/youtube-video.mjs';
import { postToX } from '../platforms/x-post.mjs';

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
