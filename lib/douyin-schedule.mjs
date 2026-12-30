// lib/douyin-schedule.mjs — 抖音「定时发布」设置
//
// 用途：把抖音图文发布表单的「发布时间」从「立即发布」切到「定时发布」，
//       并把日期时间填成指定时刻。随后由调用方点「发布」= 提交一条**定时作品**，
//       平台到点自动发（人不在场也没关系）。
//
// ⚠ 平台规则（2026-11-14 实测页面文案原文）：
//   「支持2小时后及14天内的定时发布。发布后如需修改时间，可前往作品管理修改」
//   → 目标时刻必须比现在晚 **≥2 小时**，且在 14 天内。
//
// 控件（2026-11-14 实测 DOM）：
//   · 「定时发布」是「发布时间」行的 radio 标签（span/label，文字**精确**等于「定时发布」）
//   · 选中后展开一个 input[placeholder="日期和时间"]，值格式 "YYYY-MM-DD HH:MM"
//     （不选时平台预填 = 现在 + 2 小时）
//
// ⚠ **本模块只设置，不点发布** —— 提交由 platforms/douyin.mjs 在图集收尾复核通过后做。

import { log, warn, humanDelay, waitFor, sleep } from './runtime.mjs';

import { checkScheduleWindow, describeWindow, SCHEDULE_CODES } from '../core/lib/schedule-window.mjs';

const pad = (n) => String(n).padStart(2, '0');

/** 中国标准时间固定 +08:00（1991 年后无夏令时）—— 平台时刻按 Asia/Shanghai 解释 */
const TZ_OFFSET_MIN = 8 * 60;

/**
 * 平台窗口默认值（页面文案原文，2026-11-14 实测）：
 *   「支持2小时后及14天内的定时发布」→ ≥120 分钟、≤20160 分钟。
 */
export const SCHEDULE_WINDOW = { minAheadMin: 120, maxAheadMin: 14 * 24 * 60 };

/** epoch → 上海挂钟时间（用 UTC 字段读，避开运行机时区差异） */
function shanghaiParts(epochMs) {
  const d = new Date(epochMs + TZ_OFFSET_MIN * 60000);
  return {
    y: d.getUTCFullYear(),
    mo: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    hh: d.getUTCHours(),
    mi: d.getUTCMinutes(),
  };
}

/** 上海挂钟时间 → epoch */
function shanghaiEpoch(y, mo, d, hh, mi) {
  return Date.UTC(y, mo - 1, d, hh, mi, 0, 0) - TZ_OFFSET_MIN * 60000;
}

/**
 * schedule_at 取值三分支（v2.7.0 统一契约）：
 *   FILL     具体时刻字符串 → **真填写**（填 + 回读，停在确认前交人工点最后的「定时发布」）
 *   READONLY true / "readonly_verify" / "verified_readonly" → 旧版 cancel-only 只读校验（保留兼容）
 *   SKIP     缺省 / false / 空串 → skip-unset（零触碰）
 */
export const SCHEDULE_MODE = { FILL: 'fill', READONLY: 'readonly_verify', SKIP: 'skip' };

export function classifyScheduleSpec(rawSpec) {
  if (rawSpec === true || /^(readonly_verify|verified_readonly)$/i.test(String(rawSpec || '').trim())) {
    return { mode: SCHEDULE_MODE.READONLY, spec: rawSpec };
  }
  if (rawSpec === undefined || rawSpec === null || rawSpec === false || String(rawSpec).trim() === '') {
    return { mode: SCHEDULE_MODE.SKIP, spec: rawSpec };
  }
  return { mode: SCHEDULE_MODE.FILL, spec: rawSpec };
}

/**
 * 带 code 的错误 —— 驱动层据此写
 *   failed('schedule_at', …, 'schedule_too_soon' | 'schedule_too_far' | 'schedule_parse_failed')
 */
function scheduleError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * 把「11:30」这类时刻解析成平台要的 "YYYY-MM-DD HH:MM"（Asia/Shanghai 挂钟时间）。
 *
 * 支持三种写法：
 *   ① ISO-8601 带显式时区："2027-01-01T20:00:00+08:00" / "…Z"（按自带时区换算成上海挂钟）
 *   ② 本地无时区："2027-01-01 20:00" / "2027-01-01T20:00"（按 Asia/Shanghai 解释）
 *   ③ 只给时刻："20:00"（今天该时刻；不足 minAheadMin → 顺延到明天）
 *
 * 越界抛错（**绝不静默降级为立即发布**），错误带 code：
 *   'schedule_too_soon'（< minAheadMin）/ 'schedule_too_far'（> maxAheadMin）/ 'schedule_parse_failed'
 *
 * @param {string} spec
 * @param {{now?: Date, minAheadMin?: number, maxAheadMin?: number}} opts
 * @returns {{target: string, minutesAhead: number, rolledOver: boolean}}
 */
