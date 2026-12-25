// lib/wechat-api.mjs — 微信公众号官方 API 的**共用实现**
//
// 为什么单独一个文件（2026-11-11）：公众号有**两个**通道 ——
//   · wechat.mjs        贴图（newspic）：一套图集 + 短配文
//   · wechat-article.mjs 长文（news）  ：一篇长正文 + 单封面 + 正文图转存
// 两者共用：凭证读取、出口 IP 记录与比对、access_token、永久素材上传、
//           草稿新增 / 草稿查询。**同一套 API 逻辑只能有一份实现** ——
// 抄一份必然漂移（哪天微信改了 token 口径，两份会一起过期，而且只有一份被记得改）。
//
// ── 契约（红线）──────────────────────────────────────────────────────
//   **只推草稿箱**，绝不调用任何发布类 API（freepublish / 群发 / 提交审核）。
//   个人主体账号的 freepublish/群发 API 权限已于 2025-07 被微信官方回收 ——
//   这里**故意不写**那两行代码：宁可停在草稿箱，也不留一条能误触群发的路径。
//   「发布」必须由用户在 mp.weixin.qq.com 后台人工点。
//
// ── 出口 IP ─────────────────────────────────────────────────────────
//   家宽动态 IP 场景：白名单只认单个 IPv4，IP 变了只能后台人工改。
//   任务开始先比对本地记录（wechat-ip.json），变了就提醒用户去改白名单。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from './config.mjs';

export const API = 'https://api.weixin.qq.com';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 出口 IP 记录文件（两个公众号通道共用一份，别分叉） */
export const IP_FILE = path.join(cfg.defaultUserDataDir(), 'wechat-ip.json');

/** 公网出口 IP 探测源：家宽动态 IP 场景，白名单只认单个 IPv4 */
const IP_ECHOES = [
  'https://myip.ipip.net', // 国内可达性最好，返回中文文本，用正则提取
  'https://ipv4.icanhazip.com', // Cloudflare 运营，纯 IP
  'https://api.ipify.org', // 兜底
];
const IPV4_RE = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/;

/** 上传永久素材（封面用）的大小上限 —— 微信素材库图片 ≤ 10MB */
export const PERMANENT_MAX_BYTES = 10 * 1024 * 1024;

/** 正文图片（media/uploadimg）的大小上限 —— **1MB**，比永久素材严得多 */
export const CONTENT_IMAGE_MAX_BYTES = 1024 * 1024;

const _log = (fn, step, msg) => {
  if (typeof fn === 'function') fn(step, msg);
  else console.log(msg);
};

// ── 凭证 ──────────────────────────────────────────────────────────────────
export function loadCredential(appIdArg) {
  if (process.env.WECHAT_APP_ID && process.env.WECHAT_APP_SECRET) {
    return {
      appId: process.env.WECHAT_APP_ID,
      appSecret: process.env.WECHAT_APP_SECRET,
      source: '环境变量 WECHAT_APP_ID/SECRET',
    };
  }
  const appId = appIdArg || cfg.hintOrFail('wechat', 'app_id', '公众号 AppID');
  const appSecret = cfg.hintOrFail('wechat', 'app_secret', '公众号 AppSecret');
  return { appId, appSecret, source: 'config.yaml platforms.wechat' };
}

/** newspic 贴图的上限（长文通道用不到） */
export function maxImages() {
  return parseInt(cfg.hint('wechat', 'max_images'), 10) || 20;
}

// ── 出口 IP ───────────────────────────────────────────────────────────────
export async function fetchPublicIP() {
  for (const url of IP_ECHOES) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const m = (await res.text()).match(IPV4_RE);
      if (m) return m[1];
    } catch (_) {
      /* 换下一个探测源 */
    }
  }
  return null;
}

let _ipCache = null;
let _ipInflight = null;

export async function ipPreflight({ log, warn, force = false } = {}) {
  if (!force && _ipCache) return _ipCache;
  if (!force && _ipInflight) return _ipInflight;

  const run = (async () => {
    const ip = await fetchPublicIP();
    if (!ip) {
      _log(warn || log, 'wechat', '⚠ 无法获取当前公网出口 IP（探测源均超时），跳过比对；若推送报 invalid ip 请按错误提示处理。');
      return null;
    }
    let rec = {};
    try {
      rec = JSON.parse(fs.readFileSync(IP_FILE, 'utf8'));
    } catch (_) {
      /* 首次无记录 */
    }
    const last = rec.last_ip || '';
    const changed = !!last && last !== ip;
    if (ip !== last) {
      const history = Array.isArray(rec.history) ? rec.history : [];
      if (last) history.unshift({ from: last, to: ip, at: new Date().toISOString() });
      fs.writeFileSync(
        IP_FILE,
        JSON.stringify(
          { last_ip: ip, checked_at: new Date().toISOString(), history: history.slice(0, 20) },
          null,
          2
        ) + '\n',
        'utf8'
      );
    }
    if (!last) {
      console.log('ℹ️ 首次记录公网出口 IP：' + ip + '（记录文件 ' + IP_FILE + '）');
      console.log('   请确认公众号后台「设置与开发-基本配置-IP白名单」已含该 IP。');
    } else if (!changed) {
      console.log('✅ 公网出口 IP 未变：' + ip);
    } else {
      console.warn('⚠⚠ 公网出口 IP 已变化：' + last + ' → ' + ip);
      console.warn('   请去公众号后台「设置与开发-基本配置-IP白名单」删除旧条目、加入 ' + ip + '（改动 5-10 分钟生效）。');
      console.warn('   可先继续其他任务，白名单生效后再回来重试 check/push。');
    }
    const result = { ip, last, changed };
    _ipCache = result;
    return result;
  })();

  if (!force) _ipInflight = run;
  try {
    return await run;
  } finally {
    if (_ipInflight === run) _ipInflight = null;
  }
}

