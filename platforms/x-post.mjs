#!/usr/bin/env node
// platforms/x-post.mjs — X API v2 posting driver (pure Node fetch, zero browser)
//
// Credentials strictly from env or out-of-repo config (NEVER stored in repo, NEVER logged):
//   - X_ACCESS_TOKEN (OAuth 2.0 User Context)
//   - or X_API_KEY + X_API_SECRET + X_OAUTH_TOKEN + X_OAUTH_TOKEN_SECRET (OAuth 1.0a env check)
//
// Hard Review Safety Guard:
//   - X API v2 has NO draft box endpoint (POST /2/tweets publishes live immediately!).
//   - Therefore --mode review (default!) NEVER calls live POST /2/tweets — it validates inputs,
//     builds the exact request plan, and exits cleanly with API_DRY_RUN_READY.
//   - Live API calls ONLY execute when explicit mode === 'auto' (or confirmLiveApi: true) AND
//     valid credentials are present.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from '../lib/config.mjs';
import { loadDriverJob, writeSlotResult, createFieldsReport } from '../lib/driver-contract.mjs';

const STEP = 'x-post';
const TWEETS_URL = 'https://api.x.com/2/tweets';
const MEDIA_UPLOAD_URL = 'https://upload.x.com/1.1/media/upload.json';
const MEDIA_METADATA_URL = 'https://upload.x.com/1.1/media/metadata/create.json';

function safeCfgHint(section, key) {
  try {
    return cfg.hint(section, key) || '';
  } catch {
    return '';
  }
}

export function resolveXCredentials({ env = process.env } = {}) {
  const accessToken = String(env.X_ACCESS_TOKEN || safeCfgHint('x', 'access_token') || '').trim();
  if (accessToken) return { mode: 'oauth2', accessToken };
  const apiKey = String(env.X_API_KEY || safeCfgHint('x', 'api_key') || '').trim();
  const apiSecret = String(env.X_API_SECRET || safeCfgHint('x', 'api_secret') || '').trim();
  const oauthToken = String(env.X_OAUTH_TOKEN || safeCfgHint('x', 'oauth_token') || '').trim();
  const oauthSecret = String(env.X_OAUTH_TOKEN_SECRET || safeCfgHint('x', 'oauth_token_secret') || '').trim();
  if (apiKey && apiSecret && oauthToken && oauthSecret) return { mode: 'oauth1_env', apiKey, oauthToken };
  return { mode: 'missing' };
}

