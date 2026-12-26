// platforms/weibo-video.mjs — 微博**视频**发布填单（ego lite 版）
//
// 用途：把已经生成好的视频物料（mp4、正文 txt、封面 png）填进微博的**视频投稿页**
//   https://weibo.com/upload/channel，**停在「发送」按钮前**。终点由用户人工点击。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/weibo-video.mjs `
//         -ScriptArgs @{ video='C:/abs/video/x.mp4'; cover='C:/abs/covers/cover-3x4.png';
//                        bodyFile='C:/abs/manuscript/dy-body-weibo.txt'; title='标题';
//                        source='content'; contentKey='2026-10-21_AI热点速递卡片#video' }
//
// 参数：
//   video       mp4 绝对路径（必填）
//   cover       竖版 3:4 封面 PNG 绝对路径（必填）
//   bodyFile    正文纯文本文件绝对路径（视频线用 manuscript/dy-body-weibo.txt）
//   title       标题。视频投稿表单**有**独立标题框 → 填框；没有则并入正文首行
//   coverAlt    第二张封面（微博只支持一张自定义封面 → 忽略并告警）
//   source      固定 'content'
//   contentKey  `${期目录名}#业务线`（如 2026-10-21_AI热点速递卡片#video）
//   delivery    同 contentKey
//   spaceId     空间 id（重跑时传台账里记的那个，省得新建空间）
//   allowRepeat 允许重复填单
//   force       跳过「交割护栏」
//   noDeclare   不勾「内容由AI生成」
//   handoff     填单后是否把浏览器交给用户（默认 true）
//
// 契约：只做填单，**绝不点击「发送」**。脚本终点是发布按钮**之前**。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 坑位（从 publish-kit/platforms/weibo.cjs 实测移植，本移植保持一致）────────
//   ① 投稿页是**专用视频页** https://weibo.com/upload/channel（2026-09-17 起
//      弃用主站 composer）。主站 composer 没有「类型/内容声明/标题」这些字段。
//   ② 微博页面对 `a` 标签入口（如「上传封面」）必须**真实 mouse.click**：
//      合成 click（dispatchEvent）会触发默认行为导致**整页表单重置**（2026-09-21 实测）。
//   ③ 遗留微博标签页有**草稿恢复机制**：reload 后旧文案复活混入新填单
//      （publish-kit 2026-09-25 改「全新页策略」）。→ 关掉遗留微博页再开新页。
//   ④ 上传视频必须走「点「上传视频」入口 + 原生 filechooser」：2026-09-18 起
//      upload/channel 改投稿表单后，直塞 input 不再触发上传。
//   ⑤ 上传完成的判据必须有**正面 DOM 证据**：有 src 的 <video> 或表单已展开
//      **且**页面出现「上传完成」。只看文本会假阳性（2026-09-24 两次实证：
//      文本命中但视频根本没进表单）。页面静默回到「拖拽视频到此处也可上传」
//      = 上传失败 —— 微博对大文件静默失败且不报错。
//   ⑥ 入口类元素一律「文本精确匹配 + 面积最小」（外层容器中心是预览图，点它无效）。
//   ⑦ ⚠️ 封面入口有**危险元素**：上传完成条右侧有「删除」链接，盲点会清空整个
//      表单（2026-09-25 实证）→ 点之前必须做 elementFromPoint 遮挡检查。
//   ⑧ 封面 cropper 弹窗的确认按钮文案在 完成/Done/确定/保存 之间摇摆过（2026-10-14
//      补记）→ 四种都认，且**只认 BUTTON**（div/span 同名文本可能是页内别的元素）。
//   ⑨ 内容声明是**独立必填项**，不选会被拦。视频投稿页它是 wbpro-select 下拉
//      （触发器与选项同文案「含AI生成内容」，面板末尾有「确定」）；**不能用坐标点**
//      （面板随滚动漂移，点空会关掉面板但值没提交）；**不能用控件外观判读**
//      （选项文案与占位符完全相同）→ 唯一可靠判据是**面板里的单选态 _checkActive**。
//      首页九宫格那套是 span.woo-pop-ctrl「内容声明」→ 选项「内容由AI生成」，
//      两套控件不一样 → 脚本先试 pop-ctrl、再试 wbpro-select。
//   ⑩ 分类频道是**级联双栏**下拉：点一级只切右栏**不选中**，必须再点二级；
//      悬停不触发切换；同名子项跨频道重复（「美食」在 VLOG 和 生活 下都有）
//      → 默认按「一级+二级」两级点；不指定二级且有多个子项时**判失败不盲选**。
//      本机 config `platforms.weibo.channel_hint` 是空的 → 整段跳过 + 告警（绝不猜值）。
//   ⑪ 正文里的 `#词` 是**空格分隔的纯文本**，微博自己解析成话题。联想点选对新品词
//      无候选、且是前缀替换式（会把尾段挤成碎片）→ publish-kit 2026-09-22 已降级
//      为纯文本。**本脚本因此不做逐 tag 联想点选**，只在填完后若有联想面板就点空白收起。
//   ⑫ 投稿表单有**独立标题框**（input[placeholder*="标题"]，maxlength=30）：
//      填了标题框，正文就不带标题行 —— 否则读者看到两遍标题（2026-10-19 实测）。
//   ⑬ 交割护栏：全量 textarea/contenteditable 检测 >10 字即视为已交割/遗留草稿。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.waitForEvent('filechooser') → page.waitForFileChooser()
//   p.waitForSelector(sel, o)      → page.waitForSelector(sel, o)
//   p.$eval(sel, fn)               → page.evaluate((sel)=>…, sel)
//   el.inputValue()                 → page.evaluate(() => el.value)
//   ctx.pages()                     → task.tabs()
//   p.url()（同步）                  → await page.url()（**异步**，否则正则永远不匹配）
//   process.exit(0)                 → 脚本自然结束（**不调 task.finish()**，否则页面被关）

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, openSpaceAuto, getPage, closeStalePages, fillGuard, materialGuard, abs, slash, sleep, result, runDriver, markSideEffect, createSlotFinisher } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { clickVerified } from '../lib/click.mjs';

