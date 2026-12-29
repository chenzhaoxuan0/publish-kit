#!/usr/bin/env node
// publish-all.mjs — 一条命令并行填单所有平台（支持进程内调用 publishAll() 与 CLI）
//
// 用法：
//   node 06_tools/publish-all.mjs --delivery 2026-10-20_bento-grids
//   node 06_tools/publish-all.mjs --delivery 2026-10-20_bento-grids --platforms weibo,zhihu
//   node 06_tools/publish-all.mjs --delivery 2026-10-20_bento-grids --concurrency 2
//   node 06_tools/publish-all.mjs --delivery 2026-10-20_bento-grids --exclusive
//   node 06_tools/publish-all.mjs --delivery <id> --check-only
//   node 06_tools/publish-all.mjs --delivery <id> --dry-run --json

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { ledgerPathFor, findDeliverySource } from '../lib/ledger-paths.mjs';
import { PLATFORMS, isRetired } from '../lib/platforms.mjs';
import { paths as configPaths, spacePrefix, screenshotDir } from '../lib/config.mjs';
import { effectiveImages, effectiveTitle } from '../lib/preflight.mjs';
import { resolveTitle, isLongformEntry } from './delivery-plan.mjs';
import { decideLongformChannel, isLengthFailure, LONGFORM_API_KEYS, LONGFORM_BROWSER_FALLBACK } from './longform-channel.mjs';
import { foreignAlbumsOf } from './source-collections.mjs';
import {
  getPlatformSpec,
  isApiTransport,
  lineOfSlot,
  slotKeyOf,
  labelOf,
  assertAutoAllowed,
} from './lib/registry.mjs';
import {
  ALREADY_TOUCHED,
  readLedger,
  batchUpdateLedger,
  checkNotRepeated,
  reserveSlotsAtomic,
  markReservationInFlight,
  settleSlotAtomic,
  commitLedgerIfEnabled,
} from './lib/ledger-core.mjs';
import { runPreflight } from './lib/preflight-engine.mjs';
import { runEgoScript } from './lib/ego-direct.mjs';
import { createChromeRunner, selectBrowser } from '../lib/chrome-browser.mjs';
import { chromeTaskError, inspectChrome } from './lib/chrome-preflight.mjs';
import { resolveXTransport } from '../platforms/x-post.mjs';
import { verifyReceipt } from '../lib/driver-contract.mjs';
import {
  SIDE_EFFECTS,
  assess,
  summarizeReport,
  classifyFailure,
  collectContentRisks,
  risk,
} from '../lib/slot-report.mjs';
import { verifyLargeAssetUnchanged } from './lib/media-probe.mjs';
import { createRunTimer } from './lib/timing.mjs';
import { slotTimeoutMs } from './lib/slot-timeout.mjs';
import { isNativeUploadSlot } from './lib/native-upload-images.mjs';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(TOOLS, '..');
const DEFAULT_DELIVERIES = path.join(WORKSPACE, 'deliveries');

const BROWSER_CONCURRENCY_CAP = 6; // 2026-12-09：4→6，长文多平台一波跑完；内存紧张用 OP_BROWSER_CONCURRENCY 调回
// 槽位超时预算在 lib/slot-timeout.mjs：长文槽位按正文图数加时（知乎专栏文章的正文图要逐张原生上传，约 3s/张）
const STAGGER_MS = 200;
// 自动重跑上限（2026-12-22 定为 2 次，2026-12-23 按 owner 要求调为 5 次）：只重跑「偶发失败 + 驱动明确上报副作用为 none / draft」的槽位。
// 副作用 material（永久素材已传）/ publish_clicked（已点发布）一律不重跑；超时被杀的也不重跑。
// 两次之间固定等 4~7 秒（加上每次填单本身的耗时）。
const MAX_AUTO_RETRY = 5;

/** 环境类失败的修法（回队列时写进台账备注，人看一眼就知道该修什么） */
export function environmentHint(msg, engine = 'ego-lite') {
  const m = String(msg || '');
  if (engine === 'chrome' && /登录|login|passport|验证码|安全验证|滑块|captcha/i.test(m)) {
    return '请在专属 Chrome 窗口手动登录或验证，保留待核页面，重新启动前先关闭专属窗口';
  }
  if (engine === 'chrome' && /视口外/.test(m)) return '请放大专属 Chrome 窗口并人工核对';
  if (/未登录|登录|login|passport/i.test(m)) return '先在 ego lite 窗口里扫码登录，再重跑';
  if (/ip\s*whitelist|invalid\s+ip|40164|白名单/i.test(m)) return '去公众号后台把当前出口 IP 加进白名单，再重跑';
  if (/ego[- ]browser|spawn\s+\S+\s+ENOENT|找不到\s*ego/i.test(m)) return '先启动 ego lite，再重跑';
  if (/task space not found|空间.*回收/i.test(m)) return 'ego lite 里的任务空间被回收了，直接重跑会开新空间';
  if (/空间归用户|with the user|hard\s*stop|take\s?over/i.test(m)) {
    return 'ego lite 空间在用户手里：在窗口里处理完（或关掉那页）再重跑';
  }
  if (/验证码|安全验证|滑块|captcha|风控/i.test(m)) return '先到平台页面完成验证，再重跑';
  if (/ENOTFOUND|ETIMEDOUT|ECONNREFUSED|ERR_INTERNET|ERR_NAME_NOT_RESOLVED|ERR_PROXY|网络|断网/i.test(m)) {
    return '检查网络出口，恢复后重跑';
  }
  if (/system busy|系统繁忙|-1\s*系统/i.test(m)) return '平台侧繁忙，稍等几分钟重跑';
  if (/视口外/.test(m)) return '把 ego lite 窗口拉大到不小于 1280×800（或跑 bin/ego-window-restore.ps1）后重跑';
  return '修好环境后直接重跑（槽位没锁）';
}

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i] || '');
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function safeSpacePrefix() {
  try {
    return spacePrefix();
  } catch {
    return 'op';
  }
}

export function attemptLogPath(resultFile, attempt) {
  if (!resultFile) return '';
  return resultFile.replace(/\.log$/, `.attempt${attempt}.log`);
}

export function attemptPath(filePath, attempt) {
  if (!filePath) return '';
  const raw = String(filePath);
  const n = Number(attempt) || 1;
  if (/\.attempt\d+\.(receipt\.json|job\.json|json|log)$/.test(raw)) {
    return raw.replace(/\.attempt\d+\.(receipt\.json|job\.json|json|log)$/, `.attempt${n}.$1`);
  }
  if (n > 1 && /\.(receipt\.json|job\.json|json|log)$/.test(raw)) {
    return raw.replace(/\.(receipt\.json|job\.json|json|log)$/, `.attempt${n}.$1`);
  }
  return raw;
}

export function nextSpaceName(base) {
  const s = String(base || '');
  const m = s.match(/^(.*)-r(\d+)$/);
  return m ? `${m[1]}-r${parseInt(m[2], 10) + 1}` : `${s}-r2`;
}

function isExplicitNonClickScheduleBlock(j) {
  if (!j || typeof j !== 'object') return false;
  if (j.status === 'sent_unconfirmed' || j.sentUnconfirmed || j.publishClicked === true || j.sideEffect === 'publish_clicked') {
    return false;
  }
  if (isConfirmedAutoOutcome(j) && !j.declined && !j.scheduleFailed) {
    return false;
  }
  if (j.declined === 'schedule' || j.publishClicked === false) return true;
  if (j.status === 'ready' && j.published === false && j.sideEffect && j.sideEffect !== 'publish_clicked') {
    return true;
  }
  return false;
}

function isConfirmedAutoOutcome(j) {
  if (!j || typeof j !== 'object') return false;
  if (j.published === true || j.status === 'published') return true;
  if (j.status === 'scheduled' && j.scheduleAt && j.published !== false) return true;
  return false;
}

export function isSentUnconfirmedResult(r) {
  // Retry decisions and ledger settlement must agree even for legacy results.
  return classifySlotOutcome(r) === 'sent_unconfirmed';
}

/**
 * Classify slot outcome from structured resJson safely.
 * Distinguishes explicit non-click schedule blocks (ready / declined=schedule) from
 * clicked-then-unknown outcomes (sent_unconfirmed, never retried).
 */
export function classifySlotOutcome(r) {
  const j = r?.resJson || {};
  if (r?.sentUnconfirmed || j.status === 'sent_unconfirmed' || j.sentUnconfirmed) {
    return 'sent_unconfirmed';
  }
  if (isExplicitNonClickScheduleBlock(j)) {
    return 'ready';
  }
  if (j.published === true && j.scheduleAt) {
    return 'scheduled';
  }
  if (j.status === 'scheduled' && j.scheduleAt && j.published !== false) {
    return 'scheduled';
  }
  if (j.published === true || j.status === 'published') {
    return 'published';
  }
  if (j.publishClicked === true || j.sideEffect === 'publish_clicked' || j.scheduleFailed) {
    return 'sent_unconfirmed';
  }
  return 'ready';
}

/**
 * Pure helper to partition ordered plan items into non-overlapping lanes:
 * - apiLanes: all items with isApi === true (including wechat & wechat-article API)
 * - exclusiveLanes: browser items belonging to platform keys flagged exclusive when useExclusive=true
 * - browserLanes: remaining browser items (guaranteed disjoint from exclusiveLanes & apiLanes)
 */
export function partitionLanes(orderedItems, { useExclusive = false } = {}) {
  const toLanes = (items) => {
    const map = new Map();
    for (const it of items) {
      const k = it.key;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(it);
    }
    return [...map.values()].map((lane) =>
      lane.sort((a, b) => (b.measured || 60) - (a.measured || 60))
    );
  };

  const apiLanes = toLanes(orderedItems.filter((x) => Boolean(x.isApi)));
  const exclusiveKeys = new Set(
    useExclusive ? orderedItems.filter((x) => !x.isApi && x.exclusive).map((x) => x.key) : []
  );
  const exclusiveLanes = toLanes(
    orderedItems.filter((x) => !x.isApi && exclusiveKeys.has(x.key))
  );
  const browserLanes = toLanes(
    orderedItems.filter((x) => !x.isApi && !exclusiveKeys.has(x.key))
  );
  return { apiLanes, exclusiveLanes, browserLanes };
}

function upstreamShow(spec) {
  const mf = spec?.source?.manifest;
  if (!mf) return '';
  try {
    if (!fs.existsSync(mf)) return '';
    const doc = JSON.parse(fs.readFileSync(mf, 'utf8'));
    return typeof doc.show === 'string' ? doc.show.trim() : '';
  } catch {
    return '';
  }
}

