#!/usr/bin/env node
// platforms/youtube-video.mjs — YouTube Data API v3 upload driver (pure Node fetch, zero browser)
//
// Credentials strictly from env or out-of-repo config (NEVER stored in repo, NEVER logged):
//   - YOUTUBE_ACCESS_TOKEN
//   - or OAuth refresh: YOUTUBE_CLIENT_ID + YOUTUBE_CLIENT_SECRET + YOUTUBE_REFRESH_TOKEN
//
// Safety:
//   - Default mode is "review": forces status.privacyStatus = "private" regardless of input.
//   - Supports --dry-run (or missing credentials -> CREDENTIALS_REQUIRED) cleanly with zero crash.
//   - Injectable fetchImpl for offline mock-HTTP tests.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from '../lib/config.mjs';
import { loadDriverJob, writeSlotResult, createFieldsReport } from '../lib/driver-contract.mjs';

const STEP = 'youtube-video';
const CHANNELS_ME_URL = 'https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true';
const UPLOAD_INIT_URL = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const THUMB_BASE_URL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const CAPTIONS_URL = 'https://www.googleapis.com/upload/youtube/v3/captions?uploadType=multipart&part=snippet';
const PLAYLIST_ITEMS_URL = 'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MISSING_YT_CREDS_MSG =
  'Missing YOUTUBE_ACCESS_TOKEN or YOUTUBE_CLIENT_ID/YOUTUBE_CLIENT_SECRET/YOUTUBE_REFRESH_TOKEN';

/**
 * RFC 2387 multipart/related body builder for YouTube captions.insert.
 * Part 1: application/json; charset=UTF-8 metadata snippet
 * Part 2: application/octet-stream raw subtitle binary buffer
 */
export function buildMultipartRelatedBody({
  metadata,
  binaryBuffer,
  binaryMime = 'application/octet-stream',
  boundary,
} = {}) {
  const b = String(boundary || `pk_yt_${crypto.randomBytes(12).toString('hex')}`);
  const head1 = Buffer.from(
    `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata || {})}\r\n`,
    'utf8'
  );
  const head2 = Buffer.from(`--${b}\r\nContent-Type: ${binaryMime}\r\n\r\n`, 'utf8');
  const payload = Buffer.isBuffer(binaryBuffer) ? binaryBuffer : Buffer.from(binaryBuffer || '');
  const tail = Buffer.from(`\r\n--${b}--\r\n`, 'utf8');
  return {
    boundary: b,
    contentType: `multipart/related; boundary=${b}`,
    body: Buffer.concat([head1, head2, payload, tail]),
  };
}

export const INVALID_CLIENT_SECRET_CODE = 'invalid_client_secret_format';
export const INVALID_CLIENT_SECRET_MSG =
  'invalid_client_secret_format: expected clean Google OAuth client secret (GOCSPX-...) without whitespace or Authorization code';

/**
 * Validate Google OAuth client_secret pre-network to catch copy/paste pollution
 * (leading/trailing/inner whitespace, "Authorization code=", etc.) without leaking raw values.
 */
export function validateGoogleClientSecret(secret) {
  const raw = String(secret ?? '');
  if (!raw.trim()) {
    return { ok: false, code: INVALID_CLIENT_SECRET_CODE, error: INVALID_CLIENT_SECRET_MSG };
  }
  if (/\s/.test(raw) || /authorization\s*code\s*=/i.test(raw)) {
    return { ok: false, code: INVALID_CLIENT_SECRET_CODE, error: INVALID_CLIENT_SECRET_MSG };
  }
  return { ok: true };
}

/**
 * Read-only YouTube credential probe: calls channels.list(mine=true) (1 quota unit vs 1,600 upload).
 */
