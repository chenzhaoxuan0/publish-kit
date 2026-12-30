// lib/form-controls.mjs — 上传页表单控件的通用驱动 helper（2026-12-21 合成填写轮固化）
//
// ── 来源 ────────────────────────────────────────────────────────────────
//   合成填写实测轮（round1）在真机上逐点验证过 10/10 PASS：
//   B站专栏 B15 可见范围 / B16 评论开关 / B17 精选评论 / B18 定时发布开关 / B23 文档导入，
//   抖音文章 D28 谁可以看 / D29 发布时间，头条文章 T5 添加位置 / T10 定时发布。
//   本文件把那些「验证过的控件路径」收进 lib，供三处共用：
//     ① 平台 driver（platforms/bilibili-opus.mjs / douyin-article.mjs / toutiao-article.mjs）
//     ② 合成填写回归测试（05_ops/eval/synthetic-fill/，直接调这里的函数）
//     ③ 草稿清理工具（06_tools/lib/drafts-ego.mjs 用头条草稿段）
//
// ── 平台坑位（实测，全写进各 helper 里）─────────────────────────────────
//   B站专栏（VUI 组件库）：
//     · 开关是 **0×0 隐藏 input**（`div.vui_switch--switch > input.vui_switch-input`）
//       → 必须点**外层 div** 的中心；状态读外层 `is-checked` 类，**不要信 input.checked**。
//     · 单选是 `input.vui_radio--input-original`，从 `closest('label')` 的文案定位。
//     · 发布设置面板是 **sticky 工具栏覆盖层**（`<eva3-toolbar-import>` 会拦截点击）
//       → 滚动后先 `window.scrollTo(0,0)` 或改坐标点击，否则 page.click 超时。
//     · 定时发布开关打开后出现 `div.date-time-picker`（.date-input/.time-input 两个
//       **div-picker，不是 input**）→ 回读取 innerText，没有 input.value 可读。
//     · 文档导入弹窗挂在 **`<eva3-toolbar-import>` 的 shadowRoot** 里：
//       `document.querySelector` 找不到（不穿透），但 `page.setInputFiles('input.file-input')`
//       的选择器**能穿透** → 读弹窗用 `host.shadowRoot`，塞文件用 setInputFiles。
//       ⚠ 导入会**覆盖**原正文（弹窗原文「导入的内容将覆盖原有内容」）。
//   抖音文章（Semi Design + hash class）：
//     · 谁可以看的「radio」其实是 `input[type=checkbox]`（class radio-native-*），
//       必须点**外层 label.radio-d4zkru**；input.checked 可正确回读。
//     · 发布时间切「定时发布」→ `input[placeholder="日期和时间"]` 出现，
//       平台预填 = 当前+2h；回选「立即发布」输入框消失（值为 null）。
//   头条文章（byte-ui）：
//     · 添加位置是 byte-select：点 `.position-select .byte-select-view` →
//       `.byte-select-popup > li.byte-select-option`（368 项，非懒加载）；
//       hover 后 `.byte-select-clear-icon` 清空回 placeholder。
//     · 定时发布有**封面必填门槛**：默认「单图」未传图时点「定时发布」只弹 toast
//       「请完成封面图设置」（不弹时间窗）→ 先切「无封面」radio 再点才弹
//       `.byte-modal.common-timing-picker`（默认 = 当前+2h，可选 +2h~7 天）。
//     · 编辑器空态判据**不能用 textContent 长度**（placeholder「请输入正文」占 5 字）
//       → 用 footer 计数器「共 N 字」。
//     · **填单即自动落草稿**（「草稿已保存」）→ 任何测试都要配 `deleteToutiaoDraftsByPrefix`。
//
// ── 红线（与 driver 一致）─────────────────────────────────────────────
//   · 绝不点任何发布/提交按钮（「发布」「预览并发布」「预览并定时发布」只读文案不点）。
//   · 业务字段不猜：所有 setter 只在调用方**显式给值**时动控件，找不到就返回 found:false。
//   · 定时类：默认只做**只读校验**（开控件 → 回读默认值 → 还原）；设未来时间 = owner 决策。

import { log, warn, humanDelay, waitFor, sleep, slash } from './runtime.mjs';
import { clickVerified } from './click.mjs';

// ══ 通用：toast / 校验错误观察器 ═══════════════════════════════════════════

/**
 * 装 toast 观察器（round1 T10 教训：点了「定时发布」没弹窗，真因是封面校验 toast
 * —— 不抓 toast 会把校验拦截误判成 PASS/FAIL）。
 * 用法：const obs = await startToastObserver(page); …; const toasts = await obs.stop();
 * @returns {{stop(): Promise<Array<{cls:string,text:string}>>}}
 */
export function startToastObserver(page) {
  return page
    .evaluate(() => {
      window.__opToasts = [];
      window.__opToastSeen = new WeakSet();
      window.__opToastTimer = setInterval(() => {
        for (const el of document.querySelectorAll('div, span, p, section')) {
          const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
          if (!txt || txt.length > 140) continue;
          if (!/message|toast|notice|tip|alert|error|dialog|popup|tooltip/i.test(String(el.className || '')))
            continue;
          if (window.__opToastSeen.has(el)) continue;
          window.__opToastSeen.add(el);
          window.__opToasts.push({ cls: String(el.className || '').slice(0, 60), text: txt.slice(0, 140) });
        }
      }, 100);
      return { installed: true };
    })
    .catch(() => ({ installed: false }))
    .then((st) => ({
      installed: Boolean(st && st.installed),
      // R9 case 11 实测缺陷：调用方（verifyToutiaoSchedule）按本函数 JSDoc 契约调 obs.stop()，
      // 但此前返回值只有 {installed} 没有 stop 方法 → 只读校验一执行就抛
      // 「obs.stop is not a function」。统一在这里补收尾 API（委托 stopToastObserver；
      // 安装失败时 stop 仍安全返回 []），调用点无需各改一处。
      stop: (opts) => stopToastObserver(page, opts),
    }));
}

/** 收集并卸掉 toast 观察器，返回抓到的 toast 列表（可按 patterns 过滤） */
export async function stopToastObserver(page, { patterns = null } = {}) {
  const list = await page
    .evaluate(() => {
      if (window.__opToastTimer) clearInterval(window.__opToastTimer);
      return Array.isArray(window.__opToasts) ? window.__opToasts : [];
    })
    .catch(() => []);
  if (!patterns) return list;
  const res = [];
  for (const t of list) {
    if (patterns.some((p) => p.test(t.text)) && !/title-tip|footer-tip/i.test(t.cls)) res.push(t);
  }
  return res;
}

// ══ B站专栏：发布设置面板（VUI）═══════════════════════════════════════════

/** B站专栏四个开关的 form-item 描述关键词（2026-12-21 live 定位依据，文案变了要同步改） */
export const OPUS_SWITCH_KEYWORDS = {
  cover: '选择封面样式', // 自定义封面（兜底文案；实测以「自定义封面」行首开关=第一个 vui_switch）
  comment: '关闭后，用户无法在你的专栏发表评论',
  featured: '经过你筛选的评论才会向用户展示',
  schedule: '可选时间为 当前+2小时',
};

const OPUS_VISIBILITY_LABELS = ['所有人可见', '仅自己可见'];

const readOpusControls = (page) =>
  page.evaluate((kws) => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const titleEl = document.querySelector('textarea.title-input__inner');
    const ed = document.querySelector('.tiptap.ProseMirror, .eva3-editor, .ProseMirror');
    const radios = [...document.querySelectorAll('input.vui_radio--input-original')].map((el) => {
      const l = el.closest('label');
      return { checked: Boolean(el.checked), label: clean((l ? l.innerText : '')).slice(0, 60) };
    });
    const sws = [...document.querySelectorAll('[class*=vui_switch--switch]')].map((el) => {
      const item = el.closest('.form-item');
      const txt = clean(item ? item.innerText : '');
      const kw = Object.entries(kws).find(([, k]) => txt.indexOf(k) >= 0);
      return {
        checked: /is-checked/.test(String(el.className || '')),
        text: txt.slice(0, 140),
        key: kw ? kw[0] : null,
      };
    });
    const picker = document.querySelector('div.date-time-picker');
    return {
      title: titleEl ? titleEl.value : null,
      chars: ed ? clean(ed.textContent).length : -1,
      editorSample: ed ? clean(ed.innerText).slice(0, 120) : '',
      radios,
      switches: sws,
      schedulePicker: picker
        ? { visible: true, text: clean(picker.innerText).slice(0, 120), hasDate: Boolean(picker.querySelector('.date-input')), hasTime: Boolean(picker.querySelector('.time-input')) }
        : { visible: false },
    };
  }, OPUS_SWITCH_KEYWORDS);

/** 读 B站专栏发布设置面板全部控件（标题/字数/单选/开关/定时时间控件） */
export async function readOpusSettings(page) {
  return (await readOpusControls(page).catch(() => null)) || null;
}

/** 开关关键词回读（找不到返回 null） */
export async function readOpusSwitch(page, keyword) {
  const st = await readOpusControls(page);
  if (!st) return null;
  return st.switches.find((s) => (s.text || '').indexOf(keyword) >= 0) || null;
}

/**
 * 点 B站专栏开关到期望态（点外层 div.vui_switch--switch，读 is-checked 回读）。
 * @param {string} keyword form-item 描述关键词（如「关闭后，用户无法在你的专栏发表评论」）
 * @param {boolean} desired 期望 checked 态
 * @returns {{ok:boolean, found:boolean, checked:boolean|null, changed:boolean, why?:string}}
 */
export async function setOpusSwitch(page, keyword, desired, { step = 'bili-opus' } = {}) {
  const pos = await page
    .evaluate((kw) => {
      const el = [...document.querySelectorAll('[class*=vui_switch--switch]')].find((s) => {
        const item = s.closest('.form-item');
        return item ? (item.innerText || '').indexOf(kw) >= 0 : false;
      });
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return null; // 面板没展开时开关不可点
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, keyword)
    .catch(() => null);
  if (!pos) return { ok: false, found: false, checked: null, changed: false, why: 'switch_not_found: ' + keyword };

  const read = () => readOpusSwitch(page, keyword);
  const before = await read();
  if (before && before.checked === desired) {
    return { ok: true, found: true, checked: before.checked, changed: false };
  }
  await page.mouse.click(pos.x, pos.y, { label: '切B站专栏开关(' + keyword.slice(0, 10) + '…)' });
  await humanDelay(700, 1200, step);
  const after = await read();
  const ok = Boolean(after && after.checked === desired);
  if (!ok) {
    // ① 第一次点击被 sticky 工具栏吞掉的兜底：滚回顶部再点一次
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await humanDelay(300, 600, step);
    const pos2 = await page
      .evaluate((kw) => {
        const el = [...document.querySelectorAll('[class*=vui_switch--switch]')].find((s) => {
          const item = s.closest('.form-item');
          return item ? (item.innerText || '').indexOf(kw) >= 0 : false;
        });
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return r.width >= 2 ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }, keyword)
      .catch(() => null);
    if (pos2) {
      await page.mouse.click(pos2.x, pos2.y, { label: '重试B站专栏开关' });
      await humanDelay(700, 1200, step);
      const after2 = await read();
      return { ok: Boolean(after2 && after2.checked === desired), found: true, checked: after2 ? after2.checked : null, changed: true };
    }
  }
  return { ok, found: true, checked: after ? after.checked : null, changed: true };
}

/**
 * B站专栏可见范围（B15）：'all'=所有人可见 / 'self'=仅自己可见。
 * 只在 desired 明确给值时动；回读以 radio.checked 为准。
 */
export async function setOpusVisibility(page, desired, { step = 'bili-opus' } = {}) {
  const label = desired === 'self' ? '仅自己可见' : desired === 'all' ? '所有人可见' : '';
  if (!label) return { ok: false, found: false, why: 'visibility 只认 all/self，收到: ' + String(desired) };
  const pos = await page
    .evaluate((lab) => {
      const el = [...document.querySelectorAll('input.vui_radio--input-original')].find((i) => {
        const l = i.closest('label');
        return l && (l.innerText || '').indexOf(lab) >= 0;
      });
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, label)
    .catch(() => null);
  if (!pos) return { ok: false, found: false, why: 'radio_not_found: ' + label };
  await page.mouse.click(pos.x, pos.y, { label: 'B站专栏可见范围=' + label });
  await humanDelay(600, 1000, step);
  const st = await readOpusControls(page).catch(() => null);
  const hit = st ? st.radios.find((r) => r.label.indexOf(label) >= 0) : null;
  return { ok: Boolean(hit && hit.checked), found: true, checked: hit ? hit.checked : null, label };
}

/**
 * B站专栏定时发布开关**只读校验**（B18）：开（若关）→ 确认 div.date-time-picker 出现 →
 * 关回（若是我们开的）。**不设未来时间、不点任何发布**（owner 决策，round1 边界）。
 * ⚠ R9 D-09b 实测的平台互斥：「定时发布专栏不支持仅自己可见」（页面 toast 原话）——
 *   可见范围=仅自己可见时定时开关**开不起来**。这里先读 radio：已是「仅自己可见」就
 *   如实报 visibility_self_conflict（不去硬点开关）；调用方（bilibili-opus.mjs）已把
 *   只读校验排在 visibility 之前，正常不会走进这个分支 —— 这里是第二道防线。
 * @returns {{ok:boolean, opened:boolean, picker:object, reverted:boolean, why?:string}}
 */
export async function verifyOpusScheduleSwitch(page, { step = 'bili-opus' } = {}) {
  const kw = OPUS_SWITCH_KEYWORDS.schedule;
  const st0 = await readOpusControls(page).catch(() => null);
  const selfPicked = st0
    ? st0.radios.some((r) => (r.label || '').indexOf('仅自己可见') >= 0 && r.checked)
    : false;
  if (selfPicked) {
    return {
      ok: false,
      opened: false,
      picker: null,
      reverted: false,
      why: 'visibility_self_conflict（平台规则：定时发布专栏不支持仅自己可见 —— 请把可见范围改回「所有人可见」再做定时，或放弃定时）',
    };
  }
  const before = await readOpusSwitch(page, kw);
  if (!before) return { ok: false, opened: false, picker: null, reverted: false, why: 'switch_not_found' };
  let opened = false;
  if (!before.checked) {
    const r = await setOpusSwitch(page, kw, true, { step });
    if (!r.ok) return { ok: false, opened: false, picker: null, reverted: false, why: 'switch_on_failed' };
    opened = true;
    await humanDelay(800, 1400, step);
  }
  const st = await readOpusControls(page).catch(() => null);
  const picker = st ? st.schedulePicker : { visible: false };
  let reverted = true;
  if (opened) {
    const back = await setOpusSwitch(page, kw, false, { step });
    reverted = Boolean(back.ok);
  }
  return { ok: Boolean(picker.visible && reverted), opened, picker, reverted, why: picker.visible ? '' : 'date_time_picker_not_shown' };
}

/**
 * B站专栏文档导入（B23）：点 `<eva3-toolbar-import>` → shadowRoot 弹窗 → setInputFiles。
 * ⚠ 导入会**覆盖**原正文 —— 调用方必须先有可丢弃的正文（测试正文/导入前确认）。
 * ego 的 `page.setInputFiles` 选择器可穿透 shadow DOM（普通 evaluate 的 querySelector 不行）。
 * @returns {{ok:boolean, chars:number, sample:string, why?:string}}
 */
export async function importOpusDoc(page, filePath, { step = 'bili-opus', marker = '' } = {}) {
  const entry = await page
    .evaluate(() => {
      const el = document.querySelector('eva3-toolbar-import');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 2) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!entry) return { ok: false, chars: 0, sample: '', why: 'eva3-toolbar_import_not_found' };
  await page.mouse.click(entry.x, entry.y, { label: '打开B站文档导入弹窗' });
  await humanDelay(1500, 2200, step);

  const modal = await page
    .evaluate(() => {
      const host = document.querySelector('eva3-toolbar-import');
      const sr = host && host.shadowRoot;
      if (!sr) return { open: false };
      const inp = sr.querySelector('input.file-input') || sr.querySelector('input[type=file]');
      return { open: Boolean(inp), accept: inp ? inp.getAttribute('accept') : null };
    })
    .catch(() => ({ open: false }));
  if (!modal.open) return { ok: false, chars: 0, sample: '', why: 'import_modal_not_opened_in_shadowroot' };

  await page.setInputFiles('input.file-input', [filePath]);
  const landed = await waitFor(
    async () => {
      const st = await readOpusControls(page);
      return st && st.chars > 0 ? st : null;
    },
    { timeout: 15000, interval: 500, step }
  ).catch(() => null);
  if (!landed) return { ok: false, chars: 0, sample: '', why: 'import_did_not_land_in_15s' };
  const hit = !marker || (landed.editorSample || '').indexOf(marker) >= 0;
  return { ok: Boolean(hit), chars: landed.chars, sample: landed.editorSample, why: hit ? '' : 'marker_not_in_editor_after_import' };
}

// ══ 抖音文章（Semi Design）═══════════════════════════════════════════════

const DOUYIN_VIS_LABELS = { public: '公开', friends: '好友可见', self: '仅自己可见' };

/** 读抖音文章「发布设置」radio 组（label.radio-d4zkru；注意 input 是 checkbox 形态） */
export async function readDouyinArticleRadios(page) {
  return page
    .evaluate(() => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      return [...document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')].map((l) => {
        const inp = l.querySelector('input');
        return { label: clean(l.innerText).slice(0, 40), checked: inp ? Boolean(inp.checked) : null };
      });
    })
    .catch(() => []);
}

