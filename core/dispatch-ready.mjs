#!/usr/bin/env node
// 06_tools/dispatch-ready.mjs — 零 LLM 消耗的就绪扫描与分发器（纯 Node）
//
// 扫描 ledger/sources.yaml 中所有 active 源的上游就绪期次（ready / article_ready），
// 对比各线台账 ledger/publish/<source>/publish.yaml（4 种已触达状态：
// filled | published | scheduled | sent_unconfirmed），识别未消费 / 待处理 / 已完成期次。
//
// 用法：
//   node 06_tools/dispatch-ready.mjs --list [--json] [--source <id>] [--line <line>]
//   node 06_tools/dispatch-ready.mjs --enqueue [--source <id>] [--line <line>] [--dry-run]
//   node 06_tools/dispatch-ready.mjs --run [--source <id>] [--line <line>] [--dry-run]
//
// 默认模式（不传 --enqueue / --run）：等同 --list（严格只读，不写任何文件、不启浏览器、不唤醒 LLM）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { PLATFORMS } from '../lib/platforms.mjs';
import { ledgerPathFor, readLedgerFile, LEDGER_ROOT } from '../lib/ledger-paths.mjs';
import { allEntries, fingerprint } from '../lib/ledger.mjs';
import { lineOf, slotKeyOf, isLongformEntry } from './delivery-plan.mjs';
import { discoverCandidates, resolveAdapterName, resolveBundleMode } from './lib/adapters.mjs';
import { validateBundle } from './lib/bundle-validator.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(TOOLS_DIR, '..');
export const DEFAULT_SOURCES_PATH = path.join(WORKSPACE, 'ledger', 'sources.yaml');
export const DEFAULT_QUEUE_DIR = path.join(WORKSPACE, '00_inbox', 'queue');
export const DAILY_PUBLISH_SCRIPT = path.join(TOOLS_DIR, 'daily-publish.mjs');

/** 4 种「已触达不可重发」的台账状态 */
export const ALREADY_TOUCHED = new Set(['filled', 'published', 'scheduled', 'sent_unconfirmed']);

function readSourcesYaml(sourcesPath) {
  if (!sourcesPath || !fs.existsSync(sourcesPath)) return { sources: [] };
  return YAML.parse(fs.readFileSync(sourcesPath, 'utf8')) || { sources: [] };
}

function targetPlatformsForCandidate(sourceCfg, cand, explicitLine = '') {
  const effectiveLine = String(explicitLine || cand.onlyLine || '').trim().toLowerCase();
  const list = sourceCfg.platforms || [];
  return list.filter((p) => {
    if (!p || !p.key) return false;
    if (PLATFORMS[p.key]?.enabled === false) return false;
    if (!cand.hasVideoLine && lineOf(p) === 'video') return false;
    if (effectiveLine) {
      if (effectiveLine === 'longform') return lineOf(p) === 'longform' || isLongformEntry(p);
      return lineOf(p) === effectiveLine && !isLongformEntry(p);
    }
    return true;
  });
}

