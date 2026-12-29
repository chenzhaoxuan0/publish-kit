// One optional, review-only runner per publishAll invocation. No Chrome import on the Ego path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadDriverJob } from './driver-contract.mjs';

export function selectBrowser(value = process.env.PUBLISH_KIT_BROWSER) {
  const name = String(value ?? 'ego-lite').trim().toLowerCase();
  if (name === 'chrome' || name === 'ego-lite') return name;
  throw new Error('BROWSER_INVALID: PUBLISH_KIT_BROWSER 仅支持 ego-lite 或 chrome');
}

export const chromeDrivers = Object.freeze({
  'bilibili.article': 'bilibili-opus', 'bilibili.video': 'bilibili',
  'douyin.article': 'douyin-article', 'douyin.image': 'douyin', 'douyin.video': 'douyin-video',
  'shipinhao.video': 'shipinhao',
  'toutiao.article': 'toutiao-article', 'toutiao.post': 'toutiao-post', 'toutiao.video': 'toutiao-video',
  'weibo.article': 'weibo-article', 'weibo.post': 'weibo', 'weibo.video': 'weibo-video',
  'zhihu.article': 'zhihu-article', 'zhihu.pin': 'zhihu', 'zhihu.video': 'zhihu-video',
  'x.post': 'x-post-browser',
  // Only the planned handoff branch. An API draft job cannot enter this runner.
  'wechat.article': 'wechat-article-browser',
});

export function reviewArgs({ scriptPath, args = {}, mode = 'review' }, job) {
  const platformDir = fileURLToPath(new URL('../platforms/', import.meta.url));
  const driver = Object.entries(chromeDrivers).find(([, name]) =>
    path.resolve(scriptPath) === path.join(platformDir, name + '.mjs'));
  if (!driver || (job && (driver[0] !== job.target || !['ego-lite', 'chrome'].includes(job.transport)))) {
    throw new Error('CHROME_DRIVER_INVALID: 仅接受受支持的浏览器驱动及匹配的任务');
  }
  const forbidden = /^(autopublish|publish|publishprobe|submit|commit|commitat|schedule|scheduleat|publishat|paid|paidswitch|pay|payment|trial|takeover|spaceid|force|allowrepeat)$/i;
  const unsafe = (obj) => Object.entries(obj || {}).some(([key, val]) =>
    forbidden.test(key.replace(/[-_]/g, '')) && val !== false && val != null && val !== '');
  if (mode !== 'review' || (job && job.allowed_endpoint !== 'handoff') ||
      ![undefined, 'review', 'html-paste'].includes(args.mode) || unsafe(args) || unsafe(job?.fields)) {
    throw new Error('CHROME_REVIEW_ONLY: 仅支持 review 人工交接，请移除发布、排期、付费和接管选项');
  }
  return { ...args, autoPublish: false, 'auto-publish': false, handoff: true };
}

// Require an explicit, dedicated per-user directory. No cwd, project config or normal Chrome profile.
export function resolveChromeProfile(profile, base = process.env.LOCALAPPDATA ||
  (process.platform !== 'win32' ? path.join(os.homedir(), '.config') : '')) {
  const invalid = () => new Error('CHROME_PROFILE_INVALID: 请设置 PUBLISH_KIT_CHROME_PROFILE 为用户本地 publish-kit 下的专用 chrome-test-profile 绝对路径，禁止使用日常目录或链接');
  if (!base || !path.isAbsolute(base) || !profile || !path.isAbsolute(profile) ||
      /^[/\\]{2}/.test(profile) || /(^|[\\/])\.\.?([\\/]|$)/.test(profile)) throw invalid();
  const root = path.join(base, 'publish-kit');
  const resolved = path.resolve(profile);
  if (path.relative(root, path.dirname(resolved)) ||
      !/^chrome-(?:[a-z0-9]+-)*profile$/i.test(path.basename(resolved))) throw invalid();
  for (const dir of [root, resolved]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw invalid();
  }
  return resolved;
}

