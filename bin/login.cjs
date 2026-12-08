#!/usr/bin/env node
// bin/login.cjs — 打开平台登录页（只开页，不代点登录；支持 --json）
const cfg = require('../lib/config.cjs');
const platforms = require('../lib/platforms.cjs');
const driver = require('../lib/driver.cjs');
const { EXIT, nextActionFor } = require('../lib/exit-codes.cjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', cyan: '\x1b[36m',
};

const rawArgv = process.argv.slice(2);
const JSON_MODE = rawArgv.includes('--json');
const argv = rawArgv.filter((a) => a !== '--json');
const log = (...a) => { if (!JSON_MODE) console.log(...a); };
const logErr = (...a) => { if (!JSON_MODE) console.error(...a); };

function usage() {
  log(`\n${C.bold}打开平台登录页${C.reset}\n`);
  log('  用法：node bin/login.cjs [平台...] | --all [--json]\n');
  log('  可用平台（中文名或英文 key 都行）：');
  for (const k of platforms.keys()) {
    const p = platforms.get(k);
    if (p.automation === 'manual') continue;
    const tag = p.api ? `${C.dim}（API 通道，不需登录）${C.reset}` : '';
    const on = cfg.exists() && cfg.enabled(k) ? `${C.green}已启用${C.reset}` : `${C.dim}未启用${C.reset}`;
    log(`    ${p.label.padEnd(6, '　')} ${k.padEnd(11)} ${on} ${tag}`);
  }
  log('');
}

