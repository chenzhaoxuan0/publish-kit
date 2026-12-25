// lib/click.mjs — 带校验的点击原语
//
// 为什么需要它：page.mouse.click(x, y) 只是「在坐标上点一下」，不保证点到了想点的元素。
// 全库 190 多处点击里，出过事故的都是同一类：
//   · 按钮在视口外（窄窗口 / 页面底部）→ elementFromPoint 恒为 null → 点了等于没点（视频号 12-21）
//   · scrollIntoView 之后**同一帧**量坐标 → 坐标还是滚动前的 → 点到别的元素上（视频号合集 / 位置 12-21）
//   · 弹窗比视口高 → 「确认」键在视口外（视频号封面弹窗 12-22）
//   · 浮层盖住按钮 → 点到了浮层上的别的东西（知乎话题浮层 11-16）
// clickVerified 把 publish-commit.mjs 里「点发布」一直在用的那套校验（闸门③）抽出来给所有点击用：
//   （滚进视口 → 等布局稳定）→ 重新量坐标 → 多采样点 + shadow 穿透确认坐标上确实是要点的元素 → 点
//   → 可选的结果校验；校验不过就依次退到选择器点击 / DOM click，都退不了就不点、如实报告。
//
// ⚠️ page.evaluate 里的函数必须是**自包含**的（ego lite 用 new Function 重建，拿不到闭包），
//    数据一律走第二个参数。

import { sleep } from './runtime.mjs';

/** 静默的随机等待（点击内部的节奏，不进日志 —— 一次点击会等好几轮，打日志太吵） */
const wait = (min, max) => sleep(min + Math.random() * Math.max(1, max - min));

function normalizeWant(want) {
  if (Array.isArray(want)) return { texts: want.map(String), cls: '', attr: null, contains: false };
  const w = want || {};
  return {
    texts: Array.isArray(w.texts) ? w.texts.map(String).filter((t) => t.trim()) : [],
    cls: String(w.cls || '').trim(),
    // attr: 按属性认元素（输入框按 placeholder、上传入口按 accept），值包含即算对 —— 和 deepQuery 的 attr 同义
    attr: w.attr && typeof w.attr === 'object' ? w.attr : null,
    // contains: 元素文案与期望文案互相包含即算对（点深层子元素时用）；默认必须精确相等
    contains: Boolean(w.contains),
  };
}

/**
 * 坐标上到底是什么元素：候选 × 多采样点 + shadow 穿透 + 文案 / class 匹配。
 * 点发布（publish-commit 闸门③）和 clickVerified 共用这一份判据。
 *
 * @param {object} page
 * @param {{x:number,y:number,w:number,h:number}[]} cands  候选矩形（视口坐标，x/y 是**左上角**；
 *                                                            deepQuery / deepPick 量出来的 x/y 是中心点，要先换算）
 * @param {string[]|{texts?:string[],cls?:string,attr?:object,contains?:boolean}} want  坐标上的元素要满足什么
 * @param {{shadow?:boolean}} o  shadow = 微前端平台要逐层下钻 shadowRoot（视频号 wujie-app）
 * @returns {{ok:boolean,x?:number,y?:number,text?:string,tag?:string,w?:number,h?:number,why?:string}}
 */
