// platforms/weibo.mjs — 微博九宫格图文填单（ego lite 版）
//
// 用途：把一批已生成好的图片 + 正文填进微博首页的发布器，**停在「发送」按钮前**。
//   终点由用户人工点击，本脚本一步也不越界。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/weibo.mjs `
//         -ScriptArgs @{ media='C:/abs/media'; bodyFile='C:/abs/body.md'; count=6; title='标题' }
//
// 参数：
//   media     图集目录，图片按 img-01.png 起连续命名（content 的 upload-kit/media 已是这个约定）
//   bodyFile  正文纯文本文件
//   title     可选；微博无独立标题框，会并入正文首行
//   count     实际张数（默认 6）
//   force     跳过「交割护栏」
//   noDeclare 单次不勾「内容由AI生成」
//   handoff   填单后是否把浏览器交给用户（默认 true）
//
// 契约：只做填单，绝不点击「发送」。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 坑位（经 publish-kit 实测确定，本移植保持一致）────────────────────────
//   ① 页面有 5 个 textContent==='图片' 的元素（含外层容器），必须按
//      getBoundingClientRect() 面积取最小那个，point 到外层会点空。
//   ② 必须走「点按钮 + filechooser」路径；直塞隐藏 input 不触发 UI 上传逻辑，
//      图不落表单。
//   ③ 遗留微博标签页有草稿恢复机制，reload 后旧文复活混入新填 —— 关掉遗留页、开新页。
//   ④ 内容声明是独立必填项，不选会被拦。
//   ⑤ 交割护栏：全量 textarea/contenteditable 检测 >10 字即视为已交割/遗留草稿。
//   ⑥ 内容声明的触发器是 span.woo-pop-ctrl（文本恰为「内容声明」），页面上同名元素有
//      6 个（外层容器 + 工具栏 wrapper），必须限定在 .wbpro-form 内取；
//      选项文案是「内容由AI生成」，面板展开后取面积最小且在视口内的那个。
//   ⑦ ⚠️ **计数判据必须限定在 composer（.wbpro-form）内**。判据=「98×98 且 src 含
//      bmiddle 的方图」有效，但**统计范围是全页** → 首页里别的 98×98 方图会混进来，
//      变成假成功。找不到 composer 容器才退回全页，并在日志里标明用的哪个范围。
//   ⑧ ⚠️ **补图入口是九宫格里的「+」空位**（不是工具栏的「图片」按钮）。批量只进去
//      一部分时逐张补，**每张必须看到计数真的 +1**；不涨就停手报错（宁可不交割，
//      也不给用户一个残缺九宫格）。
//   ⑨ ⚠️ **「渲染张数 ≥ count」的前提是 count 本身对**。count 少算时这道判据是
//      假的安全网（1 ≥ 1 恒成立）—— 所以 count 由投递单决定，publish-all 会在
//      起浏览器前核对 media/ 里的实际张数。
//   ⑩ ⚠️ **正文里的 markdown 井号要转成纯文本**（2026-10-22 补）。上游稿件首行是
//      `# 站名：是什么网站`，微博没有 markdown → 直接塞进去，读者会看到字面的
//      「# 站名：…」和一个孤零零的井号。微信/知乎早就用 `toPlainContent()` 处理了，
//      微博之前漏了 → **现在跟它们统一**。
//      ⚠️ 注意 `toPlainContent` 只去掉「井号 + 空白」形式的标题标记，
//      `#网页设计 #设计灵感` 这种**话题标签行**（井号后没空格）不会被误伤。
//   ⑪ ⚠️ **空间名按投递单隔离**（2026-10-22 补）。原来固定叫 `op-weibo`，但填完
//      会 `handOff()` 把浏览器交还给用户 —— ego lite 规定 **handOff 之后 agent 不能
//      自行接管**，所以第二天再填一期时，同名空间会撞「hard stop」。
//      → 现在空间名 = `op-weibo-<投递单id>`，**一期一个空间**：
//      既避开接管冲突，也让你手上一期的表单不会被下一期搞脏。
//      实测：登录态是 **profile 级**的（新建空间仍然已登录，2026-10-22 实测）。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.$('textarea')          → page.click('loc=css:textarea') + page.evaluate 取值
//   el.inputValue()          → page.evaluate(() => el.value)
//   p.waitForEvent('filechooser') → page.waitForFileChooser()
//   ctx.pages()              → task.tabs()
//   process.exit(0)          → 脚本自然结束（**不调 task.finish()**，否则页面被关）

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, openSpaceAuto, getPage, closeStalePages, fillGuard, materialGuard, abs, slash, sleep, toPlainContent, spaceNameFor, pickFileWithRetry, result, runDriver, markSideEffect, createSlotFinisher } from '../lib/runtime.mjs';
import { clickVerified } from '../lib/click.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';

const STEP = 'weibo';

// R17-B 5/5 全枚举映射（选中类：_btnActive_hs3mk_23 / woo-pop-item-cur）
export const WEIBO_POST_DECLARATIONS = {
  none: '无',
  original: '内容为自主创作',
  reprint: '内容为转载',
  ai: '内容由AI生成',
  fiction: '内容为虚构演绎',
};

export const WEIBO_POST_VISIBILITIES = {
  public: '公开',
  followers: '粉丝',
  friends: '好友圈',
  self: '仅自己可见',
  group: '群可见',
};

/**
 * R17-B 微博图文内容声明（5 枚举全支持，选中态回读 _btnActive_hs3mk_23 或触发器文案）。
 */