export function resolveScheduleAt(
  spec,
  { now = new Date(), minAheadMin = SCHEDULE_WINDOW.minAheadMin, maxAheadMin = SCHEDULE_WINDOW.maxAheadMin } = {}
) {
  const raw = String(spec || '').trim();
  if (!raw) throw scheduleError('schedule_parse_failed', '定时发布时刻为空');

  let y, mo, d, hh, mi, epoch, rolledOver = false;

  // ① ISO-8601 带显式时区
  const iso = raw.match(
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/
  );
  // ② 本地无时区（按 Asia/Shanghai 解释）
  const local = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  // ③ 只给时刻
  const hm = raw.match(/^(\d{1,2}):(\d{2})$/);

  if (iso) {
    const parsed = Date.parse(raw.replace(' ', 'T'));
    if (Number.isNaN(parsed)) {
      throw scheduleError('schedule_parse_failed', `定时发布时刻格式看不懂: ${raw}（ISO 时区写法无效）`);
    }
    epoch = parsed;
    ({ y, mo, d, hh, mi } = shanghaiParts(epoch));
  } else if (local) {
    y = +local[1]; mo = +local[2]; d = +local[3]; hh = +local[4]; mi = +local[5];
    if (hh > 23 || mi > 59) throw scheduleError('schedule_parse_failed', `定时发布时刻非法: ${raw}`);
    epoch = shanghaiEpoch(y, mo, d, hh, mi);
  } else if (hm) {
    hh = +hm[1]; mi = +hm[2];
    if (hh > 23 || mi > 59) throw scheduleError('schedule_parse_failed', `定时发布时刻非法: ${raw}`);
    // 今天该时刻；若离现在不足 minAheadMin → 顺延到明天
    const nowParts = shanghaiParts(now.getTime());
    let t = shanghaiEpoch(nowParts.y, nowParts.mo, nowParts.d, hh, mi);
    if (t - now.getTime() < minAheadMin * 60000) {
      const nextDay = shanghaiParts(shanghaiEpoch(nowParts.y, nowParts.mo, nowParts.d, 12, 0) + 24 * 3600 * 1000);
      t = shanghaiEpoch(nextDay.y, nextDay.mo, nextDay.d, hh, mi);
    }
    epoch = t;
    rolledOver = true;
    ({ y, mo, d, hh, mi } = shanghaiParts(epoch));
  } else {
    throw scheduleError(
      'schedule_parse_failed',
      `定时发布时刻格式看不懂: ${raw}（要 "HH:MM" / "YYYY-MM-DD HH:MM" / ISO-8601 带时区）`
    );
  }

  const target = `${y}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mi)}`;
  const minutesAhead = Math.round((epoch - now.getTime()) / 60000);

  // v2.7.0 契约统一：窗口判定交给 06_tools/lib/schedule-window.mjs 的纯函数（validator 与驱动同一份阈值），
  // 这里只把它的错误码翻译回驱动层既有 code（schedule_too_soon / schedule_too_far），文案保留人类可读窗口描述。
  const win = { min_ahead_minutes: minAheadMin, max_ahead_minutes: maxAheadMin > 0 ? maxAheadMin : undefined };
  const winCheck = checkScheduleWindow({ ms: epoch, window: win, now: now.getTime() });
  if (!winCheck.ok) {
    const code =
      winCheck.code === SCHEDULE_CODES.TOO_FAR
        ? 'schedule_too_far'
        : winCheck.code === SCHEDULE_CODES.TOO_SOON
          ? 'schedule_too_soon'
          : 'schedule_parse_failed';
    throw scheduleError(code, `定时发布时刻 ${target} 不在平台窗口内（${describeWindow(win)}）：${winCheck.message}`);
  }
  return { target, minutesAhead, rolledOver };
}

