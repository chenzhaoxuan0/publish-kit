// lib/shipinhao-schedule.mjs — 视频号「定时发表」**真填写**（v2.7.0 W1-③）
//
// ⚠ 平台窗口（2026-12-31 live 探针实测，**无页面文案**，按控件约束取证）：
//   · 日历里**过去的日子被禁**（weui-desktop-picker__disabled），
//     小时列也禁掉 < 当前小时的那几项（实测 04:38 时 00/01/02/03 被禁）；
//     分钟列只禁 < 当前分钟的那几项 → 硬约束 = **不能选过去**。
//   · 平台**预填默认值 = 现在 + 2 小时、向上取整到整点**（实测 04:38 → 07:00）。
//   · 日历**只能往后翻一个月**（实测 2026-12 → 2027-01 后「下一月」按钮消失），
//     下个月整月可选（usable 31/31）→ 上界取 30 天（保守，落在实测可达范围内）。
//
// ⚠ 控件（实测 DOM，wujie shadowRoot 内）：
//   .post-time-wrap label.weui-desktop-form__check-label（input[value=1]=定时 / 0=不定时）
//   → input.weui-desktop-form__input[placeholder="请选择发表时间"]（**只读**显示，值 "YYYY-MM-DD HH:MM"）
//   → .weui-desktop-picker__panel
//       ├ .weui-desktop-picker__panel__hd：.weui-desktop-picker__panel__label（"2026年" "12月"）
//       │    + button.weui-desktop-btn__icon__left / __right（翻月）
//       ├ .weui-desktop-picker__panel__bd：日格 <a>（faded=别月、disabled=过去、current=今天）
//       └ .weui-desktop-picker__panel-fd：dl.weui-desktop-picker__time
//            ├ input.weui-desktop-form__input（type=text，值 "07:00"，**可写**）
//            ├ i.weui-desktop-icon__time（时钟图标 = 展开时/分两列）
//            └ dd.weui-desktop-picker__dd__time（展开后才有尺寸）
//                 ├ ol.weui-desktop-picker__time__hour   （24 个 li）
//                 └ ol.weui-desktop-picker__time__minute （60 个 li）
//
// ⚠ Escape **无效**（只能点「不定时」label 复原）—— 复原逻辑沿用 verifyShipinhaoSchedule。
// ⚠ 填不上 / 越界 → ok:false（带 code），**绝不降级为「不定时/立即发表」**。

import { resolveScheduleAt } from './douyin-schedule.mjs';

// 三分支分类器共用（具体时刻 = 真填写 / readonly_verify = 只读校验 / 缺省 = 零触碰）
export { classifyScheduleSpec, SCHEDULE_MODE } from './douyin-schedule.mjs';
import { log, warn, waitFor, sleep } from './runtime.mjs';

const pad = (n) => String(n).padStart(2, '0');

/** 视频号定时发表窗口（实测控件约束，非页面文案） */
export const SHIPINHAO_SCHEDULE_WINDOW = { minAheadMin: 60, maxAheadMin: 30 * 24 * 60 };

export const SHIPINHAO_PICKER = {
  timeInput: 'input.weui-desktop-form__input[placeholder="请选择发表时间"]',
  panel: '.weui-desktop-picker__panel',
  label: '.weui-desktop-picker__panel__label',
  nextMonth: 'button.weui-desktop-btn__icon__right',
  prevMonth: 'button.weui-desktop-btn__icon__left',
  timeDisplay: 'dl.weui-desktop-picker__time input.weui-desktop-form__input',
  clockIcon: 'i.weui-desktop-icon__time',
  hourList: 'ol.weui-desktop-picker__time__hour',
  minuteList: 'ol.weui-desktop-picker__time__minute',
};

/** "YYYY-MM-DD HH:MM" → {y,mo,d,hh,mi} */
export function parseScheduleTarget(target) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(target || '').trim());
  if (!m) return null;
  return { y: +m[1], mo: +m[2], d: +m[3], hh: +m[4], mi: +m[5] };
}

