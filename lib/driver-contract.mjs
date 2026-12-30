// .agents/skills/ego-publish/lib/driver-contract.mjs
// Shared WP3 job contract, atomic intent/receipt persistence, verification & field readback reporting.
//
// 2026-12-22 起一个槽位一次尝试只落**一份**结果（writeSlotResult）：身份 + 状态 + 核验清单 +
// 副作用等级 + 失败信息。编排层（publish-all.mjs）按它落账；回执文件（job.receipt_file）
// 是同一份内容的副本，verifyReceipt 校验的是同一套字段。

import fs from 'node:fs';
import path from 'node:path';
import { assess, classifyFailure, risk } from './slot-report.mjs';
import { scheduleSetFromApplied } from '../core/lib/schedule-window.mjs';

export const CONTRACT_VERSION = '1.0';

/** 槽位结果的终态：ready = 表单填好交人；error = 驱动中途崩了 */
export const SLOT_STATUSES = ['ready', 'published', 'scheduled', 'sent_unconfirmed', 'error'];

function atomicWriteJson(filePath, payload) {
  const abs = path.resolve(String(filePath));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  let lastErr = null;
  for (let i = 0; i < 6; i++) {
    try {
      fs.renameSync(tmp, abs);
      return abs;
    } catch (e) {
      lastErr = e;
      if (e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (i + 1));
        continue;
      }
      break;
    }
  }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  throw lastErr || new Error(`原子写入失败: ${abs}`);
}

function readArgValue(argv, flag) {
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) return String(args[i + 1]);
    if (String(args[i]).startsWith(`${flag}=`)) return String(args[i]).slice(flag.length + 1);
  }
  return '';
}

/**
 * Load canonical job JSON passed via CLI `--job-file` or ego sandbox `__OP_ARGS__.jobFile`.
 * Returns `null` when invoked without a job file (legacy standalone compatibility).
 */
export function loadDriverJob({
  argv = typeof process !== 'undefined' ? process.argv : [],
  opArgs = typeof globalThis !== 'undefined' ? globalThis.__OP_ARGS__ : undefined,
} = {}) {
  const rawPath = String(opArgs?.jobFile || opArgs?.job_file || readArgValue(argv, '--job-file') || '').trim();
  if (!rawPath) return null;

  const absPath = path.resolve(rawPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`JOB_FILE_MISSING: 找不到任务文件 ${absPath}`);
  }
  let job;
  try {
    job = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch (e) {
    throw new Error(`JOB_FILE_CORRUPT: 任务文件 JSON 解析失败 (${e.message})`);
  }
  if (!job || typeof job !== 'object' || Array.isArray(job)) {
    throw new Error('JOB_FILE_CORRUPT: 任务文件必须是 JSON 对象');
  }
  if (String(job.contract_version || '') !== CONTRACT_VERSION) {
    throw new Error(
      `JOB_CONTRACT_MISMATCH: 期望 contract_version=${CONTRACT_VERSION}，收到 ${job.contract_version}`
    );
  }
  for (const req of ['run_id', 'job_id', 'attempt', 'input_digest', 'allowed_endpoint', 'receipt_file']) {
    if (job[req] === undefined || job[req] === null || job[req] === '') {
      throw new Error(`JOB_FILE_INVALID: 任务文件缺少必填字段 ${req}`);
    }
  }
  return {
    ...job,
    job_file: absPath,
    fields: job.fields && typeof job.fields === 'object' ? { ...job.fields } : {},
    assets: job.assets && typeof job.assets === 'object' ? { ...job.assets } : {},
    field_sources: job.field_sources && typeof job.field_sources === 'object' ? { ...job.field_sources } : {},
    required_fields: Array.isArray(job.required_fields) ? [...job.required_fields] : [],
    provided_fields: Array.isArray(job.provided_fields)
      ? [...job.provided_fields]
      : [
          ...Object.keys(job.fields && typeof job.fields === 'object' ? job.fields : {}),
          ...Object.keys(job.assets && typeof job.assets === 'object' ? job.assets : {}),
        ],
  };
}

