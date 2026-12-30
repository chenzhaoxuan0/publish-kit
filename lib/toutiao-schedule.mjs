// lib/toutiao-schedule.mjs — 头条「定时发布」**真填写**（视频 + 长文共用，v2.7.0 W1-②）
//
// ⚠ 平台窗口（2026-12-30 live 探针实测，**页面文案原文**）：
//   「请选择当前时间后 2小时 至 7天 进行定时发布」
//   → 目标时刻必须 ≥2 小时后、≤7 天内；
//     日期下拉恒为 8 项（今天 … 今天+7 天）→ 与文案互证。
//
// ⚠ 控件（实测 DOM）：
//   · 视频：底部 `button.action-footer-btn.timer`
//           → 弹窗 `.byte-modal.common-timing-picker.video-publish-timer-picker`
//   · 长文：底部「定时发布」button（**不是**「预览并定时发布」）
//           → 弹窗 `.byte-modal.common-timing-picker`（无 video-publish-timer-picker 类）
//   · 弹窗内三个 byte-select：`.day-select`（"12月31日"）/ `.hour-select`（"15"）/ `.minute-select`（"23"）
//   · 选完**实时回显**：视频 `span.timer-time`、长文 `span.publish-time` → "2026-12-31 15:23"
//     弹窗灰字「本文将于北京时间 2026-12-31 15:23 发布」
//
// ⚠ **绝不点弹窗里的确认按钮**（红线）：
//   · 长文弹窗主按钮 =「预览并定时发布」= 最终提交 → 绝对不点
//   · 视频弹窗主按钮 =「定时发布」= 与红线同义的提交动词；页面另有红色「发布」入口，
//     而「证据不足就当它只上时间」在这里站不住（点下去可能直接定时提交视频）→ 按红线**不点**
//   → bot 只把时间**选进定时控件**并回读一致，弹窗留给人工点确认。
//     这与抖音口径一致：bot 设时间、人工点最后的「定时发布」。
//
// ⚠ 填不上 / 越界 → 返回 ok:false（带 code），**绝不降级为立即发布**。

import { resolveScheduleAt } from './douyin-schedule.mjs';

// 三分支分类器共用（具体时刻 = 真填写 / readonly_verify = 只读校验 / 缺省 = 零触碰）
export { classifyScheduleSpec, SCHEDULE_MODE } from './douyin-schedule.mjs';
import { log, warn, waitFor, sleep } from './runtime.mjs';

const pad = (n) => String(n).padStart(2, '0');

/** 头条定时窗口：≥120 分钟（2 小时后）、≤10080 分钟（7 天内） */
export const TOUTIAO_SCHEDULE_WINDOW = { minAheadMin: 120, maxAheadMin: 7 * 24 * 60 };

/** 两个目标共用的弹窗结构（kind 不同只是弹窗 class 与回显 span 不同） */
export const TOUTIAO_PICKER = {
  video: {
    kind: 'video',
    modal: '.byte-modal.common-timing-picker.video-publish-timer-picker',
    timeSel: 'span.timer-time',
    label: '头条视频',
  },
  article: {
    kind: 'article',
    modal: '.byte-modal.common-timing-picker',
    timeSel: 'span.publish-time',
    label: '头条长文',
  },
};

/** "YYYY-MM-DD HH:MM" → {y,mo,d,hh,mi} */
export function parseScheduleTarget(target) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(target || '').trim());
  if (!m) return null;
  return { y: +m[1], mo: +m[2], d: +m[3], hh: +m[4], mi: +m[5] };
}

/** 归一化页面时间串（"2026-12-31  15:23" → "2026-12-31 15:23"） */
export function normalizeTimeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** 弹窗是否已挂载（可见） */
async function modalVisible(page, cfg) {
  return page
    .evaluate((c) => {
      const m = document.querySelector(c.modal);
      if (!m) return false;
      const r = m.getBoundingClientRect();
      return r.width > 50 && r.height > 20;
    }, cfg)
    .catch(() => false);
}

/** 打开定时弹窗（视频点 .action-footer-btn.timer；长文找文案精确等于「定时发布」的按钮） */
async function openToutiaoPicker(page, cfg, { step = 'toutiao' } = {}) {
  const opener = await page
    .evaluate((c) => {
      let el = null;
      if (c.kind === 'video') {
        el = document.querySelector(c.opener);
      } else {
        const modal = document.querySelector(c.modal);
        el = [...document.querySelectorAll('button')].find((b) => {
          const t = String(b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim();
          if (t !== '定时发布') return false;
          if (modal && typeof modal.contains === 'function' && modal.contains(b)) return false;
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }) || null;
      }
      if (!el) return null;
      if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim() };
    }, { kind: cfg.kind, modal: cfg.modal, opener: cfg.kind === 'video' ? 'button.action-footer-btn.timer' : '' })
    .catch(() => null);
  if (!opener) return { ok: false, reason: 'timer_button_not_found' };

  await page.mouse.click(opener.x, opener.y, { label: '打开定时发布弹窗' });

  const opened = await waitFor(
    async () => {
      const ok = await modalVisible(page, cfg);
      return ok ? true : null;
    },
    { timeout: 6000, interval: 250, step }
  ).catch(() => null);
  if (!opened) return { ok: false, reason: 'schedule_modal_not_opened' };
  return { ok: true, opener };
}