export async function setWeiboPostDeclaration(page, mode, { step = STEP, hitAtFn = null } = {}) {
  const key = String(mode || '').trim().toLowerCase();
  const label = WEIBO_POST_DECLARATIONS[key];
  if (!label) return { ok: false, why: `unknown_declaration:${key}` };

  const safeHitAt = async (x, y) => {
    if (typeof hitAtFn === 'function') return hitAtFn(x, y);
    return page
      .evaluate(({ px, py }) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return { isSend: false, tag: '', text: '' };
        const btn = el.closest && el.closest('button');
        const txt = ((btn || el).textContent || '').trim();
        return { isSend: !!(btn && txt === '发送'), tag: el.tagName, text: txt.slice(0, 20) };
      }, { px: x, py: y })
      .catch(() => ({ isSend: false, tag: '', text: '' }));
  };

  const trig = await page
    .evaluate(() => {
      const form = document.querySelector('.wbpro-form') || document;
      const explicit = form.querySelector('div._statement_1rz8r_111 span.woo-pop-ctrl, div._statement_1rz8r_111 div._text_1rz8r_117');
      if (explicit) {
        const r = explicit.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (explicit.textContent || '').trim() };
      }
      const cands = [...form.querySelectorAll('span.woo-pop-ctrl')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return (t.startsWith('内容声明') || /内容为|内容由AI生成/.test(t)) && r.width > 0 && r.height > 0 && r.y >= 0 && r.y < window.innerHeight;
      });
      if (!cands.length) return null;
      cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const r = cands[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (cands[0].textContent || '').trim() };
    })
    .catch(() => null);
  if (!trig) return { ok: false, why: 'declaration_trigger_not_found' };

  const trigHit = await safeHitAt(trig.x, trig.y);
  if (trigHit.isSend) throw new Error('内容声明触发器坐标命中「发送」按钮 —— 已中止，绝不点（避免误发微博）');
  await page.mouse.click(trig.x, trig.y, { label: '打开微博内容声明面板' });

  const opt = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const send = [...document.querySelectorAll('button')].find(
            (b) => (b.textContent || '').trim() === '发送' && b.getBoundingClientRect().width > 0
          );
          const sr = send ? send.getBoundingClientRect() : null;
          const sc = sr ? { x: sr.x + sr.width / 2, y: sr.y + sr.height / 2 } : null;
          const panel = document.querySelector('div._popContent_1rz8r_130, div._box_hs3mk_2') || document;
          const cands = [...panel.querySelectorAll('button._btn_hs3mk_22, button, div, li, span, a, label')]
            .filter((el) => (el.textContent || '').trim() === want)
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.width > 10 && r.height > 5 && r.y >= 0 && r.y < window.innerHeight)
            .filter(({ r }) => !sc || Math.hypot(r.x + r.width / 2 - sc.x, r.y + r.height / 2 - sc.y) > 40);
          if (!cands.length) return null;
          cands.sort((a, b) => a.r.width * a.r.height - b.r.width * b.r.height);
          const { r } = cands[0];
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, label)
        .catch(() => null),
    { timeout: 6000, interval: 200, step }
  ).catch(() => null);
  if (!opt) return { ok: false, why: `declaration_option_not_found:${label}` };

  const optHit = await safeHitAt(opt.x, opt.y);
  if (optHit.isSend) throw new Error(`「${label}」选项坐标命中「发送」按钮 —— 已中止，绝不点（避免误发微博）`);
  await page.mouse.click(opt.x, opt.y, { label: `选择微博内容声明:${label}` });
  await sleep(250);

  const readBack = await page
    .evaluate((want) => {
      const activeBtn = document.querySelector('div._popContent_1rz8r_130 button._btnActive_hs3mk_23, button._btnActive_hs3mk_23');
      const activeText = activeBtn ? (activeBtn.textContent || '').trim() : '';
      const trigEl =
        document.querySelector('div._statement_1rz8r_111 div._text_1rz8r_117') ||
        [...document.querySelectorAll('.wbpro-form span.woo-pop-ctrl')].find((el) => /内容声明|内容为|内容由AI生成/.test((el.textContent || '').trim()));
      const trigText = trigEl ? (trigEl.textContent || '').trim() : '';
      const matched = activeText === want || (want === '无' ? (trigText === '内容声明' || trigText === '无') : trigText.includes(want));
      return { matched, activeText, trigText };
    }, label)
    .catch(() => ({ matched: false, activeText: '', trigText: '' }));

  log(step, `内容声明=${key}(${label}) 回读：active=${readBack.activeText} trig=${readBack.trigText} ok=${readBack.matched}`);
  return readBack.matched
    ? { ok: true, mode: key, label, actual: readBack.activeText || readBack.trigText }
    : { ok: false, why: 'readback_mismatch', mode: key, label, actual: readBack.activeText || readBack.trigText };
}

/**
 * R17-B 微博图文可见范围（5 枚举全支持，选中类 woo-pop-item-cur + 触发器 div._text_1oo0f_5）。
 */
export async function setWeiboPostVisibility(page, vis, { step = STEP, hitAtFn = null } = {}) {
  const key = String(vis || '').trim().toLowerCase();
  const label = WEIBO_POST_VISIBILITIES[key];
  if (!label) return { ok: false, why: `unknown_visibility:${key}` };

  const allVisLabels = Object.values(WEIBO_POST_VISIBILITIES);
  const safeHitAt = async (x, y) => {
    if (typeof hitAtFn === 'function') return hitAtFn(x, y);
    return page
      .evaluate(({ px, py }) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return { isSend: false };
        const btn = el.closest && el.closest('button');
        return { isSend: !!(btn && (btn.textContent || '').trim() === '发送') };
      }, { px: x, py: y })
      .catch(() => ({ isSend: false }));
  };

  const readTrig = () =>
    page
      .evaluate((knownLabels) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const wrap = document.querySelector('div.woo-pop-wrap._limits_1oo0f_2');
        if (wrap) {
          const txtEl = wrap.querySelector('div._text_1oo0f_5');
          const ctrl = wrap.querySelector('span.woo-pop-ctrl') || txtEl;
          if (isVis(ctrl)) {
            ctrl.scrollIntoView && ctrl.scrollIntoView({ block: 'center' });
            const r = ctrl.getBoundingClientRect();
            const txtR = isVis(txtEl) ? txtEl.getBoundingClientRect() : r;
            return {
              found: true,
              text: txtEl ? ((txtEl.getAttribute('title') || txtEl.textContent || '').trim()) : (ctrl.textContent || '').trim(),
              x: r.x + r.width / 2,
              y: r.y + r.height / 2,
              altX: txtR.x + txtR.width / 2,
              altY: txtR.y + txtR.height / 2,
            };
          }
        }
        // 兜底：在 .wbpro-form 内按 5 项可见范围文案定位触发器（hash 类名改版兜底）
        const form = document.querySelector('.wbpro-form') || document;
        const cands = [...form.querySelectorAll('span.woo-pop-ctrl, div._text_1oo0f_5, [role="button"], div, span')]
          .filter((el) => {
            if (!isVis(el)) return false;
            const t = ((el.getAttribute && el.getAttribute('title')) || el.textContent || '').trim();
            return knownLabels.includes(t);
          })
          .sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
        if (!cands.length) return { found: false };
        const el = cands[0];
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return {
          found: true,
          text: ((el.getAttribute && el.getAttribute('title')) || el.textContent || '').trim(),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          altX: r.x + r.width / 2,
          altY: r.y + r.height / 2,
        };
      }, allVisLabels)
      .catch(() => ({ found: false }));

  // R17B-D4: 在所有「可见」弹层里检索目标项，避免 document.querySelector 命中前面已关闭/隐藏的旧 popover
  const findOpt = () =>
    page
      .evaluate((want) => {
        const clean = (s) => String(s || '').replace(/\s+/g, '');
        const wantClean = clean(want);
        const send = [...document.querySelectorAll('button')].find(
          (b) => (b.textContent || '').trim() === '发送' && b.getBoundingClientRect().width > 0
        );
        const sr = send ? send.getBoundingClientRect() : null;
        const sc = sr ? { x: sr.x + sr.width / 2, y: sr.y + sr.height / 2 } : null;
        const panelSels = 'div.woo-pop-main.woo-pop-down.woo-pop-end, div._pop2_1oo0f_31, div.woo-pop-wrap-main, div.woo-pop-main';
        const panels = [...document.querySelectorAll(panelSels)].filter((p) => {
          const r = p.getBoundingClientRect();
          return r.width > 10 && r.height > 10;
        });
        const roots = panels.length ? panels : [document];
        const hits = [];
        for (const root of roots) {
          for (const el of root.querySelectorAll('div.woo-pop-item-main, [role="button"], li, button, span, div')) {
            const r = el.getBoundingClientRect();
            if (r.width <= 10 || r.height <= 5) continue;
            if (clean(el.textContent) !== wantClean) continue;
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            if (sc && Math.hypot(cx - sc.x, cy - sc.y) <= 40) continue;
            hits.push({ x: cx, y: cy, area: r.width * r.height, cls: String(el.className || '') });
          }
        }
        if (!hits.length) return null;
        // 优先真实项 woo-pop-item-main，其次面积最小者
        hits.sort((a, b) => {
          const pa = /woo-pop-item-main/.test(a.cls) ? 0 : 1;
          const pb = /woo-pop-item-main/.test(b.cls) ? 0 : 1;
          if (pa !== pb) return pa - pb;
          return a.area - b.area;
        });
        return { x: hits[0].x, y: hits[0].y };
      }, label)
      .catch(() => null);

  const t0 = await readTrig();
  if (!t0.found) return { ok: false, why: 'visibility_trigger_not_found' };
  if (t0.text === label) return { ok: true, already: true, visibility: key, label, actual: t0.text };

  // 先收起可能残留的其它弹层（如刚选完的内容声明面板），再点可见范围触发器
  if (!(await findOpt())) {
    const trigHit = await safeHitAt(t0.x, t0.y);
    if (trigHit.isSend) throw new Error('可见范围触发器坐标命中「发送」按钮 —— 已中止');
    await page.mouse.click(t0.x, t0.y, { label: '打开微博可见范围面板' });
  }

  let opt = await waitFor(findOpt, { timeout: 2500, interval: 200, step }).catch(() => null);
  if (!opt) {
    // 第一次点击可能只收起了上一个弹层；重读触发器并再点一次内部文案节点
    await page.keyboard?.press?.('Escape').catch(() => {});
    const tRetry = await readTrig();
    if (tRetry.found) {
      const rx = tRetry.altX ?? tRetry.x;
      const ry = tRetry.altY ?? tRetry.y;
      const hitRetry = await safeHitAt(rx, ry);
      if (hitRetry.isSend) throw new Error('可见范围触发器坐标命中「发送」按钮 —— 已中止');
      await page.evaluate(() => {
        const el = document.querySelector('div.woo-pop-wrap._limits_1oo0f_2 div._text_1oo0f_5, div.woo-pop-wrap._limits_1oo0f_2 span.woo-pop-ctrl');
        if (el && typeof el.click === 'function') el.click();
      }).catch(() => {});
      opt = await waitFor(findOpt, { timeout: 3500, interval: 200, step }).catch(() => null);
    }
  }
  if (!opt) return { ok: false, why: `visibility_option_not_found:${label}` };

  const optHit = await safeHitAt(opt.x, opt.y);
  if (optHit.isSend) throw new Error(`可见范围「${label}」坐标命中「发送」按钮 —— 已中止`);
  await page.mouse.click(opt.x, opt.y, { label: `选择微博可见范围:${label}` });
  await sleep(250);

  const readBack = await page
    .evaluate((want) => {
      const cur = [...document.querySelectorAll('div.woo-pop-item-main.woo-pop-item-cur')].find(
        (el) => el.getBoundingClientRect().width > 0
      ) || document.querySelector('div.woo-pop-item-main.woo-pop-item-cur');
      const curText = cur ? (cur.textContent || '').trim() : '';
      const txtEl = document.querySelector('div.woo-pop-wrap._limits_1oo0f_2 div._text_1oo0f_5');
      const trigText = txtEl ? ((txtEl.getAttribute('title') || txtEl.textContent || '').trim()) : '';
      return { matched: curText === want || trigText === want, curText, trigText };
    }, label)
    .catch(() => ({ matched: false, curText: '', trigText: '' }));

  log(step, `可见范围=${key}(${label}) 回读：cur=${readBack.curText} trig=${readBack.trigText} ok=${readBack.matched}`);
  return readBack.matched
    ? { ok: true, visibility: key, label, actual: readBack.curText || readBack.trigText }
    : { ok: false, why: 'visibility_readback_mismatch', visibility: key, label, actual: readBack.curText || readBack.trigText };
}

