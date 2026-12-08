// lib/longform.cjs — 长文线共用纯工具函数（字符计数、URL 规范化、HTML 分块、图片读取/下载）
//
// 职责：
//   1) HTML 按块边界切分与计数（不截断句子、保留 inline style）
//   2) 图片代理 URL 规范化（解开双重编码的代理参数，拿原始直链）
//   3) 图片尺寸探测（PNG/JPEG/GIF/WebP）与原图下载

const fs = require('fs');

/** 微信公众号 draft/add 的 content 硬上限（官方口径：正文最多 2 万字符） */
const WECHAT_CONTENT_MAX = 20000;

/** code point 计数（与平台字数统计口径一致，不按 UTF-8 字节数） */
function charLen(s) {
  return [...String(s || '')].length;
}

/**
 * 规范化图片 src：解开代理 URL（如 /_next/image?url=...）中单层/多层编码的直链。
 * 返回 { url, note }，note 非空表示做过解包。
 */
function normalizeImgSrc(raw) {
  const u = String(raw || '').trim().replace(/&amp;/g, '&');
  if (!u) return { url: '', note: '' };
  let parsed;
  try {
    parsed = new URL(u);
  } catch (_) {
    return { url: u, note: '' };
  }
  // 不使用 searchParams.get()：URL 解析器会自动解一次码，从原始 query 提取更安全
  const qm = /[?&]url=([^&]*)/i.exec(parsed.search);
  const rawParam = qm ? qm[1] : '';
  if (!rawParam) return { url: u, note: '' };
  let decoded = rawParam;
  let rounds = 0;
  for (;;) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch (_) {
      break;
    }
    if (next === decoded) break;
    decoded = next;
    rounds++;
    if (rounds >= 6) break;
  }
  if (/^https?:\/\//i.test(decoded) && decoded !== rawParam) {
    return {
      url: decoded,
      note:
        rounds >= 2
          ? '图床代理参数被双重编码 → 已解出 CDN 直链'
          : '图床代理参数被单层编码 → 已解出 CDN 直链',
    };
  }
  return { url: u, note: '' };
}

/** 提取正文里所有 <img src>（按出现顺序） */
function extractImgSrcs(html) {
  const out = [];
  const re = /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) out.push(m[1]);
  return out;
}

/**
 * 替换正文中的图片 src（如转存到目标图床后回填 URL）。
 * @param {string} html
 * @param {Map<string,string>} map 原地址 -> 新地址
 */
function replaceImgSrcs(html, map) {
  if (!map || !map.size) return String(html || '');
  return String(html || '').replace(
    /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'][^>]*>)/gi,
    (all, pre, src, post) => {
      const key = src.replace(/&amp;/g, '&');
      const hit = map.get(key) || map.get(src);
      return hit ? pre + hit + post : all;
    }
  );
}

const VOID_TAGS = new Set([
  'img', 'br', 'hr', 'meta', 'link', 'input', 'source', 'area', 'base',
  'col', 'embed', 'param', 'track', 'wbr',
]);

const BLOCK_TAGS = new Set([
  'p', 'div', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li',
  'hr', 'img', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tr', 'td', 'th',
  'section', 'article', 'header', 'footer', 'aside', 'nav', 'main', 'pre',
  'dl', 'dt', 'dd', 'form', 'video', 'audio', 'iframe', 'center', 'address',
  'details', 'summary',
]);

/**
 * 把一段 HTML 按顶层块边界切分（每块是一个完整块级元素或文本段）。
 */
function splitTopLevelBlocks(html) {
  const src = String(html || '');
  const out = [];
  let depth = 0;
  let buf = '';
  let last = 0;
  const flush = () => {
    if (buf.trim()) out.push(buf);
    buf = '';
  };
  const re = /<\/?([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>])*?)\/?>/g;
  let m;
  while ((m = re.exec(src))) {
    buf += src.slice(last, m.index);
    last = re.lastIndex;
    const tag = m[1].toLowerCase();
    const isClose = m[0].startsWith('</');
    const isVoid = VOID_TAGS.has(tag);
    if (!isVoid && !isClose && BLOCK_TAGS.has(tag) && depth === 0) flush();
    buf += m[0];
    if (!isVoid) {
      if (isClose) depth = Math.max(0, depth - 1);
      else depth++;
      if (depth === 0 && BLOCK_TAGS.has(tag)) flush();
    }
  }
  buf += src.slice(last);
  flush();
  return out;
}

/** 剥掉最外层 <section> 外壳 */
function splitWrapper(html) {
  const src = String(html || '').trim();
  const m = src.match(/^(<section\b[^>]*>)([\s\S]*)(<\/section>)$/i);
  if (!m) return { prefix: '', suffix: '', inner: src };
  return { prefix: m[1], suffix: m[3], inner: m[2] };
}

/**
 * 按顺序和块边界把 HTML 拆成若干 <= maxChars 的片段（保留顺序、绝不截断单块）。
 */
