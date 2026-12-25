// 06_tools/lib/ledger-lock.mjs — Cross-process short lock for atomic ledger & reservation writes
//
// Short lock protects ONLY the fast read -> check -> reserve/write critical section (<500ms).
// Never held across uploads, browser operations, or git commits.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LEDGER_ROOT } from '../../lib/ledger-paths.mjs';

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_STALE_MS = 15000;

export function resolveLockRoot({ ledgersDir, ledgerFile } = {}) {
  // ⚠️ 2026-12-21 修（占用文件分叉事故）：
  //   台账文件形如 <LEDGER_ROOT>/<源>/publish.yaml（LEDGER_ROOT = ledger/publish）。
  //   旧代码按 ledgerFile 取 dirname 两次 → <LEDGER_ROOT>（= ledger/publish），
  //   而 submit 链路（publish-engine → reserveSlotsAtomic，**不传 ledgerFile**）走默认分支
  //   → dirname(LEDGER_ROOT)（= ledger）→ **两份 .reservations.json + 两把 .lock**。
  //   后果：op.mjs ledger release|confirm 读的是**另一份**占用文件 → 永远报「无待核占用」
  //   → 失败重试必撞 DUPLICATE_BLOCKED（2026-12-21 实测连撞两轮）。
  //   → 口径统一：跨源的占用与锁一律落在 dirname(LEDGER_ROOT)。
  const canonical = path.dirname(LEDGER_ROOT);
  if (ledgersDir) {
    const abs = path.resolve(ledgersDir);
    if (abs === LEDGER_ROOT || abs.startsWith(LEDGER_ROOT + path.sep)) return canonical;
    return abs;
  }
  if (ledgerFile) {
    const abs = path.resolve(ledgerFile);
    if (abs === LEDGER_ROOT || abs.startsWith(LEDGER_ROOT + path.sep)) return canonical;
    // 自定义/外部根（测试夹具等）→ 保持旧口径
    return path.dirname(path.dirname(abs));
  }
  return canonical;
}

export function defaultLockPath(opts = {}) {
  return path.join(resolveLockRoot(opts), '.lock');
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // EPERM means process exists but owned by another user
    return e && e.code === 'EPERM';
  }
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, Math.max(1, ms));
}

function tryReadLockMeta(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Atomic file write with Windows EPERM/EBUSY micro-backoff.
 */
export function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${base}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    let lastErr = null;
    for (let i = 0; i < 4; i++) {
      try {
        fs.renameSync(tmp, filePath);
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (e && (e.code === 'EPERM' || e.code === 'EBUSY')) {
          sleepSync(12 + i * 15);
          continue;
        }
        throw e;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore cleanup error */
    }
    throw err;
  }
}

/**
 * Acquire cross-process `.lock`, run synchronous `fn(lockCtx)`, and release in `finally`.
 * Throws error with `code = 'LEDGER_LOCK_TIMEOUT'` if wait exceeds `timeoutMs`.
 */
export function withLedgerLock(fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new Error('withLedgerLock requires a function');
  }
  const lockPath = opts.lockPath ? path.resolve(opts.lockPath) : defaultLockPath(opts);
  const timeoutMs = Math.max(50, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const staleMs = Math.max(100, Number(opts.staleMs) || DEFAULT_STALE_MS);
  const runId = String(opts.runId || `${process.pid}-${Date.now()}`);
  const host = os.hostname();

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        const meta = {
          pid: process.pid,
          host,
          run_id: runId,
          acquired_at: new Date().toISOString(),
        };
        fs.writeFileSync(fd, JSON.stringify(meta) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;

      // Check stale lock recovery: ONLY when same host, lock age > staleMs, AND PID is dead
      const meta = tryReadLockMeta(lockPath);
      if (meta && meta.host === host && meta.acquired_at) {
        const ageMs = Date.now() - Date.parse(meta.acquired_at);
        if (Number.isFinite(ageMs) && ageMs > staleMs && !isPidAlive(meta.pid)) {
          try {
            fs.unlinkSync(lockPath);
            const msg = `Recovered stale ledger lock (${lockPath}) from dead pid=${meta.pid} age=${Math.round(ageMs)}ms`;
            if (typeof opts.onRecover === 'function') opts.onRecover(msg, meta);
            else console.warn(`⚠ [ledger-lock] ${msg}`);
            continue;
          } catch {
            /* another process recovered it first */
          }
        }
      }

      if (Date.now() >= deadline) {
        const holder = meta ? `pid=${meta.pid} run_id=${meta.run_id} at=${meta.acquired_at}` : 'unknown';
        const err = new Error(`获取台账短锁超时（>${timeoutMs}ms，${lockPath}，当前持有者：${holder}）`);
        err.code = 'LEDGER_LOCK_TIMEOUT';
        throw err;
      }

      sleepSync(15 + Math.floor(Math.random() * 30));
    }
  }

  try {
    return fn({ lockPath, runId });
  } finally {
    try {
      const cur = tryReadLockMeta(lockPath);
      if (!cur || (cur.pid === process.pid && cur.run_id === runId)) {
        if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
      }
    } catch {
      /* best-effort release */
    }
  }
}