/**
 * Wave 5B — 微博图文话题（TEXTAREA._input_1rz8r_8 内联输入 #<topic> 触发 _title_tmqhb_18 / _item_tmqhb_19 联想）。
 * 严格 skip-unset：未传入或空数组直接跳过零点击。
 */
export async function setWeiboPostTopics(page, topics, { step = STEP } = {}) {
  const list = (Array.isArray(topics) ? topics : [])
    .map((t) => String(t || '').trim().replace(/^#+|#+$/g, ''))
    .filter(Boolean);
  if (!list.length) return { ok: true, skipped: true, applied: [], missing: [] };

  const readVal = () =>
    page
      .evaluate(() => {
        const ta = document.querySelector('textarea._input_1rz8r_8, textarea');
        return ta ? String(ta.value || '') : '';
      })
      .catch(() => '');

  const applied = [];
  const missing = [];
  for (const topic of list) {
    const cur = await readVal();
    if (cur.includes(`#${topic}#`)) {
      applied.push(topic);
      continue;
    }
    const taLoc = await page
      .evaluate(() => {
        const ta = document.querySelector('textarea._input_1rz8r_8, textarea');
        if (!ta) return null;
        ta.scrollIntoView && ta.scrollIntoView({ block: 'center' });
        const r = ta.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
      })
      .catch(() => null);
    if (!taLoc) {
      missing.push(topic);
      continue;
    }
    await clickVerified(page, {
      locate: async () => taLoc,
      want: {},
      center: true,
      settleMs: 80,
      label: `聚焦微博正文框添加话题:${topic}`,
      log: (_t, m) => log(step, m),
    });
    const sep = cur && !/\s$/.test(cur) ? ' ' : '';
    const token = `${sep}#${topic}`;
    if (typeof page.keyboard?.insertText === 'function') await page.keyboard.insertText(token);
    else if (typeof page.keyboard?.type === 'function') await page.keyboard.type(token);

    const opt = await waitFor(
      async () =>
        page
          .evaluate((want) => {
            const norm = (s) => String(s || '').replace(/^#+|#+$/g, '').replace(/\s+/g, '').toLowerCase();
            const wantN = norm(want);
            const items = [...document.querySelectorAll('div._item_tmqhb_19, li._item_tmqhb_19, [class*="_item_tmqhb_"]')].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 10 && r.height > 8;
            });
            const hit =
              items.find((el) => norm(el.textContent) === wantN) ||
              items.find((el) => norm(el.textContent).includes(wantN));
            if (!hit) return null;
            const r = hit.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: String(hit.textContent || '').trim() };
          }, topic)
          .catch(() => null),
      { timeout: 2000, interval: 150, step }
    ).catch(() => null);

    if (opt) {
      await clickVerified(page, {
        locate: async () => opt,
        want: {},
        center: true,
        settleMs: 120,
        label: `选择微博话题联想:${topic}`,
        log: (_t, m) => log(step, m),
      });
    } else {
      if (typeof page.keyboard?.insertText === 'function') await page.keyboard.insertText('#');
      else if (typeof page.keyboard?.type === 'function') await page.keyboard.type('#');
    }
    await sleep(150);
    const after = await readVal();
    if (after.includes(`#${topic}#`) || after.toLowerCase().includes(`#${topic.toLowerCase()}#`)) {
      applied.push(topic);
    } else {
      // Ensure closing # if suggestion click didn't insert one
      if (after.includes(`#${topic}`) && !after.includes(`#${topic}#`)) {
        if (typeof page.keyboard?.insertText === 'function') await page.keyboard.insertText('#');
        await sleep(100);
      }
      const after2 = await readVal();
      if (after2.includes(`#${topic}#`) || after2.toLowerCase().includes(`#${topic.toLowerCase()}#`)) applied.push(topic);
      else missing.push(topic);
    }
  }
  log(step, `微博话题 applied=${JSON.stringify(applied)} missing=${JSON.stringify(missing)}`);
  return { ok: missing.length === 0, applied, missing, why: missing.length ? `topics_readback_mismatch:${missing.join(',')}` : '' };
}