/** Write pre-side-effect intent marker atomically before upload/draft/commit. */
export function writeIntentAtomic(intentFile, payload = {}) {
  if (!intentFile) throw new Error('writeIntentAtomic 需要 intentFile');
  return atomicWriteJson(intentFile, {
    contract_version: CONTRACT_VERSION,
    written_at: new Date().toISOString(),
    ...payload,
  });
}

/** Write canonical slot receipt atomically (temp file + atomic rename). */
export function writeReceiptAtomic(receiptFile, payload = {}) {
  if (!receiptFile) throw new Error('writeReceiptAtomic 需要 receiptFile');
  return atomicWriteJson(receiptFile, {
    contract_version: CONTRACT_VERSION,
    written_at: new Date().toISOString(),
    ...payload,
  });
}

/**
 * 槽位一次尝试的最终结果。编排在运行时（runtime.finishSlot）和纯 Node（公众号 API 驱动）两边共用。
 *
 * @param {object} o
 * @param {string} [o.resultFile]  结果文件：写当次尝试的 <slot>.attemptN.json，再抄一份到标准路径 <slot>.json
 * @param {string} [o.receiptFile] 回执文件（job.receipt_file）：同一份内容
 * @param {object} [o.job]         任务文件内容；旧路径没有 → 不带身份字段
 * @param {string} o.status        ready | published | scheduled | sent_unconfirmed | error
 * @param {boolean} [o.ok]         默认 status !== 'error'
 * @param {object} [o.report]      assess() 的输出；没给就按 fieldsReport / risks 现算
 * @param {object} [o.fieldsReport]  createFieldsReport().finalize() 的输出
 * @param {object[]} [o.risks]     风险条目
 * @param {string} [o.sideEffect]  none | draft | material | publish_clicked（驱动显式上报）
 * @param {object|string} [o.failure]  失败信息 { message, class } 或 message
 * @param {string} [o.endpoint]    handoff | auto_publish
 * @param {object} [o.extra]       平台自己的附加字段（spaceId / scheduleAt / noteExtra / shot_path …）
 */
