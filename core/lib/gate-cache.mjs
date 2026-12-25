// 06_tools/lib/gate-cache.mjs — 上游交付门禁缓存（10 分钟 TTL + maxMtime 校验）
//
// 解决：上游 notify-publish.mjs 跑过一次 check-delivery.cjs 后，operation 侧
// daily-publish.mjs 又再跑一遍昂贵的 Python/合规审计。
// 按 (projectDir, maxMtimeAcrossFiles, fileCount) 缓存通过结果（TTL 10 分钟），
// 并支持显式 gateVerified: true / --gate-verified / OP_GATE_VERIFIED=1 跳过复检。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(LIB_DIR, '..', '..');
export const DEFAULT_CACHE_PATH = path.join(WORKSPACE, '05_ops', '.cache', 'gate-cache.json');
export const DEFAULT_TTL_MS = 10 * 60 * 1000;

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.cache']);

function normProjectKey(projectDir) {
  const abs = path.resolve(String(projectDir || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** 递归扫描项目目录内所有文件，返回 { maxMtimeMs, fileCount } */
export function computeProjectMaxMtime(projectDir) {
  if (!projectDir || !fs.existsSync(projectDir)) {
    return { maxMtimeMs: 0, fileCount: 0 };
  }
  let maxMtimeMs = 0;
  let fileCount = 0;
  const stack = [path.resolve(projectDir)];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of entries) {
      if (IGNORED_DIRS.has(d.name)) continue;
      const full = path.join(cur, d.name);
      if (d.isDirectory()) {
        stack.push(full);
      } else if (d.isFile()) {
        try {
          const st = fs.statSync(full);
          fileCount++;
          if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { maxMtimeMs, fileCount };
}

/** 识别 --gate-verified / gateVerified / OP_GATE_VERIFIED=1 */
export function hasGateVerifiedFlag(args = {}, env = process.env) {
  return Boolean(
    args?.gateVerified ||
      args?.['gate-verified'] ||
      String(env?.OP_GATE_VERIFIED || '').trim() === '1'
  );
}

function readCacheFile(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) {
    return { schema: 1, entries: {} };
  }
  try {
    const doc = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (doc && typeof doc === 'object' && doc.entries && typeof doc.entries === 'object') {
      return doc;
    }
  } catch {
    /* 损坏的缓存视为未命中 */
  }
  return { schema: 1, entries: {} };
}

function writeCacheAtomic(cachePath, doc) {
  const dir = path.dirname(cachePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8');
  fs.renameSync(tmp, cachePath);
}

/** 查询门禁缓存是否命中 */
export function checkGateCache(projectDir, opts = {}) {
  if (opts.gateVerified) {
    return { hit: true, bypass: true, verdict: 'pass', reason: 'gateVerified=true' };
  }
  const cachePath = opts.cachePath || DEFAULT_CACHE_PATH;
  const ttlMs = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const key = normProjectKey(projectDir);
  const doc = readCacheFile(cachePath);
  const entry = doc.entries[key];
  if (!entry || entry.ok !== true) {
    return { hit: false, bypass: false, reason: 'miss' };
  }
  if (now - Number(entry.cachedAt || 0) > ttlMs) {
    return { hit: false, bypass: false, reason: 'expired' };
  }
  const cur = opts.snapshot || computeProjectMaxMtime(projectDir);
  if (cur.maxMtimeMs !== entry.maxMtimeMs || cur.fileCount !== entry.fileCount) {
    return { hit: false, bypass: false, reason: 'mtime-changed', current: cur };
  }
  return {
    hit: true,
    bypass: false,
    verdict: 'pass',
    entry,
    snapshot: cur,
  };
}

/** 写入门禁通过记录（原子写） */
export function recordGatePass(projectDir, opts = {}) {
  const cachePath = opts.cachePath || DEFAULT_CACHE_PATH;
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const snap =
    opts.maxMtimeMs !== undefined && opts.fileCount !== undefined
      ? { maxMtimeMs: Number(opts.maxMtimeMs), fileCount: Number(opts.fileCount) }
      : computeProjectMaxMtime(projectDir);
  const key = normProjectKey(projectDir);
  const doc = readCacheFile(cachePath);
  doc.schema = 1;
  doc.entries[key] = {
    ok: true,
    projectDir: path.resolve(projectDir),
    maxMtimeMs: snap.maxMtimeMs,
    fileCount: snap.fileCount,
    cachedAt: now,
    script: opts.script || '',
    output: String(opts.output || '').slice(0, 2000),
  };
  writeCacheAtomic(cachePath, doc);
  return doc.entries[key];
}

/** 带缓存执行上游 check-delivery.cjs（只缓存通过结论，失败不缓存） */
export function runGateWithCache(opts = {}) {
  const projectDir = path.resolve(String(opts.projectDir || ''));
  const gateScript = opts.gateScript;
  const cachePath = opts.cachePath || DEFAULT_CACHE_PATH;
  const ttlMs = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : DEFAULT_TTL_MS;
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const gateVerified = Boolean(opts.gateVerified);

  if (gateVerified) {
    return { ok: true, status: 0, cached: true, bypass: true, stdout: '', stderr: '' };
  }

  const snap = computeProjectMaxMtime(projectDir);
  const hit = checkGateCache(projectDir, { cachePath, ttlMs, now, snapshot: snap });
  if (hit.hit) {
    return {
      ok: true,
      status: 0,
      cached: true,
      bypass: false,
      stdout: hit.entry?.output || '',
      stderr: '',
      entry: hit.entry,
    };
  }

  if (!gateScript || !fs.existsSync(gateScript)) {
    return { ok: true, status: 0, cached: false, skipped: true, stdout: '', stderr: '' };
  }

  const runner =
    opts.runner ||
    ((script, dir, cwd) =>
      spawnSync(process.execPath, [script, dir], {
        cwd: cwd || path.dirname(path.dirname(script)),
        encoding: 'utf8',
      }));

  const res = runner(gateScript, projectDir, opts.cwd);
  const status = typeof res?.status === 'number' ? res.status : 1;
  const stdout = String(res?.stdout || '');
  const stderr = String(res?.stderr || '');

  if (status === 0) {
    recordGatePass(projectDir, {
      cachePath,
      maxMtimeMs: snap.maxMtimeMs,
      fileCount: snap.fileCount,
      script: gateScript,
      output: `${stdout}${stderr}`.trim(),
      now,
    });
  }

  return {
    ok: status === 0,
    status,
    cached: false,
    bypass: false,
    stdout,
    stderr,
  };
}

/** 清理单个项目或全部门禁缓存 */
export function clearGateCache(opts = {}) {
  const cachePath = opts.cachePath || DEFAULT_CACHE_PATH;
  if (!fs.existsSync(cachePath)) return { cleared: false };
  if (opts.projectDir) {
    const doc = readCacheFile(cachePath);
    const key = normProjectKey(opts.projectDir);
    if (!(key in doc.entries)) return { cleared: false };
    delete doc.entries[key];
    writeCacheAtomic(cachePath, doc);
    return { cleared: true, projectDir: path.resolve(opts.projectDir) };
  }
  fs.unlinkSync(cachePath);
  return { cleared: true, all: true };
}