export function normalizeTimeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** 读当前态：radio 勾没勾 / 主输入框的值 / 面板是否可见 / 面板当前年月 */
async function readState(page) {
  return page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const wrap = root.querySelector('.post-time-wrap');
      const inp = root.querySelector('input.weui-desktop-form__input[placeholder="请选择发表时间"]');
      const panel = root.querySelector('.weui-desktop-picker__panel');
      const pr = panel?.getBoundingClientRect?.();
      const labs = [...(panel?.querySelectorAll('.weui-desktop-picker__panel__label') || [])].map((x) => String(x.textContent || '').trim());
      const on = [...(wrap?.querySelectorAll('label.weui-desktop-form__check-label') || [])].find((l) => l.querySelector('input[value="1"]'));
      const off = [...(wrap?.querySelectorAll('label.weui-desktop-form__check-label') || [])].find((l) => l.querySelector('input[value="0"]'));
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      };
      return {
        onChecked: Boolean(on?.querySelector('input[value="1"]')?.checked),
        offChecked: Boolean(off?.querySelector('input[value="0"]')?.checked),
        on: rect(on),
        off: rect(off),
        value: inp ? String(inp.value || '').trim() : '',
        panelVisible: Boolean(panel && pr && pr.width > 50 && pr.height > 50),
        labels: labs,
        inputRect: rect(inp),
      };
    })
    .catch(() => null);
}

/** 点「定时」label（value=1）并等主输入框挂载 */
async function enableSchedule(page, { step = 'shipinhao' } = {}) {
  let st = await readState(page);
  if (!st) return { ok: false, reason: 'schedule_state_unreadable' };
  if (!st.onChecked) {
    if (!st.on) return { ok: false, reason: 'schedule_radio_not_found' };
    await page.mouse.click(st.on.x, st.on.y, { label: '切换视频号定时发表' });
  }
  const ok = await waitFor(
    async () => {
      const s = await readState(page);
      return s && s.onChecked && s.value ? true : null;
    },
    { timeout: 5000, interval: 200, step }
  ).catch(() => null);
  if (!ok) return { ok: false, reason: 'schedule_picker_not_mounted' };
  return { ok: true };
}

/** 打开日历面板 */
async function openPanel(page, { step = 'shipinhao' } = {}) {
  const st = await readState(page);
  if (!st?.inputRect) return { ok: false, reason: 'schedule_time_input_not_found' };
  await page.mouse.click(st.inputRect.x, st.inputRect.y, { label: '展开视频号定时日历面板' });
  const ok = await waitFor(
    async () => {
      const s = await readState(page);
      return s && s.panelVisible ? true : null;
    },
    { timeout: 4000, interval: 200, step }
  ).catch(() => null);
  if (!ok) return { ok: false, reason: 'schedule_panel_not_opened' };
  return { ok: true };
}