export async function verifyPoint(page, cands, want, { shadow = false } = {}) {
  // 矩形的宽高两种写法都认：w/h 和 width/height
  const list = (cands || [])
    .map((c) => (c ? { x: c.x, y: c.y, w: Number(c.w ?? c.width), h: Number(c.h ?? c.height) } : null))
    .filter((c) => c && c.w > 0 && c.h > 0);
  if (!list.length) return { ok: false, why: '没有可校验的候选位置' };
  const WANT = normalizeWant(want);
  return await page.evaluate(
    ({ CANDS, WANT, SHADOW }) => {
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      // 一个候选位置上的 5 个采样点：中心 + 左右 + 上下（函数不能经参数传进页面，写在这里）
      const PTS = (c) => [
        [c.x + c.w / 2, c.y + c.h / 2],
        [c.x + c.w * 0.25, c.y + c.h * 0.5],
        [c.x + c.w * 0.75, c.y + c.h * 0.5],
        [c.x + c.w * 0.5, c.y + c.h * 0.3],
        [c.x + c.w * 0.5, c.y + c.h * 0.7],
      ];
      const drill = (el, px, py) => {
        if (!SHADOW || !el) return el;
        let guard = 0;
        while (el.shadowRoot && guard++ < 12) {
          const inner = el.shadowRoot.elementFromPoint ? el.shadowRoot.elementFromPoint(px, py) : null;
          if (!inner || inner === el) break;
          el = inner;
        }
        return el;
      };
      const textOk = (t) => {
        const e = norm(t);
        if (!e) return false;
        return WANT.texts.some((w) => (WANT.contains ? e.includes(w) || w.includes(e) : e === w));
      };
      const clsOk = (el) => {
        if (!WANT.cls) return true;
        const tok = WANT.cls.split(/\s+/)[0];
        let p = el;
        for (let i = 0; p && i < 5; i++, p = p.parentElement) {
          if (String(p.className || '').split(/\s+/).includes(tok)) return true;
        }
        return false;
      };
      const attrOk = (el) => {
        if (!WANT.attr) return true;
        const keys = Object.keys(WANT.attr);
        let p = el;
        for (let i = 0; p && i < 5; i++, p = p.parentElement) {
          const hit = keys.every((k) => String((p.getAttribute && p.getAttribute(k)) || '').includes(String(WANT.attr[k])));
          if (hit) return true;
        }
        return false;
      };
      const okWant = (el) => {
        const btn = el.closest ? el.closest('button,a,[role=button]') : null;
        if (WANT.texts.length && ![btn ? btn.textContent : '', el.textContent].some(textOk)) return false;
        return clsOk(el) && attrOk(el);
      };
      const at = (px, py) => {
        const el = drill(document.elementFromPoint(px, py), px, py);
        if (!el) return null;
        return {
          ok: okWant(el),
          tag: el.tagName,
          text: norm(el.textContent).slice(0, 24),
          btnText: el.closest ? norm(el.closest('button,a,[role=button]')?.textContent).slice(0, 24) : '',
        };
      };
      const outside = (px, py) => px < 0 || py < 0 || px > window.innerWidth || py > window.innerHeight;
      let first = null;
      let outsideSeen = false;
      for (const c of CANDS) {
        for (const [px, py] of PTS(c)) {
          const r = at(px, py);
          if (!r) {
            // 真实浏览器里 elementFromPoint 对视口外的坐标恒返回 null —— 记下来，报原因时说清楚
            if (outside(px, py)) outsideSeen = true;
            continue;
          }
          if (!first) first = r;
          if (!r.ok) continue;
          return {
            ok: true,
            x: px,
            y: py,
            text: WANT.texts.find((w) => w === r.btnText || w === r.text) || r.btnText || r.text,
            tag: r.tag,
            w: Math.round(c.w),
            h: Math.round(c.h),
          };
        }
      }
      return {
        ok: false,
        why: first
          ? `坐标命中 ${first.tag}/${first.text}，不是要点的元素（已试遍候选位置的多个采样点）`
          : outsideSeen
            ? `坐标在视口外（视口 ${window.innerWidth}x${window.innerHeight}）—— 元素要先滚进视口`
            : '坐标上没有任何元素',
      };
    },
    { CANDS: list, WANT, SHADOW: shadow }
  );
}