function evaluateCandidateLedger(sourceCfg, cand, entries, explicitLine = '') {
  const allPlatforms = sourceCfg.platforms || [];
  const targets = targetPlatformsForCandidate(sourceCfg, cand, explicitLine);
  const effectiveLine = String(explicitLine || cand.onlyLine || '').trim().toLowerCase();

  const slotStates = [];
  for (const p of targets) {
    const slot = slotKeyOf(p, allPlatforms);
    const fp = fingerprint({ source: sourceCfg.id, contentKey: cand.id, platform: slot });
    const matched = entries.filter(
      (e) => e.fingerprint === fp || (e.delivery === cand.id && e.platformKey === slot)
    );
    const touchedHit = matched.find((e) => ALREADY_TOUCHED.has(e.status));
    const latest = touchedHit || matched[matched.length - 1] || null;
    const status = latest ? latest.status : 'untracked';
    slotStates.push({
      key: p.key,
      slot,
      line: isLongformEntry(p) ? 'longform' : lineOf(p),
      mode: p.mode || 'auto',
      status,
      touched: ALREADY_TOUCHED.has(status),
      inLedger: Boolean(latest),
    });
  }

  const autoSlots = slotStates.filter((s) => s.mode === 'auto');
  const manualSlots = slotStates.filter((s) => s.mode !== 'auto');
  const anyInLedger = slotStates.some((s) => s.inLedger);
  const allTargetDone = slotStates.length > 0 && slotStates.every((s) => s.touched || s.status === 'skipped');
  const allAutoDone = autoSlots.length > 0 && autoSlots.every((s) => s.touched || s.status === 'skipped');

  let state = 'unconsumed';
  if (allTargetDone) {
    state = 'consumed';
  } else if (anyInLedger || allAutoDone) {
    state = 'pending';
  }

  const touchedStatuses = [...new Set(slotStates.filter((s) => s.touched).map((s) => s.status))];
  const pendingStatuses = [
    ...new Set(slotStates.filter((s) => s.inLedger && !s.touched && s.status !== 'skipped').map((s) => s.status)),
  ];

  const cmdArgs = ['node', '06_tools/daily-publish.mjs', '--source', sourceCfg.id, '--project', cand.id];
  if (effectiveLine) cmdArgs.push('--line', effectiveLine);

  return {
    sourceId: sourceCfg.id,
    sourceName: sourceCfg.name || sourceCfg.id,
    adapter: resolveAdapterName(sourceCfg, { line: effectiveLine }),
    projectId: cand.id,
    projectDir: cand.dir.replace(/\\/g, '/'),
    date: cand.date,
    title: cand.title,
    metaStatus: cand.status,
    effectiveLine,
    state,
    manualOnly: autoSlots.length === 0,
    counts: {
      total: slotStates.length,
      auto: autoSlots.length,
      manual: manualSlots.length,
      touched: slotStates.filter((s) => s.touched).length,
      untracked: slotStates.filter((s) => !s.inLedger).length,
      pending: slotStates.filter((s) => s.inLedger && !s.touched && s.status !== 'skipped').length,
    },
    touchedStatuses,
    pendingStatuses,
    slots: slotStates,
    command: cmdArgs.join(' '),
  };
}

/**
 * 扫描所有 active 源的就绪期次并对照台账分类（严格只读）。
 *
 * @param {object} [opts]
 * @param {string} [opts.sourcesPath]
 * @param {string} [opts.ledgerRoot]
 * @param {string} [opts.source]
 * @param {string} [opts.line]
 * @param {boolean} [opts.includeConsumed]
 */
export function scanReadySources(opts = {}) {
  const sourcesPath = opts.sourcesPath || DEFAULT_SOURCES_PATH;
  const ledgerRoot = opts.ledgerRoot || LEDGER_ROOT;
  const wantSource = String(opts.source || '').trim();
  const wantLine = String(opts.line || '').trim().toLowerCase();

  const doc = readSourcesYaml(sourcesPath);
  let sources = (doc.sources || []).filter((s) => s && s.status === 'active');
  if (wantSource) {
    const exact = (doc.sources || []).filter((s) => s && s.id === wantSource);
    sources = exact;
  }

  const unconsumed = [];
  const pending = [];
  const consumed = [];
  const sourcesScanned = [];

  for (const sourceCfg of sources) {
    const candidates = discoverCandidates(sourceCfg, {
      line: wantLine,
      includeAllLines: !wantLine,
    });
    const ledgerFile = ledgerPathFor(sourceCfg.id, ledgerRoot);
    const ledgerDoc = ledgerFile && fs.existsSync(ledgerFile)
      ? readLedgerFile(ledgerFile)
      : { schema: 1, updated: '', deliveries: [] };
    const entries = allEntries(ledgerDoc);

    let srcUnconsumed = 0;
    let srcPending = 0;
    let srcConsumed = 0;

    for (const cand of candidates) {
      const evaluated = evaluateCandidateLedger(sourceCfg, cand, entries, wantLine);
      if (evaluated.slots.length === 0) continue;
      if (evaluated.state === 'unconsumed') {
        unconsumed.push(evaluated);
        srcUnconsumed++;
      } else if (evaluated.state === 'pending') {
        pending.push(evaluated);
        srcPending++;
      } else {
        srcConsumed++;
        if (opts.includeConsumed) consumed.push(evaluated);
      }
    }

    sourcesScanned.push({
      id: sourceCfg.id,
      name: sourceCfg.name || sourceCfg.id,
      readyCount: srcUnconsumed + srcPending + srcConsumed,
      unconsumed: srcUnconsumed,
      pending: srcPending,
      consumed: srcConsumed,
    });
  }

  return {
    ok: true,
    scannedAt: new Date().toISOString(),
    sourcesScanned,
    summary: {
      sources: sourcesScanned.length,
      readyTotal: unconsumed.length + pending.length + sourcesScanned.reduce((a, s) => a + s.consumed, 0),
      unconsumed: unconsumed.length,
      pending: pending.length,
      consumed: sourcesScanned.reduce((a, s) => a + s.consumed, 0),
    },
    unconsumed,
    pending,
    consumed,
  };
}

