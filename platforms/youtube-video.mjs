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
import { parseScheduleAt } from '../core/lib/schedule-window.mjs';

const STEP = 'youtube-video';
const CHANNELS_ME_URL = 'https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true';
const VIDEOS_LIST_URL = 'https://www.googleapis.com/youtube/v3/videos';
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
  const videoData = await putRes.json().catch(() => ({}));
  const videoId = String(videoData?.id || '').trim();
  const applied = ['video', 'title'];
  const skipped = [];

  const extractVideoReadback = (data) => ({
    videoId: typeof data?.id === 'string' && data.id.trim() ? data.id.trim() : null,
    uploadStatus: typeof data?.status?.uploadStatus === 'string' && data.status.uploadStatus.trim() ? data.status.uploadStatus.trim() : null,
    title: typeof data?.snippet?.title === 'string' ? data.snippet.title : null,
    description: typeof data?.snippet?.description === 'string' ? data.snippet.description : null,
    tags: Array.isArray(data?.snippet?.tags) ? data.snippet.tags : null,
    categoryId: typeof data?.snippet?.categoryId === 'string' && data.snippet.categoryId.trim() ? data.snippet.categoryId.trim() : null,
    defaultLanguage: typeof data?.snippet?.defaultLanguage === 'string' && data.snippet.defaultLanguage.trim() ? data.snippet.defaultLanguage.trim() : null,
    defaultAudioLanguage: typeof data?.snippet?.defaultAudioLanguage === 'string' && data.snippet.defaultAudioLanguage.trim() ? data.snippet.defaultAudioLanguage.trim() : null,
    privacyStatus: typeof data?.status?.privacyStatus === 'string' && data.status.privacyStatus.trim() ? data.status.privacyStatus.trim() : null,
    publishAt: typeof data?.status?.publishAt === 'string' && data.status.publishAt.trim() ? data.status.publishAt.trim() : null,
    madeForKids: typeof data?.status?.selfDeclaredMadeForKids === 'boolean' ? data.status.selfDeclaredMadeForKids : null,
    aiGenerated: typeof data?.status?.containsSyntheticMedia === 'boolean' ? data.status.containsSyntheticMedia : null,
    license: typeof data?.status?.license === 'string' && data.status.license.trim() ? data.status.license.trim() : null,
    embeddable: typeof data?.status?.embeddable === 'boolean' ? data.status.embeddable : null,
    publicStatsViewable: typeof data?.status?.publicStatsViewable === 'boolean' ? data.status.publicStatsViewable : null,
  });

  const readback = {
    ...extractVideoReadback(videoData),
    thumbnail: null,
    subtitles: null,
    playlistItem: null,
  };

  // Optional videos.list readback when explicitly requested and PUT response omitted snippet/status.
  if (opts.verifyReadback === true && videoId && (readback.title === null || readback.privacyStatus === null)) {
    const listRes = await fetchImpl(`${VIDEOS_LIST_URL}?part=snippet,status&id=${encodeURIComponent(videoId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (listRes?.ok) {
      const listData = await listRes.json().catch(() => null);
      const item = Array.isArray(listData?.items) ? listData.items[0] : null;
      if (item) {
        const extraRb = extractVideoReadback(item);
        for (const [k, v] of Object.entries(extraRb)) {
          if (readback[k] === null && v !== null) readback[k] = v;
        }
      }
    }
  }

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
    if (tRes.ok) {
      applied.push('cover');
      const thumbData = typeof tRes.json === 'function' ? await tRes.json().catch(() => null) : null;
      if (Array.isArray(thumbData?.items) && thumbData.items.length > 0) {
        const first = thumbData.items[0] || {};
        const thumbUrl =
          first?.default?.url || first?.high?.url || first?.medium?.url || first?.standard?.url || null;
        readback.thumbnail = { count: thumbData.items.length, url: thumbUrl };
      }
    } else {
      skipped.push(`cover:http_${tRes.status}`);
      readback.thumbnail = { error: `http_${tRes.status}` };
    }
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
    if (cRes.ok) {
      applied.push('subtitles');
      const capData = typeof cRes.json === 'function' ? await cRes.json().catch(() => null) : null;
      if (capData && ((typeof capData.id === 'string' && capData.id.trim()) || capData?.snippet?.videoId)) {
        readback.subtitles = {
          id: typeof capData.id === 'string' && capData.id.trim() ? capData.id.trim() : null,
          language: typeof capData?.snippet?.language === 'string' ? capData.snippet.language : null,
          name: typeof capData?.snippet?.name === 'string' ? capData.snippet.name : null,
        };
      }
    } else {
      skipped.push(`subtitles:http_${cRes.status}`);
      readback.subtitles = { error: `http_${cRes.status}` };
    }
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
    if (pRes.ok) {
      applied.push('playlist_id');
      const plData = typeof pRes.json === 'function' ? await pRes.json().catch(() => null) : null;
      if (plData && ((typeof plData.id === 'string' && plData.id.trim()) || plData?.snippet?.playlistId)) {
        readback.playlistItem = {
          id: typeof plData.id === 'string' && plData.id.trim() ? plData.id.trim() : null,
          playlistId: typeof plData?.snippet?.playlistId === 'string' ? plData.snippet.playlistId : null,
        };
      }
    } else {
      skipped.push(`playlist_id:http_${pRes.status}`);
      readback.playlistItem = { error: `http_${pRes.status}` };
    }
  } else {
    skipped.push('playlist_id:unset');
  }

  const effectivePrivacy = readback.privacyStatus || req.body.status.privacyStatus;
  return {
    ok: true,
    code: effectivePrivacy === 'private' ? 'HANDOFF_READY' : 'PUBLISHED',
    videoId,
    url: videoId ? `https://youtu.be/${videoId}` : '',
    privacyStatus: effectivePrivacy,
    forcedPrivate: req.forcedPrivate,
    privacyOverridden: req.privacyOverridden,
    requestedPrivacyStatus: req.requestedPrivacyStatus,
    applied,
    skipped,
    readback,
  };
}

