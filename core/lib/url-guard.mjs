// 06_tools/lib/url-guard.mjs — Single canonical URL validation & verification module
//
// Consolidates URL extraction, platform-domain matching, Xiaohongshu zero-HTTP policy,
// rotating-token detection, note preservation, and parallel HTTP verification.

import { keyOf, baseKey, labelOf } from './registry.mjs';

export const NO_HTTP_PLATFORMS = Object.freeze([
  'xiaohongshu',
  'xiaohongshu-card',
  'xiaohongshu-video',
]);

export const NO_HTTP_DOMAINS = Object.freeze([
  'xiaohongshu.com',
  'xhslink.com',
  'xhs.cn',
]);

const ANTI_BOT_DOMAINS = ['zhihu.com'];

function hostIs(u, base) {
  let p;
  try {
    p = new URL(u);
  } catch {
    return false;
  }
  const h = String(p.hostname || '').toLowerCase();
  return h === base || h.endsWith(`.${base}`);
}

function pathOf(u) {
  try {
    return new URL(u).pathname || '';
  } catch {
    return '';
  }
}

export function isNoHttp(url, platformKey = '') {
  const rawKey = String(platformKey || '').trim();
  const resolved = keyOf(rawKey) || rawKey;
  const base = baseKey(resolved);
  if (
    NO_HTTP_PLATFORMS.includes(rawKey) ||
    NO_HTTP_PLATFORMS.includes(resolved) ||
    NO_HTTP_PLATFORMS.includes(base)
  ) {
    return true;
  }
  const u = String(url || '').trim();
  if (!u) return false;
  if (NO_HTTP_DOMAINS.some((d) => hostIs(u, d))) return true;
  return NO_HTTP_DOMAINS.some((d) => new RegExp(d.replace(/\./g, '\\.'), 'i').test(u));
}

