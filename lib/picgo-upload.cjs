// lib/picgo-upload.cjs — 本机 PicGo 图床上传（返回公开可取的 https 直链）
//
// 特性：
//   1) 配置驱动：从 config.yaml 的 picgo 段读取 host / port / cache_file / exe（均有合理默认）
//   2) SHA-1 内容寻址命名与磁盘缓存：跨期同图幂等、不同图不撞名
//   3) 默认 concurrency = 1（一次只传一张，避免 PicGo Server 并发阻塞）
//   4) http → https 升级

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cfg = require('./config.cjs');

const PICGO_HOST = '127.0.0.1';
const PICGO_PORT = 36677;
const TIMEOUT_MS = 45000;
const STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_CACHE_FILE = './.cache/picgo-cache.json';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 从 config.yaml 读取可选 picgo 配置（缺失 config.yaml 时返回默认） */
function picgoConfig() {
  let raw = {};
  try {
    raw = (cfg.load().raw && cfg.load().raw.picgo) || {};
  } catch (_) {
    raw = {};
  }
  const host = String(raw.host || PICGO_HOST).trim() || PICGO_HOST;
  const port = Number(raw.port) || PICGO_PORT;
  const cacheRel = String(raw.cache_file || DEFAULT_CACHE_FILE).trim() || DEFAULT_CACHE_FILE;
  const expandedCache = cfg.expand(cacheRel);
  const cacheFile = path.isAbsolute(expandedCache)
    ? expandedCache
    : path.join(cfg.ROOT, expandedCache);
  const exe = raw.exe ? cfg.expand(String(raw.exe)) : '';
  return { host, port, cacheFile, exe };
}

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

/** PicGo Server 是否在监听 */
function picgoAlive({ host, port, timeout = 1500 } = {}) {
  const pc = picgoConfig();
  const h = host || pc.host;
  const p = port || pc.port;
  return httpRequest({ host: h, port: p, path: '/', method: 'GET', timeout }, null)
    .then(() => true)
    .catch(() => false);
}

/** 唤起 PicGo（仅在配置了 picgo.exe 且文件存在时尝试）并等它就绪 */
async function ensurePicgo({ host, port, exe, log } = {}) {
  const pc = picgoConfig();
  const h = host || pc.host;
  const p = port || pc.port;
  const bin = exe !== undefined ? exe : pc.exe;

  if (await picgoAlive({ host: h, port: p })) return { ok: true, via: 'already-running' };
  if (!bin || !fs.existsSync(bin)) {
    return {
      ok: false,
      why:
        'PicGo server 未运行（' + h + ':' + p + '）' +
        (bin ? '，且找不到可执行文件：' + bin : '') +
        ' → 请打开 PicGo 并在设置里开启 Server（端口 ' + p + '）',
    };
  }
  if (log) log('PicGo server 没响应 → 唤起 PicGo…');
  try {
    spawn(bin, [], { detached: true, stdio: 'ignore' }).unref();
  } catch (e) {
    return { ok: false, why: '唤起 PicGo 失败：' + (e && e.message ? e.message : e) };
  }
  const t0 = Date.now();
  while (Date.now() - t0 < STARTUP_TIMEOUT_MS) {
    await sleep(1000);
    if (await picgoAlive({ host: h, port: p })) return { ok: true, via: 'launched' };
  }
  return { ok: false, why: '等了 ' + Math.round(STARTUP_TIMEOUT_MS / 1000) + 's PicGo server 仍未就绪' };
}

/** 单张上传 → 返回 PicGo 返回的 URL */
async function uploadOne(absPath, { host, port, timeout = TIMEOUT_MS } = {}) {
  const pc = picgoConfig();
  const h = host || pc.host;
  const p = port || pc.port;
  const body = JSON.stringify({ list: [absPath.replace(/\\/g, '/')] });
  const res = await httpRequest(
    {
      host: h,
      port: p,
      path: '/upload',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout,
    },
    body
  );
  let data;
  try {
    data = JSON.parse(res.raw);
  } catch (_) {
    throw new Error('PicGo 返回非 JSON（HTTP ' + res.status + '）：' + String(res.raw).slice(0, 200));
  }
  if (res.status !== 200 || !data.success) {
    throw new Error('PicGo 上传失败：' + String(res.raw).slice(0, 200));
  }
  const url = (data.result || [])[0];
  if (!url) throw new Error('PicGo 没返回 URL：' + String(res.raw).slice(0, 200));
  return String(url);
}

/** http → https */
function toHttps(url) {
  return String(url || '').replace(/^http:\/\//i, 'https://');
}

function readPicgoCache(cacheFile) {
  if (!cacheFile) return {};
  try {
    if (!fs.existsSync(cacheFile)) return {};
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function writePicgoCache(cacheFile, cache) {
  if (!cacheFile) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    try {
      fs.renameSync(tmp, cacheFile);
    } catch (_) {
      fs.copyFileSync(tmp, cacheFile);
      fs.rmSync(tmp, { force: true });
    }
  } catch (_) {
    /* 缓存写入失败不影响上传主流程 */
  }
}

/**
 * 上传多张图片到 PicGo（带 SHA-1 内容寻址缓存，默认并发=1，保持输入顺序）。
 *
 * @param {Array<string|{path:string, name?:string}>} files
 * @param {object} [o]
 */
async function uploadMany(files, o = {}) {
  const pc = picgoConfig();
  const {
    concurrency = 1,
    prefix = 'pk',
    host = pc.host,
    port = pc.port,
    exe = pc.exe,
    log,
    onProgress,
    requireServer = false,
    cacheFile = pc.cacheFile,
  } = o;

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
      const st = await ensurePicgo({ host, port, exe, log });
      if (!st.ok) {
        if (requireServer) throw new Error('[picgo] ' + st.why);
        if (log) log('⚠ 图床不可用（' + st.why + '）→ 跳过图床上传');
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
    const stageDir = path.join(os.tmpdir(), 'pk-picgo-stage-' + process.pid + '-' + Date.now());
    fs.mkdirSync(stageDir, { recursive: true });
    let cursor = 0;
    const limit = Math.max(1, Math.min(misses.length, Number(concurrency) || 1));

    const worker = async () => {
      while (cursor < misses.length) {
        const p = misses[cursor++];
        let staged = p.absPath;
        try {
          staged = path.join(stageDir, p.name);
          fs.copyFileSync(p.absPath, staged);
        } catch (e) {
          if (log) log('⚠ 暂存唯一名失败（' + (e && e.message ? e.message : e) + '）→ 用原名上传');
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
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  }

  return out;
}

/** 批量上传（按内容哈希唯一命名，默认并发=1） */
async function uploadImages(files, opts = {}) {
  return uploadMany(files, { ...opts, concurrency: opts.concurrency ?? 1 });
}

module.exports = {
  PICGO_HOST,
  PICGO_PORT,
  picgoConfig,
  picgoAlive,
  ensurePicgo,
  uploadOne,
  toHttps,
  uploadMany,
  uploadImages,
};
