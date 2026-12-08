#!/usr/bin/env node
// bin/doctor.cjs — 环境体检（支持 --no-launch 与 --json，语义化退出码）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const cfg = require('../lib/config.cjs');
const platforms = require('../lib/platforms.cjs');
const driver = require('../lib/driver.cjs');
const egoDirect = require('../lib/ego-direct.cjs');
const channelProbe = require('../lib/channel-probe.cjs');
const { EXIT, nextActionFor } = require('../lib/exit-codes.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NO_LAUNCH = process.argv.includes('--no-launch');
const JSON_MODE = process.argv.includes('--json');

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const ok = (s) => `${C.green}✓${C.reset} ${s}`;
const bad = (s) => `${C.red}✗${C.reset} ${s}`;
const warn = (s) => `${C.yellow}!${C.reset} ${s}`;
const log = (...a) => { if (!JSON_MODE) console.log(...a); };

function chromeCandidates() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      path.join(home, 'Applications', 'Google Chrome.app', 'Contents/MacOS', 'Google Chrome'),
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
}

function detectChrome() {
  for (const p of chromeCandidates()) {
    if (p && fs.existsSync(p)) return p;
  }
  return '';
}

async function cdpInfo(base) {
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 3000);
    const res = await fetch(`${base}/json/version`, { signal: ac.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function launchChrome(chromePath, profileDir, port) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  spawn(chromePath, args, { detached: true, stdio: 'ignore' }).unref();
}

function detectEgoBrowser() {
  try {
    return egoDirect.resolveEgoExe() || '';
  } catch {
    return '';
  }
}

function checkEgoProcessRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ego.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    });
    const out = String(r.stdout || '').trim();
    return Boolean(out && !/INFO:|No tasks/i.test(out) && /^"[^"]+","\d+"/m.test(out));
  } catch {
    return false;
  }
}

function resolveExitCode(problems, needLogin) {
  if (problems.includes('config')) return EXIT.PREFLIGHT;
  if (problems.some((p) => ['cdp', 'chrome', 'ego-browser', 'channel-probe'].includes(p))) {
    return EXIT.CHANNEL;
  }
  if (problems.length > 0) return EXIT.RUNTIME;
  if (needLogin.length > 0) return EXIT.LOGIN;
  return EXIT.OK;
}

