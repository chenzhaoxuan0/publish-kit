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

import { log, warn, humanDelay, waitFor } from './runtime.mjs';

const pad = (n) => String(n).padStart(2, '0');

/**
 * 把「11:30」这类时刻解析成平台要的 "YYYY-MM-DD HH:MM"。
 * @param {string} spec  "HH:MM" 或 "YYYY-MM-DD HH:MM"
 * @param {{now?: Date, minAheadMin?: number}} opts
 * @returns {{target: string, minutesAhead: number, rolledOver: boolean}}
 */
export function resolveScheduleAt(spec, { now = new Date(), minAheadMin = 120 } = {}) {
  const raw = String(spec || '').trim();
  if (!raw) throw new Error('定时发布时刻为空');

  let y, mo, d, hh, mi;
  const full = raw.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/);
  const hm = raw.match(/^(\d{1,2}):(\d{2})$/);

  if (full) {
    y = +full[1]; mo = +full[2]; d = +full[3]; hh = +full[4]; mi = +full[5];
  } else if (hm) {
    hh = +hm[1]; mi = +hm[2];
    if (hh > 23 || mi > 59) throw new Error(`定时发布时刻非法: ${raw}`);
    // 今天该时刻；若离现在不足 minAheadMin → 顺延到明天
    let t = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mi, 0, 0);
    if (t.getTime() - now.getTime() < minAheadMin * 60000) {
      t = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, hh, mi, 0, 0);
    }
    y = t.getFullYear(); mo = t.getMonth() + 1; d = t.getDate();
    hh = t.getHours(); mi = t.getMinutes();
  } else {
    throw new Error(`定时发布时刻格式看不懂: ${raw}（要 "HH:MM" 或 "YYYY-MM-DD HH:MM"）`);
  }

  const target = `${y}-${pad(mo)}-${pad(d)} ${pad(hh)}:${pad(mi)}`;
  const targetDate = new Date(y, mo - 1, d, hh, mi, 0, 0);
  const minutesAhead = Math.round((targetDate.getTime() - now.getTime()) / 60000);

  if (minutesAhead < minAheadMin) {
    throw new Error(
      `定时发布时刻 ${target} 离现在只有 ${minutesAhead} 分钟，` +
        `平台要求 **≥${minAheadMin} 分钟**（2 小时后）—— 请给个更晚的时刻`
    );
  }
  if (minutesAhead > 14 * 24 * 60) {
    throw new Error(`定时发布时刻 ${target} 超出平台上限（14 天内）`);
  }
  return { target, minutesAhead, rolledOver: !full };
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
async function clearStaleOverlays(page, { step = 'douyin' } = {}) {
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
    timeout: 2000,
    interval: 250,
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
    await humanDelay(300, 700, step);
  }
  return { cleared: removed };
}

/**
 * 选「定时发布」并把日期时间填成 targetText。
 * @returns {{ok: boolean, value: string, reason?: string}}
 */
export async function selectSchedule(page, targetText, { step = 'douyin' } = {}) {
  // ⓪ 先清掉可能盖住页面的残留遮罩 —— 不清的话下面那一下点击会被整块吞掉
  //    （2026-11-17 实测：自主声明弹窗的 mask 淡出卡住 → 定时发布永远点不中）
  await clearStaleOverlays(page, { step });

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
    await humanDelay(1200, 2200, step);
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

  let appeared = await waitFor(dtAppeared, { timeout: 10000, interval: 400, step }).catch(() => null);

  // ②' 还没出现 → 多半是又有遮罩挡着：清一次再点一次（只重试一次，绝不循环）
  if (!appeared) {
    warn(step, '点了「定时发布」但「日期和时间」输入框没出现 → 清遮罩后重试一次');
    await clearStaleOverlays(page, { step });
    if (await clickRadio()) {
      appeared = await waitFor(dtAppeared, { timeout: 8000, interval: 400, step }).catch(() => null);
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
    await humanDelay(600, 1200, step);
    value = await readVal();
  } catch (e) {
    warn(step, `fill 没成功（${e.message}），改用键盘输入`);
  }

  if (value !== targetText) {
    await page.click(SEL, { label: '聚焦日期时间框' });
    await humanDelay(300, 700, step);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    const chunks = String(targetText).match(/[\s\S]{1,12}/g) || [targetText];
    for (const c of chunks) {
      await page.keyboard.type(c);
      await humanDelay(40, 120, step);
    }
    await humanDelay(500, 1000, step);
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
  await humanDelay(400, 900, step);

  log(step, `定时发布读回: ${value}`);
  return { ok: true, value };
}