/** 计算队列项关联的标准包版本/摘要指纹（供派发固定版与运行前防漂移校验） */
export function computeQueueBundlePin(projectDir, sourceCfg = null) {
  if (!projectDir) return null;
  const bMode = sourceCfg ? resolveBundleMode(sourceCfg, projectDir) : null;
  const pubPath = bMode?.publishJsonPath || (fs.existsSync(path.join(projectDir, 'publish.json')) ? path.join(projectDir, 'publish.json') : '');
  if (!pubPath || !fs.existsSync(pubPath)) return null;
  const val = validateBundle(pubPath, { sourceCfg: sourceCfg || undefined });
  return {
    bundle_ref: pubPath,
    revision: val.revision || 1,
    bundle_digest: val.bundle_digest || '',
    validation_ok: Boolean(val.ok),
  };
}

/** 运行前核对队列项固定的 bundle_digest 是否漂移 */
export function verifyQueueBundlePin(queueItem) {
  if (!queueItem?.bundle_ref || !queueItem?.bundle_digest) {
    return { ok: true, pinned: false };
  }
  if (!fs.existsSync(queueItem.bundle_ref)) {
    return {
      ok: false,
      code: 'BUNDLE_CHANGED',
      reason: `队列固定的契约包已不存在: ${queueItem.bundle_ref}`,
    };
  }
  const val = validateBundle(queueItem.bundle_ref);
  if (val.bundle_digest !== queueItem.bundle_digest || Number(val.revision || 0) !== Number(queueItem.revision || 0)) {
    return {
      ok: false,
      code: 'BUNDLE_CHANGED',
      reason: `队列项已漂移 (${queueItem.bundle_ref}): revision ${queueItem.revision}->${val.revision}, digest ${String(queueItem.bundle_digest).slice(0, 12)}->${String(val.bundle_digest).slice(0, 12)}`,
    };
  }
  return { ok: true, pinned: true, revision: val.revision, bundle_digest: val.bundle_digest };
}