export async function probeYoutubeCredentials({ fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const creds = resolveYoutubeCredentials({ env });
  if (creds.mode === 'missing') {
    return { ok: false, code: 'CREDENTIALS_REQUIRED', status: 0, error: MISSING_YT_CREDS_MSG };
  }
  if (creds.mode === 'refresh_token') {
    const chk = validateGoogleClientSecret(creds.rawClientSecret ?? creds.clientSecret);
    if (!chk.ok) {
      return { ok: false, code: chk.code, authMode: creds.mode, status: 0, error: chk.error };
    }
  }
  try {
    const token = await getAccessToken(creds, fetchImpl);
    const res = await fetchImpl(CHANNELS_ME_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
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
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      ok: true,
      code: 'AUTH_OK',
      authMode: creds.mode,
      channelCount: items.length,
      channelTitle: String(items[0]?.snippet?.title || ''),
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

function safeCfgHint(section, key) {
  try {
    return cfg.hint(section, key) || '';
  } catch {
    return '';
  }
}

export function resolveYoutubeCredentials({ env = process.env } = {}) {
  const accessToken = String(env.YOUTUBE_ACCESS_TOKEN || safeCfgHint('youtube', 'access_token') || '').trim();
  if (accessToken) return { mode: 'access_token', accessToken };
  const clientId = String(env.YOUTUBE_CLIENT_ID || safeCfgHint('youtube', 'client_id') || '').trim();
  const rawClientSecret = String(env.YOUTUBE_CLIENT_SECRET || safeCfgHint('youtube', 'client_secret') || '');
  const clientSecret = rawClientSecret.trim();
  const refreshToken = String(env.YOUTUBE_REFRESH_TOKEN || safeCfgHint('youtube', 'refresh_token') || '').trim();
  if (clientId && clientSecret && refreshToken) {
    return { mode: 'refresh_token', clientId, clientSecret, rawClientSecret, refreshToken };
  }
  return { mode: 'missing' };
}

export function buildYoutubeVideoRequest({
  title,
  description,
  tags,
  categoryId,
  privacyStatus,
  publishAt,
  madeForKids,
  aiGenerated,
  defaultLanguage,
  defaultAudioLanguage,
  license,
  embeddable,
  publicStatsViewable,
  notifySubscribers,
  mode = 'review',
} = {}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('youtube.video requires non-empty title');
  if ([...cleanTitle].length > 100) throw new Error('youtube.video title exceeds 100 code points');

  const snippet = { title: cleanTitle };
  if (description !== undefined && description !== null && String(description) !== '') {
    const desc = String(description);
    if ([...desc].length > 5000) throw new Error('youtube.video description exceeds 5000 code points');
    snippet.description = desc;
  }
  if (Array.isArray(tags) && tags.length > 0) {
    snippet.tags = tags.map((t) => String(t).trim()).filter(Boolean);
  }
  if (categoryId !== undefined && String(categoryId).trim() !== '') {
    snippet.categoryId = String(categoryId).trim();
  }
  if (defaultLanguage !== undefined && String(defaultLanguage).trim() !== '') {
    snippet.defaultLanguage = String(defaultLanguage).trim();
  }
  if (defaultAudioLanguage !== undefined && String(defaultAudioLanguage).trim() !== '') {
    snippet.defaultAudioLanguage = String(defaultAudioLanguage).trim();
  }

  // Review safety guard: ALWAYS force private unless explicit auto mode without publishAt override
  const isReview = String(mode || 'review').toLowerCase() !== 'auto';
  const requestedRaw = privacyStatus ? String(privacyStatus).trim() : '';
  const requestedPrivacy = requestedRaw || 'private';
  const effectivePrivacy = isReview || publishAt ? 'private' : requestedPrivacy;
  const status = { privacyStatus: effectivePrivacy };
  if (publishAt) status.publishAt = String(publishAt).trim();
  if (typeof madeForKids === 'boolean') status.selfDeclaredMadeForKids = madeForKids;
  if (typeof aiGenerated === 'boolean') status.containsSyntheticMedia = aiGenerated;
  if (license) status.license = String(license).trim();
  if (typeof embeddable === 'boolean') status.embeddable = embeddable;
  if (typeof publicStatsViewable === 'boolean') status.publicStatsViewable = publicStatsViewable;

  const notifyParam = typeof notifySubscribers === 'boolean' ? `&notifySubscribers=${notifySubscribers}` : '';
  return {
    initUrl: `${UPLOAD_INIT_URL}${notifyParam}`,
    body: { snippet, status },
    forcedPrivate: Boolean(isReview),
    privacyOverridden: Boolean((isReview || publishAt) && requestedRaw && requestedRaw !== 'private'),
    requestedPrivacyStatus: requestedRaw || null,
  };
}

async function getAccessToken(creds, fetchImpl) {
  if (creds.mode === 'access_token') return creds.accessToken;
  const chk = validateGoogleClientSecret(creds.rawClientSecret ?? creds.clientSecret);
  if (!chk.ok) throw new Error(chk.error);
  const body = new URLSearchParams({
    client_id: creds.clientId,
    client_secret: creds.clientSecret,
    refresh_token: creds.refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`youtube_oauth_refresh_failed:${res.status}`);
  const data = await res.json();
  if (!data?.access_token) throw new Error('youtube_oauth_missing_access_token');
  return String(data.access_token);
}

function guessMime(filePath, fallback) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.mp4') return 'video/mp4';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.srt') return 'application/x-subrip';
  if (ext === '.vtt') return 'text/vtt';
  return fallback;
}

export async function uploadYoutubeVideo(opts = {}, { fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const mode = String(opts.mode || 'review').toLowerCase();
  const dryRun = Boolean(opts.dryRun);
  const videoPath = opts.video ? path.resolve(String(opts.video)) : '';
  const description =
    opts.body !== undefined
      ? String(opts.body)
      : opts.bodyFile && fs.existsSync(opts.bodyFile)
        ? fs.readFileSync(opts.bodyFile, 'utf8')
        : undefined;

  const req = buildYoutubeVideoRequest({
    title: opts.title,
    description,
    tags: opts.tags,
    categoryId: opts.categoryId,
    privacyStatus: opts.privacyStatus,
    publishAt: opts.publishAt,
    madeForKids: opts.madeForKids,
    aiGenerated: opts.aiGenerated,
    defaultLanguage: opts.defaultLanguage,
    defaultAudioLanguage: opts.defaultAudioLanguage,
    license: opts.license,
    embeddable: opts.embeddable,
    publicStatsViewable: opts.publicStatsViewable,
    notifySubscribers: opts.notifySubscribers,
    mode,
  });

  const plan = {
    initUrl: req.initUrl,
    body: req.body,
    forcedPrivate: req.forcedPrivate,
    privacyOverridden: req.privacyOverridden,
    requestedPrivacyStatus: req.requestedPrivacyStatus,
    videoPath: videoPath ? path.basename(videoPath) : '',
    thumbnail: opts.cover ? path.basename(String(opts.cover)) : null,
    subtitles: opts.subtitles ? path.basename(String(opts.subtitles)) : null,
    playlistId: opts.playlistId ? String(opts.playlistId) : null,
  };

  if (dryRun) {
    return {
      ok: true,
      code: 'API_DRY_RUN_READY',
      dryRun: true,
      forcedPrivate: req.forcedPrivate,
      privacyOverridden: req.privacyOverridden,
      requestedPrivacyStatus: req.requestedPrivacyStatus,
      plan,
    };
  }

  const creds = resolveYoutubeCredentials({ env });
  if (creds.mode === 'missing') {
    return {
      ok: false,
      code: 'CREDENTIALS_REQUIRED',
      error: MISSING_YT_CREDS_MSG,
      forcedPrivate: req.forcedPrivate,
      privacyOverridden: req.privacyOverridden,
      requestedPrivacyStatus: req.requestedPrivacyStatus,
      plan,
    };
  }
  if (creds.mode === 'refresh_token') {
    const chk = validateGoogleClientSecret(creds.rawClientSecret ?? creds.clientSecret);
    if (!chk.ok) {
      return {
        ok: false,
        code: chk.code,
        error: chk.error,
        forcedPrivate: req.forcedPrivate,
        privacyOverridden: req.privacyOverridden,
        requestedPrivacyStatus: req.requestedPrivacyStatus,
        plan,
      };
    }
  }

  if (!videoPath || !fs.existsSync(videoPath)) {
    return { ok: false, code: 'VIDEO_MISSING', error: `Video file not found: ${videoPath}` };
  }

  const token = await getAccessToken(creds, fetchImpl);
  const videoBytes = fs.readFileSync(videoPath);
  const videoMime = guessMime(videoPath, 'video/mp4');

  // 1) Resumable upload init
  const initRes = await fetchImpl(req.initUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(videoBytes.length),
      'x-upload-content-type': videoMime,
    },
    body: JSON.stringify(req.body),
  });
  if (!initRes.ok) {
    return { ok: false, code: 'YOUTUBE_UPLOAD_INIT_FAILED', status: initRes.status, error: `HTTP ${initRes.status}` };
  }
  const uploadUrl = initRes.headers?.get?.('location') || '';
  if (!uploadUrl) {
    return { ok: false, code: 'YOUTUBE_MISSING_UPLOAD_LOCATION', error: 'No Location header from resumable init' };
  }

  // 2) Upload binary bytes
  const putRes = await fetchImpl(uploadUrl, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': videoMime,
      'content-length': String(videoBytes.length),
    },
    body: videoBytes,
  });
  if (!putRes.ok) {
    return { ok: false, code: 'YOUTUBE_UPLOAD_PUT_FAILED', status: putRes.status, error: `HTTP ${putRes.status}` };
  }
  const videoData = await putRes.json();
  const videoId = String(videoData?.id || '');
  const applied = ['video', 'title'];
  const skipped = [];

  // 3) Optional thumbnail (thumbnails.set)
  if (opts.cover && fs.existsSync(opts.cover)) {
    const thumbBytes = fs.readFileSync(opts.cover);
    const tRes = await fetchImpl(`${THUMB_BASE_URL}?videoId=${encodeURIComponent(videoId)}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': guessMime(opts.cover, 'image/png'),
      },
      body: thumbBytes,
    });
    if (tRes.ok) applied.push('cover');
    else skipped.push(`cover:http_${tRes.status}`);
  } else {
    skipped.push('cover:unset');
  }

  // 4) Optional subtitles (captions.insert — RFC 2387 multipart/related binary upload)
  if (opts.subtitles && fs.existsSync(opts.subtitles)) {
    const subBytes = fs.readFileSync(opts.subtitles);
    const meta = {
      snippet: {
        videoId,
        language: String(opts.subtitlesLanguage || opts.defaultLanguage || 'en'),
        name: String(opts.subtitlesName || 'Default'),
      },
    };
    const mp = buildMultipartRelatedBody({
      metadata: meta,
      binaryBuffer: subBytes,
      binaryMime: 'application/octet-stream',
    });
    const cRes = await fetchImpl(CAPTIONS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': mp.contentType,
        'content-length': String(mp.body.length),
      },
      body: mp.body,
    });
    if (cRes.ok) applied.push('subtitles');
    else skipped.push(`subtitles:http_${cRes.status}`);
  } else {
    skipped.push('subtitles:unset');
  }

  // 5) Optional playlist (playlistItems.insert)
  if (opts.playlistId) {
    const pRes = await fetchImpl(PLAYLIST_ITEMS_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        snippet: {
          playlistId: String(opts.playlistId),
          resourceId: { kind: 'youtube#video', videoId },
        },
      }),
    });
    if (pRes.ok) applied.push('playlist_id');
    else skipped.push(`playlist_id:http_${pRes.status}`);
  } else {
    skipped.push('playlist_id:unset');
  }

  return {
    ok: true,
    code: req.body.status.privacyStatus === 'private' ? 'HANDOFF_READY' : 'PUBLISHED',
    videoId,
    url: videoId ? `https://youtu.be/${videoId}` : '',
    privacyStatus: req.body.status.privacyStatus,
    forcedPrivate: req.forcedPrivate,
    privacyOverridden: req.privacyOverridden,
    requestedPrivacyStatus: req.requestedPrivacyStatus,
    applied,
    skipped,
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
  const res = await uploadYoutubeVideo({
    mode: args.mode || 'review',
    dryRun: Boolean(args['dry-run']),
    video: args.video || a.video?.path || a.video || '',
    title: args.title || f.title || '',
    body: args.body !== undefined ? args.body : f.body,
    bodyFile: bodyFile || undefined,
    tags: f.tags,
    categoryId: f.category_id,
    privacyStatus: f.privacy_status,
    publishAt: f.publish_at,
    madeForKids: f.made_for_kids,
    aiGenerated: f.ai_generated,
    defaultLanguage: f.default_language,
    defaultAudioLanguage: f.default_audio_language,
    license: f.license,
    embeddable: f.embeddable,
    publicStatsViewable: f.public_stats_viewable,
    notifySubscribers: f.notify_subscribers,
    playlistId: f.playlist_id,
    cover: a.cover?.path || a.cover || '',
    subtitles: a.subtitles?.path || a.subtitles || '',
    subtitlesLanguage: f.subtitles_language,
    subtitlesName: f.subtitles_name,
  });
  const sideEffect =
    res.code === 'API_DRY_RUN_READY' || res.code === 'CREDENTIALS_REQUIRED' || res.code === 'VIDEO_MISSING'
      ? 'none'
      : res.ok
        ? (res.privacyStatus === 'private' ? 'draft' : 'publish_clicked')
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
      failure: res.ok ? null : (res.error || res.code || 'youtube_video_failed'),
      fieldsReport: fieldsReport.finalize([]),
      extra: { step: STEP, ...res },
    });
  }
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : res.code === 'CREDENTIALS_REQUIRED' ? 10 : 1);
}
