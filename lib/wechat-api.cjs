// lib/wechat-api.cjs — 微信公众号官方 API 共用实现
//
// 契约（红线）：
//   只推草稿箱，绝不调用任何群发或正式发布类 API。
//   「发布」必须由用户在 mp.weixin.qq.com 后台人工点。
//
// 出口 IP：
//   家宽动态 IP 场景下白名单只认单个 IPv4，任务开始先比对本地记录（wechat-ip.json），
//   变化即提醒用户去后台修改白名单。
'use strict';

const fs = require('fs');
const path = require('path');
const cfg = require('./config.cjs');

const API = 'https://api.weixin.qq.com';
const IP_FILE = path.join(cfg.ROOT, 'wechat-ip.json');

const IP_ECHOES = [
  'https://myip.ipip.net',
  'https://ipv4.icanhazip.com',
  'https://api.ipify.org',
];
const IPV4_RE = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/;

/** 永久素材（封面/贴图用）大小上限 —— 10MB */
const PERMANENT_MAX_BYTES = 10 * 1024 * 1024;
/** 正文图片（media/uploadimg）大小上限 —— 1MB */
const CONTENT_IMAGE_MAX_BYTES = 1024 * 1024;

function _log(fn, step, msg) {
  if (typeof fn === 'function') fn(step, msg);
  else console.log(msg);
}