async function openWeiboMoreMenuItem(page, itemLabel, { step = STEP } = {}) {
  const findMore = () =>
    page
      .evaluate(() => {
        const form = document.querySelector('.wbpro-form') || document;
        const cands = [...form.querySelectorAll('span.woo-pop-ctrl, button, div, span, a')].filter((el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return t === '更多' && r.width > 8 && r.height > 8 && r.width < 160;
        });
        if (!cands.length) return null;
        cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        const r = cands[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);

  const moreBtn = await findMore();
  if (!moreBtn) return { ok: false, why: 'more_menu_trigger_not_found' };
  await clickVerified(page, {
    locate: async () => moreBtn,
    want: {},
    center: true,
    settleMs: 180,
    label: '打开微博更多菜单',
    log: (_t, m) => log(step, m),
  });

  const item = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const send = [...document.querySelectorAll('button')].find(
            (b) => (b.textContent || '').trim() === '发送' && b.getBoundingClientRect().width > 0
          );
          const sr = send ? send.getBoundingClientRect() : null;
          const sc = sr ? { x: sr.x + sr.width / 2, y: sr.y + sr.height / 2 } : null;
          const items = [...document.querySelectorAll('.woo-pop-item-main, [role="menuitem"], div, li, span')].filter((el) => {
            const r = el.getBoundingClientRect();
            return (el.textContent || '').trim() === want && r.width > 10 && r.height > 8;
          });
          const safe = items.filter((el) => {
            const r = el.getBoundingClientRect();
            return !sc || Math.hypot(r.x + r.width / 2 - sc.x, r.y + r.height / 2 - sc.y) > 40;
          });
          if (!safe.length) return null;
          safe.sort((a, b) => {
            const pa = /woo-pop-item-main/.test(String(a.className || '')) ? 0 : 1;
            const pb = /woo-pop-item-main/.test(String(b.className || '')) ? 0 : 1;
            if (pa !== pb) return pa - pb;
            return a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height;
          });
          const r = safe[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }, itemLabel)
        .catch(() => null),
    { timeout: 3500, interval: 200, step }
  ).catch(() => null);
  if (!item) return { ok: false, why: `more_menu_item_not_found:${itemLabel}` };

  await clickVerified(page, {
    locate: async () => item,
    want: {},
    center: true,
    settleMs: 250,
    label: `点击更多菜单:${itemLabel}`,
    log: (_t, m) => log(step, m),
  });
  return { ok: true };
}

/**
 * Wave 5B — 微博图文地点（更多 → woo-pop-item-main「地点」→ woo-pop-main → 搜索添加相关地点）。
 * 严格 skip-unset；未命中如实返回 location_not_found 并干净关闭弹层。
 */
export async function setWeiboPostLocation(page, location, { step = STEP } = {}) {
  const kw = String(location || '').trim();
  if (!kw) return { ok: true, skipped: true };

  const opened = await openWeiboMoreMenuItem(page, '地点', { step });
  if (!opened.ok) return { ok: false, why: opened.why, keyword: kw };

  const searchInp = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const pops = [...document.querySelectorAll('div.woo-pop-main.woo-pop-down.woo-pop-start, div.woo-pop-main')].filter((p) => {
            const r = p.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          for (const pop of pops) {
            const inp =
              pop.querySelector('input.woo-input-main[placeholder="搜索添加相关地点，获得更多曝光"]') ||
              pop.querySelector('input[placeholder*="搜索添加相关地点"]');
            if (!inp) continue;
            const r = inp.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          }
          const inp =
            document.querySelector('input.woo-input-main[placeholder="搜索添加相关地点，获得更多曝光"]') ||
            document.querySelector('input[placeholder*="搜索添加相关地点"]');
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        })
        .catch(() => null),
    { timeout: 4000, interval: 200, step }
  ).catch(() => null);

  if (!searchInp) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, why: 'location_panel_not_opened', keyword: kw };
  }

  await clickVerified(page, {
    locate: async () => searchInp,
    want: {},
    center: true,
    settleMs: 100,
    label: '聚焦微博地点搜索框',
    log: (_t, m) => log(step, m),
  });
  if (typeof page.fill === 'function') {
    await page.fill('input.woo-input-main[placeholder="搜索添加相关地点，获得更多曝光"]', kw).catch(async () => {
      await page.keyboard?.insertText?.(kw);
    });
  } else {
    await page.keyboard?.insertText?.(kw);
  }
  await sleep(300);

  const matchOpt = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const pops = [...document.querySelectorAll('div.woo-pop-main.woo-pop-down.woo-pop-start, div.woo-pop-main')].filter((p) => {
            const r = p.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && Boolean(p.querySelector('input[placeholder*="搜索添加相关地点"]'));
          });
          const pop = pops[0];
          if (!pop) return null;
          const send = [...document.querySelectorAll('button')].find(
            (b) => (b.textContent || '').trim() === '发送' && b.getBoundingClientRect().width > 0
          );
          const sr = send ? send.getBoundingClientRect() : null;
          const sc = sr ? { x: sr.x + sr.width / 2, y: sr.y + sr.height / 2 } : null;
          const cands = [...pop.querySelectorAll('.woo-pop-item-main, li, div[role="option"], [class*="item"]')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            if (!t || r.width < 20 || r.height < 14) return false;
            if (/^取消$|^完成$|^搜索添加相关地点/.test(t)) return false;
            if (sc && Math.hypot(r.x + r.width / 2 - sc.x, r.y + r.height / 2 - sc.y) <= 40) return false;
            return t.includes(want);
          });
          if (!cands.length) return null;
          cands.sort((a, b) => {
            const ea = (a.textContent || '').trim() === want ? 0 : 1;
            const eb = (b.textContent || '').trim() === want ? 0 : 1;
            if (ea !== eb) return ea - eb;
            return a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height;
          });
          const r = cands[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: (cands[0].textContent || '').trim() };
        }, kw)
        .catch(() => null),
    { timeout: 3000, interval: 200, step }
  ).catch(() => null);

  if (!matchOpt) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, why: 'location_not_found', keyword: kw };
  }

  await clickVerified(page, {
    locate: async () => matchOpt,
    want: {},
    center: true,
    settleMs: 180,
    label: `选择微博地点:${matchOpt.text}`,
    log: (_t, m) => log(step, m),
  });
  return { ok: true, actual: matchOpt.text, keyword: kw };
}

/**
 * Wave 5B (Wave 4P-5 B2 闭环) — 微博超话：
 *   更多 → woo-pop-item-main「超话」→ 全 document.body 扫 .woo-modal-wrap (z-index 9999，非 .woo-pop-main！)
 *   → 搜索超话 input.woo-input-main[placeholder="搜索超话"] → 勾 woo-checkbox-input → 点「完成」（绝不点「发送」）。
 *   未命中/异常 → 点「取消」或 Escape 关窗并如实返回 super_topic_not_found。
 */
