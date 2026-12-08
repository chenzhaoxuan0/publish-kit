// lib/ego-direct.cjs — Direct Node runner for ego-browser scripts (zero PowerShell cold start)
//
// Resolves ego-browser.exe directly in Node, injects globalThis.__KIT_ARGS__ via a
// unique temp wrapper .mjs under %TEMP%/ego-pk-runner, enforces a hard watchdog timeout
// with process-tree cleanup, deletes the temp wrapper in finally {}, and GCs stale
// wrappers older than 1 hour.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn, spawnSync } = require('child_process');

let _cachedExe = null;
const STALE_WRAPPER_AGE_MS = 60 * 60 * 1000;

/**
 * Convert an absolute file path into a file:// URL safe for single-quoted `-e` import strings.
 * @param {string} absPath
 * @returns {string}
 */
function toFileUrl(absPath) {
  return pathToFileURL(path.resolve(absPath)).href.replace(/'/g, '%27');
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function expandWinEnv(s) {
  return String(s || '').replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, k) => process.env[k] || m);
}

/**
 * Resolve the ego-browser.exe path:
 *   1. Explicit override (opts.egoExe / process.env.EGO_BROWSER_EXE)
 *   2. PATH via `where.exe ego-browser`
 *   3. User PATH registry entries & %USERPROFILE%\.local\share\ego\active_version_dir\ego-browser.exe
 *   4. Known install directories (`Citro Labs\ego lite\Application\<ver>\ego-browser.exe`, highest version)
 *
 * Results (except explicit overrides) are cached in-process.
 * @param {{ forceRefresh?: boolean }} [opts]
 * @returns {string|null}
 */
function resolveEgoExe({ forceRefresh = false } = {}) {
  const envExe = String(process.env.EGO_BROWSER_EXE || '').trim();
  if (envExe) {
    const resolved = path.resolve(envExe);
    if (!fs.existsSync(resolved)) {
      throw new Error(`EGO_BROWSER_EXE 指向的文件不存在：${resolved}`);
    }
    return resolved;
  }

  if (!forceRefresh && _cachedExe && fs.existsSync(_cachedExe)) {
    return _cachedExe;
  }

  // 1. PATH lookup
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const res = spawnSync(cmd, ['ego-browser'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const hit = lines.find((l) => /ego/i.test(l) && fs.existsSync(l));
      if (hit) {
        _cachedExe = path.resolve(hit);
        return _cachedExe;
      }
    }
  } catch {
    /* ignore PATH lookup failure */
  }

  // 2. User PATH registry / active_version_dir junction
  if (process.platform === 'win32') {
    try {
      const reg = spawnSync('reg', ['query', 'HKCU\\Environment', '/v', 'Path'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2000,
      });
      if (reg.status === 0 && reg.stdout) {
        const m = reg.stdout.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
        if (m) {
          for (const entry of m[1].split(';')) {
            const dir = expandWinEnv(entry).trim();
            if (!dir) continue;
            const hit = path.join(dir, 'ego-browser.exe');
            if (/ego/i.test(hit) && fs.existsSync(hit)) {
              _cachedExe = path.resolve(hit);
              return _cachedExe;
            }
          }
        }
      }
    } catch {
      /* ignore registry query failure */
    }
  }

  const userProfile = process.env.USERPROFILE || os.homedir();
  if (userProfile) {
    const activeHit = path.join(
      userProfile,
      '.local',
      'share',
      'ego',
      'active_version_dir',
      'ego-browser.exe'
    );
    if (fs.existsSync(activeHit)) {
      _cachedExe = path.resolve(activeHit);
      return _cachedExe;
    }
  }

  // 3. Known installation roots (pick highest version directory)
  const bases = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean);
  const roots = [];
  for (const base of bases) {
    for (const rel of [
      path.join('Citro Labs', 'ego lite', 'Application'),
      path.join('Programs', 'Citro Labs', 'ego lite', 'Application'),
    ]) {
      const cand = path.join(base, rel);
      if (fs.existsSync(cand)) roots.push(cand);
    }
  }

  let best = null;
  let bestVer = null;
  for (const root of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || !/^\d+(\.\d+)*$/.test(ent.name)) continue;
      const hit = path.join(root, ent.name, 'ego-browser.exe');
      if (!fs.existsSync(hit)) continue;
      if (!bestVer || compareVersions(ent.name, bestVer) > 0) {
        bestVer = ent.name;
        best = hit;
      }
    }
  }

  if (best) {
    _cachedExe = path.resolve(best);
    return _cachedExe;
  }
  return null;
}

function killTree(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
    } catch {
      /* ignore taskkill spawn error */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* ignore already-exited error */
  }
}

/**
 * Remove stale temporary runner wrappers older than maxAgeMs (default 1 hour).
 */
