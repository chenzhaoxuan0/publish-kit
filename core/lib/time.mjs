// 06_tools/lib/time.mjs — Asia/Shanghai 日期工具
//
// 只做日期换算与排期时间解析，不做任何拦截。
// 背景：这些函数原在 lib/quota-guard.mjs；日配额已于 2026-12-22 按用户决定彻底移除
// （一天排多条定时发布是正常用法，不该设限），这里只留下仍被台账、排期、运营摘要用到的时间函数。

const SHANGHAI_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Return today's YYYY-MM-DD string in Asia/Shanghai. */
export function todayShanghai(now = new Date()) {
  return SHANGHAI_FMT.format(now);
}

/**
 * Parse schedule_at strictly requiring an explicit timezone (Z or +-HH:MM).
 */
export function parseScheduleAtWithTz(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: false, reason: 'schedule_at 为空' };
  }
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    return {
      ok: false,
      reason: `schedule_at 必须包含明确时区（如 +08:00 或 Z），收到 "${s}"`,
    };
  }
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) {
    return { ok: false, reason: `schedule_at 时间非法："${s}"` };
  }
  return {
    ok: true,
    iso: dt.toISOString(),
    dateShanghai: todayShanghai(dt),
    ms: dt.getTime(),
  };
}

/** Normalize a date string or Date object into Asia/Shanghai YYYY-MM-DD (or ''). */
export function toShanghaiDate(raw) {
  if (!raw) return '';
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '' : todayShanghai(raw);
  }
  const s = String(raw).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) return todayShanghai(dt);
  }
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

/**
 * Attribute a slot to a YYYY-MM-DD date in Asia/Shanghai.
 * Priority: slot.published_at > slot.scheduled_at > slot.filled_at > delivery.scheduled > delivery id prefix.
 */
export function attributeSlotDate(slot, delivery) {
  return (
    toShanghaiDate(slot?.published_at) ||
    toShanghaiDate(slot?.scheduled_at) ||
    toShanghaiDate(slot?.filled_at) ||
    toShanghaiDate(delivery?.scheduled) ||
    toShanghaiDate(delivery?.delivery) ||
    ''
  );
}