export async function setWeiboPostSuperTopic(page, superTopic, { step = STEP, modalTimeoutMs = 5000 } = {}) {
  const kw = String(superTopic || '').trim();
  if (!kw) return { ok: true, skipped: true };

  const opened = await openWeiboMoreMenuItem(page, '超话', { step });
  if (!opened.ok) return { ok: false, why: opened.why, keyword: kw };

  const closeModal = async () => {
    const cancelBtn = await page
      .evaluate(() => {
        const modal = [...document.querySelectorAll('.woo-modal-wrap')].find((m) => m.getBoundingClientRect().width > 100);
        if (!modal) return null;
        const b = [...modal.querySelectorAll('button, span, div')].find(
          (el) => (el.textContent || '').trim() === '取消' && el.getBoundingClientRect().width > 10
        );
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (cancelBtn) {
      await clickVerified(page, {
        locate: async () => cancelBtn,
        want: {},
        center: true,
        settleMs: 120,
        label: '取消关闭微博超话弹窗',
        log: (_t, m) => log(step, m),
      }).catch(() => {});
    } else {
      await page.keyboard?.press?.('Escape').catch(() => {});
    }
  };

  const searchInp = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const modals = [...document.querySelectorAll('.woo-modal-wrap')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 100;
          });
          for (const m of modals) {
            const inp =
              m.querySelector('input.woo-input-main[placeholder="搜索超话"]') ||
              m.querySelector('input[placeholder*="搜索超话"]');
            if (!inp) continue;
            const r = inp.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          }
          return null;
        })
        .catch(() => null),
    { timeout: modalTimeoutMs, interval: 250, step }
  ).catch(() => null);

  if (!searchInp) {
    await closeModal();
    return { ok: false, why: 'super_topic_modal_not_opened', keyword: kw };
  }

  await clickVerified(page, {
    locate: async () => searchInp,
    want: {},
    center: true,
    settleMs: 100,
    label: '聚焦微博超话搜索框',
    log: (_t, m) => log(step, m),
  });
  if (typeof page.fill === 'function') {
    await page.fill('.woo-modal-wrap input.woo-input-main[placeholder="搜索超话"]', kw).catch(async () => {
      await page.keyboard?.insertText?.(kw);
    });
  } else {
    await page.keyboard?.insertText?.(kw);
  }
  await sleep(300);

  const matchRow = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const modal = [...document.querySelectorAll('.woo-modal-wrap')].find((m) => m.getBoundingClientRect().width > 100);
          if (!modal) return null;
          const norm = (s) => String(s || '').replace(/\s+/g, '').replace(/超话$/i, '').toLowerCase();
          const wantN = norm(want);
          const checks = [...modal.querySelectorAll('input.woo-checkbox-input, .woo-checkbox-input, label')];
          const hits = [];
          for (const ch of checks) {
            const card = ch.closest('label, li, [class*="card"], [class*="item"], div') || ch;
            const cardText = String(card.textContent || '').replace(/\s+/g, ' ').trim();
            if (!cardText) continue;
            const cardN = norm(cardText.split(/\s+/)[0] || cardText);
            if (cardN === wantN || cardText.toLowerCase().includes(want.toLowerCase())) {
              const target = ch.getBoundingClientRect().width > 0 ? ch : card;
              const r = target.getBoundingClientRect();
              if (r.width > 0 && r.height > 0) {
                hits.push({
                  x: r.x + r.width / 2,
                  y: r.y + r.height / 2,
                  w: Math.max(r.width, 16),
                  h: Math.max(r.height, 16),
                  exact: cardN === wantN ? 0 : 1,
                  text: cardText.slice(0, 60),
                });
              }
            }
          }
          if (!hits.length) return null;
          hits.sort((a, b) => a.exact - b.exact);
          return hits[0];
        }, kw)
        .catch(() => null),
    { timeout: 3000, interval: 200, step }
  ).catch(() => null);

  if (!matchRow) {
    await closeModal();
    return { ok: false, why: 'super_topic_not_found', keyword: kw };
  }

  await clickVerified(page, {
    locate: async () => matchRow,
    want: {},
    center: true,
    settleMs: 180,
    label: `勾选微博超话:${kw}`,
    log: (_t, m) => log(step, m),
  });

  // 必须点弹窗内「完成」，绝不点「发送」！
  const doneBtn = await page
    .evaluate(() => {
      const modal = [...document.querySelectorAll('.woo-modal-wrap')].find((m) => m.getBoundingClientRect().width > 100);
      if (!modal) return null;
      const b = [...modal.querySelectorAll('button')].find(
        (el) => (el.textContent || '').trim() === '完成' && el.getBoundingClientRect().width > 10
      );
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);

  if (!doneBtn) {
    await closeModal();
    return { ok: false, why: 'super_topic_done_button_not_found', keyword: kw };
  }

  await clickVerified(page, {
    locate: async () => doneBtn,
    want: { texts: ['完成'] },
    center: true,
    settleMs: 200,
    label: '确认微博超话选择（点完成，绝不点发送）',
    log: (_t, m) => log(step, m),
  });
  return { ok: true, actual: matchRow.text, keyword: kw };
}