// ── access_token ──────────────────────────────────────────────────────────
const _tokenCache = new Map();
const _tokenInflight = new Map();

export async function getToken(appId, appSecret, { forceRefresh = false } = {}) {
  const key = `${appId}:${appSecret}`;
  if (!forceRefresh) {
    const cached = _tokenCache.get(key);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.token;
    }
    const inflight = _tokenInflight.get(key);
    if (inflight) return inflight;
  }

  const run = (async () => {
    const res = await fetch(
      API + '/cgi-bin/token?grant_type=client_credential&appid=' + appId + '&secret=' + appSecret,
      { signal: AbortSignal.timeout(30000) }
    );
    const j = await res.json();
    if (!j.access_token) {
      if (j.errcode === 40164) {
        const e = new Error(
          'invalid ip：本机公网 IP 不在公众号白名单。后台「设置与开发-基本配置-IP白名单」加入当前 IP' +
            '（错误信息里有具体 IP）后重试，改动 5-10 分钟生效。' +
            '（' + (j.errmsg || '') + '）'
        );
        e.errcode = j.errcode;
        throw e;
      }
      if (j.errcode === 40125 || j.errcode === 40013) {
        const e = new Error('凭证无效（errcode=' + j.errcode + '）：检查 AppID/AppSecret 是否正确。');
        e.errcode = j.errcode;
        throw e;
      }
      const e = new Error('获取 access_token 失败：' + JSON.stringify(j));
      e.errcode = j.errcode;
      throw e;
    }
    const expiresInSec = Number(j.expires_in) || 7200;
    const ttlMs = Math.max(60000, (expiresInSec - 120) * 1000);
    _tokenCache.set(key, { token: j.access_token, expiresAt: Date.now() + ttlMs });
    return j.access_token;
  })();

  _tokenInflight.set(key, run);
  try {
    return await run;
  } finally {
    if (_tokenInflight.get(key) === run) _tokenInflight.delete(key);
  }
}

/** 带缓存的 token 句柄（拿到 40001 时自动刷新一次重试，并发去重） */
export function tokenHolder(cred) {
  let token = null;
  let refreshing = null;
  return {
    async get() {
      if (!token) token = await getToken(cred.appId, cred.appSecret);
      return token;
    },
    async refresh() {
      if (refreshing) return refreshing;
      refreshing = (async () => {
        token = await getToken(cred.appId, cred.appSecret, { forceRefresh: true });
        return token;
      })();
      try {
        return await refreshing;
      } finally {
        refreshing = null;
      }
    },
  };
}

/** 并发执行异步任务并严格保持原数组 0..N-1 顺序 */
export async function mapWithConcurrency(items, concurrency, fn) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const out = new Array(list.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(list.length, Number(concurrency) || 3));
  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      out[idx] = await fn(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return out;
}

// ── 素材 ──────────────────────────────────────────────────────────────────
/**
 * 上传**永久素材**（封面用）→ media_id。
 * ⚠️ 永久素材**永久占素材库配额**，重复上传要后台手动删 —— 所以调用方要防重复。
 */
