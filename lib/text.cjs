// lib/text.cjs — 文本处理与零依赖图片尺寸解析
//
// 导出：
//   toPlainContent(md)   去掉 Markdown 标题井号（# / ##），保留 #tag / #tag# 话题标签
//   readImageSize(file)  零依赖读取 PNG / JPEG / WebP 宽高 → { width, height, format } | null
//   specChars(text)      去掉标题行、话题标签行与全部空白后的 code point 数
//   utf8Bytes(text)      UTF-8 字节长度

const fs = require('fs');

const TAG_LINE_RE = /^(?:#[^\s#]+#|#[^\s#]+)(?:\s+(?:#[^\s#]+#|#[^\s#]+))*$/;

/**
 * 去掉 Markdown 标题井号（# / ## …），保留文字、段落结构以及 `#tag` / `#tag#` 话题标签。
 * @param {string} md
 * @returns {string}
 */
function toPlainContent(md) {
  return String(md || '')
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^\s*#{1,6}\s+(.*)$/);
      return m ? m[1].trim() : line;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 若正文首行是与 title 相同的 H1 标题，则去重剥掉首行。
 * @param {string} md
 * @param {string} [title]
 * @returns {string}
 */
function stripLeadingH1(md, title = '') {
  const lines = String(md || '').split(/\r?\n/);
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx < 0) return String(md || '').trim();
  const first = lines[firstIdx].trim();
  const m = first.match(/^#\s+(.+)$/);
  if (m) {
    const h1 = m[1].trim();
    if (!title || h1 === String(title).trim()) {
      lines.splice(firstIdx, 1);
      return lines.join('\n').trim();
    }
  }
  return String(md || '').trim();
}

/**
 * 规格字数：去掉首个 Markdown 标题行、话题标签行与全部空白后的 Unicode 字符数。
 * @param {string} text
 * @returns {number}
 */
function specChars(text) {
  const lines = String(text || '').split(/\r?\n/);
  let titleSkipped = false;
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (!titleSkipped && /^#{1,6}\s+/.test(t)) {
      titleSkipped = true;
      continue;
    }
    if (TAG_LINE_RE.test(t)) continue;
    kept.push(t);
  }
  return [...kept.join('').replace(/\s/g, '')].length;
}

/**
 * UTF-8 字节数。
 * @param {string} text
 * @returns {number}
 */
function utf8Bytes(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

function parsePng(buf) {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width <= 0 || height <= 0) return null;
  return { width, height, format: 'png' };
}

function parseJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 3 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos++;
      continue;
    }
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) break;
    const marker = buf[pos++];
    // Standalone markers without payload length
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) break; // EOI
      continue;
    }
    if (marker === 0xda) break; // SOS: image scan starts
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (pos + 7 > buf.length) break;
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      if (width > 0 && height > 0) return { width, height, format: 'jpeg' };
      return null;
    }
    pos += segLen;
  }
  return null;
}

function parseWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    return null;
  }
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8 ') {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
  }
  if (chunk === 'VP8L') {
    if (buf[20] !== 0x2f) return null;
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
  }
  if (chunk === 'VP8X') {
    const width = (buf[24] | (buf[25] << 8) | (buf[26] << 16)) + 1;
    const height = (buf[27] | (buf[28] << 8) | (buf[29] << 16)) + 1;
    return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
  }
  return null;
}

/**
 * 零依赖读取本地图片宽高（支持 PNG / JPEG / WebP）。
 * @param {string} file
 * @returns {{ width: number, height: number, format: string } | null}
 */
function readImageSize(file) {
  if (!file || !fs.existsSync(file)) return null;
  let fd;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 8) return null;
    const maxRead = Math.min(stat.size, 262144);
    const buf = Buffer.allocUnsafe(maxRead);
    fd = fs.openSync(file, 'r');
    const n = fs.readSync(fd, buf, 0, maxRead, 0);
    const slice = buf.subarray(0, n);
    return parsePng(slice) || parseJpeg(slice) || parseWebp(slice) || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

module.exports = {
  toPlainContent,
  stripLeadingH1,
  readImageSize,
  specChars,
  utf8Bytes,
};