// Keep base platforms before specialized article variants so platformOfUrl()
// resolves base platform keys consistently with existing backfill tests.
export const PLATFORM_URL_MATCHERS = {
  wechat: (u) => hostIs(u, 'mp.weixin.qq.com'),
  douyin: (u) => hostIs(u, 'douyin.com') || hostIs(u, 'iesdouyin.com'),
  zhihu: (u) => hostIs(u, 'zhihu.com'),
  weibo: (u) => hostIs(u, 'weibo.com') || hostIs(u, 'weibo.cn') || hostIs(u, 't.cn'),
  bilibili: (u) => hostIs(u, 'bilibili.com') || hostIs(u, 'b23.tv'),
  shipinhao: (u) =>
    hostIs(u, 'channels.weixin.qq.com') ||
    (hostIs(u, 'weixin.qq.com') && /^\/sph\//i.test(pathOf(u))),
  xiaohongshu: (u) =>
    hostIs(u, 'xiaohongshu.com') || hostIs(u, 'xhslink.com') || hostIs(u, 'xhs.cn'),
  'xiaohongshu-card': (u) =>
    hostIs(u, 'xiaohongshu.com') || hostIs(u, 'xhslink.com') || hostIs(u, 'xhs.cn'),
  'wechat-article': (u) => hostIs(u, 'mp.weixin.qq.com'),
  'wechat-article-browser': (u) => hostIs(u, 'mp.weixin.qq.com'),
  'zhihu-article': (u) => hostIs(u, 'zhihu.com'),
  'bilibili-opus': (u) =>
    hostIs(u, 'bilibili.com') &&
    (/\/read\/cv\d+/i.test(pathOf(u)) || /\/opus\/\d+/i.test(pathOf(u))) &&
    !/\/video\//i.test(pathOf(u)),
  'weibo-article': (u) => hostIs(u, 'weibo.com') && /\/ttarticle\//i.test(pathOf(u)),
  'douyin-article': (u) => hostIs(u, 'douyin.com') && !/\/video\//i.test(pathOf(u)),
  'toutiao-article': (u) => hostIs(u, 'toutiao.com') && /\/(item|article)\//i.test(pathOf(u)),
};

const URL_RE = /https?:\/\/[^\s"'<>（）【】《》，。；！？、]+/g;

/** Extract deduplicated HTTP(S) URLs from share copy or free text. */
export function extractUrls(text) {
  const m = String(text || '').match(URL_RE) || [];
  return [...new Set(m.map((u) => u.replace(/[）】》，。；！？、”’"']+$/, '')))];
}

/** Identify which known platform a URL belongs to (or '' if unrecognized). */
export function platformOfUrl(url) {
  const u = String(url || '').trim();
  if (!u) return '';
  for (const [key, ok] of Object.entries(PLATFORM_URL_MATCHERS)) {
    if (ok(u)) return key;
  }
  return '';
}

/** Check whether a URL is valid for the given platform or slot key. */
export function urlMatchesPlatform(url, slotOrPlatformKey) {
  const u = String(url || '').trim();
  const raw = String(slotOrPlatformKey || '').trim();
  const resolved = keyOf(raw) || raw;
  const base = baseKey(resolved);
  const matcher = PLATFORM_URL_MATCHERS[resolved] || PLATFORM_URL_MATCHERS[base];
  const targetKey = PLATFORM_URL_MATCHERS[resolved] ? resolved : base;

  if (!matcher) return { ok: true, reason: '' };
  if (!u) return { ok: true, reason: '' };
  if (matcher(u)) return { ok: true, reason: '' };

  const other = platformOfUrl(u);
  let host = '';
  try {
    host = new URL(u).hostname;
  } catch {
    host = u.slice(0, 40);
  }
  if (other && other !== targetKey) {
    return {
      ok: false,
      other,
      reason: `这条链接属于「${labelOf(other)}」，不属于「${labelOf(targetKey)}」（跨平台错位）`,
    };
  }
  return {
    ok: false,
    reason: `链接域名「${host}」与平台「${labelOf(targetKey)}」不符`,
  };
}

const ROTATING_TOKEN_PATTERNS = [/^https?:\/\/weixin\.qq\.com\/sph\//i];

/** Return true for rotating-token share URLs (e.g. Shipinhao weixin.qq.com/sph/*). */
export function isRotatingTokenUrl(url) {
  const u = String(url || '').trim();
  return ROTATING_TOKEN_PATTERNS.some((re) => re.test(u));
}

/** Idempotently extract or wrap the original note segment ('原注记：...'). */
export function extractOriginalNote(note) {
  const t = String(note || '').trim();
  if (!t) return '';
  const i = t.indexOf('原注记：');
  if (i < 0) return `原注记：${t}`;
  let seg = t.slice(i);
  const j = seg.indexOf('｜', '原注记：'.length);
  if (j > 0) seg = seg.slice(0, j);
  return seg.trim();
}

/**
 * Verify a URL with an anonymous GET request.
 * HARD GUARD: Xiaohongshu platforms & domains NEVER trigger any network request.
 */
export async function verifyUrl(url, platformKey = '', opts = {}) {
  const u = String(url || '').trim();
  if (!u) {
    return { ok: false, state: 'error', reason: 'empty-url', note: '空链接' };
  }

  // Hard guard before anything touches the network
  if (isNoHttp(u, platformKey)) {
    return {
      ok: true,
      skipped: true,
      state: 'forbidden',
      reason: 'skip-no-http',
      note: '未核验（小红书禁核验政策：不得对小红书域名发任何 HTTP 请求）',
    };
  }

  if (opts.skipAntiBot && ANTI_BOT_DOMAINS.some((d) => hostIs(u, d))) {
    return {
      ok: false,
      skipped: true,
      antiBot: true,
      status: 403,
      state: 'unreachable',
      reason: 'anti-bot-403',
      note: '匿名核验 403（反爬常态）',
    };
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(opts.timeoutMs ?? 5000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  try {
    const res = await fetchImpl(u, {
      method: 'GET',
      redirect: 'follow',
      signal: ctrl.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    const status = res.status;
    if (status >= 200 && status < 400) {
      return { ok: true, state: 'ok', status, note: `已核验 HTTP ${status}` };
    }
    if (status === 403) {
      return {
        ok: false,
        state: 'unreachable',
        status: 403,
        antiBot: true,
        reason: 'anti-bot-403',
        note: '匿名核验 403（反爬常态）',
      };
    }
    return {
      ok: false,
      state: 'unreachable',
      status,
      reason: `http-${status}`,
      note: `匿名核验 ${status}`,
    };
  } catch (e) {
    const msg = String(e?.message || e);
    if (e?.name === 'AbortError' || /abort/i.test(msg)) {
      return { ok: false, state: 'unreachable', reason: 'timeout', note: '匿名核验超时' };
    }
    return {
      ok: false,
      state: 'error',
      reason: 'network-error',
      note: `核验失败：${msg.slice(0, 120)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Verify multiple URLs in parallel with bounded concurrency via Promise.allSettled. */
export async function verifyUrls(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];

  const concurrency = Math.max(1, Number(opts.concurrency ?? 4));
  const timeoutMs = Number(opts.timeoutMs ?? 5000);
  const results = new Array(list.length);
  let cursor = 0;

  async function worker() {
    while (cursor < list.length) {
      const idx = cursor++;
      const item = list[idx] || {};
      const url = typeof item === 'string' ? item : item.url;
      const platformKey = typeof item === 'string' ? '' : item.platformKey || item.platform || '';
      const r = await verifyUrl(url, platformKey, {
        timeoutMs,
        fetchImpl: opts.fetchImpl,
        skipAntiBot: opts.skipAntiBot,
      });
      results[idx] = { url: url || '', platformKey, ...r };
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, list.length) }, () => worker());
  await Promise.allSettled(workers);
  return results;
}