export function buildXPostPlan({
  text,
  thread = [],
  images = [],
  video = '',
  altTexts = [],
  replySettings,
  poll,
  quoteTweetId,
  inReplyToTweetId,
  communityId,
  forSuperFollowersOnly,
} = {}) {
  const bodyText = String(text || '').trim();
  if (!bodyText) throw new Error('x.post requires non-empty text');
  if ([...bodyText].length > 280) throw new Error('x.post text exceeds 280 code points');

  const imgList = (Array.isArray(images) ? images : []).filter(Boolean);
  if (imgList.length > 4) throw new Error('x.post supports at most 4 images');
  if (imgList.length > 0 && video) throw new Error('x.post cannot combine images and video in one post');

  const tweetPayload = { text: bodyText };
  if (replySettings) {
    const allowed = ['everyone', 'following', 'mentionedUsers', 'subscribers'];
    if (!allowed.includes(replySettings)) throw new Error(`invalid reply_settings: ${replySettings}`);
    tweetPayload.reply_settings = replySettings;
  }
  if (poll && typeof poll === 'object') {
    const opts = Array.isArray(poll.options) ? poll.options.map((o) => String(o).trim()).filter(Boolean) : [];
    const mins = Number(poll.duration_minutes);
    if (opts.length < 2 || opts.length > 4) throw new Error('x.post poll requires 2..4 options');
    if (!Number.isFinite(mins) || mins < 5 || mins > 10080) throw new Error('x.post poll duration_minutes must be 5..10080');
    tweetPayload.poll = { options: opts, duration_minutes: mins };
  }
  if (quoteTweetId) tweetPayload.quote_tweet_id = String(quoteTweetId).trim();
  if (inReplyToTweetId) tweetPayload.reply = { in_reply_to_tweet_id: String(inReplyToTweetId).trim() };
  if (communityId) tweetPayload.community_id = String(communityId).trim();
  if (typeof forSuperFollowersOnly === 'boolean') tweetPayload.for_super_followers_only = forSuperFollowersOnly;

  const threadTexts = (Array.isArray(thread) ? thread : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  for (const t of threadTexts) {
    if ([...t].length > 280) throw new Error('x.post thread reply exceeds 280 code points');
  }

  return {
    endpoint: TWEETS_URL,
    tweetPayload,
    media: {
      images: imgList.map((p) => path.basename(String(p))),
      video: video ? path.basename(String(video)) : null,
      altTexts: (Array.isArray(altTexts) ? altTexts : []).map((s) => String(s || '')),
    },
    thread: threadTexts,
  };
}

export async function postToX(opts = {}, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const mode = String(opts.mode || 'review').toLowerCase();
  const liveAllowed = mode === 'auto' || opts.confirmLiveApi === true;
  const text =
    opts.body !== undefined
      ? String(opts.body)
      : opts.bodyFile && fs.existsSync(opts.bodyFile)
        ? fs.readFileSync(opts.bodyFile, 'utf8')
        : '';

  const plan = buildXPostPlan({
    text,
    thread: opts.thread,
    images: opts.images,
    video: opts.video,
    altTexts: opts.altTexts,
    replySettings: opts.replySettings,
    poll: opts.poll,
    quoteTweetId: opts.quoteTweetId,
    inReplyToTweetId: opts.inReplyToTweetId,
    communityId: opts.communityId,
    forSuperFollowersOnly: opts.forSuperFollowersOnly,
  });

  // HARD GUARD: X API v2 has no draft endpoint — review/dry-run NEVER calls POST /2/tweets!
  if (!liveAllowed || opts.dryRun) {
    return {
      ok: true,
      code: 'API_DRY_RUN_READY',
      dryRun: true,
      reason: 'x_api_has_no_draft_endpoint_review_never_posts_live',
      plan,
    };
  }

  const creds = resolveXCredentials({ env });
  if (creds.mode === 'missing') {
    return {
      ok: false,
      code: 'CREDENTIALS_REQUIRED',
      error: 'Missing X_ACCESS_TOKEN (OAuth 2.0) or OAuth 1.0a env credentials',
      plan,
    };
  }

  const authHeader = creds.mode === 'oauth2' ? `Bearer ${creds.accessToken}` : `OAuth oauth_consumer_key="${creds.apiKey}"`;
  const mediaIds = [];
  const mediaFiles = [...(Array.isArray(opts.images) ? opts.images : []), ...(opts.video ? [opts.video] : [])].filter(Boolean);
  const altList = Array.isArray(opts.altTexts) ? opts.altTexts : [];

  for (let i = 0; i < mediaFiles.length; i++) {
    const filePath = String(mediaFiles[i]);
    if (!fs.existsSync(filePath)) {
      return { ok: false, code: 'MEDIA_MISSING', error: `Media file not found: ${filePath}` };
    }
    const bytes = fs.readFileSync(filePath);
    const upRes = await fetchImpl(MEDIA_UPLOAD_URL, {
      method: 'POST',
      headers: {
        authorization: authHeader,
        'content-type': 'application/octet-stream',
      },
      body: bytes,
    });
    if (!upRes.ok) {
      return { ok: false, code: 'X_MEDIA_UPLOAD_FAILED', status: upRes.status, error: `HTTP ${upRes.status}` };
    }
    const upData = await upRes.json();
    const mediaId = String(upData?.media_id_string || upData?.media_id || '');
    if (mediaId) {
      mediaIds.push(mediaId);
      if (altList[i]) {
        await fetchImpl(MEDIA_METADATA_URL, {
          method: 'POST',
          headers: {
            authorization: authHeader,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ media_id: mediaId, alt_text: { text: String(altList[i]) } }),
        });
      }
    }
  }

  const rootPayload = { ...plan.tweetPayload };
  if (mediaIds.length > 0) rootPayload.media = { media_ids: mediaIds };

  const rootRes = await fetchImpl(TWEETS_URL, {
    method: 'POST',
    headers: {
      authorization: authHeader,
      'content-type': 'application/json',
    },
    body: JSON.stringify(rootPayload),
  });
  if (!rootRes.ok) {
    return { ok: false, code: 'X_TWEET_POST_FAILED', status: rootRes.status, error: `HTTP ${rootRes.status}` };
  }
  const rootData = await rootRes.json();
  const rootId = String(rootData?.data?.id || '');
  const threadIds = [];
  let prevId = rootId;

  for (const replyText of plan.thread) {
    const rRes = await fetchImpl(TWEETS_URL, {
      method: 'POST',
      headers: {
        authorization: authHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        text: replyText,
        reply: { in_reply_to_tweet_id: prevId },
      }),
    });
    if (!rRes.ok) {
      return {
        ok: false,
        code: 'X_THREAD_REPLY_FAILED',
        status: rRes.status,
        rootId,
        threadIds,
        error: `HTTP ${rRes.status}`,
      };
    }
    const rData = await rRes.json();
    prevId = String(rData?.data?.id || '');
    if (prevId) threadIds.push(prevId);
  }

  return {
    ok: true,
    code: 'PUBLISHED',
    tweetId: rootId,
    threadIds,
    mediaIds,
    url: rootId ? `https://x.com/i/web/status/${rootId}` : '',
  };
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
})();