export function buildSlotResult({
  resultFile = '',
  receiptFile = '',
  job = null,
  status,
  ok,
  spaceId = '',
  spaceName = '',
  transport,
  isApi,
  browser,
  report = null,
  fieldsReport = null,
  requiredFields,
  risks = [],
  sideEffect = 'none',
  failure = null,
  endpoint = '',
  extra = {},
}) {
  const st = String(status || 'error');
  const fr = fieldsReport && Array.isArray(fieldsReport.applied) ? fieldsReport : null;
  const finalReport =
    report && typeof report === 'object' && typeof report.cleanForAuto === 'boolean'
      ? { ...report }
      : assess({ fieldsReport: fr, requiredFields: requiredFields ?? job?.required_fields, risks });
  const failMsg = failure ? String(typeof failure === 'object' ? failure.message || '' : failure) : '';
  const hasJobEvidenceGap = Boolean(
    job &&
      ((Array.isArray(job.provided_fields) && job.provided_fields.length > 0) ||
        (Array.isArray(job.required_fields) && job.required_fields.length > 0)) &&
      (!report || typeof report.cleanForAuto !== 'boolean') &&
      (!fr || ![fr.applied, fr.skipped_unset, fr.failed, fr.unverified].some(
        (bucket) => Array.isArray(bucket) && bucket.length > 0
      ))
  );
  if (hasJobEvidenceGap && finalReport.cleanForAuto) {
    const msg = '缺少字段回读证据（fields_report 为空）';
    finalReport.cleanForAuto = false;
    finalReport.reasons = [...(finalReport.reasons || []), msg];
    finalReport.risks = [...(finalReport.risks || []), risk('blocker', 'no_field_evidence', '', msg)];
  }
  // 失败槽的清单绝不能是「干净」的（R8 D10 实测：02/04 的失败槽带 cleanForAuto=true 的空壳清单，
  // 上游若按回执决定自动与否会误判）。空 fieldsReport 现算出来的清单四桶皆空 → assess 判 clean，
  // 这里按结果状态兜底修正：error 一律不干净，失败原因进 reasons 与 risks。
  if (st === 'error' && finalReport.cleanForAuto) {
    const msg = `驱动失败未完成${failMsg ? `：${failMsg.slice(0, 200)}` : ''}`;
    finalReport.cleanForAuto = false;
    finalReport.reasons = [...(finalReport.reasons || []), msg];
    finalReport.risks = [...(finalReport.risks || []), risk('blocker', 'driver_error', '', msg)];
  } else if ((st === 'sent_unconfirmed' || ok === false || Boolean(extra?.declined)) && finalReport.cleanForAuto) {
    const reasonText = String(extra?.blockedReason || failMsg || extra?.declined || st || 'not_clean');
    const msg = `槽位未处于可自动发布状态（${reasonText.slice(0, 200)}）`;
    finalReport.cleanForAuto = false;
    finalReport.reasons = [...(finalReport.reasons || []), msg];
    finalReport.risks = [...(finalReport.risks || []), risk('blocker', 'slot_not_clean', '', msg)];
  }
  // v2.7.0 回执语义：schedule_set 只在「真填写回读成功」时为 true；
  // 旧版只读校验（verified_readonly，不再是 applied）一律 false。显式传入优先。
  const scheduleSet =
    extra && extra.schedule_set !== undefined
      ? extra.schedule_set
      : Boolean((fr?.applied || []).find((e) => scheduleSetFromApplied(e)));
  const writtenAt = new Date().toISOString();
  const rawTransport = [transport, extra?.transport, job?.transport].find(
    (v) => typeof v === 'string' && v.trim() !== ''
  );
  const resolvedTransport = rawTransport ? rawTransport.trim() : undefined;
  const resolvedIsApi = typeof isApi === 'boolean'
    ? isApi
    : typeof extra?.isApi === 'boolean'
      ? extra.isApi
      : typeof job?.isApi === 'boolean'
        ? job.isApi
        : resolvedTransport !== undefined
          ? resolvedTransport === 'api'
          : undefined;
  const rawBrowser = [browser, extra?.browser, job?.browser].find(
    (v) => typeof v === 'string' && v.trim() !== ''
  );
  const resolvedBrowser = rawBrowser
    ? rawBrowser.trim()
    : resolvedTransport === 'chrome'
      ? 'chrome'
      : resolvedTransport === 'ego-lite'
        ? 'ego-lite'
        : resolvedTransport === 'api'
          ? 'none'
          : undefined;
  return {
    contract_version: CONTRACT_VERSION,
    written_at: writtenAt,
    at: writtenAt,
    ...(job
      ? {
          run_id: job.run_id,
          job_id: job.job_id,
          attempt: job.attempt,
          input_digest: job.input_digest,
          target: job.target,
          slot: job.slot,
          endpoint: endpoint || job.allowed_endpoint,
        }
      : {}),
    status: st,
    ok: ok ?? st !== 'error',
    spaceId: spaceId ?? '',
    spaceName: spaceName ?? '',
    space_id: spaceId ?? '',
    space_name: spaceName ?? '',
    sideEffect: sideEffect || 'none',
    ...(fr ? { fields_report: fr } : {}),
    ...(failMsg
      ? {
          failure: {
            message: failMsg,
            class: (typeof failure === 'object' && failure.class) || classifyFailure(failMsg),
          },
        }
      : {}),
    ...extra,
    schedule_set: scheduleSet,
    ...(resolvedTransport !== undefined ? { transport: resolvedTransport } : {}),
    ...(resolvedIsApi !== undefined ? { isApi: resolvedIsApi } : {}),
    ...(resolvedBrowser !== undefined ? { browser: resolvedBrowser } : {}),
    // A cached report in extra must not override the final blockers.
    report: finalReport,
  };
}

