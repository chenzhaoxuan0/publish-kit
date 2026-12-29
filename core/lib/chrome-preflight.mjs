// Read-only. The adapter owns profile creation and the launch-time singleton check.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { resolveChromeProfile, reviewArgs } from '../../lib/chrome-browser.mjs';

const require = createRequire(import.meta.url);
const failure = (code, hint) => ({ ok: false, browser: 'chrome', code, hint });

function installation() {
  try {
    require.resolve('playwright-core');
  } catch {
    return failure('CHROME_DEPENDENCY_MISSING', '请在工具根目录执行 npm ci --include=optional --ignore-scripts 安装 playwright-core。');
  }
  if (Number(process.versions.node.split('.')[0]) < 20) {
    return failure('CHROME_NODE_VERSION', '本版本锁定的 Chrome 依赖需要 Node.js 20 或更高版本。');
  }
  const env = process.env;
  const candidates = process.platform === 'win32'
    ? [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432]
        .filter((base) => base && path.isAbsolute(base))
        .map((base) => path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['/opt/google/chrome/chrome'];
  if (!candidates.some((exe) => {
    try {
      fs.accessSync(exe, fs.constants.X_OK);
      return fs.statSync(exe).isFile();
    } catch { return false; }
  })) return failure('CHROME_NOT_FOUND', '请在标准位置安装正式版 Google Chrome，无需下载 Chromium。');
  return { ok: true, code: 'CHROME_LOCAL_CHECKS_OK', browser: 'chrome',
    hint: '仅检查本地文件，未启动 Chrome、验证登录或验证站点保护。启动时将再次检查目录占用。' };
}

export function inspectChrome({
  chromeProfile = process.env.PUBLISH_KIT_CHROME_PROFILE, mode,
  checkInstallation = installation,
} = {}) {
  // Validate both independent options before probing locks or dependencies.
  const issues = [];
  if (mode !== 'review') {
    issues.push({ field_path: '--mode', rule: 'CHROME_REVIEW_ONLY',
      fix_hint: mode === 'draft'
        ? 'Chrome 网页通道不支持 --mode draft，只支持 --mode review 人工交接。请用 --targets 单选网页目标，改用 --mode review 重新预演。API 草稿目标可单独保留 --mode draft。'
        : 'Chrome 仅支持人工交接，请显式指定 --mode review。' });
  }
  let dir;
  if (!chromeProfile) {
    issues.push({ field_path: '--chrome-profile', rule: 'CHROME_PROFILE_REQUIRED',
      fix_hint: '请用 --chrome-profile 指定用户本地 publish-kit 下 chrome-test-profile 的专用绝对路径。' });
  } else {
    try {
      dir = resolveChromeProfile(chromeProfile);
    } catch {
      issues.push({ field_path: '--chrome-profile', rule: 'CHROME_PROFILE_INVALID',
        fix_hint: '请用 --chrome-profile 指定用户本地 publish-kit 下 chrome-test-profile 的专用绝对路径，禁止日常目录或链接。' });
    }
  }
  if (issues.length) {
    return { ...failure(issues[0].rule, issues.map(i => i.fix_hint).join(' ')), issues };
  }
  const busy = () => failure('CHROME_PROFILE_BUSY', '专属目录可能正被占用。请保存待核内容并正常关闭该专属窗口，勿清锁或强关。');
  try {
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      // lstat also sees Chromium's intentionally dangling singleton links.
      if (fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })) return busy();
    }
    const lock = path.join(dir, 'lockfile');
    const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink()) return busy();
      // Windows can leave an unlocked file behind after a normal shutdown.
      fs.closeSync(fs.openSync(lock, 'r'));
    }
  } catch { return busy(); }
  return checkInstallation();
}

// Use the same driver whitelist and option guard before reservation and in the worker.
export function chromeTaskError({ scriptPath, target, fields, endpoint, mode, args }) {
  try {
    reviewArgs({ scriptPath, mode, args }, target
      ? { target, transport: 'chrome', allowed_endpoint: endpoint, fields } : undefined);
    return null;
  } catch (error) {
    const message = String(error.message);
    if (message.startsWith('CHROME_')) return failure(message.split(':')[0], message);
    return failure('CHROME_REVIEW_ONLY', 'Chrome 仅允许受支持的 review 交接任务。');
  }
}