function sniffImageMime(fileOrName) {
  const ext = path.extname(String(fileOrName || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}

// ── 凭证 ──────────────────────────────────────────────────────────────────
// 优先级：环境变量 WECHAT_APP_ID/SECRET -> 显式 appIdArg（secret 从 config 查）-> config.yaml
function loadCredential(appIdArg) {
  if (process.env.WECHAT_APP_ID && process.env.WECHAT_APP_SECRET) {
    return {
      appId: process.env.WECHAT_APP_ID,
      appSecret: process.env.WECHAT_APP_SECRET,
      source: '环境变量 WECHAT_APP_ID/SECRET',
    };
  }
  const appId = appIdArg || cfg.hintOrFail('wechat', 'app_id', '公众号 AppID');
  const appSecret = cfg.hintOrFail('wechat', 'app_secret', '公众号 AppSecret');
  return {
    appId,
    appSecret,
    source: appIdArg ? '--app-id + config.yaml platforms.wechat' : 'config.yaml platforms.wechat',
  };
}

// ── 出口 IP ───────────────────────────────────────────────────────────────
async function fetchPublicIP() {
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

async function ipPreflight({ log, warn, force = false } = {}) {
  if (!force && _ipCache) return _ipCache;
  if (!force && _ipInflight) return _ipInflight;

  const run = (async () => {
    const ip = await fetchPublicIP();
    if (!ip) {
      _log(
        warn || log,
        'wechat',
        '⚠ 无法获取当前公网出口 IP（探测源均超时），跳过比对；若推送报 invalid ip 请按错误提示处理。'
      );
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

async function getToken(appId, appSecret, { forceRefresh = false } = {}) {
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
            '（错误信息里有具体 IP）后重试，改动 5-10 分钟生效。（' +
            (j.errmsg || '') +
            '）'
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
function tokenHolder(cred) {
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
async function mapWithConcurrency(items, concurrency, fn) {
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
 * 上传永久素材（封面/贴图用）→ media_id。
 * 签名：uploadPermanentImage(filePath, { token, maxBytes })
 * 兼收旧顺序 (token, filePath)。
 */
async function uploadPermanentImage(filePathOrToken, optsOrFile) {
  let filePath;
  let token;
  let maxBytes = PERMANENT_MAX_BYTES;
  if (optsOrFile && typeof optsOrFile === 'object') {
    filePath = filePathOrToken;
    token = optsOrFile.token;
    if (optsOrFile.maxBytes) maxBytes = optsOrFile.maxBytes;
  } else {
    token = filePathOrToken;
    filePath = optsOrFile;
  }
  if (!token) throw new Error('uploadPermanentImage 缺少 token');
  const stat = fs.statSync(filePath);
  if (stat.size > maxBytes) {
    throw new Error(
      '图片 ' +
        path.basename(filePath) +
        ' 有 ' +
        (stat.size / 1024 / 1024).toFixed(1) +
        'MB，超过微信素材库 ' +
        Math.round(maxBytes / 1024 / 1024) +
        'MB 上限。'
    );
  }
  const form = new FormData();
  const buf = fs.readFileSync(filePath);
  const type = sniffImageMime(filePath);
  form.append('media', new Blob([buf], { type }), path.basename(filePath));
  const res = await fetch(API + '/cgi-bin/material/add_material?access_token=' + token + '&type=image', {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (!j.media_id) {
    const e = new Error('上传永久素材失败 ' + path.basename(filePath) + '：' + JSON.stringify(j));
    e.errcode = j.errcode;
    throw e;
  }
  return j.media_id;
}

/**
 * 上传正文图片（media/uploadimg）→ { url }（mmbiz.qpic.cn）。
 * 签名：uploadContentImage(bufOrPath, filename, { token })
 * 上限 1MB，不占永久素材库配额。
 */
async function uploadContentImage(bufOrPath, filename, opts = {}) {
  let buf;
  let name;
  let token = opts && opts.token;
  if (typeof bufOrPath === 'string' && Buffer.isBuffer(filename) && typeof opts === 'string') {
    // 兼收旧调用序 (token, buffer, filename)
    token = bufOrPath;
    buf = filename;
    name = opts || 'image.jpg';
  } else {
    buf = Buffer.isBuffer(bufOrPath) ? bufOrPath : fs.readFileSync(bufOrPath);
    name = filename || (typeof bufOrPath === 'string' ? path.basename(bufOrPath) : 'image.jpg');
  }
  if (!token) throw new Error('uploadContentImage 缺少 token');
  if (buf.length > CONTENT_IMAGE_MAX_BYTES) {
    throw new Error(
      '正文图 ' + name + ' 有 ' + (buf.length / 1024).toFixed(0) + 'KB，超过微信正文图 1MB 上限。'
    );
  }
  const form = new FormData();
  form.append('media', new Blob([buf], { type: sniffImageMime(name) }), name);
  const res = await fetch(API + '/cgi-bin/media/uploadimg?access_token=' + token, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(120000),
  });
  const j = await res.json();
  if (!j.url) {
    const e = new Error('正文图转存失败 ' + name + '：' + JSON.stringify(j));
    e.errcode = j.errcode;
    throw e;
  }
  return { url: j.url };
}

// ── 草稿（只推草稿箱，绝不提供任何发布/群发 API）────────────────────────
async function addDraft(token, article) {
  const res = await fetch(API + '/cgi-bin/draft/add?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ articles: [article] }),
    signal: AbortSignal.timeout(60000),
  });
  return res.json();
}

async function updateDraft(token, mediaId, index, article) {
  const res = await fetch(API + '/cgi-bin/draft/update?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_id: mediaId, index: index ?? 0, articles: article }),
    signal: AbortSignal.timeout(60000),
  });
  return res.json();
}

async function getDraft(token, mediaId) {
  const res = await fetch(API + '/cgi-bin/draft/get?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ media_id: mediaId }),
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

async function countDrafts(token) {
  const res = await fetch(API + '/cgi-bin/draft/count?access_token=' + token, {
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

async function listDrafts(token, { offset = 0, count = 20 } = {}) {
  const res = await fetch(API + '/cgi-bin/draft/batchget?access_token=' + token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ offset, count, no_content: 1 }),
    signal: AbortSignal.timeout(30000),
  });
  return res.json();
}

module.exports = {
  API,
  loadCredential,
  ipPreflight,
  tokenHolder,
  uploadPermanentImage,
  uploadContentImage,
  addDraft,
  updateDraft,
  getDraft,
  countDrafts,
  listDrafts,
  mapWithConcurrency,
};