/** 落盘槽位结果：结果文件（当次 + 标准路径）与回执文件写同一份内容。返回写出的内容。 */
export function writeSlotResult(o) {
  const payload = buildSlotResult(o);
  const { resultFile = '', receiptFile = '' } = o;
  if (resultFile) {
    const jsonPath = String(resultFile).replace(/\.log$/, '.json');
    atomicWriteJson(jsonPath, payload);
    const stdJson = jsonPath.replace(/\.attempt\d+\.json$/, '.json');
    if (stdJson !== jsonPath) atomicWriteJson(stdJson, payload);
  }
  if (receiptFile) atomicWriteJson(receiptFile, payload);
  return payload;
}

/**
 * Verify a slot receipt (a copy of the slot result) matches the exact expected
 * run/job/attempt/input_digest identity.
 *
 * status="ready"（表单填好、交人）是合法终态：编排层据此落 filled、不锁槽。
 * 它曾经被当成「中间事件」拒收 → 明明交了人却记 failed（2026-12-21 知乎实测），已改。
 */
export function verifyReceipt(receiptFile, { runId, jobId, attempt, inputDigest } = {}) {
  if (!receiptFile || !fs.existsSync(receiptFile)) {
    return {
      ok: false,
      code: 'MISSING_RECEIPT',
      receipt: null,
      reason: `回执文件缺失: ${receiptFile || '(unset)'}`,
    };
  }
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  } catch (e) {
    return {
      ok: false,
      code: 'CORRUPT_RECEIPT',
      receipt: null,
      reason: `回执文件损坏: ${e.message}`,
    };
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return {
      ok: false,
      code: 'CORRUPT_RECEIPT',
      receipt: null,
      reason: '回执文件内容不是有效对象',
    };
  }
  if (String(receipt.contract_version || '') !== CONTRACT_VERSION) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      receipt,
      reason: `contract_version 不匹配: expected=${CONTRACT_VERSION}, actual=${receipt.contract_version}`,
    };
  }
  if (runId !== undefined && String(receipt.run_id || '') !== String(runId)) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      receipt,
      reason: `run_id 不匹配: expected=${runId}, actual=${receipt.run_id}`,
    };
  }
  if (jobId !== undefined && String(receipt.job_id || '') !== String(jobId)) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      receipt,
      reason: `job_id 不匹配: expected=${jobId}, actual=${receipt.job_id}`,
    };
  }
  if (attempt !== undefined && Number(receipt.attempt) !== Number(attempt)) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      receipt,
      reason: `attempt 不匹配: expected=${attempt}, actual=${receipt.attempt}`,
    };
  }
  if (inputDigest !== undefined && String(receipt.input_digest || '') !== String(inputDigest)) {
    return {
      ok: false,
      code: 'RECEIPT_MISMATCH',
      receipt,
      reason: `input_digest 不匹配: expected=${inputDigest}, actual=${receipt.input_digest}`,
    };
  }
  return { ok: true, code: 'OK', receipt, reason: '', status: String(receipt.status || '') };
}

/**
 * Create a structured field-level readback reporter (`fields_report`).
 * Every expected field ends up in exactly one of: applied / skipped_unset / failed / unverified.
 */
