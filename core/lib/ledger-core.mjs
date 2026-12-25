// 06_tools/lib/ledger-core.mjs — Canonical atomic YAML ledger reader, writer & reservation engine
//
// Provides single source of truth for:
//   - 4-state ALREADY_TOUCHED & VALID_STATUSES & monotonic STATUS_RANK
//   - Deterministic content fingerprint sha256(source|contentKey|slotKey).slice(0, 12)
//   - Legacy slot disambiguation (single-video `douyin` vs twin `douyin` + `douyin-video`)
//   - Strict YAML reading (throws on corrupt YAML instead of silently returning empty)
//   - Cross-process short lock (`withLedgerLock`) around read -> check -> reserve/write
//   - Pre-execution slot reservation (`.reservations.json`) and per-slot settlement
//   - 5 hard gates in writeLink (domain guard, XHS zero-HTTP, rotating token,
//     原注记 preservation, source_id/content_key immutability)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import {
  LEDGER_ROOT,
  ledgerPathFor,
  allLedgerFiles,
  findDeliverySource,
} from '../../lib/ledger-paths.mjs';
import { labelOf, lineOfSlot } from './registry.mjs';
import {
  urlMatchesPlatform,
  isRotatingTokenUrl,
  extractOriginalNote,
  isNoHttp,
  verifyUrl,
} from './url-guard.mjs';
import { withLedgerLock, atomicWriteFile, resolveLockRoot } from './ledger-lock.mjs';

export const ALREADY_TOUCHED = new Set([
  'filled',
  'published',
  'scheduled',
  'sent_unconfirmed',
]);

export const VALID_STATUSES = new Set([
  'pending',
  'filled',
  'published',
  'scheduled',
  'sent_unconfirmed',
  'failed',
  'skipped',
  'manual-handoff',
]);

export const STATUS_RANK = Object.freeze({
  pending: 0,
  skipped: 0,
  failed: 1,
  'manual-handoff': 2,
  filled: 3,
  sent_unconfirmed: 4,
  scheduled: 5,
  published: 6,
});

const TWIN_LEGACY_PLATFORMS = new Set(['douyin', 'weibo', 'zhihu', 'xiaohongshu']);