const wbClickAt = (page, pt, label, step = STEP, want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 80,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

const STEP = 'weibo-video';
const UPLOAD_URL = 'https://weibo.com/upload/channel';

// ── 小工具 ────────────────────────────────────────────────────────────────

/**
 * 点空白处收起联想面板。
 * ⚠️ 不能盲点：点上「删除」「发送」这类按钮就是事故（2026-09-25 封面实证）。
 *    做法：先找一个 elementFromPoint 落在**非交互元素**上的点，再点。
 */
async function clickBlank(page, nearRect) {
  const pt = await page.evaluate((nr) => {
    const cands = [];
    if (nr) {
      cands.push({ x: nr.x + 6, y: nr.y + nr.height + 8 }); // 文本框下方
      cands.push({ x: nr.x - 26, y: nr.y + nr.height / 2 }); // 文本框左侧留白
      cands.push({ x: nr.x + 10, y: nr.y - 12 });
    }
    cands.push({ x: 300, y: 500 }, { x: 24, y: 300 });
    for (const c of cands) {
      if (c.x < 2 || c.y < 2) continue;
      const top = document.elementFromPoint(c.x, c.y);
      if (!top) continue;
      if (/^(BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(top.tagName)) continue;
      if (top.closest('button,a,input,textarea,select,[role=button],[onclick]')) continue;
      return { x: c.x, y: c.y, tag: top.tagName };
    }
    return null;
  }, nearRect || null);
  if (!pt) return null;
  await page.mouse.click(pt.x, pt.y, { label: '点空白收起联想' });
  return pt;
}

/** 读正文 textarea（取面积最大且可见的那个）+ 它的位置 */
function readComposer(page) {
  return page.evaluate(() => {
    const tas = [...document.querySelectorAll('textarea')].filter(
      (t) => t.getBoundingClientRect().width > 40 && t.getBoundingClientRect().height > 10
    );
    if (!tas.length) return null;
    const el = tas.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0];
    const r = el.getBoundingClientRect();
    return {
      value: el.value || '',
      placeholder: el.placeholder || '',
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      total: document.querySelectorAll('textarea').length,
    };
  });
}

/** 联想面板是否开着（微博的话题候选 class 里带 _item_，条目文案是裸词） */
function suggestOpen(page, words) {
  return page.evaluate((ws) => {
    const hits = [...document.querySelectorAll('[class*="_item_"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) return false;
      if (r.y < 0 || r.y > window.innerHeight) return false;
      const t = (el.textContent || '').trim();
      return ws.includes(t);
    });
    return hits.length > 0;
  }, words);
}

// ── 内容声明（坑位⑨ / R10 #2 / R11-D2）：可离线单测的纯逻辑 ─────────────────
// R11-D2（R11-01/01b/01c 实测）：旧回读在「确定」后直接读面板内残留单选态 →
// 平台校验拦住面板没关时也打「已选 ✓」（假阳性）；且触发器文案过滤只认
// /内容声明|AI生成/，选值提交后触发器变成选项文案 → 重开面板永远失败 → 又退回读残留态。
// 修复三件套：① 触发器/触发器读数匹配扩到 6 枚举文案；②「确定」后必须等面板真的关了；
// ③ 严格确认 = 重开后的单选态命中 或 触发器最终文案 === 目标文案。

/** 触发器（占位符与已提交文案）识别正则：6 枚举原文 + 占位符「请进行内容声明（必填）」 */
export const DECL_TRIGGER_TEXT_RE = /内容声明|AI生成|无需声明|虚构演绎|内容为转载|个人观点|营销信息/;

/**
 * 严格确认判据（R11-D2）：after.ok=false 直接判未确认；确认 = 单选态命中目标 或
 * 触发器最终文案（trim 后）与目标文案**相等**（包含匹配会吃掉占位符假阳性，不用）。
 */
export function judgeDeclarationConfirm(after, optionTexts) {
  if (!after || !after.ok) {
    return { ok: false, why: `回读未确认（面板未重开${after && after.why ? '：' + after.why : ''}）` };
  }
  const active = Array.isArray(after.active) ? after.active : [];
  const trig = String(after.trig || '').trim();
  const radioHit = active.some((t) => optionTexts.includes(t));
  const trigHit = optionTexts.some((t) => trig === t);
  if (radioHit || trigHit) return { ok: true, via: radioHit ? 'radio' : 'trigger' };
  return {
    ok: false,
    why: `回读未确认（单选态: ${JSON.stringify(active)}，触发器: ${JSON.stringify(trig)}）`,
  };
}

// ── RT-D13 / RT2-D1（2026-12-24 隔夜 UI 改版）面板 DOM 原语 ─────────────────
// 平台改了视频投稿页声明下拉：面板初开**只有 6 个选项按钮**（button[class*=_option_]），
// 「确定」要选中选项后才渲染（表单里唯一的可见「确定」属封面条，转码中不渲染）——
// 旧锚「容器文案 /我的内容无需声明/ && /确定/」在 8s 窗口内无容器可命中 → 误判「未展开」
// → 下拉滞留展开、选项按钮遮挡封面入口（retest 4 案同签名失败，探针证据
// probe-weibo-space80.json / probe-weibo-space82-click.json）。
// 锚：**选项按钮簇 + 公共祖先容器** —— 可见 button[class*=_option_] ≥4 且（快照）≥4 个
// 文案命中 6 枚举 → 自选项按钮向上取「包含全部可见选项按钮的最近公共祖先」为面板。
// RT2-D1（rt2 重测实证，probe-weibo-space99-parents.json）：live DOM 每个选项 button 外
// 各有一层同面积 247×40 独立包裹层，旧「直接 parentElement 去重按面积取最小」锚到首选项
// 包裹层 → 仅首选项可点/可读（r11-01/01b/01d 如实失败，r11-01c 通过恰因目标是首选项）。
// 兜底链：公共祖先 → [class*=_panel_]（须含全部可见选项）→ .woo-pop-main →
// 旧 UI（选项+确定共现）文案锚。
// ⚠️ 以下三个函数跑在页面里（page.evaluate(fn, arg)）：**必须自包含**，不能引用模块
// 作用域的任何变量/函数 —— 面板定位、确定查找这段逻辑在三个函数里各内联一份（历史惯例：
// 旧 inPanel 与 fillReprintSource 也各持一份），改锚时三处同步。
// 另「确定的祖先查找 ≤4 层」是有意收窄：封面条的「确定」在表单另一块，向上翻 4 层够不着。

/**
 * 面板快照（RT-D13 新锚）：单选态 + 触发器文案 + 转载来源输入框 + 「确定」按钮数。
 * 跑在页面里：page.evaluate(domsDeclSnapshot, labels)。
 *
 * @param {string[]} labels 6 枚举的页面全等文案（DECL_PAGE_LABELS 的 values，锚点与回读共用）
 * @returns {{found:boolean, via?:string, active?:string[], trig?:string,
 *            optionTexts?:string[], reprint?:{found:boolean,value:string}, confirmCount?:number}}
 */
export function domsDeclSnapshot(labels) {
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const optBtns = [...document.querySelectorAll('button[class*="_option_"]')].filter(vis);
  const enumHit = optBtns.filter((b) => labels.includes((b.textContent || '').trim())).length;
  let panel = null;
  let via = '';
  if (optBtns.length >= 4 && enumHit >= 4) {
    // RT2-D1：锚=「包含全部可见选项按钮的最近公共祖先」。live DOM（rt2 重测，
    // probe-weibo-space99-parents.json 实证）每个选项 button 外各有一层同面积 247×40
    // 独立包裹层，旧「直接 parentElement 去重按面积取最小」锚到首选项包裹层 → 其余 5 枚举
    // 不可点/不可读。兜底：[class*=_panel_]（须含全部可见选项）→ .woo-pop-main。
    let anc = optBtns[0] && optBtns[0].parentElement;
    while (anc && anc !== document.body) {
      let all = true;
      for (let i = 0; i < optBtns.length; i++) {
        if (!anc.contains(optBtns[i])) {
          all = false;
          break;
        }
      }
      if (all) {
        panel = anc;
        break;
      }
      anc = anc.parentElement;
    }
    if (!panel) {
      const pc = [...document.querySelectorAll('[class*="_panel_"]')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      pc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = pc[0] || null;
    }
    if (!panel) {
      const wc = [...document.querySelectorAll('.woo-pop-main')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      wc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = wc[0] || null;
    }
    if (panel) via = 'options';
  }
  if (!panel) {
    const cands = [...document.querySelectorAll('div,section,ul')].filter((e) => {
      const t = e.textContent || '';
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 40 && /我的内容无需声明/.test(t) && /确定/.test(t);
    });
    if (cands.length) {
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = cands[0];
      via = 'legacy';
    }
  }
  if (!panel) return { found: false };
  // 单选态（R11-D2 判据：checkActive 挂在选项容器上）
  const active = [...panel.querySelectorAll('button,li,div,span')]
    .filter((x) => x.querySelector('[class*="checkActive"], [class*="check-active"]'))
    .map((x) => (x.textContent || '').trim());
  // 触发器文案（占位符与选项文案不同 → 触发器变了 = 值提交上去了；与 DECL_TRIGGER_TEXT_RE 同口径）
  const trigEl = [...document.querySelectorAll('span.woo-pop-ctrl, [class*="triggerText"]')]
    .map((e) => (e.textContent || '').trim())
    .find((t) => /内容声明|AI生成|无需声明|虚构演绎|内容为转载|个人观点|营销信息/.test(t));
  // 转载来源输入框（选中「内容为转载」后才渲染）
  const inp = [...panel.querySelectorAll('input[type="text"], input:not([type]), textarea')].find(
    (el) => el && el.offsetParent !== null
  );
  // 「确定」按钮（新 UI 选中后才渲染）：面板内 → 向上 ≤4 层祖先
  let confirmCount = 0;
  let scope = panel;
  for (let i = 0; i < 5 && scope && scope !== document.body; i++) {
    confirmCount = [...scope.querySelectorAll('button')].filter(
      (b) => vis(b) && (b.textContent || '').trim() === '确定'
    ).length;
    if (confirmCount > 0) break;
    scope = scope.parentElement;
  }
  return {
    found: true,
    via,
    active,
    trig: trigEl || '',
    optionTexts: optBtns.map((b) => (b.textContent || '').trim()).filter(Boolean),
    reprint: inp ? { found: true, value: String(inp.value || '') } : { found: false, value: '' },
    confirmCount: confirmCount > 0 ? 1 : 0,
  };
}

/**
 * 面板内点击（跑在页面里）。want=选项文案 → 同段文案可能三层（外层 DIV > button._option_*
 * > span._optionLabel_*），优先点 BUTTON[class*=_option_]（R11-D2 教训：点外层 DIV 不触发
 * handler）；want='确定' → 面板内向上 ≤4 层祖先找（新 UI 确定按钮选中后才渲染）。
 */
export function domsDeclClick(want) {
  // 面板定位（与 domsDeclSnapshot 同锚，镜像内联）
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const optBtns = [...document.querySelectorAll('button[class*="_option_"]')].filter(vis);
  let panel = null;
  if (optBtns.length >= 4) {
    // RT2-D1：公共祖先锚（与 domsDeclSnapshot 同锚，镜像内联；兜底链注释见彼处）
    let anc = optBtns[0] && optBtns[0].parentElement;
    while (anc && anc !== document.body) {
      let all = true;
      for (let i = 0; i < optBtns.length; i++) {
        if (!anc.contains(optBtns[i])) {
          all = false;
          break;
        }
      }
      if (all) {
        panel = anc;
        break;
      }
      anc = anc.parentElement;
    }
    if (!panel) {
      const pc = [...document.querySelectorAll('[class*="_panel_"]')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      pc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = pc[0] || null;
    }
    if (!panel) {
      const wc = [...document.querySelectorAll('.woo-pop-main')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      wc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = wc[0] || null;
    }
  }
  if (!panel) {
    const cands = [...document.querySelectorAll('div,section,ul')].filter((e) => {
      const t = e.textContent || '';
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 40 && /我的内容无需声明/.test(t) && /确定/.test(t);
    });
    if (cands.length) {
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = cands[0];
    }
  }
  if (!panel) return { ok: false, why: 'no panel' };
  if (want === '确定') {
    let scope = panel;
    for (let i = 0; i < 5 && scope && scope !== document.body; i++) {
      const btns = [...scope.querySelectorAll('button')].filter(
        (b) => vis(b) && (b.textContent || '').trim() === '确定'
      );
      if (btns.length) {
        const btn = btns[btns.length - 1];
        btn.click();
        return { ok: true, tag: btn.tagName, via: 'confirm' };
      }
      scope = scope.parentElement;
    }
    return { ok: false, why: 'no confirm button（未出现 = 平台可能即选即生效）' };
  }
  const exact = (sel) =>
    [...panel.querySelectorAll(sel)].filter((x) => {
      if ((x.textContent || '').trim() !== want) return false;
      const r = x.getBoundingClientRect();
      return r.width > 10 && r.height > 5;
    });
  let b = exact('button[class*="_option_"]')[0];
  if (!b) b = exact('button').find((x) => /option|confirm|btn/i.test(String(x.className || '')));
  if (!b) b = exact('button')[0];
  if (!b) b = exact('li,div,span')[0];
  if (!b) return { ok: false, why: `no option ${want}` };
  b.click();
  return { ok: true, tag: b.tagName, cls: String(b.className || '').slice(0, 40) };
}

/**
 * 面板内填「转载来源」（跑在页面里）：输入框是选中「内容为转载」后才渲染的；面板内
 * 找不到时向上 ≤4 层祖先找（与确定按钮同逻辑）。React 受控组件走原生 setter + 事件。
 */
export function domsDeclFillReprint(text) {
  // 面板定位（与 domsDeclSnapshot 同锚，镜像内联）
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width > 2 && r.height > 2;
  };
  const optBtns = [...document.querySelectorAll('button[class*="_option_"]')].filter(vis);
  let panel = null;
  if (optBtns.length >= 4) {
    // RT2-D1：公共祖先锚（与 domsDeclSnapshot 同锚，镜像内联；兜底链注释见彼处）
    let anc = optBtns[0] && optBtns[0].parentElement;
    while (anc && anc !== document.body) {
      let all = true;
      for (let i = 0; i < optBtns.length; i++) {
        if (!anc.contains(optBtns[i])) {
          all = false;
          break;
        }
      }
      if (all) {
        panel = anc;
        break;
      }
      anc = anc.parentElement;
    }
    if (!panel) {
      const pc = [...document.querySelectorAll('[class*="_panel_"]')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      pc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = pc[0] || null;
    }
    if (!panel) {
      const wc = [...document.querySelectorAll('.woo-pop-main')].filter(
        (e) => vis(e) && optBtns.every((b) => e.contains(b))
      );
      wc.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = wc[0] || null;
    }
  }
  if (!panel) {
    const cands = [...document.querySelectorAll('div,section,ul')].filter((e) => {
      const t = e.textContent || '';
      const r = e.getBoundingClientRect();
      return r.width > 100 && r.height > 40 && /我的内容无需声明/.test(t) && /确定/.test(t);
    });
    if (cands.length) {
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      panel = cands[0];
    }
  }
  if (!panel) return { ok: false, why: 'panel_not_found_for_source' };
  let scope = panel;
  for (let i = 0; i < 5 && scope && scope !== document.body; i++) {
    const inp = [...scope.querySelectorAll('input[type="text"], input:not([type]), textarea')].find(
      (el) => el && el.offsetParent !== null
    );
    if (inp) {
      const proto =
        inp.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      inp.focus();
      setter.call(inp, text);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: String(inp.value || '') };
    }
    scope = scope.parentElement;
  }
  return { ok: false, why: 'reprint_source_input_not_found（面板里没有输入框）' };
}

/**
 * 内容声明的「选值 + 严格确认」整段流程。浏览器动作全部经参数注入（inPanel /
 * clickTrigger / waitForPanel / fillReprintSource / closePanel / peekPanel），离线测试
 * 直接喂 mock 复现 R11-01（面板被「转载来源」toast 拦住不关 → 旧版假阳性）、R11-01b/01c
 * （触发器文案已变 → 旧版重开失败）与 RT-D13（新 UI：确定按钮选中后才出现 / 即选即生效）
 * 等现场。
 *
 * @param {Function} [o.peekPanel] 面板快照原语（RT-D13）：返回 {found, confirmCount, …}。
 *   提供 → 「确定」走观察分支（出现才点，不出现视为即选即生效）；不提供 → 沿用旧
 *   「无条件点确定」路径（旧现场离线测试用）。
 * @param {number} [o.confirmWaitMs] 「确定」观察窗毫秒数（默认 4000；离线测试传小值提速）
 * @returns {{ok:boolean, diag:string, via?:string}}
 */
export async function runDeclarationFlow({
  optionTexts,
  inPanel,
  clickTrigger,
  waitForPanel,
  fillReprintSource = null,
  closePanel = null,
  peekPanel = null,
  confirmWaitMs = 4000,
  delay = () => {},
  log = () => {},
}) {
  const picked = { ok: false, diag: '' };
  try {
    // ① 面板已开着就别再点触发器（触发器是 toggle，再点会点关）
    let st = await inPanel('active', '');
    if (!st.ok) {
      if (!(await clickTrigger())) {
        picked.diag = '未找到「内容声明」触发器（span.woo-pop-ctrl / triggerText）';
        return picked;
      }
      st = await waitForPanel('open');
      if (!st.ok) {
        picked.diag = '点开触发器后面板未展开';
        return picked;
      }
    }

    // ② 选目标选项（已选则不重复点）
    const already = optionTexts.some((t) => (st.active || []).includes(t));
    if (already) {
      picked.ok = true;
      picked.via = 'radio';
      return picked;
    }
    let clicked = false;
    for (const t of optionTexts) {
      const r = await inPanel('click', t);
      if (r.ok) {
        clicked = true;
        break;
      }
    }
    if (!clicked) {
      picked.diag = `面板里未找到选项「${optionTexts.join(' / ')}」`;
      return picked;
    }
    await delay(600, 1200);

    // ②.5 reprint 的平台额外必填「转载来源」（≥2 字，R11-01 toast 实测）：
    //    只在目标就是「内容为转载」时要求（RT-D13 顺带修潜伏缺陷：旧版对其它 5 枚举也会调
    //    fillReprintSource，未给 reprint_source 会被误判 reprint_source_missing 中断——
    //    live 一直被面板检测挡在门前没暴露过）；驱动只在显式给了 reprint_source 时代填；
    //    没给 → 不硬闯（点「确定」必被 toast 拦），如实转人工（收面板在 finally 统一做）。
    if (optionTexts.includes('内容为转载') && typeof fillReprintSource === 'function') {
      const fsr = await fillReprintSource();
      if (fsr && fsr.ok === false) {
        picked.diag = fsr.why || 'reprint_source_fill_failed';
        return picked;
      }
    }

    // ③ 「确定」分支（RT-D13）：新 UI 选中选项后「确定」才渲染；非 reprint 值可能即选即生效。
    //    peekPanel 在 → 观察窗内看「确定」是否出现（探针实测 reprint 路径点选项后立即出现）：
    //    出现 → 点它 → 必须等面板真的关了（R11-D2 判据不变）；
    //    不出现 → 视为即选即生效，短等面板自己关；仍开着 → 先收起再重开验证（不硬推断，
    //    值是否存活一律交 ⑤ 严格回读裁决，绝不据此打 ✓）。
    let confirmed = false;
    if (typeof peekPanel === 'function') {
      const t0 = Date.now();
      while (Date.now() - t0 < confirmWaitMs) {
        const s = await peekPanel().catch(() => null);
        if (!s || !s.found) break; // 面板已关（即选即生效）：不用找确定
        if (Number(s.confirmCount) > 0) {
          confirmed = true;
          break;
        }
        await delay(300, 600);
      }
    }
    if (confirmed || typeof peekPanel !== 'function') {
      const r3 = await inPanel('click', '确定');
      if (!r3.ok) {
        picked.diag = '面板里未找到「确定」按钮';
        return picked;
      }
      await delay(1000, 1800);
      // ④ 面板必须**真的关了**（平台校验拦住不关 = 值没提交 —— R11-01 假阳性的根因：
      //    旧版在面板仍开着时读它残留的单选态就置 ok）
      const closed = await waitForPanel('closed');
      if (!closed.ok) {
        picked.diag = `确定后面板未关闭（平台校验拦住，值未提交；${closed.diag || '面板仍在'}）`;
        return picked;
      }
    } else {
      // 即选即生效路径：短等面板自己关；仍开着 → 先收起再进 ⑤（重开才能严格验证）
      const closed = await waitForPanel('closed', { timeoutMs: 4000 });
      if (!closed.ok && typeof closePanel === 'function') {
        await closePanel().catch(() => {});
        await delay(300, 600);
      }
    }

    // ⑤ 重开面板 → 严格确认（单选态命中 或 触发器最终文案 == 目标）
    await clickTrigger();
    await delay(1000, 1600);
    const after = await inPanel('active', '');
    const j = judgeDeclarationConfirm(after, optionTexts);
    picked.ok = j.ok;
    picked.diag = j.ok ? '' : j.why;
    picked.via = j.via || '';
    if (j.ok) log(`内容声明严格确认通过（${j.via === 'trigger' ? '触发器最终文案' : '面板单选态'}）`);
    return picked;
  } finally {
    // RT-D13 面板滞留防护：无论成功/失败都把面板收起（Esc + 触发器兜底）——
    // 选项按钮滞留展开会遮挡封面/标题入口（retest 实测封面被遮 3 轮重试）；成功路径
    // 重开验证后面板也是开着的，同样要收。
    if (typeof closePanel === 'function') {
      try {
        await closePanel();
      } catch {
        /* 收面板失败不改变主结果 */
      }
    }
  }
}

export const WEIBO_VIDEO_VISIBILITY = {
  public: '公开',
  fans: '粉丝',
  friends: '好友圈',
  self: '仅自己可见',
  group: '群可见',
};

export async function dismissWeiboModalMask(page, step = STEP) {
  const probeModal = () =>
    page
      .evaluate(() => {
        const vis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0;
        };
        const m = [...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"]')].find(vis) || null;
        const mask = [...document.querySelectorAll('.woo-modal-mask')].find(vis) || null;
        if (!m && !mask) return { open: false };
        const text = String(m?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const btns = [...(m?.querySelectorAll('button, [role="button"], .woo-dialog-close, [aria-label="关闭"], [aria-label="close"]') || [])]
          .map((b) => String(b.textContent || b.getAttribute?.('aria-label') || '').trim())
          .filter(Boolean)
          .slice(0, 8);
        return {
          open: true,
          hasModal: Boolean(m),
          hasMask: Boolean(mask),
          modalCls: String(m?.className || '').slice(0, 60),
          text,
          btns,
        };
      })
      .catch(() => ({ open: false }));

  const first = await probeModal();
  if (!first?.open) return true;
  warn(step, `检测到微博浮层/遮罩待清理：${JSON.stringify({ cls: first.modalCls, hasMask: first.hasMask, text: first.text, btns: first.btns })}`);

  // Wave 4C-3 / 4C-4：只点安全关闭按钮（含意外关闭确认框的「保持开启」，绝不点「仍要关闭/确认/确定/删除/发布/发送」），再关闭图标、Escape 兜底
  const cancelBtn = await page
    .evaluate(() => {
      const m = [...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"]')].find((el) => {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
        return r.width > 0 && r.height > 0;
      });
      if (!m) return null;
      const safeRe = /^(保持开启|取消|关闭|知道了|我知道了|稍后再说|跳过)$/;
      const btn =
        [...m.querySelectorAll('button, [role="button"]')].find((b) => safeRe.test(String(b.textContent || '').trim())) ||
        m.querySelector('.woo-dialog-close, button[aria-label="关闭"], [aria-label="close"]');
      if (!btn) return null;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
    })
    .catch(() => null);
  if (cancelBtn) {
    await wbClickAt(page, cancelBtn, '关闭微博残留弹窗', step);
    await sleep(250);
    if (!(await probeModal())?.open) return true;
  }
  await page
    .evaluate(() => {
      const m = [...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"]')].find((el) => {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
        return r.width > 0 && r.height > 0;
      });
      const safeRe = /^(保持开启|取消|关闭|知道了|我知道了|稍后再说|跳过)$/;
      const btn =
        [...(m?.querySelectorAll('button, [role="button"]') || [])].find((b) => safeRe.test(String(b.textContent || '').trim())) ||
        m?.querySelector('.woo-dialog-close, button[aria-label="关闭"], [aria-label="close"]');
      if (btn) btn.click();
    })
    .catch(() => {});
  await sleep(250);
  if (!(await probeModal())?.open) return true;
  await page.keyboard?.press?.('Escape').catch(() => {});
  await sleep(250);
  const after = await probeModal();
  if (after?.open) {
    warn(step, `微博残留遮罩未消退：${JSON.stringify({ cls: after.modalCls, hasMask: after.hasMask, text: after.text })}`);
  }
  return !after?.open;
}

export async function readWeiboVideoVisibility(page, { scroll = false } = {}) {
  return page
    .evaluate((doScroll) => {
      const t = document.querySelector('._limits_1oo0f_2 ._text_1oo0f_5');
      if (!t) return null;
      if (doScroll && t.scrollIntoView) t.scrollIntoView({ block: 'center' });
      const r = t.getBoundingClientRect();
      return { value: String(t.textContent || '').trim(), title: t.getAttribute('title') || '', x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
    }, scroll)
    .catch(() => null);
}

export async function setWeiboVideoVisibility(page, want, { step = STEP, timeoutMs = 3000 } = {}) {
  const label = WEIBO_VIDEO_VISIBILITY[String(want || '').trim().toLowerCase()];
  if (!label) return { ok: false, status: 'failed', reason: `unknown_visibility:${want}` };
  const cur = await readWeiboVideoVisibility(page, { scroll: true });
  if (!cur) return { ok: false, status: 'unverified', reason: 'visibility_trigger_not_found' };
  if (cur.value === label) return { ok: true, status: 'already_matched', actual: cur.value, label };
  await wbClickAt(page, cur, '打开微博可见范围', step);
  await humanDelay(500, 900, step);
  const opt = await page
    .evaluate((wantLabel) => {
      const opts = [...document.querySelectorAll('.woo-pop-main .woo-pop-item-main')];
      const hit = opts.find((o) => String(o.textContent || '').trim() === wantLabel);
      if (!hit) return null;
      hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, n: opts.length };
    }, label)
    .catch(() => null);
  if (!opt) {
    const again = await readWeiboVideoVisibility(page);
    if (again) await wbClickAt(page, again, '关闭微博可见范围', step);
    return { ok: false, status: 'unverified', reason: `visibility_option_not_found:${label}` };
  }
  await wbClickAt(page, opt, `选择可见范围:${label}`, step);
  await humanDelay(500, 900, step);
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    after = await readWeiboVideoVisibility(page);
    if (after && after.value === label) {
      const popOpen = await page.evaluate(() => Boolean(document.querySelector('.woo-pop-main'))).catch(() => false);
      if (popOpen) {
        await wbClickAt(page, after, '收起微博可见范围', step);
        await humanDelay(300, 600, step);
      }
      return { ok: true, status: 'applied', actual: after.value, label };
    }
    await sleep(150);
  }
  return { ok: false, status: 'unverified', reason: `visibility_readback_mismatch:${after?.value || 'null'}`, label };
}

async function readWeiboSwitch(page, labelText, { scroll = false } = {}) {
  return page
    .evaluate(({ want, doScroll }) => {
      const labels = [...document.querySelectorAll('div,span,label')].filter((el) => {
        const t = String(el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return t === want && r.width > 10 && r.height > 6;
      });
      labels.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const label = labels[0];
      if (!label) return null;
      let row = label;
      let sw = null;
      while (row && row !== document.body) {
        const cands = [...row.querySelectorAll('label.woo-switch-main')];
        if (cands.length === 1) {
          sw = cands[0];
          break;
        }
        if (cands.length > 1) break;
        row = row.parentElement;
      }
      if (!sw) return null;
      if (doScroll && sw.scrollIntoView) sw.scrollIntoView({ block: 'center' });
      const inp = sw.querySelector('input.woo-switch-input, input[type="checkbox"]');
      const shadow = sw.querySelector('.woo-switch-shadow, [role="switch"]');
      const isOn = inp ? Boolean(inp.checked) : Boolean(shadow && /woo-switch-checked|checked|active/i.test(String(shadow.className || '')));
      const r = sw.getBoundingClientRect();
      return { found: true, isOn, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 14) };
    }, { want: labelText, doScroll: scroll })
    .catch(() => null);
}

export async function setWeiboVideoSwitch(page, labelText, want, { step = STEP, timeoutMs = 3000 } = {}) {
  if (typeof want !== 'boolean') return { ok: false, status: 'failed', reason: 'invalid_type_boolean_expected' };
  await dismissWeiboModalMask(page, step).catch(() => {});
  const cur = await readWeiboSwitch(page, labelText, { scroll: true });
  if (!cur) return { ok: false, status: 'unverified', reason: `switch_not_found:${labelText}` };
  if (cur.isOn === want) return { ok: true, status: 'already_matched', actual: want };
  // Wave 4C-3：wbClickAt 传 want={}，clickVerified 不拦遮罩 → 点击前必须先查 elementFromPoint 是否被 woo-modal-mask 挡住
  const preMasked = await page
    .evaluate(({ x, y }) => {
      const hit = document.elementFromPoint?.(x, y);
      return Boolean(hit && /woo-modal-mask/i.test(String(hit.className || '')));
    }, { x: cur.x, y: cur.y })
    .catch(() => false);
  if (preMasked) {
    return { ok: false, status: 'unverified', reason: `switch_blocked_by_modal_mask:${labelText}` };
  }
  const ck = await wbClickAt(page, cur, `${want ? '开启' : '关闭'}${labelText}`, step);
  if (!ck?.ok) {
    // 若被 .woo-modal-mask 遮挡则绝不盲点 DOM，诚实返回 unverified
    const masked = await page
      .evaluate(({ x, y }) => {
        const hit = document.elementFromPoint?.(x, y);
        return Boolean(hit && /woo-modal-mask/i.test(String(hit.className || '')));
      }, { x: cur.x, y: cur.y })
      .catch(() => false);
    if (masked) {
      return { ok: false, status: 'unverified', reason: `switch_blocked_by_modal_mask:${labelText}` };
    }
    warn(step, `开关「${labelText}」坐标点击未命中（${ck?.why || 'unknown'}）→ DOM label 兜底`);
    await page
      .evaluate((wantLabel) => {
        const labels = [...document.querySelectorAll('div,span,label')].filter((el) => String(el.textContent || '').trim() === wantLabel);
        labels.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        let row = labels[0];
        while (row && row !== document.body) {
          const cands = [...row.querySelectorAll('label.woo-switch-main')];
          if (cands.length === 1) {
            cands[0].click();
            return;
          }
          if (cands.length > 1) return;
          row = row.parentElement;
        }
      }, labelText)
      .catch(() => {});
  }
  await humanDelay(500, 900, step);
  // R19-B3：关闭「允许剪辑」时会弹出收益影响确认框（「仍要关闭」/「保持开启」），必须主动点「仍要关闭」并等遮罩退去
  if (labelText === '允许剪辑' && want === false) {
    const confirmDeadline = Date.now() + 2000;
    let closeBtn = null;
    while (Date.now() < confirmDeadline) {
      closeBtn = await page
        .evaluate(() => {
          const vis = (el) => {
            if (!el) return false;
            const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
            return r.width > 0 && r.height > 0;
          };
          const modal = [...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"]')].find(
            (m) => vis(m) && /仍要关闭|保持开启/.test(String(m.textContent || ''))
          );
          if (!modal) return null;
          const btn = [...modal.querySelectorAll('button, [role="button"]')].find(
            (b) => String(b.textContent || '').trim() === '仍要关闭'
          );
          if (!btn) return null;
          btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
        })
        .catch(() => null);
      if (closeBtn) break;
      const curCheck = await readWeiboSwitch(page, labelText);
      if (curCheck && curCheck.isOn === false) return { ok: true, status: 'applied', actual: false };
      await sleep(150);
    }
    if (closeBtn) {
      log(step, '检测到关闭「允许剪辑」确认框 → 按显式目标 allow_clip=false 点击「仍要关闭」');
      const confirmCk = await wbClickAt(page, closeBtn, '确认仍要关闭允许剪辑', step);
      if (!confirmCk?.ok) {
        await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"]')].find((m) =>
              /仍要关闭|保持开启/.test(String(m.textContent || ''))
            );
            const btn = [...(modal?.querySelectorAll('button, [role="button"]') || [])].find(
              (b) => String(b.textContent || '').trim() === '仍要关闭'
            );
            if (btn) btn.click();
          })
          .catch(() => {});
      }
      // 等待 .woo-modal-mask 彻底消失，避免阻塞后续开关/封面
      const maskDeadline = Date.now() + timeoutMs;
      let maskCleared = false;
      while (Date.now() < maskDeadline) {
        maskCleared = await page
          .evaluate(({ x, y }) => {
            const mask = [...document.querySelectorAll('.woo-modal-mask')].find((el) => {
              const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
              return r.width > 0 && r.height > 0;
            });
            const hit = document.elementFromPoint?.(x, y);
            const hitMask = Boolean(hit && /woo-modal-mask/i.test(String(hit.className || '')));
            return !mask && !hitMask;
          }, { x: cur.x, y: cur.y })
          .catch(() => false);
        if (maskCleared) break;
        await sleep(150);
      }
      if (!maskCleared) {
        return { ok: false, status: 'unverified', reason: 'allow_clip_close_mask_not_cleared' };
      }
    }
  }
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    after = await readWeiboSwitch(page, labelText);
    if (after && after.isOn === want) return { ok: true, status: 'applied', actual: want };
    await sleep(150);
  }
  return { ok: false, status: 'unverified', reason: `switch_readback_mismatch:${labelText}=${after ? after.isOn : 'null'}` };
}