export const YOUTUBE_EXPECTED_FIELDS = Object.freeze([
  'video',
  'title',
  'body',
  'tags',
  'category_id',
  'privacy_status',
  'publish_at',
  'schedule_at',
  'made_for_kids',
  'ai_generated',
  'default_language',
  'default_audio_language',
  'license',
  'embeddable',
  'public_stats_viewable',
  'notify_subscribers',
  'cover',
  'subtitles',
  'subtitles_language',
  'subtitles_name',
  'playlist_id',
]);

/**
 * Populate fields_report strictly from real YouTube Data API v3 server response evidence (`res.readback`).
 * Never copies expected request values as actual readback; omitted response fields remain `unverified` (`missing_readback`).
 */
export function recordYoutubeFieldsReport(fieldsReport, { opts = {}, res = null, job = null } = {}) {
  if (!fieldsReport) return null;
  if (!res?.ok || res?.dryRun) return fieldsReport.finalize([]);

  const rb = res.readback && typeof res.readback === 'object' ? res.readback : {};
  const srcOf = (field, fallback = 'args') => job?.field_sources?.[field] ?? fallback;

  // 1) video (verified by server-assigned videoId from videos.insert)
  const expectedVideo = opts.video ? path.basename(String(opts.video)) : undefined;
  if (rb.videoId) {
    const evidence = rb.uploadStatus ? { videoId: rb.videoId, uploadStatus: rb.uploadStatus } : { videoId: rb.videoId };
    fieldsReport.applied('video', srcOf('video', 'job'), expectedVideo, rb.videoId, evidence);
  } else {
    fieldsReport.unverified('video', srcOf('video', 'job'), expectedVideo, 'missing_readback');
  }

  // 2) title (verified by snippet.title)
  const expectedTitle = String(opts.title || '').trim();
  if (rb.title !== null && rb.title !== undefined) {
    if (rb.title === expectedTitle) fieldsReport.applied('title', srcOf('title'), expectedTitle, rb.title);
    else fieldsReport.failed('title', srcOf('title'), expectedTitle, rb.title, 'title_readback_mismatch');
  } else {
    fieldsReport.unverified('title', srcOf('title'), expectedTitle, 'missing_readback');
  }

  // 3) body / body_file (verified by snippet.description)
  const bodyKey =
    job?.field_sources?.body_file !== undefined && job?.field_sources?.body === undefined ? 'body_file' : 'body';
  const expectedBody =
    opts.body !== undefined
      ? String(opts.body)
      : opts.bodyFile && fs.existsSync(opts.bodyFile)
        ? fs.readFileSync(opts.bodyFile, 'utf8')
        : '';
  if (expectedBody !== '') {
    if (rb.description !== null && rb.description !== undefined) {
      if (rb.description.trim() === expectedBody.trim()) {
        fieldsReport.applied(bodyKey, srcOf(bodyKey), expectedBody.length, rb.description.length);
      } else {
        fieldsReport.failed(bodyKey, srcOf(bodyKey), expectedBody.length, rb.description.length, 'body_readback_mismatch');
      }
    } else {
      fieldsReport.unverified(bodyKey, srcOf(bodyKey), expectedBody.length, 'missing_readback');
    }
  } else {
    fieldsReport.skippedUnset(bodyKey, 'unset');
  }

  // 4) privacy_status (verified by status.privacyStatus against effective privacy policy)
  const effectivePrivacy = res.forcedPrivate || opts.publishAt
    ? 'private'
    : String(opts.privacyStatus || 'private').trim();
  const hasExplicitPrivacy = opts.privacyStatus !== undefined && opts.privacyStatus !== null && String(opts.privacyStatus).trim() !== '';
  if (rb.privacyStatus !== null && rb.privacyStatus !== undefined) {
    const privSrc = hasExplicitPrivacy ? srcOf('privacy_status') : srcOf('privacy_status', 'default');
    if (rb.privacyStatus === effectivePrivacy) {
      fieldsReport.applied('privacy_status', privSrc, effectivePrivacy, rb.privacyStatus, {
        forcedPrivate: Boolean(res.forcedPrivate),
      });
    } else {
      fieldsReport.failed('privacy_status', privSrc, effectivePrivacy, rb.privacyStatus, 'privacy_status_mismatch');
    }
  } else if (hasExplicitPrivacy) {
    fieldsReport.unverified('privacy_status', srcOf('privacy_status'), effectivePrivacy, 'missing_readback');
  } else {
    fieldsReport.skippedUnset('privacy_status', 'unset');
  }

  // 5) Optional snippet / status metadata fields
  const checkExactString = (field, rawVal, actualVal) => {
    const want = rawVal !== undefined && rawVal !== null ? String(rawVal).trim() : '';
    if (!want) {
      fieldsReport.skippedUnset(field, 'unset');
      return;
    }
    if (actualVal === null || actualVal === undefined) {
      fieldsReport.unverified(field, srcOf(field), want, 'missing_readback');
    } else if (String(actualVal) === want) {
      fieldsReport.applied(field, srcOf(field), want, String(actualVal));
    } else {
      fieldsReport.failed(field, srcOf(field), want, String(actualVal), `${field}_readback_mismatch`);
    }
  };
  const checkBool = (field, rawVal, actualVal) => {
    if (typeof rawVal !== 'boolean') {
      fieldsReport.skippedUnset(field, 'unset');
      return;
    }
    if (typeof actualVal !== 'boolean') {
      fieldsReport.unverified(field, srcOf(field), rawVal, 'missing_readback');
    } else {
      fieldsReport.applied(field, srcOf(field), rawVal, actualVal);
    }
  };

  if (Array.isArray(opts.tags) && opts.tags.length > 0) {
    const wantTags = opts.tags.map((t) => String(t).trim()).filter(Boolean);
    if (!Array.isArray(rb.tags)) {
      fieldsReport.unverified('tags', srcOf('tags'), wantTags, 'missing_readback');
    } else {
      const okTags = wantTags.every((t) => rb.tags.includes(t));
      if (okTags) fieldsReport.applied('tags', srcOf('tags'), wantTags, rb.tags);
      else fieldsReport.failed('tags', srcOf('tags'), wantTags, rb.tags, 'tags_readback_mismatch');
    }
  } else {
    fieldsReport.skippedUnset('tags', 'unset');
  }

  checkExactString('category_id', opts.categoryId, rb.categoryId);
  // v2.7.0：fields.schedule_at 是 fields.publish_at 的别名（两者任一）——给了别名就按 API 回读记 schedule_at，不重复记 publish_at
  {
    const hasPub = job?.fields?.publish_at !== undefined && job.fields.publish_at !== null && String(job.fields.publish_at).trim() !== '';
    const hasAlias = job?.fields?.schedule_at !== undefined && job.fields.schedule_at !== null && String(job.fields.schedule_at).trim() !== '';
    if (hasAlias && !hasPub) checkExactString('schedule_at', opts.publishAt, rb.publishAt);
    else checkExactString('publish_at', opts.publishAt, rb.publishAt);
  }
  checkBool('made_for_kids', opts.madeForKids, rb.madeForKids);
  checkBool('ai_generated', opts.aiGenerated, rb.aiGenerated);
  checkExactString('default_language', opts.defaultLanguage, rb.defaultLanguage);
  checkExactString('default_audio_language', opts.defaultAudioLanguage, rb.defaultAudioLanguage);
  checkExactString('license', opts.license, rb.license);
  checkBool('embeddable', opts.embeddable, rb.embeddable);
  checkBool('public_stats_viewable', opts.publicStatsViewable, rb.publicStatsViewable);

  if (typeof opts.notifySubscribers === 'boolean') {
    // YouTube Data API v3 accepts notifySubscribers as a query param and does not echo it in the video resource.
    fieldsReport.unverified('notify_subscribers', srcOf('notify_subscribers'), opts.notifySubscribers, 'api_no_readback_field');
  } else {
    fieldsReport.skippedUnset('notify_subscribers', 'unset');
  }

  // 6) cover (verified by thumbnails.set response items[])
  if (opts.cover) {
    const expectedCover = path.basename(String(opts.cover));
    if (rb.thumbnail && !rb.thumbnail.error && rb.thumbnail.count > 0) {
      fieldsReport.applied('cover', srcOf('cover', 'job'), expectedCover, rb.thumbnail.url || `items:${rb.thumbnail.count}`, rb.thumbnail);
    } else if (rb.thumbnail?.error) {
      fieldsReport.failed('cover', srcOf('cover', 'job'), expectedCover, rb.thumbnail.error, 'thumbnail_upload_failed');
    } else {
      fieldsReport.unverified('cover', srcOf('cover', 'job'), expectedCover, 'missing_readback');
    }
  } else {
    fieldsReport.skippedUnset('cover', 'unset');
  }

  // 7) subtitles (verified by captions.insert response id/snippet)
  if (opts.subtitles) {
    const expectedSub = path.basename(String(opts.subtitles));
    if (rb.subtitles && !rb.subtitles.error) {
      fieldsReport.applied('subtitles', srcOf('subtitles', 'job'), expectedSub, rb.subtitles.id || 'uploaded', rb.subtitles);
      checkExactString('subtitles_language', opts.subtitlesLanguage, rb.subtitles.language);
      checkExactString('subtitles_name', opts.subtitlesName, rb.subtitles.name);
    } else if (rb.subtitles?.error) {
      fieldsReport.failed('subtitles', srcOf('subtitles', 'job'), expectedSub, rb.subtitles.error, 'subtitles_upload_failed');
      if (opts.subtitlesLanguage) fieldsReport.unverified('subtitles_language', srcOf('subtitles_language'), String(opts.subtitlesLanguage), 'subtitles_upload_failed');
      else fieldsReport.skippedUnset('subtitles_language', 'unset');
      if (opts.subtitlesName) fieldsReport.unverified('subtitles_name', srcOf('subtitles_name'), String(opts.subtitlesName), 'subtitles_upload_failed');
      else fieldsReport.skippedUnset('subtitles_name', 'unset');
    } else {
      fieldsReport.unverified('subtitles', srcOf('subtitles', 'job'), expectedSub, 'missing_readback');
      if (opts.subtitlesLanguage) fieldsReport.unverified('subtitles_language', srcOf('subtitles_language'), String(opts.subtitlesLanguage), 'missing_readback');
      else fieldsReport.skippedUnset('subtitles_language', 'unset');
      if (opts.subtitlesName) fieldsReport.unverified('subtitles_name', srcOf('subtitles_name'), String(opts.subtitlesName), 'missing_readback');
      else fieldsReport.skippedUnset('subtitles_name', 'unset');
    }
  } else {
    fieldsReport.skippedUnset('subtitles', 'unset');
    fieldsReport.skippedUnset('subtitles_language', 'unset');
    fieldsReport.skippedUnset('subtitles_name', 'unset');
  }

  // 8) playlist_id (verified by playlistItems.insert response id/snippet.playlistId)
  if (opts.playlistId) {
    const wantPl = String(opts.playlistId).trim();
    if (rb.playlistItem && !rb.playlistItem.error) {
      if (rb.playlistItem.playlistId) {
        if (rb.playlistItem.playlistId === wantPl) {
          fieldsReport.applied('playlist_id', srcOf('playlist_id'), wantPl, rb.playlistItem.playlistId, rb.playlistItem);
        } else {
          fieldsReport.failed('playlist_id', srcOf('playlist_id'), wantPl, rb.playlistItem.playlistId, 'playlist_readback_mismatch');
        }
      } else if (rb.playlistItem.id) {
        fieldsReport.applied('playlist_id', srcOf('playlist_id'), wantPl, rb.playlistItem.id, rb.playlistItem);
      } else {
        fieldsReport.unverified('playlist_id', srcOf('playlist_id'), wantPl, 'missing_readback');
      }
    } else if (rb.playlistItem?.error) {
      fieldsReport.failed('playlist_id', srcOf('playlist_id'), wantPl, rb.playlistItem.error, 'playlist_insert_failed');
    } else {
      fieldsReport.unverified('playlist_id', srcOf('playlist_id'), wantPl, 'missing_readback');
    }
  } else {
    fieldsReport.skippedUnset('playlist_id', 'unset');
  }

  return fieldsReport.finalize(YOUTUBE_EXPECTED_FIELDS);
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
  const uploadOpts = {
    mode: args.mode || 'review',
    dryRun: Boolean(args['dry-run']),
    video: args.video || a.video?.path || a.video || '',
    title: args.title || f.title || '',
    body: args.body !== undefined ? args.body : f.body,
    bodyFile: bodyFile || undefined,
    tags: f.tags,
    categoryId: f.category_id,
    privacyStatus: f.privacy_status,
    // v2.7.0：schedule_at 别名（publish_at 优先）；"YYYY-MM-DD HH:MM" 本地格式按 Asia/Shanghai 转 ISO
    publishAt: (() => {
      const raw = f.publish_at !== undefined && f.publish_at !== null && String(f.publish_at).trim() !== '' ? f.publish_at : f.schedule_at;
      if (raw === undefined || raw === null || String(raw).trim() === '') return raw;
      const p = parseScheduleAt(raw);
      if (p.ok && p.kind === 'fill') return p.assumedTz ? p.iso : String(raw).trim();
      if (p.ok && p.kind === 'verify') return ''; // 旧版只读 token 在 API 通道没有可读页面 → 不设定时
      return raw;
    })(),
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
  };
  const res = await uploadYoutubeVideo(uploadOpts);
  const finalizedFields = recordYoutubeFieldsReport(fieldsReport, { opts: uploadOpts, res, job });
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
      fieldsReport: finalizedFields,
      extra: { step: STEP, ...res },
    });
  }
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.ok ? 0 : res.code === 'CREDENTIALS_REQUIRED' ? 10 : 1);
}