/** Deterministic 12-char hex content fingerprint. */
export function computeFingerprint(sourceId, contentKey, slotKey) {
  const raw = `${sourceId}|${contentKey}|${slotKey}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

/** Strictly parse a ledger YAML file; throws on corrupt YAML or invalid structure. */
export function readLedgerFileStrict(file) {
  if (!file || !fs.existsSync(file)) {
    return { schema: 1, updated: '', deliveries: [] };
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) {
    return { schema: 1, updated: '', deliveries: [] };
  }
  let doc;
  try {
    doc = YAML.parse(raw);
  } catch (e) {
    throw new Error(`台账 YAML 解析失败（${file}）：${e.message}`);
  }
  if (doc === null || doc === undefined) {
    return { schema: 1, updated: '', deliveries: [] };
  }
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error(`台账格式非法（${file}）：根节点必须是 YAML 对象`);
  }
  if (doc.deliveries !== undefined && doc.deliveries !== null && !Array.isArray(doc.deliveries)) {
    throw new Error(`台账格式非法（${file}）：deliveries 必须是数组`);
  }
  return {
    ...doc,
    schema: doc.schema || 1,
    updated: doc.updated || '',
    deliveries: Array.isArray(doc.deliveries) ? doc.deliveries : [],
  };
}

/** Read a single source ledger strictly. */
export function readLedger(sourceId, { ledgerFile, ledgersDir } = {}) {
  const file = ledgerFile
    ? path.resolve(ledgerFile)
    : ledgerPathFor(String(sourceId || '').trim(), ledgersDir || LEDGER_ROOT);
  if (!file) {
    throw new Error('readLedger 需要 sourceId 或 ledgerFile');
  }
  return readLedgerFileStrict(file);
}

/** Read all active per-source ledgers, excluding `_legacy`. */
export function readAllActiveLedgers({ ledgersDir } = {}) {
  let files = [];
  if (ledgersDir) {
    let entries = [];
    try {
      entries = fs.readdirSync(ledgersDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const d of entries) {
      if (!d.isDirectory() || d.name === '_legacy' || d.name.startsWith('.')) continue;
      const f = path.join(ledgersDir, d.name, 'publish.yaml');
      if (fs.existsSync(f)) files.push({ source: d.name, file: f });
    }
  } else {
    files = allLedgerFiles(LEDGER_ROOT, { includeLegacy: false }).filter(
      (x) => x.source !== '_legacy'
    );
  }

  return files.map(({ source, file }) => ({
    source,
    file,
    doc: readLedgerFileStrict(file),
  }));
}

/**
 * Determine the historical line ('image' | 'video' | 'longform' | '') of a ledger slot entry
 * using explicit entry fields, delivery spec, or source config before filtering.
 */
function inferLedgerEntryLine(slotEntry, deliveryEntry, { deliverySpec, sourcePlatforms } = {}) {
  if (!slotEntry) return '';
  const explicit = String(slotEntry.line || '').trim().toLowerCase();
  if (explicit === 'image' || explicit === 'video' || explicit === 'longform') return explicit;
  const k = String(slotEntry.key || '').trim();
  if (k.endsWith('-video') || k === 'bilibili' || k === 'shipinhao') return 'video';
  if (k.endsWith('-article') || k === 'bilibili-opus' || k === 'xiaohongshu-card') return 'longform';
  if (String(slotEntry.title_hint || '').includes('(视频)')) return 'video';

  const deliveryId = deliveryEntry?.delivery;
  if (deliverySpec && deliverySpec.delivery === deliveryId) {
    const dp = (deliverySpec.platforms || []).find((x) => (x.slot || x.key) === k);
    if (dp) return lineOfSlot(dp.key, dp);
  }
  if (Array.isArray(sourcePlatforms) && sourcePlatforms.length) {
    const candidates = sourcePlatforms.filter((x) => x && (x.slot || x.key) === k);
    const lines = [...new Set(candidates.map((x) => lineOfSlot(x.key, x)))];
    if (lines.length === 1) return lines[0];
  }
  return '';
}

/**
 * Match historical ledger records supporting legacy `douyin` (video-only) vs `douyin-video` (twin).
 * Detects ambiguous historical entries whose line cannot be determined safely.
 */
export function resolveLegacySlotMatches(
  doc,
  { sourceId, contentKey, deliveryId, slotKey, line, deliverySpec, sourcePlatforms } = {}
) {
  const src = String(sourceId || '').trim();
  const ck = String(contentKey || '').trim();
  const slot = String(slotKey || '').trim();
  const wantedLine = line || lineOfSlot(slot, {});
  const base = slot.replace(/-video$/i, '');

  const candidateSlots = new Set([slot]);
  if (TWIN_LEGACY_PLATFORMS.has(base) && (wantedLine === 'video' || wantedLine === 'image')) {
    candidateSlots.add(base);
    candidateSlots.add(`${base}-video`);
  }

  const hits = [];
  const ambiguous = [];
  const seen = new Set();

  for (const d of doc?.deliveries || []) {
    const dSource = d.source_id || src;
    const dContentKey = d.content_key || '';
    for (const p of d.platforms || []) {
      const pSlot = p.key || '';
      if (!candidateSlots.has(pSlot)) continue;

      let matched = false;
      for (const candSlot of candidateSlots) {
        const candFp = computeFingerprint(src, ck, candSlot);
        const entryFp = p.fingerprint || (dSource ? computeFingerprint(dSource, dContentKey, pSlot) : '');
        const fpMatch = entryFp === candFp && pSlot === candSlot;
        const delMatch = Boolean(deliveryId && d.delivery === deliveryId && pSlot === candSlot);
        if (fpMatch || delMatch) {
          matched = true;
          break;
        }
      }
      if (!matched) continue;

      let sameLine = pSlot === slot;
      if (pSlot !== slot || (pSlot === base && TWIN_LEGACY_PLATFORMS.has(base))) {
        let entryLine = inferLedgerEntryLine(p, d, { deliverySpec, sourcePlatforms });
        if (!entryLine && pSlot === base && (d.platforms || []).some((x) => x?.key === `${base}-video`)) {
          entryLine = 'image';
        }
        if (!entryLine) {
          if (pSlot === slot && wantedLine === 'image') {
            const srcHasVideoOnBase = (sourcePlatforms || []).some(
              (x) => x.key === base && lineOfSlot(x.key, x) === 'video'
            );
            if (!srcHasVideoOnBase) {
              sameLine = true;
            } else {
              if (ALREADY_TOUCHED.has(p.status)) {
                ambiguous.push({
                  delivery: d.delivery || '',
                  slot: pSlot,
                  status: p.status || 'pending',
                  reason: `历史台账条目 ${d.delivery}/${pSlot} 缺少 line 标记且源配置存在图文/视频复用`,
                });
              }
              continue;
            }
          } else {
            if (ALREADY_TOUCHED.has(p.status)) {
              ambiguous.push({
                delivery: d.delivery || '',
                slot: pSlot,
                status: p.status || 'pending',
                reason: `历史台账条目 ${d.delivery}/${pSlot} 无法分辨所属内容线（请人工核对）`,
              });
            }
            continue;
          }
        } else {
          sameLine = entryLine === wantedLine;
        }
      }

      if (!sameLine) continue;

      const uid = `${d.delivery}|${pSlot}`;
      if (seen.has(uid)) continue;
      seen.add(uid);
      hits.push({
        delivery: d.delivery || '',
        source: dSource,
        contentKey: dContentKey,
        platformKey: pSlot,
        platformLabel: p.label || labelOf(pSlot),
        status: p.status || 'pending',
        url: p.url || '',
        note: p.note || '',
        fingerprint: p.fingerprint || computeFingerprint(dSource, dContentKey, pSlot),
      });
    }
  }

  return { hits, ambiguous };
}

/**
 * Atomically update a source ledger in a single lock -> read -> mutate -> atomicWrite cycle.
 * Enforces immutability of existing deliveries' source_id and content_key.
 */
export function batchUpdateLedger(
  sourceId,
  mutatorFn,
  { ledgerFile, ledgersDir, dryRun = false, lockTimeoutMs } = {}
) {
  if (typeof mutatorFn !== 'function') {
    throw new Error('batchUpdateLedger 需要 mutatorFn 函数');
  }
  const src = String(sourceId || '').trim();
  const file = ledgerFile
    ? path.resolve(ledgerFile)
    : ledgerPathFor(src, ledgersDir || LEDGER_ROOT);
  if (!file) {
    throw new Error('batchUpdateLedger 需要 sourceId 或 ledgerFile');
  }

  const runCore = () => {
    const doc = readLedgerFileStrict(file);
    if (!Array.isArray(doc.deliveries)) doc.deliveries = [];

    const identitySnapshot = new Map();
    for (const d of doc.deliveries) {
      if (d && d.delivery) {
        identitySnapshot.set(d.delivery, {
          source_id: d.source_id || '',
          content_key: d.content_key || '',
        });
      }
    }

    const helpers = {
      findDelivery: (deliveryId) => doc.deliveries.find((x) => x?.delivery === deliveryId) || null,
      findSlot: (deliveryObj, slotKey) =>
        (deliveryObj?.platforms || []).find((x) => x?.key === slotKey) || null,
      computeFingerprint,
      ALREADY_TOUCHED,
      VALID_STATUSES,
      STATUS_RANK,
    };

    const result = mutatorFn(doc, helpers);
    if (result && result.skipWrite) {
      return {
        ok: result.ok ?? true,
        file,
        dryRun,
        skippedWrite: true,
        result,
        doc,
      };
    }

    // Gate 5: source_id / content_key immutability guard
    for (const [deliveryId, snap] of identitySnapshot.entries()) {
      const after = doc.deliveries.find((x) => x?.delivery === deliveryId);
      if (!after) continue;
      if (snap.source_id && after.source_id !== snap.source_id) {
        throw new Error(
          `🚫 [不可变字段] 禁止修改投递单「${deliveryId}」的 source_id（${snap.source_id} → ${after.source_id}）`
        );
      }
      if (snap.content_key && after.content_key !== snap.content_key) {
        throw new Error(
          `🚫 [不可变字段] 禁止修改投递单「${deliveryId}」的 content_key（${snap.content_key} → ${after.content_key}）`
        );
      }
    }

    doc.updated = new Date().toISOString();
    if (!dryRun) {
      atomicWriteFile(file, YAML.stringify(doc, { lineWidth: 120, indent: 2 }));
    }

    return {
      ok: true,
      file,
      dryRun,
      skippedWrite: false,
      result,
      doc,
    };
  };

  if (dryRun) {
    return runCore();
  }
  return withLedgerLock(runCore, { ledgersDir, ledgerFile: file, timeoutMs: lockTimeoutMs });
}

// ── Reservations (.reservations.json) ─────────────────────────────────────────

export function reservationsFilePath({ ledgersDir, ledgerFile } = {}) {
  return path.join(resolveLockRoot({ ledgersDir, ledgerFile }), '.reservations.json');
}

/** Strictly read active reservations; throws if corrupt JSON (never treats corrupt file as empty). */
export function readReservationsStrict({ ledgersDir, ledgerFile } = {}) {
  const file = reservationsFilePath({ ledgersDir, ledgerFile });
  if (!fs.existsSync(file)) {
    return { schema: 1, updated: '', reservations: [] };
  }
  const raw = fs.readFileSync(file, 'utf8');
  if (!raw.trim()) {
    return { schema: 1, updated: '', reservations: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`占用记录解析失败（${file}）：${e.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.reservations)) {
    throw new Error(`占用记录格式非法（${file}）：reservations 必须是数组`);
  }
  return parsed;
}