function gcStaleWrappers(runDir, maxAgeMs = STALE_WRAPPER_AGE_MS) {
  if (!runDir || !fs.existsSync(runDir)) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  try {
    for (const name of fs.readdirSync(runDir)) {
      if (!/^run-.*\.mjs$/i.test(name)) continue;
      const p = path.join(runDir, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.rmSync(p, { force: true });
          removed++;
        }
      } catch {
        /* ignore single file GC failure */
      }
    }
  } catch {
    /* ignore readdir failure */
  }
  return removed;
}

/**
 * Run an ego-browser Node script directly without spawning PowerShell.
 *
 * @param {object} opts
 * @param {string} opts.scriptPath
 * @param {object} [opts.args]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.logFile]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.egoExe]
 * @param {Function} [opts.onOut]
 * @param {Function} [opts._execArgs] Test hook to customize spawn argv from (wrapperPath, wrapperUrl)
 * @returns {Promise<{code:number, timedOut:boolean, aborted:boolean, stdout:string, stderr:string, out:string, ms:number, wrapperPath:string}>}
 */
async function runEgoScript({
  scriptPath,
  args = {},
  timeoutMs = 180000,
  logFile,
  signal,
  egoExe,
  onOut,
  _execArgs,
} = {}) {
  const absScript = path.resolve(String(scriptPath || ''));
  if (!scriptPath || !fs.existsSync(absScript)) {
    throw new Error(`脚本不存在：${absScript}`);
  }
  const exe = egoExe || resolveEgoExe();
  if (!exe) {
    throw new Error(
      '未找到 ego-browser 可执行文件。请先安装 ego lite（https://lite.ego.app/）或设置 EGO_BROWSER_EXE。'
    );
  }

  const runDir = path.join(os.tmpdir(), 'ego-pk-runner');
  fs.mkdirSync(runDir, { recursive: true });
  gcStaleWrappers(runDir);

  const wrapperName = `run-${crypto.randomUUID().slice(0, 12)}.mjs`;
  const wrapperPath = path.join(runDir, wrapperName);

  const argsJson = JSON.stringify(args ?? {});
  const wrapperCode =
    `// Auto-generated by lib/ego-direct.cjs — do not edit.\n` +
    `globalThis.__KIT_ARGS__ = ${argsJson};\n` +
    `await import('${toFileUrl(absScript)}');\n`;
  fs.writeFileSync(wrapperPath, wrapperCode, 'utf8');

  let logStream = null;
  if (logFile) {
    const absLog = path.resolve(logFile);
    fs.mkdirSync(path.dirname(absLog), { recursive: true });
    logStream = fs.createWriteStream(absLog, { flags: 'a', encoding: 'utf8' });
  }

  const wrapperUrl = toFileUrl(wrapperPath);
  const spawnArgs =
    typeof _execArgs === 'function'
      ? _execArgs(wrapperPath, wrapperUrl)
      : ['nodejs', '-e', `await import('${wrapperUrl}')`];

  const t0 = Date.now();
  let timer = null;
  let forceResolveTimer = null;
  let onAbort = null;

  try {
    if (signal && signal.aborted) {
      return {
        code: 130,
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: '',
        out: '',
        ms: 0,
        wrapperPath,
      };
    }

    return await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const child = spawn(exe, spawnArgs, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const finish = (code) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (forceResolveTimer) clearTimeout(forceResolveTimer);
        resolve({
          code: timedOut ? 124 : aborted ? 130 : code ?? 1,
          timedOut,
          aborted,
          stdout,
          stderr,
          out: stdout + (stderr ? (stdout && !stdout.endsWith('\n') ? '\n' : '') + stderr : ''),
          ms: Date.now() - t0,
          wrapperPath,
        });
      };

      const scheduleForceResolve = (exitCode) => {
        if (forceResolveTimer) return;
        forceResolveTimer = setTimeout(() => finish(exitCode), 3000);
        if (forceResolveTimer.unref) forceResolveTimer.unref();
      };

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          const s = chunk.toString('utf8');
          stdout += s;
          if (onOut) onOut(s);
          if (logStream) logStream.write(s);
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const s = chunk.toString('utf8');
          stderr += s;
          if (onOut) onOut(s);
          if (logStream) logStream.write(s);
        });
      }

      child.on('error', (err) => {
        if (settled) return;
        if (timedOut) {
          finish(124);
        } else if (aborted) {
          finish(130);
        } else {
          settled = true;
          if (timer) clearTimeout(timer);
          if (forceResolveTimer) clearTimeout(forceResolveTimer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        finish(code);
      });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killTree(child);
          scheduleForceResolve(124);
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }

      if (signal) {
        onAbort = () => {
          aborted = true;
          killTree(child);
          scheduleForceResolve(130);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (forceResolveTimer) clearTimeout(forceResolveTimer);
    if (signal && onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        /* ignore */
      }
    }
    if (logStream) {
      await new Promise((res) => {
        try {
          logStream.end(res);
        } catch {
          res();
        }
      });
    }
    try {
      fs.rmSync(wrapperPath, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}

module.exports = {
  resolveEgoExe,
  toFileUrl,
  runEgoScript,
  gcStaleWrappers,
  killTree,
  STALE_WRAPPER_AGE_MS,
};