if (isMain && !globalThis.__OP_NO_AUTORUN) {
  const args = parseCliArgs(process.argv.slice(2));
  const job = args['job-file'] ? loadDriverJob({ opArgs: { jobFile: args['job-file'] } }) : null;
  const f = job?.fields || {};
  const a = job?.assets || {};
  let bodyFile = args['body-file'] || f.body_file || '';
  if (bodyFile && !path.isAbsolute(bodyFile) && job?.job_file) {
    bodyFile = path.join(path.dirname(path.dirname(job.job_file)), bodyFile);
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);
  const res = await postToX({
    mode: args.mode || 'review',
    confirmLiveApi: Boolean(args['confirm-live-api']),
    dryRun: Boolean(args['dry-run']),
    body: args.body !== undefined ? args.body : f.body,
    bodyFile: bodyFile || undefined,
    thread: f.thread,
    images: Array.isArray(a.images) ? a.images : [],
    video: a.video?.path || a.video || '',
    altTexts: f.alt_texts,
    replySettings: f.reply_settings,
    poll: f.poll,
    quoteTweetId: f.quote_tweet_id,
    inReplyToTweetId: f.in_reply_to_tweet_id,
    communityId: f.community_id,
    forSuperFollowersOnly: f.for_super_followers_only,
  });
  const sideEffect =
    res.code === 'API_DRY_RUN_READY' || res.code === 'CREDENTIALS_REQUIRED'
      ? 'none'
      : res.ok
        ? 'publish_clicked'
        : 'none';
  const resultFile = args['result-json'] || '';
  const receiptFile = job?.receipt_file || '';
  if (resultFile || receiptFile) {
    writeSlotResult({
      resultFile,
      receiptFile,
      job,
      endpoint: job?.allowed_endpoint || (args.mode === 'auto' ? 'auto_publish' : 'review'),
      status: res.ok ? 'ready' : 'error',
      ok: Boolean(res.ok),
      sideEffect,
      failure: res.ok ? null : (res.error || res.reason || res.code || 'x_post_failed'),
      fieldsReport: fieldsReport.finalize([]),
      extra: { step: STEP, ...res },
    });
  }
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : res.code === 'CREDENTIALS_REQUIRED' ? 10 : 1);
}
