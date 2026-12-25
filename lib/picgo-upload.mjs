#!/usr/bin/env node
// lib/picgo-upload.mjs —— 本机 PicGo 图床上传（返回**公开可取的 https 直链**）
//
// ── 它解决什么（2026-12-08 真机实测）────────────────────────────────
//   B站专栏编辑器的图片节点只认**本地文件对象**：HTML 里的外链图一律变成
//   「[图片上传失败]」，编辑器提示原话是「图片粘贴失败，请单独复制图片」。
//   → 图床直链**不能**让 B站自己去抓那张图（实测：PicGo 的 https 直链同样失败）。
//   → 但图床直链有别的用：给剪贴板里那个**图片文件**配一个真实可取的 URL，
//     编辑器拿它兜底；真正生效的是文件本体。
//
// ── 三条实测踩过的坑（都写在这，别再踩）──────────────────────────────
//   ① **唯一名**：七牛云按**文件名**存对象，PicGo 默认「不重命名」
//      → 同名文件跨期**互相覆盖**（img/img-01.jpg 会被下一期顶掉）。
//      → 上传前按内容哈希改名：<前缀>-<sha1前10>-<序号><ext>
//        （同一张图重复上传得到同一个 URL = 幂等；不同图绝不撞）。
//   ② **一次只传一张**：一次传 16 张，PicGo server 不返回（实测挂到 120s 超时）。
//   ③ **https**：PicGo 的 qiniu 配置里 url 写的是 http:// → 返回 http 链接；
//      图床域名本身支持 https（实测 200 / image/jpeg）→ 这里统一升级成 https。
//
// ── 用法 ──────────────────────────────────────────────────────────────
//   const { uploadImages } = await import('./picgo-upload.mjs');
//   const res = await uploadImages([{ path: 'C:/.../img-01.jpg' }], { prefix: 'op-bili' });
//   // → [{ path, name, url, https }]
//
// ⚠ 本文件在 **ego lite 的 node 运行时**里跑：那里**不继承环境变量**，
//   所以端口/路径都是常量 + 函数参数覆盖，不读 process.env。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { defaultUserDataDir } from './config.mjs';