/** 将未消费期次写入非阻塞队列目录 `00_inbox/queue/<source>__<projectId>.json` */
export function enqueueReadyItems(scanResult, opts = {}) {
  const queueDir = opts.queueDir || DEFAULT_QUEUE_DIR;
  const dryRun = Boolean(opts.dryRun);
  const includeManual = Boolean(opts.includeManual);
  const items = (scanResult?.unconsumed || []).filter((it) => includeManual || !it.manualOnly);

  const enqueued = [];
  if (!dryRun && items.length > 0) {
    fs.mkdirSync(queueDir, { recursive: true });
  }
  for (const it of items) {
    const safeProj = String(it.projectId || '').replace(/[\\/:*?"<>|]/g, '_');
    const filename = `${it.sourceId}__${safeProj}.json`;
    const filePath = path.join(queueDir, filename);
    const pin = computeQueueBundlePin(it.projectDir, it.sourceCfg || null);
    const payload = {
      schema: 1,
      enqueuedAt: new Date().toISOString(),
      source: it.sourceId,
      projectId: it.projectId,
      projectDir: it.projectDir,
      date: it.date,
      title: it.title,
      line: it.effectiveLine || '',
      metaStatus: it.metaStatus,
      manualOnly: it.manualOnly,
      ...(pin ? { bundle_ref: pin.bundle_ref, revision: pin.revision, bundle_digest: pin.bundle_digest } : {}),
      slots: it.slots.map((s) => ({ slot: s.slot, key: s.key, line: s.line, mode: s.mode })),
      command: it.command,
    };
    if (!dryRun) {
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    }
    enqueued.push({ file: filePath, payload });
  }
  return { ok: true, count: enqueued.length, dryRun, enqueued };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function printHumanList(res) {
  console.log('');
  console.log(`就绪扫描（${res.summary.sources} 个源 · 共 ${res.summary.readyTotal} 个就绪期次）`);
  console.log(
    `  未消费: ${res.summary.unconsumed} | 已受理/待点: ${res.summary.pending} | 已完成: ${res.summary.consumed}`
  );
  if (res.unconsumed.length) {
    console.log('\n[未消费就绪项]');
    for (const it of res.unconsumed) {
      const lineTag = it.effectiveLine ? ` [${it.effectiveLine}]` : '';
      const modeTag = it.manualOnly ? ' (纯人工)' : '';
      console.log(`  · ${it.sourceId}/${it.projectId}${lineTag}${modeTag} (${it.date}) — ${it.title || '无标题'}`);
      console.log(`      ${it.command}`);
    }
  }
  if (res.pending.length) {
    console.log('\n[已受理 / 待人工发布或待重试]');
    for (const it of res.pending) {
      const st = [...it.touchedStatuses, ...it.pendingStatuses].join('/') || 'pending';
      console.log(
        `  · ${it.sourceId}/${it.projectId}${it.effectiveLine ? ` [${it.effectiveLine}]` : ''} (${st}) — ` +
          `touched=${it.counts.touched}/${it.counts.total}`
      );
    }
  }
  console.log('');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const source = typeof args.source === 'string' ? args.source.trim() : '';
  const line = typeof args.line === 'string' ? args.line.trim() : '';
  const jsonOut = Boolean(args.json);
  const dryRun = Boolean(args['dry-run']);
  const includeConsumed = Boolean(args['include-consumed']);
  const includeManual = Boolean(args['include-manual']);

  const res = scanReadySources({ source, line, includeConsumed });

  if (args.enqueue) {
    const qRes = enqueueReadyItems(res, { dryRun, includeManual });
    if (jsonOut) {
      console.log(JSON.stringify({ ok: true, mode: 'enqueue', scan: res.summary, count: qRes.count, files: qRes.enqueued.map((x) => x.file) }, null, 2));
    } else {
      console.log(`${dryRun ? '[DRY-RUN] ' : ''}已入队 ${qRes.count} 个触发单 → ${DEFAULT_QUEUE_DIR}`);
      for (const item of qRes.enqueued) console.log(`  · ${item.file}`);
    }
    return;
  }

  if (args.run) {
    const actionable = res.unconsumed.filter((it) => includeManual || !it.manualOnly);
    const runs = [];
    for (const it of actionable) {
      const qFile = path.join(DEFAULT_QUEUE_DIR, `${it.sourceId}__${String(it.projectId || '').replace(/[\\/:*?"<>|]/g, '_')}.json`);
      if (fs.existsSync(qFile)) {
        try {
          const qItem = JSON.parse(fs.readFileSync(qFile, 'utf8'));
          const pinChk = verifyQueueBundlePin(qItem);
          if (!pinChk.ok) {
            runs.push({
              sourceId: it.sourceId,
              projectId: it.projectId,
              line: it.effectiveLine,
              status: 11,
              ok: false,
              code: pinChk.code,
              reason: pinChk.reason,
            });
            continue;
          }
        } catch {
          /* ignore unreadable queue file */
        }
      }
      const cmdArgs = [DAILY_PUBLISH_SCRIPT, '--source', it.sourceId, '--project', it.projectId];
      if (it.effectiveLine) cmdArgs.push('--line', it.effectiveLine);
      if (dryRun) cmdArgs.push('--dry-run');
      const r = spawnSync(process.execPath, cmdArgs, {
        cwd: WORKSPACE,
        stdio: jsonOut ? 'pipe' : 'inherit',
        encoding: 'utf8',
      });
      runs.push({
        sourceId: it.sourceId,
        projectId: it.projectId,
        line: it.effectiveLine,
        status: r.status ?? 1,
        ok: r.status === 0,
      });
    }
    const okAll = runs.every((r) => r.ok);
    if (jsonOut) {
      console.log(JSON.stringify({ ok: okAll, mode: 'run', dryRun, runs }, null, 2));
    } else if (!runs.length) {
      console.log('没有需要执行的未消费就绪期次。');
    }
    process.exit(okAll ? 0 : 1);
  }

  // 默认 --list 模式
  if (jsonOut) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    printHumanList(res);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
const samePath =
  process.platform === 'win32'
    ? invokedPath.toLowerCase() === selfPath.toLowerCase()
    : invokedPath === selfPath;
if (samePath) {
  try {
    main();
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