/**
 * 选一个 byte-select 的选项（day 用 "MM月DD日"，hour/minute 用数字）。
 * 走**控件原生交互**：点开下拉 → 滚进视口 → 点选项 → 回读 select 显示值。
 */
async function pickSelect(page, cfg, which, want, { step = 'toutiao' } = {}) {
  const view = await page
    .evaluate((c) => {
      const m = document.querySelector(c.modal);
      if (!m) return null;
      const sel = m.querySelector('.' + c.which + '-select');
      if (!sel) return null;
      const v = sel.querySelector('.byte-select-view') || sel;
      if (v.scrollIntoView) v.scrollIntoView({ block: 'center' });
      const r = v.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, { modal: cfg.modal, which })
    .catch(() => null);
  if (!view) return { ok: false, reason: which + '_select_not_found' };

  await page.mouse.click(view.x, view.y, { label: '打开' + which + '下拉' });

  const popup = await waitFor(
    async () => {
      const ok = await page
        .evaluate(() => {
          const pops = [...document.querySelectorAll('.byte-select-popup')].filter((p) => {
            const r = p.getBoundingClientRect();
            return r.width > 20 && r.height > 10;
          });
          return pops.length ? true : null;
        })
        .catch(() => null);
      return ok || null;
    },
    { timeout: 4000, interval: 200, step }
  ).catch(() => null);
  if (!popup) return { ok: false, reason: which + '_popup_not_opened' };

  // ① 先把目标项滚进视口（分钟列 60 项，多数在视口外）
  const found = await page
    .evaluate((c) => {
      const pops = [...document.querySelectorAll('.byte-select-popup')].filter((p) => {
        const r = p.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
      const pop = pops[pops.length - 1];
      if (!pop) return { none: true };
      const opts = [...pop.querySelectorAll('.byte-select-option')];
      const hit = opts.find((o) => {
        const t = String(o.innerText || o.textContent || '').replace(/\s+/g, ' ').trim();
        if (c.numeric !== undefined && c.numeric !== null) return Number(t) === c.numeric;
        return t === c.text;
      });
      if (!hit) {
        return { none: true, sample: opts.map((o) => String(o.innerText || '').trim()).slice(0, 12) };
      }
      if (hit.scrollIntoView) hit.scrollIntoView({ block: 'center' });
      return { found: true };
    }, want)
    .catch(() => ({ none: true }));
  if (!found?.found) {
    return { ok: false, reason: which + '_option_not_found', sample: found?.sample || [] };
  }

  await sleep(250); // 等滚动后布局稳定，再量坐标（click.mjs 同款教训）

  const pt = await page
    .evaluate((c) => {
      const pops = [...document.querySelectorAll('.byte-select-popup')].filter((p) => {
        const r = p.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
      const pop = pops[pops.length - 1];
      if (!pop) return null;
      const hit = [...pop.querySelectorAll('.byte-select-option')].find((o) => {
        const t = String(o.innerText || o.textContent || '').replace(/\s+/g, ' ').trim();
        if (c.numeric !== undefined && c.numeric !== null) return Number(t) === c.numeric;
        return t === c.text;
      });
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: String(hit.innerText || hit.textContent || '').trim() };
    }, want)
    .catch(() => null);
  if (!pt) return { ok: false, reason: which + '_option_not_clickable' };

  await page.mouse.click(pt.x, pt.y, { label: '选' + which + '=' + pt.text });

  // ② 回读 select 自己的显示值
  const got = await waitFor(
    async () => {
      const v = await page
        .evaluate((c) => {
          const m = document.querySelector(c.modal);
          if (!m) return null;
          const sel = m.querySelector('.' + c.which + '-select');
          if (!sel) return null;
          const node = sel.querySelector('.byte-select-view-value') || sel.querySelector('.byte-select-view') || sel;
          return String(node.textContent || '').replace(/\s+/g, ' ').trim();
        }, { modal: cfg.modal, which })
        .catch(() => null);
      if (!v) return null;
      const hit =
        want.numeric !== undefined && want.numeric !== null ? Number(v) === want.numeric : v === want.text;
      return hit ? v : null;
    },
    { timeout: 4000, interval: 200, step }
  ).catch(() => null);
  if (!got) return { ok: false, reason: which + '_readback_mismatch' };
  return { ok: true, value: got };
}

/** 回读弹窗里的时间（视频 span.timer-time / 长文 span.publish-time） */
async function readPickerTime(page, cfg) {
  return page
    .evaluate((c) => {
      const m = document.querySelector(c.modal);
      if (!m) return null;
      const el = m.querySelector(c.timeSel);
      const t = el ? String(el.textContent || '').replace(/\s+/g, ' ').trim() : '';
      const day = m.querySelector('.day-select .byte-select-view-value') || m.querySelector('.day-select');
      const hour = m.querySelector('.hour-select .byte-select-view-value') || m.querySelector('.hour-select');
      const minute = m.querySelector('.minute-select .byte-select-view-value') || m.querySelector('.minute-select');
      return {
        time: t,
        day: day ? String(day.textContent || '').replace(/\s+/g, ' ').trim() : '',
        hour: hour ? String(hour.textContent || '').replace(/\s+/g, ' ').trim() : '',
        minute: minute ? String(minute.textContent || '').replace(/\s+/g, ' ').trim() : '',
        modalText: String(m.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240),
      };
    }, cfg)
    .catch(() => null);
}

/**
 * 把具体时刻**真填进**头条的定时发布控件并回读。
 *
 * ⚠ 只设置，**不点弹窗确认按钮**（红线）→ 弹窗留在页面上等人工点确认。
 * ⚠ 填不上 / 越界 → ok:false（带 code），绝不降级为立即发布。
 *
 * @returns {{ok:boolean,set:boolean,value:string,target:string|null,minutesAhead:number|null,
 *            code:string|null,reason:string|null,appliedTo:string,confirmRequired:boolean}}
 */
export async function fillToutiaoSchedule(
  page,
  spec,
  {
    kind = 'video',
    step = 'toutiao',
    now = new Date(),
    minAheadMin = TOUTIAO_SCHEDULE_WINDOW.minAheadMin,
    maxAheadMin = TOUTIAO_SCHEDULE_WINDOW.maxAheadMin,
    resolved = null,
    timing = null,
  } = {}
) {
  const cfg = TOUTIAO_PICKER[kind] || TOUTIAO_PICKER.video;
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
        appliedTo: 'none',
        confirmRequired: false,
      };
    }
  }

  const parts = parseScheduleTarget(target.target);
  if (!parts) {
    return {
      ok: false,
      set: false,
      value: '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_parse_failed',
      reason: '目标时刻解析失败：' + target.target,
      appliedTo: 'none',
      confirmRequired: false,
    };
  }

  const opened = await openToutiaoPicker(page, cfg, { step, ...(timing || {}) });
  if (!opened.ok) {
    return {
      ok: false,
      set: false,
      value: '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_fill_failed',
      reason: opened.reason,
      appliedTo: 'none',
      confirmRequired: false,
    };
  }

  const dayText = pad(parts.mo) + '月' + pad(parts.d) + '日';
  const picks = [
    ['day', { text: dayText }],
    ['hour', { numeric: parts.hh }],
    ['minute', { numeric: parts.mi }],
  ];
  for (const [which, want] of picks) {
    const r = await pickSelect(page, cfg, which, want, { step, ...(timing || {}) });
    if (!r.ok) {
      return {
        ok: false,
        set: false,
        value: '',
        target: target.target,
        minutesAhead: target.minutesAhead,
        code: 'schedule_fill_failed',
        reason: which + ' 没选上：' + r.reason + (r.sample && r.sample.length ? '（可选：' + r.sample.join('/') + '）' : ''),
        appliedTo: 'none',
        confirmRequired: false,
      };
    }
  }

  const back = await readPickerTime(page, cfg);
  const readback = normalizeTimeText(back?.time);
  if (!readback || !(readback === target.target || readback.startsWith(target.target))) {
    return {
      ok: false,
      set: false,
      value: readback,
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_readback_mismatch',
      reason:
        '定时控件回读「' + (readback || '(空)') + '」≠ 期望「' + target.target + '」—— 请人工核对' +
        '（平台有可能把非法时刻静默回落成默认时间）',
      appliedTo: 'none',
      confirmRequired: false,
    };
  }

  log(step, '定时发布读回: ' + readback + '（弹窗内已选好，确认按钮按红线未点 → 交人工点）');
  return {
    ok: true,
    set: true,
    value: readback,
    target: target.target,
    minutesAhead: target.minutesAhead,
    code: null,
    reason: null,
    appliedTo: 'picker',
    confirmRequired: true,
    pickerText: back?.modalText || '',
  };
}
