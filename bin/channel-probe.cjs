#!/usr/bin/env node
// bin/channel-probe.cjs — 通道探针 CLI（支持 playwright / ego 双通道与 --json）

const driver = require('../lib/driver.cjs');
const channelProbe = require('../lib/channel-probe.cjs');
const { EXIT, nextActionFor } = require('../lib/exit-codes.cjs');

async function main() {
  const args = driver.parseCliOrEgoArgs();
  const jsonMode = Boolean(args.json);

  const res = await channelProbe.probe({
    channel: args.channel && args.channel !== true ? String(args.channel) : undefined,
    space: args.space && args.space !== true ? String(args.space) : undefined,
    url: args.url && args.url !== true ? String(args.url) : undefined,
  });

  const exitCode = res.ok ? EXIT.OK : EXIT.CHANNEL;
  const payload = {
    ...res,
    exitCode,
    nextAction: nextActionFor(exitCode),
  };

  if (jsonMode) {
    console.log(JSON.stringify(payload));
    process.exit(exitCode);
  }

  console.log(res.line);
  if (!res.ok) {
    console.error(
      `\n✗ ${res.channel} 通道不可用（nav=${res.nav} eval=${res.eval}）—— 请先跑 node bin/doctor.cjs 排查。\n`
    );
  } else if (res.verdict === 'DEGRADED') {
    console.warn(`\n⚠ 截图通道异常（${res.shot}），但 nav/eval 正常 —— DOM 填单仍可继续。\n`);
  }
  process.exit(exitCode);
}

main().catch((e) => {
  const args = driver.parseCliOrEgoArgs();
  if (args.json) {
    console.log(
      JSON.stringify({
        ok: false,
        verdict: 'FAIL',
        error: e.message,
        exitCode: EXIT.CHANNEL,
        nextAction: nextActionFor(EXIT.CHANNEL),
      })
    );
  } else {
    console.error(`\n✗ 通道探针失败：${e.message}\n`);
  }
  process.exit(EXIT.CHANNEL);
});
