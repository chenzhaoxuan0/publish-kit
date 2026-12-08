#!/usr/bin/env node
// bin/publish-all.cjs — 并行填单入口（支持 --resume / --override-quota / --json）
const path = require('path');
const fs = require('fs');
const cfg = require('../lib/config.cjs');
const { publishAll, formatResults } = require('../lib/publish-all.cjs');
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

  const kind = args.kind === 'video' ? 'video' : args.kind === 'longform' ? 'longform' : 'image';

  const material = {
    video: args.video,
    media: args.media,
    mediaDir: args['media-dir'] || args.media,
    count: args.count ? Number(args.count) : undefined,
    title: args.title,
    bodyFile: args['body-file'],
    cover: args.cover,
    tags: args.tags,
  };

  const need = [];
  if (kind === 'video') {
    if (!material.video) need.push('--video');
    if (!material.bodyFile) need.push('--body-file');
    if (!material.title) need.push('--title');
  } else if (kind === 'longform') {
    if (!material.title) need.push('--title');
    if (!material.bodyFile) need.push('--body-file');
  } else {
    if (!material.media) need.push('--media');
    if (!material.count) need.push('--count');
    if (!material.bodyFile) need.push('--body-file');
  }
  if (need.length) {
    logErr(
      `\n✗ 缺物料参数：${need.join(' ')}\n` +
        `  这些参数是**必填**的 —— 编排器会并发起多个进程连你的浏览器，\n` +
        `  物料不全就别启动（否则会白开 N 个标签页，还可能抢到你已填好的表单页）。\n\n` +
        `  示例：\n` +
        `    node bin/publish-all.cjs --kind image --media ./cards --count 8 \\\n` +
        `         --title "标题" --body-file body.txt\n`
    );
    if (jsonMode) {
      emitJsonAndExit(EXIT.PREFLIGHT, { error: `缺物料参数：${need.join(' ')}`, missing: need });
    }
    process.exit(1);
  }

  if (!cfg.exists()) {
    logErr(
      `找不到 config.yaml（${cfg.CONFIG_PATH}）。\n` +
        `  先跑一次初始化：  node bin/init.cjs`
    );
    emitJsonAndExit(EXIT.PREFLIGHT, { error: '找不到 config.yaml' });
  }

  const platforms = args.platforms
    ? String(args.platforms).split(',').map((s) => s.trim()).filter(Boolean)
    : cfg.enabledList();

  for (const [label, p] of [
    ['--body-file', material.bodyFile],
    ['--media', material.media],
    ['--video', material.video],
  ]) {
    if (p && !fs.existsSync(path.resolve(p))) {
      logErr(`\n✗ ${label} 指向的文件不存在：${p}\n`);
      emitJsonAndExit(EXIT.PREFLIGHT, { error: `${label} 指向的文件不存在：${p}` });
    }
  }

  const concurrency = Math.max(
    1,
    Number(args.concurrency) || Number(process.env.KIT_BROWSER_CONCURRENCY) || 6
  );

  log(
    `\n并行填单：${platforms.length} 个平台 · ${kind} 线 · 并发上限 ${concurrency}\n` +
      `  ⚠ 只填单不发布，**发布由你本人点击**。\n`
  );

  const result = await publishAll({
    platforms,
    kind,
    concurrency,
    material,
    contentKey: args['content-key'] || '',
    allowRepeat: Boolean(args['allow-repeat']),
    resume: Boolean(args.resume),
    strict: Boolean(args.strict),
    overrideQuota: Boolean(args['override-quota']),
    skipProbe: Boolean(args['skip-probe']),
    retry: args['no-retry'] ? false : true,
    onEvent: (e) => {
      if (jsonMode) return;
      if (e.type === 'plan') {
        console.log(`  调度顺序（长任务优先）: ${e.order.join(' → ')}`);
      } else if (e.type === 'skipped') {
        console.log(`  ⏭ ${e.platform} 跳过（${e.reason}）`);
      } else if (e.type === 'start') {
        console.log(`  ▶ ${e.platform} 开始`);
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

  const exitCode = exitCodeForResults(result.results, result.probe);
  if (jsonMode) {
    emitJsonAndExit(exitCode, {
      kind,
      platforms,
      results: result.results.map((r) => ({
        platform: r.platform,
        label: r.label,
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
