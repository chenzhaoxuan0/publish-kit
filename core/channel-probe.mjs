// channel-probe.mjs — 填单前的**通道探针**（只探测，不填单、不点击、不提交）
//
// 为什么需要它（2026-10-24 实测事故）：
//   那天 ego lite 自动升级（0.6.0.20 → 0.6.0.22），CLI 却还通过旧 junction 指向
//   0.6.0.20 → 版本错配 → `Page.captureScreenshot` 稳定超时（EGO_CDP_REQUEST_TIMEOUT），
//   同一页的 goto / evaluate / title 全都正常。微博/抖音/知乎三个平台的填单全废，
//   而**光判断「坏的是截图这一条」就花了 30 分钟**。
//
//   → 把这个判断变成一条命令、一行结论：通道可用就填单；不可用就报具体坏在哪一条。
//
// 判据分级（关键）：
//   · nav / eval 失败 → **通道整体不可用** → exit 2（别再往上填单，填了也白填）
//   · 只有 shot 失败  → **截图坏、填单不受影响**（判据全在 DOM，截图只是留档）→ exit 0
//
// 跑法：
//   pwsh -File bin/ego-run.ps1 -Script 06_tools/channel-probe.mjs
//
// 输出（机器可读，供 publish-all 解析）：
//   CHANNEL_PROBE: nav=ok eval=ok shot=ok spaceId=44 ms=1234
//   CHANNEL_PROBE: nav=ok eval=ok shot=FAIL(<原因>) spaceId=44 ms=1200
//   CHANNEL_PROBE: nav=FAIL(<原因>) eval=skip shot=skip spaceId=- ms=20000
//
// 退出码：0 = 通道可用；2 = 通道不可用（只有 nav/eval 失败才给 2）。

import { readArgs, log, warn, openSpace, getPage } from '../lib/runtime.mjs';

const NAV_URL = 'https://example.com';
const NAV_TIMEOUT = 20000;
const SHOT_TIMEOUT = 12000;

let args = {};
try {
  args = readArgs() || {};
} catch {
  args = {}; // 探针不需要参数，注入失败不算错
}
const jsonMode = Boolean(args.json) || process.argv.includes('--json');

const out = { nav: 'skip', eval: 'skip', shot: 'skip', spaceId: '-', ms: 0 };
const t0 = Date.now();
let task = null;

const short = (e) => String((e && e.message) || e || '').replace(/\s+/g, ' ').slice(0, 160);

try {
  const spaceName = args.space || 'op-probe';
  task = await openSpace(spaceName);
  out.spaceId = String(task.spaceId ?? '-');
} catch (e) {
  out.nav = `FAIL(${short(e)})`;
}

if (task) {
  let page = null;
  try {
    page = await getPage(task, 'p1');
  } catch (e) {
    out.nav = `FAIL(${short(e)})`;
  }
  if (page) {
    try {
      await page.goto(NAV_URL, { timeout: NAV_TIMEOUT });
      out.nav = 'ok';
    } catch (e) {
      out.nav = `FAIL(${short(e)})`;
    }
    if (out.nav === 'ok') {
      try {
        const v = await page.evaluate(() => document.title);
        out.eval = v ? 'ok' : 'FAIL(空 title)';
      } catch (e) {
        out.eval = `FAIL(${short(e)})`;
      }
      let shotTimer = null;
      try {
        const shotP = Promise.resolve(page.screenshot());
        shotP.catch(() => {});
        await Promise.race([
          shotP,
          new Promise((_, rej) => {
            shotTimer = setTimeout(() => rej(new Error(`screenshot timeout (${SHOT_TIMEOUT}ms)`)), SHOT_TIMEOUT);
          }),
        ]);
        out.shot = 'ok';
      } catch (e) {
        out.shot = `FAIL(${short(e)})`;
      } finally {
        if (shotTimer) clearTimeout(shotTimer);
      }
    }
  }
}

out.ms = Date.now() - t0;
const usable = out.nav === 'ok' && String(out.eval).startsWith('ok');
const verdict = !usable ? 'FAIL' : String(out.shot).startsWith('ok') ? 'OK' : 'DEGRADED';

// 收尾：关掉探针空间（不留垃圾空间在 ego 里）
if (task) {
  try {
    await task.finish({ keep: [] });
  } catch (e) {
    if (!jsonMode) warn('probe', `探针空间收尾失败（不影响结论）：${short(e)}`);
  }
}

if (jsonMode) {
  console.log(
    JSON.stringify({
      ok: usable,
      nav: out.nav,
      eval: out.eval,
      shot: out.shot,
      ms: out.ms,
      verdict,
    })
  );
  process.exit(usable ? 0 : 2);
}

const line = `CHANNEL_PROBE: nav=${out.nav} eval=${out.eval} shot=${out.shot} spaceId=${out.spaceId} ms=${out.ms}`;
console.log(line);

// 只有 nav/eval 失败才算「通道不可用」；截图坏 → 通道仍可用（判据在 DOM）
if (!usable) {
  console.error(
    `❌ ego lite 通道不可用：nav=${out.nav} eval=${out.eval}\n` +
      `   → 这一轮不要填单（填了也白填）。先修环境：\n` +
      `     1) 跑 \`pwsh -File bin/ego-run.ps1 -Script 06_tools/smoke-test.mjs\` 看完整自检；\n` +
      `     2) 若提示版本错配（CLI 与已装版本不一致），先升级 ego lite 或修 junction；\n` +
      `     3) 若提示登录态失效，让用户手动扫码（agent 不代登录）。`
  );
  process.exit(2);
}
if (!String(out.shot).startsWith('ok')) {
  warn('probe', `截图通道坏（${out.shot}）—— 填单判据全在 DOM，不影响填单，只是没有留档`);
}
process.exit(0);