async function main() {
  if (!argv.length || argv[0] === '-h' || argv[0] === '--help') {
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: true,
          exitCode: EXIT.OK,
          nextAction: nextActionFor(EXIT.OK),
          platforms: platforms.keys().filter((k) => platforms.get(k).automation !== 'manual'),
        })
      );
      return;
    }
    usage();
    return;
  }
  if (!cfg.exists()) {
    logErr('\n✗ 找不到 config.yaml。先跑：node bin/init.cjs\n');
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: false,
          exitCode: EXIT.PREFLIGHT,
          nextAction: nextActionFor(EXIT.PREFLIGHT),
          error: '找不到 config.yaml',
        })
      );
    }
    process.exit(EXIT.PREFLIGHT);
  }

  let want;
  if (argv.includes('--all')) {
    want = cfg.enabledList();
  } else {
    want = argv.map(platforms.resolve);
    const bad = argv.filter((a, i) => !want[i]);
    if (bad.length) {
      logErr(`\n✗ 认不出的平台：${bad.join(', ')}\n`);
      usage();
      if (JSON_MODE) {
        console.log(
          JSON.stringify({
            ok: false,
            exitCode: EXIT.USAGE,
            nextAction: nextActionFor(EXIT.USAGE),
            error: `认不出的平台：${bad.join(', ')}`,
          })
        );
      }
      process.exit(EXIT.USAGE);
    }
  }

  const manualTargets = want.filter((k) => platforms.get(k).automation === 'manual');
  const browserTargets = want.filter((k) => !platforms.get(k).api && platforms.get(k).automation !== 'manual');
  const apiTargets = want.filter((k) => platforms.get(k).api);

  for (const k of manualTargets) {
    log(`${C.dim}· ${platforms.get(k).label}：零自动化平台，跳过浏览器登录。${C.reset}`);
  }
  for (const k of apiTargets) {
    const p = platforms.get(k);
    log(`${C.dim}· ${p.label}：走官方 API，不需要浏览器登录。请确认 config.yaml 里 app_id / app_secret 已填。${C.reset}`);
  }

  const channel = driver.configuredChannel();
  if (!browserTargets.length) {
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: true,
          exitCode: EXIT.OK,
          nextAction: nextActionFor(EXIT.OK),
          channel,
          apiTargets,
          manualTargets,
          browserTargets: [],
          opened: [],
        })
      );
    }
    return;
  }

  if (channel === 'ego') {
    log(`\n${C.bold}ego 通道的登录方式${C.reset}`);
    log('  登录态在 ego lite 自己的 profile 里（所有 TaskSpace 共享）。');
    log('  请打开 ego lite 窗口，直接访问以下平台完成登录（本命令不代点任何按钮）：');
    for (const k of browserTargets) {
      log(`    · ${platforms.get(k).label}  ${C.dim}${platforms.get(k).url}${C.reset}`);
    }
    log(`${C.dim}登录完成后重跑：node bin/doctor.cjs 复核${C.reset}\n`);
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: true,
          exitCode: EXIT.OK,
          nextAction: nextActionFor(EXIT.OK),
          channel,
          apiTargets,
          browserTargets: browserTargets.map((k) => ({ platform: k, label: platforms.get(k).label, url: platforms.get(k).url })),
        })
      );
    }
    return;
  }

  let chromium;
  try {
    chromium = require('patchright').chromium;
  } catch {
    logErr('\n✗ patchright 未安装。跑：npm install\n');
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: false,
          exitCode: EXIT.CHANNEL,
          nextAction: nextActionFor(EXIT.CHANNEL),
          error: 'patchright 未安装',
        })
      );
    }
    process.exit(EXIT.CHANNEL);
  }

  const cdp = cfg.cdpUrl();
  log(`\n连接 ${C.cyan}${cdp}${C.reset} …`);
  let browser;
  try {
    browser = await chromium.connectOverCDP(cdp, { timeout: 15000 });
  } catch {
    logErr(`\n✗ 连不上 CDP（${cdp}）。先跑 node bin/doctor.cjs 让它把浏览器拉起来。\n`);
    if (JSON_MODE) {
      console.log(
        JSON.stringify({
          ok: false,
          exitCode: EXIT.CHANNEL,
          nextAction: nextActionFor(EXIT.CHANNEL),
          error: `连不上 CDP（${cdp}）`,
        })
      );
    }
    process.exit(EXIT.CHANNEL);
  }

  const ctx = browser.contexts()[0];
  const opened = [];
  for (const k of browserTargets) {
    const p = platforms.get(k);
    try {
      const tab = await ctx.newPage();
      await tab.goto(p.url, { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(1200);
      const logged = typeof p.detect === 'function' ? await p.detect(tab) : false;
      opened.push({ platform: k, label: p.label, logged, ok: true });
      log(
        logged
          ? `  ✓ ${p.label}  已登录（可以直接发布）`
          : `  → ${p.label}  页面已打开，请在该窗口完成扫码/登录`
      );
    } catch (e) {
      opened.push({ platform: k, label: p.label, logged: false, ok: false, error: e.message });
      log(`  ✗ ${p.label}  打不开：${e.message}`);
    }
  }

  const needLogin = opened.filter((o) => o.ok && !o.logged).map((o) => o.platform);
  const openFailed = opened.filter((o) => !o.ok);
  const exitCode = openFailed.length ? EXIT.CHANNEL : EXIT.OK;

  if (JSON_MODE) {
    console.log(
      JSON.stringify({
        ok: exitCode === EXIT.OK,
        exitCode,
        nextAction: nextActionFor(exitCode),
        channel,
        apiTargets,
        opened,
        needLogin,
      })
    );
    process.exit(exitCode);
  }

  if (needLogin.length) {
    log(`\n${C.bold}请在弹出的浏览器窗口里完成登录。${C.reset}`);
    log(`${C.dim}本命令不会点击任何登录按钮，也读不到你的密码——只开页面。${C.reset}`);
    log(`${C.dim}登录完成后重跑：node bin/doctor.cjs 复核${C.reset}\n`);
  } else if (!openFailed.length) {
    log(`\n${C.green}${C.bold}全部已登录，无需操作。${C.reset}\n`);
  }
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
    console.error('\n失败：', e.message);
  }
  process.exit(EXIT.RUNTIME);
});
