// 06_tools/lib/schedule-window.mjs — 「定时发布」统一契约：schedule_at 值解析 + 平台窗口校验（纯函数）
//
// 契约（publish-kit v2.7.0）：
//   fields.schedule_at
//     · 具体时刻字符串（ISO-8601 带显式时区，如 "2027-01-01T20:00:00+08:00"；
//       兼容 "YYYY-MM-DD HH:MM" / "YYYY-MM-DDTHH:MM"，按 Asia/Shanghai 解释）→ 真填写（fill）
//     · true / "readonly_verify" / "verified_readonly"                        → 旧版 cancel-only 只读校验（verify）
//     · false / 缺省                                                          → skip-unset（unset）
//   . 每个目标在 schema 里声明 schedule_window { min_ahead_minutes, max_ahead_minutes,
//     step_minutes, evidence, note }；无定时能力的目标写 schedule_support
//     { status: unsupported|absent|forbidden|unprobed, reason }。
//   . validate / doctor / submit --dry-run 用同一份纯函数做离线快速失败。
//
// 本文件不碰浏览器、不读写文件：validator（06_tools）与驱动（ego-publish / publish-kit）共用。

export const SCHEDULE_EVIDENCE = Object.freeze(['page_copy', 'probed', 'docs', 'unprobed']);
export const SCHEDULE_SUPPORT_STATUSES = Object.freeze(['supported', 'unsupported', 'absent', 'forbidden', 'unprobed']);

/** 离线校验错误码（与 issue.rule / result.code 同一套） */
export const SCHEDULE_CODES = Object.freeze({
  FORMAT_INVALID: 'SCHEDULE_FORMAT_INVALID',
  TOO_SOON: 'SCHEDULE_TOO_SOON',
  TOO_FAR: 'SCHEDULE_TOO_FAR',
  UNSUPPORTED: 'SCHEDULE_UNSUPPORTED',
});

const READONLY_TOKENS = new Set(['readonly_verify', 'verified_readonly']);

