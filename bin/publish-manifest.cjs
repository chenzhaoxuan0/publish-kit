#!/usr/bin/env node
// bin/publish-manifest.cjs — 清单驱动的发布入口（支持 --resume / --override-quota / --json）
const cfg = require('../lib/config.cjs');
const manifest = require('../lib/manifest.cjs');
const { publishSlots, formatResults } = require('../lib/publish-all.cjs');
const { EXIT, nextActionFor, exitCodeForResults } = require('../lib/exit-codes.cjs');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const jsonMode = Boolean(args.json);
  const file = args._[0];
  const log = (...a) => { if (!jsonMode) console.log(...a); };
  const logErr = (...a) => { if (!jsonMode) console.error(...a); };

  const emitJsonAndExit = (exitCode, payload) => {
    if (jsonMode) {
      console.log(
        JSON.stringify({
          ok: exitCode === EXIT.OK,
          exitCode,
          nextAction: nextActionFor(exitCode),
          ...payload,
        })
      );
    }
    process.exit(exitCode);
  };

  if (!file) {
    logErr(
      `\n用法：node bin/publish-manifest.cjs <清单.yaml> [选项]\n` +
        `  例：node bin/publish-manifest.cjs publish.yaml --variants image\n` +
        `  清单长什么样，见 docs/manifest.example.yaml\n`
    );
    emitJsonAndExit(EXIT.USAGE, { error: '缺少清单文件路径' });
  }
  if (!cfg.exists()) {
    logErr(
      `找不到 config.yaml（${cfg.CONFIG_PATH}）。\n  先跑一次初始化：  node bin/init.cjs\n`
    );
    emitJsonAndExit(EXIT.PREFLIGHT, { error: '找不到 config.yaml' });
  }

  const variants = args.variants && args.variants !== true ? String(args.variants).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const only = args.only && args.only !== true ? String(args.only).split(',').map((s) => s.trim()).filter(Boolean) : null;

  let plan;
  try {
    plan = manifest.buildPlan(file, { variants, only });
  } catch (e) {
    logErr(`\n✗ ${e.message}\n`);
    emitJsonAndExit(EXIT.PREFLIGHT, { error: e.message });
  }

  log(`\n清单：${plan.file}`);
  log(`内容标识：${plan.content.key || '（未填 → 不启用防重复闸门）'}`);
  log(`变体：${Object.keys(plan.variants || {}).join(', ') || '（无）'}`);
  log(`槽位：${plan.slots.length} 个`);
  for (const s of plan.slots) {
    const via = s.via === 'manual' ? '人工（不自动化）' : s.via === 'api' ? 'API' : '浏览器';
    log(`  · ${s.label || s.platform} [${s.variant}/${s.kind}] ${via} —— ${s.commands.length} 步`);
  }

  const manual = plan.slots.filter((s) => s.via === 'manual');
  const runnable = plan.slots.filter((s) => s.via !== 'manual');
  const failedSlots = plan.failedSlots || [];
  const strict = Boolean(args.strict);
  const partial = failedSlots.length > 0 && runnable.length > 0 && !strict;

  if (plan.problems.warn.length) {
    log(`\n⚠ ${plan.problems.warn.length} 条提醒：`);
    for (const w of plan.problems.warn) log(`  ⚠ ${w}`);
  }
  if (plan.problems.fail.length) {
    if (strict || !plan.slots.length) {
      logErr(`\n✗ 体检未通过（${plan.problems.fail.length} 条）—— 已中止，不起浏览器：`);
      for (const f of plan.problems.fail) logErr(`  ✗ ${f}`);
      logErr(`\n  体检不碰浏览器、秒级；不过就不执行 —— 宁可不发，也不发错。\n`);
      emitJsonAndExit(EXIT.PREFLIGHT, {
        file: plan.file,
        contentKey: plan.content.key || '',
        problems: plan.problems,
        failedSlots,
        error: '体检未通过',
      });
    } else {
      log(
        `\n⚠ ${failedSlots.length} 个槽位体检未通过已跳过，其余 ${runnable.length} 个可执行槽位继续（缺失物料可人工在后台补）：`
      );
      for (const f of plan.problems.fail) log(`  ⚠ ${f}`);
    }
  }

  if (manual.length) {
    log(
      `\n⚠ ${manual.length} 个槽位是「人工」通道 —— **不会执行任何自动化**：\n` +
        manual.map((s) => `  · ${s.label || s.platform}：${s.note || '（清单里没写要做什么）'}`).join('\n')
    );
  }
  if (!runnable.length) {
    if (plan.problems.fail.length) {
      logErr(`\n✗ 没有可执行的槽位（${plan.problems.fail.length} 个槽位体检失败）：`);
      for (const f of plan.problems.fail) logErr(`  ✗ ${f}`);
      emitJsonAndExit(EXIT.PREFLIGHT, {
        file: plan.file,
        contentKey: plan.content.key || '',
        problems: plan.problems,
        failedSlots,
        manual: manual.map((m) => ({ platform: m.platform, label: m.label, note: m.note })),
        error: '没有可执行的槽位（体检失败）',
      });
    }
    log('\n没有可执行的槽位。\n');
    emitJsonAndExit(EXIT.OK, {
      file: plan.file,
      contentKey: plan.content.key || '',
      partial,
      failedSlots,
      problems: plan.problems,
      manual: manual.map((m) => ({ platform: m.platform, label: m.label, note: m.note })),
      runnableCount: 0,
      results: [],
    });
  }

  if (args['dry-run']) {
    log(`\n—— dry-run：将依次执行以下命令 ——`);
    for (const s of runnable) {
      log(`\n[${s.label || s.platform}] ${s.variant}/${s.kind}`);
      for (const c of s.commands) {
        log(`   $ node platforms/${c.script} ${c.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
      }
    }
    log('');
    emitJsonAndExit(EXIT.OK, {
      file: plan.file,
      contentKey: plan.content.key || '',
      dryRun: true,
      partial,
      failedSlots,
      problems: plan.problems,
      manual: manual.map((m) => ({ platform: m.platform, label: m.label, note: m.note })),
      plan: runnable.map((s) => ({
        platform: s.platform,
        label: s.label,
        variant: s.variant,
        kind: s.kind,
        via: s.via,
        commands: s.commands,
      })),
    });
  }

  if (args['check-only']) {
    log(`\n✓ 体检通过（${runnable.length} 个可执行槽位）—— check-only，未执行任何命令。\n`);
    emitJsonAndExit(EXIT.OK, {
      file: plan.file,
      contentKey: plan.content.key || '',
      checkOnly: true,
      partial,
      failedSlots,
      problems: plan.problems,
      manual: manual.map((m) => ({ platform: m.platform, label: m.label, note: m.note })),
      runnableCount: runnable.length,
    });
  }

  const concurrency = Math.max(
    1,
    Number(args.concurrency) || Number(process.env.KIT_BROWSER_CONCURRENCY) || 6
  );

  log(
    `\n清单填单：${runnable.length} 个槽位 · 并发上限 ${concurrency}\n` +
      `  ⚠ 只填单不发布，**发布由你本人点击**。\n`
  );

  const contentKey = args['content-key'] && args['content-key'] !== true ? String(args['content-key']) : plan.content.key;

  const result = await publishSlots(runnable, {
    concurrency,
    contentKey,
    allowRepeat: Boolean(args['allow-repeat']),
    resume: Boolean(args.resume),
    strict,
    overrideQuota: Boolean(args['override-quota']),
    skipProbe: Boolean(args['skip-probe']),
    retry: args['no-retry'] ? false : true,
    onEvent: (e) => {
      if (jsonMode) return;
      if (e.type === 'plan') {
        console.log(`  调度顺序（长任务优先）: ${e.order.join(' → ')}`);
        if (e.exclusive && e.exclusive.length) {
          console.log(`  独占槽位（不与别人并发）: ${e.exclusive.join(', ')}`);
        }
      } else if (e.type === 'skipped') {
        console.log(`  ⏭ ${e.platform} 跳过（${e.reason}）`);
      } else if (e.type === 'start') {
        console.log(`  ▶ ${e.label || e.platform} 开始`);
      } else if (e.type === 'step') {
        console.log(`    · ${e.label}`);
      } else if (e.type === 'retry') {
        console.log(`  ↻ ${e.platform} 的「${e.label}」重试一次`);
      } else if (e.type === 'done') {
        console.log(`  ${e.ok ? '✓' : '✗'} ${e.platform} 结束（${(e.ms / 1000).toFixed(1)}s）`);
      }
    },
  });

  if (!jsonMode) console.log(formatResults(result));
  const failed = result.results.filter((r) => !r.ok);
  if (failed.length) {
    log(`⚠ ${failed.length} 个平台失败：${failed.map((f) => f.platform).join(', ')}\n`);
  }
  if (manual.length) {
    log(`⚠ ${manual.length} 个槽位待人工发布：${manual.map((m) => m.label || m.platform).join(', ')}\n`);
  }

  const exitCode = exitCodeForResults(result.results, result.probe);
  if (jsonMode) {
    emitJsonAndExit(exitCode, {
      file: plan.file,
      contentKey,
      partial: partial || (result.resumeSkipped || []).length > 0 || (result.quotaSkipped || []).length > 0,
      failedSlots,
      problems: plan.problems,
      manual: manual.map((m) => ({ platform: m.platform, label: m.label, note: m.note })),
      results: result.results.map((r) => ({
        platform: r.platform,
        label: r.label,
        variant: r.variant,
        kind: r.kind,
        via: r.via,
        ok: r.ok,
        sentUnconfirmed: Boolean(r.sentUnconfirmed),
        degraded: Boolean(r.degraded),
        ms: r.ms,
        code: r.code,
        failedStep: r.failedStep,
        spaceId: r.spaceId || '',
        verdict: r.diagnosis ? r.diagnosis.verdict : r.ok ? 'ok' : 'unknown',
      })),
      resumeSkipped: (result.resumeSkipped || []).map((s) => ({
        platform: s.slot.platform,
        reason: s.reason,
      })),
      quotaSkipped: (result.quotaSkipped || []).map((s) => ({
        platform: s.slot.platform,
        reason: s.reason,
      })),
      quota: result.quota,
      probe: result.probe,
    });
  }
  process.exit(exitCode);
})().catch((e) => {
  const jsonMode = process.argv.includes('--json');
  const exitCode = e.ledgerBlock || e.quotaExceeded ? EXIT.BLOCKED : EXIT.RUNTIME;
  if (jsonMode) {
    console.log(
      JSON.stringify({
        ok: false,
        exitCode,
        nextAction: nextActionFor(exitCode),
        error: e.message,
      })
    );
  } else {
    console.error(`\n✗ ${e.message}\n`);
  }
  process.exit(exitCode);
});