/**
 * 抖音文章谁可以看（D28）：public/friends/self → 点外层 label.radio-d4zkru。
 * 显式给值才动；回读 input.checked（label 的 DOM input 是 checkbox 形态但语义是单选）。
 */
export async function setDouyinArticleVisibility(page, desired, { step = 'douyin-article' } = {}) {
  const label = DOUYIN_VIS_LABELS[desired];
  if (!label) return { ok: false, found: false, why: 'visibility 只认 public/friends/self，收到: ' + String(desired) };
  const pos = await page
    .evaluate((lab) => {
      const labs = [...document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')].filter(
        (l) => String(l.innerText || '').replace(/\s+/g, ' ').trim() === lab
      );
      const el = labs[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, label)
    .catch(() => null);
  if (!pos) return { ok: false, found: false, why: 'radio_not_found: ' + label };
  await page.mouse.click(pos.x, pos.y, { label: '抖音文章谁可以看=' + label });
  await humanDelay(700, 1100, step);
  const radios = await readDouyinArticleRadios(page);
  const hit = radios.find((r) => r.label === label);
  return { ok: Boolean(hit && hit.checked === true), found: true, checked: hit ? hit.checked : null, label };
}

/**
 * 抖音文章发布时间**只读校验**（D29）：切「定时发布」→ 读 input[placeholder="日期和时间"]
 * 的平台默认值（=当前+2h，**不改**）→ 回选「立即发布」→ 确认输入框消失。
 * 设未来时间请走 douyin-schedule.mjs 的 selectSchedule（显式 schedule_at，停在发布前）。
 */
export async function verifyDouyinArticleSchedule(page, { step = 'douyin-article' } = {}) {
  const clickLabel = (lab) =>
    page
      .evaluate((tx) => {
        const el = [...document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')].find(
          (l) => String(l.innerText || '').replace(/\s+/g, ' ').trim() === tx
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, lab)
      .then(async (pos) => {
        if (!pos) return false;
        await page.mouse.click(pos.x, pos.y, { label: '抖音发布时间=' + lab });
        await humanDelay(700, 1100, step);
        return true;
      })
      .catch(() => false);

  const readDt = () =>
    page
      .evaluate(() => {
        const el = document.querySelector('input[placeholder="日期和时间"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { visible: r.width > 0, value: (el.value || '').trim() };
      })
      .catch(() => null);

  const radiosBefore = await readDouyinArticleRadios(page);
  const nowChecked = radiosBefore.find((r) => r.label === '定时发布');
  let opened = false;
  if (!nowChecked || !nowChecked.checked) {
    if (!(await clickLabel('定时发布'))) return { ok: false, defaultAt: '', reverted: false, why: 'schedule_radio_not_found' };
    opened = true;
    await waitFor(async () => ((await readDt())?.visible ? true : null), { timeout: 8000, interval: 350, step }).catch(() => null);
  }
  const dt = await readDt();
  const defaultAt = dt && dt.visible ? dt.value : '';
  let reverted = true;
  if (opened) {
    reverted = await clickLabel('立即发布');
    await humanDelay(500, 900, step);
  }
  const dtAfter = await readDt();
  const goneOk = opened ? Boolean(!dtAfter || !dtAfter.visible) : true;
  return { ok: Boolean(defaultAt && reverted && goneOk), defaultAt, reverted, dtGone: goneOk, why: defaultAt ? '' : 'datetime_input_not_shown' };
}

// ══ 头条文章（byte-ui）═══════════════════════════════════════════════════

const TOUTIAO_POS_PLACEHOLDER = '标记城市，让更多同城用户看到';

// setToutiaoLocation 的等待预算（2026-12-23 修 city_option_not_found 时固化）
const TOUTIAO_OPT_POLL_MS = 12000; // 等下拉选项挂载/目标城市出现的总预算
const TOUTIAO_REOPEN_AFTER_MS = 3000; // 一直未见任何选项 → 补点一次展开的门槛
const TOUTIAO_REOPEN_MAX = 1; // 补点展开的最多次数（防 toggle 抖动）
const TOUTIAO_EVIDENCE_MAX = 12; // 失败时 why 里带多少条可见候选文案

/** 读头条「添加位置」当前值（placeholder 串 = 未选） */
export async function readToutiaoPosition(page) {
  return page
    .evaluate(() => {
      const el = document.querySelector('.position-select');
      if (!el) return null;
      return { text: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
    })
    .catch(() => null);
}

/**
 * 头条添加位置（T5）：展开 byte-select → 点**精确等于**目标城市名的可见选项 → 回读。
 *
 * R9 case 11 连续两轮 `city_option_not_found: 广州` 的根因（2026-12-23 探针实测）：
 *   ① byte-select **关闭时选项列表不在 DOM**（未点开 0 个 / 点开 368 个 / Escape 后 0 个），
 *      旧实现「点一下 → 固定 sleep 1.2-1.8s → 一次性搜选项」只要点击被吞或列表挂载慢就恒 not_found；
 *   ② 页面开 smooth scroll，`scrollIntoView` 与 `getBoundingClientRect` 同步连用拿到的是
 *      滚动动画中的陈旧坐标 → 点击落空 → 下拉根本没开（探针在空白页上控件恰在视口内所以测不出）。
 * 修复：clickVerified（滚 → 稳 → 量 → elementFromPoint 命中校验 → 点）+ 轮询等选项挂载 +
 *       只匹配**可见**且文本精确等于目标的选项（广州市/广州周边等相似项绝不点）+
 *       失败时把可见候选文案带进 why（现场证据）。
 * @param {string} city 城市名（**来自投递单显式值**，绝不猜，红线#3）
 */
export async function setToutiaoLocation(
  page,
  city,
  { step = 'toutiao-article', pollMs = TOUTIAO_OPT_POLL_MS, reopenAfterMs = TOUTIAO_REOPEN_AFTER_MS } = {}
) {
  const name = String(city || '').trim();
  if (!name) return { ok: false, found: false, why: 'city 为空（业务字段不猜）' };

  /** 只滚不量（量交给 clickVerified 在 settle 后重新做，避开 smooth-scroll 陈旧坐标） */
  const scrollSelectIntoView = () =>
    page
      .evaluate(() => {
        const el = document.querySelector('.position-select .byte-select-view') || document.querySelector('.position-select');
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
      })
      .catch(() => false);
  /** 只量不滚：返回 .byte-select-view 的左上角 + 宽高（clickVerified 口径） */
  const measureSelect = () =>
    page
      .evaluate(() => {
        const el = document.querySelector('.position-select .byte-select-view') || document.querySelector('.position-select');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return null;
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      })
      .catch(() => null);
  /** 扫下拉：可见选项数 / 文本精确等于目标且可见的选项矩形 / 现场证据（可见候选文案） */
  const scanDropdown = () =>
    page
      .evaluate((nm) => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const all = [...document.querySelectorAll('.byte-select-option, [role=option]')];
        const visList = all.filter(vis);
        const visibleTexts = [...new Set(visList.map((el) => clean(el.innerText)).filter(Boolean))].slice(0, 40);
        // **精确等于**：绝不匹配 广州市 / 广州周边 等相似城市（红线#3 不猜）
        const hits = visList.filter((el) => clean(el.innerText) === nm);
        const el = hits[hits.length - 1] || null;
        let rect = null;
        if (el) {
          const r = el.getBoundingClientRect();
          rect = { x: r.x, y: r.y, w: r.width, h: r.height };
        }
        return { openCount: visList.length, cityCount: hits.length, rect, visibleTexts };
      }, name)
      .catch(() => null);

  // ① 展开下拉：滚 → 稳 → 量 → 校验坐标命中 .byte-select-view → 点 → 等选项真的挂载
  const opened = await clickVerified(page, {
    locate: () => measureSelect(),
    scroll: () => scrollSelectIntoView(),
    settleMs: 600,
    want: { cls: 'byte-select-view' },
    until: () => scanDropdown().then((s) => Boolean(s && s.openCount > 0)),
    untilMs: 4000,
    label: '展开头条位置下拉',
    log: (kind, msg) => log(step, msg),
  });
  if (!opened.found) return { ok: false, found: false, why: 'position_select_not_found' };

  // ② 轮询等目标城市出现（挂载慢 / 点开被吞都要等；没见任何选项时补点一次展开）
  const t0 = Date.now();
  let scan = null;
  let evidence = null;
  let reopened = 0;
  while (Date.now() - t0 < pollMs) {
    scan = await scanDropdown();
    if (scan && scan.cityCount > 0) break;
    if (scan && scan.visibleTexts && scan.visibleTexts.length) evidence = scan.visibleTexts;
    if (
      scan &&
      scan.openCount === 0 &&
      Date.now() - t0 >= reopenAfterMs &&
      reopened < TOUTIAO_REOPEN_MAX
    ) {
      // 下拉始终没开（点击被过渡层/抖动吞掉）→ 此时没有任何可见选项，补点不会误关
      reopened++;
      log(step, '位置下拉未见任何选项 → 重试展开一次');
      await clickVerified(page, {
        locate: () => measureSelect(),
        scroll: () => scrollSelectIntoView(),
        settleMs: 500,
        want: { cls: 'byte-select-view' },
        label: '重试展开头条位置下拉',
        log: (kind, msg) => log(step, msg),
      });
    }
    await sleep(300);
  }
  if (!(scan && scan.cityCount > 0)) {
    await page.keyboard.press('Escape').catch(() => {});
    const seen = evidence && evidence.length
      ? `；可见候选[${evidence.slice(0, TOUTIAO_EVIDENCE_MAX).join(' | ')}]`
      : '；下拉未见任何选项（可能未点开）';
    return { ok: false, found: false, why: 'city_option_not_found: ' + name + seen };
  }

  // ③ 点目标城市：滚（选项滚进视口）→ 稳 → 量 → 校验坐标文案精确命中 → 点 → 等回读
  const picked = await clickVerified(page, {
    locate: () => scanDropdown().then((s) => (s && s.cityCount > 0 ? s.rect : null)),
    scroll: () =>
      page
        .evaluate((nm) => {
          const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
          const els = [...document.querySelectorAll('.byte-select-option, [role=option]')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .filter((el) => clean(el.innerText) === nm);
          const el = els[els.length - 1];
          if (!el) return false;
          el.scrollIntoView({ block: 'center' });
          return true;
        }, name)
        .catch(() => false),
    settleMs: 600,
    want: { texts: [name] },
    until: () => readToutiaoPosition(page).then((t) => Boolean(t && t.text.indexOf(name) >= 0)),
    untilMs: 5000,
    label: '选城市' + name,
    log: (kind, msg) => log(step, msg),
  });
  await humanDelay(300, 600, step);
  const after = await readToutiaoPosition(page);
  const ok = Boolean(after && after.text.indexOf(name) >= 0);
  if (ok) return { ok: true, found: true, text: after.text };
  if (!picked.found) return { ok: false, found: false, why: 'city_option_not_found: ' + name + '（点击前选项又消失了）' };
  return { ok: false, found: true, text: after ? after.text : '', why: 'city_click_unconfirmed: ' + name + '（回读="' + (after ? after.text : '') + '"）' };
}

/** hover 位置框 → 点 `.byte-select-clear-icon` 清空（回 placeholder） */
export async function clearToutiaoLocation(page, { step = 'toutiao-article' } = {}) {
  const selPos = await page
    .evaluate(() => {
      const el = document.querySelector('.position-select');
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!selPos) return { ok: false, why: 'position_select_not_found' };
  await page.mouse.move(selPos.x, selPos.y);
  await humanDelay(500, 900, step);
  const clearPos = await page
    .evaluate(() => {
      const sel = document.querySelector('.position-select');
      if (!sel) return null;
      const el = sel.querySelector('[class*=clear], [class*=icon-close], [class*=close]');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 2) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!clearPos) return { ok: false, why: 'clear_icon_not_found（未选中或未 hover）' };
  await page.mouse.click(clearPos.x, clearPos.y, { label: '清空头条位置' });
  await humanDelay(700, 1100, step);
  const after = await readToutiaoPosition(page);
  const ok = Boolean(after && after.text === TOUTIAO_POS_PLACEHOLDER);
  return { ok, text: after ? after.text : '', why: ok ? '' : 'clear_did_not_revert_placeholder' };
}

/**
 * 头条定时发布**只读校验**（T10，含封面必填门槛绕行）：
 * ① 装 toast 观察器 → 点「定时发布」；若只弹「请完成封面图设置」= 门槛拦截；
 * ② 切「无封面」radio（纯 radio，不传媒体）→ 再点「定时发布」→ `.common-timing-picker`
 *    出现 → 回读默认时间文案（=当前+2h，**不改**）；
 * ③ Esc 关弹窗 → ④ 封面 radio 还原。
 * **全程不点「预览并定时发布」**。
 * @returns {{ok:boolean, gateBlocked:boolean, defaultAt:string, modalClosed:boolean, coverReverted:boolean, why?:string}}
 */
export async function verifyToutiaoSchedule(page, { step = 'toutiao-article' } = {}) {
  const obs = await startToastObserver(page);
  const findBtn = () =>
    page
      .evaluate(() => {
        const el = [...document.querySelectorAll('button')].find(
          (b) => String(b.innerText || '').replace(/\s+/g, ' ').trim() === '定时发布'
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
  const readCoverRadios = () =>
    page
      .evaluate(() =>
        [...document.querySelectorAll('div.article-cover input[type=radio]')].map((i) => ({
          value: i.value,
          checked: i.checked,
          label: String(((i.closest('label') || {}).innerText || '')).replace(/\s+/g, ' ').trim().slice(0, 8),
        }))
      )
      .catch(() => []);
  const pickCover = (lab) =>
    page
      .evaluate((tx) => {
        const el = [...document.querySelectorAll('div.article-cover label')].find(
          (l) => String(l.innerText || '').replace(/\s+/g, ' ').trim() === tx
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, lab)
      .then(async (pos) => {
        if (!pos) return false;
        await page.mouse.click(pos.x, pos.y, { label: '封面=' + lab });
        await humanDelay(700, 1100, step);
        return true;
      })
      .catch(() => false);

  const coverBefore = await readCoverRadios();
  const gateToasts = [];
  let gateBlocked = false;
  let modal = null;

  const btn1 = await findBtn();
  if (!btn1) {
    await obs.stop();
    return { ok: false, gateBlocked: false, defaultAt: '', modalClosed: false, coverReverted: true, why: 'schedule_button_not_found' };
  }
  await page.mouse.click(btn1.x, btn1.y, { label: '点定时发布(试门槛)' });
  await humanDelay(1600, 2400, step);
  const toasts1 = await page
    .evaluate(() => (Array.isArray(window.__opToasts) ? window.__opToasts.slice() : []))
    .catch(() => []);
  for (const t of toasts1) {
    if (/请完成封面图设置|封面/.test(t.text) && !/title-tip|footer-tip/i.test(t.cls)) gateToasts.push(t);
  }
  modal = await page
    .evaluate(() => {
      const m = document.querySelector('.common-timing-picker, [class*=timing-picker]');
      if (!m) return null;
      const r = m.getBoundingClientRect();
      return r.width > 50 ? { text: String(m.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300) } : null;
    })
    .catch(() => null);
  if (!modal) {
    gateBlocked = Boolean(gateToasts.length);
    // 门槛拦截 → 切「无封面」再点一次（round1 实测的绕行路径）
    if (!(await pickCover('无封面'))) {
      const toasts = await obs.stop();
      return { ok: false, gateBlocked, defaultAt: '', modalClosed: false, coverReverted: false, toasts, why: 'cover_none_radio_not_found' };
    }
    const btn2 = await findBtn();
    if (!btn2) {
      const toasts = await obs.stop();
      return { ok: false, gateBlocked, defaultAt: '', modalClosed: false, coverReverted: false, toasts, why: 'schedule_button_missing_after_cover_switch' };
    }
    await page.mouse.click(btn2.x, btn2.y, { label: '再点定时发布(无封面)' });
    await humanDelay(1400, 2200, step);
  }
  modal = await waitFor(
    async () => {
      const m = await page
        .evaluate(() => {
          const el = document.querySelector('.common-timing-picker, [class*=timing-picker]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return r.width > 50 ? { text: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300) } : null;
        })
        .catch(() => null);
      return m || null;
    },
    { timeout: 6000, interval: 400, step }
  ).catch(() => null);

  const defaultAt = modal ? (/(本文将于北京时间[^发]*发布)/.exec(modal.text) || [, ''])[1] || modal.text.slice(0, 60) : '';

  await page.keyboard.press('Escape');
  await humanDelay(900, 1400, step);
  const modalAfterEsc = await page
    .evaluate(() => {
      const m = document.querySelector('.common-timing-picker, [class*=timing-picker]');
      if (!m) return { visible: false };
      const r = m.getBoundingClientRect();
      return { visible: r.width > 50 && r.height > 20 && getComputedStyle(m).display !== 'none' };
    })
    .catch(() => ({ visible: false }));

  // 封面还原：若门槛路径切了「无封面」，把初始 radio 选回去（读可见 label 态，别信隐藏 input 怪象）
  let coverReverted = true;
  if (gateBlocked) {
    const beforeLabel = coverBefore.find((c) => c.checked);
    const want = beforeLabel && beforeLabel.label === '无封面' ? null : beforeLabel && beforeLabel.label ? beforeLabel.label : '单图';
    if (want) {
      coverReverted = await pickCover(want);
      await humanDelay(400, 800, step);
    }
  }
  const toasts = await obs.stop();
  const modalClosed = modalAfterEsc.visible === false;
  return {
    ok: Boolean(modal && defaultAt && modalClosed && coverReverted),
    gateBlocked,
    defaultAt,
    modalClosed,
    coverReverted,
    gateToasts,
    toasts,
    why: modal ? (modalClosed ? '' : 'esc_did_not_close_modal') : 'timing_picker_not_shown',
  };
}

// ══ 头条自动草稿（填单即落草稿 → 测试后清理）═════════════════════════════

const TOUTIAO_DRAFT_URL = 'https://mp.toutiao.com/profile_v4/manage/draft?from=creation';

const listToutiaoDraftItems = (page) =>
  page.evaluate(() => {
    const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    return [...document.querySelectorAll('.article-draft-item, .draft-item')].map((el) => {
      const titleEl = el.querySelector('[class*=title], h3, h4, a');
      return { text: clean(el.innerText).slice(0, 160), title: clean(titleEl ? titleEl.innerText : '').slice(0, 80) };
    });
  });

/** 只读枚举头条草稿箱（草稿管理页当前页可见项） */
export async function listToutiaoDrafts(page, { step = 'toutiao-drafts' } = {}) {
  await page.goto(TOUTIAO_DRAFT_URL, { timeout: 60000 });
  await humanDelay(4000, 6000, step);
  return listToutiaoDraftItems(page).catch(() => []);
}

/**
 * 删**仅**标题以 prefix 开头的头条测试草稿（逐条：点「删除」→ byte-modal 确认）。
 * round1 范例：4 条 `[测试]合成填写-*` 全部精确清除，历史草稿零误伤。
 * ⚠ 只删自己产生的测试草稿 —— prefix 必须带明显的测试标记。
 * @returns {{before:number, deleted:string[], after:number, why?:string}}
 */
export async function deleteToutiaoDraftsByPrefix(page, prefix, { step = 'toutiao-drafts', max = 12 } = {}) {
  if (!prefix || String(prefix).indexOf('测试') < 0) {
    return { before: 0, deleted: [], after: 0, why: 'prefix 必须含「测试」标记（只允许清理测试草稿）' };
  }
  await page.goto(TOUTIAO_DRAFT_URL, { timeout: 60000 });
  await humanDelay(4500, 6500, step);
  const before = ((await listToutiaoDraftItems(page).catch(() => [])) || []).length;
  const deleted = [];
  for (let i = 0; i < max; i++) {
    const targeted = await page
      .evaluate((pf) => {
        const items = [...document.querySelectorAll('.article-draft-item, .draft-item')];
        const el = items.find((it) => String(it.innerText || '').replace(/\s+/g, ' ').trim().indexOf(pf) === 0);
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const del = [...el.querySelectorAll('button, a, span, div')].find(
          (b) => String(b.innerText || '').replace(/\s+/g, ' ').trim() === '删除'
        );
        if (!del) return null;
        const r = del.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, itemText: String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) };
      }, prefix)
      .catch(() => null);
    if (!targeted) break;
    await page.mouse.click(targeted.x, targeted.y, { label: '删除测试草稿' });
    await humanDelay(800, 1300, step);
    const dlg = await page
      .evaluate(() => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 2 && r.height > 2;
        };
        const modal = [...document.querySelectorAll('.byte-modal, [class*=modal], [class*=dialog]')]
          .filter(vis)
          .find((m) => /删除|确定|确认/.test(m.innerText || ''));
        if (!modal) return null;
        const btn = [...modal.querySelectorAll('button')]
          .filter(vis)
          .find((b) => /^(确定|删除|确认|是)/.test(clean(b.innerText).slice(0, 6)));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (dlg) {
      await page.mouse.click(dlg.x, dlg.y, { label: '确认删除测试草稿' });
      await humanDelay(1200, 2000, step);
      deleted.push(targeted.itemText);
    } else {
      try {
        await page.acceptDialog();
        deleted.push(targeted.itemText);
      } catch {
        warn(step, '删除确认弹窗没找到 → 停止（避免误删）');
        break;
      }
    }
  }
  await humanDelay(1200, 2000, step);
  const afterItems = await listToutiaoDraftItems(page).catch(() => []);
  const residual = afterItems.filter((x) => (x.text || '').indexOf(prefix) === 0).length;
  return { before, deleted, after: afterItems.length, residual, ok: residual === 0 };
}

// ══ 抖音「同时发布」安全关闭（RT-D14，douyin 图文线/视频线共用读数口径）═══════════

/**
 * RT-D14（R11-05 图文线实测）：「同时发布」开关**坐标点击不粘住**（复核仍开）——坐标可能
 * 命中包裹层（label/div）或平台自动回弹。关闭序列（每步复核，最终真值绝不掩盖）：
 *   ① 坐标点击（原路径）→ 复核；已关 → 成功；
 *   ② 仍开 → 改 **DOM 直点** checkbox（原生 .click() + change 事件）→ 复核；
 *   ③ 仍开 → **重读坐标**再补一次坐标点击（第一次可能点到了错误节点）→ 复核；
 *   ④ 仍开 → 如实返回 bounced:true，由上层 warn「请人工关掉再发布」（清单 actual=true）。
 *
 * @param {object} page
 * @param {object} o
 * @param {Function} [o.read]    读数原语（返回 {found, wasChecked, x?, y?}；douyin.mjs 传
 *                               本地 readSyncState，保持旧 DOM 判据不动）
 * @param {Function} [o.delay]   humanDelay 注入（测试传 no-op）
 * @param {Function} [o.log] / [o.warn]
 * @returns {{found:boolean, wasChecked:boolean, clicked:number, domClicked:boolean,
 *            bounced:boolean, x?:number, y?:number}}
 */
export async function closeSyncPublishSwitch(page, o = {}) {
  const delay = o.delay || (() => {});
  const warnFn = o.warn || (() => {});
  const read =
    o.read ||
    (() =>
      page
        .evaluate(() => {
          const findRadioLeaf = (text) => {
            const leaf = [...document.querySelectorAll('*')].find(
              (el) => el.childElementCount === 0 && (el.textContent || '').trim() === text && el.getBoundingClientRect().width > 0
            );
            if (!leaf) return null;
            let row = leaf.parentElement;
            for (let d = 0; d < 8 && row && row !== document.body; d++) {
              const inp = row.querySelector('input[type="checkbox"], input[type="radio"]');
              if (inp) {
                const r = leaf.getBoundingClientRect();
                return {
                  checked: Boolean(inp.checked) || /checked|active/i.test(String(row.className || '')),
                  x: r.x + r.width / 2,
                  y: r.y + r.height / 2,
                };
              }
              row = row.parentElement;
            }
            return null;
          };
          const syncOff = findRadioLeaf('不同时发布');
          const syncOn = findRadioLeaf('同时发布到');
          if (syncOn || syncOff) {
            const on = Boolean(syncOn?.checked);
            const target = syncOff || syncOn;
            return { found: true, wasChecked: on, x: target?.x, y: target?.y };
          }
          const boxes = [...document.querySelectorAll('label, [role="checkbox"], div')].filter((el) => {
            const t = (el.textContent || '').trim();
            return /^同时发布/.test(t) && !t.includes('不同时发布') && el.getBoundingClientRect().width > 0;
          });
          for (const box of boxes) {
            const inp = box.querySelector('input[type="checkbox"]') || (box.matches('input[type="checkbox"]') ? box : null);
            const aria = box.getAttribute('aria-checked') || inp?.getAttribute('aria-checked');
            const checked = inp ? inp.checked : aria === 'true' || /checked|active/.test(box.className || '');
            if (checked) {
              const r = (inp || box).getBoundingClientRect();
              return { found: true, wasChecked: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
          }
          return { found: boxes.length > 0, wasChecked: false };
        })
        .catch(() => ({ found: false, wasChecked: false })));
  let st = await read();
  if (!st.wasChecked) {
    return { found: Boolean(st.found), wasChecked: false, clicked: 0, domClicked: false, bounced: false };
  }
  // ① 坐标点击
  await page.mouse.click(st.x, st.y, { label: '关闭默认同时发布' });
  await delay(400, 800);
  st = await read();
  if (!st.wasChecked) {
    return { found: true, wasChecked: false, clicked: 1, domClicked: false, bounced: false };
  }
  // ② RT-D14：坐标点击不粘住 → 改 DOM 直点 checkbox（原生 click + change 事件）
  warnFn('「同时发布」坐标点击后复核仍为开态（可能命中包裹层或平台回弹）→ 改 DOM 直点 checkbox 重试');
  const dom = await page
    .evaluate(() => {
      const findRadioInput = (text) => {
        const leaf = [...document.querySelectorAll('*')].find(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === text && el.getBoundingClientRect().width > 0
        );
        if (!leaf) return null;
        let row = leaf.parentElement;
        for (let d = 0; d < 8 && row && row !== document.body; d++) {
          const inp = row.querySelector('input[type="checkbox"], input[type="radio"]');
          if (inp) return { inp, leaf };
          row = row.parentElement;
        }
        return null;
      };
      const offHit = findRadioInput('不同时发布');
      if (offHit) {
        offHit.inp.click();
        offHit.inp.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, tag: offHit.inp.tagName };
      }
      const boxes = [...document.querySelectorAll('label, [role="checkbox"], div')].filter((el) => {
        const t = (el.textContent || '').trim();
        return /^同时发布/.test(t) && !t.includes('不同时发布') && el.getBoundingClientRect().width > 0;
      });
      for (const box of boxes) {
        const inp = box.querySelector('input[type="checkbox"]') || (box.matches('input[type="checkbox"]') ? box : null);
        if (inp) {
          inp.click();
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          return { ok: true, tag: inp.tagName };
        }
      }
      return { ok: false };
    })
    .catch(() => ({ ok: false }));
  await delay(400, 800);
  st = await read();
  if (!st.wasChecked) {
    return { found: true, wasChecked: false, clicked: 1, domClicked: Boolean(dom && dom.ok), bounced: false };
  }
  // ③ 仍开 → 重读坐标再补一次坐标点击
  warnFn('「同时发布」DOM 直点后复核仍为开态 → 重读坐标再补一次点击');
  let clicked = 1;
  if (st.x) {
    await page.mouse.click(st.x, st.y, { label: '关闭默认同时发布（重读坐标重试）' });
    clicked = 2;
    await delay(500, 900);
    st = await read();
  }
  return {
    found: true,
    wasChecked: Boolean(st.wasChecked),
    clicked,
    domClicked: true,
    bounced: Boolean(st.wasChecked),
  };
}

// ══ 抖音发布设置 radio 组（谁可以看 / 保存权限，视频线+图文线共用，R16-A Phase 2）══════════

// 保存权限（图文线同文案同构；视频线 allow_download 既有块口径不变）：注意与可见性的
// value 编码不同组（允许=1/不允许=0，公开=0/好友=2/仅自己=1）—— 文本匹配为主，value 仅辅助断言
// （探针 douyin-media-probe §2.1）。
const DOUYIN_DL_LABELS = { true: '允许', false: '不允许' };

/**
 * 读抖音发布设置 radio 组当前态（视频线+图文线共用只读口径，R16-A）。
 * 判据：label.radio-d4zkru 精确文案内的隐藏 input.checked property —— 唯一真信号
 * （douyin-media-probe §1.2：label/svg 类与 HTML checked attribute 全部恒定不变，与 B站
 * check-radio-v2 / 头条 byte-radio 的「类标记」范式相反，douyin 的 input.checked 可信赖）。
 * @returns {Promise<null|{[label:string]: null|{checked:boolean|null, ambiguous:boolean}}>}
 *          评估失败=null；某文案键为 null=页面未见该选项。
 */
export async function readDouyinPublishRadios(page) {
  const texts = [...new Set([...Object.values(DOUYIN_VIS_LABELS), ...Object.values(DOUYIN_DL_LABELS)])];
  return page
    .evaluate((txs) => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const visible = (el) => el && el.offsetParent !== null;
      const acc = {};
      for (const tx of txs) acc[tx] = { hits: 0, checked: null, x: 0, y: 0, w: 0, h: 0 };
      for (const l of document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')) {
        if (!visible(l)) continue; // 隐藏模板/门控块（如 D9 付费区）里的同名 radio 不算数
        const tx = clean(l.innerText || l.textContent || '');
        if (!acc[tx]) continue;
        acc[tx].hits += 1;
        const inp = l.querySelector('input');
        acc[tx].checked = inp ? Boolean(inp.checked) : null;
        const r = l.getBoundingClientRect();
        acc[tx].x = r.x;
        acc[tx].y = r.y;
        acc[tx].w = r.width;
        acc[tx].h = r.height;
      }
      const out = {};
      for (const tx of txs) out[tx] = acc[tx].hits > 0 ? { checked: acc[tx].checked, ambiguous: acc[tx].hits > 1 } : null;
      return out;
    }, texts)
    .catch(() => null);
}

/**
 * 抖音发布设置 radio 组写入原语（clickVerified 版，视频线+图文线共用；R16-A Phase 2 沉淀）。
 *
 * 链路（探针 douyin-media-probe §5.2；镜像 douyin-video allow_download 既有三分支口径，
 * 既有 setDouyinArticleVisibility 是 clickVerified 棘轮前的裸 mouse.click，保留不动）：
 *   ① 先读：目标 label 内 input.checked=true 且组内其余选项=false → already_at_target 免点；
 *   ② 否则 clickVerified 点外层 label（want:{} 口径同 allow_download 既有块；前置
 *      scrollIntoView —— 图文线发布设置行在视口下方 y≈1314-1400，不滚点不中，探针 §5.5 坑 5）；
 *   ③ 复核：重读 input.checked（唯一真信号，勿用 HTML checked attribute/类标记）且其余选项=false；
 *   ④ 失败分支：radio_not_found / click_unverified / click_not_verified，全部如实 unverified。
 *
 * @param {*} want  目标值（labels 的键：visibility 的 public/friends/self、allow_download 的 true/false）
 * @returns {{ok:boolean, found:boolean, checked:boolean|null, via:'already_at_target'|'clicked_and_verified'|'', label:string, why?:string}}
 */
async function setDouyinRadioByLabels(page, want, { field, labels, step = 'douyin', fieldsReport = null, srcOf = null } = {}) {
  const src = (f) => (typeof srcOf === 'function' ? srcOf(f) : 'args');
  const wantText = labels[String(want)];
  if (!wantText) {
    const why = `${field} 只认 ${Object.keys(labels).join('/')}，收到: ${String(want)}`;
    if (fieldsReport) fieldsReport.unverified(field, src(field), want, why);
    return { ok: false, found: false, checked: null, via: '', label: '', why };
  }
  const texts = [...new Set(Object.values(labels))];
  /** 扫组内各选项（label.radio-d4zkru 精确文案 + input.checked property；命中>1 视为歧义不猜） */
  const scan = () =>
    page
      .evaluate((txs) => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const visible = (el) => el && el.offsetParent !== null;
        const acc = {};
        for (const tx of txs) acc[tx] = { hits: 0, checked: null, x: 0, y: 0, w: 0, h: 0 };
        for (const l of document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')) {
          if (!visible(l)) continue; // 隐藏模板/门控块里的同名 radio 不算数（不点隐藏控件）
          const tx = clean(l.innerText || l.textContent || '');
          if (!acc[tx]) continue;
          acc[tx].hits += 1;
          const inp = l.querySelector('input');
          acc[tx].checked = inp ? Boolean(inp.checked) : null;
          const r = l.getBoundingClientRect();
          acc[tx].x = r.x;
          acc[tx].y = r.y;
          acc[tx].w = r.width;
          acc[tx].h = r.height;
        }
        return acc;
      }, texts)
      .catch(() => null);
  /** 单选项读数：唯一命中才有效（歧义/缺失都按 not_found 处理，不猜） */
  const pick = (acc, tx) => {
    const s = acc && acc[tx];
    return s && s.hits === 1 ? s : null;
  };
  /** 目标选中且组内其余选项=false 才算到位（探针 §5.3 回读判据，缺选项/歧义都不到位） */
  const allAtTarget = (acc) => {
    const t = pick(acc, wantText);
    if (!t || t.checked !== true) return false;
    for (const tx of texts) {
      if (tx === wantText) continue;
      const o = pick(acc, tx);
      if (!o || o.checked !== false) return false;
    }
    return true;
  };
  const locateTarget = async () => {
    const acc = await scan();
    const t = pick(acc, wantText);
    if (!t || !(t.w > 0 && t.h > 0)) return null;
    return { x: t.x, y: t.y, w: t.w, h: t.h };
  };
  const scrollTarget = () =>
    page
      .evaluate((tx) => {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const visible = (el) => el && el.offsetParent !== null;
        const el = [...document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')].find(
          (l) => visible(l) && clean(l.innerText || l.textContent || '') === tx
        );
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
      }, wantText)
      .catch(() => false);

  const acc0 = await scan();
  const t0 = acc0 ? pick(acc0, wantText) : null;
  if (!t0) {
    const hits = acc0 && acc0[wantText] ? acc0[wantText].hits : 0;
    const why =
      hits > 1
        ? `radio_not_found（「${wantText}」在页面命中 ${hits} 处，文案歧义 —— 不猜不点）`
        : `radio_not_found（页面未见「${wantText}」radio —— 区块未渲染或页面改版？）`;
    if (fieldsReport) fieldsReport.unverified(field, src(field), want, why);
    return { ok: false, found: false, checked: null, via: '', label: wantText, why };
  }
  if (allAtTarget(acc0)) {
    const ev = 'already_at_target（先读后免点）';
    if (fieldsReport) fieldsReport.applied(field, src(field), want, want, ev);
    return { ok: true, found: true, checked: true, via: 'already_at_target', label: wantText };
  }
  const clicked = await clickVerified(page, {
    locate: locateTarget,
    scroll: scrollTarget,
    want: {},
    center: false,
    settleMs: 300,
    label: `${field}=${wantText}`,
    log: (m) => log(step, m),
  });
  if (!clicked.ok) {
    const why = `click_unverified（${clicked.why || ''}）`;
    if (fieldsReport) fieldsReport.unverified(field, src(field), want, why);
    return { ok: false, found: clicked.found, checked: null, via: '', label: wantText, why };
  }
  await humanDelay(600, 1000, step);
  const acc1 = await scan();
  if (allAtTarget(acc1)) {
    if (fieldsReport) fieldsReport.applied(field, src(field), want, want, 'clicked_and_verified');
    return { ok: true, found: true, checked: true, via: 'clicked_and_verified', label: wantText };
  }
  const t1 = pick(acc1, wantText);
  if (fieldsReport) fieldsReport.unverified(field, src(field), want, 'click_not_verified');
  return {
    ok: false,
    found: true,
    checked: t1 ? t1.checked : null,
    via: '',
    label: wantText,
    why: 'click_not_verified',
  };
}

/** 抖音「谁可以看」（visibility，视频线+图文线共用）：public/friends/self → 公开/好友可见/仅自己可见。 */
export function setDouyinVisibilityRadio(page, want, opts = {}) {
  return setDouyinRadioByLabels(page, want, { field: 'visibility', labels: DOUYIN_VIS_LABELS, step: 'douyin', ...opts });
}

/** 抖音「保存权限」（allow_download，图文线；视频线沿用既有块口径不变）：true/false → 允许/不允许。 */
export function setDouyinDownloadRadio(page, want, opts = {}) {
  return setDouyinRadioByLabels(page, want, { field: 'allow_download', labels: DOUYIN_DL_LABELS, step: 'douyin', ...opts });
}

/**
 * 抖音视频「位置」（D2，R15 探针 2026-12-25 实锤，loop-r15 §2）：控件已从「标签叶子 +
 * 祖先 input」换成 **Semi Design Select** —— 行祖先 8 层内没有任何 input（未打开态只有
 * placeholder SPAN「输入地理位置」），旧判据恒 `location_input_not_found`。
 *
 * 新链路（探针 §2.4 修复建议；D6/D7 为 R15 live 重测 2026-12-25 实锤补强）：
 *   ① 定位行内「值半」.semi-select（含 placeholder 的那枚，排除文案=「位置」的标签半）
 *      → clickVerified 点开；
 *   ② 点开轮询候选面板（.semi-select-option-list / [role=option]）；filterable 探测落一行
 *      日志（input.semi-select-input 挂了/没挂），挂了才打过滤词，且打完必须验证「词落到
 *      输入框且候选列表收窄」——两者缺一按**未过滤**处理（D7：区分「未挂载」与「查询未命中」）；
 *   ③ 候选匹配按 **POI 名头词**分级：全等 > 前缀 > 包含，同级取文本最短（最贴近目标地名）
 *      —— 候选是「POI名+省市区+详细地址」长文案，旧「全等/空格分词」规则永不命中；
 *      **未过滤时收紧**（D7）：默认候选列表可能含「同前缀、错误城市」POI（定位肇庆却出现
 *      「广州应用科技学院…」）→ 只放行 exact 或**唯一** prefix 命中；多 prefix / 仅 includes
 *      一律不点，如实 unverified 附候选样本；
 *   ④ 点击后回读所选项名称确认，回读**含目标词**才 applied（evidence=picked_and_read，
 *      actual=回读全文，选了哪个 POI 如实上报）；回读走 locateSelect 同款**行锚定**
 *      （D6：「位置」叶子 → ≤8 层行 → 值半 .semi-select），行锚定落空才退回全页第一个
 *      非 placeholder select 并附 `via=page_first_select` 留证——抖音表单 DOM 序里
 *      「添加合集」行 select 排在位置值半之前，旧全页口径会抓到「合集」误报 mismatch；
 *   ⑤ 候选格式不符 / 收紧拦下 / 点不中 / 回读不符 → Esc 收面板 + 如实 unverified 并附
 *      候选样本（红线#3：不猜相似地名；回读确认是最后防线）。
 *
 * @param {string} wantLoc 目标地名（**来自投递单显式值**，绝不猜）
 * @returns {{ok:boolean, found:boolean, text?:string, why?:string}} ok=已选中且回读确认
 */
export async function setDouyinLocationSelect(page, wantLoc, { step = 'douyin-video', fieldsReport = null, srcOf = null } = {}) {
  const src = (f) => (typeof srcOf === 'function' ? srcOf(f) : 'args');
  const want = String(wantLoc || '').trim();
  if (!want) {
    return { ok: false, found: false, why: 'location 为空（业务字段不猜）' };
  }
  const unverified = (why) => {
    if (fieldsReport) fieldsReport.unverified('location', src('location'), want, why);
    return { ok: false, found: true, why };
  };
  /** 行内「值半」.semi-select：优先含 placeholder「输入地理位置」的那枚（排除文案=「位置」
   *  的标签半）；已选过位置时 placeholder 没了 → 取文案 ≠「位置」的第一枚。 */
  const locateSelect = () =>
    page
      .evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        const leaf = [...document.querySelectorAll('*')].find(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === '位置' && visible(el)
        );
        let row = leaf ? leaf.parentElement : null;
        for (let d = 0; d < 8 && row && row !== document.body; d++) {
          const sels = [...row.querySelectorAll('.semi-select')].filter(visible);
          // placeholder 主判据两线通用：视频线「输入地理位置」/ 图文线「输入相关位置，让更多人看到你的作品」
          // （R16-A 探针 §3.1：两线唯一结构差异=placeholder 文案 + hash 类，行锚定口径不变）
          const value =
            sels.find((s) => /输入相关位置|输入地理位置/.test(s.textContent || '')) ||
            sels.filter((s) => (s.textContent || '').trim() !== '位置')[0] ||
            null;
          if (value) {
            value.scrollIntoView({ block: 'center' });
            const r = value.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height, text: (value.textContent || '').trim().slice(0, 40) };
          }
          row = row.parentElement;
        }
        return null;
      })
      .catch(() => null);

  const selBox = await locateSelect();
  if (!selBox) {
    const why = 'location_select_not_found（「位置」行内未找到 Semi Select 值半控件 —— 页面改版？）';
    if (fieldsReport) fieldsReport.unverified('location', src('location'), want, why);
    return { ok: false, found: false, why };
  }
  const openClicked = await clickVerified(page, {
    locate: locateSelect,
    want: { cls: 'semi-select' },
    center: false,
    settleMs: 300,
    label: '展开抖音位置选择器',
    log: (m) => log(step, m),
  });
  if (!openClicked.ok) {
    return unverified(`location_open_unverified（${openClicked.why || ''}）`);
  }
  await humanDelay(600, 1000, step);
  // 候选面板就绪（轮询；探针实测点开即弹）
  let panelReady = false;
  for (let t0 = Date.now(); Date.now() - t0 < 5000; ) {
    panelReady = await page
      .evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        const panel = document.querySelector('.semi-select-option-list') || document.querySelector('.semi-popover-wrapper');
        const opts = [...document.querySelectorAll('[role="option"]')].filter(visible);
        return Boolean(panel) || opts.length > 0;
      })
      .catch(() => false);
    if (panelReady) break;
    await humanDelay(250, 400, step);
  }
  if (!panelReady) {
    await page.keyboard.press('Escape').catch(() => {});
    return unverified('location_panel_not_found（点开后候选面板未出现）');
  }
  // ── D7（R15 live 实锤）：filterable 探测 + 一行日志，区分「未挂载」与「查询未命中」──
  // captureOptions：候选面板快照（hasInput/value/count/first/sample），打词前后各取一次比对。
  const captureOptions = () =>
    page
      .evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
        const items = [...document.querySelectorAll('[role="option"]')]
          .filter(visible)
          .map((el) => norm(el.textContent))
          .filter(Boolean);
        // 四路探测：视频线 input.semi-select-input（R16 live 实证）+ 图文线 input.semi-input
        // （R16-A 探针 §3.2：图文线 filterable input 类名=semi-input，与视频线不同，勿删旧三路）
        const inp = [...document.querySelectorAll('input.semi-select-input, .semi-select-input input, .semi-popover-wrapper input, input.semi-input')].find(
          (i) => i && i.getBoundingClientRect().width > 0
        );
        const inpCls = inp
          ? String(inp.className || '').includes('semi-select-input')
            ? 'semi-select-input'
            : String(inp.className || '').includes('semi-input')
              ? 'semi-input'
              : String(inp.className || '').split(/\s+/)[0] || 'input'
          : 'semi-select-input';
        return { hasInput: Boolean(inp), inputCls: inpCls, value: inp ? String(inp.value || '') : null, count: items.length, first: items[0] || '', sample: items.slice(0, 3) };
      })
      .catch(() => null);

  const before = await captureOptions();
  const filterInput = Boolean(before && before.hasInput);
  let filterState = filterInput ? '查询未生效' : 'input.semi-select-input 未挂载';
  if (!before) {
    log(step, '位置 filterable 探测：面板快照失败，按未挂载处理（候选为默认列表）');
  } else {
    log(step, `位置 filterable 探测：input.${before.inputCls} ${filterInput ? '已挂载' : '未挂载（不可按词过滤）'}，默认候选 ${before.count} 条`);
  }
  // 打词过滤：挂了才打；打完必须验证「词落到输入框 **且** 候选列表收窄」，缺一按未过滤收紧
  let filtered = false;
  if (filterInput) {
    await page.keyboard.insertText(want).catch(() => {});
    await humanDelay(1500, 2500, step);
    const after = await captureOptions();
    const valueLanded = Boolean(after && after.value === want);
    const narrowed = Boolean(after && (after.count === 0 || after.count !== before.count || after.first !== before.first));
    if (valueLanded && narrowed) {
      filtered = true;
      filterState = '过滤已生效';
      log(
        step,
        `位置过滤查询：已生效（候选 ${before.count}→${after ? after.count : '?'}）${after && after.count === 0 ? '——查询未命中任何候选（零结果）' : ''}`
      );
    } else if (after && !valueLanded) {
      filterState = '输入词未落到输入框';
      log(step, `位置过滤查询：查询未生效——输入词未落到输入框（value=${JSON.stringify(after.value)}），候选保持默认 ${before.count} 条 → 按未过滤收紧`);
    } else {
      filterState = '查询未命中/列表未收窄';
      log(step, `位置过滤查询：查询未生效——列表未收窄（候选仍 ${after ? after.count : '?'} 条默认列表）→ 按未过滤收紧`);
    }
  }
  // 候选按 POI 名头词分级匹配（全等 > 前缀 > 包含；同级取文本最短）——长文案全等永不中。
  // strict=!filtered（D7）：默认候选列表可能含「同前缀、错误城市」POI → 只放行 exact 或
  // 唯一 prefix；多 prefix / 仅 includes 不点，如实附样本（回读确认是最后防线）。
  const picked = await page
    .evaluate(({ w, strict }) => {
      const visible = (el) => el && el.offsetParent !== null;
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      const items = [...document.querySelectorAll('[role="option"]')]
        .filter(visible)
        .map((el) => ({ el, rect: el.getBoundingClientRect(), t: norm(el.textContent) }))
        .filter((x) => x.t);
      if (!items.length) return { found: false, sample: [] };
      const exact = items.filter((x) => x.t === w);
      const prefix = items.filter((x) => x.t.startsWith(w) && x.t !== w);
      const includes = items.filter((x) => x.t.includes(w));
      const pick = (hit, tier) => {
        hit.el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = hit.el.getBoundingClientRect();
        return { found: true, x: r.x, y: r.y, w: r.width, h: r.height, text: hit.t, tier };
      };
      if (strict) {
        if (exact.length) return pick(exact.sort((a, b) => a.rect.y - b.rect.y)[0], 'exact');
        if (prefix.length === 1) return pick(prefix[0], 'prefix');
        const blocked = prefix.length
          ? { tier: 'prefix', count: prefix.length, sample: prefix.slice(0, 3).map((x) => x.t.slice(0, 30)) }
          : includes.length
            ? { tier: 'includes', count: includes.length, sample: includes.slice(0, 3).map((x) => x.t.slice(0, 30)) }
            : null;
        if (blocked) return { found: false, strictBlocked: true, blocked };
        return { found: false, sample: items.slice(0, 3).map((x) => x.t.slice(0, 30)) };
      }
      const tier = exact.length ? exact : prefix.length ? prefix : includes.length ? includes : [];
      if (!tier.length) {
        return { found: false, sample: items.slice(0, 3).map((x) => x.t.slice(0, 30)) };
      }
      tier.sort((a, b) => a.t.length - b.t.length || a.rect.y - b.rect.y);
      return pick(tier[0], exact.length ? 'exact' : prefix.length ? 'prefix' : 'includes');
    }, { w: want, strict: !filtered })
    .catch(() => null);
  if (!picked || !picked.found) {
    let sample = picked && Array.isArray(picked.sample) && picked.sample.length ? picked.sample.join(' / ') : '';
    if (!sample && before && Array.isArray(before.sample) && before.sample.length) sample = before.sample.join(' / ');
    const head =
      picked && picked.strictBlocked
        ? `location_candidate_not_found（未过滤防误选：${picked.blocked.tier} 级命中 ${picked.blocked.count} 条${
            picked.blocked.tier === 'prefix' ? '，同前缀可能是错误城市 POI' : '（不以目标词开头）'
          }，不猜不点`
        : 'location_candidate_not_found（不猜相似地名；候选格式不符 POI 名头词';
    await page.keyboard.press('Escape').catch(() => {});
    return unverified(`${head}${sample ? '；候选样本：' + sample : ''}${filtered ? '' : '；候选为默认列表（' + filterState + '）'}）`);
  }
  const pickClicked = await clickVerified(page, {
    locate: async () => picked,
    want: { texts: [picked.text], contains: true },
    center: false,
    settleMs: 250,
    label: `选位置 ${picked.text.slice(0, 24)}`,
    log: (m) => log(step, m),
  });
  if (!pickClicked.ok) {
    await page.keyboard.press('Escape').catch(() => {});
    return unverified(`location_pick_unverified（${pickClicked.why || ''}）`);
  }
  await humanDelay(800, 1400, step);
  // 回读所选项名称确认（placeholder → 已选文案；含目标词才算闭环）。
  // D6（R15 live 实锤）：回读必须走 locateSelect 同款**行锚定**（「位置」叶子 → ≤8 层行 →
  // 值半 .semi-select），不能全页取第一个非 placeholder select —— 抖音表单 DOM 序里
  // 「添加合集」行 select（文案=「合集」）排在位置值半之前，旧口径抓到「合集」误报 mismatch。
  // 行锚定落空才退回全页口径，并附 via=page_first_select 留证（正常路径不应出现）。
  const readback = await page
    .evaluate(() => {
      const visible = (el) => el && el.offsetParent !== null;
      const leaf = [...document.querySelectorAll('*')].find(
        (el) => el.childElementCount === 0 && (el.textContent || '').trim() === '位置' && visible(el)
      );
      let row = leaf ? leaf.parentElement : null;
      for (let d = 0; d < 8 && row && row !== document.body; d++) {
        const sels = [...row.querySelectorAll('.semi-select')].filter(visible);
        const value =
          sels.find((s) => /输入相关位置|输入地理位置/.test(s.textContent || '')) ||
          sels.filter((s) => (s.textContent || '').trim() !== '位置')[0] ||
          null;
        if (value) return { text: (value.textContent || '').trim(), via: 'row_anchor' };
        row = row.parentElement;
      }
      const sel = [...document.querySelectorAll('.semi-select')].find((s) => {
        const t = (s.textContent || '').trim();
        return t && t !== '位置' && !/输入相关位置|输入地理位置/.test(t);
      });
      return sel ? { text: (sel.textContent || '').trim(), via: 'page_first_select' } : { text: '', via: 'none' };
    })
    .catch(() => ({ text: '', via: 'none' }));
  log(step, `位置回读（${readback.via}）：${readback.text ? readback.text.slice(0, 40) : '空'}`);
  if (readback.text && readback.text.includes(want)) {
    const ev = `picked_and_read（${picked.tier}）${readback.via === 'page_first_select' ? '；via=page_first_select' : ''}`;
    if (fieldsReport) fieldsReport.applied('location', src('location'), want, readback.text, ev);
    return { ok: true, found: true, text: readback.text, tier: picked.tier, via: readback.via };
  }
  await page.keyboard.press('Escape').catch(() => {});
  return unverified(
    `location_readback_mismatch（回读=${readback.text ? readback.text.slice(0, 40) : '空'}${
      readback.via === 'page_first_select' ? '，via=page_first_select' : ''
    }，期望含「${want}」；点过 ${picked.text.slice(0, 40)}）`
  );
}

// ── R17-B 共享：头条文章线 & 微头条 7 项作品声明精确 input[value] 映射与设置 ──
export const TOUTIAO_DECLARATION_VALUE_MAP = {
  '取材网络': '4',
  '引用站内': '1',
  '个人观点，仅供参考': '5',
  '引用AI': '3',
  '虚构演绎，故事经历': '6',
  '投资观点，仅供参考': '7',
  '健康医疗分享，仅供参考': '8',
};

/**
 * 按 R17-B 精确 input[value] 勾选头条 7 项作品声明（支持多选），回读 input.checked 与 byte-checkbox-checked。
 */
export async function setToutiaoDeclarations(page, declarations, { step = 'toutiao' } = {}) {
  const list = Array.isArray(declarations)
    ? [...new Set(declarations.map((d) => String(d || '').trim()).filter(Boolean))]
    : [];
  if (!list.length) return { ok: true, skipped: true, applied: [], unsupported: [], failed: [] };

  const applied = [];
  const unsupported = [];
  const failed = [];

  for (const label of list) {
    const val = TOUTIAO_DECLARATION_VALUE_MAP[label];
    if (!val) {
      unsupported.push(label);
      continue;
    }
    const read = () =>
      page
        .evaluate((targetVal, targetLabel) => {
          const inp =
            document.querySelector(`span.byte-checkbox-group input[type="checkbox"][value="${targetVal}"]`) ||
            document.querySelector(`input[type="checkbox"][value="${targetVal}"]`);
          let lbl = inp ? inp.closest('label.byte-checkbox, label') : null;
          if (!lbl) {
            lbl = [...document.querySelectorAll('label.byte-checkbox, label')].find((el) => {
              const t = (el.textContent || '').trim();
              return t === targetLabel || t.includes(targetLabel);
            });
          }
          if (!lbl && !inp) return { found: false };
          const box = lbl || inp;
          box.scrollIntoView && box.scrollIntoView({ block: 'center' });
          const r = box.getBoundingClientRect();
          const checked = inp
            ? Boolean(inp.checked) || (lbl && /\bbyte-checkbox-checked\b/.test(String(lbl.className || '')))
            : /\bbyte-checkbox-checked\b/.test(String(lbl.className || ''));
          return { found: true, checked, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 20), h: Math.max(r.height, 16) };
        }, val, label)
        .catch(() => ({ found: false }));

    let st = await read();
    if (!st.found) {
      failed.push({ label, value: val, why: 'checkbox_not_found' });
      continue;
    }
    if (!st.checked) {
      await clickVerified(page, {
        locate: async () => st,
        want: { texts: [label], contains: true },
        center: true,
        settleMs: 150,
        label: `勾选作品声明:${label}(${val})`,
        log: (_t, m) => log(step, m),
      });
      await new Promise((r) => setTimeout(r, 200));
      st = await read();
      if (st.found && !st.checked) {
        await page
          .evaluate((targetVal) => {
            const inp = document.querySelector(`span.byte-checkbox-group input[type="checkbox"][value="${targetVal}"], input[type="checkbox"][value="${targetVal}"]`);
            const lbl = inp && inp.closest('label.byte-checkbox, label');
            if (inp) inp.click();
            else if (lbl) lbl.click();
          }, val)
          .catch(() => {});
        await new Promise((r) => setTimeout(r, 200));
        st = await read();
      }
    }
    if (st.found && st.checked) {
      applied.push(label);
      log(step, `作品声明已勾选并回读 ✓：${label} (value=${val})`);
    } else {
      failed.push({ label, value: val, why: 'checkbox_unchecked_after_click' });
    }
  }

  return {
    ok: failed.length === 0 && unsupported.length === 0,
    applied,
    unsupported,
    failed,
  };
}

/**
 * Wave 4A 统一只读定时发布弹窗校验 helper（绝不点击「确认」）：
 *   1) 点击 toggleSelector 打开定时弹窗
 *   2) 轮询 modalSelector（position:fixed 安全：按 rect + getComputedStyle，不依赖 offsetParent）
 *      确认 heading 可见且至少 minPickers 个日期/时/分控件可读
 *   3) 仅点击 Cancel（cancelSelector / cancelText），绝不点击 Confirm
 *   4) 复核弹窗关闭且 checkboxSelector.checked === false
 */
export async function verifySchedule(
  page,
  {
    toggleSelector,
    checkboxSelector,
    modalSelector = 'div.Modal-wrapper',
    modalHeading = '开启定时发布',
    pickerSelector = 'button.Button.InputLike.InputButton, button.InputButton',
    minPickers = 3,
    cancelSelector = 'button.css-e7n7wj',
    cancelText = '取消',
    step = 'schedule',
    timeoutMs = 3500,
    intervalMs = 200,
  } = {}
) {
  if (!toggleSelector || !checkboxSelector) {
    return { ok: false, status: 'unverified', reason: 'missing_schedule_selectors', pickers: [], modalClosed: false, revertedUnchecked: false };
  }

  const readCheckbox = () =>
    page
      .evaluate((sel) => {
        const inp = document.querySelector(sel);
        if (!inp) return { found: false, checked: false };
        return { found: true, checked: Boolean(inp.checked) };
      }, checkboxSelector)
      .catch(() => ({ found: false, checked: false }));

  const readModal = () =>
    page
      .evaluate(
        ({ mSel, heading, pSel }) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(el);
              if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
            }
            return true;
          };
          const modals = [...document.querySelectorAll(mSel)].filter(isVis);
          const modal = heading
            ? modals.find((m) => String(m.textContent || '').includes(heading)) || null
            : modals[0] || null;
          if (!modal) return { open: false, hasHeading: false, pickers: [] };
          const pickers = [...modal.querySelectorAll(pSel)]
            .filter(isVis)
            .map((b) => String(b.textContent || b.value || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          return {
            open: true,
            hasHeading: heading ? String(modal.textContent || '').includes(heading) : true,
            pickers,
          };
        },
        { mSel: modalSelector, heading: modalHeading, pSel: pickerSelector }
      )
      .catch(() => ({ open: false, hasHeading: false, pickers: [] }));

  const before = await readCheckbox();
  if (!before.found) {
    return { ok: false, status: 'unverified', reason: 'schedule_toggle_not_found', pickers: [], modalClosed: false, revertedUnchecked: false };
  }

  const locateToggle = () =>
    page
      .evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      }, toggleSelector)
      .catch(() => null);

  const openCk = await clickVerified(page, {
    locate: locateToggle,
    want: {},
    center: true,
    settleMs: 120,
    label: '打开定时发布弹窗（只读校验）',
    fallback: {
      dom: () =>
        page.evaluate((sel) => {
          const el = document.querySelector(sel);
          if (el && typeof el.click === 'function') el.click();
        }, toggleSelector),
    },
    log: (_t, m) => log(step, m),
  });
  if (!openCk.ok) {
    return { ok: false, status: 'unverified', reason: `schedule_toggle_click_failed:${openCk.why || 'unknown'}`, pickers: [], modalClosed: false, revertedUnchecked: !before.checked };
  }

  const modalState = await waitFor(
    async () => {
      const m = await readModal();
      return m.open && m.hasHeading && m.pickers.length >= minPickers ? m : null;
    },
    { timeout: timeoutMs, interval: intervalMs, step }
  ).catch(() => null);

  const lastModal = modalState || (await readModal());

  // 严格只点「取消」（绝不点「确认」）
  const locateCancel = () =>
    page
      .evaluate(
        ({ mSel, cSel, cText }) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const modal = [...document.querySelectorAll(mSel)].find(isVis) || document;
          const bySel = cSel ? [...modal.querySelectorAll(cSel)].find(isVis) : null;
          const byTxt = [...modal.querySelectorAll('button')].find(
            (b) => isVis(b) && String(b.textContent || '').replace(/\s+/g, '') === cText
          );
          const btn = bySel || byTxt;
          if (!btn) return null;
          btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        },
        { mSel: modalSelector, cSel: cancelSelector, cText: cancelText }
      )
      .catch(() => null);

  if (lastModal.open) {
    const cancelCk = await clickVerified(page, {
      locate: locateCancel,
      want: { texts: [cancelText], contains: true },
      center: true,
      settleMs: 100,
      label: '取消定时发布弹窗（绝不点确认）',
      fallback: {
        dom: () =>
          page.evaluate(
            ({ mSel, cSel, cText }) => {
              const modal = document.querySelector(mSel) || document;
              const btn =
                (cSel && modal.querySelector(cSel)) ||
                [...modal.querySelectorAll('button')].find(
                  (b) => String(b.textContent || '').replace(/\s+/g, '') === cText
                );
              if (btn && typeof btn.click === 'function') btn.click();
            },
            { mSel: modalSelector, cSel: cancelSelector, cText: cancelText }
          ),
      },
      log: (_t, m) => log(step, m),
    });
    if (!cancelCk.ok) {
      warn(step, `定时弹窗取消点击未确认（${cancelCk.why || 'unknown'}），尝试 Escape 关闭`);
      await page.keyboard?.press?.('Escape').catch(() => {});
    }
  }

  const settled = await waitFor(
    async () => {
      const m = await readModal();
      const cb = await readCheckbox();
      return !m.open && cb.found && !cb.checked ? { m, cb } : null;
    },
    { timeout: timeoutMs, interval: intervalMs, step }
  ).catch(() => null);

  const finalModal = settled?.m || (await readModal());
  const finalCb = settled?.cb || (await readCheckbox());
  const modalClosed = !finalModal.open;
  const revertedUnchecked = Boolean(finalCb.found && !finalCb.checked);

  if (!modalState) {
    return {
      ok: false,
      status: 'unverified',
      reason: lastModal.open ? 'schedule_pickers_incomplete' : 'schedule_modal_not_opened',
      pickers: lastModal.pickers,
      modalClosed,
      revertedUnchecked,
    };
  }
  if (!modalClosed || !revertedUnchecked) {
    return {
      ok: false,
      status: 'unverified',
      reason: !modalClosed ? 'schedule_modal_still_open' : 'schedule_toggle_not_reverted',
      pickers: lastModal.pickers,
      modalClosed,
      revertedUnchecked,
    };
  }

  log(step, `定时发布只读校验 ✓（${lastModal.pickers.join(' / ')}）→ 已点「${cancelText}」还原未勾选`);
  return {
    ok: true,
    status: 'verified_readonly',
    pickers: lastModal.pickers,
    modalClosed: true,
    revertedUnchecked: true,
  };
}