export function readReservations(opts = {}) {
  return readReservationsStrict(opts).reservations;
}

export function writeReservationsDoc(doc, { ledgersDir, ledgerFile } = {}) {
  const file = reservationsFilePath({ ledgersDir, ledgerFile });
  doc.updated = new Date().toISOString();
  // 空壳自清（R14-A）：最后一个占用释放后不再落 `{reservations: []}` 残壳——
  // 该残壳会一直躺在 ws/ledger/ 里，让按「文件存在」探测占用状态的旁路检查
  // （如回归 run helper 的 MIRROR_BUSY 前置）连续误报，R11–R13 已累计复现 10 次。
  // 读取侧 readReservationsStrict 对「文件不存在」本就返回空数组，语义不变。
  // 调用点全部在 .lock 短锁临界区内，删除与写入同互斥，无新竞态。
  if (Array.isArray(doc.reservations) && doc.reservations.length === 0) {
    if (fs.existsSync(file)) fs.rmSync(file, { force: true });
    return;
  }
  atomicWriteFile(file, JSON.stringify(doc, null, 2) + '\n');
}

/**
 * Atomically check duplicate history and active reservations, then persist
 * pre-execution slot reservations inside the short lock.
 * （日配额已于 2026-12-22 取消：一天排多条定时发布是正常用法，这里不再按账号族查日上限。）
 */
