// Private child process. Only the originating CLI can submit work, over the inherited IPC pipe.
// After disconnect, Playwright's pipe owner follows the window lifetime. No listener or reconnect.
import { Worker } from 'node:worker_threads';
import { createChromePages } from './chrome-pages.mjs';
import { resolveChromeProfile } from './chrome-browser.mjs';

export function launchOptions(dir) {
  return {
    channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true,
    handleSIGINT: false, handleSIGHUP: false, handleSIGTERM: false,
    timeout: 25000, ignoreDefaultArgs: true,
    args: ['--user-data-dir=' + dir, '--remote-debugging-pipe', '--no-first-run',
      '--no-default-browser-check', 'about:blank'],
  };
}

export async function launchChrome(profile) {
  const dir = resolveChromeProfile(profile);
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    throw new Error('CHROME_DEPENDENCY_MISSING: 请在 publish-kit 安装 playwright-core 1.x');
  }
  try {
    const context = await chromium.launchPersistentContext(dir, launchOptions(dir));
    context.setDefaultTimeout(15000);
    return context;
  } catch (err) {
    if (/executable.*(doesn.t exist|not found)|distribution .*not found|is not installed/i.test(err.message)) {
      throw new Error('CHROME_NOT_FOUND: 请安装正式版 Google Chrome');
    }
    // Never forward launch logs (arguments, profile path, page data) or touch singleton locks.
    throw new Error('CHROME_PROFILE_BUSY_OR_LAUNCH_FAILED: 请保存工作并手动关闭使用该专属目录的全部 Chrome 窗口，再由工具重新打开。若仍失败，请检查 Chrome 安装及目录权限。');
  }
}

function safeError(err, op) {
  if (/^CHROME_[A-Z_]+(?:: [a-zA-Z0-9_:,.-]+)?$/.test(err.message)) return err.message;
  if (err.name === 'TimeoutError') return 'CHROME_TIMEOUT: ' + op;
  if (/closed|disconnected/i.test(err.message)) return 'CHROME_DISCONNECTED: ' + op;
  return 'CHROME_OPERATION_FAILED: ' + op;
}

export async function runChromeSlot(context, request, signal) {
  const pages = createChromePages(context);
  const worker = new Worker(new URL('./chrome-worker.mjs', import.meta.url), {
    workerData: request, execArgv: [], stdout: true, stderr: true,
  });
  // Canonical logs and receipts come from the existing driver, not console or browser wire logs.
  worker.stdout.resume();
  worker.stderr.resume();
  let settled = false;
  const result = await new Promise(resolve => {
    const finish = result => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = () => finish({ code: 1, timedOut: true, out: 'CHROME_TIMEOUT' });
    signal.addEventListener('abort', abort, { once: true });
    worker.on('error', () => finish({ code: 1, out: 'CHROME_DRIVER_ERROR' }));
    worker.on('exit', () => finish({ code: 1, out: 'CHROME_DRIVER_EXIT' }));
    worker.on('message', async message => {
      if (settled) return;
      if (message.done) return finish({ code: message.code, out: '' });
      const { seq, request: call } = message;
      try {
        const value = await pages.call(call);
        if (!settled) worker.postMessage({ seq, value });
      } catch (err) {
        if (!settled) worker.postMessage({ seq, error: safeError(err, call.op) });
      }
    });
    if (signal.aborted) abort();
  });
  await worker.terminate();
  try {
    if (result.code === 0 && !result.timedOut && pages.wasHandedOff()) {
      await pages.release({ close: false });
      return { ...result, handedOff: true };
    }
    await pages.release({ close: true });
    return { ...result, handedOff: false };
  } catch (err) {
    await pages.closeAll().catch(() => {});
    return { ...result, code: 1, handedOff: false, out: safeError(err, 'handoff') };
  }
}

export function createChromeHostSession({ launch = launchChrome, runSlot = runChromeSlot } = {}) {
  let context = null;
  let active = null;
  let profile = null;
  let hasHandedOffPages = false;
  let currentRun = null;
  let shuttingDown = false;
  let shutdownPromise = null;

  async function closeContextIfUnused({ force = false } = {}) {
    if (!context) return false;
    if (!force && hasHandedOffPages) return false;
    const ctx = context;
    context = null;
    if (typeof ctx.close === 'function') {
      await ctx.close().catch(() => {});
    }
    return true;
  }

  async function runRequest(request) {
    if (shuttingDown || active || (profile && profile !== request.profile)) return null;
    profile = request.profile;
    active = new AbortController();
    const timer = setTimeout(() => active?.abort(), request.timeoutMs);
    let result;
    const exec = (async () => {
      try {
        context ||= await launch(profile);
        result = active.signal.aborted
          ? { code: 1, timedOut: true, handedOff: false, out: 'CHROME_TIMEOUT' }
          : await runSlot(context, request, active.signal);
        if (result && !result.error && result.code === 0 && !result.timedOut && result.handedOff === true) {
          hasHandedOffPages = true;
        }
      } catch (err) {
        result = { error: /^CHROME_/.test(err.message) ? err.message : 'CHROME_HOST_ERROR' };
      } finally {
        clearTimeout(timer);
        active = null;
        if (shuttingDown) {
          await closeContextIfUnused();
        }
      }
      return result;
    })();
    currentRun = exec;
    try {
      return await exec;
    } finally {
      if (currentRun === exec) currentRun = null;
    }
  }

  async function shutdown({ force = false } = {}) {
    shuttingDown = true;
    if (shutdownPromise && !force) return shutdownPromise;
    shutdownPromise = (async () => {
      active?.abort();
      if (currentRun) await currentRun.catch(() => {});
      const closed = await closeContextIfUnused({ force });
      return { closed, hasHandedOffPages };
    })();
    return shutdownPromise;
  }

  return {
    runRequest,
    shutdown,
    hasHandedOffPages: () => hasHandedOffPages,
    hasContext: () => Boolean(context),
  };
}

function serve() {
  const session = createChromeHostSession();
  const finishShutdown = async () => {
    const { closed, hasHandedOffPages } = await session.shutdown();
    if (process.connected) {
      try { process.send({ shutdown: true, closed, hasHandedOffPages }); } catch {}
      process.disconnect();
    }
    if (!hasHandedOffPages) process.exit(0);
  };
  process.once('disconnect', () => {
    session.shutdown().finally(() => {
      if (!session.hasHandedOffPages()) process.exit(0);
    });
  });
  process.on('message', async request => {
    if (request && request.type === 'shutdown') {
      await finishShutdown();
      return;
    }
    const result = await session.runRequest(request);
    if (result && process.connected) process.send(result);
  });
}

if (process.send && process.argv[2] === '--chrome-ipc') serve();
