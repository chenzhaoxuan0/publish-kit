import fs from 'node:fs';

// lib/longform.mjs — 长文线（翻译线 / 精译线）的共用工具
//
// 为什么单独一个文件：长文线的三个通道（公众号长文 / 知乎专栏文章 / B站 opus）
// 形态跟图文线、视频线都不同 —— 没有图集，只有一篇**长正文** + 一张封面，
// 于是有三条**图文/视频线都没有**的共用逻辑：
//   ① 正文按块切分（正文超过平台上限时切成多片，**不截断正文**）
//   ② 正文图 URL 规范化（上游 HTML 里的图床代理参数被**双重编码**，直接下载 400）
//   ③ 正文图外链 → 本地落地（平台编辑器不认本机路径，公众号 API 更是只收自家图床）
//
// ⚠️ **内容忠实性铁律**：这里只做「搬运与切分」，**一个字都不改**。
//    切分只断在块边界（<p> / <blockquote> / <hr> …）→ 切出来的每片都是完整段落。
//    样式（inline style）原样保留 —— 公众号会剥掉 <style> 块和 class 规则，
//    内联样式是上游 wenyan 双语排版唯一的载体，动了就等于毁排版。
//
// ⚠️ **绝不改 title_hint / 正文文字**：切出来的多片共用同一个标题，
//    片序由标题后缀「（N/M）」表达（见 wechat-article.mjs）。

/** 微信 draft/add 的 content 硬上限（官方口径：正文最多 2 万字符） */
export const WECHAT_CONTENT_MAX = 20000;

/** code point 计数（跟平台说的「字」一致，不按字节） */
export function charLen(s) {
  return [...String(s || '')].length;
}

// ── ② 图床 URL 规范化 ────────────────────────────────────────────────────
//
// 坑（2026-11-11 实测）：上游渲染出的正文 HTML 里，图床地址是
//   https://www.anthropic.com/_next/image?url=https%253A%252F%252Fwww-cdn.anthropic.com%252F...
// 其中 url= 的值被**双重编码**（%253A = 「%3A」再编码一次）。
// → 直接请求这个 URL 返回 **HTTP 400**（16 张全 400，实测）。
//   而解一层后的 https://www.anthropic.com/_next/image?url=https%3A%2F%2F… → 200（但返回 webp）。
//   再解一层拿到 CDN 直链 → 200，**返回原始 JPEG**。
//
// 为什么最终选**CDN 直链**：
//   · 微信 media/uploadimg 只收 bmp/png/jpeg/jpg/gif，**不收 webp** → 必须拿直链
//   · 直链是原始图（167KB），代理版是 webp 转码（73KB），直链画质更对
//
// @returns {{url:string, note:string}} note 非空 = 动过（必须写进日志，不能静默修）
export function normalizeImgSrc(raw) {
  const u = String(raw || '').trim().replace(/&amp;/g, '&');
  if (!u) return { url: '', note: '' };
  let parsed;
  try {
    parsed = new URL(u);
  } catch (_) {
    return { url: u, note: '' };
  }
  // ⚠️ **不能用 searchParams.get()**：URL 解析器已经自动解码过一次，
  //    拿到的是「少一层」的值 → 再解一次就过头了。这里从原始 query 里抠。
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
      break; // 有裸 % 号，不是合法编码 → 停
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
          ? '图床代理参数被双重编码（上游渲染 bug）→ 已解出 CDN 直链'
          : '图床代理参数被单层编码 → 已解出 CDN 直链',
    };
  }
  return { url: u, note: '' };
}

/** 正文里所有 <img src>（按出现顺序） */
export function extractImgSrcs(html) {
  const out = [];
  const re = /<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) out.push(m[1]);
  return out;
}

/**
 * 把正文里的图片地址换成新的（转存到微信图床后回填）。
 * @param {string} html
 * @param {Map<string,string>} map 原地址 → 新地址
 */
export function replaceImgSrcs(html, map) {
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

// ── ① 按块切分 ────────────────────────────────────────────────────────────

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
 * 把一段 HTML 切成**顶层块**（每块是完整的一个段落级元素或一段文本）。
 * 切点只落在块边界 → 切出来的片段读起来是连续的，不会断在半句话里。
 */
export function splitTopLevelBlocks(html) {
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

/** 剥掉最外层的 <section> 外壳（公众号那份 wenyan 渲染稿就是这种结构） */
export function splitWrapper(html) {
  const src = String(html || '').trim();
  const m = src.match(/^(<section\b[^>]*>)([\s\S]*)(<\/section>)$/i);
  if (!m) return { prefix: '', suffix: '', inner: src };
  return { prefix: m[1], suffix: m[3], inner: m[2] };
}

/**
 * 把长正文切成**若干片**，每片都 ≤ maxChars。
 *
 * 约束：
 *   · **顺序必须保持**（不能为了均衡把段落打散重排 —— 那是篡改内容）
 *   · 每片是一串**连续**的块
 *   · 片数尽量少、长度尽量均衡（但均衡不得以打乱顺序为代价）
 *
 * @param {string} html
 * @param {number} maxChars 单片字符上限（含外壳）
 * @returns {{ok:boolean, pieces:string[], count:number, total:number, reason?:string}}
 */
export function splitHtml(html, maxChars) {
  const total = charLen(html);
  const { prefix, suffix, inner } = splitWrapper(html);
  const wrapperLen = prefix.length + suffix.length;
  const chunks = splitTopLevelBlocks(inner);
  if (!chunks.length) {
    return { ok: false, pieces: [], count: 0, total, reason: '正文里没解析出任何块（HTML 是不是空的？）' };
  }
  // 单块就超限 → 没法切（只能报错，绝不截断）
  const cap = Math.max(1, maxChars - wrapperLen);
  const tooBig = chunks.find((c) => c.length > cap);
  if (tooBig) {
    return {
      ok: false,
      pieces: [],
      count: 0,
      total,
      reason:
        '有一个段落块单独就超过单片上限（' +
        tooBig.length +
        ' 字符）—— 切不开，需要内容侧再分节',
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
  // 兜底：贪心装填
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
    return { ok: false, pieces: [], count: 0, total, reason: '切分后仍有片超上限（贪心兜底也没成）' };
  }
  return { ok: true, pieces, count: pieces.length, total };
}

/**
 * 有序均衡切分：按「累计长度目标点」选切点，再微调到最近的块边界。
 * 每个切点都必须满足本片 ≤ cap；找不到就返回 null（换更多片重试）。
 */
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

/** 读 PNG 头里的真实像素宽高（不靠文件名猜比例） */
export function readPngSize(file) {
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

/**
 * 下载一张图（图床原图）→ Buffer。失败抛错（调用方决定是回退还是报错）。
 *
 * ⚠️ 微信 media/uploadimg 只收 jpg/png，**不收 webp** ——
 *    所以要拿**CDN 直链**（原图 JPEG），不要图床代理的 webp 转码版。
 */
export async function fetchImage(url, opts = {}) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(opts.timeoutMs || 45000),
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36',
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