export const PICGO_HOST = '127.0.0.1';
export const PICGO_PORT = 36677;
const TIMEOUT_MS = 45000;
const STARTUP_TIMEOUT_MS = 30000;
/** PicGo 桌面版默认安装路径（与 content 的 picgo-upload skill 同一套） */
export const PICGO_EXE = 'C:\\Program Files\\PicGo\\PicGo.exe';
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_DIR = path.resolve(LIB_DIR, '..');
export const PICGO_CACHE_FILE = path.join(defaultUserDataDir(), 'picgo-cache.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpRequest(opts, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(opts, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => resolve({ status: res.statusCode, raw }));
    });
    req.on('timeout', () => req.destroy(new Error('连接超时（' + opts.timeout + 'ms）')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** PicGo server 是否在监听（任何 HTTP 响应都算在） */
export function picgoAlive({ host = PICGO_HOST, port = PICGO_PORT, timeout = 1500 } = {}) {
  return httpRequest({ host, port, path: '/', method: 'GET', timeout }, null)
    .then(() => true)
    .catch(() => false);
}

/** 唤起 PicGo 桌面版并等它就绪（没运行时的自愈） */
export async function ensurePicgo({ host = PICGO_HOST, port = PICGO_PORT, exe = PICGO_EXE, log } = {}) {
  if (await picgoAlive({ host, port })) return { ok: true, via: 'already-running' };
  if (!fs.existsSync(exe)) {
    return { ok: false, why: 'PicGo 没运行，且找不到可执行文件：' + exe + '\n  → 请打开 PicGo 并在设置里开启 Server（端口 ' + port + '）' };
  }
  if (log) log('PicGo server 没响应 → 唤起 PicGo 桌面版…');
  try {
    const { spawn } = await import('node:child_process');
    spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  } catch (e) {
    return { ok: false, why: '唤起 PicGo 失败：' + (e && e.message ? e.message : e) };
  }
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_TIMEOUT_MS) {
    await sleep(1000);
    if (await picgoAlive({ host, port })) return { ok: true, via: 'launched' };
  }
  return { ok: false, why: '等了 ' + Math.round(STARTUP_TIMEOUT_MS / 1000) + 's PicGo server 仍未就绪' };
}

/** 单张上传 → 返回 PicGo 给的 URL（一次只传一张，见头注②） */
export async function uploadOne(absPath, { host = PICGO_HOST, port = PICGO_PORT, timeout = TIMEOUT_MS } = {}) {
  const body = JSON.stringify({ list: [absPath.replace(/\\/g, '/')] });
  const res = await httpRequest(
    { host, port, path: '/upload', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout },
    body
  );
  let data;
  try {
    data = JSON.parse(res.raw);
  } catch {
    throw new Error('PicGo 返回非 JSON（HTTP ' + res.status + '）：' + String(res.raw).slice(0, 200));
  }
  if (res.status !== 200 || !data.success) {
    throw new Error('PicGo 上传失败：' + String(res.raw).slice(0, 200));
  }
  const url = (data.result || [])[0];
  if (!url) throw new Error('PicGo 没返回 URL：' + String(res.raw).slice(0, 200));
  return String(url);
}

/** http → https（图床域名本身支持 https，见头注③） */
export function toHttps(url) {
  return String(url || '').replace(/^http:\/\//i, 'https://');
}

function readPicgoCache(cacheFile) {
  if (!cacheFile) return {};
  try {
    if (!fs.existsSync(cacheFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writePicgoCache(cacheFile, cache) {
  if (!cacheFile) return;
  try {
    const dir = path.dirname(cacheFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tmp, cacheFile);
    } catch {
      fs.copyFileSync(tmp, cacheFile);
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    /* cache write failure must not break uploads */
  }
}

/**
 * 并发上传图片到 PicGo（带 SHA-1 内容寻址磁盘缓存，严格保持输入顺序）。
 *
 * @param {Array<string|{path:string, name?:string}>} files
 * @param {object} o
 * @param {number} [o.concurrency=3]
 * @param {string} [o.prefix='op']
 * @param {string} [o.cacheFile]
 * @param {Function} [o.log]
 * @param {Function} [o.onProgress]
 * @param {boolean} [o.requireServer=false]
 */
export async function uploadMany(
  files,
  {
    concurrency = 3,
    prefix = 'op',
    host = PICGO_HOST,
    port = PICGO_PORT,
    log,
    onProgress,
    requireServer = false,
    cacheFile = PICGO_CACHE_FILE,
  } = {}
) {
  const list = (files || [])
    .filter(Boolean)
    .map((f) => (typeof f === 'string' ? { path: f } : f));
  if (!list.length) return [];

  const cache = readPicgoCache(cacheFile);
  const prepared = list.map((f, idx) => {
    const absPath = path.resolve(f.path);
    const buf = fs.readFileSync(absPath);
    const fullHash = crypto.createHash('sha1').update(buf).digest('hex');
    const hash10 = fullHash.slice(0, 10);
    const ext = path.extname(absPath) || '.jpg';
    const name = f.name || prefix + '-' + hash10 + '-' + String(idx + 1).padStart(2, '0') + ext;
    const hit = cache[fullHash];
    return { idx, absPath, buf, fullHash, name, hit };
  });

  const misses = prepared.filter((p) => !p.hit || !p.hit.https);
  if (misses.length) {
    const alive = await picgoAlive({ host, port });
    if (!alive) {
      const st = await ensurePicgo({ host, port, log });
      if (!st.ok) {
        if (requireServer) throw new Error('[picgo] ' + st.why);
        if (log) log('⚠ 图床不可用（' + st.why + '）→ 图片改用自身 data URL 当 src（文件本体仍然生效）');
        return [];
      }
    }
  }

  const out = new Array(prepared.length);
  let done = 0;

  for (const p of prepared) {
    if (p.hit && p.hit.https) {
      const item = {
        path: p.absPath,
        name: p.hit.name || p.name,
        url: p.hit.url || p.hit.https,
        https: toHttps(p.hit.https),
        bytes: p.buf.length,
        cached: true,
      };
      out[p.idx] = item;
      done++;
      if (onProgress) onProgress(done, prepared.length, item);
      if (log) log('图床命中缓存 ' + done + '/' + prepared.length + '：' + item.name + ' → ' + item.https);
    }
  }

  if (misses.length) {
    const stageDir = path.join(os.tmpdir(), 'op-picgo-stage-' + process.pid + '-' + Date.now());
    fs.mkdirSync(stageDir, { recursive: true });
    let cursor = 0;
    const limit = Math.max(1, Math.min(misses.length, Number(concurrency) || 3));

    const worker = async () => {
      while (cursor < misses.length) {
        const p = misses[cursor++];
        let staged = p.absPath;
        try {
          staged = path.join(stageDir, p.name);
          fs.copyFileSync(p.absPath, staged);
        } catch (e) {
          if (log) log('⚠ 暂存唯一名失败（' + (e && e.message ? e.message : e) + '）→ 用原名上传（会有覆盖风险）');
          staged = p.absPath;
        }
        let url = null;
        let lastErr = '';
        for (let a = 1; a <= 3 && !url; a++) {
          try {
            url = await uploadOne(staged, { host, port });
          } catch (e) {
            lastErr = e && e.message ? e.message : String(e);
            await sleep(1500);
          }
        }
        if (!url) throw new Error('[picgo] 上传失败（' + p.name + '）：' + lastErr);
        const https = toHttps(url);
        const item = { path: p.absPath, name: p.name, url, https, bytes: p.buf.length, cached: false };
        out[p.idx] = item;
        cache[p.fullHash] = { url, https, name: p.name, at: new Date().toISOString() };
        done++;
        if (onProgress) onProgress(done, prepared.length, item);
        if (log) log('图床上传 ' + done + '/' + prepared.length + '：' + item.name + ' → ' + item.https);
      }
    };

    try {
      await Promise.all(Array.from({ length: limit }, () => worker()));
    } finally {
      writePicgoCache(cacheFile, cache);
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }

  return out;
}

/**
 * 批量上传：按**唯一名**上传，返回 [{ path, name, url, https }]。
 *
 * @param {Array<{path:string, name?:string}>} files
 * @param {object} o
 * @param {string} o.prefix  文件名前缀（区分来源，避免跨线同名）
 * @param {Function} o.log
 * @param {Function} o.onProgress (done, total, item)
 */
export async function uploadImages(files, opts = {}) {
  return uploadMany(files, { ...opts, concurrency: opts.concurrency ?? 1 });
}