// ══ v2.7.0 · 知乎定时发布「真填写」（zhihu.article / zhihu.pin / zhihu.video 共用）═══════════
//
// 流程（与 verifySchedule 同一套弹窗 DOM）：
//   1) 读 checkbox；未勾 → 点 toggle 打开「开启定时发布」弹窗（heading + ≥3 个日期/时/分控件）
//   2) 逐个设置 日期 / 时 / 分：点开控件 → 浮层选项里按文本精确选 → 回读控件显示值
//   3) 核对三个控件显示值 == 目标（Asia/Shanghai）→ 点弹窗「确认」(button.css-14y7lrs)
//      ⚠ 这个「确认」只把定时时间写回表单（弹窗关、checkbox 保持勾选、页面出现所选时刻）；
//        绝不点发布/发表按钮 —— 本函数没有、也不允许有任何发布按钮点击路径。
//   4) 回读：弹窗已关 + checkbox 仍勾选 + 页面可见所选日期/时刻 → ok
// 失败一律如实返回（status:'failed'|'unverified' + reason），调用方写 fieldsReport.failed + scheduleFailed。

export const ZHIHU_SCHEDULE_SELECTORS = Object.freeze({
  toggleSelector: '', // 必传（三条线各不相同：zhihu.article div.css-1c0wm40 / zhihu.pin div.css-1er8cjk / zhihu.video .VideoUploadForm-scheduledPublish）
  checkboxSelector: '', // 必传（同上）
  modalSelector: 'div.Modal-wrapper',
  modalHeading: '开启定时发布',
  pickerSelector: 'button.Button.InputLike.InputButton, button.InputButton',
  cancelSelector: 'button.css-e7n7wj',
  confirmSelector: 'button.css-14y7lrs',
  cancelText: '取消',
  confirmText: '确认',
  // W2 live 实测：弹窗「确认」后「发布设置」浮层整体卸载 → 定时开关那行从 DOM 消失。
  // 真实状态承载要**重开浮层**才读得到（input.checked / 「定时发布 2026-12-31 07:25」文本）。
  reopenSelector: 'button[aria-label="发布设置"]',
});

