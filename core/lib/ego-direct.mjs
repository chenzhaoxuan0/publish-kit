// 06_tools/lib/ego-direct.mjs — Direct Node runner for ego-browser scripts (zero PowerShell)
//
// Eliminates PowerShell cold-start overhead by resolving ego-browser.exe directly in Node,
// injecting globalThis.__OP_ARGS__ via a unique temp wrapper .mjs, enforcing a hard watchdog
// timeout with process-tree cleanup, and always deleting the temp wrapper in finally {}.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { screenshotDir } from '../../lib/config.mjs';

let _cachedExe = null;

/**
 * Convert an absolute file path into a file:// URL safe for single-quoted `-e` import strings.
 * @param {string} absPath
 * @returns {string}
 */
export function toFileUrl(absPath) {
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

/**
 * Resolve the ego-browser.exe path, matching 06_tools/ego-run.ps1 search priority:
 *   1. process.env.EGO_BROWSER_EXE (explicit override)
 *   2. PATH via `where.exe ego-browser`
 *   3. %USERPROFILE%\.local\share\ego\active_version_dir\ego-browser.exe
 *   4. Known install directories (`Citro Labs\ego lite\Application\*\ego-browser.exe`, highest version)
 *
 * Results (except explicit env overrides) are cached in-process.
 * @param {{ forceRefresh?: boolean }} [opts]
 * @returns {string|null}
 */
export function resolveEgoExe({ forceRefresh = false } = {}) {
  const envExe = String(process.env.EGO_BROWSER_EXE || '').trim();
  if (envExe) {
    const resolved = path.resolve(envExe);
    if (!fs.existsSync(resolved)) {
      throw new Error(`EGO_BROWSER_EXE points to missing file: ${resolved}`);
    }
    return resolved;
  }

  if (!forceRefresh && _cachedExe && fs.existsSync(_cachedExe)) {
    return _cachedExe;
  }

  // 1. PATH lookup
  try {
    const res = spawnSync('where.exe', ['ego-browser'], {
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

  // 2. Active version dir junction under %USERPROFILE%\.local\share\ego\active_version_dir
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
 * Run an ego-browser Node script directly without spawning PowerShell.
 *
 * @param {object} opts
 * @param {string} opts.scriptPath
 * @param {object} [opts.args]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.logFile]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.egoExe]
 * @param {Function} [opts._execArgs] Test hook to customize spawn argv from (wrapperPath, wrapperUrl)
 * @returns {Promise<{code:number, timedOut:boolean, aborted:boolean, stdout:string, stderr:string, out:string, ms:number, wrapperPath:string}>}
 */
export async function runEgoScript({
  scriptPath,
  args = {},
  timeoutMs = 180000,
  logFile,
  signal,
  egoExe,
  _execArgs,
} = {}) {
  const absScript = path.resolve(String(scriptPath || ''));
  if (!scriptPath || !fs.existsSync(absScript)) {
    throw new Error(`Script does not exist: ${absScript}`);
  }
  const exe = egoExe || resolveEgoExe();
  if (!exe) {
    throw new Error(
      'ego-browser executable not found. Ensure ego lite is installed or set EGO_BROWSER_EXE.'
    );
  }

  const runDir = path.join(os.tmpdir(), 'ego-op-runner');
  fs.mkdirSync(runDir, { recursive: true });
  const wrapperName = `run-${crypto.randomUUID().slice(0, 12)}.mjs`;
  const wrapperPath = path.join(runDir, wrapperName);

  // R17-D1：EgoLite Node 运行时不继承宿主 process.env，唯一可靠传参通道是 __OP_ARGS__。
  // 仅当宿主环境变量有值（或调用方显式传参）时注入，避免破坏既有精确匹配 __OP_ARGS__ 的单测。
  const runtimeBridge = {};
  if (args?.configPath === undefined && process.env.OP_CONFIG_PATH) {
    runtimeBridge.configPath = process.env.OP_CONFIG_PATH;
  }
  if (args?.stateless === undefined && process.env.OP_STATELESS === '1') {
    runtimeBridge.stateless = true;
  }
  if (args?.configFallback === undefined && process.env.OP_CONFIG_FALLBACK !== undefined) {
    runtimeBridge.configFallback = process.env.OP_CONFIG_FALLBACK;
  }
  if (
    args?.screenshot_dir === undefined &&
    (process.env.OP_SCREENSHOT_DIR ||
      process.env.PUBLISH_KIT_HOME ||
      process.env.OP_STATELESS === '1' ||
      process.env.OP_CONFIG_PATH ||
      args?.stateless === true)
  ) {
    try {
      const sd = screenshotDir({ stateless: typeof args?.stateless === 'boolean' ? args.stateless : undefined });
      if (sd) runtimeBridge.screenshot_dir = sd;
    } catch { /* never block ego launch */ }
  }
  if (args?.publish_kit_home === undefined && process.env.PUBLISH_KIT_HOME) {
    runtimeBridge.publish_kit_home = process.env.PUBLISH_KIT_HOME;
  }
  const mergedArgs = { ...(args ?? {}), ...runtimeBridge };
  const argsJson = JSON.stringify(mergedArgs);
  const wrapperCode =
    `// Auto-generated by ego-direct.mjs — do not edit.\n` +
    `globalThis.__OP_ARGS__ = ${argsJson};\n` +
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
    if (signal?.aborted) {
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
          if (logStream) logStream.write(s);
        });
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const s = chunk.toString('utf8');
          stderr += s;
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

export default { resolveEgoExe, toFileUrl, runEgoScript };