/** 点之前先看这个坐标上**到底是什么元素**（单点；给已经量好坐标的调用方用）。 */
export async function hitAt(page, x, y, want, { shadow = false } = {}) {
  const WANT = normalizeWant(want);
  return await page.evaluate(
    ({ px, py, WANT, SHADOW }) => {
      const norm = (t) => (t || '').replace(/\s+/g, ' ').trim();
      let el = document.elementFromPoint(px, py);
      // ⚠ 2026-11-16：微前端平台（视频号 wujie-app）里 elementFromPoint 只返回
      //   **shadow 宿主**，真正被点到的是 shadowRoot 里的发布键 → 必须逐层下钻，
      //   否则闸门③永远判「坐标上不是发布键」→ 表单填好了也点不出去。
      if (SHADOW && el) {
        let guard = 0;
        while (el.shadowRoot && guard++ < 12) {
          const inner = el.shadowRoot.elementFromPoint ? el.shadowRoot.elementFromPoint(px, py) : null;
          if (!inner || inner === el) break;
          el = inner;
        }
      }
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      // 视口外的坐标上不可能有可点的元素（真实浏览器的 elementFromPoint 对它恒返回 null）
      const outside = px < 0 || px > vw || py < 0 || py > vh;
      if (!el || outside) {
        return {
          ok: false,
          why: outside
            ? `坐标在视口外（(${Math.round(px)},${Math.round(py)})，视口 ${vw}x${vh}）—— 按钮要先滚进视口`
            : '坐标上没有任何元素',
          tag: '',
          text: '',
          btnText: '',
        };
      }
      const btn = el.closest ? el.closest('button,a,[role=button]') : null;
      const bText = btn ? norm(btn.textContent) : '';
      const eText = norm(el.textContent);
      const tok = WANT.cls.split(/\s+/)[0];
      const clsOk = (() => {
        if (!WANT.cls) return true;
        let p = el;
        for (let i = 0; p && i < 5; i++, p = p.parentElement) {
          if (String(p.className || '').split(/\s+/).includes(tok)) return true;
        }
        return false;
      })();
      const attrOk = (() => {
        if (!WANT.attr) return true;
        const keys = Object.keys(WANT.attr);
        let p = el;
        for (let i = 0; p && i < 5; i++, p = p.parentElement) {
          const hit = keys.every((k) => String((p.getAttribute && p.getAttribute(k)) || '').includes(String(WANT.attr[k])));
          if (hit) return true;
        }
        return false;
      })();
      // 三项判据（文案 / class / 属性）：want 里给了什么就验什么；什么都没给 = 坐标上有东西就行
      const textOkHere =
        WANT.texts.length === 0 ||
        [bText, eText].some((t) => WANT.texts.some((w) => (WANT.contains ? t.includes(w) || w.includes(t) : t === w)));
      const ok = textOkHere && clsOk && attrOk;
      return {
        ok,
        why: ok ? '' : `坐标命中 ${el.tagName}/${eText.slice(0, 20)}，不是要点的元素`,
        tag: el.tagName,
        text: eText.slice(0, 24),
        btnText: bText.slice(0, 24),
      };
    },
    { px: x, py: y, WANT, SHADOW: shadow }
  );
}

/**
 * 带校验的点击。
 *
 * @param {object} page
 * @param {object} o
 * @param {Function} o.locate      async () => ({ x, y, w, h }) | null —— 量坐标（视口坐标）。
 *                                                                  默认 x/y 是矩形**左上角**；center: true 时是**中心点**
 * @param {Function} [o.scroll]    async () => void —— 把元素滚进视口；给了就会在量坐标前调用，
 *                                                                  并在坐标不可点时再滚一次重量
 * @param {number} [o.settleMs=400]     滚动之后等布局稳定的时间
 * @param {object|string[]} [o.want]    坐标上的元素要满足什么：{ texts, cls, attr, contains }
 * @param {boolean} [o.center]          locate 量的是中心点（deepQuery / deepPick 系都是这个形状）
 * @param {boolean} [o.hover]           按钮只在鼠标悬停时才浮出来 → 量完先把鼠标移到它上面再校验
 * @param {boolean} [o.shadow]          微前端平台传 true
 * @param {Function} [o.until]     async () => boolean —— 点完之后要成立的条件（弹窗关了 / 状态变了）
 * @param {number} [o.untilMs=3000]
 * @param {string} [o.label]       点击动作的名字（进日志）
 * @param {object} [o.fallback]    校验不过时的退路：{ selector?: string, dom?: async () => void }
 * @param {Function} [o.log]       日志函数
 * @returns {{ok:boolean, how:'mouse'|'selector'|'dom'|'', found:boolean, x?:number, y?:number, why?:string}}
 *          found = 量到了元素坐标（found:false = 元素不在页面上 / 视口里；found:true 但 ok:false = 在，但这次没点成）
 */