function zhihuScheduleVariants(kind, target) {
  // target: { y, mo, da, hh, mm } 全部两位字符串
  const n = (s) => String(Number(s));
  if (kind === 'date') {
    return [
      `${target.y}-${target.mo}-${target.da}`,
      `${target.y}/${target.mo}/${target.da}`,
      `${n(target.mo)}月${n(target.da)}日`,
      `${target.mo}月${target.da}日`,
      `${target.mo}-${target.da}`,
      `${n(target.mo)}-${n(target.da)}`,
      `${target.y}年${n(target.mo)}月${n(target.da)}日`,
      `${target.y}年${target.mo}月${target.da}日`,
    ];
  }
  if (kind === 'hour') return [target.hh, n(target.hh), `${target.hh}时`, `${n(target.hh)}时`];
  return [target.mm, n(target.mm), `${target.mm}分`, `${n(target.mm)}分`];
}

function zhihuScheduleMatch(shown, variants) {
  const s = String(shown || '').replace(/\s+/g, '');
  if (!s) return false;
  const norm = (v) => String(v || '').replace(/\s+/g, '');
  if (variants.some((v) => s === norm(v))) return true;
  // 只有足够长的日期样式串才放宽到「包含」；时/分必须精确相等 ——
  // 否则分钟 `0` 会命中 `30` 造成漏填（2026-12-31 W2 单测实测缺陷）
  return variants.some((v) => {
    const t = norm(v);
    return t.length >= 4 && s.includes(t);
  });
}