const EXPLICIT_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i;
const LOCAL_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Format epoch ms as 'YYYY-MM-DD HH:mm' in Asia/Shanghai (fixed +08:00, no DST). */
export function toShanghaiStamp(ms) {
  const d = new Date(Number(ms) + SHANGHAI_OFFSET_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

/** Split epoch ms into Asia/Shanghai calendar parts (two-digit strings) for date/time pickers. */
export function shanghaiParts(ms) {
  const d = new Date(Number(ms) + SHANGHAI_OFFSET_MS);
  return {
    y: String(d.getUTCFullYear()),
    mo: pad2(d.getUTCMonth() + 1),
    da: pad2(d.getUTCDate()),
    hh: pad2(d.getUTCHours()),
    mm: pad2(d.getUTCMinutes()),
  };
}

function validCalendar(y, mo, da, h, mi, s) {
  if (mo < 1 || mo > 12) return false;
  if (h > 23 || mi > 59 || s > 59) return false;
  if (da < 1) return false;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return da <= dim;
}

/**
 * 解析 fields.schedule_at 值。
 * @returns {{ok:true, kind:'unset'|'verify'|'fill', ...} | {ok:false, code:string, message:string, raw:any}}
 */
export function parseScheduleAt(raw) {
  if (raw === undefined || raw === null || raw === false) return { ok: true, kind: 'unset' };
  if (raw === true) return { ok: true, kind: 'verify', token: 'readonly_verify' };
  if (typeof raw === 'number') {
    return { ok: false, code: SCHEDULE_CODES.FORMAT_INVALID, message: `schedule_at 需要时刻字符串（如 2027-01-01T20:00:00+08:00），收到数字 ${raw}`, raw };
  }
  if (typeof raw !== 'string') {
    return { ok: false, code: SCHEDULE_CODES.FORMAT_INVALID, message: `schedule_at 类型非法（${typeof raw}）：只接受时刻字符串、true / readonly_verify / verified_readonly、或 false 省略`, raw };
  }
  const s = raw.trim();
  if (s === '') return { ok: true, kind: 'unset' };
  const lower = s.toLowerCase();
  if (READONLY_TOKENS.has(lower) || lower === 'true' || lower === 'false') {
    if (lower === 'false') return { ok: true, kind: 'unset' };
    return { ok: true, kind: 'verify', token: lower === 'true' ? 'readonly_verify' : lower };
  }

  let m = EXPLICIT_TZ_RE.exec(s);
  let assumed = false;
  if (!m) {
    m = LOCAL_TZ_RE.exec(s);
    assumed = true;
  }
  if (!m) {
    return {
      ok: false,
      code: SCHEDULE_CODES.FORMAT_INVALID,
      message: `schedule_at 格式非法："${s}"。需要 ISO-8601（如 2027-01-01T20:00:00+08:00）或 "YYYY-MM-DD HH:MM"（按 Asia/Shanghai 解释）`,
      raw,
    };
  }
  const [, y, mo, da, h, mi, sec, tz] = m;
  const secN = Number(sec || 0);
  if (!validCalendar(Number(y), Number(mo), Number(da), Number(h), Number(mi), secN)) {
    return { ok: false, code: SCHEDULE_CODES.FORMAT_INVALID, message: `schedule_at 日期/时刻不存在："${s}"`, raw };
  }
  const isoText = assumed
    ? `${y}-${mo}-${da}T${h}:${mi}:${pad2(secN)}+08:00`
    : `${y}-${mo}-${da}T${h}:${mi}:${pad2(secN)}${String(tz).length === 5 ? tz.slice(0, 3) + ':' + tz.slice(3) : tz}`;
  const dt = new Date(isoText);
  const ms = dt.getTime();
  if (!Number.isFinite(ms)) {
    return { ok: false, code: SCHEDULE_CODES.FORMAT_INVALID, message: `schedule_at 时间非法："${s}"`, raw };
  }
  return {
    ok: true,
    kind: 'fill',
    ms,
    iso: dt.toISOString(),
    shanghai: toShanghaiStamp(ms),
    assumedTz: assumed,
    raw: s,
  };
}

/** 人类可读的窗口描述（用于 SCHEDULE_TOO_SOON / TOO_FAR 的报错文案） */
export function describeWindow(win) {
  if (!win || typeof win !== 'object') return '未声明窗口';
  const parts = [];
  const min = Number(win.min_ahead_minutes);
  const max = Number(win.max_ahead_minutes);
  if (Number.isFinite(min) && min > 0) parts.push(`不早于现在+${formatMinutes(min)}`);
  if (Number.isFinite(max) && max > 0) parts.push(`不晚于现在+${formatMinutes(max)}`);
  return parts.join('，') || '未声明窗口';
}

export function formatMinutes(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m)) return String(minutes);
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440} 天（${m} 分钟）`;
  if (m >= 60 && m % 60 === 0) return `${m / 60} 小时（${m} 分钟）`;
  return `${m} 分钟`;
}

/**
 * 窗口校验：只判「相对 now 的提前量」。
 * @param {{ms:number, window:object, now?:number}} o
 */
export function checkScheduleWindow({ ms, window: win, now = Date.now() } = {}) {
  const nowMs = Number(now);
  const targetMs = Number(ms);
  if (!Number.isFinite(targetMs)) {
    return { ok: false, code: SCHEDULE_CODES.FORMAT_INVALID, message: 'schedule_at 时刻无法解析' };
  }
  if (targetMs <= nowMs) {
    return {
      ok: false,
      code: SCHEDULE_CODES.TOO_SOON,
      message: `schedule_at 必须晚于当前时刻（${toShanghaiStamp(nowMs)} Asia/Shanghai），收到 ${toShanghaiStamp(targetMs)}；平台窗口：${describeWindow(win)}`,
    };
  }
  const minAhead = Number(win?.min_ahead_minutes);
  if (Number.isFinite(minAhead) && minAhead > 0) {
    const earliest = nowMs + minAhead * 60000;
    if (targetMs < earliest) {
      return {
        ok: false,
        code: SCHEDULE_CODES.TOO_SOON,
        message: `schedule_at 太早：平台要求至少提前 ${formatMinutes(minAhead)}（最早可填 ${toShanghaiStamp(earliest)}），收到 ${toShanghaiStamp(targetMs)}；平台窗口：${describeWindow(win)}`,
      };
    }
  }
  const maxAhead = Number(win?.max_ahead_minutes);
  if (Number.isFinite(maxAhead) && maxAhead > 0) {
    const latest = nowMs + maxAhead * 60000;
    if (targetMs > latest) {
      return {
        ok: false,
        code: SCHEDULE_CODES.TOO_FAR,
        message: `schedule_at 太远：平台要求不晚于 ${formatMinutes(maxAhead)}（最晚可填 ${toShanghaiStamp(latest)}），收到 ${toShanghaiStamp(targetMs)}；平台窗口：${describeWindow(win)}`,
      };
    }
  }
  return { ok: true };
}

/** 目标是否有定时能力：返回 null 表示有（或未声明 schedule_support），否则返回不可用结果 */
export function checkScheduleSupport(support) {
  if (!support || typeof support !== 'object') return null;
  const status = String(support.status || '').trim().toLowerCase();
  if (!status || status === 'supported') return null;
  const reason = String(support.reason || support.note || '').trim() || '目标未声明定时能力';
  const label = status === 'forbidden' ? '策略禁止' : status === 'absent' ? '页面无定时控件' : status === 'unprobed' ? '未探测' : '不支持';
  return {
    ok: false,
    code: SCHEDULE_CODES.UNSUPPORTED,
    support: status,
    message: `该目标不支持定时发布（${label}）：${reason}`,
  };
}

/**
 * 完整判定：值解析 → 能力 → 窗口。
 * @returns {{ok:boolean, kind:string, code?:string, message?:string, ms?:number, iso?:string, shanghai?:string, expected?:string}}
 */
export function evaluateScheduleField({ value, scheduleWindow: win, scheduleSupport: support, now = Date.now() } = {}) {
  const parsed = parseScheduleAt(value);
  if (!parsed.ok) {
    return {
      ok: false,
      kind: 'invalid',
      code: parsed.code,
      message: parsed.message,
      expected: 'ISO-8601 带时区（2027-01-01T20:00:00+08:00）或 YYYY-MM-DD HH:MM；或 true/readonly_verify/verified_readonly；或 false 省略',
    };
  }
  if (parsed.kind === 'unset') return { ok: true, kind: 'unset' };
  const sup = checkScheduleSupport(support);
  if (sup) return { ...sup, kind: 'unsupported', expected: 'omitted（该目标无定时能力）' };
  if (parsed.kind === 'verify') {
    return { ok: true, kind: 'verify', token: parsed.token };
  }
  const w = checkScheduleWindow({ ms: parsed.ms, window: win, now });
  if (!w.ok) {
    return {
      ok: false,
      kind: 'fill',
      code: w.code,
      message: w.message,
      ms: parsed.ms,
      shanghai: parsed.shanghai,
      expected: describeWindow(win),
    };
  }
  return {
    ok: true,
    kind: 'fill',
    ms: parsed.ms,
    iso: parsed.iso,
    shanghai: parsed.shanghai,
    assumedTz: parsed.assumedTz,
  };
}

/** 回执语义：applied 且 actual 不是只读标记 → 真的把定时填进了表单（schedule_set=true） */
export function scheduleSetFromApplied(entry) {
  if (!entry || entry.field !== 'schedule_at') return false;
  const actual = entry.actual;
  if (actual === undefined || actual === null || actual === '') return false;
  if (typeof actual === 'string' && READONLY_TOKENS.has(actual.trim().toLowerCase())) return false;
  if (actual === true || actual === false) return false;
  return true;
}