export async function uploadPermanentImage(token, file) {
  const stat = fs.statSync(file);
  if (stat.size > PERMANENT_MAX_BYTES) {
    const e = new Error(
      '封面 ' + path.basename(file) + ' 有 ' + (stat.size / 1024 / 1024).toFixed(1) + 'MB，超过微信素材库 10MB 上限。'
    );
    throw e;
  }
  const form = new FormData();
  const buf = fs.readFileSync(file);
  const type = /\.png$/i.test(file) ? 'image/png' : 'image/jpeg';
  form.append('media', new Blob([buf], { type }), path.basename(file));
  const res = await fetch(API + '/cgi-bin/material/add_material?access_token=' + token + '&type=image', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (!j.media_id) {
    const e = new Error('上传永久素材失败 ' + path.basename(file) + '：' + JSON.stringify(j));
    e.errcode = j.errcode;
    throw e;
  }
  return j.media_id;
}

/**
 * 按文件名扩展名 → MIME（R11）：
 * 旧版 uploadContentImage 硬编码 image/jpeg —— gif/png 本体被套上 jpeg MIME 塞给微信
 * （uploadimg 文档收 bmp/png/jpeg/jpg/gif，错 MIME 通常靠内容识别仍可过，但 gif 通路
 * 要保动图就必须报对类型）。webp 平台不收，这里不提供。
 */
export function mimeForFilename(filename) {
  const f = String(filename || '').toLowerCase();
  if (/\.(gif)$/.test(f)) return 'image/gif';
  if (/\.(png)$/.test(f)) return 'image/png';
  if (/\.(bmp)$/.test(f)) return 'image/bmp';
  return 'image/jpeg';
}

/**
 * 上传**正文图片**（media/uploadimg）→ 可直接写进 content 的 URL。
 *
 * ⚠️ 与永久素材的差别（踩坑点）：
 *   · 上限 **1MB**（永久素材是 10MB）—— 超了直接 45001/图片过大
 *   · 格式只收 bmp/png/jpeg/jpg/gif —— **webp 不收**
 *   · 返回的是 URL（不是 media_id），正文里要用这个 URL 替换原来的外链
 *   · **不占素材库配额**（不同于 material/add_material）
 */
export async function uploadContentImage(token, buffer, filename) {
  if (buffer.length > CONTENT_IMAGE_MAX_BYTES) {
    const e = new Error(
      '正文图 ' + filename + ' 有 ' + (buffer.length / 1024).toFixed(0) + 'KB，超过微信正文图 1MB 上限。'
    );
    throw e;
  }
  const form = new FormData();
  // R11：MIME 按扩展名映射（gif 保动图通路；png/bmp 不再冒充 jpeg）
  form.append('media', new Blob([buffer], { type: mimeForFilename(filename) }), filename);
  const res = await fetch(API + '/cgi-bin/media/uploadimg?access_token=' + token, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (!j.url) {
    const e = new Error('正文图转存失败 ' + filename + '：' + JSON.stringify(j));
    e.errcode = j.errcode;
    throw e;
  }
  return j.url;
}

// ── 草稿 ──────────────────────────────────────────────────────────────────
/**
 * 新增草稿。article 对象由调用方组装（本库不猜任何字段）。
 * ⚠️ 调用方**绝不能**在这里加 article_type: 'freepublish' 之类的东西 —— 本库只做草稿。
 */
export async function addDraft(token, article) {
  const res = await fetch(API + '/cgi-bin/draft/add?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ articles: [article] }),
    signal: AbortSignal.timeout(60000),
  });
  return res.json();
}

/**
 * **更新**已存在的草稿（draft/update）。
 *
 * 用途：草稿已经建好、但内容要改（排版修错、换图、换封面）→ **原地改**：
 *   · 不新建草稿 —— 草稿箱留两条 = 人工要去后台删一条（草稿不占素材配额，但占后台心智）
 *   · thumb_media_id 可以**直接复用** → 不重新上传封面 → **不占新的素材库配额**
 *     （封面走 material/add_material，是永久素材，重复上传会白占配额）
 * ⚠ 只改草稿，永不 publish（这个库里没有任何 freepublish 调用）。
 *
 * ⚠⚠ **改完必须回读核验，且核验不通过要立刻重推**（2026-12-08 实测踩坑）：
 *   本函数只回 `errcode: 0`，**不代表草稿还在箱里**。实测：改一篇已存在的稿，
 *   回包 errcode=0，但随后 `getDraft` 报 `40007 invalid media_id`，草稿总数从 127 掉到 126
 *   —— 草稿**被改没了**（微信侧把旧 media_id 作废了，新稿没落库）。
 *   → 用法：改完**必须**再 `getDraft(token, mediaId)` 复核；查不到就说明草稿没了，
 *     只能重走 `addDraft`（wechat-article.mjs push 那条路自带落库核验，优先用它）。
 *     ⚠ 草稿没了但**封面永久素材还留在素材库** → 配额要后台手动清。
 *
 * @param {string} token
 * @param {string} mediaId  草稿 media_id
 * @param {number} index    第几篇（多图文草稿从 0 起）
 * @param {object} article  {title, author, digest, content, thumb_media_id, ...}
 */
export async function updateDraft(token, mediaId, index, article) {
  const res = await fetch(API + '/cgi-bin/draft/update?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_id: mediaId, index: index ?? 0, articles: article }),
    signal: AbortSignal.timeout(60000),
  });
  return res.json();
}

/** 查单个草稿（核验「回包成功但草稿没落库」） */
export async function getDraft(token, mediaId) {
  const res = await fetch(API + '/cgi-bin/draft/get?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_id: mediaId }),
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

/** 草稿总数 */
export async function countDrafts(token) {
  const res = await fetch(API + '/cgi-bin/draft/count?access_token=' + token, {
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

/** 草稿列表（最近 20 条，不带正文） */
export async function listDrafts(token, { offset = 0, count = 20 } = {}) {
  const res = await fetch(API + '/cgi-bin/draft/batchget?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ offset, count, no_content: 1 }),
    signal: AbortSignal.timeout(30000),
  });
  return res.json();
}