/**
 * 知乎三线共用：把定时时间真正填进「开启定时发布」弹窗并回读。
 * @param {object} page  ego page（page.evaluate / page.mouse.click / page.keyboard）
 * @param {{y:string,mo:string,da:string,hh:string,mm:string}} target  Asia/Shanghai 目标时刻（两位字符串）
 */
/**
 * 重开知乎「发布设置」浮层（弹窗确认后浮层被卸载 → 定时态读不到）。
 * 只点「发布设置」这个入口，**绝不**点发布/发表按钮。
 */
async function reopenZhihuSettings(page, selector, { step = 'zhihu' } = {}) {
  if (!selector) return { ok: false, why: 'no_reopen_selector' };
  const pt = await page
    .evaluate((sel) => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const el =
        [...document.querySelectorAll(sel)].filter(isVis)[0] ||
        [...document.querySelectorAll('button')].find(
          (b) => isVis(b) && String(b.getAttribute('aria-label') || '').replace(/\s+/g, '') === '发布设置'
        );
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    }, selector)
    .catch(() => null);
  if (!pt) return { ok: false, why: 'reopen_button_not_found' };
  const c = await clickVerified(page, {
    locate: async () => pt,
    center: true,
    settleMs: 200,
    want: {},
    label: '重开知乎发布设置浮层（仅重开读回定时态，不点任何提交按钮）',
  });
  if (!c.ok) return { ok: false, why: 'reopen_click_failed' };
  await humanDelay(600, 1200, step);
  return { ok: true };
}

