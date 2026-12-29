#!/usr/bin/env node
// platforms/x-post.mjs — X API v2 posting driver (pure Node fetch, zero browser)
//
// Credentials strictly from env or out-of-repo config (NEVER stored in repo, NEVER logged):
//   1. X_ACCESS_TOKEN (OAuth 2.0 User Context Bearer)
//   2. X_CLIENT_ID + X_REFRESH_TOKEN (+ optional X_CLIENT_SECRET for confidential clients)
//   3. X_API_KEY + X_API_SECRET + X_OAUTH_TOKEN + X_OAUTH_TOKEN_SECRET (OAuth 1.0a HMAC-SHA1)
//   Note: app-only X_BEARER_TOKEN is intentionally ignored (cannot post or call /2/users/me).
//
// Hard Review Safety Guard:
//   - X API v2 has NO draft box endpoint (POST /2/tweets publishes live immediately!).
//   - Therefore --mode review (default!) NEVER calls live POST /2/tweets — it validates inputs,
//     builds the exact request plan, and exits cleanly with API_DRY_RUN_READY.
//   - Read-only credential check: probeXCredentials() calls GET /2/users/me (never posts!).
//   - Live API calls ONLY execute when explicit mode === 'auto' (or confirmLiveApi: true) AND
//     valid credentials are present.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from '../lib/config.mjs';
import { loadDriverJob, writeSlotResult, createFieldsReport } from '../lib/driver-contract.mjs';

const STEP = 'x-post';
const USERS_ME_URL = 'https://api.x.com/2/users/me';
const OAUTH2_TOKEN_URL = 'https://api.x.com/2/oauth2/token';
const TWEETS_URL = 'https://api.x.com/2/tweets';
const MEDIA_UPLOAD_URL = 'https://upload.x.com/1.1/media/upload.json';
const MEDIA_METADATA_URL = 'https://upload.x.com/1.1/media/metadata/create.json';
const MISSING_X_CREDS_MSG =
  'Missing X_ACCESS_TOKEN (OAuth 2.0), X_CLIENT_ID/X_REFRESH_TOKEN (optional X_CLIENT_SECRET), or OAuth 1.0a keys (X_API_KEY/X_API_SECRET/X_OAUTH_TOKEN/X_OAUTH_TOKEN_SECRET)';

function safeCfgHint(section, key) {
  try {
    return cfg.hint(section, key) || '';
  } catch {
    return '';
  }
}

export function percentEncodeRfc5849(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/**
 * RFC 5849 OAuth 1.0a HMAC-SHA1 Authorization header builder (zero external deps).
 * Signs HTTP method, normalized base URL, query params, optional form-urlencoded params,
 * and OAuth params. JSON and multipart bodies are excluded per RFC 5849.
 */
export function buildOAuth1Header({
  method = 'GET',
  url,
  consumerKey,
  consumerSecret,
  token,
  tokenSecret,
  formParams = {},
  nonce,
  timestamp,
} = {}) {
  const parsedUrl = new URL(String(url));
  const baseUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
  const oauthParams = {
    oauth_consumer_key: String(consumerKey || ''),
    oauth_nonce: String(nonce || crypto.randomBytes(16).toString('hex')),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: String(token || ''),
    oauth_version: '1.0',
  };

  const pairs = [];
  for (const [k, v] of parsedUrl.searchParams.entries()) {
    pairs.push([percentEncodeRfc5849(k), percentEncodeRfc5849(v)]);
  }
  for (const [k, v] of Object.entries(formParams || {})) {
    if (v === undefined || v === null) continue;
    pairs.push([percentEncodeRfc5849(k), percentEncodeRfc5849(v)]);
  }
  for (const [k, v] of Object.entries(oauthParams)) {
    pairs.push([percentEncodeRfc5849(k), percentEncodeRfc5849(v)]);
  }

  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  const paramString = pairs.map(([k, v]) => `${k}=${v}`).join('&');
  const signatureBase = [
    String(method || 'GET').toUpperCase(),
    percentEncodeRfc5849(baseUrl),
    percentEncodeRfc5849(paramString),
  ].join('&');
  const signingKey = `${percentEncodeRfc5849(consumerSecret || '')}&${percentEncodeRfc5849(tokenSecret || '')}`;
  const signature = crypto.createHmac('sha1', signingKey).update(signatureBase).digest('base64');

  const headerParams = { ...oauthParams, oauth_signature: signature };
  const parts = Object.keys(headerParams)
    .sort()
    .map((k) => `${percentEncodeRfc5849(k)}="${percentEncodeRfc5849(headerParams[k])}"`);
  return `OAuth ${parts.join(', ')}`;
}

export function resolveXCredentials({ env = process.env } = {}) {
  // Priority 1: OAuth 2.0 User Context access token (app-only X_BEARER_TOKEN is intentionally ignored)
  const accessToken = String(env.X_ACCESS_TOKEN || safeCfgHint('x', 'access_token') || '').trim();
  if (accessToken) return { mode: 'oauth2', accessToken };

  // Priority 2: OAuth 2.0 refresh token (confidential with client_secret, or public PKCE without)
  const clientId = String(env.X_CLIENT_ID || safeCfgHint('x', 'client_id') || '').trim();
  const clientSecret = String(env.X_CLIENT_SECRET || safeCfgHint('x', 'client_secret') || '').trim();
  const refreshToken = String(env.X_REFRESH_TOKEN || safeCfgHint('x', 'refresh_token') || '').trim();
  if (clientId && refreshToken) {
    return { mode: 'oauth2_refresh', clientId, clientSecret, refreshToken };
  }

  // Priority 3: OAuth 1.0a 4-key User Context (RFC 5849 HMAC-SHA1)
  const apiKey = String(env.X_API_KEY || safeCfgHint('x', 'api_key') || '').trim();
  const apiSecret = String(env.X_API_SECRET || safeCfgHint('x', 'api_secret') || '').trim();
  const oauthToken = String(env.X_OAUTH_TOKEN || safeCfgHint('x', 'oauth_token') || '').trim();
  const oauthSecret = String(env.X_OAUTH_TOKEN_SECRET || safeCfgHint('x', 'oauth_token_secret') || '').trim();
  if (apiKey && apiSecret && oauthToken && oauthSecret) {
    return { mode: 'oauth1', apiKey, apiSecret, oauthToken, oauthSecret };
  }

  return { mode: 'missing' };
}

/**
 * Return true when any usable X User Context API credential is configured
 * (OAuth 2.0 access token, OAuth 2.0 refresh token, or OAuth 1.0a 4-key).
 * App-only X_BEARER_TOKEN is intentionally ignored.
 */
export function hasXApiCredentials({ env = process.env } = {}) {
  return resolveXCredentials({ env }).mode !== 'missing';
}

/**
 * Hybrid transport router for x.post (Owner directive 2026-12-26):
 *   - Default (zero API cost): EgoLite browser ('browser') when no X API creds and no explicit API opt-in.
 *   - Optional paid API v2 ('api'): when X API creds are configured OR X_TRANSPORT=api / fields.transport==='api'.
 *   - Explicit 'browser' (fields.transport==='browser' or X_TRANSPORT=browser) overrides creds.
 */
export function resolveXTransport({ fields = {}, env = process.env } = {}) {
  const fieldChoice = String(fields?.transport || '').trim().toLowerCase();
  const envChoice = String(env?.X_TRANSPORT || '').trim().toLowerCase();
  if (fieldChoice === 'browser' || (!fieldChoice && envChoice === 'browser')) return 'browser';
  if (fieldChoice === 'api' || envChoice === 'api') return 'api';
  if (hasXApiCredentials({ env })) return 'api';
  return 'browser';
}

async function exchangeXRefreshToken(creds, fetchImpl) {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: creds.refreshToken,
    client_id: creds.clientId,
  });
  const headers = { 'content-type': 'application/x-www-form-urlencoded' };
  if (creds.clientSecret) {
    const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
    headers.authorization = `Basic ${basic}`;
  }
  const res = await fetchImpl(OAUTH2_TOKEN_URL, {
    method: 'POST',
    headers,
    body: form.toString(),
  });
  if (!res.ok) throw new Error(`x_oauth2_refresh_failed:${res.status}`);
  const data = await res.json();
  if (!data?.access_token) throw new Error('x_oauth2_missing_access_token');
  return String(data.access_token);
}