async function main() {
  log(`\n${C.bold}publish-kit 环境体检${C.reset}`);
  log('─'.repeat(60));

  const problems = [];
  const tips = [];
  const warnings = [];
  const needLogin = [];
  const platformStates = {};
  let probeResult = null;

  // 0. 配置
  if (!cfg.exists()) {
    problems.push('config');
    if (JSON_MODE) {
      const exitCode = EXIT.PREFLIGHT;
      console.log(
        JSON.stringify({
          ok: false,
          exitCode,
          nextAction: nextActionFor(exitCode),
          problems,
          error: 'config.yaml 不存在',
        })
      );
      process.exit(exitCode);
    }
    console.log(bad('config.yaml 不存在'));
    console.log(`\n  先跑一次初始化：  node bin/init.cjs\n`);
    process.exit(EXIT.PREFLIGHT);
  }

  const conf = cfg.load();
  log(ok(`config.yaml  ${C.dim}${path.relative(process.cwd(), conf.path)}${C.reset}`));
  log(`      内容领域：${cfg.contentDomain() || C.yellow + '(未填)' + C.reset}`);
  const channel = driver.configuredChannel();
  log(
    `      运行通道：${
      channel === 'ego'
        ? `${C.cyan}ego lite（脚本经 lib/ego-direct.cjs 跑在 ego-browser 运行时）${C.reset}`
        : 'playwright + CDP Chrome'
    }`
  );

  // 1. Node
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    log(bad(`Node ${process.versions.node} 过低，需 >= 18`));
    problems.push('node');
  } else {
    log(ok(`Node ${process.versions.node}`));
  }

  // ── ego 通道 ──
  if (channel === 'ego') {
    const ego = detectEgoBrowser();
    if (ego) {
      log(ok(`ego-browser 已找到 ${C.dim}${ego}${C.reset}`));
      tips.push('ego lite 自动升级后如报 "Failed to connect to ego_cli"，请重启 ego lite 再试');
    } else {
      log(bad('未找到 ego-browser —— ego lite 需要先安装并完成 onboarding（https://lite.ego.app/）'));
      problems.push('ego-browser');
    }
    const prefix = driver.spacePrefix();
    log(ok(`TaskSpace 空间前缀 ${C.dim}${prefix}${C.reset}`));
    const egoRunning = checkEgoProcessRunning();
    if (!egoRunning) {
      warnings.push('ego lite 窗口进程未检测到运行中');
    }

    if (ego && !NO_LAUNCH) {
      log(`\n${C.bold}实时通道探针${C.reset} ${C.dim}(channel-probe)${C.reset}`);
      probeResult = await channelProbe.probe({ channel: 'ego' });
      if (probeResult.ok) {
        log(ok(`${probeResult.line}`));
        if (probeResult.verdict === 'DEGRADED') {
          warnings.push(`截图通道异常（${probeResult.shot}），DOM 填单仍可用`);
        }
      } else {
        log(bad(`${probeResult.line}`));
        problems.push('channel-probe');
      }
    }

    // 检查公众号凭证
    if (cfg.enabled('wechat')) {
      const id = cfg.hint('wechat', 'app_id');
      const sec = cfg.hint('wechat', 'app_secret');
      if (id && sec) log(ok('公众号  凭证已填'));
      else {
        log(warn('公众号  AppID/AppSecret 未填'));
        warnings.push('公众号 AppID/AppSecret 未填');
      }
    }

    const exitCode = resolveExitCode(problems, needLogin);
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: exitCode === EXIT.OK,
          exitCode,
          nextAction: nextActionFor(exitCode),
          channel,
          node: process.versions.node,
          egoBrowser: ego,
          egoRunning,
          probe: probeResult,
          problems,
          needLogin,
          warnings,
          tips,
        })
      );
      process.exit(exitCode);
    }

    log(`\n${C.dim}ego 通道的登录态在 ego lite 自己的 profile 里 —— 在 ego lite 窗口里登录即可。${C.reset}`);
    log('\n' + '─'.repeat(60));
    if (!problems.length) log(`${C.green}${C.bold}环境就绪。${C.reset}`);
    else log(`${C.red}${C.bold}有 ${problems.length} 项待处理：${problems.join(', ')}${C.reset}`);
    if (tips.length) {
      log(`\n${C.bold}提示${C.reset}`);
      tips.forEach((t) => log(`  · ${t}`));
    }
    log('');
    process.exit(exitCode);
  }

  // ── playwright 通道 ──
  let chromium = null;
  try {
    chromium = require('patchright').chromium;
    log(ok('patchright 已安装'));
  } catch {
    log(bad('patchright 未安装 — 跑 npm install'));
    problems.push('deps');
  }

  let chrome = cfg.chromePath();
  if (!chrome) {
    chrome = detectChrome();
    if (chrome) {
      log(ok(`Chrome 已探测到 ${C.dim}${chrome}${C.reset}`));
      tips.push(`把探测结果固化进 config.yaml（runtime.chrome_path: "${chrome}"）可省去每次探测`);
    } else {
      log(bad('找不到 Chrome'));
      problems.push('chrome');
      tips.push('在 config.yaml 里设 runtime.chrome_path 为 Chrome 可执行文件的完整路径');
    }
  } else {
    const exists = fs.existsSync(chrome);
    log(exists ? ok(`Chrome ${C.dim}${chrome}${C.reset}`) : bad(`config 里的 Chrome 路径不存在：${chrome}`));
    if (!exists) problems.push('chrome');
  }

  const profile = cfg.profileDir();
  const profileOk = fs.existsSync(profile);
  log(
    profileOk
      ? ok(`profile 目录 ${C.dim}${profile}${C.reset}`)
      : warn(`profile 目录还不存在（首次运行会自动创建）：${profile}`)
  );

  const cdp = cfg.cdpUrl();
  const port = (cdp.match(/:(\d+)/) || [])[1];
  let info = await cdpInfo(cdp);
  if (!info && chrome && !problems.includes('chrome') && !NO_LAUNCH) {
    log(warn('CDP 未在线，正在拉起浏览器…（可见窗口）'));
    try {
      launchChrome(chrome, profile, port);
      for (let i = 0; i < 12; i++) {
        await sleep(1000);
        info = await cdpInfo(cdp);
        if (info) break;
      }
    } catch {
      tips.push(`手动拉起浏览器：${chrome} --user-data-dir="${profile}" --remote-debugging-port=${port}`);
    }
  }
  if (info) {
    log(ok(`CDP 在线 ${C.dim}${cdp} · ${info.Browser || '?'}${C.reset}`));
  } else {
    log(bad(`CDP 不通：${cdp}`));
    problems.push('cdp');
    tips.push(
      process.platform === 'win32'
        ? '如果报端口被占用/拒绝访问，先查系统保留段：netsh interface ipv4 show excludedportrange protocol=tcp，然后改 config.yaml 的 cdp_url 端口'
        : '手动拉起浏览器并加 --remote-debugging-port'
    );
  }

  if (info && chromium && !NO_LAUNCH) {
    log(`\n${C.bold}实时通道探针${C.reset} ${C.dim}(channel-probe)${C.reset}`);
    probeResult = await channelProbe.probe({ channel: 'playwright' });
    if (probeResult.ok) {
      log(ok(probeResult.line));
    } else {
      log(bad(probeResult.line));
      problems.push('channel-probe');
    }

    log(`\n${C.bold}平台登录态${C.reset} ${C.dim}（逐个打开一次判定，不做任何写操作）${C.reset}`);
    const want = cfg.enabledList().filter((k) => platforms.get(k));
    try {
      const browser = await chromium.connectOverCDP(cdp, { timeout: 15000 });
      const ctx = browser.contexts()[0];
      for (const key of want) {
        const p = platforms.get(key);
        if (p.automation === 'manual') {
          platformStates[key] = 'manual';
          continue;
        }
        if (p.api) {
          const id = cfg.hint('wechat', 'app_id');
          const sec = cfg.hint('wechat', 'app_secret');
          if (id && sec) {
            log(ok(`${p.label}  凭证已填`));
            platformStates[key] = 'configured';
          } else {
            log(warn(`${p.label}  AppID/AppSecret 未填`));
            warnings.push(`${p.label} AppID/AppSecret 未填`);
            platformStates[key] = 'missing_credentials';
          }
          continue;
        }
        if (typeof p.detect !== 'function') continue;
        const tab = await ctx.newPage();
        let logged = false;
        try {
          await tab.goto(p.url, { timeout: 25000, waitUntil: 'domcontentloaded' }).catch(() => {});
          await sleep(1500);
          logged = await p.detect(tab);
        } catch {
          logged = false;
        }
        platformStates[key] = logged ? 'logged_in' : 'login_required';
        if (logged) log(ok(p.label));
        else {
          log(bad(`${p.label}  未登录`));
          needLogin.push(key);
        }
        await tab.close().catch(() => {});
        await sleep(500);
      }
      if (needLogin.length) {
        log('\n  登录命令：  node bin/login.cjs <平台名>');
        log('  登录完再跑一次 doctor 复核。');
      }
    } catch (e) {
      warnings.push(`登录态检查跳过：${e.message}`);
      log(warn(`登录态检查跳过：${e.message}`));
    }
  } else {
    const off = cfg.enabledList().filter((k) => platforms.get(k));
    if (off.length) {
      log(`\n${C.dim}平台登录态未检查。以下平台已启用：${off.map((k) => platforms.get(k).label).join('、')}${C.reset}`);
    }
  }

  const exitCode = resolveExitCode(problems, needLogin);
  if (JSON_MODE) {
    console.log(
      JSON.stringify({
        ok: exitCode === EXIT.OK,
        exitCode,
        nextAction: nextActionFor(exitCode),
        channel,
        node: process.versions.node,
        chrome,
        cdpUrl: cdp,
        cdpOnline: Boolean(info),
        probe: probeResult,
        platforms: platformStates,
        needLogin,
        problems,
        warnings,
        tips,
      })
    );
    process.exit(exitCode);
  }

  log('\n' + '─'.repeat(60));
  if (!problems.length && !needLogin.length) {
    log(`${C.green}${C.bold}环境就绪。${C.reset}`);
  } else if (problems.length) {
    log(`${C.red}${C.bold}有 ${problems.length} 项待处理：${problems.join(', ')}${C.reset}`);
  } else {
    log(`${C.yellow}${C.bold}有 ${needLogin.length} 个平台未登录：${needLogin.join(', ')}${C.reset}`);
  }
  if (tips.length) {
    log(`\n${C.bold}提示${C.reset}`);
    tips.forEach((t) => log(`  · ${t}`));
  }
  log('');
  process.exit(exitCode);
}

main().catch((e) => {
  if (JSON_MODE) {
    console.log(
      JSON.stringify({
        ok: false,
        exitCode: EXIT.RUNTIME,
        nextAction: nextActionFor(EXIT.RUNTIME),
        error: e.message,
      })
    );
  } else {
    console.error('\n体检失败：', e.message);
  }
  process.exit(EXIT.RUNTIME);
});