/**
 * 清掉盖在页面上的**残留遮罩**（2026-11-17 实测坑）
 *
 * 抖音「自主声明」弹窗点「确定」之后，`.semi-modal-mask` 会带着 `animate-hide`
 * 类**继续挂着**（z-index:1000 / pointer-events:auto / 铺满视口）——
 * 实测挂了 **10 秒以上**都没退干净（不是正常动画时长，像是淡出动画被卡住）。
 * 这段时间里点「定时发布」会被遮罩**整块吞掉**：
 * radio 选不中 → 「日期和时间」输入框永远不出现 → 定时发布设置失败。
 *
 * → 点之前先等它自己退（正常情况几百毫秒）；退不掉就把「正在淡出」的残影**摘掉**。
 *   只摘 `animate-hide` 且铺满视口的元素 —— 正在淡出的弹窗残影，摘了不影响表单内容。
 */
async function clearStaleOverlays(page, { step = 'douyin', timeoutMs = 2000, intervalMs = 250, delayMs = null } = {}) {
  const probe = () =>
    page.evaluate(() => {
      const sels = ['.semi-modal-mask', '.semi-overlay', '.semi-sidesheet-mask'];
      const nodes = [...document.querySelectorAll(sels.join(','))].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 50 || r.height < 50) return false; // 不是整屏遮罩
        const cs = getComputedStyle(el);
        if (cs.pointerEvents === 'none') return false; // 已经不挡了
        if (Number(cs.opacity) === 0) return false; // 已经透明了
        return true;
      });
      return nodes.length ? nodes.map((el) => String(el.className || '')) : null;
    });

  // ① 等它自己退场
  const gone = await waitFor(async () => (await probe()) === null, {
    timeout: timeoutMs,
    interval: intervalMs,
    step,
  }).catch(() => null);
  if (gone) return { cleared: 0 };

  // ② 还没退干净 → 把「正在淡出」的整屏残影直接从 DOM 摘掉
  const removed = await page
    .evaluate(() => {
      const sels = ['.semi-modal-mask', '.semi-overlay', '.semi-sidesheet-mask', '.semi-modal-wrap'];
      let n = 0;
      for (const el of document.querySelectorAll(sels.join(','))) {
        const r = el.getBoundingClientRect();
        if (r.width < 50 || r.height < 50) continue;
        const cs = getComputedStyle(el);
        if (cs.pointerEvents === 'none' || Number(cs.opacity) === 0) continue;
        const cls = String(el.className || '');
        // 只摘「正在淡出」的残影 —— 对话框已经关掉了，只剩个壳
        if (!/animate-hide|hide|leaving/i.test(cls)) continue;
        el.remove();
        n += 1;
      }
      return n;
    })
    .catch(() => 0);

  if (removed > 0) {
    warn(
      step,
      `摘掉 ${removed} 个残留遮罩（弹窗淡出动画卡住 → 会把「定时发布」那一下点击整块吞掉）`
    );
    if (delayMs === null) await humanDelay(300, 700, step);
    else await sleep(delayMs);
  }
  return { cleared: removed };
}

/**
 * 选「定时发布」并把日期时间填成 targetText。
 * @returns {{ok: boolean, value: string, reason?: string}}
 */