if (!globalThis.__OP_NO_AUTORUN) runDriver(async () => {
  // 自动化闸门：平台脚本开头必须调，防止「不小心」给 manual 平台跑自动化
  assertAutoAllowed('weibo');

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.media && job.assets?.media_dir) args.media = job.assets.media_dir;
    if (!args.count && Array.isArray(job.assets?.images)) args.count = String(job.assets.images.length);
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (args.contentDeclaration === undefined && job.fields?.content_declaration !== undefined) {
      args.contentDeclaration = job.fields.content_declaration;
    }
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) {
      args.aiGenerated = job.fields.ai_generated;
    }
    if (args.visibility === undefined && job.fields?.visibility !== undefined) {
      args.visibility = job.fields.visibility;
    }
    if (args.topics === undefined && job.fields?.topics !== undefined) {
      args.topics = job.fields.topics;
    }
    if (args.location === undefined && job.fields?.location !== undefined) {
      args.location = job.fields.location;
    }
    if (args.superTopic === undefined && job.fields?.super_topic !== undefined) {
      args.superTopic = job.fields.super_topic;
    }
    if (args.autoPublish === undefined && args['auto-publish'] === undefined) {
      args.autoPublish = job.allowed_endpoint === 'auto_publish';
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  // ── 防重复发布闸门（在开浏览器/上传之前）─────────────────────────────
  // 微博重复填单会把真实发布页搞脏，公众号重复上传会占素材库配额。
  // source / contentKey 必填 —— 缺了就没法算指纹，防重复就是假的。
  const source = requireArg(args, 'source', '源 id（content 工作区固定传 content）');
  // contentKey / content-key 两种写法都认（JSON 注参用驼峰，CLI 用连字符）
  const contentKey = args.contentKey || args['content-key'];
  if (!contentKey) {
    throw new Error(
      '[args] 缺少必填参数 contentKey（期目录名#业务线，如 2026-10-21_AI热点速递卡片#image）'
    );
  }
  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'weibo',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // 「是不是已交割」由**台账**说了算，不是 DOM：
  //   台账 status = filled/published → 人正要点的交割稿，**绝不能碰** → 硬拦
  //   台账 status = pending          → 上次失败留下的残留，重载即清 → 警告后放行
  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'weibo', source);
  if (pending && !args.allowRepeat) {
    throw new Error(
      `[交割护栏] 这条内容在微博**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) {
    warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);
  }

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const mediaDir = abs(requireArg(args, 'media', '图集目录'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '正文文件'));
  const title = args.title ? String(args.title) : '';
  const count = parseInt(args.count || '6', 10);
  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动发送（2026-11-14 用户决定；仅 picture 线传这个参数时生效）──────
  //   微博**没有**定时发布功能 → 这条例在夜里那班跑完就直接发出去。
  //   ⚠ operation 红线 1 的**唯一例外**：仅 picture 源、仅本参数开启时生效。
  const autoPublish = commitEnabled(args);

  if (!fs.existsSync(bodyFile)) throw new Error(`正文文件不存在: ${bodyFile}`);
  if (!fs.existsSync(mediaDir)) throw new Error(`图集目录不存在: ${mediaDir}`);

  // ⚠️ 坑位⑩：markdown 井号要转成纯文本（微博没有 markdown）。
  //   上游稿件首行是 `# 站名：是什么网站` → 不转的话读者会看到字面的井号。
  //   toPlainContent 只动「井号 + 空白」形式的标题标记，话题标签行（`#话题`）不动。
  const body = toPlainContent(fs.readFileSync(bodyFile, 'utf-8').trim());
  const text = title ? `${title}\n${body}` : body;
  materialGuard(text, { step: STEP });

  const dirEntries = fs.readdirSync(mediaDir);
  const byIdx = new Map();
  // R11-D11：weibo.post 收 gif（R10 实测写作框收 .gif 且保动画，schema formats 已增补）——
  // 物料扫描同步认 gif，否则「schema 放开、驱动报缺料」自相矛盾。
  for (const f of dirEntries) {
    const m = f.match(/^img-(\d+)\.(png|jpe?g|webp|gif)$/i);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    if (!byIdx.has(idx)) byIdx.set(idx, path.join(mediaDir, f));
  }
  const imgs = [];
  const missing = [];
  for (let i = 1; i <= count; i++) {
    const hit = byIdx.get(i);
    if (hit && fs.existsSync(hit)) imgs.push(hit);
    else missing.push(path.join(mediaDir, `img-${String(i).padStart(2, '0')}.(png|jpg|jpeg|webp|gif)`));
  }
  if (missing.length) {
    throw new Error(
      `图片缺失（按 img-01.(png|jpg|jpeg|webp|gif) 起连续命名约定）：\n  ${missing.join('\n  ')}\n` +
        `  若上游用的是 card_00-cover.png 这类命名，先跑 platformize 步归一化到 upload-kit/media。`
    );
  }
  log(STEP, `物料就绪：${count} 张图 + 正文 ${text.length} 字`);

  // ── 2. 打开空间与页面 ─────────────────────────────────────────────────
  // ⚠️ 坑位⑪：**一期一个空间**（op-weibo-<投递单id>）。
  //   固定名会在第二天撞「handOff 之后不可接管」的硬停止。
  let spaceName =
    args.space || spaceNameFor(cfg.spacePrefix(), 'weibo', args.contentKey || args.delivery);
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（后续轮次用 taskSpace(${task.spaceId}) 恢复）`);

  // 坑位③：关掉遗留微博页，避免草稿恢复机制把旧文复活混进新填单
  await closeStalePages(task, 'weibo\\.com', STEP);

  const page = await getPage(task, 'p1');

  // ── 3. 打开微博首页 ───────────────────────────────────────────────────
  await page.goto('https://weibo.com/', { timeout: 45000 });
  // ⚡ 条件等待：等「图片」工具按钮出现就继续（比盲等 2.5~6 秒快，也更稳）
  await waitFor(
    async () => {
      const btn = await page.evaluate(() => {
        const cands = [...document.querySelectorAll('button,div,span,a,i,label')].filter((el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return t === '图片' && r.width > 5 && r.width < 200;
        });
        if (!cands.length) return null;
        cands.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const r = cands[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: cands[0].tagName };
      });
      return btn || null;
    },
    { timeout: 20000, interval: 500, step: STEP }
  );

  const url = await page.url();
  if (/passport\.weibo|signin|newlogin/i.test(url)) {
    throw new Error(`微博未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }
  log(STEP, `微博首页已开：${url}`);

  // ── 4. 发布基线快照（2026-11-14 加固）───────────────────────────────
  //   为什么加：真发实测**一次运行发出了两条**。离线没能复现出唯一根因，
  //   所以不再依赖「每次都点对」，改成**结构上不可能发两条**：
  //   所有「到底发出去没有」的判据都必须**相对基线**成立，
  //   而基线必须在**任何一次点击之前**采集 → 位置就在 §5 之前。
  const baseline = await page.evaluate(() => {
    const ta = document.querySelector('textarea');
    const mids = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      const m = (a.getAttribute('href') || '').match(/\/\d{6,}\/([A-Za-z0-9]{9,})/);
      if (m) mids.add(m[1]);
    }
    return { taLen: ta ? (ta.value || '').length : 0, mids: [...mids] };
  });
  log(STEP, `发布基线已采（正文 ${baseline.taLen} 字 / 页面已有 mid ${baseline.mids.length} 条）`);

  // ── 4.1 三路判据：这一轮到底发出去没有 ──────────────────────────────
  //   ⚠ 昨晚只用「页面上出现成功提示」当判据 → 微博**确实发了**，脚本却读到
  //      published:false → 编排层判失败 → 自动重试 → **再发一条**（账号风险）。
  //      这是重复发布的**放大机制**，必须先堵死。
  //   现在改成三路任一命中即算「已发布」：
  //     ① 编辑器被清空（微博发完会清空正文框）
  //     ② 信息流里出现基线里没有的新 mid
  //     ③ 页面出现发布成功提示
  //   判据方向刻意保守：宁可误判「已发布」（不再点任何东西），不可漏判（→ 触发重发）。
  const readPublishState = async () =>
    await page.evaluate((base) => {
      const ta = document.querySelector('textarea');
      const taLen = ta ? (ta.value || '').length : 0;
      const mids = new Set();
      for (const a of document.querySelectorAll('a[href]')) {
        const m = (a.getAttribute('href') || '').match(/\/\d{6,}\/([A-Za-z0-9]{9,})/);
        if (m) mids.add(m[1]);
      }
      let midAdded = false;
      for (const m of mids) {
        if (!base.mids.includes(m)) { midAdded = true; break; }
      }
      const bodyText = (document.body.innerText || '').slice(0, 4000);
      const toast = /发布成功|发送成功|发表成功|发布完成/.test(bodyText);
      return { taLen, taCleared: taLen === 0 && base.taLen > 0, midAdded, toast };
    }, baseline);

  // ── 4.1b 同内容检测（防「人机同时发」→ 账号上出现两条相同内容）─────────
  //   ⚠ 2026-11-14 真发实测的**真实根因**：用户先手动发了一条，脚本又发一条
  //      → 账号上出现两条相同内容（用户明确说明：其中一条是他自己发的）。
  //      之前的护栏只防「脚本自己点两次」，**防不住人机同时发** → 这里补上。
  //   判据：页面上已存在**本次正文片段**的文本 → 判定「已经发过了」→ 跳过发送。
  //   ⚠ 为什么不会把编辑器里的草稿误判成「已发布」：
  //      textarea 的 value **不计入** innerText（只渲染 value 的 placeholder），
  //      而微博正文框就是 textarea → 草稿不进 innerText。
  //   ⚠ 判据方向刻意保守：宁可漏发（台账记待核对，人会看到），不可多发。
  const contentFragment = (() => {
    const lines = String(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return '';
    // 首行是标题（title 单独拼在最前）→ 排除；取其余**最长的一行**的前 12 字，独特性高
    const longest = lines.slice(1).sort((a, b) => b.length - a.length)[0] || lines[0];
    return longest.replace(/\s+/g, ' ').slice(0, 12);
  })();
  const detectSameContent = async () =>
    contentFragment
      ? await page.evaluate((frag) => {
          const t = (document.body.innerText || '').replace(/\s+/g, ' ');
          const i = t.indexOf(frag);
          return { hit: i >= 0, at: i };
        }, contentFragment)
      : { hit: false, at: -1 };

  // ── 4.2 点之前先看这个坐标上**到底是什么元素** ─────────────────────
  //   误点「发送」= 直接把微博发出去（昨晚两条就是这么来的）。
  //   elementFromPoint 返回该坐标**最顶层**的真实元素，比猜坐标可靠得多。
  const hitAt = async (x, y) =>
    await page.evaluate(
      ({ px, py }) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return { tag: '', text: '', isSend: false };
        const btn = el.closest('button');
        const bText = btn ? (btn.textContent || '').trim() : '';
        return {
          tag: el.tagName,
          text: (el.textContent || '').trim().slice(0, 24),
          isSend: bText === '发送',
          btnText: bText.slice(0, 24),
        };
      },
      { px: x, py: y }
    );

  // ── 4.3 交割护栏 ─────────────────────────────────────────────────────
  // 台账已判过「有没有待人点的交割稿」，这里 DOM 里再有文字只可能是上次失败的残留 → 警告后放行
  await fillGuard(page, { threshold: 10, force, soft: true });

  // ── 5. 点「图片」按钮 → 拦截 filechooser 传多图 ──────────────────────
  // 坑位①：同名元素有 5 个，必须按面积取最小
  // ⚠️ 传完图后按钮文案可能变（「添加图片」「继续添加」）——补传时还要用得着它，
  //    所以候选文案一起认，定位逻辑抽成函数复用。
  const findImageBtn = () =>
    page.evaluate(() => {
      const WANT = ['图片', '添加图片', '继续添加', '添加更多'];
      const cands = [...document.querySelectorAll('button,div,span,a,i,label')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return WANT.includes(t) && r.width > 5 && r.width < 200;
      });
      if (!cands.length) return null;
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const r = cands[0].getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        tag: cands[0].tagName,
        text: (cands[0].textContent || '').trim(),
      };
    });

  const btn = await findImageBtn();
  if (!btn) throw new Error('未找到「图片」工具按钮（页面改版？）');
  log(STEP, `「图片」按钮: ${JSON.stringify(btn)}`);

  // 坑位②：先等 filechooser，再点按钮
  // ⚠️ 点之前要等 composer 的输入区就绪 —— 上传区没初始化完就点，
  //    会出现「只进去 1 张」的情况（2026-10-20 实测）。
  await waitFor(
    async () => {
      const ok = await page.evaluate(() => {
        const ta = document.querySelector('textarea');
        if (!ta) return false;
        const r = ta.getBoundingClientRect();
        return r.width > 100 && r.height > 20;
      });
      return ok ? true : null;
    },
    { timeout: 10000, interval: 250, step: STEP }
  );
  await humanDelay(200, 500, STEP);
  // ⚠️ 2026-10-22 改造：用 pickFileWithRetry（最多 3 次，每次**重新定位**入口）。
  //   content 工作区实测：坐标与成功那轮完全一致，filechooser 就是不弹（15s 超时）→ 整条线中止。
  const chooser = await pickFileWithRetry(page, findImageBtn, {
    attempts: 3,
    timeout: 15000,
    step: STEP,
  });
  await chooser.setFiles(imgs.map(slash));
  log(STEP, `已通过 filechooser 提交 ${count} 张图，等待九宫格渲染…`);

  // ── 6. 等九宫格缩略图落表单 ───────────────────────────────────────────
  // ⚠️ 2026-10-20 实测修正（判据连着改了三次才对）：
  //   v1「页面上小尺寸缩略图数」→ 太松，微博首页几十个图标都算进去，
  //      「6 张只进 1 张」也判成成功。
  //   v2「同行 80~120px 方图取最大组」→ 微博九宫格是**多行**排布
  //      （实测第一行 3 张 y=426、第二行 3 张 y=532），只取一行 → 误报 3 张。
  //   v3「98×98 且 src 含 bmiddle」→ 有效，但**统计范围是全页**，
  //      首页里别的 98×98 方图也可能混进来 → 仍然是假成功的口子。
  //   v4（现在）→ **限定在 composer（.wbpro-form）内**数；找不到 composer
  //      容器才退回全页范围并在日志里标明。宁可漏判（报错让人看）不可假成功。
  //      —— 2026-10-20 用户实查：整轮只传了 1 张图却报成功，根因就是判据太松。
  const countGrid = () =>
    page
      .evaluate(() => {
        const cands = [...document.querySelectorAll('img')].filter((x) => {
          const src = x.currentSrc || x.src || '';
          if (!src.includes('bmiddle')) return false;
          const r = x.getBoundingClientRect();
          return r.width >= 90 && r.width <= 106 && r.height >= 90 && r.height <= 106;
        });
        const form = document.querySelector('.wbpro-form');
        const inForm = form ? cands.filter((x) => form.contains(x)) : [];
        const ys = [...new Set(inForm.map((x) => Math.round(x.getBoundingClientRect().y)))];
        return {
          page: cands.length,
          scoped: inForm.length,
          used: inForm.length > 0 ? inForm.length : cands.length,
          scope: inForm.length > 0 ? 'composer' : 'page',
          rows: ys.length,
        };
      })
      .catch(() => null);

  /**
   * 补传：批量只进去一部分时，**逐张**补。
   * ⚠️ 每补一张都要看到计数真的 +1 才算成功 —— 如果「图片」入口是
   *    *替换*而不是*追加*，计数会不涨甚至倒退，这时立刻停手报错，
   *    绝不把一个残缺的九宫格交割给用户。
   */
  const topUpImages = async () => {
    for (let guard = 0; guard < count + 2; guard++) {
      const st = await countGrid();
      if (!st) break;
      if (st.used >= count) return st;
      const next = Math.min(st.used, count - 1); // 要补的那张（0 基）
      // ⚠️ 补传入口是九宫格里的「+」空位（坑位⑧），不是工具栏「图片」按钮。
      //   入口定位 + 点击交给 pickFileWithRetry（重试时**重新定位**，坐标会随重排失效）。
      const ch2 = await pickFileWithRetry(page, findImageBtn, {
        attempts: 3,
        timeout: 15000,
        step: STEP,
      });
      await ch2.setFiles([slash(imgs[next])]);
      const grew = await waitFor(
        async () => {
          const s2 = await countGrid();
          return s2 && s2.used > st.used ? s2 : null;
        },
        { timeout: 15000, interval: 500, step: STEP }
      ).catch(() => null);
      if (!grew) {
        throw new Error(
          `补传第 ${next + 1} 张后计数没涨（仍是 ${st.used}/${count}）——` +
            `补传入口可能是替换而非追加。已停手，请人工核对页面。`
        );
      }
      log(STEP, `补传第 ${next + 1} 张成功 → ${grew.used}/${count}（判定范围=${grew.scope}）`);
    }
    return await countGrid();
  };

  let grid = null;
  try {
    grid = await waitFor(
      async () => {
        const st = await countGrid();
        if (!st) return null;
        log(STEP, `九宫格计数：composer=${st.scoped} 全页=${st.page}（按 ${st.scope} 判定）`);
        return st.used >= count ? st : null;
      },
      { timeout: 45000, interval: 1500, step: STEP }
    );
  } catch (e) {
    log(STEP, `九宫格没在等待窗口内上齐：${e.message} → 开始逐张补传`);
    grid = await topUpImages();
  }
  // 图没上全：记进核验清单（images 给了没填上）→ 页面照样交人，由人补图或点发送；
  // 以前这里直接抛错 → 整槽 failed + 锁槽，人还得先 release。
  const gridShort = !grid || grid.used < count ? (grid ? grid.used : 0) : null;
  if (gridShort !== null) {
    warn(
      STEP,
      `九宫格没上全：只认出 ${gridShort}/${count} 张（判据=98×98 且 src 含 bmiddle，范围=${grid ? grid.scope : '?'}）。请人工核对页面。`
    );
  }
  log(STEP, `九宫格已渲染 ✓ ${JSON.stringify(grid)}`);
  // 图已经进了编辑器：从这一刻起页面是有内容的
  markSideEffect('draft');
  await shot(page, `weibo-${Date.now()}-grid`);

  // ── 7. 填正文（微博无独立标题框，标题并入首行）────────────────────────
  const taSelector =
    (await page.evaluate(() => !!document.querySelector('textarea[placeholder*="新鲜事"]')))
      ? 'loc=css:textarea[placeholder*="新鲜事"]'
      : 'loc=css:textarea';
  await page.click(taSelector, { label: '聚焦微博正文框' });
  await humanDelay(200, 500, STEP);
  await page.fill(taSelector, text);
  // ⚡ 条件等待：正文真正落进 textarea 就继续（比盲等 0.9~2 秒快）
  await waitFor(
    async () => {
      const n = await page.evaluate(() => {
        const t = document.querySelector('textarea');
        return t ? (t.value || '').length : 0;
      });
      return n >= text.length * 0.9 ? n : null;
    },
    { timeout: 8000, interval: 200, step: STEP }
  );

  const filledLen = await page.evaluate(() => {
    const t = document.querySelector('textarea');
    return t ? (t.value || '').length : 0;
  });
  log(STEP, `正文已填 ${filledLen} 字`);
  await shot(page, `weibo-${Date.now()}-body`);

  // ── 8. 内容声明（R17-B 5/5 全枚举，严格 skip-unset）──────────────────────
  const declMode =
    args.contentDeclaration !== undefined
      ? String(args.contentDeclaration).trim().toLowerCase()
      : args.aiGenerated !== undefined
        ? (args.aiGenerated ? 'ai' : 'none')
        : args.noDeclare
          ? 'none'
          : (cfg.declareAi() ? 'ai' : '');
  let declResult = null;
  if (!declMode) {
    log(STEP, '未指定 content_declaration（且无 implicit declare_ai）→ 跳过内容声明');
    fieldsReport.skippedUnset('content_declaration', 'unset');
  } else {
    await page.evaluate(() => {
      const t = document.querySelector('textarea');
      if (t) t.scrollIntoView({ block: 'center' });
    });
    await humanDelay(200, 450, STEP);
    declResult = await setWeiboPostDeclaration(page, declMode, { step: STEP, hitAtFn: hitAt });
    if (!declResult.ok) {
      warn(STEP, `内容声明=${declMode} 未确认（${declResult.why || 'unknown'}），请人工核对`);
    }
  }

  // ── 8.5 可见范围（R17-B 5/5 全枚举，严格 skip-unset）────────────────────
  const visMode = args.visibility !== undefined ? String(args.visibility).trim().toLowerCase() : '';
  let visResult = null;
  if (!visMode) {
    fieldsReport.skippedUnset('visibility', 'unset');
  } else {
    visResult = await setWeiboPostVisibility(page, visMode, { step: STEP, hitAtFn: hitAt });
    if (!visResult.ok) {
      warn(STEP, `可见范围=${visMode} 未确认（${visResult.why || 'unknown'}），请人工核对`);
    }
  }

  // ── 8.6 话题 / 地点 / 超话（Wave 5B，严格 skip-unset）──────────────────
  const topicsWanted = Array.isArray(args.topics) ? args.topics.filter(Boolean) : [];
  let topicsResult = null;
  if (!topicsWanted.length) {
    fieldsReport.skippedUnset('topics', 'unset');
  } else {
    topicsResult = await setWeiboPostTopics(page, topicsWanted, { step: STEP });
    if (!topicsResult.ok) warn(STEP, `话题未完全确认：${topicsResult.why}`);
  }

  const locationWanted = args.location !== undefined ? String(args.location || '').trim() : '';
  let locationResult = null;
  if (!locationWanted) {
    fieldsReport.skippedUnset('location', 'unset');
  } else {
    locationResult = await setWeiboPostLocation(page, locationWanted, { step: STEP });
    if (!locationResult.ok) warn(STEP, `地点未确认：${locationResult.why}`);
  }

  const superTopicWanted = args.superTopic !== undefined ? String(args.superTopic || '').trim() : '';
  let superTopicResult = null;
  if (!superTopicWanted) {
    fieldsReport.skippedUnset('super_topic', 'unset');
  } else {
    superTopicResult = await setWeiboPostSuperTopic(page, superTopicWanted, { step: STEP });
    if (!superTopicResult.ok) warn(STEP, `超话未确认：${superTopicResult.why}`);
  }

  // ── 9. 契约：停在「发送」前 ──────────────────────────────────────────
  const sendBtn = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '发送' && b.getBoundingClientRect().width > 0
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { y: Math.round(r.y), x: r.x + r.width / 2, cy: r.y + r.height / 2 };
  });
  const shotPath = await shot(page, `weibo-${Date.now()}-ready`);

  console.log('');
  console.log('════════════════════════════════════════');
  console.log(autoPublish ? 'STATUS: 即将自动发送（用户 2026-11-14 决定）' : 'STATUS: 已停在「发送」前，等待用户人工点击');
  console.log(`  spaceId : ${task.spaceId}`);
  // ── 结构化结果（编排层直接读这个文件）─────────────────
  //   为什么不能靠 stdout：撞「空间归用户」时 ego 会拷断 stdout 转发，
  //   但退出码仍是 0 → 只看退出码会判「成功」→ **假成功**。
  //   这个文件存在 = 脚本真的走到了收尾（表单填好了）。
  if (job?.receipt_file) {
    writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: args.slot || 'weibo',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log(`  「发送」按钮: ${sendBtn ? '存在（未点击）' : '未找到'}`);
  console.log('════════════════════════════════════════');

  // ── 10. 自动发送（统一走 publish-commit.mjs 七道闸门，WP0 移除内联发送）────
  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['body_file', 'images', 'content_declaration', 'visibility', 'topics', 'location', 'super_topic'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', text.length, filledLen);
      if (gridShort !== null) fieldsReport.failed('images', 'job', count, gridShort, 'images_incomplete');
      else fieldsReport.applied('images', 'job', count, count);
      if (declMode) {
        if (declResult?.ok) fieldsReport.applied('content_declaration', job?.field_sources?.content_declaration || 'job', declMode, declResult.actual || declMode);
        else fieldsReport.unverified('content_declaration', job?.field_sources?.content_declaration || 'job', declMode, declResult?.why || 'readback_mismatch');
      }
      if (visMode) {
        if (visResult?.ok) fieldsReport.applied('visibility', job?.field_sources?.visibility || 'job', visMode, visResult.actual || visMode);
        else fieldsReport.unverified('visibility', job?.field_sources?.visibility || 'job', visMode, visResult?.why || 'readback_mismatch');
      }
      if (topicsWanted.length) {
        if (topicsResult?.ok) fieldsReport.applied('topics', job?.field_sources?.topics || 'args', topicsWanted, topicsResult.applied);
        else fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', topicsWanted, topicsResult?.why || 'topics_unverified');
      }
      if (locationWanted) {
        if (locationResult?.ok) fieldsReport.applied('location', job?.field_sources?.location || 'args', locationWanted, locationResult.actual);
        else fieldsReport.unverified('location', job?.field_sources?.location || 'args', locationWanted, locationResult?.why || 'location_not_found');
      }
      if (superTopicWanted) {
        if (superTopicResult?.ok) fieldsReport.applied('super_topic', job?.field_sources?.super_topic || 'args', superTopicWanted, superTopicResult.actual);
        else fieldsReport.unverified('super_topic', job?.field_sources?.super_topic || 'args', superTopicWanted, superTopicResult?.why || 'super_topic_not_found');
      }
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'weibo',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: text,
      dupSiblings: args.dupSiblings,
      mode: args.mode,
      probe: Boolean(args.publishProbe || args['publish-probe']),
      report: finish.report(),
      finish: finish.fromCommit,
      markSideEffect,
      log,
      warn,
    });
  } else {
    finish('ready', { handoff: true }, true);
    if (handoff) {
      // 把浏览器交回用户：这一下点击必须是人按的（见 AGENTS.md §3 红线 1）
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发送」。');
    }
  }
  // 注意：**不调用 task.finish()** —— finish 会关掉 space 及其所有页面，
  // 用户就没法点「发送」了。
}, { step: STEP });

