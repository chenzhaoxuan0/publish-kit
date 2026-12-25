// 06_tools/lib/media-probe.mjs — Local cached media probing & mid-flight large-asset integrity check
//
// Shared media files (e.g., 1 video routed to 5 targets) are probed once per
// (realpath + size + mtimeMs) cache key. Zero upstream writes.

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PROBE_CACHE = new Map();
const STATS = {
  hits: 0,
  misses: 0,
  probes: 0,
};

export function resetProbeCache(cache = DEFAULT_PROBE_CACHE) {
  cache.clear();
  STATS.hits = 0;
  STATS.misses = 0;
  STATS.probes = 0;
}

export function getProbeStats() {
  return { ...STATS, entries: DEFAULT_PROBE_CACHE.size };
}

function inspectImageHeader(buf, bytesRead, ext) {
  if (bytesRead >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return {
      kind: 'image',
      format: 'png',
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  }
  if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    let i = 2;
    while (i + 9 < bytesRead) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (i + 4 > bytesRead) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (i + 9 <= bytesRead) {
          return {
            kind: 'image',
            format: 'jpeg',
            height: buf.readUInt16BE(i + 5),
            width: buf.readUInt16BE(i + 7),
          };
        }
        break;
      }
      if (segLen < 2) break;
      i += 2 + segLen;
    }
    return { kind: 'image', format: 'jpeg', width: null, height: null };
  }
  if (bytesRead >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    // R11：静态/动图 WebP 区分（公众号静态 webp 拒收、动图 webp 被转静态 —— 契约要分档）。
    // 动图 WebP 必有 'ANIM' chunk（通常紧跟 VP8X，在前 64KB 读入窗口内可判）。
    const animated = buf.toString('ascii', 12, bytesRead).includes('ANIM');
    return { kind: 'image', format: 'webp', width: null, height: null, animated };
  }
  if (bytesRead >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) {
    return {
      kind: 'image',
      format: 'gif',
      width: bytesRead >= 10 ? buf.readUInt16LE(6) : null,
      height: bytesRead >= 10 ? buf.readUInt16LE(8) : null,
    };
  }
  return { kind: 'image', format: ext.replace(/^\./, '') || 'unknown', width: null, height: null };
}

function inspectVideoHeader(buf, bytesRead, ext) {
  if (bytesRead >= 12 && buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12).trim();
    return { kind: 'video', format: brand === 'qt' ? 'mov' : 'mp4', container: brand, width: null, height: null };
  }
  if (bytesRead >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { kind: 'video', format: ext === '.webm' ? 'webm' : 'mkv', container: 'ebml', width: null, height: null };
  }
  return { kind: 'video', format: ext.replace(/^\./, '') || 'unknown', container: 'raw', width: null, height: null };
}

/**
 * Probe local media asset once per (realpath, size, mtimeMs).
 * Does not shell out to external binaries or mutate upstream files.
 */
export function probeMediaFile(absPath, { cache = DEFAULT_PROBE_CACHE } = {}) {
  if (!absPath || !fs.existsSync(absPath)) {
    throw new Error(`MEDIA_NOT_FOUND: 找不到媒体文件 ${absPath}`);
  }
  const real = fs.realpathSync(absPath);
  const st = fs.statSync(real);
  const mtimeFloor = Math.floor(st.mtimeMs);
  const cacheKey = `${real}|${st.size}|${mtimeFloor}`;

  if (cache.has(cacheKey)) {
    STATS.hits++;
    return { ...cache.get(cacheKey), cacheHit: true };
  }

  STATS.misses++;
  STATS.probes++;
  const ext = path.extname(real).toLowerCase();
  const readSize = Math.min(st.size, 65536);
  const buf = Buffer.alloc(readSize);
  let bytesRead = 0;
  const fd = fs.openSync(real, 'r');
  try {
    bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
  } finally {
    fs.closeSync(fd);
  }

  const isVideo = /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(ext) ||
    (bytesRead >= 8 && buf.toString('ascii', 4, 8) === 'ftyp');

  const parsed = isVideo
    ? inspectVideoHeader(buf, bytesRead, ext)
    : inspectImageHeader(buf, bytesRead, ext);

  const info = {
    path: real,
    size: st.size,
    mtimeMs: st.mtimeMs,
    mtimeKey: mtimeFloor,
    ...parsed,
    probedAt: new Date().toISOString(),
  };
  cache.set(cacheKey, info);
  return { ...info, cacheHit: false };
}

/**
 * Re-check size + mtimeMs of a large asset right before upload.
 * Throws nothing; returns structured BUNDLE_CHANGED result on mismatch.
 */
export function verifyLargeAssetUnchanged(absPath, expectedMeta) {
  if (!absPath || !fs.existsSync(absPath)) {
    return {
      ok: false,
      code: 'BUNDLE_CHANGED',
      reason: `大文件在上传前消失: ${absPath}`,
    };
  }
  if (!expectedMeta || expectedMeta.size === undefined) {
    return { ok: true };
  }
  const st = fs.statSync(absPath);
  const sameSize = Number(st.size) === Number(expectedMeta.size);
  const sameMtime =
    expectedMeta.mtimeMs === undefined ||
    Math.floor(st.mtimeMs) === Math.floor(Number(expectedMeta.mtimeMs));
  if (!sameSize || !sameMtime) {
    return {
      ok: false,
      code: 'BUNDLE_CHANGED',
      reason: `大文件在交接后发生变化 (${path.basename(absPath)}): size ${expectedMeta.size}->${st.size}, mtime ${expectedMeta.mtimeMs}->${st.mtimeMs}`,
    };
  }
  return { ok: true, size: st.size, mtimeMs: st.mtimeMs };
}