// Chrome and the host never inherit credentials, Node hooks or debugging flags from the CLI.
export function chromeEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(systemroot|windir|comspec|programfiles(?:\(x86\))?|programw6432|userprofile|appdata|localappdata|home|tmp|temp|tmpdir|path|lang|display|wayland_display|xdg_runtime_dir|xdg_config_home|xauthority)$/i.test(key)));
}

export function createChromeRunner({ profile = process.env.PUBLISH_KIT_CHROME_PROFILE, mode = 'review', _fork = fork } = {}) {
  let host, failed, closed = false, closePromise = null;
  let queue = Promise.resolve();
  async function run({ scriptPath, args, timeoutMs = 180000 }) {
    if (closed) throw new Error('CHROME_CLOSED');
    if (failed) throw failed;
    const job = loadDriverJob({ opArgs: args, argv: [] });
    const safeArgs = reviewArgs({ scriptPath, args, mode }, job);
    const dir = resolveChromeProfile(profile);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147480000) throw new Error('CHROME_INVALID_TIMEOUT');
    if (!host) {
      host = _fork(new URL('./chrome-host.mjs', import.meta.url), ['--chrome-ipc'], {
        detached: true, windowsHide: true, execArgv: [], env: chromeEnv(process.env),
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced',
      });
      host.on('error', () => { if (!closed) failed = new Error('CHROME_HOST_ERROR: 无法启动隔离进程'); });
      host.on('disconnect', () => { if (!closed) failed ||= new Error('CHROME_DISCONNECTED: 专属 Chrome 已断开，请检查窗口'); });
    }
    return new Promise((resolve, reject) => {
      function finish(error, result) {
        clearTimeout(timer);
        host.off('message', reply);
        host.off('disconnect', lost);
        host.off('error', lost);
        if (error) {
          failed = error;
          close().finally(() => reject(error));
        } else resolve(result);
      }
      const lost = () => finish(failed || new Error('CHROME_DISCONNECTED'));
      const reply = (result) => {
        if (result && result.shutdown) return;
        finish(result.error ? new Error(result.error) : null, result);
      };
      const timer = setTimeout(() => finish(new Error('CHROME_HOST_TIMEOUT: 请检查专属窗口，勿重复提交')), timeoutMs + 5000);
      host.on('message', reply);
      host.once('disconnect', lost);
      host.once('error', lost);
      try {
        host.send({ profile: dir, scriptPath, args: safeArgs, timeoutMs });
      } catch {
        finish(new Error('CHROME_HOST_ERROR: 无法发送浏览器任务'));
      }
    });
  }
  function close() {
    closed = true;
    if (closePromise) return closePromise;
    const proc = host;
    if (!proc) {
      closePromise = Promise.resolve();
      return closePromise;
    }
    closePromise = new Promise(resolve => {
      let settled = false;
      const finishClose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        proc.off('message', onMsg);
        proc.off('disconnect', finishClose);
        proc.off('exit', finishClose);
        proc.off('error', finishClose);
        if (proc.connected) {
          try { proc.disconnect(); } catch {}
        }
        proc.unref?.();
        resolve();
      };
      const onMsg = (msg) => {
        if (msg && msg.shutdown) finishClose();
      };
      const timer = setTimeout(finishClose, 5000);
      if (typeof timer.unref === 'function') timer.unref();
      if (!proc.connected) {
        finishClose();
        return;
      }
      proc.on('message', onMsg);
      proc.once('disconnect', finishClose);
      proc.once('exit', finishClose);
      proc.once('error', finishClose);
      try {
        proc.send({ type: 'shutdown' });
      } catch {
        finishClose();
      }
    });
    return closePromise;
  }
  return {
    // Serialize foreground keyboard/clipboard use, including a simultaneous API fallback.
    run(opts) {
      const next = queue.then(() => run(opts));
      queue = next.catch(() => {});
      return next;
    },
    close,
  };
}