export async function selectSchedule(
  page,
  targetText,
  { step = 'douyin', timeoutMs = 10000, intervalMs = 400, delayMs = null } = {}
) {
  // delayMs !== null → 用固定延时（离线单测：delayMs=0，不等真人节奏）
  const delay = delayMs === null ? (a, b) => humanDelay(a, b, step) : async () => { await sleep(delayMs); };

  // ⓪ 先清掉可能盖住页面的残留遮罩 —— 不清的话下面那一下点击会被整块吞掉
  //    （2026-11-17 实测：自主声明弹窗的 mask 淡出卡住 → 定时发布永远点不中）
  await clearStaleOverlays(page, { step, timeoutMs, intervalMs, delayMs });

  // ① 点「定时发布」标签
  const clickRadio = async () => {
    const pos = await page.evaluate(() => {
      const el = [...document.querySelectorAll('span,label,div')].find((x) => {
        const t = (x.textContent || '').trim();
        const r = x.getBoundingClientRect();
        return t === '定时发布' && r.width > 5 && r.height > 5;
      });
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!pos) return false;
    await page.mouse.click(pos.x, pos.y, { label: '点定时发布' });
    await delay(1200, 2200);
    return true;
  };

  if (!(await clickRadio())) {
    return { ok: false, value: '', reason: '页面上找不到「定时发布」选项（平台改版？）' };
  }

  // ② 等「日期和时间」输入框出现（选中 radio 才展开）
  const dtAppeared = () =>
    page.evaluate(() => {
      const el = document.querySelector('input[placeholder="日期和时间"]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return r.width > 0 ? true : null;
    });

  let appeared = await waitFor(dtAppeared, { timeout: timeoutMs, interval: intervalMs, step }).catch(() => null);

  // ②' 还没出现 → 多半是又有遮罩挡着：清一次再点一次（只重试一次，绝不循环）
  if (!appeared) {
    warn(step, '点了「定时发布」但「日期和时间」输入框没出现 → 清遮罩后重试一次');
    await clearStaleOverlays(page, { step });
    if (await clickRadio()) {
      appeared = await waitFor(dtAppeared, { timeout: timeoutMs, interval: intervalMs, step }).catch(() => null);
    }
  }
  if (!appeared) {
    return { ok: false, value: '', reason: '点了「定时发布」但「日期和时间」输入框没出现' };
  }

  const readVal = () =>
    page.evaluate(() => {
      const el = document.querySelector('input[placeholder="日期和时间"]');
      return el ? (el.value || '').trim() : '';
    });

  // ③ 填值：先 fill，不生效再用键盘打
  const SEL = 'loc=css:input[placeholder="日期和时间"]';
  let value = '';
  try {
    await page.fill(SEL, targetText);
    await delay(600, 1200);
    value = await readVal();
  } catch (e) {
    warn(step, `fill 没成功（${e.message}），改用键盘输入`);
  }

  if (value !== targetText) {
    await page.click(SEL, { label: '聚焦日期时间框' });
    await delay(300, 700);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    const chunks = String(targetText).match(/[\s\S]{1,12}/g) || [targetText];
    for (const c of chunks) {
      await page.keyboard.type(c);
      await delay(40, 120);
    }
    await delay(500, 1000);
    value = await readVal();
  }

  if (value !== targetText) {
    return {
      ok: false,
      value,
      reason: `日期时间没落上（读回 "${value}"，期望 "${targetText}"）—— 请人工核对`,
    };
  }

  // ④ 关掉可能弹出的选择器面板（否则会盖住「发布」按钮）
  await page.keyboard.press('Escape');
  await delay(400, 900);

  log(step, `定时发布读回: ${value}`);
  return { ok: true, value };
}

/**
 * 把「具体时刻」**真填进**平台的定时发布控件并回读（v2.7.0 W1 真填写路径）。
 *
 * ⚠ **只设置，不点发布** —— 填完停在「定时发布」按钮前交人工点。
 * ⚠ 填不上 / 越界 → 返回 ok:false（带 code），**绝不降级为立即发布**。
 *
 * @param {object} page
 * @param {string} spec  "2027-01-01 20:00" / "2027-01-01T20:00:00+08:00" / "20:00"
 * @param {object} [opts]
 * @param {Date} [opts.now]
 * @param {number} [opts.minAheadMin=120]     平台窗口下界（≥2h）
 * @param {number} [opts.maxAheadMin=20160]   平台窗口上界（≤14d）
 * @param {object|null} [opts.resolved]       已解析好的 resolveScheduleAt 结果（避免二次解析）
 * @param {object|null} [opts.timing]         透传给 selectSchedule 的延时/超时参数（离线单测用）
 * @returns {{ok: boolean, set: boolean, value: string, target: string|null, minutesAhead: number|null, code: string|null, reason: string|null}}
 */
export async function fillDouyinSchedule(
  page,
  spec,
  {
    step = 'douyin',
    now = new Date(),
    minAheadMin = SCHEDULE_WINDOW.minAheadMin,
    maxAheadMin = SCHEDULE_WINDOW.maxAheadMin,
    resolved = null,
    timing = null,
  } = {}
) {
  let target = resolved;
  if (!target) {
    try {
      target = resolveScheduleAt(String(spec || ''), { now, minAheadMin, maxAheadMin });
    } catch (e) {
      return {
        ok: false,
        set: false,
        value: '',
        target: null,
        minutesAhead: null,
        code: (e && e.code) || 'schedule_parse_failed',
        reason: (e && e.message) || String(e),
      };
    }
  }

  const sr = await selectSchedule(page, target.target, { step, ...(timing || {}) });
  if (!sr.ok) {
    return {
      ok: false,
      set: false,
      value: sr.value || '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_fill_failed',
      reason: sr.reason || 'schedule_fill_failed',
    };
  }
  return {
    ok: true,
    set: true,
    value: sr.value,
    target: target.target,
    minutesAhead: target.minutesAhead,
    code: null,
    reason: null,
  };
}