export async function uploadWeiboVideoSubtitle(page, file, { step = STEP, timeoutMs = 3000 } = {}) {
  const f = abs(String(file || '').trim());
  if (!f || !/\.srt$/i.test(f)) {
    warn(step, `字幕文件校验失败（必须是 .srt）：${file}`);
    return { ok: false, status: 'failed', reason: 'subtitle_must_be_srt' };
  }
  if (!fs.existsSync(f)) {
    warn(step, `字幕文件不存在：${f}`);
    return { ok: false, status: 'failed', reason: 'subtitle_file_missing' };
  }
  log(step, `准备上传微博字幕：${path.basename(f)}`);
  const link = await page
    .evaluate(() => {
      const a = [...document.querySelectorAll('a')].find((x) => String(x.textContent || '').trim() === '上传字幕' && x.getBoundingClientRect().width > 0);
      if (!a) return null;
      a.scrollIntoView && a.scrollIntoView({ block: 'center' });
      const r = a.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 14) };
    })
    .catch(() => null);
  if (!link) return { ok: false, status: 'unverified', reason: 'subtitle_link_not_found' };
  await wbClickAt(page, link, '打开微博上传字幕弹窗', step);
  try {
    const deadline = Date.now() + timeoutMs;
    let inputReady = false;
    while (Date.now() < deadline) {
      await sleep(150);
      inputReady = await page
        .evaluate(() => Boolean(document.querySelector('.woo-modal-main input#uploadsrt[type="file"][accept=".srt"]')))
        .catch(() => false);
      if (inputReady) break;
    }
    if (!inputReady) return { ok: false, status: 'unverified', reason: 'subtitle_input_not_found' };
    await page.setInputFiles('#uploadsrt', [slash(f)]);
    await humanDelay(800, 1400, step);
    const confirmDeadline = Date.now() + timeoutMs;
    let confirm = null;
    while (Date.now() < confirmDeadline) {
      confirm = await page
        .evaluate(() => {
          const m = document.querySelector('.woo-modal-main');
          const b = [...(m?.querySelectorAll('button') || [])].find((x) => String(x.textContent || '').trim() === '确认');
          if (!b) return null;
          if (b.disabled) return { disabled: true };
          const r = b.getBoundingClientRect();
          return { disabled: false, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
        })
        .catch(() => null);
      if (confirm && !confirm.disabled) break;
      await sleep(150);
    }
    if (!confirm || confirm.disabled) return { ok: false, status: 'unverified', reason: 'subtitle_confirm_disabled' };
    await wbClickAt(page, confirm, '确认上传微博字幕', step);
    const deadline2 = Date.now() + timeoutMs;
    let closed = false;
    while (Date.now() < deadline2) {
      await sleep(150);
      closed = await page
        .evaluate(() => !document.querySelector('.woo-modal-main') && !document.querySelector('.woo-modal-mask'))
        .catch(() => false);
      if (closed) break;
    }
    if (!closed) return { ok: false, status: 'unverified', reason: 'subtitle_modal_not_closed' };
    return { ok: true, status: 'applied', actual: path.basename(f) };
  } finally {
    // R19-A5：无论成功/失败，退出前必须收起残留弹窗与遮罩，防止阻塞后续开关和封面上传
    await dismissWeiboModalMask(page, step).catch(() => {});
  }
}