export function createFieldsReport(fieldSources = {}, requiredFields = [], providedFields = Object.keys(fieldSources || {})) {
  const byField = new Map();
  const required = new Set(Array.isArray(requiredFields) ? requiredFields : []);
  const provided = new Set(Array.isArray(providedFields) ? providedFields : []);

  const setBucket = (bucket, entry) => {
    const f = String(entry.field || '').trim();
    if (!f) return;
    byField.set(f, {
      bucket,
      entry: {
        ...entry,
        source: entry.source ?? fieldSources[f] ?? 'unknown',
      },
    });
  };

  const isFieldSatisfied = (f) => {
    if (byField.has(f)) return true;
    if (f === 'body' && byField.has('body_file')) return true;
    if (f === 'body_file' && byField.has('body')) return true;
    if ((f === 'cover_3x4' || f === 'cover_4x3' || f === 'cover_16x9') && (byField.has('cover') || byField.has('covers'))) {
      return true;
    }
    if (f === 'title' && byField.has('short_title')) return true;
    return false;
  };

  return {
    applied(field, source, expected, actual, evidence = null) {
      if (expected !== undefined && (actual === undefined || actual === null)) {
        setBucket('unverified', {
          field,
          source,
          expected,
          reason: 'missing_readback',
        });
        return;
      }
      if (typeof expected === 'boolean' && typeof actual === 'boolean' && expected !== actual) {
        setBucket('failed', {
          field,
          source,
          expected,
          actual,
          reason: 'readback_conflict',
        });
        return;
      }
      if (Array.isArray(expected) && expected.length > 0 && Array.isArray(actual) && actual.length === 0) {
        setBucket('failed', {
          field,
          source,
          expected,
          actual,
          reason: 'readback_empty',
        });
        return;
      }
      if (typeof expected === 'string' && expected.trim() !== '' && actual === '') {
        setBucket('unverified', {
          field,
          source,
          expected,
          reason: 'empty_readback',
        });
        return;
      }
      setBucket('applied', {
        field,
        source,
        expected,
        actual,
        ...(evidence !== null && evidence !== undefined ? { evidence } : {}),
      });
    },
    skippedUnset(field, source) {
      setBucket('skipped_unset', { field, source: source ?? fieldSources[field] ?? 'unset' });
    },
    failed(field, source, expected, actual, reason = 'mismatch') {
      setBucket('failed', { field, source, expected, actual, reason });
    },
    unverified(field, source, expected, reason = 'unverified') {
      setBucket('unverified', { field, source, expected, reason });
    },
    /**
     * v2.7.0：只做了「只读校验」（旧版 cancel-only，如 schedule_at: true / readonly_verify）——
     * **不是** applied（页面上的值没有被改写成目标值），也**不是**失败。
     * 消费方（assess / cleanForAuto / 回执）不得把它读成「已填/已定时」。
     */
    verifiedReadonly(field, source, expected, evidence = null) {
      setBucket('verified_readonly', {
        field,
        source,
        expected,
        ...(evidence !== null && evidence !== undefined ? { evidence } : {}),
      });
    },
    finalize(expectedFields = []) {
      const allKeys = [...new Set([...expectedFields, ...required, ...provided])];
      for (const f of allKeys) {
        if (!f || isFieldSatisfied(f)) continue;
        if (required.has(f) || provided.has(f) || fieldSources[f] !== undefined) {
          setBucket('unverified', {
            field: f,
            source: fieldSources[f] ?? 'job',
            expected: undefined,
            reason: 'missing_readback',
          });
        } else {
          setBucket('skipped_unset', {
            field: f,
            source: 'unset',
          });
        }
      }
      const applied = [];
      const skipped_unset = [];
      const failed = [];
      const unverified = [];
      const verified_readonly = [];
      for (const { bucket, entry } of byField.values()) {
        if (bucket === 'applied') applied.push(entry);
        else if (bucket === 'skipped_unset') skipped_unset.push(entry);
        else if (bucket === 'failed') failed.push(entry);
        else if (bucket === 'verified_readonly') verified_readonly.push(entry);
        else unverified.push(entry);
      }
      return {
        applied,
        skipped_unset,
        failed,
        unverified,
        verified_readonly,
        complete: failed.length === 0 && unverified.length === 0,
      };
    },
  };
}
