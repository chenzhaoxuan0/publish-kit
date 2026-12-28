// Offline readiness only. Never return credentials, probe a page or launch a browser.
import fs from 'node:fs';
import { getTargetSpec } from '../core/lib/schema-loader.mjs';
import { resolveEgoExe } from '../core/lib/ego-direct.mjs';
import { resolveXTransport } from '../platforms/x-post.mjs';
import { resolveYoutubeCredentials, validateGoogleClientSecret } from '../platforms/youtube-video.mjs';
import { hint, paths } from '../lib/config.mjs';

function checkBrowserPrerequisites({ browser, chromeProfile }) {
  // A future Chrome adapter must validate its dedicated profile here, and
  // implement the corresponding dispatch path before returning ready.
  if (browser === 'chrome') {
    return { ok: false, code: 'BROWSER_NOT_SUPPORTED', browser, profileRequired: true,
      hint: 'Chrome 独立配置目录适配尚未启用。当前请选择 --browser ego-lite。' };
  }
  if (browser !== 'ego-lite' || chromeProfile) {
    return { ok: false, code: 'INVALID_ARGS', hint: '当前浏览器通道仅支持 --browser ego-lite。' };
  }
  let installed = false;
  try {
    const exe = resolveEgoExe();
    installed = Boolean(exe && fs.statSync(exe).isFile());
  } catch { /* Missing or inaccessible explicit override. */ }
  return installed
    ? { ok: true, code: 'BROWSER_FOUND', browser, hint: '已找到 EgoLite，未检查登录状态，请在专用窗口手动登录。' }
    : { ok: false, code: 'BROWSER_REQUIRED', browser, hint: '请安装 EgoLite 或设置 EGO_BROWSER_EXE 指向 ego-browser 可执行文件。' };
}

function checkApi(target) {
  if (target === 'x.post') {
    return { ok: true, code: 'PREVIEW_ONLY', hint: 'X API review 只构造请求预览，不发送，无需凭据。' };
  }
  let configured = false;
  let hintText = '';
  if (target === 'youtube.video') {
    const creds = resolveYoutubeCredentials();
    configured = creds.mode !== 'missing';
    if (creds.mode === 'refresh_token' && !validateGoogleClientSecret(creds.rawClientSecret).ok) {
      return { ok: false, code: 'invalid_client_secret_format', hint: '请检查 YOUTUBE_CLIENT_SECRET 格式。' };
    }
    hintText = '请配置 YOUTUBE_ACCESS_TOKEN 或 YOUTUBE_CLIENT_ID、YOUTUBE_CLIENT_SECRET、YOUTUBE_REFRESH_TOKEN。';
  } else {
    configured = Boolean((process.env.WECHAT_APP_ID && process.env.WECHAT_APP_SECRET)
      || (fs.existsSync(paths.CONFIG_PATH) && hint('wechat', 'app_id') && hint('wechat', 'app_secret')));
    hintText = '请配置 WECHAT_APP_ID 和 WECHAT_APP_SECRET，并确认公众号 IP 白名单。';
  }
  return configured
    ? { ok: true, code: 'CREDENTIALS_PRESENT', hint: '已配置，未联网验证权限。' }
    : { ok: false, code: 'CREDENTIALS_REQUIRED', hint: hintText };
}

export function inspectTargets({ ids = [], plan, browser = 'ego-lite', chromeProfile }) {
  const checks = [];
  let browserCheck;
  for (const target of plan ? Object.keys(plan.targets || {}) : ids) {
    const slot = plan?.targets?.[target];
    const spec = getTargetSpec(target);
    if (!spec || slot?.status === 'blocked') {
      checks.push({ target, ok: false, code: spec ? 'PLAN_BLOCKED' : 'UNKNOWN_TARGET',
        transport: slot?.transport, hint: slot?.reason || '请执行 schema list 核对目标。' });
      continue;
    }
    if (slot?.status === 'excluded') continue;
    let transport = slot?.transport || spec.default_transport;
    if (!slot && target === 'x.post') transport = resolveXTransport() === 'api' ? 'api' : 'ego-lite';
    if (transport === 'auto-degrade') transport = 'api';
    const result = transport === 'none' ? { ok: true, code: 'MANUAL_ONLY', hint: '仅备料并人工交接。' }
      : transport === 'api' ? checkApi(target)
      : (browserCheck ??= checkBrowserPrerequisites({ browser, chromeProfile }));
    checks.push({ target, transport, ...result,
      ...(!slot && target === 'wechat.article' ? { note: '按默认 API 检查。传入 publish.json 可按正文和网页字段确定通道。' } : {}) });
  }
  if (!ids.length && !plan && browser) checks.push(checkBrowserPrerequisites({ browser, chromeProfile }));
  return checks;
}