/** 翻到目标年月（实测只能往后翻一个月） */
async function gotoMonth(page, y, mo, { step = 'shipinhao' } = {}) {
  for (let guard = 0; guard < 4; guard++) {
    const st = await readState(page);
    if (!st) return { ok: false, reason: 'schedule_panel_unreadable' };
    const cy = Number((st.labels[0] || '').replace(/[^0-9]/g, ''));
    const cm = Number((st.labels[1] || '').replace(/[^0-9]/g, ''));
    if (!cy || !cm) return { ok: false, reason: 'schedule_month_label_unreadable' };
    const cur = cy * 12 + (cm - 1);
    const want = y * 12 + (mo - 1);
    if (cur === want) return { ok: true };
    const dir = want > cur ? 'nextMonth' : 'prevMonth';
    const pt = await page
      .evaluate((c) => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const panel = root.querySelector('.weui-desktop-picker__panel');
        const el = panel?.querySelector(c.sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, { sel: SHIPINHAO_PICKER[dir] })
      .catch(() => null);
    if (!pt) return { ok: false, reason: 'schedule_month_nav_missing' };
    await page.mouse.click(pt.x, pt.y, { label: dir === 'nextMonth' ? '下一月' : '上一月' });
    await sleep(600);
  }
  return { ok: false, reason: 'schedule_month_nav_stuck' };
}

/** 点目标日格（当前月、非 faded、非 disabled） */
async function pickDay(page, day, { step = 'shipinhao' } = {}) {
  const pt = await page
    .evaluate((c) => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const panel = root.querySelector('.weui-desktop-picker__panel');
      if (!panel) return null;
      const cells = [...panel.querySelectorAll('a')];
      const hit = cells.find((a) => {
        const t = String(a.textContent || '').trim();
        if (t !== String(c.day)) return false;
        const cls = String(a.className || '');
        if (/disabled/.test(cls)) return false;
        if (/faded/.test(cls)) return false; // 别月的淡格不走（目标月已翻到位）
        return true;
      });
      if (!hit) return null;
      hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, { day })
    .catch(() => null);
  if (!pt) return { ok: false, reason: 'schedule_day_not_selectable' };
  await page.mouse.click(pt.x, pt.y, { label: '选日期 ' + day });
  await sleep(500);
  return { ok: true };
}

/** 展开时/分两列（点时钟图标） */
async function openTimeDropdown(page, { step = 'shipinhao' } = {}) {
  const pt = await page
    .evaluate((c) => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const el = root.querySelector(c.sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, { sel: SHIPINHAO_PICKER.clockIcon })
    .catch(() => null);
  if (!pt) return { ok: false, reason: 'schedule_clock_icon_not_found' };
  await page.mouse.click(pt.x, pt.y, { label: '展开时间选择' });
  await sleep(500);
  return { ok: true };
}

/** 点某列里的某个数字（时 = 2 位，列 = hour/minute） */
async function pickTimeColumn(page, column, value, { step = 'shipinhao' } = {}) {
  const want = pad(value);
  const scroll = await page
    .evaluate((c) => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const list = root.querySelector(c.list);
      if (!list) return null;
      const hit = [...list.querySelectorAll('li')].find((li) => String(li.textContent || '').trim() === c.want);
      if (!hit) return null;
      if (String(hit.className || '').includes('disabled')) return { disabled: true };
      hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
      return { found: true };
    }, { list: column === 'hour' ? SHIPINHAO_PICKER.hourList : SHIPINHAO_PICKER.minuteList, want })
    .catch(() => null);
  if (!scroll?.found) return { ok: false, reason: scroll?.disabled ? 'schedule_time_option_disabled' : 'schedule_time_option_not_found' };

  await sleep(250);

  const pt = await page
    .evaluate((c) => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const list = root.querySelector(c.list);
      if (!list) return null;
      const hit = [...list.querySelectorAll('li')].find((li) => String(li.textContent || '').trim() === c.want);
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, { list: column === 'hour' ? SHIPINHAO_PICKER.hourList : SHIPINHAO_PICKER.minuteList, want })
    .catch(() => null);
  if (!pt) return { ok: false, reason: 'schedule_time_option_not_clickable' };
  await page.mouse.click(pt.x, pt.y, { label: '选' + (column === 'hour' ? '时' : '分') + '=' + want });
  await sleep(400);
  return { ok: true };
}

/** 直接往面板里的时间输入框写 "HH:MM"（原生 input + input/change 事件）—— 兜底路径 */
async function typeTimeInput(page, hh, mi, { step = 'shipinhao' } = {}) {
  const want = pad(hh) + ':' + pad(mi);
  const done = await page
    .evaluate((c) => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const el = root.querySelector(c.sel);
      if (!el) return { ok: false, reason: 'time_input_not_found' };
      const proto = typeof window !== 'undefined' && window.HTMLInputElement ? window.HTMLInputElement.prototype : null;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
      if (setter && setter.set) setter.set.call(el, c.want);
      else el.value = c.want;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur && el.blur();
      return { ok: true, value: String(el.value || '') };
    }, { sel: SHIPINHAO_PICKER.timeDisplay, want })
    .catch(() => null);
  await sleep(500);
  return { ok: Boolean(done?.ok), reason: done?.reason || '', value: done?.value || '' };
}

/**
 * 把具体时刻**真填进**视频号的「定时发表」并回读。
 *
 * ⚠ 填完**留在「定时」态**（value=1 radio 保持勾选），绝不点「发表」。
 * ⚠ 填不上 / 越界 → ok:false（带 code），绝不降级为「不定时」。
 *
 * @returns {{ok:boolean,set:boolean,value:string,target:string|null,minutesAhead:number|null,
 *            code:string|null,reason:string|null,appliedTo:string,restoreToImmediate:boolean}}
 */