export async function applyWeiboVideoCollection(page, name, { step = STEP, timeoutMs = 3000 } = {}) {
  const want = String(name || '').trim();
  if (!want) return { ok: false, status: 'unverified', reason: 'collection_name_empty' };
  const on = await setWeiboVideoSwitch(page, '合集', true, { step, timeoutMs });
  if (!on.ok) return on;
  await humanDelay(500, 900, step);
  const picked = await page
    .evaluate((wantName) => {
      const block = [...document.querySelectorAll('div._gap1_hqe7u_163')].find(
        (b) => /合集/.test(b.textContent || '') && b.querySelector('._scroll_hqe7u_105')
      );
      if (!block) return { picker: false };
      const box = block.querySelector('._scroll_hqe7u_105');
      const rows = [...box.querySelectorAll('div,label,li')].filter((el) => {
        const t = String(el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && t && t.length <= 80 && !el.querySelector('input[type="text"]');
      });
      const hits = rows.filter((el) => String(el.textContent || '').trim() === wantName);
      hits.sort((a, b) => a.textContent.length - b.textContent.length);
      const hit = hits[0];
      if (hit) {
        const inp = hit.querySelector('input[type="checkbox"]') || hit.closest('label')?.querySelector('input[type="checkbox"]');
        if (inp && !inp.checked) hit.click();
        const r = hit.getBoundingClientRect();
        return { picker: true, found: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return { picker: true, found: false, texts: rows.slice(0, 10).map((e) => String(e.textContent || '').trim()) };
    }, want)
    .catch(() => ({ picker: false, found: false }));
  if (!picked.picker) {
    await setWeiboVideoSwitch(page, '合集', false, { step, timeoutMs }).catch(() => {});
    return { ok: false, status: 'unverified', reason: 'collection_picker_not_found' };
  }
  if (!picked.found) {
    await setWeiboVideoSwitch(page, '合集', false, { step, timeoutMs }).catch(() => {});
    return { ok: false, status: 'unverified', reason: 'collection_not_found', diag: { options: picked.texts || [] } };
  }
  await wbClickAt(page, picked, `选择合集:${want}`, step);
  await humanDelay(500, 900, step);
  const verified = await page
    .evaluate((wantName) => {
      const block = [...document.querySelectorAll('div._gap1_hqe7u_163')].find(
        (b) => /合集/.test(b.textContent || '') && b.querySelector('._scroll_hqe7u_105')
      );
      if (!block) return false;
      return [...block.querySelectorAll('div,label,li')].some((el) => {
        const t = String(el.textContent || '').trim();
        const cb = el.querySelector?.('input[type="checkbox"]') || el.closest?.('label')?.querySelector('input[type="checkbox"]');
        return t === wantName && cb && cb.checked;
      }) || block.querySelector('input[type="text"]')?.value === wantName;
    }, want)
    .catch(() => false);
  if (!verified) {
    await setWeiboVideoSwitch(page, '合集', false, { step, timeoutMs }).catch(() => {});
    return { ok: false, status: 'unverified', reason: 'collection_readback_mismatch' };
  }
  return { ok: true, status: 'applied', actual: want };
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
(globalThis.__OP_NO_AUTORUN ? null : runDriver(async () => {
  // 自动化闸门：平台脚本开头必须调，防止「不小心」给 manual 平台跑自动化
  assertAutoAllowed('weibo');

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.video && job.assets?.video?.path) args.video = job.assets.video.path;
    if (!args.cover && (job.assets?.cover_3x4 || job.assets?.cover)) args.cover = job.assets.cover_3x4 || job.assets.cover;
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (args.category === undefined && job.fields?.category !== undefined) args.category = job.fields.category || '';
    if (args.sub === undefined && job.fields?.sub !== undefined) args.sub = job.fields.sub || '';
    if (args.sourceType === undefined && job.fields?.source_type !== undefined) args.sourceType = job.fields.source_type;
    if (args.contentDeclaration === undefined && job.fields?.content_declaration !== undefined) {
      args.contentDeclaration = job.fields.content_declaration;
    }
    // R11-D2：reprint 声明的平台额外必填「转载来源」（≥2 字）
    if (args.reprintSource === undefined && job.fields?.reprint_source !== undefined) {
      args.reprintSource = job.fields.reprint_source;
    }
    // R11（R11-01）：允许剪辑 / 关联原视频 switch —— 契约转正，驱动本期只读回读
    if (args.visibility === undefined && job.fields?.visibility !== undefined) args.visibility = job.fields.visibility;
    if (args.subtitles === undefined && job.fields?.subtitles !== undefined) {
      const baseDir = job.job_file ? path.dirname(path.dirname(job.job_file)) : '';
      const raw = job.fields.subtitles;
      if (typeof raw === 'object' && raw !== null) {
        const sp = String(raw.path || raw.file || '').trim();
        args.subtitles = { ...raw, path: sp && !path.isAbsolute(sp) && baseDir ? path.join(baseDir, sp) : sp };
      } else {
        const sp = String(raw || '').trim();
        args.subtitles = sp && !path.isAbsolute(sp) && baseDir ? path.join(baseDir, sp) : sp;
      }
    }
    if (args.collection === undefined && job.fields?.collection !== undefined) args.collection = job.fields.collection;
    if (args.allowClip === undefined && job.fields?.allow_clip !== undefined) args.allowClip = job.fields.allow_clip;
    if (args.relatedOriginal === undefined && job.fields?.related_original !== undefined) {
      args.relatedOriginal = job.fields.related_original;
    }
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    if (args.aiHighlight === undefined && job.fields?.ai_highlight !== undefined) args.aiHighlight = job.fields.ai_highlight;
    if (args.autoPublish === undefined && args['auto-publish'] === undefined) {
      args.autoPublish = job.allowed_endpoint === 'auto_publish';
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  // ── 防重复发布闸门（在开浏览器/上传之前）─────────────────────────────
  const source = requireArg(args, 'source', '源 id（content 工作区固定传 content）');
  const contentKey = args.contentKey || args['content-key'];
  if (!contentKey) {
    throw new Error(
      '[args] 缺少必填参数 contentKey（期目录名#业务线，如 2026-10-21_AI热点速递卡片#video）'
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
  //   台账 status = manual-handoff/published → 人正要点的交割稿，**绝不能碰** → 硬拦
  //   台账 status = pending/failed          → 上次失败留下的残留，重载即清 → 警告后放行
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
  const videoFile = abs(requireArg(args, 'video', 'mp4 绝对路径'));
  const coverFile = abs(requireArg(args, 'cover', '竖版 3:4 封面 PNG 绝对路径'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '正文纯文本文件'));
  const title = args.title ? String(args.title).trim() : '';
  const coverAlt = args.coverAlt ? abs(String(args.coverAlt)) : '';
  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);

  if (!fs.existsSync(videoFile)) throw new Error(`视频文件不存在: ${videoFile}`);
  if (!fs.existsSync(coverFile)) throw new Error(`封面文件不存在: ${coverFile}`);
  if (!fs.existsSync(bodyFile)) throw new Error(`正文文件不存在: ${bodyFile}`);
  if (coverAlt) {
    warn(STEP, '微博视频投稿只支持一张自定义封面，coverAlt 已忽略（不静默丢弃，明确告知）');
  }

  const body = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(body, { step: STEP });
  const videoMb = fs.statSync(videoFile).size / (1024 * 1024);
  if (videoMb > 48) {
    warn(
      STEP,
      `视频 ${videoMb.toFixed(1)}MB > 48MB：filechooser 通道可能失败，` +
        `且微博对大文件会**静默失败且不报错**（publish-kit 2026-09-28 实证）。建议先压到 ≤35MB。`
    );
  }
  log(
    STEP,
    `物料就绪：视频 ${videoMb.toFixed(1)}MB + 封面 ${path.basename(coverFile)} + 正文 ${body.length} 字` +
      (title ? ` + 标题「${title}」` : '')
  );

  // ── 2. 打开空间与页面 ─────────────────────────────────────────────────
  let spaceName = args.space || `${cfg.spacePrefix()}-weibo-video`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（后续轮次用 taskSpace(${task.spaceId}) 恢复）`);

  // 坑位③：关掉遗留微博页，避免草稿恢复机制把旧文复活混进新填单
  await closeStalePages(task, 'weibo\\.com', STEP);

  let page = await getPage(task, 'p1');
  // 关遗留页可能刚好把 p1 关了 → 探一下，不通就另开新页（宁可多一页，也别在死页上填单）
  try {
    await page.url();
  } catch (_) {
    warn(STEP, '复用的 p1 已失效 → 另开新页');
    page = await task.newPage();
  }

  // ── 3. 打开微博视频投稿页 ─────────────────────────────────────────────
  await page.goto(UPLOAD_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => {
    warn(STEP, `打开投稿页有告警（${e.message}），继续等入口出现`);
  });

  // 入口定位（坑位⑥）：文本精确匹配 + 面积最小
  const findUploadEntry = () =>
    page.evaluate(() => {
      const WANT = ['上传视频', '上传视频文件', '选择视频', '上传'];
      const cands = [...document.querySelectorAll('button,a,div,span,label,i')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return WANT.includes(t) && r.width > 5 && r.width < 300 && r.height > 5;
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

  // ⚡ 条件等待：等「上传视频」入口出现 = 页面就绪（顺带当登录态判据）
  const entry = await waitFor(
    async () => {
      const e = await findUploadEntry().catch(() => null);
      return e || null;
    },
    { timeout: 25000, interval: 500, step: STEP }
  ).catch(() => null);

  const url = await page.url();
  if (/passport\.weibo|signin|newlogin/i.test(url)) {
    throw new Error(`微博未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑（本脚本绝不自动登录）。`);
  }
  if (!entry) {
    throw new Error(
      `未找到「上传视频」入口（页面改版？或未登录）。当前 URL: ${url}\n` +
        `请在 ego lite 窗口里确认微博已登录，再重跑。`
    );
  }
  log(STEP, `微博视频投稿页已开：${url} ✓ 「${entry.text}」入口 ${JSON.stringify(entry)}`);

  // ── 4. 交割护栏 ───────────────────────────────────────────────────────
  // 台账已判过「有没有待人点的交割稿」，这里 DOM 里再有文字只可能是上次失败的残留
  await fillGuard(page, { threshold: 10, force, soft: true });

  // ── 5. 上传视频（点入口 + 原生 filechooser，坑位④）────────────────────
  // ⚠️ 2026-10-22 content 实测：点「上传视频」入口**偶发唤不起文件选择器**
  //   （坐标与成功那轮完全一致，filechooser 等 20s 超时）—— 页面刚渲染完时
  //   一次点击可能被吞。所以：**最多重试 3 次**，每次重新取入口坐标再点。
  let chooser = null;
  for (let attempt = 1; attempt <= 3 && !chooser; attempt++) {
    const cur = await page.evaluate(() => {
      const cands = [...document.querySelectorAll('span,div,button,a')].filter((e) => {
        const t = (e.textContent || '').trim();
        if (t !== '上传视频') return false;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!cands.length) return null;
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const r = cands[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    const target = cur || entry;
    const chooserPromise = page.waitForFileChooser({ timeout: 12000 }).catch(() => null);
    await humanDelay(300, 800, STEP);
    await page.mouse.click(target.x, target.y, { label: '打开微博视频上传' });
    chooser = await chooserPromise;
    if (!chooser) {
      warn(STEP, `第 ${attempt} 次点「上传视频」没唤起文件选择器，重试`);
      await humanDelay(800, 1600, STEP);
    }
  }
  if (!chooser) {
    throw new Error(
      `点「上传视频」入口 3 次都没唤起文件选择器（微博投稿页偶发吞点击）。\n` +
        `请在 ego lite 窗口里手动点一次「上传视频」确认入口还在，再重跑。`
    );
  }
  await chooser.setFiles([slash(videoFile)]);
  log(STEP, `视频已提交（filechooser 路径，${videoMb.toFixed(1)}MB），等待上传完成…`);

  // ── 7. 投稿表单必填项：类型=原创 / 内容声明 / 标题 ──────────────────────
  const inForm = await page
    .evaluate(() => /类型|内容声明/.test((document.body.innerText || '').replace(/\s+/g, ' ')))
    .catch(() => false);
  if (!inForm) {
    warn(STEP, '未检出投稿表单（「类型/内容声明」不在页面上），可能仍在转码或页面改版');
  }

  // 7.1 类型：仅当显式指定 source_type ('original' | 'recreate') 时点选，未传绝不代勾「原创」
  const explicitSourceType = args.sourceType !== undefined && args.sourceType !== null ? String(args.sourceType).trim().toLowerCase() : '';
  const wantSourceLabel = explicitSourceType === 'original' ? '原创' : explicitSourceType === 'recreate' ? '二创' : '';
  let sourceTypeApplied = false;
  if (!wantSourceLabel) {
    log(STEP, 'source_type 未显式指定 → 跳过「类型」，绝不硬编码代选「原创」（请人工确认）');
    fieldsReport.skippedUnset('source_type', 'unset');
  } else {
    const ori = await page.evaluate((targetLabel) => {
      const cands = [...document.querySelectorAll('[class*="radio"], [class*="Radio"], label, span, div')].filter(
        (el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return t === targetLabel && r.width > 4 && r.height > 4 && r.y >= 0 && r.y < window.innerHeight;
        }
      );
      if (!cands.length) return null;
      const el = cands[cands.length - 1];
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, n: cands.length };
    }, wantSourceLabel);
    if (!ori) {
      warn(STEP, `未找到「${wantSourceLabel}」选项，发布前请人工确认「类型」`);
      fieldsReport.failed('source_type', job?.field_sources?.source_type || 'args', wantSourceLabel, 'not_found', 'option_not_found');
    } else {
      await page.mouse.click(ori.x, ori.y, { label: `选择类型=${wantSourceLabel}` });
      await humanDelay(400, 900, STEP);
      sourceTypeApplied = true;
      log(STEP, `类型已选「${wantSourceLabel}」`);
      fieldsReport.applied('source_type', job?.field_sources?.source_type || 'args', explicitSourceType, wantSourceLabel);
    }
  }

  // 7.2 内容声明（独立必填项，坑位⑨）
  // ⚠️ 2026-10-22 content 实测订正（publish-kit 的旧判据在这条通道上**恒失败**）：
  //   ① 触发器文案**变了**：视频投稿页当前是「请进行内容声明（必填）」，
  //      而 publish-kit 找的是「含AI生成内容」/ 精确等于「内容声明」→ 找不到触发器。
  //   ② 触发器元素是 `span.woo-pop-ctrl`（与首页九宫格那套同类），
  //      内层还有一层 `[class*="triggerText"]`。
  //   ③ 面板容器 class 是 `woo-pop-wrap _pop_*`（**不含** `_panel_`），
  //      publish-kit 按 `[class*="_panel_"]` 找面板 → 找不到。
  //   ④ 面板选项（实测原文）：必选 / 我的内容无需声明 / 内容为转载 / **含AI生成内容** /
  //      含虚构演绎内容 / 个人观点，仅供参考 / 内容含营销信息 / **确定**
  //   ⑤ 打开面板用**页面内 el.click()**（publish-kit 教训：坐标点会因滚动漂移点空，
  //      面板被 outside-click 关掉而值没提交 —— 与点「确定」关闭长得一样，极易误判）
  //   ⑥ 唯一可靠判据仍是**面板里的单选态**（选项带 `checkActive`）
  //  ⚠️ R9 D-13b：显式 content_declaration 此前被完全无视（wantDeclare 只看 config 默认 +
  //     noDeclare），结果既不进清单、显式值与 config 默认在清单上不可辨。现在：
  //     · 显式给值（args.contentDeclaration / job.fields.content_declaration）→ 以它的值为准；
  //     · 没给 → 维持 config 默认（declareAi）；
  //     · 结果以自己的名字（content_declaration）进清单，source 标 'job'/'args'（显式）或 'config'（默认）。
  //  ⚠️ R11（R10 #2 / R11-01）：页面必填 6 枚举全部可选（R10 实测面板选项原文），
  //     契约 id → 页面文案映射如下；显式值才代选，config 默认路径仍只走 ai。
  const DECL_PAGE_LABELS = {
    none: '我的内容无需声明',
    ai: '含AI生成内容',
    reprint: '内容为转载',
    fiction: '含虚构演绎内容',
    personal_view: '个人观点，仅供参考',
    marketing: '内容含营销信息',
  };
  const explicitContentDecl =
    args.contentDeclaration !== undefined && args.contentDeclaration !== null && String(args.contentDeclaration).trim() !== ''
      ? String(args.contentDeclaration).trim()
      : null;
  // 显式给了契约不认识的值：不猜面板选项，如实记 failed（validator 层 enum 也会先拦）
  const unsupportedDecl = explicitContentDecl && !DECL_PAGE_LABELS[explicitContentDecl] ? explicitContentDecl : null;
  const wantDeclare = unsupportedDecl
    ? false
    : explicitContentDecl
      ? true
      : cfg.declareAi() && !args.noDeclare;
  // 声明结果状态（供收尾 fieldsReport 用；显式 vs config 默认在清单上可辨 —— D-13b）
  const contentDeclState = {
    requested: Boolean(explicitContentDecl) || (cfg.declareAi() && !args.noDeclare),
    explicit: explicitContentDecl,
    source: explicitContentDecl ? (job?.field_sources?.content_declaration ? 'job' : 'args') : 'config',
    ok: false,
    label: '',
    why: '',
  };
  // R11-D2：reprint 声明的平台额外必填「转载来源」回读一致时的值（收尾清单用）
  let reprintSourceFilled = '';
  const wantDeclLabel = unsupportedDecl ? '' : explicitContentDecl ? DECL_PAGE_LABELS[explicitContentDecl] : cfg.declareAi() && !args.noDeclare ? DECL_PAGE_LABELS.ai : '';
  if (unsupportedDecl) {
    contentDeclState.why = `unsupported_declaration_value（${unsupportedDecl}；契约枚举: ${Object.keys(DECL_PAGE_LABELS).join('/')}）`;
    warn(STEP, `content_declaration=${unsupportedDecl} 不在契约枚举里，驱动不猜面板选项 —— ${contentDeclState.why}`);
  }
  if (wantDeclare && wantDeclLabel) {
    // RT-D13：面板检测锚改为「选项按钮簇」（新 UI 面板初开只有选项按钮，无「确定」）——
    // domsDeclSnapshot/domsDeclClick/domsDeclFillReprint 是模块级页面原语（自包含，
    // page.evaluate(fn, arg) 直跑），离线测试可按注入原语 mock 全流程。
    const DECL_LABEL_LIST = Object.values(DECL_PAGE_LABELS);
    /** 面板快照：选项簇锚 + 单选态 + 触发器文案 + 转载来源输入框 + 「确定」按钮数 */
    const peekPanel = () =>
      page.evaluate(domsDeclSnapshot, DECL_LABEL_LIST).catch(() => ({ found: false }));

    /** 面板内动作：click=点某个文案的项/「确定」；active=读当前单选态+触发器 */
    const inPanel = async (action, want) => {
      if (action === 'active') {
        const s = await peekPanel();
        if (!s || !s.found) return { ok: false, why: 'no panel' };
        return { ok: true, active: s.active || [], trig: s.trig || '' };
      }
      if (action === 'click') {
        return page
          .evaluate(domsDeclClick, want)
          .catch((e) => ({ ok: false, why: 'click_error: ' + String(e?.message || e).slice(0, 60) }));
      }
      return { ok: false, why: 'unknown action' };
    };

    /** 点开面板（页面内 el.click，不用坐标）。R11-D2：文案过滤扩到 6 枚举，重开/回读都能找到触发器 */
    const clickTrigger = () =>
      page.evaluate(() => {
        const cands = [...document.querySelectorAll('span.woo-pop-ctrl, [class*="triggerText"]')].filter((e) => {
          const t = (e.textContent || '').trim();
          if (!/内容声明|AI生成|无需声明|虚构演绎|内容为转载|个人观点|营销信息/.test(t)) return false;
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!cands.length) return false;
        cands.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        cands[0].click();
        return true;
      });

    // 目标选项文案：显式值映射到页面原文；config 默认路径兼容首页九宫格旧词「内容由AI生成」
    const OPTION_TEXTS =
      explicitContentDecl && DECL_PAGE_LABELS[explicitContentDecl]
        ? [DECL_PAGE_LABELS[explicitContentDecl]]
        : ['含AI生成内容', '内容由AI生成'];

    // R11-D2：面板开/关等待（选值流程的时序原语，供 runDeclarationFlow 注入）。
    // RT-D13：支持 timeoutMs 覆盖（即选即生效路径用短窗）。
    const waitForPanel = async (mode, o = {}) => {
      const t0 = Date.now();
      const timeout = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 8000;
      while (Date.now() - t0 < timeout) {
        const s = await inPanel('active', '').catch(() => ({ ok: false }));
        if (mode === 'open') {
          if (s.ok) return s;
        } else if (!s.ok) {
          return { ok: true };
        }
        await humanDelay(400, 700, STEP);
      }
      return mode === 'open'
        ? { ok: false, why: `panel_not_open（${Math.round(timeout / 1000)}s 内未展开）` }
        : { ok: false, diag: `确定后 ${Math.round(timeout / 1000)}s 面板仍未关闭` };
    };
    // R11-D2：reprint 的平台额外必填「转载来源」（≥2 字，R11-01 toast 实测）——
    // 只在 publish.json/args 显式给了 reprint_source 时代填（React 受控组件走原生 setter + 事件）；
    // 没给 → 如实放弃并收起面板（不硬闯：点「确定」必被「转载来源最少要输入 2 个字」拦住）。
    const fillReprintSource = async () => {
      const srcWanted = String(args.reprintSource ?? job?.fields?.reprint_source ?? '').trim();
      if (!srcWanted) {
        return {
          ok: false,
          why: 'reprint_source_missing（平台对「内容为转载」额外必填「转载来源」≥2 字；publish.json 未提供 reprint_source → 驱动不代填不硬闯，转人工）',
        };
      }
      const filled = await page.evaluate(domsDeclFillReprint, srcWanted).catch((e) => ({
        ok: false,
        why: 'reprint_source_fill_error: ' + String(e?.message || e).slice(0, 60),
      }));
      if (!filled.ok) return filled;
      if (filled.value !== srcWanted) {
        return {
          ok: false,
          why: `reprint_source_readback_mismatch（读回 ${JSON.stringify(String(filled.value).slice(0, 30))}）`,
        };
      }
      reprintSourceFilled = srcWanted;
      log(STEP, `转载来源已填（${srcWanted.length} 字，面板内回读一致 ✓）`);
      return { ok: true, len: srcWanted.length };
    };
    // 收起声明面板（fillReprintSource 放弃时用，别让面板遮住标题/封面的入口）
    const closePanel = async () => {
      await page.keyboard.press('Escape').catch(() => {});
      await humanDelay(300, 600, STEP);
      const s = await inPanel('active', '').catch(() => ({ ok: false }));
      if (s.ok) {
        await clickTrigger().catch(() => {});
        await humanDelay(500, 900, STEP);
      }
    };

    const picked = await runDeclarationFlow({
      optionTexts: OPTION_TEXTS,
      inPanel,
      clickTrigger,
      waitForPanel,
      fillReprintSource,
      closePanel,
      peekPanel,
      delay: (min, max) => humanDelay(min, max, STEP),
      log: (m) => log(STEP, m),
    });

    if (picked.ok) {
      log(STEP, `内容声明已选「${wantDeclLabel}」✓（严格回读确认：${picked.via === 'trigger' ? '触发器最终文案' : '面板单选态'}）`);
      contentDeclState.ok = true;
      contentDeclState.label = wantDeclLabel;
    } else {
      // NOTE: runtime's warn() also writes to the result file -> the
      //   orchestrator can surface it as a gap. console.error gets swallowed.
      contentDeclState.why = picked.diag;
      warn(
        STEP,
        `内容声明**未选中**（${picked.diag}）——微博必填项，发送前请人工在下拉里选「${wantDeclLabel}」`
      );
    }
  } else if (!unsupportedDecl) {
    log(STEP, 'declare_ai = false 或 noDeclare，跳过内容声明（AI 视频不声明会被平台拦）');
  }

  // 7.3 标题（坑位⑫）：有独立标题框就填框，正文不再带标题行
  // RT2-D1b（rt2 重测 r11-01/01b/01d 观察）：声明面板失败滞留 / 上传未完成时表单可能尚未
  //   展开，立刻定位填写 → 回读为空。改为：① 要填标题时先等「可见标题框」出现（表单展开
  //   信号，12s 上限）；② 回读不一致重试一次（重定位 + 重新聚焦键入，Ctrl+A 清空保证幂等，
  //   maxlength 截断除外——重试救不了超长）；③ 仍不一致才如实 warn —— 不掩盖失败。
  const locateTitleField = () =>
    page.evaluate(() => {
      const cands = [...document.querySelectorAll('input[placeholder*="标题"], input[maxlength="30"]')].filter(
        (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 8;
        }
      );
      if (!cands.length) return null;
      const el = cands[0];
      const r = el.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        maxlength: el.getAttribute('maxlength'),
        placeholder: el.getAttribute('placeholder') || '',
      };
    });

  let titleField = null;
  if (title) {
    // 表单展开信号 = 可见标题框出现（上传中 / 面板滞留期间它还没渲染；r11-01c 9.6s 完成上传）
    const t0 = Date.now();
    while (!titleField && Date.now() - t0 < 12000) {
      titleField = await locateTitleField().catch(() => null);
      if (!titleField) await sleep(500);
    }
    if (!titleField) {
      warn(STEP, '等待 12s 仍未见可见标题框（表单未展开或改版）→ 标题退回并入正文首行，发布前请人工核对');
    }
  }
  let titleFieldFilled = false;
  if (title && titleField) {
    const fillTitleOnce = async (tf) => {
      // 先点进去清空（投稿页可能残留草稿），再填标题
      await page.mouse.click(tf.x, tf.y, { label: '聚焦微博标题框' });
      await humanDelay(200, 500, STEP);
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      await page.keyboard.insertText(title);
      await humanDelay(400, 900, STEP);
      return page.evaluate(() => {
        // 与定位口径一致（取第一个「可见的」标题输入框），别读错元素
        const el = [...document.querySelectorAll('input[placeholder*="标题"], input[maxlength="30"]')].find(
          (x) => {
            const r = x.getBoundingClientRect();
            return r.width > 20 && r.height > 8;
          }
        );
        return el ? el.value : '';
      });
    };
    let v = await fillTitleOnce(titleField);
    titleFieldFilled = true;
    const overMaxlength = titleField.maxlength && title.length > Number(titleField.maxlength);
    if (v !== title && !overMaxlength) {
      // RT2-D1b：重试一次（重定位 + 重新聚焦键入）；仍不一致 → 下方如实 warn，不掩盖
      warn(STEP, `标题首次回读不一致（读回 ${JSON.stringify(v)}，期望 ${JSON.stringify(title)}）→ 重试一次`);
      const tf2 = await locateTitleField().catch(() => null);
      if (tf2) {
        await humanDelay(800, 1500, STEP);
        v = await fillTitleOnce(tf2);
      }
    }
    if (v !== title) {
      warn(
        STEP,
        `标题回读不一致（读回 ${JSON.stringify(v)}，期望 ${JSON.stringify(title)}）` +
          (titleField.maxlength ? `；控件 maxlength=${titleField.maxlength}，超长会被截断` : '')
      );
    } else {
      log(STEP, `标题已填「${v}」✓（正文不再重复标题行）`);
    }
  } else if (title) {
    log(STEP, '未找到独立标题框 → 标题退回并入正文首行');
  }

  // ── 8. 填正文（微博正文自动解析 #词 为话题，坑位⑪）──────────────────────
  const composerText = titleFieldFilled ? body : title ? `${title}\n${body}` : body;
  const tags = (composerText.match(/#[^\s#]+/g) || []).map((x) => x.slice(1));

  // composer 只有一个 textarea 时用 page.fill（与图文版 weibo.mjs 同一条已实测的路）；
  // 多个时用坐标点击 + keyboard.insertText（不派发按键，联想面板不会顶替正文）
  const fillComposer = async (text) => {
    const mode = await page.evaluate(() => {
      const all = [...document.querySelectorAll('textarea')];
      // ⚠️ 2026-11-02 实测：微博正文框**只有一个 textarea 但不在视口内** →
      //   page.click 直接报 "element is not visible in the viewport" 失败。
      //   修：可见性判定补 height（高度 0 的隐藏 textarea 不能当 composer）。
      const vis = all.filter((t) => {
        const r = t.getBoundingClientRect();
        return r.width > 40 && r.height > 20;
      });
      if (vis.length === 1 && all.length === 1) return { mode: 'fill' };
      const el = vis.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      })[0];
      if (el) {
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { mode: 'click', x: r.x + Math.min(30, r.width / 2), y: r.y + Math.min(18, r.height / 2) };
      }
      // 没有**可见** composer，但页面里有 textarea → 仍走 fill 通道
      //（多半只是没滚进视口；原来这里直接判 none → 正文永远填不上）
      if (all.length >= 1) return { mode: 'fill' };
      const ed = [...document.querySelectorAll('[contenteditable="true"]')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 40 && r.height > 20;
      })[0];
      if (ed) {
        ed.scrollIntoView({ block: 'center' });
        const r = ed.getBoundingClientRect();
        return { mode: 'click', x: r.x + Math.min(30, r.width / 2), y: r.y + Math.min(18, r.height / 2) };
      }
      return { mode: 'none' };
    });
    if (mode.mode === 'none') throw new Error('未找到 composer 编辑区（textarea / contenteditable）');
    if (mode.mode === 'fill') {
      // ⚠️ 2026-11-02 实测：page.click 对微博正文框太脆（不在视口内 → 超时失败）。
      //   三级回落：page.fill（**不先 click**）→ evaluate 聚焦 + insertText → 坐标点击 + insertText。
      try {
        await page.fill('loc=css:textarea', text);
        return 'fill';
      } catch (e) {
        warn(STEP, `page.fill 失败（${String((e && e.message) || e).slice(0, 70)}…）→ 回落 evaluate 聚焦 + insertText`);
      }
      try {
        const focused = await page.evaluate(() => {
          const el = document.querySelector('textarea');
          if (!el) return false;
          el.scrollIntoView({ block: 'center' });
          el.focus();
          return document.activeElement === el;
        });
        if (!focused) throw new Error('textarea 聚焦失败');
        await humanDelay(150, 400, STEP);
        await page.keyboard.insertText(text);
        return 'focus';
      } catch (e) {
        warn(STEP, `evaluate 聚焦失败（${String((e && e.message) || e).slice(0, 70)}…）→ 回落坐标点击 + insertText`);
      }
    }
    // 坐标点击 + insertText（不派发按键，联想面板不会顶替正文）；兼容 contenteditable
    const pos = await page.evaluate(() => {
      const pool = [
        ...document.querySelectorAll('textarea'),
        ...document.querySelectorAll('[contenteditable="true"]'),
      ].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 40 && r.height > 20;
      });
      const el = pool.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      })[0];
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + Math.min(30, r.width / 2), y: r.y + Math.min(18, r.height / 2) };
    });
    if (!pos) {
      // 最后兜底：把值直接写进第一个 textarea 并派发 input/change（React 受控组件用原生 setter）
      const done = await page.evaluate((t) => {
        const el = document.querySelector('textarea');
        if (!el) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, t);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }, text);
      if (done) {
        warn(STEP, '正文走「直接写值 + 派发事件」兜底通道 —— 发布前请人工核对正文是否完整');
        return 'dom';
      }
      throw new Error('未找到 composer 编辑区（textarea / contenteditable）');
    }
    await page.mouse.click(pos.x, pos.y, { label: '聚焦微博正文框' });
    await humanDelay(200, 500, STEP);
    await page.keyboard.insertText(text);
    return 'click';
  };

  const fillMode = await fillComposer(composerText);
  const expectLen = composerText.trim().length;
  // ⚡ 条件等待：正文真正落进 textarea 就继续
  await waitFor(
    async () => {
      const c = await readComposer(page).catch(() => null);
      if (!c) return null;
      const n = c.value.trim().length;
      return n >= expectLen * 0.9 ? n : null;
    },
    { timeout: 15000, interval: 300, step: STEP }
  ).catch((e) => {
    warn(STEP, `正文长度未在 15s 内达标（${e.message.slice(0, 80)}）→ 按实际回读继续，但会核对长度`);
  });
  const filled = await readComposer(page);
  const filledLen = filled ? filled.value.trim().length : 0;
  log(STEP, `正文已填 ${filledLen} 字（方式=${fillMode}，期望 ${expectLen}）`);
  if (filledLen < 50) {
    throw new Error(`composer 回读 len=${filledLen}，文字未落表单（宁可不交割，也不给用户一份空稿）`);
  }
  if (filledLen < expectLen * 0.9) {
    warn(
      STEP,
      `正文 ${filledLen} 字 < 期望 ${expectLen} 字 —— 平台可能截断或改写了正文，**发布前请人工核对截图**`
    );
  }

  // 联想面板：微博正文自动解析话题，若弹出候选面板就点空白收起（不逐 tag 点选，见坑位⑪）
  if (tags.length) {
    const open = await suggestOpen(page, tags).catch(() => false);
    if (open) {
      const blank = await clickBlank(page, filled ? filled.rect : null);
      log(STEP, `联想面板已弹 → 点空白收起（${blank ? JSON.stringify(blank) : '没找到安全空白点'}）`);
      await humanDelay(400, 900, STEP);
    } else {
      log(STEP, '联想面板未弹（微博直接解析 #词 为话题）');
    }
  }
  const filled2 = await readComposer(page);
  const len2 = filled2 ? filled2.value.trim().length : 0;
  if (len2 < filledLen * 0.5) {
    throw new Error(
      `正文回读几乎归零（${filledLen} → ${len2} 字）——收起联想面板时误伤了正文。请人工核对页面后再发布。`
    );
  }
  if (len2 < filledLen * 0.9) {
    warn(STEP, `正文回读变短（${filledLen} → ${len2} 字）——收起面板可能误伤了正文，请人工核对截图`);
  }
  await shot(page, `weibo-video-${Date.now()}-body`);

  // ── 9. 分类频道（坑位⑩；R11 选择性执行收敛 F-6：显式值才动，config 兜底默认关闭）──
  //   频道值本身仍待 owner 提供（红线#3：无值不猜）—— 驱动只在显式给值时才碰下拉。
  let channel = args.category || args.channel || '';
  let channelSub = args.sub || null;
  if (!channel) {
    const cfgChannel = cfg.hint('weibo', 'channel_hint');
    if (cfgChannel) {
      if (cfg.legacyFallbackEnabled()) {
        channel = cfgChannel;
        channelSub = channelSub || cfg.hint('weibo', 'channel_sub') || null;
      } else {
        cfg.warnFallbackDisabled('weibo', 'channel_hint', cfgChannel, '微博视频分类频道');
      }
    }
  }
  {
    const pick = async (cls, text) =>
      page.evaluate(
        ({ cls, text }) => {
          const vis = (el) => el && el.offsetParent !== null;
          const el = [...document.querySelectorAll(`[class*="${cls}"]`)]
            .filter(vis)
            .find((e) => (e.textContent || '').trim() === text);
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'nearest' });
          const r = el.getBoundingClientRect();
          return {
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            inView: r.height > 4 && r.top >= 0 && r.bottom <= window.innerHeight,
          };
        },
        { cls, text }
      );
    const listLv = (cls) =>
      page.evaluate(
        (c) =>
          [
            ...new Set(
              [...document.querySelectorAll(`[class*="${c}"]`)]
                .filter((e) => e.offsetParent !== null)
                .map((e) => (e.textContent || '').trim())
                .filter(Boolean)
            ),
          ],
        cls
      );
    const readDisplay = () =>
      page.evaluate(() => {
        const vis = (el) => el && el.offsetParent !== null;
        const lab = [...document.querySelectorAll('*')].find(
          (el) => vis(el) && el.childElementCount === 0 && (el.textContent || '').trim() === '分类'
        );
        const row = lab && lab.parentElement;
        const sel = row && [...row.querySelectorAll('[class*="wbpro-select"]')].filter(vis)[0];
        const val = sel && sel.querySelector('.woo-box-item-flex');
        return val ? (val.textContent || '').trim().slice(0, 40) : null;
      });

    try {
      // 没配频道值（且不是诊断模式）= 不碰分类控件 + 明确告警（绝不留下展开的下拉菜单，更绝不 return 退出整段 IIFE）
      //   R11 注：config 有值但未显式启用时 warnFallbackDisabled 已在上方提示过，这里只对「真没配」再提示。
      if (!args['list-channels'] && !channel) {
        if (!cfg.hint('weibo', 'channel_hint')) {
          cfg.warnSkipped('weibo', 'channel_hint', '微博分类频道');
        }
        // R11-D3（R11-01b/01c 实测）：没动分类控件也要把 category/sub **显式**记 skipped_unset，
        // 否则 finalize 兜底按 required_fields 把它们标成无意义的 unverified missing_readback。
        fieldsReport.skippedUnset('category', 'unset');
        fieldsReport.skippedUnset('sub', 'unset');
      } else {
        // 打开一级面板
        const opener = await page.evaluate(() => {
          const vis = (el) => el && el.offsetParent !== null;
          const lab = [...document.querySelectorAll('*')].find(
            (el) => vis(el) && el.childElementCount === 0 && (el.textContent || '').trim() === '分类'
          );
          const row = lab && lab.parentElement;
          const sel = row && [...row.querySelectorAll('[class*="wbpro-select"]')].filter(vis)[0];
          if (!sel) return null;
          sel.scrollIntoView({ block: 'center' });
          const r = sel.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 20) };
        });
        if (!opener) throw new Error('分类控件未定位（表单未展开？）');
        await page.mouse.click(opener.x, opener.y, { label: '打开微博分类频道' });
        await sleep(1500);

        // ── 诊断模式：只列频道清单，不选（用来定 channel_hint 的值）────────────
        if (args['list-channels']) {
          const want = typeof args['list-channels'] === 'string' ? args['list-channels'] : '';
          const lv1 = await listLv('_item1_');
          if (!want) {
            console.log(`  一级频道清单（${lv1.length}）：${lv1.join(' / ')}`);
            console.log('  用法：--list-channels "<一级频道>" 可再列它的二级清单');
            return;
          }
          const p = await pick('_item1_', want);
          if (!p) throw new Error(`一级频道「${want}」不在清单里（现有: ${lv1.join('/')}）`);
          await page.mouse.click(p.x, p.y, { label: `查看 ${want} 的子频道` });
          await sleep(1600);
          const lv2 = await listLv('_item2_');
          console.log(`  一级「${want}」的二级清单（${lv2.length}）：${lv2.join(' / ')}`);
          return;
        }

        let p1 = await pick('_item1_', channel);
        if (!p1) throw new Error(`下拉里没有一级频道「${channel}」`);
        await sleep(500);
        p1 = await pick('_item1_', channel);
        if (!p1 || !p1.inView) throw new Error(`一级频道「${channel}」滚动后仍不在视口内`);
        await page.mouse.click(p1.x, p1.y, { label: `选一级频道 ${channel}` });
        await sleep(1600);

        const lv2 = await listLv('_item2_');
        let clicked2 = null;
        if (channelSub) {
          let p2 = await pick('_item2_', channelSub);
          if (!p2) throw new Error(`二级「${channelSub}」不在一级「${channel}」的子列表（现有: ${lv2.join('/')}）`);
          await sleep(400);
          p2 = await pick('_item2_', channelSub);
          if (!p2 || !p2.inView) throw new Error(`二级「${channelSub}」滚动后仍不在视口内`);
          await page.mouse.click(p2.x, p2.y, { label: `选二级频道 ${channelSub}` });
          clicked2 = channelSub;
          await sleep(1600);
        } else if (lv2.length === 1) {
          const p2 = await pick('_item2_', lv2[0]);
          if (p2 && p2.inView) {
            await page.mouse.click(p2.x, p2.y, { label: `选二级频道 ${lv2[0]}` });
            clicked2 = lv2[0];
            await sleep(1600);
          }
        } else if (lv2.length > 1) {
          throw new Error(
            `一级「${channel}」下有 ${lv2.length} 个二级子项（${lv2.join('/')}），未指定二级不盲选 —— 请显式指定`
          );
        }

        const back = await readDisplay();
        const expect = [channelSub, channel].filter(Boolean);
        const ok = !!back && back.length >= 2 && expect.some((e) => back === e || e.includes(back) || back.includes(e));
        if (ok) {
          log(STEP, `分类频道已选（${channel}${clicked2 ? ' / ' + clicked2 : ''}，控件回读: ${back}）✓`);
          fieldsReport.applied('category', job?.field_sources?.category || 'args', channel, back);
          if (channelSub) fieldsReport.applied('sub', job?.field_sources?.sub || 'args', channelSub, back);
          else fieldsReport.skippedUnset('sub', 'unset');
        } else {
          warn(STEP, `分类频道回读未确认（控件显示: ${JSON.stringify(back)}）——发布前请人工核对`);
          fieldsReport.unverified('category', job?.field_sources?.category || 'args', channel, `readback=${JSON.stringify(back)}`);
          if (channelSub) fieldsReport.unverified('sub', job?.field_sources?.sub || 'args', channelSub, `readback=${JSON.stringify(back)}`);
        }
      }
    } catch (e) {
      warn(STEP, `分类频道填写失败（${e.message}）——转人工，发布前请在表单手选「${channel}」`);
      if (channel) fieldsReport.failed('category', job?.field_sources?.category || 'args', channel, 'failed', e.message);
      if (channelSub) fieldsReport.failed('sub', job?.field_sources?.sub || 'args', channelSub, 'failed', e.message);
    }
  }

  // ── 6a-2. 开启「AI 高光片段」+ 确认默认「全域分发」（2026-12-19 用户需求）──
  const wantAiHighlight = args.aiHighlight === true || args.aiHighlight === 'true';
  let aiHighlightApplied = false;
  let aiHighlightDetail = '';
  if (wantAiHighlight) {
    try {
      const readHighlightSwitch = () =>
        page.evaluate(() => {
          const labels = [...document.querySelectorAll('div, span, label')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return /开启\s*AI\s*高光片段|AI高光片段/.test(t) && t.length < 60 && r.width > 20 && r.height > 8 && r.height < 60;
          });
          // 取面积最小、最贴近文案的节点，再向上找包含唯一 label.woo-switch-main 的同行容器
          labels.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          const label = labels[0];
          if (!label) return { found: false };
          let row = label;
          let swLabel = null;
          while (row && row !== document.body) {
            const cands = [...row.querySelectorAll('label.woo-switch-main')];
            if (cands.length === 1 && row.getBoundingClientRect().height < 90) {
              swLabel = cands[0];
              break;
            }
            if (cands.length > 1) break;
            row = row.parentElement;
          }
          if (!swLabel) return { found: false };
          swLabel.scrollIntoView({ block: 'center', inline: 'center' });
          const inp = swLabel.querySelector('input.woo-switch-input, input[type="checkbox"]');
          const shadow = swLabel.querySelector('.woo-switch-shadow, [role="switch"]');
          const isOn = inp
            ? Boolean(inp.checked)
            : Boolean(shadow && /woo-switch-checked|checked|active/i.test(String(shadow.className || '')));
          const r = swLabel.getBoundingClientRect();
          return { found: true, isOn, x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });

      const hlInfo = await readHighlightSwitch();
      if (!hlInfo?.found) {
        aiHighlightDetail = 'highlight_switch_not_found';
        log(STEP, '表单未出现「开启 AI 高光片段」开关（短视频可能不展示）→ 跳过');
      } else {
        let isOn = hlInfo.isOn;
        let distMode = '全域分发';
        if (!isOn) {
          await page.mouse.click(hlInfo.x, hlInfo.y, { label: '开启微博AI高光片段' });
          await humanDelay(700, 1100, STEP);

          // ⚠ 2026-12-19 实测：点「开启AI高光片段」开关后，微博会弹出「开启高光预热」弹窗（.woo-modal-main / _highlightDialog_*），
          //   里面默认选中「全域分发」并有「确认开启」按钮；只有点「确认开启」开关才会变 ON 且遮罩才会关闭！
          const confirmHighlightModal = async () =>
            page.evaluate(() => {
              const dlg =
                [...document.querySelectorAll('.woo-modal-main, [class*="_highlightDialog_"], [role="dialog"]')].find((m) => {
                  const r = m.getBoundingClientRect();
                  const t = m.textContent || '';
                  return r.width > 200 && r.height > 150 && /开启高光预热|高光片段|全域分发/.test(t) && /确认开启/.test(t);
                }) || null;
              if (!dlg) return { modalFound: false };
              // 确认「全域分发」单选已选（默认已选，若未选则点选）
              const optLbl = [...dlg.querySelectorAll('label')].find((l) => /全域分发/.test((l.textContent || '').trim()));
              let distOk = false;
              if (optLbl) {
                const rad = optLbl.querySelector('input[type="radio"]');
                if (rad && !rad.checked) optLbl.click();
                distOk = rad ? Boolean(rad.checked) : /Selected|checked/i.test(String(optLbl.className || ''));
              }
              const confirmBtn = [...dlg.querySelectorAll('button')].find(
                (b) => /^(确认开启|确定|开启)$/.test((b.textContent || '').trim()) && !b.disabled && b.getBoundingClientRect().width > 20
              );
              if (!confirmBtn) return { modalFound: true, clicked: false, distOk };
              const r = confirmBtn.getBoundingClientRect();
              return { modalFound: true, clicked: true, distOk, x: r.x + r.width / 2, y: r.y + r.height / 2, btnText: (confirmBtn.textContent || '').trim() };
            });

          let modalInfo = await confirmHighlightModal();
          if (modalInfo?.modalFound && modalInfo.x) {
            await page.mouse.click(modalInfo.x, modalInfo.y, { label: `确认微博AI高光弹窗(${modalInfo.btnText})` });
            await humanDelay(700, 1100, STEP);
            // 若弹窗仍在，补一次 DOM button.click()
            const still = await confirmHighlightModal();
            if (still?.modalFound) {
              await page
                .evaluate(() => {
                  const dlg = [...document.querySelectorAll('.woo-modal-main, [class*="_highlightDialog_"], [role="dialog"]')].find(
                    (m) => m.getBoundingClientRect().width > 200 && /确认开启/.test(m.textContent || '')
                  );
                  const b = dlg && [...dlg.querySelectorAll('button')].find((x) => /^(确认开启|确定|开启)$/.test((x.textContent || '').trim()));
                  if (b) b.click();
                })
                .catch(() => {});
              await humanDelay(600, 900, STEP);
            }
          }

          const after1 = await readHighlightSwitch();
          isOn = Boolean(after1?.isOn);
          // 无论如何确保不遗留 .woo-modal-mask 阻塞后续「上传封面」
          const leftover = await confirmHighlightModal();
          if (leftover?.modalFound) {
            await page
              .evaluate(() => {
                const dlg = [...document.querySelectorAll('.woo-modal-main, [class*="_highlightDialog_"], [role="dialog"]')].find(
                  (m) => m.getBoundingClientRect().width > 200 && /开启高光预热|全域分发/.test(m.textContent || '')
                );
                const cancel = dlg && [...dlg.querySelectorAll('button')].find((x) => /取消/.test((x.textContent || '').trim()) || /Close/i.test(String(x.className || '')));
                if (cancel) cancel.click();
              })
              .catch(() => {});
            await humanDelay(400, 600, STEP);
          }
        }
        if (isOn) {
          aiHighlightApplied = true;
          aiHighlightDetail = `开启(${distMode})`;
          log(STEP, `AI 高光片段：已${aiHighlightDetail}（弹窗确认 + 开关回读 ON）✓`);
        } else {
          aiHighlightApplied = false;
          aiHighlightDetail = 'switch_still_off_after_click';
          warn(STEP, 'AI 高光片段开关点击后回读仍为 OFF —— 请人工核对');
        }
      }
    } catch (e) {
      aiHighlightDetail = String(e?.message || e).slice(0, 80);
      warn(STEP, `开启 AI 高光片段异常（${aiHighlightDetail}），不影响发布`);
    }
  }

  // ── 6b. 等上传完成（2026-12-17 结构性调整：字段先填，等待挪到字段后）──
  // 等待窗口按体积自适应（publish-kit 2026-09-28）：每 MB 约 +3s，上限 12 分钟。
  const totalTicks = Math.min(240, Math.max(60, Math.ceil(videoMb * 3)));
  const deadline = Date.now() + totalTicks * 3000;
  let uploadVerified = false;
  let tick = 0;
  while (Date.now() < deadline) {
    await sleep(3000);
    tick++;
    const st = await page
      .evaluate(() => {
        const sig = (document.body.innerText || '').replace(/\s+/g, ' ');
        // ⚠️ 2026-12-18 实测：表单底部有「开启 AI 高光片段 · 预估流量+35%」，
        //   若直接用 /\d+\s*%/ 判 uploading 会被「+35%」永久命中导致干等 6 分钟！
        const sigNoPromo = sig.replace(/预估流量\s*[+\-]?\s*\d+(?:\.\d+)?\s*%/g, '');
        const vid = [...document.querySelectorAll('video')].find((v) => (v.currentSrc || v.src || '').length > 0);
        const hasDone = /上传完成|上传成功/.test(sigNoPromo);
        const hasUploading = !hasDone && /上传中|正在上传|已上传\s*\d+(?:\.\d+)?\s*%/.test(sigNoPromo);
        return {
          videoEl: !!vid,
          formUp: /类型|内容声明/.test(sigNoPromo),
          done: hasDone,
          uploading: hasUploading,
          failed: /上传失败/.test(sigNoPromo),
          reset: /拖拽视频到此处也可上传/.test(sigNoPromo),
        };
      })
      .catch(() => null);
    if (!st) continue;
    if (st.failed) throw new Error('微博页面提示上传失败，请人工重试');
    if (st.reset && !st.formUp) {
      throw new Error(
        `微博已静默回到空白上传态（t+${tick * 3}s），上传未生效。当前文件 ${videoMb.toFixed(1)}MB —— ` +
          '微博对大文件会静默失败且不报错，先出上传优化版再重跑'
      );
    }
    if ((st.videoEl || st.formUp) && st.done && !st.uploading) {
      log(STEP, `上传完成（t+${tick * 3}s，${st.videoEl ? 'video 元素有 src' : '表单已展开'}）✓`);
      // 视频已经进了平台（编辑器里有内容、平台可能已存草稿）：之后出错也不能当「什么都没发生」
      markSideEffect('draft');
      uploadVerified = true;
      break;
    }
    if (tick % 5 === 0) {
      log(STEP, `上传中… t+${tick * 3}s（video 有 src: ${st.videoEl} / 表单已展开: ${st.formUp}）`);
    }
  }
  if (!uploadVerified) {
    // [2026-12-17 EP001 实测] 超时不再整单报废：字段已在 7-9 填好，
    // 如实记 unverified（编排层不会写假 filled），人工只需在窗口确认视频。
    warn(
      STEP,
      `微博上传 ${Math.round((totalTicks * 3) / 60)} 分钟内未检出完成正面证据 —— 字段已填好，` +
        '请人工在窗口确认视频是否实际传完（判定有假阳性前科，2026-09-24 两次实证）'
    );
  }


  // ── 9.0 Wave 4C 控件：可见范围 / 开关 / 字幕 / 合集（严格 skip-unset）──────
  await dismissWeiboModalMask(page, STEP).catch(() => {});
  let weiboVisResult = null;
  if (args.visibility === undefined || args.visibility === null || String(args.visibility).trim() === '') {
    fieldsReport.skippedUnset('visibility', 'unset');
  } else {
    weiboVisResult = await setWeiboVideoVisibility(page, args.visibility, { step: STEP });
    if (weiboVisResult.ok) {
      fieldsReport.applied('visibility', job?.field_sources?.visibility || 'args', String(args.visibility), weiboVisResult.actual, weiboVisResult.status || 'applied');
    } else if (weiboVisResult.status === 'failed') {
      fieldsReport.failed('visibility', job?.field_sources?.visibility || 'args', String(args.visibility), 'failed', weiboVisResult.reason);
    } else {
      warn(STEP, `可见范围未确认（${weiboVisResult.reason}）`);
      fieldsReport.unverified('visibility', job?.field_sources?.visibility || 'args', String(args.visibility), weiboVisResult.reason);
    }
  }

  let weiboClipResult = null;
  if (args.allowClip === undefined || args.allowClip === null) {
    fieldsReport.skippedUnset('allow_clip', 'unset');
  } else {
    weiboClipResult = await setWeiboVideoSwitch(page, '允许剪辑', args.allowClip, { step: STEP });
    if (weiboClipResult.ok) {
      fieldsReport.applied('allow_clip', job?.field_sources?.allow_clip || 'args', args.allowClip, weiboClipResult.actual, weiboClipResult.status || 'applied');
    } else if (weiboClipResult.status === 'failed') {
      fieldsReport.failed('allow_clip', job?.field_sources?.allow_clip || 'args', args.allowClip, 'failed', weiboClipResult.reason);
    } else {
      warn(STEP, `允许剪辑未确认（${weiboClipResult.reason}）`);
      fieldsReport.unverified('allow_clip', job?.field_sources?.allow_clip || 'args', args.allowClip, weiboClipResult.reason);
    }
  }

  let weiboRelResult = null;
  if (args.relatedOriginal === undefined || args.relatedOriginal === null) {
    fieldsReport.skippedUnset('related_original', 'unset');
  } else {
    weiboRelResult = await setWeiboVideoSwitch(page, '关联原视频', args.relatedOriginal, { step: STEP });
    if (weiboRelResult.ok) {
      fieldsReport.applied('related_original', job?.field_sources?.related_original || 'args', args.relatedOriginal, weiboRelResult.actual, weiboRelResult.status || 'applied');
    } else if (weiboRelResult.status === 'failed') {
      fieldsReport.failed('related_original', job?.field_sources?.related_original || 'args', args.relatedOriginal, 'failed', weiboRelResult.reason);
    } else {
      warn(STEP, `关联原视频未确认（${weiboRelResult.reason}）`);
      fieldsReport.unverified('related_original', job?.field_sources?.related_original || 'args', args.relatedOriginal, weiboRelResult.reason);
    }
  }

  let weiboSubsResult = null;
  if (args.subtitles === undefined || args.subtitles === null || String(args.subtitles).trim() === '') {
    fieldsReport.skippedUnset('subtitles', 'unset');
  } else {
    const subPath = typeof args.subtitles === 'object' ? (args.subtitles.path || args.subtitles.file || '') : args.subtitles;
    weiboSubsResult = await uploadWeiboVideoSubtitle(page, subPath, { step: STEP });
    if (weiboSubsResult.ok) {
      log(STEP, `字幕上传完成 ✓：${weiboSubsResult.actual}`);
      fieldsReport.applied('subtitles', job?.field_sources?.subtitles || 'args', typeof args.subtitles === 'object' ? args.subtitles : String(args.subtitles), weiboSubsResult.actual, 'setInputFiles+confirm');
    } else if (weiboSubsResult.status === 'failed') {
      warn(STEP, `字幕上传失败（${weiboSubsResult.reason}）`);
      fieldsReport.failed('subtitles', job?.field_sources?.subtitles || 'args', typeof args.subtitles === 'object' ? args.subtitles : String(args.subtitles), 'failed', weiboSubsResult.reason);
    } else {
      warn(STEP, `字幕上传未确认（${weiboSubsResult.reason}）`);
      fieldsReport.unverified('subtitles', job?.field_sources?.subtitles || 'args', typeof args.subtitles === 'object' ? args.subtitles : String(args.subtitles), weiboSubsResult.reason);
    }
  }

  let weiboCollResult = null;
  if (args.collection === undefined || args.collection === null || String(args.collection).trim() === '') {
    fieldsReport.skippedUnset('collection', 'unset');
  } else {
    weiboCollResult = await applyWeiboVideoCollection(page, args.collection, { step: STEP });
    if (weiboCollResult.ok) {
      fieldsReport.applied('collection', job?.field_sources?.collection || 'args', String(args.collection), weiboCollResult.actual, 'collection_selected');
    } else if (weiboCollResult.status === 'failed') {
      fieldsReport.failed('collection', job?.field_sources?.collection || 'args', String(args.collection), 'failed', weiboCollResult.reason);
    } else {
      warn(STEP, `合集未确认（${weiboCollResult.reason}）`);
      fieldsReport.unverified('collection', job?.field_sources?.collection || 'args', String(args.collection), weiboCollResult.reason);
    }
  }
  await dismissWeiboModalMask(page, STEP).catch(() => {});

  // ── 9a. 允许剪辑 / 关联原视频 switch 只读回读（R11-01；R10 实测：允许剪辑默认开）────
  //   保留回读留证；写入与 fieldsReport 已由 9.0 完成。
  let allowClipObserved = weiboClipResult?.ok ? Boolean(weiboClipResult.actual) : null;
  let relatedOriginalObserved = weiboRelResult?.ok ? Boolean(weiboRelResult.actual) : null;
  {
    const readWooSwitchByLabel = (labelText) =>
      page
        .evaluate((want) => {
          const labels = [...document.querySelectorAll('div,span,label')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return t === want && r.width > 10 && r.height > 6;
          });
          labels.sort(
            (a, b) =>
              a.getBoundingClientRect().width * a.getBoundingClientRect().height -
              b.getBoundingClientRect().width * b.getBoundingClientRect().height
          );
          const label = labels[0];
          if (!label) return { found: false };
          let row = label;
          let sw = null;
          while (row && row !== document.body) {
            const cands = [...row.querySelectorAll('label.woo-switch-main')];
            if (cands.length === 1) {
              sw = cands[0];
              break;
            }
            if (cands.length > 1) break;
            row = row.parentElement;
          }
          if (!sw) return { found: false };
          const inp = sw.querySelector('input.woo-switch-input, input[type="checkbox"]');
          const shadow = sw.querySelector('.woo-switch-shadow, [role="switch"]');
          const isOn = inp
            ? Boolean(inp.checked)
            : Boolean(shadow && /woo-switch-checked|checked|active/i.test(String(shadow.className || '')));
          return { found: true, isOn };
        }, labelText)
        .catch(() => ({ found: false }));
    const clip = await readWooSwitchByLabel('允许剪辑');
    if (clip.found) {
      allowClipObserved = Boolean(clip.isOn);
      log(STEP, `允许剪辑开关（只读回读）= ${allowClipObserved ? '开（页面默认）' : '关'}`);
    } else {
      log(STEP, '未读到「允许剪辑」开关（表单未展开或改版）—— 只读观察缺失，不拦流程');
    }
    const rel = await readWooSwitchByLabel('关联原视频');
    if (rel.found) {
      relatedOriginalObserved = Boolean(rel.isOn);
      log(STEP, `关联原视频开关（只读回读）= ${relatedOriginalObserved ? '开' : '关（页面默认）'}`);
    }
  }

  // ── 10. 自定义封面（竖版 3:4，坑位②⑦⑧）───────────────────────────────
  await dismissWeiboModalMask(page, STEP).catch(() => {});
  const locateCoverEntry = async () => {
    await page.evaluate(() => {
      const all = [...document.querySelectorAll('a,div,span,button')].filter(
        (x) =>
          /^(上传封面|本地上传|添加封面|更换封面)$/.test((x.textContent || '').trim()) &&
          x.getBoundingClientRect().width > 0
      );
      if (!all.length) return;
      const el = all.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      })[0];
      el.scrollIntoView({ block: 'center' });
    });
    await sleep(800);
    return page.evaluate(() => {
      const all = [...document.querySelectorAll('a,div,span,button')].filter(
        (x) =>
          /^(上传封面|本地上传|添加封面|更换封面)$/.test((x.textContent || '').trim()) &&
          x.getBoundingClientRect().width > 0
      );
      if (!all.length) return null;
      const el = all.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      })[0];
      const r = el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      // ⚠️ 遮挡检查：误点「删除」会清空整个表单（2026-09-25 实证）
      const top = document.elementFromPoint(cx, cy);
      if (!top || !(el.contains(top) || top.contains(el))) {
        return { misHit: top ? top.tagName + '.' + String(top.className).slice(0, 40) : 'none' };
      }
      return { x: cx, y: cy };
    });
  };

  let coverDone = false;
  for (let attempt = 0; attempt < 2 && !coverDone; attempt++) {
    // R11-D2（R11-01 实测）：声明 toast / 转码浮层会短时遮挡「上传封面」入口
    //（elementFromPoint=BUTTON._option_*）→ 遮挡时等浮层退去再重定位（≤4 轮 ~10s），
    // 不盲点（误点「删除」会清空表单）；多轮仍遮挡才抛错转人工。
    let pos = null;
    for (let round = 0; round < 4; round++) {
      pos = await locateCoverEntry();
      if (pos && !pos.misHit) break;
      if (round < 3) {
        warn(
          STEP,
          `封面入口当前被遮挡（${pos ? pos.misHit : '未定位到入口'}）——等浮层退去后重试（第 ${round + 1}/3 次）…`
        );
        await humanDelay(2500, 4000, STEP);
      }
    }
    if (!pos) {
      throw new Error('「上传封面」入口未找到（表单未展开？或页面改版）');
    }
    if (pos.misHit) {
      throw new Error(
        `封面入口持续被遮挡（elementFromPoint=${pos.misHit}）——禁止盲点：误点「删除」会清空表单。请人工上传封面。`
      );
    }
    try {
      const cp = page.waitForFileChooser({ timeout: 15000 });
      cp.catch(() => {});
      await page.mouse.click(pos.x, pos.y, { label: '打开微博封面上传' });
      const ch = await cp;
      await ch.setFiles([slash(coverFile)]);
      log(STEP, `自定义封面已提交（filechooser 路径）: ${path.basename(coverFile)}`);
      coverDone = true;
    } catch (e) {
      if (attempt === 0) {
        warn(STEP, `filechooser 未触发（${e.message}），重定位入口后重试一次…`);
        continue;
      }
      throw new Error(
        '「上传封面」两次点击均未弹 filechooser。请人工上传封面，勿再驱动本页（绕 UI 直塞 input 会让 cropper 不出现）。'
      );
    }
  }

  // cropper 弹窗确认按钮：先等裁剪弹窗真正出现且预览图就绪，再只点弹窗内的确认按钮
  await sleep(1000);
  const doneBtn = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const modals = [
            ...document.querySelectorAll('.woo-modal-main, .woo-dialog-main, [role="dialog"], [class*="crop"], [class*="modal"], [class*="Modal"]'),
          ].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 200 && r.height > 150 && /完成|确定|保存|裁剪|封面/.test(m.textContent || '');
          });
          const scopes = modals.length ? [modals[modals.length - 1]] : [document];
          for (const sc of scopes) {
            const btns = [...sc.querySelectorAll('button')].filter(
              (x) =>
                /^(完成|Done|确定|保存)$/i.test((x.textContent || '').trim()) &&
                !x.disabled &&
                x.getBoundingClientRect().width > 0
            );
            if (!btns.length) continue;
            const el = btns[btns.length - 1];
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, cls: String(el.className).slice(0, 40) };
          }
          return null;
        })
        .catch(() => null),
    { timeout: 25000, interval: 1000, step: STEP }
  ).catch(() => null);
  if (!doneBtn) {
    throw new Error(
      'cropper 弹窗 30s 内未出现确认按钮（BUTTON 完成/Done/确定/保存）——封面未提交，请人工处理，勿再驱动本页'
    );
  }
  await page.mouse.click(doneBtn.x, doneBtn.y, { label: '确认封面裁剪' });
  log(STEP, `cropper 确认已点（${doneBtn.cls}）`);
  await sleep(3000);

  // 封面生效判定：主封面缩略图是 3:4（ratio≈0.75）
  let coverOk = false;
  for (let i = 0; i < 8 && !coverOk; i++) {
    await sleep(1500);
    coverOk = await page
      .evaluate(() => {
        const img = [...document.querySelectorAll('img')]
          .map((x) => ({ x, w: Math.round(x.getBoundingClientRect().width) }))
          .filter(({ x, w }) => /sinaimg/.test(x.src || '') && w > 100 && w < 200)[0];
        return !!(img && img.x.naturalHeight && Math.abs(img.x.naturalWidth / img.x.naturalHeight - 0.75) < 0.1);
      })
      .catch(() => false);
  }
  if (coverOk) {
    log(STEP, '封面已用竖版自定义图落表单 ✓（3:4）');
  } else {
    warn(STEP, '封面比例验证未通过（不是 3:4 或还没渲染完），请人工核对截图');
  }
  await shot(page, `weibo-video-${Date.now()}-cover`);

  // ── 11. 契约：停在「发送」前 ──────────────────────────────────────────
  const sendBtn = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button,a')].find(
      (b) => /^(发送|发布)$/.test((b.textContent || '').trim()) && b.getBoundingClientRect().width > 0
    );
    return el ? { text: (el.textContent || '').trim(), y: Math.round(el.getBoundingClientRect().y) } : null;
  });
  const shotPath = await shot(page, `weibo-video-${Date.now()}-ready`);

  console.log('');
  console.log('════════════════════════════════════════');
  console.log(autoPublish ? 'STATUS: 准备自动提交发布' : 'STATUS: 已停在「发布」前，等待用户人工点击');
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
      slot: args.slot || 'weibo-video',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready', uploadVerified });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log('════════════════════════════════════════');
  log(STEP, `「${sendBtn ? sendBtn.text : '发送'}」按钮：${sendBtn ? '存在（未点击）' : '未找到'}`);

  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['title', 'body_file', 'video', 'cover', 'source_type', 'category', 'sub', 'ai_highlight', 'content_declaration', 'reprint_source', 'allow_clip', 'related_original', 'visibility', 'collection', 'subtitles'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      if (title) fieldsReport.applied('title', job?.field_sources?.title || 'args', title, title);
      else fieldsReport.skippedUnset('title', 'unset');
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', body.length, body.length);
      // 上传没有正面证据（没有带 src 的 <video> / 没出现「上传完成」）→ 记「没核验」，交人确认，不再当成已填
      if (uploadVerified) fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile), { uploadVerified });
      else fieldsReport.unverified('video', 'job', path.basename(videoFile), 'upload_not_verified');
      fieldsReport.applied('cover', 'job', path.basename(coverFile), path.basename(coverFile));
      if (wantAiHighlight) {
        if (aiHighlightApplied) fieldsReport.applied('ai_highlight', job?.field_sources?.ai_highlight || 'job', true, aiHighlightDetail || '全域分发');
        else fieldsReport.unverified('ai_highlight', job?.field_sources?.ai_highlight || 'job', true, aiHighlightDetail || 'unverified');
      } else fieldsReport.skippedUnset('ai_highlight', 'unset');
      // ── content_declaration 独立上报（R9 D-13b）──────────────────────
      //   页面值此前一直生效但清单从不记 → 显式给值与 config 默认在清单上不可辨。
      //   现在以自己的名字上报；source 区分 'job'/'args'（显式）与 'config'（默认）。
      if (contentDeclState.requested) {
        if (contentDeclState.ok) {
          fieldsReport.applied(
            'content_declaration',
            contentDeclState.source,
            contentDeclState.explicit || 'ai',
            contentDeclState.label || '含AI生成内容',
            '严格回读确认（面板单选态/触发器文案）'
          );
        } else {
          fieldsReport.unverified('content_declaration', contentDeclState.source, contentDeclState.explicit || 'ai', contentDeclState.why || 'content_declaration_not_confirmed');
        }
      } else {
        fieldsReport.skippedUnset('content_declaration', 'unset');
      }
      // ── reprint_source（R11-D2）：reprint 声明的平台额外必填「转载来源」（≥2 字）──
      if (reprintSourceFilled) {
        fieldsReport.applied('reprint_source', job?.field_sources?.reprint_source || 'args', reprintSourceFilled, reprintSourceFilled, 'weibo 面板转载来源输入框回读一致');
      } else {
        fieldsReport.skippedUnset('reprint_source', 'unset');
      }
      // allow_clip / related_original 的写入与上报已在 9.0 完成（Wave 4C）。
      void weiboVisResult;
      void weiboCollResult;
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'weibo-video',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: body,
      probe: Boolean(args.publishProbe || args['publish-probe']),
      report: finish.report(),
      finish: finish.fromCommit,
      markSideEffect,
      log,
      warn,
    });
  } else {
    finish('ready', { handoff: true, uploadVerified }, true);
    if (handoff) {
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发送」。');
    }
  }
  // 注意：**不调用 task.finish()** —— finish 会关掉 space 及其所有页面，
  // 用户就没法点「发送」了。
}, { step: STEP }));