export async function fillZhihuSchedule(page, target, { step = 'zhihu', timeoutMs = 4000, intervalMs = 180, selectors = {}, ...overrides } = {}) {
  // 调用方（zhihu.mjs / zhihu-article.mjs / zhihu-video.mjs）按顶层扁平键传各线选择器；也兼容 { selectors:{...} }
  const S = { ...ZHIHU_SCHEDULE_SELECTORS, ...overrides, ...selectors };
  if (!S.toggleSelector || !S.checkboxSelector) {
    return { ok: false, status: 'unverified', reason: 'schedule_selector_missing' };
  }
  const wantDate = zhihuScheduleVariants('date', target);
  const wantHour = zhihuScheduleVariants('hour', target);
  const wantMin = zhihuScheduleVariants('minute', target);
  const wantStamps = [
    `${target.y}-${target.mo}-${target.da} ${target.hh}:${target.mm}`,
    `${target.y}/${target.mo}/${target.da} ${target.hh}:${target.mm}`,
    `${target.y}年${Number(target.mo)}月${Number(target.da)}日 ${target.hh}:${target.mm}`,
    `${target.y}年${Number(target.mo)}月${Number(target.da)}日${target.hh}:${target.mm}`,
    `${target.mo}-${target.da} ${target.hh}:${target.mm}`,
    `${Number(target.mo)}月${Number(target.da)}日 ${target.hh}:${target.mm}`,
    `${target.hh}:${target.mm}`,
  ];

  const readModal = () =>
    page
      .evaluate(
        ({ mSel, heading, pSel }) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            if (typeof getComputedStyle === 'function') {
              const cs = getComputedStyle(el);
              if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
            }
            return true;
          };
          const modals = [...document.querySelectorAll(mSel)].filter(isVis);
          const modal = heading ? modals.find((m) => String(m.textContent || '').includes(heading)) || null : modals[0] || null;
          if (!modal) return { open: false, pickers: [] };
          const pickers = [...modal.querySelectorAll(pSel)].filter(isVis).map((b) => ({
            text: String(b.textContent || b.value || '').replace(/\s+/g, ' ').trim(),
            tag: b.tagName,
            cls: String(b.className || '').slice(0, 80),
          }));
          return { open: true, pickers, text: String(modal.textContent || '').slice(0, 400) };
        },
        { mSel: S.modalSelector, heading: S.modalHeading, pSel: S.pickerSelector }
      )
      .catch(() => ({ open: false, pickers: [] }));

  // v2.7.0：开关勾选态**多信号读取** —— 知乎的定时开关在部分版本里 input.checked 不回写，
  //   真实状态体现在 label / 祖先的 class 或 aria-checked 上。全都读不到时如实 reported=false。
  const readCheckbox = () =>
    page
      .evaluate((sel) => {
        const inp = document.querySelector(sel);
        if (!inp) return { found: false, checked: false };
        const chain = [];
        let el = inp;
        for (let i = 0; el && i < 4; i++, el = el.parentElement) {
          chain.push({
            tag: el.tagName,
            cls: String(el.className || '').slice(0, 160),
            aria: el.getAttribute ? el.getAttribute('aria-checked') : null,
            data: el.getAttribute ? el.getAttribute('data-checked') || el.getAttribute('data-state') : null,
          });
        }
        const onCls = /(?:^|[\s_-])(?:is-)?(?:checked|switch-on|on)(?:$|[\s_-])/i;
        const clsOn = chain.some((c) => c.cls.split(/\s+/).some((t) => onCls.test(t)));
        const ariaOn = chain.some((c) => c.aria === 'true' || c.data === 'checked' || c.data === 'on');
        const inputOn = Boolean(inp.checked) || (inp.getAttribute && inp.getAttribute('aria-checked') === 'true');
        return {
          found: true,
          checked: Boolean(inputOn || clsOn || ariaOn),
          inputChecked: Boolean(inp.checked),
          clsOn,
          ariaOn,
          chain,
        };
      }, S.checkboxSelector)
      .catch(() => ({ found: false, checked: false }));

  const clickAtPoint = async (pt, label) => {
    if (!pt) return false;
    const ck = await clickVerified(page, {
      locate: async () => pt,
      want: {},
      center: true,
      settleMs: 120,
      label,
      log: (_t, m) => log(step, m),
    }).catch(() => ({ ok: false }));
    return Boolean(ck.ok);
  };

  // 1. 打开弹窗（未勾选才点；已勾选说明此前已开过定时 → 直接读控件）
  const before = await readCheckbox();
  if (!before.found) return { ok: false, status: 'unverified', reason: 'schedule_toggle_not_found' };
  let modal = await readModal();
  if (!before.checked || !modal.open) {
    if (!before.checked) {
      const pt = await page
        .evaluate((sel) => {
          const el = document.querySelector(sel);
          if (!el) return null;
          el.scrollIntoView && el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }, S.toggleSelector)
        .catch(() => null);
      if (!pt) return { ok: false, status: 'unverified', reason: 'schedule_toggle_not_clickable' };
      if (!(await clickAtPoint(pt, '打开知乎定时发布弹窗（填写）'))) {
        return { ok: false, status: 'unverified', reason: 'schedule_toggle_click_failed' };
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      modal = await readModal();
      if (modal.open && modal.pickers.length >= 3) break;
      await sleep(intervalMs);
    }
    if (!modal.open || modal.pickers.length < 3) {
      return { ok: false, status: 'unverified', reason: 'schedule_modal_not_opened', pickers: modal.pickers };
    }
  }

  // 2. 逐个设置 日期 / 时 / 分
  const kinds = ['date', 'hour', 'minute'];
  const wantByKind = { date: wantDate, hour: wantHour, minute: wantMin };
  const picked = [];
  for (let i = 0; i < 3; i++) {
    const kind = kinds[i];
    const cur = (await readModal()).pickers[i] || { text: '' };
    if (zhihuScheduleMatch(cur.text, wantByKind[kind])) {
      picked.push({ kind, text: cur.text, already: true });
      continue;
    }
    const pt = await page
      .evaluate(
        ({ mSel, heading, pSel, idx }) => {
          const isVis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const modals = [...document.querySelectorAll(mSel)].filter(isVis);
          const modal = modals.find((m) => String(m.textContent || '').includes(heading)) || modals[0];
          if (!modal) return null;
          const b = [...modal.querySelectorAll(pSel)].filter(isVis)[idx];
          if (!b) return null;
          b.scrollIntoView && b.scrollIntoView({ block: 'center' });
          const r = b.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        },
        { mSel: S.modalSelector, heading: S.modalHeading, pSel: S.pickerSelector, idx: i }
      )
      .catch(() => null);
    if (!pt) return { ok: false, status: 'failed', reason: `schedule_picker_${kind}_not_found`, picked };
    if (!(await clickAtPoint(pt, `打开定时${kind}选项`))) {
      return { ok: false, status: 'failed', reason: `schedule_picker_${kind}_click_failed`, picked };
    }
    await sleep(intervalMs);
    // 找浮层选项：优先 li / [role=option]，其次 button（排除弹窗自身两个按钮）
    const want = wantByKind[kind].map((v) => String(v).replace(/\s+/g, ''));
    const optPt = await page
      .evaluate((wanted) => {
        const norm = (s) => String(s || '').replace(/\s+/g, '');
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const cands = [...document.querySelectorAll('li, [role="option"], [class*="option"], [class*="Option"]')].filter(isVis);
        let hit = null;
        for (const w of wanted) {
          hit = cands.find((c) => norm(c.textContent) === w);
          if (hit) break;
        }
        if (!hit) return null;
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: norm(hit.textContent).slice(0, 20) };
      }, want)
      .catch(() => null);
    if (!optPt) {
      await page.keyboard?.press?.('Escape').catch(() => {});
      return { ok: false, status: 'failed', reason: `schedule_picker_${kind}_option_not_found`, picked };
    }
    if (!(await clickAtPoint(optPt, `选择定时${kind}`))) {
      return { ok: false, status: 'failed', reason: `schedule_picker_${kind}_option_click_failed`, picked };
    }
    await sleep(intervalMs);
    const after = (await readModal()).pickers[i] || { text: '' };
    if (!zhihuScheduleMatch(after.text, wantByKind[kind])) {
      return { ok: false, status: 'failed', reason: `schedule_picker_${kind}_readback_mismatch`, actual: after.text, picked };
    }
    picked.push({ kind, text: after.text });
  }

  // 3. 三个控件都读回目标 → 点弹窗「确认」（仅把定时应用到表单）
  const confirmPt = await page
    .evaluate(
      ({ mSel, heading, cSel, cText }) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const modals = [...document.querySelectorAll(mSel)].filter(isVis);
        const modal = modals.find((m) => String(m.textContent || '').includes(heading)) || modals[0];
        if (!modal) return null;
        const btn =
          (cSel && [...modal.querySelectorAll(cSel)].find(isVis)) ||
          [...modal.querySelectorAll('button')].find((b) => isVis(b) && String(b.textContent || '').replace(/\s+/g, '') === cText);
        if (!btn) return null;
        btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      },
      { mSel: S.modalSelector, heading: S.modalHeading, cSel: S.confirmSelector, cText: S.confirmText }
    )
    .catch(() => null);
  if (!confirmPt) return { ok: false, status: 'failed', reason: 'schedule_confirm_button_not_found', picked };
  if (!(await clickAtPoint(confirmPt, '确认定时时间（仅应用到表单，不点发布）'))) {
    return { ok: false, status: 'failed', reason: 'schedule_confirm_click_failed', picked };
  }

  // 4. 回读：弹窗已关闭 + **定时状态有正面证据**（开关勾选 **或** 页面出现所选时刻）
  //    ⚠️ 只认正面证据：两个信号都读不到 → 如实报 failed（绝不把「点了确认」当成「已定时」）。
  let settled = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = await readModal();
    if (!m.open) {
      settled = { modalClosed: true };
      break;
    }
    await sleep(intervalMs);
  }
  if (!settled) {
    const cb = await readCheckbox();
    return { ok: false, status: 'failed', reason: 'schedule_modal_still_open', picked, toggle: cb };
  }
  const readPageStamp = () =>
    page
      .evaluate((stamps) => {
        const txt = String(document.body?.innerText || document.body?.textContent || '');
        const norm = (s) => String(s || '').replace(/\s+/g, ' ');
        const flat = norm(txt);
        for (const s of stamps) if (flat.includes(norm(s))) return s;
        return '';
      }, wantStamps)
      .catch(() => '');

  // ★ W2 实测修正（2026-12-31 live 探针 probe-zhihu-pin2.json）：
  //   知乎的「发布设置」浮层在弹窗「确认」之后会**整体卸载** —— 定时开关那一行
  //   （zhihu.pin: div.css-1er8cjk / input.css-1i5t6yb）直接从 DOM 里消失，
  //   所以「直接读 input.checked」必然读到 found:false（上一轮误判成 schedule_toggle_unchecked_after_confirm）。
  //   真实状态承载 = **重开「发布设置」浮层**之后才看得到：
  //     ① input.checked === true
  //     ② 「定时发布」按钮/行文本变成「定时发布 2026-12-31 07:25」（页面出现所选时刻）
  //   两个正面信号都读不到 → 如实 failed（绝不把「点了确认」当成「已定时」，也绝不降级为立即发布）。
  let cbAfter = await readCheckbox();
  let pageStamp = await readPageStamp();
  let reopened = false;
  if (!cbAfter.found && S.reopenSelector) {
    const ro = await reopenZhihuSettings(page, S.reopenSelector, { step });
    reopened = Boolean(ro.ok);
    if (reopened) {
      await sleep(intervalMs);
      cbAfter = await readCheckbox();
      pageStamp = await readPageStamp();
    }
  }
  if (!cbAfter.checked && !pageStamp) {
    return {
      ok: false,
      status: 'failed',
      reason: 'schedule_not_proved_after_confirm',
      picked,
      toggle: cbAfter,
      pageStamp: '',
      reopened,
      hint: '确认后「发布设置」浮层被卸载；重开浮层后开关勾选态与所选时刻文本都读不到 → 如实失败（绝不降级为立即发布）',
    };
  }
  const proof = cbAfter.checked ? 'toggle_checked' : 'page_stamp';
  const proofText =
    proof === 'toggle_checked'
      ? '重开发布设置后定时开关读回勾选'
      : '页面可见所选时刻';
  log(step, `定时发布已填写：${target.y}-${target.mo}-${target.da} ${target.hh}:${target.mm}（弹窗已确认并关闭，${proofText}${cbAfter.checked && pageStamp ? '（两个信号都读到）' : ''}）`);
  return {
    ok: true,
    status: 'applied',
    picked,
    readback: `${target.y}-${target.mo}-${target.da} ${target.hh}:${target.mm}`,
    pageStamp: pageStamp || '',
    modalClosed: true,
    toggleChecked: Boolean(cbAfter.checked),
    reopened,
    proof,
  };
}