export async function fillShipinhaoSchedule(
  page,
  spec,
  {
    step = 'shipinhao',
    now = new Date(),
    minAheadMin = SHIPINHAO_SCHEDULE_WINDOW.minAheadMin,
    maxAheadMin = SHIPINHAO_SCHEDULE_WINDOW.maxAheadMin,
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
        appliedTo: 'none',
        restoreToImmediate: false,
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
      restoreToImmediate: false,
    };
  }

  const enabled = await enableSchedule(page, { step, ...(timing || {}) });
  if (!enabled.ok) {
    return {
      ok: false,
      set: false,
      value: '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_fill_failed',
      reason: enabled.reason,
      appliedTo: 'none',
      restoreToImmediate: false,
    };
  }

  let opened = await openPanel(page, { step });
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
      restoreToImmediate: false,
    };
  }

  const nav = await gotoMonth(page, parts.y, parts.mo, { step });
  if (!nav.ok) {
    return {
      ok: false,
      set: false,
      value: '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_fill_failed',
      reason: nav.reason,
      appliedTo: 'none',
      restoreToImmediate: false,
    };
  }

  const day = await pickDay(page, parts.d, { step });
  if (!day.ok) {
    return {
      ok: false,
      set: false,
      value: '',
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: 'schedule_fill_failed',
      reason: day.reason,
      appliedTo: 'none',
      restoreToImmediate: false,
    };
  }

  // 点日格后面板可能收起 → 重开一次再设时间
  const st = await readState(page);
  if (!st?.panelVisible) {
    const re = await openPanel(page, { step });
    if (!re.ok) {
      return {
        ok: false,
        set: false,
        value: '',
        target: target.target,
        minutesAhead: target.minutesAhead,
        code: 'schedule_fill_failed',
        reason: re.reason,
        appliedTo: 'none',
        restoreToImmediate: false,
      };
    }
  }

  // ① 原生路径：点时钟 → 点时 → 点分
  const clock = await openTimeDropdown(page, { step });
  let timeOk = false;
  let timeFail = clock.ok ? '' : clock.reason;
  if (clock.ok) {
    const h = await pickTimeColumn(page, 'hour', parts.hh, { step });
    if (!h.ok) {
      timeFail = h.reason;
    } else {
      let m = await pickTimeColumn(page, 'minute', parts.mi, { step });
      if (!m.ok) {
        // 点完小时后下拉可能收起 → 重新展开再点分钟
        await openTimeDropdown(page, { step });
        m = await pickTimeColumn(page, 'minute', parts.mi, { step });
      }
      if (!m.ok) timeFail = m.reason;
      timeOk = m.ok;
    }
  }
  // ② 兜底：直接写面板里的时间输入框（原生 input + 事件，随后回读验证）
  if (!timeOk) {
    await typeTimeInput(page, parts.hh, parts.mi, { step });
  }

  const back = await readState(page);
  const readback = normalizeTimeText(back?.value);
  if (!readback || !(readback === target.target || readback.startsWith(target.target))) {
    warn(
      step,
      '视频号定时发表回读「' + (readback || '(空)') + '」≠ 期望「' + target.target + '」—— 请人工在页面里核对'
    );
    const disabledByPlatform = /disabled/.test(timeFail);
    return {
      ok: false,
      set: false,
      value: readback,
      target: target.target,
      minutesAhead: target.minutesAhead,
      code: disabledByPlatform ? 'schedule_fill_failed' : 'schedule_readback_mismatch',
      reason:
        (disabledByPlatform ? '平台把目标时/分禁用了（' + timeFail + '）；' : '') +
        '定时发表回读「' + (readback || '(空)') + '」≠ 期望「' + target.target + '」',
      appliedTo: 'none',
      restoreToImmediate: false,
    };
  }

  log(step, '视频号定时发表读回: ' + readback + '（保持「定时」态，未点「发表」）');
  return {
    ok: true,
    set: true,
    value: readback,
    target: target.target,
    minutesAhead: target.minutesAhead,
    code: null,
    reason: null,
    appliedTo: 'form',
    restoreToImmediate: false,
  };
}

/** 复原「不定时」（Escape 无效，只能点 label）—— live 测完要还原时用 */
export async function restoreShipinhaoImmediate(page, { step = 'shipinhao' } = {}) {
  const st = await readState(page);
  if (!st) return { ok: false, reason: 'schedule_state_unreadable' };
  if (st.offChecked) return { ok: true, already: true };
  if (!st.off) return { ok: false, reason: 'schedule_radio_not_found' };
  await page.mouse.click(st.off.x, st.off.y, { label: '恢复视频号不定时' });
  const ok = await waitFor(
    async () => {
      const s = await readState(page);
      return s && s.offChecked ? true : null;
    },
    { timeout: 4000, interval: 200, step }
  ).catch(() => null);
  return { ok: Boolean(ok), already: false };
}