export async function clickVerified(
  page,
  {
    locate,
    scroll = null,
    settleMs = 400,
    want = {},
    center = false,
    hover = false,
    shadow = false,
    until = null,
    untilMs = 3000,
    label = '点击',
    fallback = null,
    log = null,
  } = {}
) {
  const lg = typeof log === 'function' ? log : null;
  const settle = async () => {
    await wait(Math.round(settleMs * 0.8), Math.round(settleMs * 1.2));
  };
  const measure = async () => {
    try {
      const r = typeof locate === 'function' ? await locate() : null;
      // 驱动里量出来的矩形有几种写法：{ x, y, w, h }、{ x, y, width, height }；deepQuery 系的 x/y 是中心点
      const w = Number(r && (r.w ?? r.width));
      const h = Number(r && (r.h ?? r.height));
      if (!r || !(w > 0) || !(h > 0)) return null;
      return center ? { x: r.x - w / 2, y: r.y - h / 2, w, h } : { x: r.x, y: r.y, w, h };
    } catch {
      return null;
    }
  };
  const hoverIt = async (rect) => {
    if (!hover || !rect || typeof page.mouse?.move !== 'function') return;
    try {
      await page.mouse.move(rect.x + rect.w / 2, rect.y + rect.h / 2);
    } catch {
      /* 移不了就照常校验 */
    }
    await wait(300, 700);
  };
  const checkUntil = async (how) => {
    if (typeof until !== 'function') return { ok: true, how };
    const t0 = Date.now();
    while (Date.now() - t0 <= untilMs) {
      try {
        if (await until()) return { ok: true, how };
      } catch {
        /* 条件探测出错就当还没成立 */
      }
      await wait(150, 260);
    }
    return { ok: false, how, why: `已用${how === 'mouse' ? '坐标' : how === 'selector' ? '选择器' : 'DOM'}点击，但预期结果在 ${Math.round(untilMs / 1000)}s 内没有出现` };
  };

  if (typeof scroll === 'function') {
    try {
      await scroll();
    } catch {
      /* 滚不了就直接量 */
    }
    await settle();
  }
  let rect = await measure();
  if (!rect) return { ok: false, how: '', found: false, why: '找不到要点的元素（没有可用的坐标）' };
  await hoverIt(rect);
  let v = await verifyPoint(page, [rect], want, { shadow });
  if (!v.ok && typeof scroll === 'function') {
    // 坐标在视口外 / 被盖住：再滚一次、等布局稳定、重新量
    try {
      await scroll();
    } catch {
      /* ignore */
    }
    await settle();
    rect = (await measure()) || rect;
    await hoverIt(rect);
    v = await verifyPoint(page, [rect], want, { shadow });
  }
  if (v.ok) {
    await page.mouse.click(v.x, v.y, { label });
    return { ...(await checkUntil('mouse')), found: true, x: v.x, y: v.y };
  }

  // 退路：选择器点击（由浏览器自己找元素）→ DOM click。都不行就如实报没点成。
  if (fallback && typeof fallback.selector === 'string' && typeof page.click === 'function') {
    if (lg) lg('click', `${label}：坐标校验不过（${v.why}）→ 退到选择器点击`);
    await page.click(fallback.selector, { label });
    return { ...(await checkUntil('selector')), found: true };
  }
  if (fallback && typeof fallback.dom === 'function') {
    if (lg) lg('click', `${label}：坐标校验不过（${v.why}）→ 退到 DOM click`);
    await fallback.dom();
    return { ...(await checkUntil('dom')), found: true };
  }
  return { ok: false, how: '', found: true, why: v.why };
}