// ══ Wave 5A-1 · 抖音共享控件（Wave 4P-3 探针实测，全部走 clickVerified）══════════════

const dyClickAt = (page, pt, label, step = 'douyin', want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 120,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

/**
 * 抖音三线共用（video / image / article）定时发布 cancel-only 只读校验（Wave 4P-3 §3.1/3.2）：
 *   切 `label.radio-d4zkru`「定时发布」→ 等 `.date-picker-ioPchj input.semi-input[placeholder="日期和时间"]`
 *   挂载 → 点 input 验证 `.semi-portal-inner .semi-datepicker` 面板弹出 → 恢复「立即发布」并确认
 *   `data-checked="true"` + `.date-picker-ioPchj` 卸载。绝不点任何发布按钮。
 */
export async function verifyDouyinSchedule(page, { step = 'douyin', timeoutMs = 4000, intervalMs = 200 } = {}) {
  const readRadio = (labelText) =>
    page
      .evaluate((tx) => {
        const labs = [...document.querySelectorAll('label.radio-d4zkru, [class*="radio-"] label')].filter(
          (l) => String(l.textContent || '').replace(/\s+/g, ' ').trim() === tx
        );
        const el = labs[0];
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        const inp = el.querySelector('input');
        const dc = el.getAttribute?.('data-checked');
        const checked = dc !== null && dc !== undefined ? dc === 'true' : inp ? Boolean(inp.checked) : null;
        return {
          found: true,
          checked,
          dataChecked: dc,
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 24),
          h: Math.max(r.height, 18),
        };
      }, labelText)
      .catch(() => null);

  const readPicker = () =>
    page
      .evaluate(() => {
        const wrap = document.querySelector('.date-picker-ioPchj');
        const inp =
          document.querySelector('.date-picker-ioPchj input.semi-input[placeholder="日期和时间"]') ||
          document.querySelector('input[placeholder="日期和时间"]');
        const portal = document.querySelector('.semi-portal-inner .semi-datepicker, .semi-datepicker.semi-datepicker-month-grid');
        let inpPt = null;
        if (inp) {
          inp.scrollIntoView && inp.scrollIntoView({ block: 'center' });
          const r = inp.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            inpPt = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
          }
        }
        const pr = portal?.getBoundingClientRect?.();
        return {
          wrapPresent: Boolean(wrap),
          visible: Boolean(inpPt),
          value: inp ? String(inp.value || '').trim() : '',
          inpPt,
          portalVisible: Boolean(portal && (!pr || (pr.width > 0 && pr.height > 0))),
        };
      })
      .catch(() => ({ wrapPresent: false, visible: false, value: '', inpPt: null, portalVisible: false }));

  const restoreImmediate = async () => {
    const imm = await readRadio('立即发布');
    if (!imm) return false;
    if (imm.checked === true) {
      const p = await readPicker();
      if (!p.wrapPresent && !p.visible) return true;
    }
    await dyClickAt(page, imm, '恢复立即发布', step);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(intervalMs);
      const immAfter = await readRadio('立即发布');
      const pAfter = await readPicker();
      if (immAfter?.checked === true && !pAfter.wrapPresent && !pAfter.visible) return true;
    }
    return false;
  };

  let opened = false;
  let defaultAt = '';
  let portalOpened = false;
  try {
    const schedBefore = await readRadio('定时发布');
    if (!schedBefore) {
      return { ok: false, status: 'unverified', reason: 'schedule_radio_not_found', defaultAt: '', portalOpened: false, reverted: false, dtGone: false };
    }
    if (schedBefore.checked !== true) {
      await dyClickAt(page, schedBefore, '切换定时发布(只读校验)', step);
      opened = true;
    }
    const deadline = Date.now() + timeoutMs;
    let pk = await readPicker();
    while (Date.now() < deadline && !pk.visible) {
      await sleep(intervalMs);
      pk = await readPicker();
    }
    if (!pk.visible) {
      return { ok: false, status: 'unverified', reason: 'datetime_input_not_shown', defaultAt: '', portalOpened: false, reverted: false, dtGone: false };
    }
    defaultAt = pk.value;
    if (pk.inpPt) {
      await dyClickAt(page, pk.inpPt, '展开定时日期面板', step);
      const pDeadline = Date.now() + Math.min(timeoutMs, 2500);
      while (Date.now() < pDeadline) {
        const pNow = await readPicker();
        if (pNow.portalVisible) {
          portalOpened = true;
          break;
        }
        await sleep(intervalMs);
      }
      if (portalOpened) {
        await page.keyboard?.press?.('Escape').catch(() => {});
        await sleep(150);
      }
    }
    const reverted = await restoreImmediate();
    const afterPk = await readPicker();
    const dtGone = !afterPk.wrapPresent && !afterPk.visible;
    const ok = Boolean(defaultAt && reverted && dtGone);
    if (ok) log(step, `抖音定时发布只读校验 ✓（默认「${defaultAt}」，面板=${portalOpened}）→ 已恢复「立即发布」`);
    return {
      ok,
      status: ok ? 'verified_readonly' : 'unverified',
      defaultAt,
      portalOpened,
      reverted,
      dtGone,
      reason: ok ? '' : !reverted ? 'schedule_not_reverted_to_immediate' : !dtGone ? 'schedule_picker_not_unmounted' : 'datetime_input_not_shown',
    };
  } finally {
    if (opened) await restoreImmediate().catch(() => {});
  }
}