async function buildXAuthHeader({ creds, cachedBearer = '', method, url, formParams = {}, fetchImpl }) {
  if (creds.mode === 'oauth2') {
    return { header: `Bearer ${creds.accessToken}`, bearer: creds.accessToken };
  }
  if (creds.mode === 'oauth2_refresh') {
    const bearer = cachedBearer || (await exchangeXRefreshToken(creds, fetchImpl));
    return { header: `Bearer ${bearer}`, bearer };
  }
  return {
    header: buildOAuth1Header({
      method,
      url,
      consumerKey: creds.apiKey,
      consumerSecret: creds.apiSecret,
      token: creds.oauthToken,
      tokenSecret: creds.oauthSecret,
      formParams,
    }),
    bearer: cachedBearer,
  };
}

/**
 * Read-only X credential probe: calls GET /2/users/me (never posts a tweet).
 */
export async function probeXCredentials({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const creds = resolveXCredentials({ env });
  if (creds.mode === 'missing') {
    return { ok: false, code: 'CREDENTIALS_REQUIRED', status: 0, error: MISSING_X_CREDS_MSG };
  }
  try {
    const { header } = await buildXAuthHeader({ creds, method: 'GET', url: USERS_ME_URL, fetchImpl });
    const res = await fetchImpl(USERS_ME_URL, {
      method: 'GET',
      headers: { authorization: header },
    });
    if (!res.ok) {
      return {
        ok: false,
        code: 'AUTH_FAILED',
        authMode: creds.mode,
        status: res.status,
        error: `HTTP ${res.status}`,
      };
    }
    const payload = await res.json();
    const u = payload?.data || {};
    return {
      ok: true,
      code: 'AUTH_OK',
      authMode: creds.mode,
      user: {
        id: String(u.id || ''),
        username: String(u.username || ''),
        name: String(u.name || ''),
      },
    };
  } catch (e) {
    return {
      ok: false,
      code: 'AUTH_FAILED',
      authMode: creds.mode,
      status: 0,
      error: String(e?.message || e),
    };
  }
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
      error: MISSING_X_CREDS_MSG,
      plan,
    };
  }

  let cachedBearer = '';
  const authFor = async (method, url, formParams = {}) => {
    const out = await buildXAuthHeader({ creds, cachedBearer, method, url, formParams, fetchImpl });
    cachedBearer = out.bearer;
    return out.header;
  };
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
        authorization: await authFor('POST', MEDIA_UPLOAD_URL),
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
            authorization: await authFor('POST', MEDIA_METADATA_URL),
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
      authorization: await authFor('POST', TWEETS_URL),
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
        authorization: await authFor('POST', TWEETS_URL),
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
      transport: 'api',
      isApi: true,
      browser: 'none',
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