export function reserveSlotsAtomic({
  sourceId,
  contentKey,
  deliveryId,
  slots = [],
  ledgersDir,
  ledgerFile,
  runId = '',
  deliverySpec = null,
  sourcePlatforms = null,
  dryRun = false,
} = {}) {
  const src = String(sourceId || '').trim();
  const ck = String(contentKey || deliveryId || '').trim();
  const did = String(deliveryId || ck).trim();

  return withLedgerLock(
    () => {
      const doc = readLedger(src, { ledgerFile, ledgersDir });
      const resDoc = readReservationsStrict({ ledgersDir, ledgerFile });

      const reserved = [];
      const skippedDuplicate = [];
      const skippedInFlight = [];
      const blockedAmbiguous = [];
      const manualSlots = [];

      for (const s of slots) {
        const slotKey = String(s.slot || s.key || '').trim();
        const line = s.line || lineOfSlot(slotKey, s);

        if (s.manual || s.automation === 'manual') {
          manualSlots.push({ ...s, slot: slotKey, line });
          continue;
        }

        // 1) Historical duplicate & ambiguity check
        const legacy = resolveLegacySlotMatches(doc, {
          sourceId: src,
          contentKey: ck,
          deliveryId: did,
          slotKey,
          line,
          deliverySpec,
          sourcePlatforms,
        });
        if (legacy.ambiguous.length) {
          blockedAmbiguous.push({
            slot: slotKey,
            reason: legacy.ambiguous.map((a) => a.reason).join('；'),
          });
          continue;
        }
        const blockers = legacy.hits.filter((h) => ALREADY_TOUCHED.has(h.status));
        if (blockers.length) {
          skippedDuplicate.push({
            slot: slotKey,
            status: blockers[0].status,
            delivery: blockers[0].delivery,
          });
          continue;
        }

        // 2) Active / unreconciled reservation check (never auto-unlock on timeout)
        const existingRes = resDoc.reservations.find(
          (r) =>
            r &&
            ['reserved', 'in_flight', 'needs_reconcile'].includes(r.status) &&
            ((r.source_id === src && r.content_key === ck && r.slot === slotKey) ||
              (did && r.delivery_id === did && r.slot === slotKey))
        );
        if (existingRes) {
          skippedInFlight.push({
            slot: slotKey,
            reservation_id: existingRes.reservation_id,
            status: existingRes.status,
            run_id: existingRes.run_id,
          });
          continue;
        }

        // 3) 占槽。schedule_at 的格式不在这里拦：填不上就由驱动如实报「给了没填上」。
        const reservationId = `res_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        const jobId = s.jobId || `job_${slotKey}_${crypto.randomBytes(3).toString('hex')}`;
        const entry = {
          reservation_id: reservationId,
          run_id: runId || '',
          job_id: jobId,
          attempt: 1,
          source_id: src,
          content_key: ck,
          delivery_id: did,
          slot: slotKey,
          target: s.target || '',
          account_id: s.accountId || '',
          status: 'reserved',
          created_at: new Date().toISOString(),
          artifacts: {},
        };
        resDoc.reservations.push(entry);
        reserved.push(entry);
      }

      if (!dryRun && reserved.length > 0) {
        writeReservationsDoc(resDoc, { ledgersDir, ledgerFile });
      }

      return {
        ok: blockedAmbiguous.length === 0,
        reserved,
        manual_slots: manualSlots,
        skipped_duplicate: skippedDuplicate,
        skipped_in_flight: skippedInFlight,
        blocked_ambiguous: blockedAmbiguous,
      };
    },
    { ledgersDir, ledgerFile, runId }
  );
}

/** Mark an active reservation as in-flight before calling driver. */
export function markReservationInFlight({
  reservationId,
  attempt = 1,
  intent,
  artifacts,
  ledgersDir,
  ledgerFile,
} = {}) {
  if (!reservationId) return null;
  return withLedgerLock(
    () => {
      const resDoc = readReservationsStrict({ ledgersDir, ledgerFile });
      const rec = resDoc.reservations.find((r) => r.reservation_id === reservationId);
      if (!rec) return null;
      rec.status = 'in_flight';
      rec.attempt = Number(attempt) || rec.attempt || 1;
      rec.in_flight_at = new Date().toISOString();
      if (intent) rec.intent = intent;
      if (artifacts && typeof artifacts === 'object') {
        rec.artifacts = { ...(rec.artifacts || {}), ...artifacts };
      }
      writeReservationsDoc(resDoc, { ledgersDir, ledgerFile });
      return rec;
    },
    { ledgersDir, ledgerFile }
  );
}

/**
 * Settle a single slot atomically into the source ledger + update reservation state.
 * Enforces monotonic status preservation so late returns never downgrade published/scheduled/URLs.
 *
 * 槽位锁（.reservations.json）的去留（2026-12-22 起按驱动**显式上报**的副作用等级，不再靠日志猜）：
 *   · 状态进入已触达四态（filled / published / scheduled / sent_unconfirmed）→ 释放
 *   · 回队列（pending：环境类失败，人修好环境后直接重跑）→ 释放
 *   · failed 且副作用是 none / draft（页面上没有不可逆的东西）→ 释放
 *   · failed 且副作用是 material（永久素材已传）/ publish_clicked / 没上报 → 留 needs_reconcile，等人核对
 *
 * @param {string} [sideEffect]  驱动上报：none | draft | material | publish_clicked；不传 = 没上报
 * @param {boolean} [hasPlatformSideEffect]  旧参数，只在没传 sideEffect 时看：显式 false 等价于 none
 * @param {object} [report]  核验清单的紧凑版，原样挂到台账槽位条目的 report 字段
 */
export function settleSlotAtomic({
  sourceId,
  deliveryId,
  slotKey,
  label,
  line,
  status,
  note = '',
  url,
  space,
  spaceId,
  filledAt,
  scheduledAt,
  publishedAt,
  reservationId,
  hasPlatformSideEffect = true,
  sideEffect,
  report,
  artifacts,
  ledgerFile,
  ledgersDir,
  runId = '',
} = {}) {
  const src = String(sourceId || '').trim();
  const did = String(deliveryId || '').trim();
  const slot = String(slotKey || '').trim();
  const nextStatus = String(status || 'pending').trim();
  const file = ledgerFile
    ? path.resolve(ledgerFile)
    : ledgerPathFor(src, ledgersDir || LEDGER_ROOT);
  // 回队列：状态不降级（之前是 failed 就还是 failed），但备注要更新，槽位不锁
  const returningToQueue = nextStatus === 'pending';

  return withLedgerLock(
    () => {
      const doc = readLedgerFileStrict(file);
      if (!Array.isArray(doc.deliveries)) doc.deliveries = [];

      const d = doc.deliveries.find((x) => x?.delivery === did);
      let ledgerUpdated = false;
      let finalStatus = nextStatus;

      if (d) {
        if (!Array.isArray(d.platforms)) d.platforms = [];
        let p = d.platforms.find((x) => x?.key === slot);
        if (!p) {
          p = { key: slot, label: label || slot, status: 'pending', url: '', note: '' };
          if (line) p.line = line;
          d.platforms.push(p);
        }

        const curRank = STATUS_RANK[p.status || 'pending'] ?? 0;
        const nextRank = STATUS_RANK[nextStatus] ?? 0;
        const hasUrlAlready = Boolean(p.url && String(p.url).trim());

        // Monotonic guard: never downgrade higher-rank status or overwrite existing published URL
        if ((nextRank >= curRank || returningToQueue) && !(hasUrlAlready && nextRank < STATUS_RANK.published)) {
          if (nextRank >= curRank) p.status = nextStatus;
          if (note) {
            const carried = extractOriginalNote(p.note);
            p.note = carried && !note.includes(carried) ? `${note}｜${carried}` : note;
          }
          if (url !== undefined && url !== '' && !p.url) p.url = url;
          if (space !== undefined && space !== '') p.space = space;
          if (spaceId !== undefined && spaceId !== '') p.space_id = spaceId;
          if (filledAt) p.filled_at = filledAt;
          if (scheduledAt) p.scheduled_at = scheduledAt;
          if (publishedAt) p.published_at = publishedAt;
          if (report !== undefined) p.report = report;
          ledgerUpdated = true;
        }
        finalStatus = p.status;
        doc.updated = new Date().toISOString();
        atomicWriteFile(file, YAML.stringify(doc, { lineWidth: 120, indent: 2 }));
      }

      // Update reservation state
      const resDoc = readReservationsStrict({ ledgersDir, ledgerFile: file });
      const idx = reservationId
        ? resDoc.reservations.findIndex((r) => r.reservation_id === reservationId)
        : resDoc.reservations.findIndex(
            (r) => r.delivery_id === did && r.slot === slot && (!src || r.source_id === src)
          );

      if (idx >= 0) {
        const rec = resDoc.reservations[idx];
        const sideSafe =
          sideEffect === 'none' ||
          sideEffect === 'draft' ||
          (sideEffect === undefined && hasPlatformSideEffect === false);
        const release =
          ALREADY_TOUCHED.has(nextStatus) ||
          ALREADY_TOUCHED.has(finalStatus) ||
          returningToQueue ||
          (nextStatus === 'failed' && sideSafe);
        if (release) {
          resDoc.reservations.splice(idx, 1);
        } else {
          rec.status = 'needs_reconcile';
          rec.settled_at = new Date().toISOString();
          if (sideEffect) rec.side_effect = sideEffect;
          if (artifacts && typeof artifacts === 'object') {
            rec.artifacts = { ...(rec.artifacts || {}), ...artifacts };
          }
        }
        writeReservationsDoc(resDoc, { ledgersDir, ledgerFile: file });
      }

      return {
        ok: Boolean(d),
        ledgerUpdated,
        status: finalStatus,
        file,
      };
    },
    { ledgersDir, ledgerFile: file, runId }
  );
}

let _gitCommitChain = Promise.resolve();

/**
 * Serialized ledger git commit helper, ALWAYS called AFTER releasing the short lock.
 * Failure only warns and never rolls back persisted ledger files.
 */
export function commitLedgerIfEnabled({ file, message = 'chore(ledger): update publish ledger' } = {}) {
  if (process.env.OP_LEDGER_AUTO_COMMIT !== '1' || !file) {
    return Promise.resolve({ ok: true, skipped: true });
  }
  const absFile = path.resolve(file);
  _gitCommitChain = _gitCommitChain.then(() => {
    try {
      const cwd = path.resolve(path.dirname(absFile), '..', '..', '..');
      const addRes = spawnSync('git', ['add', absFile], { cwd, encoding: 'utf8', windowsHide: true });
      if (addRes.status !== 0) {
        console.warn(`⚠ [ledger-git] git add failed: ${addRes.stderr || addRes.stdout}`);
        return { ok: false, error: addRes.stderr || addRes.stdout };
      }
      const cRes = spawnSync('git', ['commit', '-m', message, '--', absFile], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (cRes.status !== 0 && !/nothing to commit/i.test(`${cRes.stdout}${cRes.stderr}`)) {
        console.warn(`⚠ [ledger-git] git commit failed: ${cRes.stderr || cRes.stdout}`);
        return { ok: false, error: cRes.stderr || cRes.stdout };
      }
      return { ok: true };
    } catch (e) {
      console.warn(`⚠ [ledger-git] git commit error: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });
  return _gitCommitChain;
}

/**
 * Check duplicate gate across all 4 ALREADY_TOUCHED states.
 * Throws if the ledger YAML is corrupt rather than silently passing.
 */
export function checkNotRepeated(
  sourceId,
  contentKey,
  slotKey,
  { allowRepeat = false, delivery, ledgerFile, ledgersDir, stage = 'fill', line, deliverySpec, sourcePlatforms } = {}
) {
  const src = String(sourceId || '').trim();
  const ck = String(contentKey || '').trim();
  const slot = String(slotKey || '').trim();
  const fp = computeFingerprint(src, ck, slot);
  const doc = readLedger(src, { ledgerFile, ledgersDir });

  const { hits, ambiguous } = resolveLegacySlotMatches(doc, {
    sourceId: src,
    contentKey: ck,
    deliveryId: delivery,
    slotKey: slot,
    line,
    deliverySpec,
    sourcePlatforms,
  });

  if (ambiguous.length && !allowRepeat) {
    return {
      ok: false,
      ambiguous: true,
      repeated: true,
      allowed: false,
      fingerprint: fp,
      hits,
      blockers: [],
      ambiguousHits: ambiguous,
      failed: [],
      reason: `🔒 [历史歧义] ${ambiguous.map((a) => a.reason).join('；')} —— 锁住该槽待人工核对`,
    };
  }

  const blockers = hits.filter((h) => ALREADY_TOUCHED.has(h.status));
  const failed = hits.filter((h) => h.status === 'failed');

  if (!blockers.length) {
    return {
      ok: true,
      repeated: false,
      allowed: true,
      fingerprint: fp,
      hits,
      blockers: [],
      failed,
    };
  }

  if (allowRepeat) {
    return {
      ok: true,
      repeated: true,
      allowed: true,
      fingerprint: fp,
      hits,
      blockers,
      failed,
    };
  }

  const b = blockers[0];
  const what =
    stage === 'ingest'
      ? '重复摄取这条内容会导致重复上传、浪费素材库配额'
      : '重复填单/上传会导致素材库配额被占用、真实发布页被搞脏';
  const reason =
    `🚫 [防重复] ${what}。\n` +
    `  内容指纹 : ${fp}  （source=${src} | content_key=${ck} | platform=${slot}）\n` +
    `  命中记录 : ${blockers.map((x) => `${x.delivery} / ${x.platformLabel} / status=${x.status}`).join('；')}\n` +
    (b.url ? `  已发布链接: ${b.url}\n` : '') +
    `  确实要重发，请显式传 allowRepeat=true（并说明理由），否则跳过这条。`;

  return {
    ok: false,
    repeated: true,
    allowed: false,
    fingerprint: fp,
    hits,
    blockers,
    failed,
    reason,
  };
}

/** Throwing wrapper around checkNotRepeated. */
export function assertNotRepeated(opts) {
  const res = checkNotRepeated(opts.sourceId ?? opts.source, opts.contentKey, opts.slotKey ?? opts.platform, opts);
  if (!res.ok) throw new Error(res.reason);
  return res.repeated ? res.blockers[0] || null : null;
}

function todayLocal() {
  return new Date().toLocaleDateString('sv-SE');
}

/**
 * Write a link or status update to the ledger enforcing all 5 hard gates:
 *   1. Domain match (`urlMatchesPlatform`)
 *   2. Xiaohongshu zero-HTTP + auto-note
 *   3. Rotating-token protection (`weixin.qq.com/sph/`)
 *   4. `原注记：` note preservation
 *   5. `source_id` / `content_key` immutability
 */
export async function writeLink({
  sourceId = '',
  deliveryId,
  slotKey,
  url,
  status = 'published',
  publishedAt,
  note = '',
  verification = '',
  origin,
  spaceId,
  space,
  verify = false,
  skipVerify = false,
  forceReplace = false,
  dryRun = false,
  ledgerFile,
  ledgersDir,
  createSlotIfMissing = false,
  fetchImpl,
} = {}) {
  const did = String(deliveryId || '').trim();
  const slot = String(slotKey || '').trim();
  const st = String(status || 'published').trim();
  if (!did) return { ok: false, reason: '缺 deliveryId' };
  if (!slot) return { ok: false, reason: '缺 slotKey' };
  if (!VALID_STATUSES.has(st)) {
    return { ok: false, reason: `未知状态 "${st}"。只能是：${[...VALID_STATUSES].join(' | ')}` };
  }

  let src = String(sourceId || '').trim();
  if (!src && !ledgerFile) {
    const found = findDeliverySource(did, ledgersDir || LEDGER_ROOT);
    src = found === '_legacy' ? '' : found;
  }
  if (!src && !ledgerFile) {
    return {
      ok: false,
      reason: `定不下投递单「${did}」属于哪条线 → 不知道该写哪本账（写错账比读不到更糟）`,
    };
  }

  const u = url !== undefined && url !== null ? String(url).trim() : undefined;

  // Gate 1: Domain match
  if (u) {
    const guard = urlMatchesPlatform(u, slot);
    if (!guard.ok) {
      return { ok: false, mismatch: true, reason: guard.reason, url: u, platform: slot };
    }
  }

  // Gate 2: Xiaohongshu zero-HTTP policy + optional verification
  let autoVerification = String(verification || '').trim();
  if (u && isNoHttp(u, slot)) {
    const xhsNote = '未核验（小红书禁核验政策：不得对小红书域名发任何 HTTP 请求）';
    if (!autoVerification) autoVerification = xhsNote;
  } else if (u && verify && !skipVerify && !autoVerification) {
    const vr = await verifyUrl(u, slot, { fetchImpl });
    if (vr.note) autoVerification = vr.note;
  }

  let outcome = null;

  const batch = batchUpdateLedger(
    src,
    (doc, { findDelivery, findSlot }) => {
      const d = findDelivery(did);
      if (!d) {
        outcome = { ok: false, reason: `台账里没有投递单「${did}」` };
        return { skipWrite: true, ok: false };
      }
      if (!Array.isArray(d.platforms)) d.platforms = [];

      let p = findSlot(d, slot);
      let createdSlot = false;
      if (!p) {
        if (!createSlotIfMissing) {
          outcome = { ok: false, reason: `投递单「${did}」里没有槽位「${slot}」` };
          return { skipWrite: true, ok: false };
        }
        p = {
          key: slot,
          label: labelOf(slot) || slot,
          status: 'pending',
          url: '',
          note: '',
        };
        d.platforms.push(p);
        createdSlot = true;
      }

      const beforeStatus = p.status || 'pending';
      const beforeUrl = p.url || '';

      // Gate 3: Rotating token URL protection (e.g. Shipinhao weixin.qq.com/sph/*)
      if (
        u &&
        beforeUrl &&
        beforeUrl !== u &&
        !forceReplace &&
        isRotatingTokenUrl(beforeUrl) &&
        isRotatingTokenUrl(u)
      ) {
        const extra = `新复制令牌（同一视频，平台每次生成不同短链）：${u}`;
        const base = String(p.note || '').replace(
          /｜?新复制令牌（同一视频，平台每次生成不同短链）：[^｜]*/,
          ''
        );
        const nextNote = base ? `${base}｜${extra}` : extra;
        p.note = nextNote;
        outcome = {
          ok: true,
          skipped: true,
          rotatingTokenPreserved: true,
          url: beforeUrl,
          kept: beforeUrl,
          seen: u,
          note: nextNote,
          beforeStatus,
          status: p.status,
          reason: '视频号链接是轮换 token：台账已有该视频的链接，保留原链接（不替换）',
        };
        return { ok: true };
      }

      // Skip identical link rewrite when no new status/metadata is requested
      if (
        u &&
        beforeUrl &&
        beforeUrl === u &&
        beforeStatus === st &&
        !note &&
        !autoVerification &&
        spaceId === undefined &&
        space === undefined &&
        publishedAt === undefined
      ) {
        outcome = {
          ok: true,
          skipped: true,
          url: u,
          beforeStatus,
          status: beforeStatus,
          reason: '台账里已经是同一个链接，未改动（保留原 source 与核验记录）',
        };
        return { skipWrite: true, ok: true };
      }

      // Gate 4: Note composition with `原注记：` preservation
      const noteStr = String(note || '').trim();
      if (u !== undefined || noteStr || autoVerification) {
        const bits = [];
        if (noteStr) bits.push(noteStr);
        if (autoVerification && !noteStr.includes(autoVerification)) {
          bits.push(autoVerification);
        }
        if (u && beforeUrl && beforeUrl !== u) {
          bits.push(`原链接 ${beforeUrl} 已替换`);
        }
        if (p.note) {
          if (u !== undefined || (noteStr && String(p.note).trim() !== noteStr)) {
            const carried = extractOriginalNote(p.note);
            if (carried && !bits.some((b) => b.includes(carried))) {
              bits.push(carried);
            }
          }
        }
        if (bits.length) {
          p.note = bits.join('｜');
        } else if (note === '' && u === undefined) {
          p.note = '';
        }
      }

      p.status = st;
      if (u !== undefined) p.url = u;
      if (publishedAt !== undefined) {
        p.published_at = String(publishedAt);
      } else if (u && st === 'published' && !p.published_at) {
        p.published_at = todayLocal();
      }

      if (origin) p.source = String(origin);
      else if (!p.source) p.source = 'publish';

      if (spaceId !== undefined) {
        p.space_id = spaceId === '' ? '' : Number(spaceId) || spaceId;
      }
      if (space !== undefined) {
        p.space = String(space);
      }

      let markedReviewed = false;
      if (st === 'published' && d.reviewed_by_human !== true) {
        d.reviewed_by_human = true;
        markedReviewed = true;
      }

      outcome = {
        ok: true,
        sourceId: src || d.source_id || '',
        deliveryId: did,
        slotKey: slot,
        label: p.label || slot,
        beforeStatus,
        status: p.status,
        url: p.url || '',
        note: p.note || '',
        createdSlot,
        replaced: Boolean(u && beforeUrl && beforeUrl !== u),
        markedReviewed,
      };
      return outcome;
    },
    { ledgerFile, ledgersDir, dryRun }
  );

  return {
    ...outcome,
    file: batch.file,
    dryRun,
  };
}