/**
 * 抖音图文编辑封面（Wave 4P-3 §3.3）：独立路由 `/creator-micro/content/publish/poster/`（非弹窗）。
 * @param {'confirm'|'cancel'|'readonly_verify'|boolean} mode
 */
export async function editDouyinImageCover(page, mode, { step = 'douyin', timeoutMs = 8000, intervalMs = 250 } = {}) {
  const normMode = mode === true ? 'confirm' : String(mode || '').trim().toLowerCase();
  if (!['confirm', 'cancel', 'readonly_verify'].includes(normMode)) {
    return { ok: false, status: 'failed', reason: `invalid_cover_mode:${String(mode)}` };
  }
  const readGrid = () =>
    page
      .evaluate(() => {
        const cards = [...document.querySelectorAll('.content-upload-kVVDpn img, [class*="image-card"] img, [class*="preview"] img, img')].filter((i) => {
          const r = i.getBoundingClientRect ? i.getBoundingClientRect() : { width: 0, height: 0 };
          return r.width >= 40 && r.height >= 40;
        });
        return cards.length;
      })
      .catch(() => 0);

  const readUrl = async () => String((await page.url?.().catch(() => '')) || '');
  const gridBefore = await readGrid();

  const entry = await page
    .evaluate(() => {
      const el =
        document.querySelector('.mycard-info-text-span-Z8KqXI') ||
        [...document.querySelectorAll('button, span, div, a')].find(
          (x) => String(x.textContent || '').trim() === '编辑封面' && x.getBoundingClientRect().width > 0
        );
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 18) };
    })
    .catch(() => null);
  if (!entry) {
    return { ok: false, status: 'unverified', reason: 'cover_edit_entry_not_found', gridBefore };
  }

  let onPoster = false;
  let cutterSeen = false;
  const clickPosterBtn = async (sel, textRe, label) => {
    const pt = await page
      .evaluate(
        ({ s, reSrc }) => {
          const re = new RegExp(reSrc);
          const btn =
            document.querySelector(s) ||
            [...document.querySelectorAll('button')].find((b) => re.test(String(b.textContent || '').trim()) && b.getBoundingClientRect().width > 0);
          if (!btn || btn.disabled) return null;
          btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 20) };
        },
        { s: sel, reSrc: textRe.source }
      )
      .catch(() => null);
    if (!pt) return false;
    const res = await dyClickAt(page, pt, label, step);
    return Boolean(res?.ok || res?.how);
  };

  try {
    await dyClickAt(page, entry, '编辑图文封面', step);
    const posterDeadline = Date.now() + timeoutMs;
    let route = '';
    while (Date.now() < posterDeadline) {
      route = await readUrl();
      const hasCutter = await page
        .evaluate(() => {
          const el = document.querySelector('.cover-cutter-PjZ5Ul');
          if (!el) return false;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0;
        })
        .catch(() => false);
      if (/\/publish\/poster\b/i.test(route) && hasCutter) {
        onPoster = true;
        cutterSeen = true;
        break;
      }
      await sleep(intervalMs);
    }
    if (!onPoster || !cutterSeen) {
      return { ok: false, status: 'unverified', reason: 'cover_poster_route_not_ready', route, cutterSeen, gridBefore };
    }

    const clicked =
      normMode === 'confirm'
        ? await clickPosterBtn('button.submit-eXWVUP', /^确定$/, '确认图文封面裁剪')
        : await clickPosterBtn('button.normal-XC0CLh', /^取消$/, '取消图文封面裁剪');
    if (!clicked) {
      return { ok: false, status: 'unverified', reason: `cover_poster_${normMode}_button_not_found`, route, cutterSeen, gridBefore };
    }

    const backDeadline = Date.now() + timeoutMs;
    let returned = false;
    let gridAfter = 0;
    while (Date.now() < backDeadline) {
      await sleep(intervalMs);
      const u = await readUrl();
      if (/\/post\/image\b/i.test(u) || !/\/publish\/poster\b/i.test(u)) {
        gridAfter = await readGrid();
        if (gridAfter >= 1) {
          returned = true;
          route = u;
          break;
        }
      }
    }
    if (!returned) {
      return { ok: false, status: 'unverified', reason: 'cover_poster_return_or_grid_unverified', mode: normMode, cutterSeen, gridBefore, gridAfter };
    }
    return {
      ok: true,
      status: normMode === 'confirm' ? 'applied' : 'verified_readonly',
      mode: normMode,
      route,
      cutterSeen,
      returned,
      gridBefore,
      gridAfter,
    };
  } finally {
    const uNow = await readUrl();
    if (/\/publish\/poster\b/i.test(uNow)) {
      await clickPosterBtn('button.normal-XC0CLh', /^取消$/, '兜底取消图文封面裁剪').catch(() => {});
    }
  }
}

/**
 * 抖音长文添加话题（Wave 4P-3 §3.4）：Semi Modal，**Escape 无效**，必须点 `.closeIcon-P7ZKlp` 关闭。
 */
export async function setDouyinArticleTopics(page, topics, { step = 'douyin-article', timeoutMs = 4000, intervalMs = 150 } = {}) {
  if (!Array.isArray(topics)) return { ok: false, status: 'failed', reason: 'topics_array_expected' };
  const list = topics.map((t) => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  if (list.length === 0) return { ok: true, status: 'already_matched', selected: [], countText: '0/5' };
  if (list.length > 5) return { ok: false, status: 'failed', reason: 'topics_max_5_exceeded' };

  const openModal = async () => {
    const trig = await page
      .evaluate(() => {
        const el =
          document.querySelector('.topicSelector-MJsOhh .noTopic-xUe8sb') ||
          document.querySelector('.topicSelector-MJsOhh .topicContent-FKzvfX') ||
          document.querySelector('.topicSelector-MJsOhh');
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 20) };
      })
      .catch(() => null);
    if (!trig) return false;
    await dyClickAt(page, trig, '打开抖音长文话题弹窗', step);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const ready = await page
        .evaluate(() => Boolean(document.querySelector('.semi-modal input[placeholder="搜索或输入你想添加的话题"]')))
        .catch(() => false);
      if (ready) return true;
      await sleep(intervalMs);
    }
    return false;
  };

  const closeModal = async () => {
    const icon = await page
      .evaluate(() => {
        const modal = document.querySelector('.semi-modal');
        if (!modal) return null;
        const c = modal.querySelector('.closeIcon-P7ZKlp');
        if (!c) return null;
        const r = c.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
      })
      .catch(() => null);
    if (icon) {
      await dyClickAt(page, icon, '关闭抖音长文话题弹窗', step);
      await sleep(200);
    }
    const still = await page.evaluate(() => Boolean(document.querySelector('.semi-modal input[placeholder="搜索或输入你想添加的话题"]'))).catch(() => false);
    if (still) {
      await page
        .evaluate(() => {
          const c = document.querySelector('.semi-modal .closeIcon-P7ZKlp');
          if (c && typeof c.click === 'function') c.click();
        })
        .catch(() => {});
      await sleep(200);
    }
  };

  if (!(await openModal())) {
    return { ok: false, status: 'unverified', reason: 'topic_modal_not_opened' };
  }

  const selected = [];
  const notFound = [];
  try {
    for (const term of list) {
      const inpPt = await page
        .evaluate(() => {
          const inp = document.querySelector('.semi-modal input[placeholder="搜索或输入你想添加的话题"]');
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 60), h: Math.max(r.height, 24) };
        })
        .catch(() => null);
      if (!inpPt) return { ok: false, status: 'unverified', reason: 'topic_search_input_not_found', selected };
      await dyClickAt(page, inpPt, '聚焦话题搜索框', step);
      await page.keyboard?.press?.('Control+a').catch(() => {});
      await page.keyboard?.press?.('Backspace').catch(() => {});
      if (page.keyboard?.insertText) await page.keyboard.insertText(term);
      else if (page.keyboard?.type) await page.keyboard.type(term);

      const waitDeadline = Date.now() + timeoutMs;
      let hit = null;
      while (Date.now() < waitDeadline) {
        hit = await page
          .evaluate((want) => {
            const norm = (s) => String(s || '').replace(/[\s#]+/g, '').trim();
            const items = [...document.querySelectorAll('.semi-modal .dropdownItem-_cx8EN, .dropdownItem-_cx8EN')];
            if (!items.length) return null;
            const exact = items.find((it) => norm(it.querySelector('.topicName-Nd8EPd')?.textContent || it.textContent) === norm(want));
            const chosen = exact || items[0];
            chosen.scrollIntoView && chosen.scrollIntoView({ block: 'center' });
            const r = chosen.getBoundingClientRect();
            const name = String(chosen.querySelector('.topicName-Nd8EPd')?.textContent || chosen.textContent || '')
              .replace(/[\s#]+/g, '')
              .trim();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24), name, exact: Boolean(exact) };
          }, term)
          .catch(() => null);
        if (hit) break;
        await sleep(intervalMs);
      }
      if (!hit) {
        notFound.push(term);
        continue;
      }
      await dyClickAt(page, hit, `选择话题:${hit.name || term}`, step);
      selected.push(hit.name || term);
      await sleep(200);
    }

    if (!selected.length) {
      return { ok: false, status: 'unverified', reason: `topics_no_candidates:${notFound.join(',')}`, selected, notFound };
    }

    const confirmPt = await page
      .evaluate(() => {
        const btn = document.querySelector('.semi-modal button.confirmButton-Q09IWd, button.confirmButton-Q09IWd');
        if (!btn) return null;
        if (btn.disabled || /disabled-Tm9I0U/.test(String(btn.className || ''))) return { disabled: true };
        const r = btn.getBoundingClientRect();
        return { disabled: false, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
      })
      .catch(() => null);
    if (!confirmPt || confirmPt.disabled) {
      return { ok: false, status: 'unverified', reason: 'topic_confirm_disabled', selected, notFound };
    }
    await dyClickAt(page, confirmPt, '确认添加话题', step);

    const closeDeadline = Date.now() + timeoutMs;
    let countText = '';
    let closed = false;
    while (Date.now() < closeDeadline) {
      await sleep(intervalMs);
      const st = await page
        .evaluate(() => ({
          open: Boolean(document.querySelector('.semi-modal input[placeholder="搜索或输入你想添加的话题"]')),
          countText: String(document.querySelector('.topicCount-rp3vA2')?.textContent || '').trim(),
        }))
        .catch(() => ({ open: true, countText: '' }));
      countText = st.countText;
      if (!st.open) {
        closed = true;
        break;
      }
    }
    if (!closed) return { ok: false, status: 'unverified', reason: 'topic_modal_not_closed', selected, countText };
    return { ok: true, status: 'applied', selected, notFound, countText };
  } finally {
    await closeModal().catch(() => {});
  }
}

/**
 * 抖音长文文章头图切换与可选上传（Wave 4P-3 §3.5）：
 *   `label.headCoverRadio-mYC0dF`（`有文章头图` / `无文章头图`，回读 `semi-radio-checked` / `input.checked`）；
 *   当 `hasHeader === true` 且给了 `filePath` 时，点 `.uploadButton-B4xMQ2` 走 `waitForFileChooser()` 上传。
 */
export async function setDouyinArticleHeaderImage(page, hasHeader, filePath = '', { step = 'douyin-article', timeoutMs = 5000 } = {}) {
  const want = hasHeader !== undefined && hasHeader !== null ? Boolean(hasHeader) : Boolean(filePath);
  const labelText = want ? '有文章头图' : '无文章头图';

  const readRadio = (tx) =>
    page
      .evaluate((lab) => {
        const el = [...document.querySelectorAll('label.headCoverRadio-mYC0dF, label.semi-radio')].find(
          (l) => String(l.textContent || '').replace(/\s+/g, ' ').trim() === lab
        );
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const inp = el.querySelector('input[type="radio"]');
        const checked = /semi-radio-checked/.test(String(el.className || '')) || Boolean(inp?.checked);
        const r = el.getBoundingClientRect();
        return { found: true, checked, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 18) };
      }, tx)
      .catch(() => null);

  const cur = await readRadio(labelText);
  if (!cur) return { ok: false, status: 'unverified', reason: 'header_image_radio_not_found', hasHeader: want, uploaded: false };
  let status = 'already_matched';
  if (!cur.checked) {
    await dyClickAt(page, cur, `文章头图=${labelText}`, step);
    const deadline = Date.now() + timeoutMs;
    let verified = false;
    while (Date.now() < deadline) {
      await sleep(150);
      const after = await readRadio(labelText);
      if (after?.checked) {
        verified = true;
        break;
      }
    }
    if (!verified) return { ok: false, status: 'unverified', reason: 'header_image_radio_not_verified', hasHeader: want, uploaded: false };
    status = 'applied';
  }

  let uploaded = false;
  if (want && filePath) {
    const upPt = await page
      .evaluate(() => {
        const btn = document.querySelector('.uploadButton-B4xMQ2');
        if (!btn) return null;
        btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 20) };
      })
      .catch(() => null);
    if (!upPt) return { ok: false, status: 'unverified', reason: 'header_image_upload_button_not_found', hasHeader: true, uploaded: false };
    const chooserP = page.waitForFileChooser ? page.waitForFileChooser({ timeout: timeoutMs }).catch(() => null) : Promise.resolve(null);
    await dyClickAt(page, upPt, '上传文章头图', step);
    const chooser = await chooserP;
    if (!chooser) return { ok: false, status: 'unverified', reason: 'header_image_chooser_not_opened', hasHeader: true, uploaded: false };
    await chooser.setFiles([slash(filePath)]);
    uploaded = true;
    status = 'applied';
  }
  return { ok: true, status, hasHeader: want, label: labelText, uploaded };
}