function splitHtml(html, maxChars) {
  const total = charLen(html);
  const { prefix, suffix, inner } = splitWrapper(html);
  const wrapperLen = prefix.length + suffix.length;
  const chunks = splitTopLevelBlocks(inner);
  if (!chunks.length) {
    return { ok: false, pieces: [], count: 0, total, reason: '正文里没解析出任何块（HTML 可能为空）' };
  }
  const cap = Math.max(1, maxChars - wrapperLen);
  const tooBig = chunks.find((c) => c.length > cap);
  if (tooBig) {
    return {
      ok: false,
      pieces: [],
      count: 0,
      total,
      reason: '单个段落块已超过上限（' + tooBig.length + ' 字符）—— 无法按块边界拆分',
    };
  }
  const sum = chunks.reduce((a, c) => a + c.length, 0);
  const minPieces = Math.max(1, Math.ceil(sum / cap));
  for (let M = minPieces; M <= minPieces + 4; M++) {
    const groups = splitBalanced(chunks, M, cap);
    if (!groups) continue;
    const pieces = groups.map((g) => prefix + g + suffix);
    const over = pieces.find((p) => charLen(p) > maxChars);
    if (over) continue;
    return { ok: true, pieces, count: pieces.length, total };
  }
  const greedy = [];
  let cur = '';
  for (const c of chunks) {
    if (cur && cur.length + c.length > cap) {
      greedy.push(cur);
      cur = c;
    } else {
      cur += c;
    }
  }
  if (cur) greedy.push(cur);
  const pieces = greedy.map((g) => prefix + g + suffix);
  const over = pieces.find((p) => charLen(p) > maxChars);
  if (over) {
    return { ok: false, pieces: [], count: 0, total, reason: '拆分后仍有片段超过上限' };
  }
  return { ok: true, pieces, count: pieces.length, total };
}

function splitBalanced(chunks, M, cap) {
  const lens = chunks.map((c) => c.length);
  const total = lens.reduce((a, b) => a + b, 0);
  if (M <= 1) return total <= cap ? [chunks.join('')] : null;
  const groups = [];
  let start = 0;
  let acc = 0;
  for (let k = 1; k < M; k++) {
    const target = (total * k) / M;
    let bestEnd = -1;
    let bestDiff = Infinity;
    let cum = acc;
    for (let i = start; i < chunks.length; i++) {
      cum += lens[i];
      const pieceLen = cum - acc;
      if (pieceLen > cap) break;
      const diff = Math.abs(cum - target);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestEnd = i;
      }
    }
    if (bestEnd < 0) return null;
    groups.push(chunks.slice(start, bestEnd + 1).join(''));
    acc = cum;
    start = bestEnd + 1;
  }
  groups.push(chunks.slice(start).join(''));
  if (groups.some((g) => g.length > cap)) return null;
  if (groups.some((g) => !g.trim())) return null;
  return groups;
}

/** 读 PNG 文件头的真实像素宽高 */
function readPngSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    if (buf.readUInt32BE(0) !== 0x89504e47) return null;
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    return w > 0 && h > 0 ? { w, h } : null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 读常见图片（PNG / GIF / JPEG / WebP）的像素宽高 */
function readImageSize(file) {
  const png = readPngSize(file);
  if (png) return png;
  try {
    const buf = fs.readFileSync(file);
    if (buf.length < 12) return null;
    // GIF87a / GIF89a
    if (buf.toString('ascii', 0, 3) === 'GIF' && buf.length >= 10) {
      const w = buf.readUInt16LE(6);
      const h = buf.readUInt16LE(8);
      return w > 0 && h > 0 ? { w, h } : null;
    }
    // JPEG SOFn
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const marker = buf[i + 1];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          const h = buf.readUInt16BE(i + 5);
          const w = buf.readUInt16BE(i + 7);
          return w > 0 && h > 0 ? { w, h } : null;
        }
        const len = buf.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
    }
    // WebP (VP8 / VP8L / VP8X)
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length >= 30) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return w > 0 && h > 0 ? { w, h } : null;
      }
      if (chunk === 'VP8L') {
        const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
        const w = 1 + (b0 | ((b1 & 0x3f) << 8));
        const h = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
        return w > 0 && h > 0 ? { w, h } : null;
      }
      if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return w > 0 && h > 0 ? { w, h } : null;
      }
    }
  } catch (_) {
    return null;
  }
  return null;
}

const XHS_HOST_RE = /(?:^|\.)(?:xiaohongshu\.com|xhslink\.com|xhs\.cn)$/i;

/**
 * 下载外链图片返回 Buffer。非 2xx 或非 image/* content-type 均抛错；小红书域名零 HTTP 直拒。
 */
async function fetchImage(url, opts = {}) {
  let blocked = false;
  try {
    const parsed = new URL(String(url || ''));
    blocked = XHS_HOST_RE.test(parsed.hostname || '');
  } catch {
    blocked = /xiaohongshu\.com|xhslink\.com|xhs\.cn/i.test(String(url || ''));
  }
  if (blocked) {
    throw new Error('小红书域名零 HTTP 红线：禁止下载外链图片 ' + url);
  }
  const res = await fetch(url, {
    signal: AbortSignal.timeout(opts.timeoutMs || 45000),
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
      Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      ...(opts.referer ? { Referer: opts.referer } : {}),
    },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const ct = String(res.headers.get('content-type') || '');
  if (!ct.startsWith('image/')) {
    throw new Error('返回的不是图片（content-type: ' + (ct || '空') + '）');
  }
  return Buffer.from(await res.arrayBuffer());
}

module.exports = {
  WECHAT_CONTENT_MAX,
  charLen,
  normalizeImgSrc,
  extractImgSrcs,
  replaceImgSrcs,
  splitTopLevelBlocks,
  splitWrapper,
  splitHtml,
  readPngSize,
  readImageSize,
  fetchImage,
};