function runNode(argsArr) {
  return new Promise((resolve) => {
    const child = spawn('node', argsArr, {
      cwd: WORKSPACE,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (out += d.toString()));
    child.on('close', (code) => resolve({ code: code ?? 1, out }));
  });
}

/** @returns 结构化字段见调用处：ok / error / failureClass / sideEffect / report / declined / gaps … */
export function parseSlotOutput({ item, code, out, attemptFile, timedOut = false, timeoutMs = 0 }) {
  let fileOut = '';
  try {
    if (attemptFile && fs.existsSync(attemptFile)) {
      fileOut = fs.readFileSync(attemptFile, 'utf8');
    }
  } catch {
    /* ignore */
  }
  const resultFile = item.args?.resultFile || '';
  if (attemptFile && resultFile && attemptFile !== resultFile) {
    try {
      fs.copyFileSync(attemptFile, resultFile);
    } catch {
      /* ignore */
    }
  }
  const fullOut = fileOut ? `${fileOut}\n${out}` : out;

  // Read ONLY <slot>.attempt<N>.json (never fall back to stale <slot>.json)
  let resJson = null;
  try {
    const jsonPath = attemptFile ? attemptFile.replace(/\.log$/, '.json') : '';
    if (jsonPath && fs.existsSync(jsonPath)) {
      resJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    }
  } catch {
    /* ignore */
  }

  // R17B-D6: error/timeout envelopes may write spaceId: "" — never let empty string mask the log regex.
  const rawJsonSpace = resJson?.spaceId ?? resJson?.space_id;
  const space = String(
    rawJsonSpace !== undefined && rawJsonSpace !== null && String(rawJsonSpace).trim() !== ''
      ? rawJsonSpace
      : fullOut.match(/spaceId\s*[:=]\s*(\d+)/)?.[1] ?? ''
  ).trim();
  const usedSpace =
    [...fullOut.matchAll(/空间\s+([A-Za-z0-9_-]+)\s*\(/g)].map((m) => m[1]).pop() || '';
  const rawJsonSpaceName = resJson?.spaceName ?? resJson?.space_name;
  const spaceName =
    (rawJsonSpaceName !== undefined && rawJsonSpaceName !== null && String(rawJsonSpaceName).trim() !== ''
      ? String(rawJsonSpaceName).trim()
      : '') ||
    fullOut.match(/空间\s+([A-Za-z0-9_-]*-[A-Za-z0-9_-]+)\s*[（(]/)?.[1] ||
    fullOut.match(/[（(]\s*([A-Za-z0-9_-]*-[A-Za-z0-9_-]+)\s*[)）]/)?.[1] ||
    fullOut.match(/空间\s*[:：]\s*([A-Za-z0-9_-]+)/)?.[1] ||
    fullOut.match(/^\s*space\s*[:：]\s*([A-Za-z0-9_-]+)/m)?.[1] ||
    '';
  const spaceHints = spaceName
    ? []
    : fullOut.split('\n').filter((l) => /空间|spaceId|space/i.test(l)).slice(-5);
  const draftId = fullOut.match(/media_id 尾号 …(\S+)/)?.[1] || '';
  const draftMediaId = fullOut.match(/DRAFT_MEDIA_ID:\s*(\S+)/)?.[1] || '';
  const draftCount = fullOut.match(/DRAFT_COUNT:\s*(\d+)/)?.[1] || '';
  const draftVerified = /DRAFT_VERIFY:\s*ok\b/i.test(fullOut);
  const materialIds = (fullOut.match(/MATERIAL_IDS:\s*(\S+)/)?.[1] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const apiImgs = fullOut.match(/newspic，\s*(\d+)\s*图/)?.[1] || '';
  const err =
    fullOut.match(/✗ \[[^\]]+\]\s*(.+)/)?.[1] || fullOut.match(/❌\s*(.+)/)?.[1] || '';

  // Capture ALL ⚠ warnings as gaps (not only those containing literal 人工)
  const gaps = [
    ...new Set(
      fullOut
        .split('\n')
        .filter((l) => /⚠/.test(l))
        .map((l) =>
          l
            .replace(/^\[[^\]]*\]\s*\[[^\]]*\]\s*/, '')
            .replace(/^⚠\s*/, '')
            .trim()
        )
        .filter(Boolean)
    ),
  ];

  const hardStop = /with the user|take ?over|takeover|hard stop|not an obstacle to route around/i.test(
    fullOut
  );
  const spaceGone = /task space not found/i.test(fullOut);
  // 驱动统一结果（driver-contract.writeSlotResult）里的结构化字段
  const report =
    resJson?.report && typeof resJson.report === 'object' && typeof resJson.report.cleanForAuto === 'boolean'
      ? resJson.report
      : null;
  const sideEffect = SIDE_EFFECTS.includes(resJson?.sideEffect) ? resJson.sideEffect : undefined;
  const sentUnconfirmed = isSentUnconfirmedResult({ resJson });
  const failure = resJson?.failure?.message ? resJson.failure : null;
  const declined = String(resJson?.declined || '');
  const driverCode = String(resJson?.code || '');
  const driverReason = String(resJson?.reason || '');
  const driverError = String(resJson?.error || '');

  const reachedEnd =
    item.api || item.apiLongform
      ? true
      : resJson?.status === 'ready' ||
        resJson?.status === 'scheduled' ||
        resJson?.status === 'published' ||
        resJson?.status === 'sent_unconfirmed' ||
        resJson?.published === true ||
        Boolean(resJson?.scheduleAt) ||
        Boolean(resJson?.scheduleFailed) ||
        /STATUS: .{0,40}人工点击/.test(fullOut);

  const ok = sentUnconfirmed ? true : code === 0 && reachedEnd && !timedOut;
  const why = !ok
    ? timedOut
      ? `执行超时（>${Math.round(timeoutMs / 1000)}s）`
      : !reachedEnd
        ? hardStop
          ? '空间归用户（ego 硬停止）'
          : spaceGone
            ? '空间已被回收（task space not found）'
            : '脚本没走到收尾（表单可能没填上）'
        : `退出码 ${code}`
    : '';

  // Wave 6D (F2): preserve verbatim structured driver error/reason/code even on non-zero exit (e.g. exit 10 CREDENTIALS_REQUIRED)
  const resolvedError = failure?.message || driverError || driverReason || err || why;

  return {
    ok,
    code: driverCode,
    reason: driverReason,
    dryRun: Boolean(resJson?.dryRun),
    hardStop,
    spaceGone,
    sentUnconfirmed,
    resJson,
    usedSpace,
    reachedEnd,
    draftVerified,
    space,
    spaceName,
    spaceHints,
    draftId,
    draftMediaId,
    draftCount,
    materialIds,
    imgCount: item.longform ? 0 : apiImgs ? parseInt(apiImgs, 10) : item.args?.count || 0,
    // 驱动崩了：优先用结果文件里带归类的失败信息；否则用 driver error/reason、日志里的 ✗ 行或编排层给的原因
    error: resolvedError,
    failure,
    failureClass: classifyFailure(resolvedError),
    sideEffect,
    report,
    declined,
    timedOut: Boolean(timedOut),
    gaps,
    raw: fullOut,
    tail: fullOut.split('\n').slice(-40).join('\n'),
  };
}

/**
 * Orchestrate preflight, parallel/serial lane execution,
 * in-process WeChat verification, and single atomic ledger batch update.
 */
export async function publishAll(opts = {}) {
  const deliveryId = String(opts.delivery || opts.deliveryId || '').trim();
  const timer = opts.timer || createRunTimer({ runId: opts.runId });
  const quiet = Boolean(opts.json || opts.silent);
  const logs = [];
  const log = (s = '') => {
    const line = String(s);
    logs.push(line);
    if (!quiet) console.log(line);
  };
  const logErr = (s = '') => {
    const line = String(s);
    logs.push(line);
    if (!quiet) console.error(line);
  };

  if (!deliveryId) {
    const msg =
      '用法：node 06_tools/publish-all.mjs --delivery <投递单> [--platforms a,b] [--concurrency N] [--check-only] [--dry-run] [--json]';
    logErr(msg);
    return { ok: false, exitCode: 2, code: 'INVALID_ARGS', error: msg, results: [], logs };
  }

  const requestedConc =
    Number(opts.concurrency) || Number(process.env.OP_BROWSER_CONCURRENCY) || BROWSER_CONCURRENCY_CAP;
  const concurrency = Math.min(BROWSER_CONCURRENCY_CAP, Math.max(1, requestedConc));
  const useExclusive = Boolean(opts.exclusive || opts['exclusive-mode'] || opts.exclusiveMode);
  const allParallel = !useExclusive;
  const checkOnly = Boolean(opts.checkOnly || opts['check-only']);
  const dryRun = Boolean(opts.dryRun || opts['dry-run']);
  const allowRepeat = Boolean(opts.allowRepeat || opts['allow-repeat']);
  const force = Boolean(opts.force);

  const deliveriesDir = opts.deliveriesDir || DEFAULT_DELIVERIES;
  const deliveryDir = path.join(deliveriesDir, deliveryId);
  const specPath = path.join(deliveryDir, 'delivery.yaml');
  if (!fs.existsSync(specPath)) {
    const msg = `找不到投递单：${specPath}`;
    logErr(msg);
    return { ok: false, exitCode: 11, code: 'DELIVERY_NOT_FOUND', error: msg, deliveryId, results: [], logs };
  }

  const spec = YAML.parse(fs.readFileSync(specPath, 'utf8')) || {};

  const sourceId = (() => {
    if (opts.sourceId || opts.source) return String(opts.sourceId || opts.source).trim();
    const fromSpec = String(spec.source?.id || '').trim();
    if (fromSpec) return fromSpec;
    const found = findDeliverySource(deliveryId, opts.ledgersDir);
    return found === '_legacy' ? '' : found;
  })();

  let ledgerPath = opts.ledgerFile ? path.resolve(opts.ledgerFile) : '';
  if (!ledgerPath) {
    try {
      ledgerPath = ledgerPathFor(sourceId, opts.ledgersDir);
    } catch (e) {
      const msg = `源 id 非法：${e.message}`;
      logErr(`  ✗ ${msg}`);
      return { ok: false, exitCode: 2, code: 'INVALID_SOURCE', error: msg, deliveryId, results: [], logs };
    }
  }
  if (!sourceId || !ledgerPath) {
    const msg = `定不下投递单「${deliveryId}」属于哪条线 → 不知道该读写哪本账（写错账比读不到更糟）。`;
    logErr(`  ✗ ${msg}`);
    return { ok: false, exitCode: 11, code: 'UNKNOWN_SOURCE', error: msg, deliveryId, results: [], logs };
  }

  const showName = upstreamShow(spec);
  const ledger0 = readLedger(sourceId, { ledgerFile: ledgerPath, ledgersDir: opts.ledgersDir });
  const ledgerEntry = (ledger0.deliveries || []).find((x) => x.delivery === deliveryId) || null;

  const only = Array.isArray(opts.platforms)
    ? opts.platforms.map((s) => String(s).trim()).filter(Boolean)
    : typeof opts.platforms === 'string' && opts.platforms.trim()
      ? String(opts.platforms).split(/[,;、\s]+/).filter(Boolean)
      : null;

  // ── 1. Unified Preflight ────────────────────────────────────────────────
  let manifestObj = null;
  if (spec?.source?.manifest && fs.existsSync(spec.source.manifest)) {
    try {
      manifestObj = JSON.parse(fs.readFileSync(spec.source.manifest, 'utf8'));
    } catch {
      manifestObj = null;
    }
  }
  const pfT0 = Date.now();
  const pf = runPreflight({
    deliveryDir,
    spec,
    ledgerEntry,
    manifest: manifestObj,
    platforms: only,
  });
  timer.markStage('preflight', Date.now() - pfT0);
  const albumCounts = new Map((spec.platforms || [])
    .filter((p) => lineOfSlot(p.key, p) === 'image')
    .map((p) => [p.slot || p.key, effectiveImages(spec, p).list?.length || 0]));

  log('');
  log('════════════════════════════════════════════════════');
  log(` 投递单：${deliveryId}`);
  log(` 体检    ：图文槽位 ${albumCounts.size} 个 · 受理=${spec.reviewed_by_human === true}`);
  log('════════════════════════════════════════════════════');

  if (pf.errors.length) {
    log('');
    log('  🚫 体检没通过，不填单：');
    for (const e of pf.errors) log(`     · ${e}`);
    log('');
    log('  → 这些是**机器就能查出来**的错（少图/超长/违规/标题超限/台账缺记录）。');
    log('    先把它们修掉再来。');
    return {
      ok: false,
      exitCode: 11,
      code: 'PREFLIGHT_FAILED',
      deliveryId,
      sourceId,
      preflight: pf,
      results: [],
      logs,
    };
  }

  if (pf.warnings.length) {
    log('');
    for (const w of pf.warnings) log(`  ⚠ ${w}`);
  }

  const slotEntries = Object.values(pf.bySlot);
  for (const p of slotEntries) {
    if (p.retired) {
      log(`  ⏭ ${p.label.padEnd(6, '　')} 已下线，不体检、不填单`);
      continue;
    }
    // manual 槽位（人工发布）有问题时标 ⚠：它不拦这单，但接手的人得看见
    const mark = p.ok ? '✓' : p.manual ? '⚠' : '✗';
    const detail = [
      p.ok ? '' : p.manual ? `人工槽位，不自动发布 —— ${p.errors.join('；')}` : p.errors.join('；'),
      p.warnings.length ? `（提醒：${p.warnings.join('；')}）` : '',
    ]
      .filter(Boolean)
      .join(' ');
    if (p.line === 'longform') {
      log(`  ${mark} ${p.label.padEnd(6, '　')} 长文线 · 正文 ${p.chars} 字 · 单封面 ${detail}`);
    } else if (p.line === 'video') {
      log(`  ${mark} ${p.label.padEnd(6, '　')} 视频线 · 正文 ${p.chars} 字 ${detail}`);
    } else {
      log(
        `  ${mark} ${p.label.padEnd(6, '　')} 图集 ${albumCounts.get(p.slot) ?? 0} 张 · 正文 ${p.chars} 字 ${detail}`
      );
    }
  }

  // ── 2. Build Execution Plan ─────────────────────────────────────────────
  const plan = [];
  const chromeProfile = opts.chromeProfile ?? opts['chrome-profile'] ?? process.env.PUBLISH_KIT_CHROME_PROFILE;
  let browserEngine, chromeCheck;
  const skippedRetired = [];
  // 单槽隔离（2026-12-09）：真实 fill 对体检/防重没过的槽位本来就是逐槽跳过，check-only 的判定
  // 也改成同一口径 —— 一个 auto 槽的物料缺口只隔离该槽，不再一票否决整单。
  // 跳过明细随返回值带走（blocked_slots / dup_skipped / not_auto），让 JSON 调用方能看见谁被挡了、为什么。
  const blockedSlots = []; // 体检没过 / 长文通道定不了 / 平台脚本缺失 → 该槽不进计划
  const dupSkipped = []; // 防重闸拦下（台账已动过手）→ 该槽不进计划
  const notAutoSlots = []; // 未声明 auto_publish / 注册表拒绝 → 红线，根本不进候选
  for (const p of spec.platforms || []) {
    const key = p.key;
    const line = lineOfSlot(key, p);
    const slot = p.slot || slotKeyOf(key, line, spec.platforms || []);
    if (only && !only.includes(key) && !only.includes(slot)) continue;
    if (p.automation === 'manual') continue;

    if (isRetired(key)) {
      // 已下线平台只跳过该槽位，不整单拦停（2026-12-09）：跳过本身就是 auto_publish 边界的执行方式，
      // 老投递单里残留的下线平台不该连累其他平台照常发布。
      log(
        `  ⏭ ${slot}：平台「${PLATFORMS[key]?.label || key}」已下线` +
          `（${PLATFORMS[key]?.retiredReason || '渠道已放弃'}），跳过`
      );
      skippedRetired.push(slot);
      continue;
    }

    try {
      assertAutoAllowed(key);
    } catch (e) {
      log(`  ⏭ ${slot}：${e.message}`);
      notAutoSlots.push({ slot, label: labelOf(slot, line, p), reason: e.message });
      continue;
    }

    const contentKey = spec.source?.content_key || deliveryId;
    const dup = checkNotRepeated(sourceId, contentKey, slot, {
      allowRepeat,
      delivery: deliveryId,
      ledgerFile: ledgerPath,
      ledgersDir: opts.ledgersDir,
      stage: 'fill',
      line,
      deliverySpec: spec,
      sourcePlatforms: spec.platforms || [],
    });
    if (!dup.ok) {
      if (dup.ambiguous) {
        log(`  🔒 ${slot}：${dup.reason}`);
        blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: dup.reason });
      } else {
        const statusHit = dup.blockers?.[0]?.status || 'filled';
        log(`  ⏭ ${slot}：台账 status=${statusHit}，已动过手了，跳过（防重复）`);
        dupSkipped.push({ slot, label: labelOf(slot, line, p), status: statusHit });
      }
      continue;
    }

    const pfP = pf.bySlot[slot] || Object.values(pf.bySlot).find((x) => x.key === key && x.line === line);
    if (!pfP || !pfP.ok) {
      const why = (pfP?.errors || ['体检缺失']).join('；');
      log(`  ✗ ${slot}：体检没通过，跳过 —— ${why}`);
      blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: why });
      continue;
    }

    const bodyRel = p.body || `body/${slot}.md`;
    const bodyFile = path.join(deliveryDir, bodyRel);
    const isLongform = isLongformEntry(p) || line === 'longform';
    const bodyText = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
    const bodyLen = [...bodyText].length;
    const regSpec = getPlatformSpec(slot, line) || getPlatformSpec(key, line);

    let isApi = false;
    let isApiLongform = false;
    let isBrowserLongform = false;
    let channelNote = '';
    let script = '';

    // Bundle plans are in memory only. Never run a script path from delivery.yaml.
    const compiled = opts._compiledSlots?.get(slot);
    if (compiled) {
      isApi = compiled.transport === 'api';
      isApiLongform = isApi && isLongform;
      isBrowserLongform = !isApi && isLongform;
      script = compiled.script;
      channelNote = compiled.downgrade_reason || compiled.side_effect_note;
    } else if (isLongform) {
      const d = decideLongformChannel({ key, bodyText, fields: p });
      channelNote = d.reason;
      if (d.channel === 'api' && isApiTransport(key, line, bodyLen)) {
        isApi = true;
        isApiLongform = true;
        script = regSpec?.script || LONGFORM_BROWSER_FALLBACK[key]?.script || '';
      } else if (d.channel === 'browser') {
        isBrowserLongform = true;
        script = LONGFORM_BROWSER_FALLBACK[key]?.script || regSpec?.fallbackScript || regSpec?.script || '';
      } else {
        log(`  ✗ ${slot}：${d.reason}`);
        blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: d.reason });
        continue;
      }
      log(`  ↪ ${slot}：${channelNote}`);
    } else if (key === 'x-post') {
      const xMode = resolveXTransport({ fields: p, env: process.env });
      if (xMode === 'api') {
        isApi = true;
        script = regSpec?.fallbackScript || 'platforms/x-post.mjs';
      } else {
        isApi = false;
        script = regSpec?.script || 'platforms/x-post-browser.mjs';
      }
    } else if (isApiTransport(key, line, bodyLen)) {
      isApi = true;
      script = regSpec?.script || '';
    } else {
      script = regSpec?.script || '';
    }

    if (!script) {
      const why = `还没有${line === 'video' ? '视频线' : ''}平台脚本`;
      log(`  ⏭ ${slot}：${why}，跳过`);
      blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: why });
      continue;
    }
    if (!fs.existsSync(path.join(WORKSPACE, script))) {
      const why = `平台脚本不存在（${script}）`;
      log(`  ⏭ ${slot}：${why}，跳过`);
      blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: why });
      continue;
    }

    const imgCount = albumCounts.get(p.slot || p.key) ?? 0;
    const resolvedTitle =
      line === 'video' || isLongform
        ? String(p.publish_title || '').trim() ||
          resolveTitle({ deliveryDir, entry: p, spec }).title
        : effectiveTitle(spec, p);
    // preflight 已按平台上限自动缩短的标题（仅超限槽位非空，2026-12-09）——
    // 填单用缩短后的，投递单/台账里的创作标题保持原样不动。
    const title = pfP?.trimmedFillTitle || resolvedTitle;

    // ── 内容风险（纯规则，进驱动的核验清单：在这里只算不拦）─────────────────
    // 按平台上限查标题 / 正文。长文的字数口径和 HTML 标签对不上，交给校验器和体检。
    // 标题若已被体检自动缩短：页面上是缩短后的，单独记一条提醒（第 2 段取消自动缩短后变成 blocker）。
    const platformLabel = PLATFORMS[key]?.label || key;
    const platformLimits = PLATFORMS[key]?.limits || {};
    const contentRisks = collectContentRisks({
      platform: platformLabel,
      title,
      body: isLongform ? '' : bodyText,
      limits: platformLimits,
    });
    if (title !== resolvedTitle) {
      contentRisks.push(
        risk(
          'warn',
          'title_auto_trimmed',
          'title',
          `标题 ${[...resolvedTitle].length} 字超${platformLabel}上限 ${platformLimits.title_max || '?'}，已自动缩短为「${title}」`
        )
      );
    }

    const rec = (ledgerEntry?.platforms || []).find((x) => x.key === slot) || null;
    const prevSpace = rec?.space_id || rec?.note?.match(/spaceId[=：]\s*(\d+)/)?.[1] || '';
    const isDeadResidue = rec?.status === 'failed';

    const samePlatformBodies = (spec.platforms || [])
      .filter((o) => {
        const oLine = lineOfSlot(o.key, o);
        const oSlot = o.slot || slotKeyOf(o.key, oLine, spec.platforms || []);
        return o.key === p.key && oSlot !== slot;
      })
      .map((o) => {
        try {
          return fs.readFileSync(path.join(deliveryDir, o.body), 'utf8');
        } catch {
          return '';
        }
      })
      .filter(Boolean);

    const a = {
      source: sourceId,
      contentKey,
      delivery: deliveryId,
      slot,
      ...(p.jobFile ? { jobFile: p.jobFile } : {}),
      ...(p.ai_generated !== undefined ? { aiGenerated: p.ai_generated } : {}),
      ...(p.content_declaration !== undefined ? { contentDeclaration: p.content_declaration } : {}),
      ...(p.reprint_source !== undefined ? { reprintSource: p.reprint_source } : {}),
      ...(p.original !== undefined ? { original: p.original } : {}),
      ...(p.source_type !== undefined ? { sourceType: p.source_type } : {}),
      ...(p.crosspost_weitoutiao !== undefined ? { crosspostWeitoutiao: p.crosspost_weitoutiao } : {}),
      ...(p.hide_location !== undefined ? { hideLocation: p.hide_location } : {}),
      ...(p.claim_source !== undefined ? { claimSource: p.claim_source } : {}),
      ...(p.open_comment !== undefined ? { openComment: p.open_comment } : {}),
      ...(p.auto_chapters !== undefined ? { autoChapters: p.auto_chapters } : {}),
      ...(p.ai_highlight !== undefined ? { aiHighlight: p.ai_highlight } : {}),
      ...(p.author !== undefined ? { author: p.author } : {}),
      ...(p.same_publish !== undefined ? { samePublish: p.same_publish } : {}),
      ...(p.allow_download !== undefined ? { allowDownload: p.allow_download } : {}),
      ...(p.trial !== undefined ? { trial: p.trial } : {}),
      ...(p.video_visibility !== undefined ? { videoVisibility: p.video_visibility } : {}),
      ...(p.watermark !== undefined ? { watermark: p.watermark } : {}),
      ...(p.recreate_allowed !== undefined ? { recreateAllowed: p.recreate_allowed } : {}),
      ...(p.close_danmaku !== undefined ? { closeDanmaku: p.close_danmaku } : {}),
      ...(p.comment_enabled !== undefined ? { commentEnabled: p.comment_enabled } : {}),
      ...(p.featured_comment !== undefined ? { featuredComment: p.featured_comment } : {}),
      ...(p.hide_in_space !== undefined ? { hideInSpace: p.hide_in_space } : {}),
      ...(p.fans_dynamic !== undefined ? { fansDynamic: p.fans_dynamic } : {}),
      ...(p.subtitles !== undefined
        ? {
            subtitles:
              typeof p.subtitles === 'object' && p.subtitles !== null
                ? {
                    ...p.subtitles,
                    path: (() => {
                      const sp = String(p.subtitles.path || p.subtitles.file || '').trim();
                      return sp && !path.isAbsolute(sp) ? path.join(deliveryDir, sp) : sp;
                    })(),
                  }
                : (() => {
                    const sp = String(p.subtitles || '').trim();
                    return sp && !path.isAbsolute(sp) ? path.join(deliveryDir, sp) : sp;
                  })(),
          }
        : {}),
      ...(p.reward_setting !== undefined ? { rewardSetting: p.reward_setting } : {}),
      ...(p.content_source !== undefined ? { contentSource: p.content_source } : {}),
      ...(p.self_shot !== undefined ? { selfShot: p.self_shot } : {}),
      ...(p.self_shot_date !== undefined ? { selfShotDate: p.self_shot_date } : {}),
      ...(p.self_shot_province !== undefined ? { selfShotProvince: p.self_shot_province } : {}),
      ...(p.self_shot_city !== undefined ? { selfShotCity: p.self_shot_city } : {}),
      ...(p.question_submit !== undefined ? { questionSubmit: p.question_submit } : {}),
      ...(p.collection !== undefined ? { collection: p.collection } : {}),
      ...(p.allow_clip !== undefined ? { allowClip: p.allow_clip } : {}),
      ...(p.related_original !== undefined ? { relatedOriginal: p.related_original } : {}),
      ...(p.link !== undefined ? { link: p.link } : {}),
      ...(p.activity !== undefined ? { activity: p.activity } : {}),
      ...(p.only_fans_comment !== undefined ? { onlyFansComment: p.only_fans_comment } : {}),
      ...(p.recommend_enabled !== undefined ? { recommendEnabled: p.recommend_enabled } : {}),
      ...(p.super_topic !== undefined ? { superTopic: p.super_topic } : {}),
      ...(p.reward_enabled !== undefined ? { rewardEnabled: p.reward_enabled } : {}),
      ...(p.document_file !== undefined
        ? { documentFile: path.isAbsolute(String(p.document_file)) ? p.document_file : path.join(deliveryDir, String(p.document_file)) }
        : {}),
      ...(p.location !== undefined ? { location: p.location } : {}),
      ...(p.comment_policy !== undefined ? { commentPolicy: p.comment_policy } : {}),
      ...(p.visibility !== undefined ? { visibility: p.visibility } : {}),
      ...(p.declarations !== undefined ? { declarations: p.declarations } : {}),
      ...(p.topics !== undefined ? { topics: p.topics } : {}),
      ...(p.schedule_at !== undefined ? { scheduleAt: p.schedule_at } : {}),
      ...(p.circle !== undefined ? { circle: p.circle } : {}),
      ...(p.column !== undefined ? { column: p.column } : {}),
      ...(p.fans_only_read !== undefined ? { fansOnlyRead: p.fans_only_read } : {}),
      ...(p.recommend_article !== undefined ? { recommendArticle: p.recommend_article } : {}),
      ...(p.cover_mode !== undefined ? { coverMode: p.cover_mode } : {}),
      ...(p.anthology !== undefined ? { anthology: p.anthology } : {}),
      ...(p.has_header_image !== undefined ? { hasHeaderImage: p.has_header_image } : {}),
      ...(p.header_image !== undefined
        ? { headerImage: path.isAbsolute(String(p.header_image)) ? p.header_image : path.join(deliveryDir, String(p.header_image)) }
        : {}),
      // 编排层预算好的内容风险 → 驱动并进自己的核验清单
      risks: contentRisks,
    };
    if (force) {
      a.force = true;
      log('  ⚑ --force：跳过 DOM 交割护栏（平台脚本仍会重填整张表单）');
    }

    const safeId = `${String(deliveryId)
      .replace(/[^\w-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 28)}-${crypto
      .createHash('sha256')
      .update(`${spec.source?.id || ''}|${contentKey}`)
      .digest('hex')
      .slice(0, 6)}`;
    const prefix = safeSpacePrefix();

    if (line === 'video') {
      const covers = (p.covers || []).map((c) => path.join(deliveryDir, c));
      // R11 P1-C：驱动对缺封面 requireArg 硬抛的平台（registry.requiresCover）→ 前置 block。
      // 旧行为是「烧完 ego boot（10-20s）+ 视频上传转码（最长 300s）才在驱动物料准备处抛错」；
      // 现在体检 error + 这里双保险早停，失败语义从 failed 变 blocked（不产生 failed 锁槽残留）。
      const regSpecForCover = getPlatformSpec(slot, line) || getPlatformSpec(key, line);
      if (regSpecForCover?.requiresCover === true && !covers.length) {
        const why = '驱动要求封面但投递单没写 covers（该平台封面必填，前置拦截避免烧完上传才失败）';
        log(`  ⏭ ${slot}：${why}`);
        blockedSlots.push({ slot, label: labelOf(slot, line, p), reason: why });
        continue;
      }
      a.video = path.join(deliveryDir, p.video || '');
      if (p.body) a.bodyFile = bodyFile;
      if (title) a.title = title;
      if (covers[0]) a.cover = covers[0];
      if (covers[1]) a.coverAlt = covers[1];
      if (p.tags !== undefined && p.tags !== null) {
        a.tags = Array.isArray(p.tags) ? p.tags : path.join(deliveryDir, p.tags);
      }
      if (p.schedule_at) a.scheduleAt = p.schedule_at;
      if (p.auto_publish) a.autoPublish = true;
      a.space = `${prefix}-${key}-video-${safeId}`;
    } else if (isLongform) {
      a.bodyFile = bodyFile;
      a.title = title;
      if (p.media) a.mediaDir = path.join(deliveryDir, p.media);
      if (p.cover) a.cover = /^(confirm|cancel|readonly_verify)$/i.test(String(p.cover)) ? String(p.cover) : path.join(deliveryDir, p.cover);
      if (Array.isArray(p.covers) && p.covers.length) {
        a.covers = p.covers.map((c) => (path.isAbsolute(String(c)) ? String(c) : path.join(deliveryDir, String(c))));
      }
      a.space = `${prefix}-${key}-${safeId}`;
      if (p.digest) a.digest = p.digest;
      if (p.source_url) a['source-url'] = p.source_url;
    } else {
      if (imgCount) a.media = path.join(deliveryDir, p.media || 'media');
      if (p.video) a.video = path.join(deliveryDir, p.video);
      if (p.body || key !== 'x-post') a.bodyFile = bodyFile;
      a.count = imgCount;
      if (p.title) a.title = pfP?.trimmedFillTitle || p.title;
      if (p.schedule_at) a.scheduleAt = p.schedule_at;
      if (p.auto_publish) a.autoPublish = true;
      a.space = `${prefix}-${key}-${safeId}`;
    }

    a.dupSiblings = samePlatformBodies;
    a.resultFile = path.join(
      deliveryDir,
      '.ego-out',
      `${String(slot).replace(/[^\w.-]+/g, '-')}.log`
    );
    if (!isApi && !browserEngine) {
      try { browserEngine = selectBrowser(opts.browser); } catch (error) {
        return { ok: false, exitCode: 2, code: 'BROWSER_INVALID', error: error.message, results: [], logs };
      }
    }
    if (!isApi && compiled && compiled.transport !== browserEngine) {
      blockedSlots.push({ slot, code: 'BROWSER_MISMATCH', reason: '浏览器和已校验计划不一致，停止执行。' });
      continue;
    }
    if (prevSpace && !isDeadResidue && browserEngine !== 'chrome') a.spaceId = parseInt(prevSpace, 10);
    else if (prevSpace && isDeadResidue) {
      log(
        `  ↻ ${slot}：上次失败的空间（spaceId=${prevSpace}）可能有死页，不接管 → 脚本会探活自愈/换新空间名`
      );
    }

    let browserArgs = null;
    // A compiled API plan must not launch an unplanned browser after a failed write.
    if ((isBrowserLongform || (!compiled && (opts.browser ?? process.env.PUBLISH_KIT_BROWSER ?? 'ego-lite') === 'ego-lite')) &&
        isLongform && LONGFORM_API_KEYS.includes(key) && LONGFORM_BROWSER_FALLBACK[key]) {
      const fb = LONGFORM_BROWSER_FALLBACK[key];
      browserArgs = {
        ...a,
        mode: fb.mode,
        imgDir: a.mediaDir || '',
        doSettings: 'true',
        ...(p.ai_generated !== undefined ? { aiGenerated: p.ai_generated } : {}),
        ...(p.claim_source !== undefined ? { claimSource: p.claim_source } : {}),
        ...(p.open_comment !== undefined ? { openComment: p.open_comment } : {}),
        ...(p.original !== undefined ? { original: p.original } : {}),
        ...(p.album ? { collection: p.album } : {}),
        space: `${prefix}-${fb.spacePlatform}-${safeId}`,
      };
      if (p.digest) browserArgs.digest = p.digest;
      if (p.source_url) browserArgs.sourceUrl = p.source_url;
      delete browserArgs['source-url'];
      if (p.collection !== undefined) browserArgs.collection = p.collection;
    }

    if (p.album !== undefined) a.album = p.album;
    else if (showName) a.album = showName;
    if (p.music !== undefined) a.music = p.music;
    if (p.album !== undefined || showName) {
      const foreign = foreignAlbumsOf(spec?.source?.id);
      if (foreign.length) a['foreign-albums'] = foreign.join(' ');
    }
    for (const f of ['category', 'sub', 'field', 'category_hint']) {
      if (p[f] !== undefined) a[f] = p[f];
    }
    if (key === 'bilibili' && a.category && !a.category_hint) {
      a.category_hint = a.category;
    }

    const measured =
      line === 'video'
        ? PLATFORMS[key]?.measuredVideo ?? regSpec?.measuredVideo ?? PLATFORMS[key]?.measured ?? regSpec?.measured ?? 100
        : isBrowserLongform && key === 'wechat-article'
          ? PLATFORMS['wechat-article-browser']?.measured ?? 65
          : PLATFORMS[key]?.measured ?? regSpec?.measured ?? 60;

    const args = isBrowserLongform && browserArgs ? browserArgs : a;
    if (!isApi && browserEngine === 'chrome') {
      const check = (opts.mode === 'review' && chromeTaskError({ scriptPath: path.join(WORKSPACE, script),
        target: compiled?.target, fields: compiled?.fields, endpoint: compiled?.endpoint, mode: opts.mode,
        args: { ...args, allowRepeat, autoPublish: p.auto_publish || args.autoPublish } }))
        || (chromeCheck ??= inspectChrome({ chromeProfile, mode: opts.mode,
          checkInstallation: opts._runSlot || opts._browserRunners ? opts._checkChromeInstallation : undefined }));
      if (!check.ok) {
        blockedSlots.push({ slot, label: labelOf(slot, line, p), code: check.code, reason: check.hint });
        log('  ✗ ' + slot + ' ' + check.code + ' ' + check.hint);
        continue;
      }
    }
    plan.push({
      key,
      slot,
      line,
      label: labelOf(slot, line, p),
      script,
      isApi,
      api: isApi && !isLongform,
      apiLongform: isApiLongform,
      browserLongform: isBrowserLongform,
      longform: isLongform,
      channelNote,
      browserArgs,
      transport: isApi ? 'api' : browserEngine,
      args,
      title,
      prevSpace: prevSpace || '',
      exclusive: p.exclusive === true,
      measured,
    });
  }

  // ── 1.5 check-only 判定（口径与真实发布对齐：单槽隔离，2026-12-09）────────
  // 走完计划构建再判定：全局错误（如台账缺记录）仍拦整单；auto 槽的体检缺口只隔离该槽。
  // ok = 无全局错误 &&（没有「可自动填」的候选槽 || 至少 1 个槽进了计划 —— publish 会有产出）。
  // 候选槽 = 非 manual、未下线、且通过 auto_publish 声明检查的槽位；
  // 全部候选都被防重闸/体检/脚本挡掉 → ok=false，明细在 blocked_slots / dup_skipped。
  if (checkOnly) {
    log('');
    log('--check-only：只体检，不填单。');
    const candidates = plan.length + dupSkipped.length + blockedSlots.length;
    const allOk = pf.errors.length === 0 && (candidates === 0 || plan.length > 0);
    return {
      ok: allOk,
      exitCode: allOk ? 0 : 11,
      code: allOk ? 'CHECK_ONLY_OK' : 'PREFLIGHT_FAILED',
      deliveryId,
      sourceId,
      checkOnly: true,
      preflight: pf,
      plan: plan.map((x) => ({ key: x.key, slot: x.slot, label: x.label, isApi: x.isApi, transport: x.transport, script: x.script })),
      blocked_slots: blockedSlots,
      dup_skipped: dupSkipped,
      skipped_retired: skippedRetired,
      not_auto: notAutoSlots,
      results: [],
      logs,
    };
  }

  if (!plan.length) {
    const whyParts = [];
    if (dupSkipped.length) {
      whyParts.push(`防重闸跳过：${dupSkipped.map((s) => `${s.slot}(${s.status})`).join('、')}`);
    }
    if (blockedSlots.length) {
      whyParts.push(`体检没过跳过：${blockedSlots.map((s) => s.slot).join('、')}`);
    }
    if (skippedRetired.length) {
      whyParts.push(`已下线跳过：${skippedRetired.join('、')}`);
    }
    if (notAutoSlots.length) {
      whyParts.push(`未开 auto_publish：${notAutoSlots.map((s) => s.slot).join('、')}`);
    }
    log('');
    log(
      '没有需要填单的平台（可能都发过了，或该期只有人工平台）' +
        (whyParts.length ? ` —— ${whyParts.join('；')}` : '') +
        '。'
    );
    return {
      ok: blockedSlots.length === 0,
      exitCode: blockedSlots.length ? 11 : 0,
      code: blockedSlots.length ? 'PLAN_BLOCKED' : 'NO_SLOTS',
      deliveryId,
      sourceId,
      dryRun,
      preflight: pf,
      plan: [],
      skippedRetired,
      blocked_slots: blockedSlots,
      dup_skipped: dupSkipped,
      skipped_retired: skippedRetired,
      not_auto: notAutoSlots,
      results: [],
      logs,
    };
  }

  // ── 2.6 Atomic Pre-Execution Slot Reservation (WP1) ────────────────────
  // （日配额已于 2026-12-22 取消：一天排多条定时发布是正常用法，不再按账号族查日上限。）
  const reservationBySlot = opts._preReserved instanceof Map ? new Map(opts._preReserved) : new Map();
  if (!dryRun && !(opts._preReserved instanceof Map)) {
    const reserveT0 = Date.now();
    const resv = reserveSlotsAtomic({
      sourceId,
      contentKey: spec.source?.content_key || deliveryId,
      deliveryId,
      slots: plan.map((x) => ({
        slot: x.slot,
        key: x.key,
        line: x.line,
        scheduleAt: x.args?.scheduleAt || '',
        manual: false,
      })),
      ledgersDir: opts.ledgersDir,
      ledgerFile: ledgerPath,
      runId: timer.runId,
      deliverySpec: spec,
      sourcePlatforms: spec.platforms || [],
      dryRun: false,
    });
    timer.markStage('reserve', Date.now() - reserveT0);

    for (const r of resv.reserved || []) {
      reservationBySlot.set(r.slot, r);
    }
    const blockedSet = new Set();
    for (const s of resv.skipped_in_flight || []) {
      blockedSet.add(s.slot);
      dupSkipped.push({ slot: s.slot, label: labelOf(s.slot), status: s.status });
      log(`  ⏭ ${s.slot}：占用记录 status=${s.status}（在途或待核），跳过防重复`);
    }
    for (const b of resv.blocked_ambiguous || []) {
      blockedSet.add(b.slot);
      blockedSlots.push({ slot: b.slot, label: labelOf(b.slot), reason: b.reason });
      log(`  🔒 ${b.slot}：${b.reason}`);
    }
    if (blockedSet.size > 0) {
      for (let i = plan.length - 1; i >= 0; i--) {
        if (blockedSet.has(plan[i].slot)) plan.splice(i, 1);
      }
      if (!plan.length) {
        return {
          ok: true,
          exitCode: 0,
          code: 'NO_SLOTS',
          deliveryId,
          sourceId,
          run_id: timer.runId,
          timing: timer.snapshot(),
          dryRun: false,
          preflight: pf,
          plan: [],
          blocked_slots: blockedSlots,
          dup_skipped: dupSkipped,
          skipped_retired: skippedRetired,
          not_auto: notAutoSlots,
          results: [],
          logs,
        };
      }
    }
  }

  log('');
  log('════════════════════════════════════════════════════');
  log(` 待填单：${plan.map((x) => x.label).join('、')}`);
  log('════════════════════════════════════════════════════');
  log('');

  // ── 3. Partition Lanes & Print Schedule ─────────────────────────────────
  const ordered = [...plan].sort((a, b) => (b.measured || 60) - (a.measured || 60));
  const { apiLanes, exclusiveLanes, browserLanes } = partitionLanes(ordered, { useExclusive });
  // Inject the whole pair for offline tests so an absent mock never starts a real browser.
  const runners = opts._browserRunners ?? { runEgoScript, createChromeRunner };
  const chrome = browserEngine === 'chrome' && ordered.some((item) => !item.isApi)
    ? runners.createChromeRunner({ profile: chromeProfile, mode: opts.mode })
    : null;
  const runBrowser = chrome ? chrome.run : runners.runEgoScript;

  log(`  调度顺序：${ordered.map((x) => `${x.label}(${x.measured}s)`).join(' → ')}`);
  log(chrome ? '  Chrome 专属窗口串行填单，交人审核' :
    `  并发上限：${concurrency}${allParallel ? '（全并行：独占标记已忽略）' : ''}`);
  if (apiLanes.length) {
    log(
      `  ⚡ API 通道单独跑（不占浏览器并发额度）：${apiLanes.flat().map((x) => x.label).join('、')}`
    );
  }
  if (exclusiveLanes.length) {
    log(
      `  ⚠ 独占通道：${exclusiveLanes.flat().map((x) => x.label).join('、')}（不与其他平台并发）`
    );
  }
  const samePlatformLanes = [...browserLanes, ...exclusiveLanes].filter((l) => l.length > 1);
  if (samePlatformLanes.length) {
    log(
      `  ⚠ 同平台多条线串行（不并发）：${samePlatformLanes
        .map((l) => l.map((x) => x.label).join('+'))
        .join('、')}`
    );
  }
  log('');

  // Only restore a window for real browser execution, never for injected offline runners.
  if (!chrome && !checkOnly && !dryRun && !opts._runSlot && !opts._browserRunners && (browserLanes.length > 0 || exclusiveLanes.length > 0)) {
    try {
      const restore = spawnSync(
        'pwsh',
        ['-NoProfile', '-File', path.join(WORKSPACE, 'bin', 'ego-window-restore.ps1')],
        { cwd: WORKSPACE, windowsHide: true, encoding: 'utf8', timeout: 10000 }
      );
      if (restore.status === 0) {
        log('  ↻ ego lite 窗口已恢复可见（防「窗口最小化 → 填单集体假死」）');
        // 小于 1280×800 的窗口被调大了 / 想调没调成 —— 说出来：窗口太小是点击落空的头号原因
        for (const line of String(restore.stdout || '').split(/\r?\n/)) {
          if (/-> (RESIZED|RESIZE_FAILED)/.test(line)) log('  ↻ ego lite 窗口' + line.replace(/^\s*->\s*/, ' ').trim());
        }
      }
    } catch {
      /* non-fatal */
    }
  }

  // ── DRY-RUN ─────────────────────────────────────────────────────────────
  if (dryRun) {
    log('  ── DRY-RUN：下面这些命令**不会**执行 ──');
    for (const item of plan) {
      if (item.api) {
        const a = item.args;
        const argv = [
          'node',
          path.join(WORKSPACE, item.script),
          'push',
          '--media', a.media,
          '--body-file', a.bodyFile,
          '--count', String(a.count),
          '--source', a.source,
          '--content-key', a.contentKey,
          '--delivery', a.delivery,
          '--verify',
        ];
        if (item.title) argv.push('--title', item.title);
        log(`  · ${item.label}（API 通道）`);
        log(`      ${argv.join(' ')}`);
      } else if (item.apiLongform) {
        const a = item.args;
        const argv = [
          'node',
          path.join(WORKSPACE, item.script),
          'push',
          '--body-file', a.bodyFile,
          '--source', a.source,
          '--content-key', a.contentKey,
          '--delivery', a.delivery,
        ];
        if (a.cover) argv.push('--cover', a.cover);
        if (a.mediaDir) argv.push('--media-dir', a.mediaDir);
        if (item.title) argv.push('--title', item.title);
        if (a.digest) argv.push('--digest', a.digest);
        if (a['source-url']) argv.push('--source-url', a['source-url']);
        log(`  · ${item.label}（长文线 · API 通道）`);
        log(`      ${argv.join(' ')}`);
      } else if (chrome) {
        log(`  · ${item.label}（Chrome · review） ${item.script} space=${item.args.space}`);
      } else if (item.browserLongform) {
        log(`  · ${item.label}（长文线 · 浏览器通道 · ${item.channelNote}）`);
        log(`      ego-direct ${item.script} space=${item.args.space}`);
      } else {
        log(`  · ${item.label}（ego lite 通道${item.line === 'video' ? ' · 视频线' : ''}）`);
        log(`      ego-direct ${item.script} space=${item.args.space}`);
      }
    }
    log('');
    return {
      ok: true,
      exitCode: 0,
      code: 'DRY_RUN_OK',
      deliveryId,
      sourceId,
      dryRun: true,
      preflight: pf,
      plan: ordered.map((x) => ({
        key: x.key,
        slot: x.slot,
        line: x.line,
        label: x.label,
        isApi: x.isApi,
        transport: x.transport,
        exclusive: x.exclusive,
        measured: x.measured,
        script: x.script,
      })),
      lanes: {
        api: apiLanes.map((l) => l.map((x) => x.slot)),
        browser: browserLanes.map((l) => l.map((x) => x.slot)),
        exclusive: exclusiveLanes.map((l) => l.map((x) => x.slot)),
      },
      blocked_slots: blockedSlots,
      dup_skipped: dupSkipped,
      skipped_retired: skippedRetired,
      not_auto: notAutoSlots,
      results: [],
      logs,
    };
  }

  // ── 4. Run Slots (ego-direct for browser, node for API) ─────────────────
  async function runOne(item, attempt = 1) {
    let runItem = item;
    let runJobFile = item.args?.jobFile || '';
    let jobSpec = null;
    if (runJobFile && fs.existsSync(runJobFile)) {
      try {
        jobSpec = JSON.parse(fs.readFileSync(runJobFile, 'utf8'));
      } catch {
        jobSpec = null;
      }
      if (jobSpec && typeof jobSpec === 'object') {
        const nextReceipt = attemptPath(jobSpec.receipt_file, attempt);
        const nextJobFile = attemptPath(runJobFile, attempt);
        const transportChanged = Boolean(item.transport && jobSpec.transport !== item.transport);
        const attemptChanged = Number(jobSpec.attempt) !== Number(attempt);
        if (attemptChanged || nextReceipt !== jobSpec.receipt_file || nextJobFile !== runJobFile || transportChanged) {
          const targetJobFile = nextJobFile === runJobFile && attemptChanged
            ? runJobFile.replace(/\.json$/, `.attempt${attempt}.json`)
            : nextJobFile;
          const targetReceiptFile = nextReceipt === jobSpec.receipt_file && attemptChanged
            ? String(jobSpec.receipt_file || '').replace(/\.json$/, `.attempt${attempt}.json`)
            : nextReceipt;
          jobSpec = {
            ...jobSpec,
            attempt,
            receipt_file: targetReceiptFile,
            ...(item.transport ? { transport: item.transport } : {}),
          };
          // Never mutate attempt1.job.json; write a dedicated per-attempt job file on retry.
          if (targetJobFile !== runJobFile) {
            fs.mkdirSync(path.dirname(targetJobFile), { recursive: true });
            const tmpJob = `${targetJobFile}.tmp.${process.pid}.${Date.now()}`;
            fs.writeFileSync(tmpJob, JSON.stringify(jobSpec, null, 2) + '\n', 'utf8');
            fs.renameSync(tmpJob, targetJobFile);
            runJobFile = targetJobFile;
          }
          runItem = {
            ...item,
            args: {
              ...item.args,
              jobFile: runJobFile,
              ...(targetReceiptFile ? { receiptFile: targetReceiptFile } : {}),
            },
          };
        }
      }
      if (jobSpec?.assets?.video?.path) {
        const chk = verifyLargeAssetUnchanged(jobSpec.assets.video.path, {
          size: jobSpec.assets.video.bytes,
          mtimeMs: jobSpec.assets.video.mtimeMs,
        });
        if (!chk.ok) {
          return {
            ...runItem,
            attempt,
            receiptFile: jobSpec?.receipt_file || '',
            ok: false,
            code: 'BUNDLE_CHANGED',
            hardStop: false,
            spaceGone: false,
            sentUnconfirmed: false,
            resJson: null,
            secs: '0.0',
            sideEffect: 'none',
            failureClass: 'deterministic',
            gaps: [],
            error: chk.reason,
            raw: chk.reason,
            tail: chk.reason,
          };
        }
      }
    }

    if (typeof opts._runSlot === 'function') {
      const mockRes = await opts._runSlot(runItem, attempt);
      if (mockRes && typeof mockRes === 'object') {
        return {
          ...mockRes,
          attempt: mockRes.attempt ?? attempt,
          receiptFile: mockRes.receiptFile || jobSpec?.receipt_file || '',
        };
      }
      return mockRes;
    }

    const t0 = Date.now();
    const resultFile = runItem.args.resultFile;
    const attemptFile = attemptLogPath(resultFile, attempt);
    const scriptArgs = { ...runItem.args, resultFileAttempt: attemptFile };
    const timeoutMs = slotTimeoutMs({ line: item.line, bodyFile: item.args?.bodyFile, nativeUpload: isNativeUploadSlot(item.slot, item.line) });

    if (attemptFile) {
      try {
        fs.mkdirSync(path.dirname(attemptFile), { recursive: true });
        fs.writeFileSync(attemptFile, '', 'utf8');
      } catch {
        /* best-effort */
      }
    }

    if (item.api || item.apiLongform) {
      const a = item.args;
      const isGenericApi = item.key === 'youtube-video' || item.key === 'x-post' || /\/(youtube-video|x-post)\.mjs$/.test(String(item.script || ''));
      const argv = isGenericApi
        ? [path.join(WORKSPACE, item.script)]
        : [path.join(WORKSPACE, item.script), 'push'];
      if (runItem.args?.jobFile) argv.push('--job-file', runItem.args.jobFile);
      // API 驱动也落统一结果文件（失败归类 / 副作用等级 / 核验清单），和浏览器驱动同一套
      if (attemptFile) argv.push('--result-json', attemptFile.replace(/\.log$/, '.json'));
      if (isGenericApi) {
        argv.push('--mode', a.autoPublish ? 'auto' : 'review');
        if (dryRun) argv.push('--dry-run');
        if (a.video) argv.push('--video', a.video);
        if (a.bodyFile) argv.push('--body-file', a.bodyFile);
        if (item.title) argv.push('--title', item.title);
      } else if (item.api) {
        argv.push(
          '--media', a.media,
          '--body-file', a.bodyFile,
          '--count', String(a.count),
          '--source', a.source,
          '--content-key', a.contentKey,
          '--delivery', a.delivery,
          '--verify'
        );
        if (item.title) argv.push('--title', item.title);
      } else {
        argv.push(
          '--body-file', a.bodyFile,
          '--source', a.source,
          '--content-key', a.contentKey,
          '--delivery', a.delivery
        );
        if (a.cover) argv.push('--cover', a.cover);
        if (a.mediaDir) argv.push('--media-dir', a.mediaDir);
        if (item.title) argv.push('--title', item.title);
        if (a.digest) argv.push('--digest', a.digest);
        if (a['source-url']) argv.push('--source-url', a['source-url']);
      }

      const res = await new Promise((resolve) => {
        const child = spawn('node', argv, {
          cwd: WORKSPACE,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let firstOutputAt = null;
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }, timeoutMs);
        if (timer.unref) timer.unref();
        child.stdout.on('data', (d) => {
          if (firstOutputAt === null) firstOutputAt = Date.now();
          out += d.toString();
        });
        child.stderr.on('data', (d) => {
          if (firstOutputAt === null) firstOutputAt = Date.now();
          out += d.toString();
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            code: timedOut ? 124 : code ?? 1,
            timedOut,
            out,
            firstOutputAt,
          });
        });
      });

      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      const bootSecs =
        res.firstOutputAt === null ? null : ((res.firstOutputAt - t0) / 1000).toFixed(1);
      let parsed = {
        ...item,
        secs,
        bootSecs,
        ...parseSlotOutput({
          item,
          code: res.code,
          out: res.out,
          attemptFile,
          timedOut: res.timedOut,
          timeoutMs,
        }),
      };
      if (jobSpec?.receipt_file) {
        const rv = verifyReceipt(jobSpec.receipt_file, {
          runId: jobSpec.run_id,
          jobId: jobSpec.job_id,
          attempt: jobSpec.attempt,
          inputDigest: jobSpec.input_digest,
        });
        parsed = applyReceipt(parsed, rv);
      }
      return {
        ...parsed,
        attempt,
        receiptFile: jobSpec?.receipt_file || '',
      };
    }

    // Browser slots only. Official API jobs above retain their independent Node execution path.
    // R17-D1: 显式经 __OP_ARGS__ 透传 configPath / stateless / configFallback（EgoLite 不继承 process.env）
    let egoRes;
    try {
      const effStateless = scriptArgs.stateless ?? (process.env.OP_STATELESS === '1' || Boolean(opts.stateless));
      egoRes = await runBrowser({
        scriptPath: path.join(WORKSPACE, item.script),
        args: {
          ...scriptArgs,
          configPath: scriptArgs.configPath ?? configPaths.CONFIG_PATH,
          stateless: effStateless,
          configFallback: scriptArgs.configFallback ?? (process.env.OP_CONFIG_FALLBACK ?? ''),
          screenshot_dir: scriptArgs.screenshot_dir ?? screenshotDir({ stateless: Boolean(effStateless) }),
          publish_kit_home: scriptArgs.publish_kit_home ?? (process.env.PUBLISH_KIT_HOME || ''),
        },
        timeoutMs,
      });
    } catch (e) {
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      return {
        ...runItem,
        attempt,
        receiptFile: jobSpec?.receipt_file || '',
        ok: false,
        hardStop: false,
        spaceGone: false,
        sentUnconfirmed: false,
        resJson: null,
        usedSpace: '',
        reachedEnd: false,
        draftVerified: false,
        secs,
        bootSecs: null,
        space: '',
        spaceName: '',
        spaceHints: [],
        draftId: '',
        draftMediaId: '',
        draftCount: '',
        materialIds: [],
        imgCount: item.longform ? 0 : item.args.count || 0,
        // An interrupted Chrome host may already have changed the page. Preserve its attempt evidence.
        sideEffect: chrome && /^CHROME_(?:HOST_|DISCONNECTED)/.test(e.message)
          ? parseSlotOutput({ item, code: 1, out: '', attemptFile }).sideEffect
          : 'none',
        failureClass: classifyFailure(e.message || String(e)),
        error: e.message || String(e),
        gaps: [],
        raw: e.message || String(e),
        tail: e.message || String(e),
      };
    }

    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    let parsed = {
      ...item,
      secs,
      bootSecs: null,
      ...parseSlotOutput({
        item,
        code: egoRes.code,
        out: egoRes.out,
        attemptFile,
        timedOut: egoRes.timedOut,
        timeoutMs,
      }),
    };
    if (jobSpec?.receipt_file) {
      parsed = applyReceipt(parsed, verifyReceipt(jobSpec.receipt_file, {
        runId: jobSpec.run_id,
        jobId: jobSpec.job_id,
        attempt: jobSpec.attempt,
        inputDigest: jobSpec.input_digest,
      }));
    }
    // The guard can fail during handoff, after the driver already wrote a ready receipt.
    if (chrome && (egoRes.code !== 0 || egoRes.timedOut || /^CHROME_/.test(egoRes.out))) {
      const code = /^CHROME_[A-Z_]+/.exec(egoRes.out)?.[0] || 'CHROME_DRIVER_ERROR';
      return { ...parsed, attempt, receiptFile: jobSpec?.receipt_file || '', ok: false, hardStop: true, code,
        error: code + ' ' + (parsed.error || 'Chrome 交接失败，请人工核对当前页面，不要重试。') };
    }
    return { ...parsed, attempt, receiptFile: jobSpec?.receipt_file || '' };
  }

  /** 回执（= 结果文件的副本）校验：身份不对 → 判失败；对得上 → 带回清单 / 副作用 / 失败信息 */
  function applyReceipt(parsed, rv) {
    if (parsed.ok && !rv.ok) {
      return { ...parsed, ok: false, code: rv.code, error: rv.reason, failureClass: classifyFailure(rv.reason) };
    }
    const rec = rv.receipt || {};
    const recCode = String(rec.code || '');
    const recErr = String(rec.failure?.message || rec.error || '');
    return {
      ...parsed,
      code: recCode || parsed.code || '',
      reason: String(rec.reason || parsed.reason || ''),
      dryRun: Boolean(parsed.dryRun || rec.dryRun),
      error: parsed.ok ? parsed.error : (recErr || parsed.error),
      fieldsReport: rec.fields_report || parsed.fieldsReport,
      report: parsed.report || (rec.report && typeof rec.report.cleanForAuto === 'boolean' ? rec.report : parsed.report),
      sideEffect: parsed.sideEffect ?? (SIDE_EFFECTS.includes(rec.sideEffect) ? rec.sideEffect : undefined),
      failure: parsed.failure || (rec.failure?.message ? rec.failure : parsed.failure),
    };
  }

  /** 台账里存的清单紧凑版：一眼看出填了什么、缺什么 */
  function compactReport(r) {
    if (!r.report) return undefined;
    const rep = r.report;
    return {
      clean: Boolean(rep.cleanForAuto),
      filled: (rep.filled || []).map((x) => x.field),
      missing: (rep.skipped || []).map((x) => x.field),
      failed: (rep.failed || []).map((x) => `${x.field}(${x.reason})`),
      unverified: (rep.unverified || []).map((x) => `${x.field}(${x.reason})`),
      risks: (rep.risks || []).filter((x) => x.level !== 'info').map((x) => x.message),
      warnings: rep.warnings || [],
      summary: summarizeReport(rep),
    };
  }

  /**
   * 一个槽位的落账决定。成功看 outcome；没跑成按「失败归类 + 驱动上报的副作用等级」：
   *   environment → 回队列（pending，不锁槽），备注里带修法
   *   其余        → failed；副作用 none / draft 不锁槽，material / 没上报 留待核
   * （2026-12-22 以前靠日志正则猜有没有副作用 —— hasEvidence —— 猜错就把人锁在 ledger release 外面）
   */
  function buildSlotMutation(r) {
    const slot = r.slot || r.key;
    const nowIso = new Date().toISOString();
    const report = compactReport(r);
    // 清单不干净才把摘要写进备注；干净的只挂 report 字段
    const repNote = report && !report.clean ? `｜核验：${report.summary}` : '';
    // 内容已经离开页面（点过发送 / 已发布 / 已排期）：页面不在了，驱动的 ⚠ 告警是唯一记录 → 留在备注里
    const gapNote = r.gaps && r.gaps.length ? ` ⚠ 待人工补：${r.gaps.join('；')}` : '';
    if (isSentUnconfirmedResult(r)) {
      return {
        slot,
        label: r.label,
        line: r.line,
        status: 'sent_unconfirmed',
        note: (r.resJson?.noteExtra || '已点「发送」，未确认发出。') + gapNote + repNote,
        space: r.spaceName || '',
        spaceId: r.space || '',
        sideEffect: 'publish_clicked',
        report,
      };
    }
    if (r.ok) {
      const outcome = classifySlotOutcome(r);
      // 交到人手里的槽位：页面上有内容 = draft；公众号 API = 永久素材已传 + 草稿已建 = material
      const side = r.sideEffect ?? (r.api || r.apiLongform ? 'material' : 'draft');
      if (r.apiLongform) {
        return {
          slot,
          label: r.label,
          line: r.line,
          status: 'filled',
          filledAt: nowIso,
          note:
            `公众号长文已入草稿箱（news 类型，**整篇一条不分片**）。` +
            (r.draftId ? '草稿 media_id 尾号 …' + r.draftId + '。' : '') +
            (r.resJson?.noteExtra || r.noteExtra ? (r.resJson?.noteExtra || r.noteExtra) + '。' : '') +
            `终点=草稿箱，待人工在 mp.weixin.qq.com 核对后点「发表」。` +
            repNote,
          space: '',
          spaceId: '',
          sideEffect: side,
          report,
        };
      }
      if (r.api) {
        const apiCode = r.code || r.resJson?.code || '';
        const note =
          apiCode === 'API_DRY_RUN_READY'
            ? `官方 API review 预检就绪（API_DRY_RUN_READY，dry-run，未发送线上请求）` +
              (r.resJson?.reason ? `：${r.resJson.reason}。` : '。') +
              repNote
            : r.key === 'youtube-video' && apiCode === 'HANDOFF_READY'
              ? `YouTube 视频已暂存为 private（HANDOFF_READY${r.resJson?.videoId ? `，id=${r.resJson.videoId}` : ''}）。` + repNote
              : `官方 API newspic 贴图已入草稿箱（${r.imgCount} 图${r.draftId ? '，media_id 尾号 …' + r.draftId : ''}）。` +
                (r.draftVerified ? '草稿已独立核验在箱里。' : '') +
                (r.resJson?.noteExtra || r.noteExtra ? (r.resJson?.noteExtra || r.noteExtra) + '。' : '') +
                `终点=草稿箱，待人工在 mp.weixin.qq.com 核对后点发布。` +
                repNote;
        return {
          slot,
          label: r.label,
          line: r.line,
          status: 'filled',
          filledAt: nowIso,
          note,
          space: r.spaceName || '',
          spaceId: r.space || '',
          sideEffect: apiCode === 'API_DRY_RUN_READY' ? 'none' : side,
          report,
        };
      }
      if (outcome === 'scheduled' || outcome === 'published') {
        return {
          slot,
          label: r.label,
          line: r.line,
          status: outcome,
          scheduledAt: outcome === 'scheduled' ? r.resJson?.scheduleAt || nowIso : undefined,
          publishedAt: outcome === 'published' ? nowIso : undefined,
          note: (r.resJson?.noteExtra || '已自动发布。') + gapNote + repNote,
          space: r.spaceName || '',
          spaceId: r.space || '',
          sideEffect: 'publish_clicked',
          report,
        };
      }
      // 交人（ready）：非自动发布的槽位，或自动发布被闸门拦下（清单不干净 / 点前出错）
      const why = r.declined
        ? r.declined === 'report'
          ? '核验清单不干净，没有自动发布'
          : r.declined === 'schedule'
            ? '定时排期阻断，禁止降级为立即发布'
            : r.declined === 'error'
              ? `自动发布前出错（${r.error || ''}），没有点`
              : '没有自动发布'
        : '';
      const tailNote =
        r.browserLongform && r.key === 'wechat-article'
          ? `公众号长文已用**网页通道**填单（${r.channelNote || '正文超 API 硬上限'}；html-paste + wenyan HTML）。`
          : r.longform
            ? 'ego lite 已填单（长文线，整篇一篇不分期）。'
            : r.line === 'video'
              ? 'ego lite 已填单（视频线）。'
              : `ego lite 已填单（${r.imgCount} 张图）。`;
      return {
        slot,
        label: r.label,
        line: r.line,
        status: 'filled',
        filledAt: nowIso,
        note:
          (chrome ? tailNote.replace('ego lite', 'Chrome') : tailNote) +
          `停在「发布」前${why ? `（${why}）` : ''}。空间 ${r.spaceName || ''}（spaceId=${r.space}）。` +
          (r.resJson?.noteExtra || r.noteExtra ? (r.resJson?.noteExtra || r.noteExtra) + '。' : '') +
          '待人工核对后点击发布。' +
          repNote,
        space: r.spaceName || '',
        spaceId: r.space || '',
        sideEffect: side,
        report,
      };
    }

    // ── 没跑成 ──────────────────────────────────────────────────────────
    const msg = r.hardStop
      ? '空间归用户（ego 硬停止）'
      : r.spaceGone
        ? '空间已被回收（task space not found）'
        : r.error || '未知原因';
    const cls = r.hardStop || r.spaceGone ? 'environment' : r.failureClass || classifyFailure(msg);
    // 没上报的副作用：浏览器驱动一有内容落盘就上报 → 没上报 = 页面是空的；
    // API 驱动被中途杀掉时来不及上报 → 按「不知道」处理（保留待核，不自动重跑）。
    const side = r.sideEffect ?? (r.api || r.apiLongform ? 'unknown' : 'none');
    const sideNote =
      side === 'material'
        ? '。⚠ 永久素材已上传（占素材库配额），重跑前先去后台素材管理核对'
        : side === 'unknown'
          ? '。⚠ 副作用没上报（进程被中途杀掉），重跑前先去平台核对有没有半截草稿'
          : '';
    if (cls === 'environment') {
      return {
        slot,
        label: r.label,
        line: r.line,
        status: 'pending',
        note: `没跑成（环境）：${msg} —— 已回队列、未锁槽。${environmentHint(msg, browserEngine)}${sideNote}`,
        space: '',
        spaceId: r.space || '',
        sideEffect: side,
        report,
      };
    }
    const clsLabel = cls === 'transient' ? '偶发' : '驱动或内容侧';
    return {
      slot,
      label: r.label,
      line: r.line,
      status: 'failed',
      note: `填单失败（${clsLabel}）：${msg}${sideNote}`,
      space: '',
      spaceId: r.space || '',
      sideEffect: side,
      report,
    };
  }

  let ledgerWriteOk = true;
  function persistSingleSlot(r) {
    const m = buildSlotMutation(r);
    const resv = reservationBySlot.get(m.slot);
    const pT0 = Date.now();
    const settled = settleSlotAtomic({
      sourceId,
      deliveryId,
      slotKey: m.slot,
      label: m.label,
      line: m.line,
      status: m.status,
      note: m.note,
      space: m.space,
      spaceId: m.spaceId,
      filledAt: m.filledAt,
      scheduledAt: m.scheduledAt,
      publishedAt: m.publishedAt,
      reservationId: resv?.reservation_id,
      // 槽位锁的去留只看驱动上报的副作用等级（没上报 = undefined → 保留待核）
      sideEffect: m.sideEffect === 'unknown' ? undefined : m.sideEffect,
      report: m.report,
      artifacts: {
        material_ids: r.materialIds || [],
        draft_media_id: r.draftMediaId || '',
        space_id: r.space || '',
        space_name: r.spaceName || '',
        result_file: attemptJsonPath(r) || '',
      },
      ledgerFile: ledgerPath,
      ledgersDir: opts.ledgersDir,
      runId: timer.runId,
    });
    r.ledgerStatus = settled.status;
    timer.markSlotEvent(m.slot, { persist_ms: Date.now() - pT0 });
    if (!settled.ok) ledgerWriteOk = false;
  }

  function attemptJsonPath(r) {
    try {
      return attemptLogPath(r.args?.resultFile, r.attempt || 1).replace(/\.log$/, '.json');
    } catch {
      return '';
    }
  }

  const isStatelessRun = Boolean(opts.stateless || process.env.OP_STATELESS === '1');
  const results = [];

  async function runBatch(lanes, conc, { stagger = false } = {}) {
    if (!lanes.length) return;
    const queue = [...lanes];
    const workers = Array.from(
      { length: Math.min(conc, lanes.length) },
      async (_, workerIdx) => {
        if (stagger && workerIdx > 0) {
          await new Promise((res) => setTimeout(res, workerIdx * STAGGER_MS));
        }
        while (queue.length) {
          const lane = queue.shift();
          for (const item of lane) {
            log(`  … ${item.label} 开始`);
            const resv = reservationBySlot.get(item.slot);
            if (resv && item.args?.resultFile) {
              const intentPath = item.args.resultFile.replace(/\.log$/, '.attempt1.intent.json');
              try {
                fs.mkdirSync(path.dirname(intentPath), { recursive: true });
                fs.writeFileSync(
                  intentPath,
                  JSON.stringify(
                    {
                      run_id: timer.runId,
                      reservation_id: resv.reservation_id,
                      job_id: resv.job_id,
                      attempt: 1,
                      slot: item.slot,
                      key: item.key,
                      started_at: new Date().toISOString(),
                    },
                    null,
                    2
                  ),
                  'utf8'
                );
              } catch {
                /* best effort */
              }
              markReservationInFlight({
                reservationId: resv.reservation_id,
                attempt: 1,
                intent: intentPath,
                ledgersDir: opts.ledgersDir,
                ledgerFile: ledgerPath,
              });
            }

            const summarizeAttempt = (res, fallbackAttempt) => ({
              attempt: Number(res.attempt || fallbackAttempt) || 1,
              ok: Boolean(res.ok),
              code: res.code || res.resJson?.code || '',
              transport: res.transport || item.transport || '',
              sideEffect: res.sideEffect || '',
              ...(res.ok
                ? {}
                : {
                    failureClass: res.failureClass || 'deterministic',
                    error: res.error || '',
                  }),
              secs: Number(res.secs) || 0,
              receipt_file: res.receiptFile || '',
            });
            const attachAttemptMeta = (res, history) => {
              res.attemptHistory = [...history];
              res.attemptReceipts = history.map((h) => h.receipt_file).filter(Boolean);
              if (!res.receiptFile && history.length) {
                res.receiptFile = history[history.length - 1].receipt_file || '';
              }
              return res;
            };

            timer.startSlot(item.slot);
            let r = await runOne(item, 1);
            r.attempt = r.attempt || 1;
            const attemptHistory = [summarizeAttempt(r, 1)];
            const firstAttemptError = attemptHistory[0]?.error || '';
            let totalSecs = parseFloat(r.secs) || 0;
            let nextAttempt = 2;

            // Terminal guard: NEVER auto-retry sent_unconfirmed
            if (isSentUnconfirmedResult(r)) {
              r.sentUnconfirmed = true;
              r.ok = true;
              attachAttemptMeta(r, attemptHistory);
              timer.finishSlot(item.slot, { outcome: 'sent_unconfirmed' });
              persistSingleSlot(r);
              results.push(r);
              log(`  ❓ ${item.label} ${r.secs}s → 已点发送待核对（终态，不重试）`);
              continue;
            }

            // Runtime degrade: API longform length failure -> browser fallback (only when 0 draft created & not timed out)
            if (
              !r.ok &&
              item.apiLongform &&
              item.browserArgs &&
              !r.draftMediaId &&
              !r.draftId &&
              !r.timedOut &&
              r.code !== 'RECEIPT_MISMATCH' &&
              !/timed out|timeout|ETIMEDOUT/i.test(String(r.error || r.raw || ''))
            ) {
              const lenFail = isLengthFailure(r.raw || '');
              if (lenFail.degrade) {
                const fb = LONGFORM_BROWSER_FALLBACK[item.key];
                const fbItem = {
                  ...item,
                  apiLongform: false,
                  isApi: false,
                  transport: chrome ? 'chrome' : 'ego-lite',
                  browserLongform: true,
                  script: fb.script,
                  args: {
                    ...item.browserArgs,
                    spaceId: undefined,
                  },
                };
                log(`  … ${item.label}：API 通道撞墙（${lenFail.why}）→ 自动改走浏览器通道重跑 1 次`);
                if (!opts._runSlot) {
                  await new Promise((res) =>
                    setTimeout(res, 5000 + Math.floor(Math.random() * 3000))
                  );
                }
                const fbAttempt = nextAttempt++;
                const r2 = await runOne(fbItem, fbAttempt);
                r2.attempt = r2.attempt || fbAttempt;
                attemptHistory.push(summarizeAttempt(r2, fbAttempt));
                totalSecs += parseFloat(r2.secs) || 0;
                r2.degraded = true;
                r2.retried = true;
                r2.retries = attemptHistory.length - 1;
                r2.firstError = firstAttemptError;
                r2.secs = totalSecs.toFixed(1);
                r2.noteExtra =
                  `API 通道因正文长度失败（${lenFail.why}）→ 自动降级到浏览器通道（${fb.mode}）` +
                  (r2.ok ? '后成功' : '，仍失败') +
                  (r2.ok
                    ? '。⚠ 若 API 那次已上传封面，素材库会多占 1 条永久配额 → 请去后台素材管理核对'
                    : '');
                r = r2;
                if (isSentUnconfirmedResult(r)) {
                  r.sentUnconfirmed = true;
                  r.ok = true;
                  attachAttemptMeta(r, attemptHistory);
                  timer.finishSlot(item.slot, { outcome: 'sent_unconfirmed' });
                  persistSingleSlot(r);
                  results.push(r);
                  log(`  ❓ ${item.label} ${r.secs}s → 已点发送待核对（终态，不重试）`);
                  continue;
                }
              }
            }

            // ── 自动重跑（2026-12-22）：只重跑「偶发失败 + 驱动明确上报副作用 none / draft」的槽位 ──
            //   WP0 当初一律不重试，是因为不知道失败前动没动平台；现在副作用由驱动显式上报：
            //   none / draft（页面上没有不可逆的东西）重跑是安全的；material / publish_clicked / 没上报一律不重跑。
            //   超时被杀的也不自动重跑（一次就是好几分钟，人看一眼再决定）。
            let attemptNo = nextAttempt;
            while (
              !r.ok &&
              !(chrome && !item.isApi) &&
              !r.timedOut &&
              !isSentUnconfirmedResult(r) &&
              r.failureClass === 'transient' &&
              (r.sideEffect === 'none' || r.sideEffect === 'draft') &&
              attemptNo <= MAX_AUTO_RETRY + 1
            ) {
              log(
                `  ↻ ${item.label}：偶发失败（${r.error}），副作用=${r.sideEffect} → 自动重跑（第 ${attemptNo - 1}/${MAX_AUTO_RETRY} 次）`
              );
              if (!opts._runSlot) {
                await new Promise((res) => setTimeout(res, 4000 + Math.floor(Math.random() * 3000)));
              }
              if (resv) {
                markReservationInFlight({
                  reservationId: resv.reservation_id,
                  attempt: attemptNo,
                  ledgersDir: opts.ledgersDir,
                  ledgerFile: ledgerPath,
                });
              }
              const curAttempt = attemptNo++;
              r = await runOne(item, curAttempt);
              r.attempt = r.attempt || curAttempt;
              attemptHistory.push(summarizeAttempt(r, curAttempt));
              totalSecs += parseFloat(r.secs) || 0;
              r.retried = true;
              r.retries = attemptHistory.length - 1;
              r.firstError = firstAttemptError;
              if (isSentUnconfirmedResult(r)) break;
            }
            if (r.retried) r.secs = totalSecs.toFixed(1);
            attachAttemptMeta(r, attemptHistory);

            timer.finishSlot(item.slot, {
              outcome: r.ok ? classifySlotOutcome(r) : 'failed',
              blockReason: r.ok ? '' : r.error,
            });
            persistSingleSlot(r);
            results.push(r);
            log(`  ${r.ok ? '✓' : '✗'} ${item.label} ${r.secs}s ${r.ok ? '' : '→ ' + r.error}${r.ledgerStatus ? ` [${isStatelessRun ? '状态' : '台账'} ${r.ledgerStatus}]` : ''}`);
          }
        }
      }
    );
    await Promise.all(workers);
  }

  const wallStart = Date.now();
  try {
    await Promise.all([
      runBatch(browserLanes, chrome ? 1 : concurrency, { stagger: true }),
      runBatch(apiLanes, Math.max(1, apiLanes.length), { stagger: false }),
    ]);
    if (exclusiveLanes.length) {
      log('');
      log('  ── 独占通道开始（串行，避免并发掉图）──');
      await runBatch(exclusiveLanes, 1, { stagger: false });
    }
  } finally {
    await chrome?.close();
  }
  const wallSecs = ((Date.now() - wallStart) / 1000).toFixed(1);
  timer.markStage('execute', Date.now() - wallStart);

  // ── 4.5 In-process WeChat draft verify check (WP0: NEVER auto-rebuild draft) ─
  for (const r of results) {
    if (!r.api || r.apiLongform || !r.draftMediaId) continue;
    if (r.ok && r.draftVerified) {
      log(`  ✓ 公众号草稿进程内核验通过（…${r.draftMediaId.slice(-6)}）`);
      continue;
    }
    if (r.ok && !r.draftVerified && !/DRAFT_VERIFY:\s*not_found/i.test(r.raw || '')) {
      continue;
    }

    log('  ⚠ 公众号草稿核验失败：push 回包成功但草稿箱查无记录 → 禁止自动重建，保留素材 ID 供人工核对');
    r.ok = false;
    r.needsVerify = true;
    r.error = r.materialIds.length
      ? `草稿核验未确认（media_id=…${r.draftMediaId.slice(-6)}），禁止自动重建；已保留 ${r.materialIds.length} 个素材 ID`
      : '草稿核验未确认且无素材 ID 记录，禁止自动重建';
    r.noteExtra = r.materialIds.length
      ? `DRAFT_VERIFY=not_found；保留 materialIds=${r.materialIds.join(',')}，请人工去 mp.weixin.qq.com 核对`
      : 'DRAFT_VERIFY=not_found，请人工去 mp.weixin.qq.com 核对';
    persistSingleSlot(r);
  }

  // ── 4.6 Failure Diagnosis: run channel-probe ONLY when a browser slot failed ─
  const failed = results.filter((r) => !r.ok);
  const browserFailed = failed.filter((r) => !r.api && !r.apiLongform && !r.isApi && !isSentUnconfirmedResult(r));
  const browserTotal = results.filter((r) => !r.api && !r.apiLongform && !r.isApi && !isSentUnconfirmedResult(r)).length;
  let probeSummary = null;

  // P0 提速（2026-12-26，审计 §2.2-4 / R10 P2-B 落地）：单槽偶发失败不再白烧 60s 通道探针。
  // 触发收紧为：浏览器槽失败 ≥2，或全部浏览器槽都失败（多槽同坏才大概率是通道环境问题）。
  // 单槽失败时失败原因已经在该槽 report 里，直接看即可。
  const probeWorthy = browserFailed.length >= 2 || (browserTotal > 0 && browserFailed.length === browserTotal);
  if (!chrome && probeWorthy && !opts.skipProbe) {
    log('');
    log('  ── 失败诊断：跑一次通道探针（只探测，不填单）──');
    let probeOut = '';
    try {
      if (typeof opts._probeRunner === 'function') {
        const pr = await opts._probeRunner();
        probeOut = pr?.out || '';
      } else {
        const effStateless = process.env.OP_STATELESS === '1' || Boolean(opts.stateless);
        const pr = await runners.runEgoScript({
          scriptPath: path.join(TOOLS, 'channel-probe.mjs'),
          args: {
            configPath: configPaths.CONFIG_PATH,
            stateless: effStateless,
            configFallback: process.env.OP_CONFIG_FALLBACK ?? '',
            screenshot_dir: screenshotDir({ stateless: Boolean(effStateless) }),
            publish_kit_home: process.env.PUBLISH_KIT_HOME || '',
          },
          timeoutMs: 60_000,
        });
        probeOut = pr.out || '';
      }
    } catch (e) {
      probeOut = e.message || String(e);
    }
    const line = probeOut.match(/CHANNEL_PROBE:.*/)?.[0] || '（探针没有输出）';
    log(`     ${line}`);
    let verdict = 'unknown';
    if (/nav=ok/.test(line) && /eval=ok/.test(line) && !/shot=ok/.test(line)) {
      verdict = 'shot_only';
      log('     判定：**只有截图坏了** → 填单判据全在 DOM，不影响填单 → 可以直接重跑。');
    } else if (!/nav=ok/.test(line)) {
      verdict = 'channel_down';
      log('     判定：**通道整体不可用** → 先修环境（版本/登录态/ego lite），别再重跑。');
    } else {
      verdict = 'platform_error';
      log('     判定：通道本身是通的 → 失败多半是平台侧（登录态/入口改版），看上面的具体报错。');
    }
    log(`     受影响平台：${browserFailed.map((r) => r.label).join('、')}`);
    probeSummary = { line, verdict, affected: browserFailed.map((r) => r.slot) };
  }

  // ── 5. Serialized Post-Lock Ledger Git Commit (per-slot already settled) ─
  const persistT0 = Date.now();
  if (!ledgerWriteOk) {
    logErr(
      `  ✗ 台账里没有投递单「${deliveryId}」→ 填单结果没能写进台账。请先受理（publish-review）再重跑。`
    );
  }
  if (results.length > 0 && ledgerWriteOk) {
    await commitLedgerIfEnabled({
      file: ledgerPath,
      message: `chore(ledger): update ${sourceId}/${deliveryId}`,
    });
  }
  timer.markStage('ledger_persist', Date.now() - persistT0);

  // ── 6. Summary ──────────────────────────────────────────────────────────
  const ok = results.filter((r) => r.ok);
  const total = results.reduce((a, r) => a + (parseFloat(r.secs) || 0), 0);
  const bootTotal = results.reduce((a, r) => a + (r.bootSecs ? parseFloat(r.bootSecs) : 0), 0);
  const retried = results.filter((r) => r.retried);
  // 核验清单不干净的槽位（有字段给了没填上 / 没核验 / 缺必填项 / blocker 风险）；
  // 没有清单的结果才退回看日志里的 ⚠ 行
  const dirty = results.filter((r) => r.ok && r.report && !r.report.cleanForAuto);
  const withGaps = results.filter((r) => r.ok && !r.report && r.gaps && r.gaps.length);
  const notClean = dirty.length + withGaps.length;
  // 没跑成、但已回队列（环境类失败，没锁槽）
  const returned = results.filter((r) => !r.ok && r.ledgerStatus === 'pending');
  const ledgerNote = (r) => {
    if (!r.ledgerStatus) return '';
    const side = r.sideEffect ? `（副作用 ${r.sideEffect}）` : '';
    if (r.ledgerStatus === 'pending') {
      return isStatelessRun
        ? `已回队列${side} —— 修好环境直接重跑`
        : `已回队列、未锁槽${side} —— 修好环境直接重跑`;
    }
    if (r.ledgerStatus === 'failed') {
      if (r.sideEffect === 'none' || r.sideEffect === 'draft') {
        return isStatelessRun
          ? `failed${side} —— 修正后直接重新 submit`
          : `failed、未锁槽${side} —— 可直接重跑`;
      }
      return isStatelessRun
        ? `failed、待核${side} —— 请查看该槽位 error 与 receipt_paths，修正后重新 submit`
        : `failed、待核${side} —— 先去平台核对，再 op ledger release 或 confirm`;
    }
    return `${r.ledgerStatus}${side}`;
  };

  log('');
  log('════════════════════════════════════════════════════');
  log(' 汇总');
  log('════════════════════════════════════════════════════');
  for (const r of results) {
    const outcome = classifySlotOutcome(r);
    const slotCode = String(r.code || r.resJson?.code || '');
    const where = r.ok
      ? slotCode === 'API_DRY_RUN_READY'
        ? 'API 请求预览（dry-run，不发帖、零副作用）'
        : r.key === 'youtube-video' && slotCode === 'HANDOFF_READY'
          ? 'YouTube 私密态（privacyStatus=private，不公开）'
          : r.apiLongform
            ? '草稿箱（长文整篇）'
            : r.api
              ? `草稿箱（${r.imgCount} 图）`
              : outcome === 'scheduled'
                ? `已排期 ${r.resJson?.scheduleAt || ''}`
                : outcome === 'published'
                  ? '已自动发布'
                  : outcome === 'sent_unconfirmed'
                    ? '已点发送·待核对'
                    : `空间 ${r.spaceName || ''}（id=${r.space}）`
      : r.error;
    const isDirty = dirty.includes(r) || withGaps.includes(r);
    const mark = !r.ok
      ? '❌'
      : outcome === 'sent_unconfirmed'
        ? '❓'
        : isDirty
          ? '⚠️'
          : '✅';
    const boot = r.bootSecs ? ` 启动${r.bootSecs}s` : '';
    const bootWarn = r.bootSecs && parseFloat(r.bootSecs) >= 10 ? ' ⚠' : '';
    const rt = r.retried ? ` ↺重试${r.retries ? ' ' + r.retries + ' 次' : ''}` : '';
    log(`  ${mark} ${r.label.padEnd(6, '　')} ${String(r.secs).padStart(6)}s${boot}${bootWarn}${rt}  ${where}`);
    // 每槽一张清单：先说问题（没填上 / 没核验 / 风险），再说填了什么
    if (r.ok && r.report) {
      const line = summarizeReport(r.report);
      if (line) log(`        · 核验：${line}`);
    } else if (r.ok && r.gaps && r.gaps.length) {
      for (const g of r.gaps) log(`        · 缺项：${g}`);
    }
    if (!r.ok) {
      const ln = ledgerNote(r);
      if (ln) log(`        · ${isStatelessRun ? '状态' : '台账'}：${ln}`);
      if (r.retries) log(`        · 首轮错误：${r.firstError}`);
    }
    if (r.retried && r.noteExtra) {
      log(`        · ${r.noteExtra}`);
    }
    if (!r.ok && r.tail) {
      log('        ── 子进程输出（末 12 行）──');
      for (const l of String(r.tail).split('\n').slice(-12)) {
        if (l.trim()) log(`        │ ${l.trim()}`);
      }
    }
  }
  log('');
  log(`  串行合计（各平台耗时相加）: ${total.toFixed(1)}s`);
  log(`  实际墙钟（真跑的墙钟）  : ${wallSecs}s   ← 省下的就是它`);
  if (bootTotal > 1) {
    const slow = results.filter((r) => r.bootSecs && parseFloat(r.bootSecs) >= 10);
    log(
      `  启动等待合计（ego 接入）: ${bootTotal.toFixed(1)}s` +
        (slow.length ? `   ⚠ ${slow.map((r) => `${r.label}=${r.bootSecs}s`).join('、')}（ego 侧慢，非脚本问题）` : '')
    );
  }
  if (retried.length) {
    log(`  ↺ 重试槽位 ${retried.length} 个：${retried.map((r) => r.label).join('、')}   ← 首轮失败各多耗一整轮时间`);
  }
  log(
    `  成功 ${ok.length} / ${results.length}` +
      (notClean ? `（其中 ${notClean} 个**清单不干净**，见上 ⚠️）` : '') +
      (returned.length ? `；${returned.length} 个已回队列（环境问题，未锁槽）` : '')
  );

  const autoDone = ok.filter((r) => {
    const o = classifySlotOutcome(r);
    return o === 'published' || o === 'scheduled';
  });
  const needCheck = ok.filter((r) => classifySlotOutcome(r) === 'sent_unconfirmed');
  const manual = ok.filter((r) => classifySlotOutcome(r) === 'ready');

  if (ok.length) {
    if (autoDone.length) {
      log('');
      log(`  ✅ 已自动交割 ${autoDone.length} 个平台 —— **不用再点「发布」**：`);
      for (const r of autoDone) {
        const j = r.resJson || {};
        const how =
          classifySlotOutcome(r) === 'scheduled'
            ? `已排期 ${j.scheduleAt}，平台到点自动发`
            : '已点「发布」并发出';
        log(`     · ${r.label} → ${how}`);
      }
    }
    if (needCheck.length) {
      log('');
      log(`  ❓ ${needCheck.length} 个平台**已点发送但没能确认发出** —— 去平台看一眼确认，**不要重复点**：`);
      for (const r of needCheck) {
        log(`     · ${r.label} → 到平台首页确认到底发出去没有`);
      }
    }
    if (manual.length) {
      const apiPreviews = manual.filter((r) => String(r.code || r.resJson?.code || '') === 'API_DRY_RUN_READY');
      const actionManual = manual.filter((r) => !apiPreviews.includes(r));
      const hasBrowserManual = actionManual.some((r) => !r.api && !r.apiLongform);
      if (apiPreviews.length) {
        log('');
        log(`  ✅ 已生成 ${apiPreviews.length} 个零副作用 API 请求预览（无需点击发布、无配额消耗）：`);
        for (const r of apiPreviews) {
          log(`     · ${r.label} → 仅生成 API 请求预览（dry-run，未发帖、零副作用）；可查看 receipt_paths 里的回执文件。`);
        }
      }
      if (actionManual.length) {
        log('');
        log(`  👉 现在请逐个核对并点「发布」（${actionManual.length} 个）：`);
        for (const r of actionManual) {
          const isWechatSlot = r.key === 'wechat' || r.key === 'wechat-article';
          if (r.key === 'youtube-video') {
            log(
              `     · ${r.label} → YouTube Studio 核对私密视频（privacyStatus=private，未公开；确认无误后再改为公开）`
            );
          } else if (r.apiLongform && isWechatSlot) {
            log(
              `     · ${r.label} → 草稿箱（mp.weixin.qq.com「内容管理-草稿」），长文**整篇一条**（不分片、不带「（N/M）」）`
            );
          } else if (chrome && !r.api && !r.isApi) {
            log(`     · ${r.label} → 在专属 Chrome 窗口核对并人工提交（${r.spaceName || r.slot}）`);
          } else if (r.browserLongform && r.key === 'wechat-article') {
            log(
              `     · ${r.label} → ego lite 空间 ${r.spaceName || ''}（id=${r.space}）的 mp 编辑器，点「发表」（正文已用 wenyan HTML 粘贴）`
            );
            log('       ⚠ 封面是**永久素材**（占 1 条素材库配额）；正文图走 media/uploadimg，不占永久素材配额。');
          } else if (r.api && isWechatSlot) {
            log(`     · ${r.label} → 草稿箱（mp.weixin.qq.com「内容管理-草稿」），${r.imgCount} 图`);
            if (r.imgCount > 0 || (Array.isArray(r.materialIds) && r.materialIds.length > 0)) {
              log(
                `       ⚠ 这 ${r.imgCount || r.materialIds.length} 张是**永久素材**，已占素材库配额；这期不发的话要去后台删草稿+素材。`
              );
            }
          } else if (r.api) {
            log(`     · ${r.label} → API 已就绪（请查看回执文件确认结果）。`);
          } else {
            log(`     · ${r.label} → 空间 ${r.spaceName}（spaceId=${r.space}）`);
            if (!r.spaceName || !r.space) {
              log('       ⚠️ **空间没记上** —— 到 ego lite 窗口里按平台找到对应的投稿页人工点发布。');
              for (const h of r.spaceHints || []) log(`          · 原始输出：${h.trim()}`);
            }
          }
        }
      }
      if (notClean) {
        log('');
        log(`  ⛔ ${notClean} 个平台**核验清单不干净**（上面的「核验」行）—— 补齐前别点发布：`);
        log('     · 内容本身的问题（标题超长 / 缺图 / 缺封面…）→ 改上游内容项目里的 publish.json 后重交；');
        if (isStatelessRun) {
          log('        修正 publish.json 后直接重新执行 submit。');
        } else {
          log('        已交人的槽位要先 publish-kit ledger release 解锁。');
        }
        log('     · 实在补不了 → 直接在页面上手动补完再点发布。');
      }
      if (hasBrowserManual) {
        log('  ⚠️ 表单内容只在页面内存里，**别刷新**；各平台「发布」别同时按，隔开 20 分钟。');
        log('  📋 审核就在这一步做：逐个平台看一遍（内容/图/话题/AI 声明），确认无误再点。');
      }
    } else if (notClean) {
      log('');
      log(`  ⛔ ${notClean} 个平台**核验清单不干净**（上面的「核验」行）—— 内容已经交割出去了，缺项只能去平台后台补`);
    }
  }
  log('════════════════════════════════════════════════════');

  const hasFailures = failed.length > 0 || !ledgerWriteOk;
  let exitCode = 0;
  let code = 'OK';
  if (hasFailures) {
    const hasCredMissing = failed.some(
      (r) => String(r.code || r.resJson?.code || '') === 'CREDENTIALS_REQUIRED'
    );
    const hasBrowserLogin = failed.some((r) => {
      if (String(r.code || r.resJson?.code || '') === 'CREDENTIALS_REQUIRED') return false;
      const cleaned = `${r.error || ''} ${r.raw || ''}`.replace(/登录态正常|已登录/g, '');
      return /未登录|登录已失效|登录失效|请.*登录|需要登录|扫码登录|login_required|auth_expired|\/login\b|\/signin\b|passport\./i.test(
        cleaned
      );
    });
    if (probeSummary?.verdict === 'channel_down' || results.some((r) => /ego-browser executable not found/i.test(r.error || ''))) {
      exitCode = 30;
      code = 'CHANNEL_DOWN';
    } else if (hasBrowserLogin) {
      exitCode = 10;
      code = 'LOGIN_REQUIRED';
    } else if (hasCredMissing) {
      // Wave 6D (F2): NEVER mislabel API CREDENTIALS_REQUIRED as browser LOGIN_REQUIRED
      exitCode = 10;
      code = 'CREDENTIALS_REQUIRED';
    } else {
      exitCode = 20;
      code = ok.length > 0 ? 'PARTIAL_FAILURE' : 'SLOT_FAILED';
    }
  }

  return {
    ok: !hasFailures,
    exitCode,
    code,
    deliveryId,
    sourceId,
    run_id: timer.runId,
    timing: timer.snapshot(),
    dryRun: false,
    wallSecs: Number(wallSecs),
    preflight: pf,
    probe: probeSummary,
    blocked_slots: blockedSlots,
    dup_skipped: dupSkipped,
    skipped_retired: skippedRetired,
    not_auto: notAutoSlots,
    results: results.map((r) => ({
      key: r.key,
      slot: r.slot,
      label: r.label,
      line: r.line,
      isApi: r.isApi,
      transport: r.transport,
      ok: r.ok,
      code: r.code || r.resJson?.code || '',
      reason: r.reason || r.resJson?.reason || '',
      dryRun: Boolean(r.dryRun || r.resJson?.dryRun),
      outcome: r.ok ? classifySlotOutcome(r) : 'failed',
      sentUnconfirmed: isSentUnconfirmedResult(r),
      secs: Number(r.secs) || 0,
      space: r.space || '',
      spaceName: r.spaceName || '',
      draftId: r.draftId || '',
      draftVerified: Boolean(r.draftVerified),
      gaps: r.gaps || [],
      // 核验清单（紧凑版，和台账里存的同一份）/ 全量清单（机器可读，cleanForAuto + reasons + 逐字段；
      // R8 D1：信封 slot_reports 要的是这份，紧凑版只够人看）/ 副作用等级 / 失败归类 / 台账落点
      report: compactReport(r),
      report_full:
        r.report && typeof r.report.cleanForAuto === 'boolean' ? r.report : undefined,
      sideEffect: r.sideEffect || '',
      declined: r.declined || '',
      ledgerStatus: r.ledgerStatus || '',
      failure: r.ok ? null : { class: r.failureClass || 'deterministic', message: r.error || '' },
      attempt: r.attempt || 1,
      attempts: r.attempt || 1,
      retried: Boolean(r.retried),
      // 自动重跑了几次、首轮错在哪（只读 JSON 的调用方据此说清「重试 N 次才成」）
      retries: r.retried ? r.retries || 0 : 0,
      first_error: r.retried ? r.firstError || '' : '',
      receipt_file: r.receiptFile || '',
      attempt_receipts: Array.isArray(r.attemptReceipts) && r.attemptReceipts.length
        ? r.attemptReceipts
        : r.receiptFile ? [r.receiptFile] : [],
      ...(Array.isArray(r.attemptHistory) && r.attemptHistory.length
        ? { attempt_history: r.attemptHistory }
        : {}),
      degraded: Boolean(r.degraded),
      error: r.error || '',
    })),
    summary: {
      total: results.length,
      succeeded: ok.length,
      failed: failed.length,
      autoPublished: autoDone.filter((r) => classifySlotOutcome(r) === 'published').map((r) => r.slot),
      scheduled: autoDone.filter((r) => classifySlotOutcome(r) === 'scheduled').map((r) => r.slot),
      waitHuman: manual.map((r) => r.slot),
      sentUnconfirmed: needCheck.map((r) => r.slot),
      // 交了人但清单不干净（补齐前别点发布）
      notClean: [...dirty, ...withGaps].map((r) => r.slot),
      // 没跑成但已回队列、未锁槽（环境问题：没登录 / IP 白名单 / ego 不在 / 空间被回收或归用户）
      returnedToQueue: returned.map((r) => ({ slot: r.slot, reason: r.error || '', fix: environmentHint(r.error || '', browserEngine) })),
      retried: retried.map((r) => r.slot),
    },
    logs,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const args = parseArgs();
  if (args['allow-repeat'] || args.allowRepeat || args.force) {
    const res = {
      ok: false,
      exitCode: 2,
      code: 'INVALID_ARGS',
      error: '红线 6：生产入口禁止使用 --allow-repeat 或 --force 绕过防重或交割护栏',
    };
    if (args.json) process.stdout.write(JSON.stringify(res) + '\n');
    else console.error(res.error);
    process.exit(2);
  }
  const res = await publishAll(args);
  if (args.json) {
    process.stdout.write(JSON.stringify(res) + '\n');
  }
  process.exit(res.ok ? 0 : 1);
}
