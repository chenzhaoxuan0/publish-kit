#!/usr/bin/env node
// platforms/zhihu-article.mjs — 知乎**专栏文章**通道（ego lite 填单）
//
// ── 它和 platforms/zhihu.mjs 有什么不同 ──────────────────────────────────
//   zhihu.mjs          知乎**想法**（一句话 + 9 图）—— 独立表单、独立 TaskSpace
//   zhihu-article.mjs  知乎**专栏文章**（长正文 + 引用块 + 正文插图）—— 另一张表单
//   → 两者**不共用脚本、不共用空间**：想法的「发想法」按钮和专栏的编辑器是两回事，
//     串了会把长稿填进想法框（发不出去）。
//
// ── 分工 ────────────────────────────────────────────────────────────────
//   这个文件管**整张表单**：进编辑器、封面、创作声明、专栏（业务字段，不猜）、空间核实，
//   以及正文怎么写进去、正文图怎么传、回读怎么判（原 lib/zhihu-images.mjs，2026-12-23 并入 ——
//   2026-12-21 定案的做法：预传取址 → 撤销清空 → 带地址整篇粘贴，见文件下半部分）：
//     checkMaterial: planZhihuImages   开浏览器**之前**先做物料预检（正文图多于本地图时只记风险，不再整单失败）
//     pasteBody:      pasteZhihuBody   正文写入 + 回读判定（图传不上 / 占位图 / 位置不对 = 整单失败，不交人工）
//   ⚠ 正文图不要再内联成 base64，也不要走 lib/longform-images.mjs 的 data URI 那套（知乎会换成占位图）。
//   坑位手册：references/platforms/zhihu-article.md
//
// ── 与上游的约定 ────────────────────────────────────────────────────────
//   封面：可选（找不到封面入口只告警，不阻断）；给就给横版 16:9（知乎文章封面口径，2026-12-21 裁定）。
//   正文图：按正文出现顺序登记的本地图片（publish.json 的 assets.inline_images → 投递单 media-longform/）；
//          登记了的图位，正文 HTML 里原有的图址**不使用**，填单时被换成知乎图床地址；
//          没登记到本地图的图位保留正文原地址（能传的传、传不了的不拦，清单里记风险）。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「发布」—— 停在按钮前，把浏览器交还给用户。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · **绝不替用户猜业务字段**（要发到哪个专栏 / 领域）→ 找不到就跳过 + 告警。
//
// 用法（走 ego-run.ps1 注入参数）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/zhihu-article.mjs \
//         -ScriptArgs '{"source":"translation","contentKey":"…","bodyFile":"…","title":"…","cover":"…"}'

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser, findEditor, findClickable } from '../lib/longform-browser.mjs';
import { log, warn, humanDelay, pickFileWithRetry, slash, sleep } from '../lib/runtime.mjs';
import { abs } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { pasteHtml } from '../lib/paste-html.mjs';
import { verifySchedule, fillZhihuSchedule } from '../lib/form-controls.mjs';
import { clickVerified } from '../lib/click.mjs';
import { parseScheduleAt, shanghaiParts } from '../core/lib/schedule-window.mjs';
import { risk } from '../lib/slot-report.mjs';

const zhaClickAt = (page, pt, label, step = 'declare', want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 80,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

const PLATFORM = 'zhihu-article';

const EDITOR_SEL = [
  '.public-DraftEditor-content',
  '.editor-holder [contenteditable="true"]',
  '.ztext-editor [contenteditable="true"]',
  '.WriteIndex-editor [contenteditable="true"]',
  '[contenteditable="true"]',
];

const TITLE_PH = ['标题', '请输入标题', '输入标题'];

const PUBLISH_TEXTS = ['发布', '发布文章', '确认发布'];

/** 进编辑器：直达专栏编辑器；不行就创作中心点「写文章」 */
async function openEditor({ page, STEP }) {
  await page.goto('https://zhuanlan.zhihu.com/write', { timeout: 60000 });
  const url1 = await page.url();
  if (/signin|login/i.test(url1)) {
    throw new Error(
      '知乎未登录（跳到 ' + url1 + '）\n' +
        '请在 ego lite 窗口里手动扫码登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }
  try {
    await findEditor(page, EDITOR_SEL, { timeout: 8000, step: STEP });
    return;
  } catch (_) {
    /* 直达没找到编辑器 → 换创作中心 */
  }
  log(STEP, '直达专栏编辑器没找到编辑器 → 改走创作中心「写文章」');
  await page.goto('https://www.zhihu.com/creator', { timeout: 60000 });
  const pos = await findClickable(page, ['写文章', '文章', '创作中心']);
  if (!pos) {
    throw new Error(
      '创作中心里找不到「写文章」入口（页面改版？）\n' +
        '  → 人工在 ego lite 窗口里确认一下入口位置，再改这里的候选文案'
    );
  }
  await page.mouse.click(pos.x, pos.y, { label: '打开写文章' });
}

/**
 * 在**发布设置面板**里找封面上传入口。
 *
 * ⚠ 2026-12-04 实测（EP006）：知乎新编辑器里封面上传**不在主页面** →
 *   它在右侧「发布设置」面板的「添加封面 → 添加文章封面」，而那个元素**本身就是 file input**
 *   → 必须**先 waitForFileChooser 再点它**（先点会报
 *   "This action opened a file chooser, which was cancelled before the system dialog appeared"）。
 *   旧的 uploadCoverImage（找「上传封面/设置封面/添加封面/封面」）在这套 UI 上**全落空**。
 */
export async function findCoverEntry(page) {
  return page.evaluate(() => {
    // ⚠ 优先级**不能按面积排**：已有封面时，面板里同时有区块标题「添加封面」和按钮「更换」，
    //   标题面积更小 → 按面积排会点中标题（点它不唤起文件选择器）→ 换封面必失败。
    //   优先级：添加文章封面（首次上传） > 更换（替换） > 添加封面（兜底标题）
    const PRIO = { '添加文章封面': 0, '更换': 1, '添加封面': 2 };
    const cands = [];
    for (const el of document.querySelectorAll('div, span, button, label')) {
      const t = (el.textContent || '').trim();
      if (!(t in PRIO)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      cands.push({ el, prio: PRIO[t], w: r.width * r.height, x: r.x, y: r.y, width: r.width, height: r.height, text: t });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => (a.prio - b.prio) || (a.w - b.w));
    const hit = cands[0];
    try {
      hit.el.scrollIntoView({ block: 'center' });
    } catch (_) {
      /* 滚不动就算了 */
    }
    const r = hit.el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: hit.text };
  });
}

/** 封面：走「发布设置 → 添加文章封面」的 file input */
/**
 * Wait for Zhihu article cover thumbnail or 「更换」 button after file submission.
 * Exits immediately on first match (0ms overhead on fast uploads); allows up to 20s
 * after heavy inline GIF/image bursts so slow CDN renders do not false-timeout.
 */
export async function waitForZhihuCoverReady(
  checkFn,
  {
    timeoutMs = 20000,
    now = () => Date.now(),
    delayFn = () => humanDelay(700, 1000, 'cover'),
  } = {}
) {
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    await delayFn();
    if (await checkFn()) return true;
  }
  return false;
}

export async function uploadCoverViaPanel(page, file, o = {}) {
  const STEP = o.step || 'cover';
  const locate = async () => {
    const p = await findCoverEntry(page);
    return p ? { x: p.x, y: p.y } : null;
  };
  const first = await locate();
  if (!first) {
    // 面板可能没展开 → 先点「发布设置」再找一次
    const set = await page
      .evaluate(() => {
        for (const el of document.querySelectorAll('div, span, button')) {
          if ((el.textContent || '').trim() !== '发布设置') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        return null;
      })
      .catch(() => null);
    if (set) {
      await page.mouse.click(set.x, set.y, { label: '打开发布设置' });
      await humanDelay(900, 1600, STEP);
    }
  }
  const entry = await locate();
  if (!entry) return { ok: false, why: '发布设置里找不到「添加文章封面 / 更换」入口' };
  // ⚠ 文件选择器唤不起来（入口点错、平台改版）→ **只告警不抛**：
  //   知乎封面可不传（上游口径），不该让整篇填单挂掉。
  let chooser = null;
  try {
    chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
  } catch (e) {
    return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
  }
  await chooser.setFiles([slash(file)]);
  // 等待封面缩略图真实落地（「更换」按钮或封面区 img 出现，最多 20s，命中即退）
  const verified = await waitForZhihuCoverReady(
    () =>
      page
        .evaluate(() => {
          const hasReplace = [...document.querySelectorAll('div, span, button')].some(
            (el) => (el.textContent || '').trim() === '更换' && el.getBoundingClientRect().width > 10
          );
          const hasCoverImg = [
            ...document.querySelectorAll('[class*="UploadPicture"] img, [class*="WriteCover"] img, [class*="Cover"] img'),
          ].some((img) => img.complete && img.naturalWidth > 0 && img.getBoundingClientRect().width > 40);
          return hasReplace || hasCoverImg;
        })
        .catch(() => false),
    { timeoutMs: 20000, delayFn: () => humanDelay(700, 1000, STEP) }
  );
  if (!verified) {
    return { ok: false, why: '封面提交后 20s 未见到封面缩略图或「更换」按钮（请人工核对）' };
  }
  return { ok: true, via: '发布设置 → 添加文章封面（缩略图回读 ✓）' };
}

/**
 * 创作声明：选「包含 AI 辅助创作 作者对内容负责」。
 *
 * ⚠ 知乎的选项实测是：包含剧透 / 包含医疗建议 / 虚构创作 / 包含理财内容 /
 *   **包含 AI 辅助创作 作者对内容负责** / 无声明（2026-12-04 实测）。
 *   → 「内容由 AI 生成」不是知乎的措辞，别照搬别平台的说法。
 *   纪律 5（AGENTS.md §三）：AI 写的文案、AI 生成的图片 → 主动标识，默认开。
 */
export async function setAiDeclaration(page, o = {}) {
  const STEP = o.step || 'declare';
  const findTrigger = () =>
    page
      .evaluate(() => {
        const hits = [...document.querySelectorAll('button, div, span, a')].filter((el) => {
          const t = (el.textContent || '').trim();
          if (t !== '无声明') return false;
          const r = el.getBoundingClientRect();
          return r.width >= 8 && r.height >= 8 && r.width < 320;
        });
        if (!hits.length) return null;
        // 取面积最小的（排除最外层整块设置容器），并先滚动进视口
        hits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const target = hits[0];
        target.scrollIntoView({ block: 'center', inline: 'center' });
        const r = target.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
  const readOptions = () =>
    page
      .evaluate(() => {
        const out = [];
        const seen = new Set();
        const sels = '[role="option"], [role="menuitem"], [class*="Select-option"], [class*="Menu-item"], .Popover-content button, .Popover-content div, .Popover-content li';
        for (const el of document.querySelectorAll(sels)) {
          const t = (el.textContent || '').trim();
          if (!t || t.length > 80 || seen.has(t)) continue;
          if (el.children.length > 2) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 10 || r.height < 10) continue;
          seen.add(t);
          out.push({ t, x: r.x + r.width / 2, y: r.y + r.height / 2 });
        }
        return out;
      })
      .catch(() => []);

  const cur = await findTrigger();
  if (!cur) return { ok: true, picked: '(已经是 AI 声明 / 没找到「无声明」下拉)', skipped: true };
  await humanDelay(300, 600, STEP);
  const freshCur = (await findTrigger()) || cur;
  await page.mouse.click(freshCur.x, freshCur.y, { label: '打开创作声明下拉' });
  await humanDelay(900, 1500, STEP);
  let opts = await readOptions();
  if (!opts.length) {
    // 若鼠标点击没展开，用 DOM click 兜底点击最小的「无声明」或其 button/select 祖先
    await page.evaluate(() => {
      const hits = [...document.querySelectorAll('button, div, span, a')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return t === '无声明' && r.width >= 8 && r.height >= 8 && r.width < 320;
      });
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const target = hits[0];
      if (!target) return;
      const clickable = target.closest('button, [role="button"], [class*="Select-button"]') || target;
      clickable.scrollIntoView({ block: 'center', inline: 'center' });
      clickable.click();
    }).catch(() => {});
    await humanDelay(900, 1500, STEP);
    opts = await readOptions();
  }
  const ai = opts.find((o2) => /AI/i.test(o2.t));
  if (!ai) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, why: '下拉里没有 AI 选项（候选：' + opts.map((o2) => o2.t).join(' / ') + '）' };
  }
  await page.mouse.click(ai.x, ai.y, { label: '选择 AI 创作声明' });
  await humanDelay(900, 1600, STEP);
  return { ok: true, picked: ai.t };
}

export const ZHIHU_ARTICLE_DECLARATIONS = {
  spoiler: '包含剧透',
  medical: '包含医疗建议',
  fiction: '虚构创作',
  finance: '包含理财内容',
  ai: '包含 AI 辅助创作 作者对内容负责',
  none: '无声明',
};

export const ZHIHU_ARTICLE_CONTENT_SOURCES = {
  official: '官方网站',
  news: '新闻报道',
  tv: '电视媒体',
  print: '纸质媒体',
};

const zhihuCompact = (s) => String(s || '').replace(/\s+/g, '');

export async function ensureZhihuArticlePublishSettingsOpen(page, { step = 'declare', timeoutMs = 4500, expect = [] } = {}) {
  const trig = await page
    .evaluate(() => {
      const btn = [...document.querySelectorAll('button.css-9dyic7, button')].find(
        (b) => /发布设置/.test(String(b.textContent || '')) && b.getBoundingClientRect().width > 0
      );
      if (!btn) return null;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (trig) {
    await zhaClickAt(page, trig, '滚动/展开专栏发布设置', step);
  }
  const wantLabels = Array.isArray(expect) && expect.length ? expect : ['创作声明', '送礼物设置', '内容来源'];
  const deadline = Date.now() + timeoutMs;
  let lastFound = [];
  let lastUrl = '';
  while (Date.now() < deadline) {
    const snap = await page
      .evaluate((wants) => {
        const labels = [...document.querySelectorAll('div.css-13mrzb0 label.css-1yj4uzm, label.css-1yj4uzm, label')].map((l) =>
          String(l.textContent || '').replace(/\s+/g, '')
        );
        const found = wants.filter((w) => labels.some((t) => t === w || t.startsWith(w)));
        return { found, url: String(location.href || '') };
      }, wantLabels)
      .catch(() => ({ found: [], url: '' }));
    lastFound = snap?.found || [];
    lastUrl = snap?.url || '';
    // 等所有期望的二级控件都挂载（而非 .some 提前返回）
    if (wantLabels.every((w) => lastFound.includes(w))) {
      return { ok: true, mounted: true, found: lastFound, url: lastUrl };
    }
    await sleep(250);
  }
  const ok = lastFound.length > 0;
  return { ok, mounted: ok, found: lastFound, missing: wantLabels.filter((w) => !lastFound.includes(w)), url: lastUrl };
}

async function readZhihuArticleCombo(page, labelText) {
  return page
    .evaluate((label) => {
      // R19-A2 / Wave 4C-3：优先 exact 匹配 label.css-1yj4uzm，兼容带帮助图标（?）的 startsWith(label)（限长 +8）
      const allLabels = [...document.querySelectorAll('div.css-13mrzb0 label.css-1yj4uzm, label.css-1yj4uzm, label')];
      const norm = (el) => String(el.textContent || '').replace(/[\s\u200b]+/g, '');
      const exact = allLabels.filter((lab) => norm(lab) === label);
      const loose = allLabels.filter((lab) => {
        const t = norm(lab);
        return t !== label && t.startsWith(label) && t.length <= label.length + 8;
      });
      let row = null;
      for (const lab of [...exact, ...loose]) {
        let cur = lab.parentElement;
        while (cur && cur !== document.body) {
          if (cur.querySelector('button[role="combobox"]')) {
            row = cur;
            break;
          }
          cur = cur.parentElement;
        }
        if (row) break;
      }
      if (!row) {
        const rows = [...document.querySelectorAll('div.css-be2u3, div')].filter((r) => {
          const lab = r.querySelector(':scope > label');
          if (!lab) return false;
          const t = norm(lab);
          return t === label || (t.startsWith(label) && t.length <= label.length + 8);
        });
        rows.sort((a, b) => a.textContent.length - b.textContent.length);
        row = rows[0] || null;
      }
      if (!row) return null;
      const btn = row.querySelector('button[role="combobox"]');
      if (!btn) return null;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        w: Math.max(r.width, 16),
        h: Math.max(r.height, 16),
        current: String(btn.querySelector('span')?.textContent || btn.textContent || '').trim(),
      };
    }, zhihuCompact(labelText))
    .catch(() => null);
}

export async function setZhihuArticleContentDeclaration(page, value, { step = 'declare', timeoutMs = 3000 } = {}) {
  const key = String(value || '').trim();
  const label = ZHIHU_ARTICLE_DECLARATIONS[key] || (key === 'ai_generated' ? ZHIHU_ARTICLE_DECLARATIONS.ai : '');
  if (!label) return { ok: false, status: 'failed', reason: `unknown_content_declaration:${key}` };
  const cur = await readZhihuArticleCombo(page, '创作声明');
  if (!cur) {
    const diag = await page
      .evaluate(() => ({
        labels: [...document.querySelectorAll('div.css-13mrzb0 label, label.css-1yj4uzm')].map((l) => String(l.textContent || '').replace(/\s+/g, '')).slice(0, 12),
        combos: document.querySelectorAll('button[role="combobox"]').length,
        url: String(location.href || '').slice(0, 60),
      }))
      .catch(() => null);
    return { ok: false, status: 'unverified', reason: 'content_declaration_trigger_not_found', diag };
  }
  if (zhihuCompact(cur.current) === zhihuCompact(label)) {
    return { ok: true, status: 'already_matched', actual: cur.current, label };
  }
  // R19-B1：查 body 级 portal Popover-content 选项，校验 aria-expanded 并记录真实选项文案
  const queryPortalOptions = (want) =>
    page
      .evaluate((w) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const opts = [
          ...document.querySelectorAll(
            'div.Popover-content [role="option"], div.Select-list[role="listbox"] button.Select-option, [role="listbox"] [role="option"]'
          ),
        ].filter(isVis);
        const texts = opts.map((b) => String(b.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
        const hit = opts.find((b) => String(b.textContent || '').replace(/\s+/g, '').includes(w));
        let hitLoc = null;
        if (hit) {
          hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          hitLoc = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
        }
        const popovers = [...document.querySelectorAll('div.Popover-content')].filter(isVis).length;
        return { count: opts.length, texts: texts.slice(0, 12), hit: hitLoc, popovers };
      }, want)
      .catch(() => ({ count: 0, texts: [], hit: null, popovers: 0 }));

  await zhaClickAt(page, cur, '打开文章创作声明', step);
  await humanDelay(400, 700, step);
  let snap = await queryPortalOptions(zhihuCompact(label));
  if (!snap.count) {
    // 复验 aria-expanded；若未展开则按 label.css-1yj4uzm 同款定位 DOM 兜底再点一次
    await page
      .evaluate(() => {
        const labels = [...document.querySelectorAll('div.css-13mrzb0 label.css-1yj4uzm, label.css-1yj4uzm, label')];
        const norm = (el) => String(el.textContent || '').replace(/[\s\u200b]+/g, '');
        const lab = labels.find((l) => {
          const t = norm(l);
          return t === '创作声明' || (t.startsWith('创作声明') && t.length <= 12);
        });
        let p = lab?.parentElement;
        while (p && p !== document.body) {
          const btn = p.querySelector('button[role="combobox"]');
          if (btn) {
            if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
            return;
          }
          p = p.parentElement;
        }
      })
      .catch(() => {});
    const openDeadline = Date.now() + timeoutMs;
    while (Date.now() < openDeadline) {
      await sleep(150);
      snap = await queryPortalOptions(zhihuCompact(label));
      if (snap.count > 0) break;
    }
  }
  const opt = snap.hit ? { ...snap.hit, n: snap.count } : null;
  if (!opt) {
    const ariaExpanded = await page
      .evaluate(() => {
        const labels = [...document.querySelectorAll('div.css-13mrzb0 label.css-1yj4uzm, label.css-1yj4uzm, label')];
        const lab = labels.find((l) => String(l.textContent || '').replace(/[\s\u200b]+/g, '').startsWith('创作声明'));
        let p = lab?.parentElement;
        while (p && p !== document.body) {
          const btn = p.querySelector('button[role="combobox"]');
          if (btn) return btn.getAttribute('aria-expanded');
          p = p.parentElement;
        }
        return null;
      })
      .catch(() => null);
    await page.keyboard?.press?.('Escape').catch(() => {});
    return {
      ok: false,
      status: 'unverified',
      reason: `content_declaration_option_not_found:${label}`,
      diag: { optionsFound: snap.count, optionTexts: snap.texts, ariaExpanded, popovers: snap.popovers },
    };
  }
  await zhaClickAt(page, opt, `选择创作声明:${label}`, step);
  await humanDelay(500, 900, step);
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    after = await readZhihuArticleCombo(page, '创作声明');
    if (after && zhihuCompact(after.current) === zhihuCompact(label)) {
      return { ok: true, status: 'applied', actual: after.current, label, diag: { actual: after.current, optionClicked: true, menuVisible: false, optionsFound: opt.n } };
    }
    await sleep(150);
  }
  return {
    ok: false,
    status: 'unverified',
    reason: 'content_declaration_readback_mismatch',
    label,
    diag: { actual: after?.current || null, optionClicked: true, menuVisible: false, optionsFound: opt.n },
  };
}

export async function setZhihuArticleRewardSetting(page, want, { step = 'declare', timeoutMs = 2500 } = {}) {
  if (typeof want !== 'boolean') return { ok: false, status: 'failed', reason: 'invalid_type_boolean_expected' };
  const read = (scrollTargetId = '') =>
    page
      .evaluate((scrollId) => {
        const on = document.querySelector('input#PublishPanel-RewardSetting-0');
        const off = document.querySelector('input#PublishPanel-RewardSetting-1');
        if (!on && !off) return null;
        const svgCls = (s) => {
          const attr = s && typeof s.getAttribute === 'function' ? s.getAttribute('class') : null;
          if (typeof attr === 'string' && attr) return attr;
          if (s && typeof s.className === 'string') return s.className;
          if (s && s.className && typeof s.className.baseVal === 'string') return s.className.baseVal;
          return '';
        };
        const labelFor = (id) => {
          const inp = document.querySelector(`input#${id}`);
          if (!inp) return null;
          const outer = document.querySelector(`label[for="${id}"]`);
          const inner = inp.closest('label.RadioButton') || inp.closest('label');
          const textEl = outer?.querySelector('.RadioButtonSet-label') || null;
          const clickEl = textEl || outer || inner || inp;
          if (scrollId && id === scrollId && clickEl?.scrollIntoView) clickEl.scrollIntoView({ block: 'center' });
          const r = inp.getBoundingClientRect();
          const cr = clickEl.getBoundingClientRect();
          const or = outer?.getBoundingClientRect();
          const svgOn = [...(inner || outer || document.createElement('div')).querySelectorAll('svg')].some((s) =>
            /RadioButtonOn|RadioButton-iconOn/i.test(svgCls(s))
          );
          return {
            checked: Boolean(inp.checked) || svgOn,
            inpChecked: Boolean(inp.checked),
            svgOn,
            disabled: Boolean(inp.disabled),
            hasInner: Boolean(inner),
            hasOuter: Boolean(outer),
            hasText: Boolean(textEl),
            labelText: String(textEl?.textContent || outer?.textContent || '').trim(),
            outerPt: or && or.width > 0 ? { x: or.x + or.width / 2, y: or.y + or.height / 2, w: or.width, h: or.height } : null,
            x: cr && cr.width > 0 ? cr.x + cr.width / 2 : r.x + r.width / 2,
            y: cr && cr.height > 0 ? cr.y + cr.height / 2 : r.y + r.height / 2,
            w: cr && cr.width > 0 ? cr.width : Math.max(r.width, 16),
            h: cr && cr.height > 0 ? cr.height : Math.max(r.height, 16),
          };
        };
        const a = labelFor('PublishPanel-RewardSetting-0');
        const b = labelFor('PublishPanel-RewardSetting-1');
        const current = a?.checked ? true : b?.checked ? false : null;
        return { current, on: a, off: b };
      }, scrollTargetId)
      .catch(() => null);

  const readRewardModal = () =>
    page
      .evaluate(() => {
        const modal = [...document.querySelectorAll('.Modal.RewardForm-rewardModal, .RewardForm-rewardModal')].find((m) => {
          const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || ''));
        });
        if (!modal) return { open: false, submit: null, close: null };
        const sub =
          modal.querySelector('button.RewardForm-rewardSubmit') ||
          [...modal.querySelectorAll('button')].find((b) => /^确定$/.test(String(b.textContent || '').trim()));
        let submit = null;
        if (sub) {
          sub.scrollIntoView && sub.scrollIntoView({ block: 'center' });
          const r = sub.getBoundingClientRect();
          submit = {
            disabled: Boolean(sub.disabled) || sub.getAttribute?.('aria-disabled') === 'true',
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            w: Math.max(r.width, 24),
            h: Math.max(r.height, 24),
          };
        }
        const cls = modal.querySelector('button.Modal-closeButton[aria-label="关闭"]');
        let close = null;
        if (cls) {
          const r = cls.getBoundingClientRect();
          close = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
        }
        return { open: true, submit, close };
      })
      .catch(() => ({ open: false, submit: null, close: null }));

  const closeRewardModalIfOpen = async () => {
    const m = await readRewardModal();
    if (!m?.open) return true;
    if (m.close) {
      await zhaClickAt(page, m.close, '关闭送礼物确认弹窗', step);
      await sleep(200);
      if (!(await readRewardModal())?.open) return true;
    }
    await page
      .evaluate(() => {
        const modal = [...document.querySelectorAll('.Modal.RewardForm-rewardModal, .RewardForm-rewardModal')].find(
          (el) => !/Modal-exit/.test(String(el.className || ''))
        );
        const closeBtn = modal?.querySelector('button.Modal-closeButton[aria-label="关闭"]');
        if (closeBtn) closeBtn.click();
      })
      .catch(() => {});
    await sleep(200);
    if (!(await readRewardModal())?.open) return true;
    await page.keyboard?.press?.('Escape').catch(() => {});
    await sleep(200);
    return !(await readRewardModal())?.open;
  };

  const targetId = want ? 'PublishPanel-RewardSetting-0' : 'PublishPanel-RewardSetting-1';
  const cur = await read(targetId);
  if (!cur || cur.current === null) return { ok: false, status: 'unverified', reason: 'reward_setting_control_not_found' };
  const initDiag = want ? cur.on : cur.off;
  if (cur.current === want) {
    return {
      ok: true,
      status: 'already_matched',
      actual: want,
      diag: { modalAppeared: false, confirmClicked: false, modalClosed: true, inpChecked: initDiag?.inpChecked ?? null, svgOn: initDiag?.svgOn ?? null },
    };
  }
  const target = want ? cur.on : cur.off;
  if (!target) return { ok: false, status: 'unverified', reason: 'reward_setting_target_not_found' };

  let modalAppeared = false;
  let confirmClicked = false;
  let modalClosed = true;
  let after = cur;

  try {
    // R19-C1（Wave 4P-2 实测）：点「开启送礼物」(.RadioButtonSet-label 或 svg) 不直接翻转，而是弹出 .RewardForm-rewardModal，
    // 必须点 button.RewardForm-rewardSubmit「确定」后 radio 才置 true；关闭（「关闭送礼物」）无弹窗直接翻转。
    await zhaClickAt(page, target, `送礼物设置=${want ? '开启送礼物' : '关闭送礼物'}`, step);
    const openWaitMs = want ? Math.max(timeoutMs, 3000) : Math.max(timeoutMs, 2000);
    const openDeadline = Date.now() + openWaitMs;
    let triedOuter = false;
    let domIdx = 0;
    const domStrategies = ['inner', 'input', 'outer'];
    const clickTime = Date.now();
    let lastFallbackAt = clickTime;

    while (Date.now() < openDeadline) {
      await sleep(150);
      const modal = await readRewardModal();
      if (modal?.open) {
        modalAppeared = true;
        modalClosed = false;
        break;
      }
      after = await read();
      if (after && after.current === want) {
        return {
          ok: true,
          status: 'applied',
          actual: want,
          diag: {
            modalAppeared: false,
            confirmClicked: false,
            modalClosed: true,
            inpChecked: (want ? after.on : after.off)?.inpChecked ?? null,
            svgOn: (want ? after.on : after.off)?.svgOn ?? null,
          },
        };
      }
      if (!triedOuter && Date.now() - lastFallbackAt >= 450) {
        triedOuter = true;
        lastFallbackAt = Date.now();
        if (target.outerPt) {
          await zhaClickAt(page, target.outerPt, `送礼物设置外层标签=${want ? '开启送礼物' : '关闭送礼物'}`, step);
          continue;
        }
      }
      if (triedOuter && domIdx < domStrategies.length && Date.now() - lastFallbackAt >= 450) {
        const mode = domStrategies[domIdx++];
        lastFallbackAt = Date.now();
        await page
          .evaluate(({ id, m }) => {
            const inp = document.querySelector(`input#${id}`);
            if (!inp) return;
            const inner = inp.closest('label.RadioButton');
            const outer = document.querySelector(`label[for="${id}"]`);
            const el = m === 'inner' ? inner || inp : m === 'input' ? inp : outer || inp;
            el.click();
          }, { id: targetId, m: mode })
          .catch(() => {});
      }
    }

    if (modalAppeared) {
      const m = await readRewardModal();
      if (!m?.submit || m.submit.disabled) {
        const tDiag = want ? after?.on : after?.off;
        return {
          ok: false,
          status: 'unverified',
          reason: 'reward_setting_confirm_button_not_found',
          diag: { modalAppeared, confirmClicked: false, modalClosed: false, inpChecked: tDiag?.inpChecked ?? null, svgOn: tDiag?.svgOn ?? null },
        };
      }
      confirmClicked = true;
      await zhaClickAt(page, m.submit, '确认开启送礼物', step, { texts: ['确定'], cls: 'RewardForm-rewardSubmit', contains: true });
      const confirmDeadline = Date.now() + Math.max(timeoutMs, 2500);
      const confirmStart = Date.now();
      let retriedConfirmDom = false;
      while (Date.now() < confirmDeadline) {
        await sleep(150);
        const ms = await readRewardModal();
        after = await read();
        if (!ms?.open) {
          modalClosed = true;
          if (after && after.current === want) {
            const tDiag = want ? after.on : after.off;
            return {
              ok: true,
              status: 'applied',
              actual: want,
              diag: { modalAppeared, confirmClicked, modalClosed, inpChecked: tDiag?.inpChecked ?? null, svgOn: tDiag?.svgOn ?? null },
            };
          }
          break;
        }
        if (!retriedConfirmDom && Date.now() - confirmStart >= 900) {
          retriedConfirmDom = true;
          await page
            .evaluate(() => {
              const modal = [...document.querySelectorAll('.Modal.RewardForm-rewardModal, .RewardForm-rewardModal')].find(
                (el) => !/Modal-exit/.test(String(el.className || ''))
              );
              const btn =
                modal?.querySelector('button.RewardForm-rewardSubmit') ||
                [...(modal?.querySelectorAll('button') || [])].find((b) => /^确定$/.test(String(b.textContent || '').trim()));
              if (btn && !btn.disabled) btn.click();
            })
            .catch(() => {});
        }
      }
    }

    after = await read();
    const finalModal = modalAppeared ? await readRewardModal() : { open: false };
    modalClosed = !finalModal?.open;
    const tDiag = want ? after?.on : after?.off;
    if (after && after.current === want && modalClosed) {
      return {
        ok: true,
        status: 'applied',
        actual: want,
        diag: { modalAppeared, confirmClicked, modalClosed, inpChecked: tDiag?.inpChecked ?? null, svgOn: tDiag?.svgOn ?? null },
      };
    }
    const reason = modalAppeared && !modalClosed
      ? 'reward_setting_modal_not_closed'
      : `reward_setting_readback_mismatch:${after?.current ?? 'null'}`;
    return {
      ok: false,
      status: 'unverified',
      reason,
      diag: {
        modalAppeared,
        confirmClicked,
        modalClosed,
        inpChecked: tDiag?.inpChecked ?? null,
        svgOn: tDiag?.svgOn ?? null,
        disabled: tDiag?.disabled ?? null,
        hasInner: tDiag?.hasInner ?? false,
        hasOuter: tDiag?.hasOuter ?? false,
        hasText: tDiag?.hasText ?? false,
        labelText: tDiag?.labelText || '',
      },
    };
  } finally {
    if (modalAppeared) await closeRewardModalIfOpen().catch(() => {});
  }
}

function normalizeZhihuRegion(s) {
  return String(s || '')
    .replace(/[\s\u200b*]+/g, '')
    .replace(/(特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区|省|市)$/, '');
}

function parseSelfShotDate(raw) {
  const s = String(raw || '').trim();
  if (/^today$/i.test(s)) return { mode: 'today', raw: s };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { mode: 'invalid', raw: s };
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return { mode: 'invalid', raw: s };
  }
  return { mode: 'ymd', year, month, day, raw: s };
}

async function closeZhihuOpenPopoverIfAny(page) {
  const open = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
        return r.width > 0 && r.height > 0;
      };
      return [...document.querySelectorAll('div.Calendar.Calendar--hasBottomTool, div.Calendar, div.Popover-content')].some(isVis);
    })
    .catch(() => false);
  if (!open) return false;
  await page.keyboard?.press?.('Escape').catch(() => {});
  await sleep(150);
  return true;
}

async function closeZhihuContentSourceModalIfOpen(page, step = 'declare') {
  const isOpen = () =>
    page
      .evaluate(() =>
        [...document.querySelectorAll('.Modal')].some((m) => {
          const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || '')) && /添加内容来源/.test(m.textContent || '');
        })
      )
      .catch(() => false);
  if (!(await isOpen())) return true;
  // 优先「取消添加」，其次右上角关闭按钮，最后 Escape 兜底
  const cancelBtn = await page
    .evaluate(() => {
      const modal = [...document.querySelectorAll('.Modal')].find((m) => {
        const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
        return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || '')) && /添加内容来源/.test(m.textContent || '');
      });
      if (!modal) return null;
      const btn =
        modal.querySelector('button.css-8qkguk') ||
        [...modal.querySelectorAll('button')].find((b) => /取消添加|取消/.test(String(b.textContent || ''))) ||
        modal.querySelector('button.Modal-closeButton[aria-label="关闭"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
    })
    .catch(() => null);
  if (cancelBtn) {
    await zhaClickAt(page, cancelBtn, '关闭内容来源弹窗', step);
    await sleep(250);
    if (!(await isOpen())) return true;
  }
  await page
    .evaluate(() => {
      const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
      const closeBtn = modal?.querySelector('button.Modal-closeButton[aria-label="关闭"]');
      if (closeBtn) closeBtn.click();
    })
    .catch(() => {});
  await sleep(250);
  if (!(await isOpen())) return true;
  await page.keyboard?.press?.('Escape').catch(() => {});
  await sleep(200);
  await page.keyboard?.press?.('Escape').catch(() => {});
  await sleep(250);
  return !(await isOpen());
}

export async function setZhihuArticleContentSource(
  page,
  value,
  selfShot,
  { step = 'declare', timeoutMs = 3000, selfShotDate, selfShotProvince, selfShotCity } = {}
) {
  const key = String(value || '').trim();
  const label = ZHIHU_ARTICLE_CONTENT_SOURCES[key];
  if (!label) return { ok: false, status: 'failed', reason: `unknown_content_source:${key}` };
  const opened = await page
    .evaluate(() => {
      const btn =
        document.querySelector('button.css-19bjnr2') ||
        [...document.querySelectorAll('button')].find(
          (b) => /添加来源/.test(b.textContent || '') && b.getBoundingClientRect().width > 0
        );
      if (!btn) return null;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 24) };
    })
    .catch(() => null);
  if (!opened) return { ok: false, status: 'unverified', reason: 'content_source_add_button_not_found' };
  const isSourceModalReady = () =>
    page
      .evaluate(() =>
        [...document.querySelectorAll('.Modal')].some((m) => {
          const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
          if (r.width <= 0 || r.height <= 0 || /Modal-exit/.test(String(m.className || ''))) return false;
          const t = m.querySelector('.Modal-title, h3.Modal-title');
          return t ? String(t.textContent || '').trim() === '添加内容来源' : String(m.textContent || '').includes('添加内容来源');
        })
      )
      .catch(() => false);
  await zhaClickAt(page, opened, '打开添加内容来源', step);
  let modalReady = false;
  const openDeadline = Date.now() + timeoutMs;
  let retriedDom = false;
  while (Date.now() < openDeadline) {
    await sleep(150);
    modalReady = await isSourceModalReady();
    if (modalReady) break;
    if (!retriedDom && openDeadline - Date.now() < timeoutMs - 900) {
      retriedDom = true;
      await page
        .evaluate(() => {
          const btn =
            document.querySelector('button.css-19bjnr2') ||
            [...document.querySelectorAll('button')].find(
              (b) => /添加来源/.test(b.textContent || '') && b.getBoundingClientRect().width > 0
            );
          if (btn) btn.click();
        })
        .catch(() => {});
    }
  }
  if (!modalReady) {
    const diag = await page
      .evaluate(() => ({
        modals: document.querySelectorAll('.Modal').length,
        btnExists: Boolean(document.querySelector('button.css-19bjnr2')),
      }))
      .catch(() => null);
    return { ok: false, status: 'unverified', reason: 'content_source_modal_not_opened', diag };
  }

  let selfShotResult = null;
  const queryRequiredButtons = async () =>
    (await page
      .evaluate(() => {
        const modal = [...document.querySelectorAll('.Modal')].find((m) => {
          const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
          return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || '')) && /添加内容来源/.test(m.textContent || '');
        });
        if (!modal) return [];
        return [...modal.querySelectorAll('button')]
          .filter((b) => {
            if (/Modal-closeButton/.test(String(b.className || ''))) return false;
            return Boolean(b.querySelector?.('.css-1gq2p79')) || String(b.textContent || '').includes('*');
          })
          .map((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, ' ').trim());
      })
      .catch(() => [])) || [];

  const pickPortalOption = async (wantExact, wantNorm, labelPrefix) => {
    const waitDeadline = Date.now() + timeoutMs;
    let snap = { hit: null, count: 0, texts: [] };
    while (Date.now() < waitDeadline) {
      snap = await page
        .evaluate(
          ({ exact, norm }) => {
            const isVis = (el) => {
              if (!el) return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            };
            const normRegion = (s) =>
              String(s || '')
                .replace(/[\s\u200b*]+/g, '')
                .replace(/(特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区|省|市)$/, '');
            const opts = [
              ...document.querySelectorAll(
                'div.Popover-content div.Select-list[role="listbox"] button.Select-option[role="option"], div.Popover-content [role="option"], div.Select-list[role="listbox"] button.Select-option, [role="listbox"] [role="option"]'
              ),
            ].filter(isVis);
            const texts = opts.map((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, ' ').trim()).filter(Boolean);
            const hit =
              opts.find((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, '') === exact) ||
              (norm ? opts.find((b) => normRegion(b.textContent) === norm) : null) ||
              opts.find((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, '').includes(exact));
            if (!hit) return { hit: null, count: opts.length, texts: texts.slice(0, 12) };
            hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
            const r = hit.getBoundingClientRect();
            return {
              hit: {
                x: r.x + r.width / 2,
                y: r.y + r.height / 2,
                w: Math.max(r.width, 16),
                h: Math.max(r.height, 16),
                text: String(hit.textContent || '').replace(/[\s\u200b]+/g, ' ').trim(),
              },
              count: opts.length,
              texts: texts.slice(0, 12),
            };
          },
          { exact: wantExact, norm: wantNorm }
        )
        .catch(() => ({ hit: null, count: 0, texts: [] }));
      if (snap.count > 0) break;
      await sleep(150);
    }
    if (!snap.hit) return { ok: false, snap };
    await zhaClickAt(page, snap.hit, `${labelPrefix}:${snap.hit.text || wantExact}`, step);
    await humanDelay(300, 600, step);
    return { ok: true, snap };
  };

  try {
    const combo = await page
      .evaluate(() => {
        const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
        const btn = modal?.querySelector('button[role="combobox"]');
        if (!btn) return null;
        btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (!combo) return { ok: false, status: 'unverified', reason: 'content_source_combobox_not_found', selfShotResult };
    await zhaClickAt(page, combo, '打开内容来源枚举', step);
    await humanDelay(300, 600, step);
    const srcPick = await pickPortalOption(zhihuCompact(label), '', '选择内容来源');
    if (!srcPick.ok) {
      return {
        ok: false,
        status: 'unverified',
        reason: `content_source_option_not_found:${label}`,
        diag: { optionsFound: srcPick.snap?.count || 0, optionTexts: srcPick.snap?.texts || [] },
        selfShotResult,
      };
    }
    const srcRead = await page
      .evaluate((want) => {
        const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
        const btn = modal?.querySelector('button[role="combobox"]');
        if (!btn) return { ok: false, text: '', expanded: null };
        const txt = String(btn.querySelector?.('span')?.textContent || btn.textContent || '').replace(/[\s\u200b]+/g, '');
        const expanded = btn.getAttribute?.('aria-expanded') ?? null;
        return { ok: !txt || txt.includes(want), text: txt, expanded };
      }, zhihuCompact(label))
      .catch(() => ({ ok: true, text: label, expanded: 'false' }));
    if (srcRead && srcRead.expanded === 'true') {
      await closeZhihuOpenPopoverIfAny(page);
    }

    if (selfShot !== undefined && selfShot !== null) {
      if (typeof selfShot !== 'boolean') {
        selfShotResult = { ok: false, status: 'failed', reason: 'invalid_type_boolean_expected:self_shot' };
        return { ok: false, status: 'failed', reason: 'invalid_type_boolean_expected:self_shot', selfShotResult };
      }
      if (selfShot === true) {
        const dateStr = selfShotDate !== undefined && selfShotDate !== null ? String(selfShotDate).trim() : '';
        const provStr = selfShotProvince !== undefined && selfShotProvince !== null ? String(selfShotProvince).trim() : '';
        const cityStr = selfShotCity !== undefined && selfShotCity !== null ? String(selfShotCity).trim() : '';
        const missing = [];
        if (!dateStr) missing.push('date');
        if (!provStr) missing.push('province');
        if (!cityStr) missing.push('city');
        if (missing.length) {
          selfShotResult = { ok: false, status: 'unverified', reason: `self_shot_missing_required_meta:${missing.join(',')}` };
          return {
            ok: false,
            status: 'unverified',
            reason: selfShotResult.reason,
            diag: { missingMeta: missing },
            selfShotResult,
          };
        }
        const parsedDate = parseSelfShotDate(dateStr);
        if (parsedDate.mode === 'invalid') {
          selfShotResult = { ok: false, status: 'failed', reason: `self_shot_invalid_date:${parsedDate.raw}` };
          return { ok: false, status: 'failed', reason: selfShotResult.reason, diag: { date: parsedDate.raw }, selfShotResult };
        }

        // 切换 label.Switch 到 ON
        const swInfo = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const lbl = modal?.querySelector('label.Switch');
            const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
            if (!inp) return null;
            const target = lbl || inp;
            target.scrollIntoView && target.scrollIntoView({ block: 'center' });
            const r = target.getBoundingClientRect();
            return {
              checked: Boolean(inp.checked),
              x: r.x + r.width / 2,
              y: r.y + r.height / 2,
              w: Math.max(r.width, 16),
              h: Math.max(r.height, 16),
            };
          })
          .catch(() => null);
        if (!swInfo) {
          selfShotResult = { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified' };
          return { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified', selfShotResult };
        }
        if (!swInfo.checked) {
          await zhaClickAt(page, swInfo, '开启自行拍摄开关', step);
          await sleep(250);
          const flipped = await page
            .evaluate(() => {
              const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
              const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
              return inp ? Boolean(inp.checked) : null;
            })
            .catch(() => null);
          if (flipped !== true) {
            await page
              .evaluate(() => {
                const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
                const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
                if (inp && !inp.checked) inp.click();
              })
              .catch(() => {});
            await sleep(250);
          }
        }
        // 等 switch=true 及三必填 * 控件挂载
        const mountDeadline = Date.now() + timeoutMs;
        let swMounted = false;
        while (Date.now() < mountDeadline) {
          const st = await page
            .evaluate(() => {
              const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
              const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
              const dp = modal?.querySelector('button.DatePicker-Button');
              return { checked: Boolean(inp?.checked), hasDate: Boolean(dp) };
            })
            .catch(() => null);
          if (st?.checked && st?.hasDate) {
            swMounted = true;
            break;
          }
          await sleep(150);
        }
        if (!swMounted) {
          selfShotResult = { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified' };
          return { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified', selfShotResult };
        }

        // ① 选择拍摄时间*（Calendar portal）
        const dpBtn = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const btn = modal?.querySelector('button.DatePicker-Button');
            if (!btn) return null;
            btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 24) };
          })
          .catch(() => null);
        if (!dpBtn) {
          selfShotResult = { ok: false, status: 'unverified', reason: 'self_shot_date_button_not_found' };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, selfShotResult };
        }
        await zhaClickAt(page, dpBtn, '打开拍摄时间选择器', step);
        const calDeadline = Date.now() + timeoutMs;
        let calReady = false;
        while (Date.now() < calDeadline) {
          calReady = await page
            .evaluate(() =>
              Boolean(document.querySelector('div.Calendar.Calendar--hasBottomTool, div.Calendar'))
            )
            .catch(() => false);
          if (calReady) break;
          await sleep(150);
        }
        if (!calReady) {
          selfShotResult = { ok: false, status: 'unverified', reason: 'self_shot_calendar_not_opened' };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, selfShotResult };
        }

        let dayCell = null;
        if (parsedDate.mode === 'today') {
          dayCell = await page
            .evaluate(() => {
              const td =
                document.querySelector('div.Calendar td.Calendar-day.is-today:not(.is-disabled)') ||
                document.querySelector('td.Calendar-day.is-today:not(.is-disabled)');
              if (!td) return null;
              td.scrollIntoView && td.scrollIntoView({ block: 'center' });
              const r = td.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16), text: String(td.textContent || '').trim() };
            })
            .catch(() => null);
        } else {
          for (let nav = 0; nav < 24; nav++) {
            const curYM = await page
              .evaluate(() => {
                const el = document.querySelector('div.Calendar .Calendar-topToolDate, .Calendar-topToolDate');
                const t = String(el?.textContent || '').replace(/\s+/g, '');
                const m = /(\d{4})年(\d{1,2})月/.exec(t);
                if (!m) return null;
                return { year: Number(m[1]), month: Number(m[2]), raw: t };
              })
              .catch(() => null);
            if (!curYM) break;
            const curIdx = curYM.year * 12 + curYM.month;
            const wantIdx = parsedDate.year * 12 + parsedDate.month;
            if (curIdx === wantIdx) break;
            const dirSel = wantIdx < curIdx ? '.Calendar-topToolButton--prevMonth' : '.Calendar-topToolButton--nextMonth';
            const navBtn = await page
              .evaluate((sel) => {
                const b = document.querySelector(`div.Calendar ${sel}, ${sel}`);
                if (!b) return null;
                const r = b.getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
              }, dirSel)
              .catch(() => null);
            if (!navBtn) break;
            await zhaClickAt(page, navBtn, `翻页拍摄日期:${wantIdx < curIdx ? '上月' : '下月'}`, step);
            await sleep(150);
          }
          dayCell = await page
            .evaluate(({ day, year, month }) => {
              const header = String(document.querySelector('div.Calendar .Calendar-topToolDate, .Calendar-topToolDate')?.textContent || '').replace(/\s+/g, '');
              const m = /(\d{4})年(\d{1,2})月/.exec(header);
              if (m && (Number(m[1]) !== year || Number(m[2]) !== month)) return null;
              const tds = [...document.querySelectorAll('div.Calendar td.Calendar-day:not(.is-disabled):not(.is-not-this-month), td.Calendar-day:not(.is-disabled):not(.is-not-this-month)')];
              const hit = tds.find((td) => String(td.textContent || '').trim() === String(day));
              if (!hit) return null;
              hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
              const r = hit.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16), text: String(hit.textContent || '').trim() };
            }, { day: parsedDate.day, year: parsedDate.year, month: parsedDate.month })
            .catch(() => null);
        }
        if (!dayCell) {
          selfShotResult = { ok: false, status: 'unverified', reason: `self_shot_date_day_not_available:${parsedDate.raw}` };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, selfShotResult };
        }
        await zhaClickAt(page, dayCell, `选择拍摄日期:${parsedDate.raw}`, step);
        const dateVerifyDeadline = Date.now() + Math.min(timeoutMs, 1500);
        let dateOk = false;
        while (Date.now() < dateVerifyDeadline) {
          dateOk = await page
            .evaluate(() => {
              const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
              const btn = modal?.querySelector('button.DatePicker-Button');
              if (!btn) return false;
              return !btn.querySelector?.('.css-1gq2p79') && !String(btn.textContent || '').includes('*');
            })
            .catch(() => false);
          if (dateOk) break;
          await sleep(120);
        }
        if (!dateOk) {
          selfShotResult = { ok: false, status: 'unverified', reason: `self_shot_date_not_verified:${parsedDate.raw}` };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, selfShotResult };
        }

        // R19-D1 级联下拉加固 helper：确认 Calendar 已关闭 → 滚入视口并重测触发器 → clickVerified 打开
        // → 等待 aria-expanded="true" 与 body portal options 挂载（首轮未展开或 0 项时仅 DOM .click() 重试 1 次）
        const openAndPickCascadingOption = async ({
          kind,
          wrapperSel,
          textPrefix,
          triggerLabel,
          pickLabel,
          wantExact,
          wantNorm,
          ensureCalendarClosed = false,
        }) => {
          let calendarClosed = true;
          if (ensureCalendarClosed) {
            const isCalVis = () =>
              page
                .evaluate(() =>
                  [...document.querySelectorAll('div.Calendar.Calendar--hasBottomTool, div.Calendar')].some((el) => {
                    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
                    return r.width > 0 && r.height > 0;
                  })
                )
                .catch(() => false);
            if (await isCalVis()) {
              calendarClosed = false;
              const calDeadline = Date.now() + 1000;
              let escSent = false;
              while (Date.now() < calDeadline) {
                await sleep(150);
                if (!(await isCalVis())) {
                  calendarClosed = true;
                  break;
                }
                if (!escSent && calDeadline - Date.now() < 750) {
                  escSent = true;
                  await page.keyboard?.press?.('Escape').catch(() => {});
                }
              }
            }
          }

          const readTrigger = (doScroll = false) =>
            page
              .evaluate(
                ({ wSel, prefix, scroll }) => {
                  const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
                  const btn =
                    modal?.querySelector(`${wSel} button[role="combobox"]`) ||
                    [...(modal?.querySelectorAll('button[role="combobox"]') || [])].find((b) =>
                      String(b.textContent || '').replace(/[\s\u200b]+/g, '').startsWith(prefix)
                    );
                  if (!btn) return null;
                  if (scroll && btn.scrollIntoView) btn.scrollIntoView({ block: 'center' });
                  const r = btn.getBoundingClientRect();
                  return {
                    x: r.x + r.width / 2,
                    y: r.y + r.height / 2,
                    w: Math.max(r.width, 24),
                    h: Math.max(r.height, 24),
                    ariaExpanded: btn.getAttribute?.('aria-expanded') ?? null,
                  };
                },
                { wSel: wrapperSel, prefix: textPrefix, scroll: doScroll }
              )
              .catch(() => null);

          const firstTrig = await readTrigger(true);
          if (!firstTrig) {
            return {
              ok: false,
              reason: `${kind}_combobox_not_found`,
              diag: { calendarClosed, triggerFound: false, ariaExpanded: null, popoverCount: 0, optionsFound: 0, optionTexts: [] },
            };
          }
          await sleep(120);
          const freshTrig = (await readTrigger(false)) || firstTrig;
          await zhaClickAt(page, freshTrig, triggerLabel, step);

          const scanPortal = () =>
            page
              .evaluate(
                ({ wSel, prefix, exact, norm }) => {
                  const isVis = (el) => {
                    if (!el) return false;
                    const r = el.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  };
                  const normRegion = (s) =>
                    String(s || '')
                      .replace(/[\s\u200b*]+/g, '')
                      .replace(/(特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区|省|市)$/, '');
                  const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
                  const trig =
                    modal?.querySelector(`${wSel} button[role="combobox"]`) ||
                    [...(modal?.querySelectorAll('button[role="combobox"]') || [])].find((b) =>
                      String(b.textContent || '').replace(/[\s\u200b]+/g, '').startsWith(prefix)
                    );
                  const ariaExpanded = trig?.getAttribute?.('aria-expanded') ?? null;
                  const popoverCount = [...document.querySelectorAll('div.Popover-content')].filter(isVis).length;
                  const opts = [
                    ...document.querySelectorAll(
                      'div.Popover-content div.Select-list[role="listbox"] button.Select-option[role="option"], div.Popover-content [role="option"], div.Select-list[role="listbox"] button.Select-option, [role="listbox"] [role="option"]'
                    ),
                  ].filter(isVis);
                  const texts = opts.map((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, ' ').trim()).filter(Boolean);
                  const hit =
                    opts.find((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, '') === exact) ||
                    (norm ? opts.find((b) => normRegion(b.textContent) === norm) : null) ||
                    opts.find((b) => String(b.textContent || '').replace(/[\s\u200b]+/g, '').includes(exact));
                  let hitLoc = null;
                  if (hit) {
                    hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
                    const r = hit.getBoundingClientRect();
                    hitLoc = {
                      x: r.x + r.width / 2,
                      y: r.y + r.height / 2,
                      w: Math.max(r.width, 16),
                      h: Math.max(r.height, 16),
                      text: String(hit.textContent || '').replace(/[\s\u200b]+/g, ' ').trim(),
                    };
                  }
                  return { ariaExpanded, popoverCount, optionsFound: opts.length, optionTexts: texts.slice(0, 12), hit: hitLoc };
                },
                { wSel: wrapperSel, prefix: textPrefix, exact: wantExact, norm: wantNorm }
              )
              .catch(() => ({ ariaExpanded: null, popoverCount: 0, optionsFound: 0, optionTexts: [], hit: null }));

          const waitStart = Date.now();
          const waitDeadline = waitStart + timeoutMs;
          let retriedDom = false;
          let snap = { ariaExpanded: null, popoverCount: 0, optionsFound: 0, optionTexts: [], hit: null };
          while (Date.now() < waitDeadline) {
            snap = await scanPortal();
            if (snap.optionsFound > 0) break;
            if (!retriedDom && Date.now() - waitStart >= Math.min(900, Math.floor(timeoutMs / 2))) {
              retriedDom = true;
              if (snap.ariaExpanded !== 'true' || snap.optionsFound === 0) {
                await page
                  .evaluate(
                    ({ wSel, prefix }) => {
                      const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
                      const btn =
                        modal?.querySelector(`${wSel} button[role="combobox"]`) ||
                        [...(modal?.querySelectorAll('button[role="combobox"]') || [])].find((b) =>
                          String(b.textContent || '').replace(/[\s\u200b]+/g, '').startsWith(prefix)
                        );
                      if (btn && btn.getAttribute?.('aria-expanded') !== 'true') btn.click();
                      else if (btn) {
                        btn.click();
                      }
                    },
                    { wSel: wrapperSel, prefix: textPrefix }
                  )
                  .catch(() => {});
              }
            }
            await sleep(150);
          }

          const diag = {
            calendarClosed,
            triggerFound: true,
            ariaExpanded: snap.ariaExpanded,
            popoverCount: snap.popoverCount,
            optionsFound: snap.optionsFound,
            optionTexts: snap.optionTexts,
          };
          if (!snap.hit) {
            return { ok: false, reason: `${kind}_not_found:${wantExact}`, diag };
          }
          await sleep(80);
          const freshOptSnap = await scanPortal();
          const targetOpt = freshOptSnap.hit || snap.hit;
          await zhaClickAt(page, targetOpt, `${pickLabel}:${targetOpt.text || wantExact}`, step);
          await humanDelay(300, 600, step);
          return { ok: true, diag: { ...diag, picked: targetOpt.text || wantExact } };
        };

        // ② 省份*（portal 级联 combobox，确保 Calendar 已完全关闭）
        const provPick = await openAndPickCascadingOption({
          kind: 'self_shot_province',
          wrapperSel: 'div.css-1n25x0z',
          textPrefix: '省份',
          triggerLabel: '打开省份下拉',
          pickLabel: '选择省份',
          wantExact: zhihuCompact(provStr),
          wantNorm: normalizeZhihuRegion(provStr),
          ensureCalendarClosed: true,
        });
        if (!provPick.ok) {
          const reason =
            provPick.reason === 'self_shot_province_combobox_not_found'
              ? 'self_shot_province_combobox_not_found'
              : `self_shot_province_not_found:${provStr}`;
          selfShotResult = { ok: false, status: 'unverified', reason };
          return { ok: false, status: 'unverified', reason, diag: provPick.diag, selfShotResult };
        }
        const provOk = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const btn = modal?.querySelector('div.css-1n25x0z button[role="combobox"]');
            if (!btn) return true;
            return !btn.querySelector?.('.css-1gq2p79') && !String(btn.textContent || '').includes('*');
          })
          .catch(() => true);
        if (!provOk) {
          selfShotResult = { ok: false, status: 'unverified', reason: `self_shot_province_not_verified:${provStr}` };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, diag: provPick.diag, selfShotResult };
        }

        // ③ 城市*（严格在选省之后打开；复用同一级联加固 helper）
        const cityPick = await openAndPickCascadingOption({
          kind: 'self_shot_city',
          wrapperSel: 'div.css-4m2qh9',
          textPrefix: '城市',
          triggerLabel: '打开城市下拉',
          pickLabel: '选择城市',
          wantExact: zhihuCompact(cityStr),
          wantNorm: normalizeZhihuRegion(cityStr),
          ensureCalendarClosed: false,
        });
        if (!cityPick.ok) {
          const reason =
            cityPick.reason === 'self_shot_city_combobox_not_found'
              ? 'self_shot_city_combobox_not_found'
              : `self_shot_city_not_found:${cityStr}`;
          selfShotResult = { ok: false, status: 'unverified', reason };
          return { ok: false, status: 'unverified', reason, diag: cityPick.diag, selfShotResult };
        }
        const cityOk = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const btn = modal?.querySelector('div.css-4m2qh9 button[role="combobox"]');
            if (!btn) return true;
            return !btn.querySelector?.('.css-1gq2p79') && !String(btn.textContent || '').includes('*');
          })
          .catch(() => true);
        if (!cityOk) {
          selfShotResult = { ok: false, status: 'unverified', reason: `self_shot_city_not_verified:${cityStr}` };
          return { ok: false, status: 'unverified', reason: selfShotResult.reason, diag: cityPick.diag, selfShotResult };
        }

        selfShotResult = { ok: true, status: 'applied', actual: true, date: dateStr, province: provStr, city: cityStr };
      } else {
        // selfShot === false：不开启，若当前为 ON 则点击关闭并回读
        const curSw = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const lbl = modal?.querySelector('label.Switch');
            const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
            if (!inp) return null;
            const target = lbl || inp;
            const r = target.getBoundingClientRect();
            return { checked: Boolean(inp.checked), x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 16), h: Math.max(r.height, 16) };
          })
          .catch(() => null);
        if (curSw?.checked) {
          await zhaClickAt(page, curSw, '关闭自行拍摄开关', step);
          await sleep(250);
          await page
            .evaluate(() => {
              const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
              const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
              if (inp && inp.checked) inp.click();
            })
            .catch(() => {});
          await sleep(200);
        }
        const selfOk = await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const inp = modal?.querySelector('label.Switch > input.Switch-input[type="checkbox"], input.Switch-input[type="checkbox"]');
            return inp ? Boolean(inp.checked) === false : null;
          })
          .catch(() => null);
        if (selfOk !== true) {
          selfShotResult = { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified' };
          return { ok: false, status: 'unverified', reason: 'content_source_self_shot_not_verified', selfShotResult };
        }
        selfShotResult = { ok: true, status: 'applied', actual: false };
      }
    }

    // R19-C2 确认前双守卫：
    // ① button 自身 disabled=false && aria-disabled!=='true'
    // ② 弹窗内不再有含 '*' / .css-1gq2p79 的必填未填按钮（self_shot=true 时「确认添加」全程不是 DOM disabled！）
    const remainingRequired = await queryRequiredButtons();
    if (remainingRequired.length > 0) {
      return {
        ok: false,
        status: 'unverified',
        reason: 'content_source_required_fields_remaining',
        diag: { remainingRequired },
        selfShotResult,
      };
    }

    // 重新量取「确认添加」矩形（self_shot=true 展开后弹窗变高，绝不缓存旧坐标）
    const measureConfirm = () =>
      page
        .evaluate(() => {
          const modal = [...document.querySelectorAll('.Modal')].find((m) => {
            const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
            return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || '')) && /添加内容来源/.test(m.textContent || '');
          });
          const btn =
            [...(modal?.querySelectorAll('button') || [])].find((b) => /确认添加/.test(String(b.textContent || ''))) ||
            modal?.querySelector('button.Button--primary.Button--blue, button.css-7uw0ru, button.css-1m4nhvn, button.Button--primary');
          if (!btn) return null;
          const ariaDis = btn.getAttribute?.('aria-disabled') === 'true';
          if (btn.disabled || ariaDis) return { disabled: true, ariaDisabled: ariaDis };
          btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
          const r = btn.getBoundingClientRect();
          return { disabled: false, x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 24) };
        })
        .catch(() => null);

    const confirmDeadline = Date.now() + timeoutMs;
    let confirm = null;
    while (Date.now() < confirmDeadline) {
      confirm = await measureConfirm();
      if (confirm && !confirm.disabled) break;
      await sleep(150);
    }
    if (!confirm || confirm.disabled) return { ok: false, status: 'unverified', reason: 'content_source_confirm_disabled', selfShotResult };
    await zhaClickAt(page, confirm, '确认添加内容来源', step, { texts: ['确认添加'], cls: 'Button--primary', contains: true });
    const deadline = Date.now() + Math.max(timeoutMs, 2500);
    let closed = false;
    let rowText = '';
    let retriedConfirm = false;
    let lastModalDiag = null;
    while (Date.now() < deadline) {
      await sleep(150);
      const st = await page
        .evaluate(() => {
          const modal = [...document.querySelectorAll('.Modal')].find((m) => {
            const r = m.getBoundingClientRect ? m.getBoundingClientRect() : { width: 1, height: 1 };
            return r.width > 0 && r.height > 0 && !/Modal-exit/.test(String(m.className || '')) && /添加内容来源/.test(m.textContent || '');
          });
          const row = [...document.querySelectorAll('div.css-tav76q, div.css-1pysja1')].find((r) => /内容来源|信息来源/.test(r.textContent || ''));
          return {
            modal: Boolean(modal),
            rowText: String(row?.textContent || '').trim(),
            modalSnippet: modal ? String(modal.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '',
          };
        })
        .catch(() => null);
      lastModalDiag = st;
      if (st && !st.modal) {
        closed = true;
        rowText = st.rowText;
        break;
      }
      if (!retriedConfirm && deadline - Date.now() < Math.max(timeoutMs, 2500) - 900) {
        retriedConfirm = true;
        await page
          .evaluate(() => {
            const modal = [...document.querySelectorAll('.Modal')].find((m) => /添加内容来源/.test(m.textContent || ''));
            const btn =
              [...(modal?.querySelectorAll('button') || [])].find((b) => /确认添加/.test(String(b.textContent || ''))) ||
              modal?.querySelector('button.Button--primary.Button--blue, button.css-7uw0ru, button.css-1m4nhvn, button.Button--primary');
            if (btn && !btn.disabled) btn.click();
          })
          .catch(() => {});
      }
    }
    if (!closed) {
      return {
        ok: false,
        status: 'unverified',
        reason: 'content_source_modal_not_closed',
        diag: { modalSnippet: lastModalDiag?.modalSnippet || '', rowText: lastModalDiag?.rowText || '', remainingRequired },
        selfShotResult,
      };
    }
    return {
      ok: true,
      status: 'applied',
      actual: label,
      rowText: rowText || label,
      selfShotResult,
      diag: { sourceSelected: label, srcExpanded: srcRead?.expanded ?? null, selfShot: selfShot ?? null, remainingRequired: [], confirmClicked: true, modalClosed: true },
    };
  } finally {
    // R19-A2 / R19-C2：无论成功/失败，退出前先收起 Calendar/Popover，再收起残留弹窗，避免遮挡后续 schedule_at！
    await closeZhihuOpenPopoverIfAny(page).catch(() => {});
    await closeZhihuContentSourceModalIfOpen(page, step).catch(() => {});
  }
}

/** 正文之后：发布设置（封面 + 创作声明）+ 专栏（业务字段，不猜） */
async function afterBody({ page, args, STEP, job, fieldsReport }) {
  // R18 实测：当前版本知乎文章编辑器已无「专栏 / 转载规范 / 评论权限」控件。
  if (args.column !== undefined && args.column !== null && String(args.column).trim() !== '') {
    warn(STEP, '知乎文章编辑器不存在「专栏」控件，column 未执行');
    if (fieldsReport) fieldsReport.unverified('column', job?.field_sources?.column || 'args', String(args.column), 'platform_unavailable');
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('column', 'platform_unavailable');
  }

  // 封面：知乎专栏文章封面**可不传**（上游口径）→ 失败只告警
  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn(STEP, '没给封面（--cover）—— 知乎专栏文章封面可不传，按空处理');
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  } else if (!fs.existsSync(cover)) {
    warn(STEP, '封面文件不存在：' + cover + ' —— 知乎封面可不传，可人工补');
    if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'missing', 'cover_file_missing');
  } else {
    const r = await uploadCoverViaPanel(page, cover, { step: STEP });
    if (r.ok) {
      log(STEP, '封面上传完成（入口：' + r.via + '）');
      if (fieldsReport) fieldsReport.applied('cover', 'job', cover, r.via);
    } else {
      warn(STEP, '封面上传没成功：' + r.why + ' —— 知乎封面可不传，可人工补');
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
    }
  }

  // Wave 4C / R19-A2 / Wave 4C-3：点击底栏「发布设置」并等全部目标二级控件挂载后再操作
  const wantDecl = args.contentDeclaration ?? job?.fields?.content_declaration;
  const wantReward = args.rewardSetting ?? job?.fields?.reward_setting;
  const wantSource = args.contentSource ?? job?.fields?.content_source;
  const wantSelfShot = args.selfShot ?? job?.fields?.self_shot;
  const wantSelfShotDate = args.selfShotDate ?? job?.fields?.self_shot_date;
  const wantSelfShotProvince = args.selfShotProvince ?? job?.fields?.self_shot_province;
  const wantSelfShotCity = args.selfShotCity ?? job?.fields?.self_shot_city;
  const wantSchedule = args.scheduleAt ?? job?.fields?.schedule_at;
  const expectLabels = [];
  if (wantDecl !== undefined && wantDecl !== null && String(wantDecl).trim() !== '') expectLabels.push('创作声明');
  if (wantReward !== undefined && wantReward !== null) expectLabels.push('送礼物设置');
  if (wantSource !== undefined && wantSource !== null && String(wantSource).trim() !== '') expectLabels.push('内容来源');
  if (expectLabels.length || Boolean(wantSchedule)) {
    const ps = await ensureZhihuArticlePublishSettingsOpen(page, { step: STEP, expect: expectLabels });
    if (ps.missing?.length) {
      warn(STEP, `专栏发布设置二级控件未全部挂载：missing=${ps.missing.join(',')} found=${(ps.found || []).join(',')}`);
    }
  }

  // Wave 4C 创作声明（严格 skip-unset；legacy ai_generated / cfg.declareAi 兼容）
  if (wantDecl !== undefined && wantDecl !== null && String(wantDecl).trim() !== '') {
    const d = await setZhihuArticleContentDeclaration(page, wantDecl, { step: STEP });
    if (d.ok) {
      log(STEP, '创作声明：' + (d.label || wantDecl));
      if (fieldsReport) fieldsReport.applied('content_declaration', job?.field_sources?.content_declaration || 'args', String(wantDecl), d.status || 'applied', d.label);
    } else if (d.status === 'failed') {
      warn(STEP, `创作声明失败（${d.reason}）`);
      if (fieldsReport) fieldsReport.failed('content_declaration', job?.field_sources?.content_declaration || 'args', String(wantDecl), 'failed', d.reason);
    } else {
      warn(STEP, `创作声明未确认（${d.reason}${d.diag ? ` diag=${JSON.stringify(d.diag)}` : ''}）`);
      if (fieldsReport) fieldsReport.unverified('content_declaration', job?.field_sources?.content_declaration || 'args', String(wantDecl), `${d.reason}${d.diag ? ` diag=${JSON.stringify(d.diag)}` : ''}`);
    }
  } else if (args.aiGenerated !== undefined || cfg.declareAi()) {
    const wantAi = args.aiGenerated !== undefined ? Boolean(args.aiGenerated) : cfg.declareAi();
    if (wantAi) {
      const d = await setAiDeclaration(page, { step: STEP });
      if (d.ok) {
        log(STEP, '创作声明：' + d.picked);
        if (fieldsReport) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true, d.picked);
      } else {
        warn(STEP, '创作声明没设上：' + d.why + ' —— AI 声明要人工补');
        if (fieldsReport) fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'args', true, d.why || 'not_found');
      }
    } else if (fieldsReport) {
      fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
    }
    if (fieldsReport) fieldsReport.skippedUnset('content_declaration', 'legacy_ai_generated_used');
  } else {
    if (fieldsReport) {
      fieldsReport.skippedUnset('content_declaration', 'unset');
      fieldsReport.skippedUnset('ai_generated', 'unset');
    }
  }

  // Wave 4C 送礼物设置（布尔，先读后写）
  if (wantReward === undefined || wantReward === null) {
    if (fieldsReport) fieldsReport.skippedUnset('reward_setting', 'unset');
  } else {
    const rr = await setZhihuArticleRewardSetting(page, wantReward, { step: STEP });
    if (rr.ok) {
      if (fieldsReport) fieldsReport.applied('reward_setting', job?.field_sources?.reward_setting || 'args', wantReward, rr.status || 'applied', String(wantReward));
    } else if (rr.status === 'failed') {
      if (fieldsReport) fieldsReport.failed('reward_setting', job?.field_sources?.reward_setting || 'args', String(wantReward), 'failed', rr.reason);
    } else {
      warn(STEP, `送礼物设置未确认（${rr.reason || 'unknown'}${rr.diag ? ` diag=${JSON.stringify(rr.diag)}` : ''}）`);
      if (fieldsReport) fieldsReport.unverified('reward_setting', job?.field_sources?.reward_setting || 'args', String(wantReward), `${rr.reason || 'unknown'}${rr.diag ? ` diag=${JSON.stringify(rr.diag)}` : ''}`);
    }
  }

  // Wave 4C / R19-C2 内容来源（enum + 可选自行拍摄及三必填项）；未设 → 严格 skip-unset
  if ((wantSource === undefined || wantSource === null || String(wantSource).trim() === '') && (wantSelfShot === undefined || wantSelfShot === null)) {
    if (fieldsReport) {
      fieldsReport.skippedUnset('content_source', 'unset');
      fieldsReport.skippedUnset('self_shot', 'unset');
      fieldsReport.skippedUnset('self_shot_date', 'unset');
      fieldsReport.skippedUnset('self_shot_province', 'unset');
      fieldsReport.skippedUnset('self_shot_city', 'unset');
    }
  } else if (wantSource === undefined || wantSource === null || String(wantSource).trim() === '') {
    warn(STEP, '内容来源未选择，self_shot 需配合 content_source，整组跳过');
    if (fieldsReport) {
      fieldsReport.skippedUnset('content_source', 'unset');
      fieldsReport.unverified('self_shot', job?.field_sources?.self_shot || 'args', String(wantSelfShot), 'content_source_required');
      fieldsReport.skippedUnset('self_shot_date', 'unset');
      fieldsReport.skippedUnset('self_shot_province', 'unset');
      fieldsReport.skippedUnset('self_shot_city', 'unset');
    }
  } else {
    const cr = await setZhihuArticleContentSource(page, wantSource, wantSelfShot, {
      step: STEP,
      selfShotDate: wantSelfShotDate,
      selfShotProvince: wantSelfShotProvince,
      selfShotCity: wantSelfShotCity,
    });
    if (cr.ok) {
      if (fieldsReport) fieldsReport.applied('content_source', job?.field_sources?.content_source || 'args', String(wantSource), 'applied', cr.actual);
      if (wantSelfShot === undefined || wantSelfShot === null) {
        if (fieldsReport) {
          fieldsReport.skippedUnset('self_shot', 'unset');
          fieldsReport.skippedUnset('self_shot_date', 'unset');
          fieldsReport.skippedUnset('self_shot_province', 'unset');
          fieldsReport.skippedUnset('self_shot_city', 'unset');
        }
      } else {
        if (fieldsReport) fieldsReport.applied('self_shot', job?.field_sources?.self_shot || 'args', wantSelfShot, 'applied', String(wantSelfShot));
        if (wantSelfShot === true) {
          if (fieldsReport) {
            fieldsReport.applied('self_shot_date', job?.field_sources?.self_shot_date || 'args', String(wantSelfShotDate), 'applied', cr.selfShotResult?.date || String(wantSelfShotDate));
            fieldsReport.applied('self_shot_province', job?.field_sources?.self_shot_province || 'args', String(wantSelfShotProvince), 'applied', cr.selfShotResult?.province || String(wantSelfShotProvince));
            fieldsReport.applied('self_shot_city', job?.field_sources?.self_shot_city || 'args', String(wantSelfShotCity), 'applied', cr.selfShotResult?.city || String(wantSelfShotCity));
          }
        } else if (fieldsReport) {
          fieldsReport.skippedUnset('self_shot_date', 'unset');
          fieldsReport.skippedUnset('self_shot_province', 'unset');
          fieldsReport.skippedUnset('self_shot_city', 'unset');
        }
      }
    } else if (cr.status === 'failed') {
      warn(STEP, `内容来源失败（${cr.reason}）`);
      if (fieldsReport) {
        fieldsReport.failed('content_source', job?.field_sources?.content_source || 'args', String(wantSource), 'failed', cr.reason);
        if (wantSelfShot === undefined || wantSelfShot === null) {
          fieldsReport.skippedUnset('self_shot', 'unset');
        } else {
          fieldsReport.unverified('self_shot', job?.field_sources?.self_shot || 'args', String(wantSelfShot), cr.selfShotResult?.reason || cr.reason);
        }
      }
    } else {
      warn(STEP, `内容来源未确认（${cr.reason}${cr.diag ? ` diag=${JSON.stringify(cr.diag)}` : ''}）`);
      if (fieldsReport) {
        fieldsReport.unverified('content_source', job?.field_sources?.content_source || 'args', String(wantSource), `${cr.reason}${cr.diag ? ` diag=${JSON.stringify(cr.diag)}` : ''}`);
        if (wantSelfShot === undefined || wantSelfShot === null) {
          fieldsReport.skippedUnset('self_shot', 'unset');
        } else {
          fieldsReport.unverified('self_shot', job?.field_sources?.self_shot || 'args', String(wantSelfShot), cr.selfShotResult?.reason || cr.reason);
        }
      }
    }
  }

  // R18 实测：动态推荐问题 / 话题搜索未自动化 → 严格 skip-unset，显式值只报未确认
  const wantQuestion = args.questionSubmit ?? job?.fields?.question_submit;
  if (wantQuestion === undefined || wantQuestion === null || String(wantQuestion).trim() === '') {
    if (fieldsReport) fieldsReport.skippedUnset('question_submit', 'unset');
  } else if (fieldsReport) {
    fieldsReport.unverified('question_submit', job?.field_sources?.question_submit || 'args', String(wantQuestion), 'dynamic_question_picker_not_automated');
  }
  const wantTopics = args.topics ?? job?.fields?.topics;
  if (wantTopics === undefined || wantTopics === null || (Array.isArray(wantTopics) && wantTopics.length === 0)) {
    if (fieldsReport) fieldsReport.skippedUnset('topics', 'unset');
  } else if (fieldsReport) {
    fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', Array.isArray(wantTopics) ? wantTopics.join(',') : String(wantTopics), 'dynamic_topic_picker_not_automated');
  }
  const wantReprint = args.reprintPolicy ?? job?.fields?.reprint_policy;
  if (wantReprint === undefined || wantReprint === null || String(wantReprint).trim() === '') {
    if (fieldsReport) fieldsReport.skippedUnset('reprint_policy', 'platform_unavailable');
  } else if (fieldsReport) {
    fieldsReport.unverified('reprint_policy', job?.field_sources?.reprint_policy || 'args', String(wantReprint), 'platform_unavailable');
  }
  const wantArticleComment = args.commentPolicy ?? job?.fields?.comment_policy;
  if (wantArticleComment === undefined || wantArticleComment === null || String(wantArticleComment).trim() === '') {
    if (fieldsReport) fieldsReport.skippedUnset('comment_policy', 'platform_unavailable');
  } else if (fieldsReport) {
    fieldsReport.unverified('comment_policy', job?.field_sources?.comment_policy || 'args', String(wantArticleComment), 'platform_unavailable');
  }

  // v2.7.0 定时发布：具体时刻 → 真填写（弹窗设日期时间 → 弹窗「确认」只应用到表单 → 回读 → 留在定时态）；
  // true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（verified_readonly，不再算 applied）
  const schedParsed = parseScheduleAt(wantSchedule);
  const schedSrc = job?.field_sources?.schedule_at || 'args';
  if (schedParsed.kind === 'unset') {
    if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');
  } else if (!schedParsed.ok) {
    warn(STEP, `专栏定时发布格式非法（${schedParsed.code}）→ 不写定时`);
    if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, String(wantSchedule), 'failed', schedParsed.code);
  } else if (schedParsed.kind === 'verify') {
    const sr = await verifyZhihuArticleSchedule(page, { step: STEP });
    if (sr.ok) {
      if (fieldsReport) fieldsReport.verifiedReadonly('schedule_at', schedSrc, String(wantSchedule), sr.pickers);
    } else {
      warn(STEP, `专栏定时发布只读校验未完成（${sr.reason}）`);
      if (fieldsReport) fieldsReport.unverified('schedule_at', schedSrc, String(wantSchedule), sr.reason);
    }
  } else {
    const fr = await fillZhihuSchedule(page, shanghaiParts(schedParsed.ms), {
      step: STEP,
      toggleSelector: 'div.css-1c0wm40 label.css-cebez9',
      checkboxSelector: 'div.css-1c0wm40 input[type="checkbox"].css-1i5t6yb',
      modalSelector: 'div.Modal-wrapper',
      modalHeading: '开启定时发布',
      cancelSelector: 'button.css-e7n7wj',
      confirmSelector: 'button.css-14y7lrs',
    });
    if (fr.ok) {
      log(STEP, `专栏定时发布已填入并回读：${fr.readback}（停在表单，交人工点发布）`);
      if (fieldsReport) fieldsReport.applied('schedule_at', schedSrc, String(wantSchedule), fr.readback);
    } else {
      warn(STEP, `专栏定时发布填写失败（${fr.reason}）→ 交人工，不降级为立即发布`);
      if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, String(wantSchedule), fr.reason || 'failed', fr.reason || 'schedule_fill_failed');
    }
  }
}

export async function verifyZhihuArticleSchedule(page, { step = 'zhihu-article' } = {}) {
  return verifySchedule(page, {
    toggleSelector: 'div.css-1c0wm40 label.css-cebez9',
    checkboxSelector: 'div.css-1c0wm40 input[type="checkbox"].css-1i5t6yb',
    modalSelector: 'div.Modal-wrapper',
    modalHeading: '开启定时发布',
    cancelSelector: 'button.css-e7n7wj',
    cancelText: '取消',
    step,
  });
}

/**
 * 台账里记着的旧空间若已被回收（关闭 / 删除），运行器照着 spaceId 去接管必然失败
 * （task space not found → 整单白跑一轮，还会再留一条待核占用）。2026-12-22 实测踩到：
 * 人工收掉了上一轮的空间，重填时运行器仍去接管它。
 * 跑之前先核实：空间还在 → 什么都不做，照常交给运行器接管；
 * 空间已不在 → 撤掉 spaceId，让运行器按名新开一个干净空间（现场已不存在，没有什么可保留的）。
 * ⚠ 「空间归用户」（接管被拒的硬停止）不归这里管：那是运行器原样抛出的信号，不能绕。
 */
async function dropRecycledSpaceId() {
  const a = globalThis.__OP_ARGS__;
  const id = Number(a && a.spaceId);
  if (!id) return;
  let spaces;
  try {
    spaces = await listTaskSpaces();
  } catch (e) {
    warn('space', '查不到空间列表（' + (e && e.message ? e.message : e) + '）→ 不动 spaceId，照常接管');
    return;
  }
  if ((Array.isArray(spaces) ? spaces : []).some((s) => Number(s && s.id) === id)) return;
  delete a.spaceId;
  log('space', '台账记的空间 spaceId=' + id + ' 已不存在（被关闭 / 回收）→ 不接管，按名新开干净空间');
}

// ─────────────────────────────────────────────────────────────────────────
//  正文与正文图（原 lib/zhihu-images.mjs，2026-12-23 并入本文件）
//  知乎 Draft.js 编辑器的定案做法：预传取址 → 撤销清空 → 带地址整篇粘贴 + 回读判定。
//  纯函数都导出，离线测试直接 import 本文件（先置 globalThis.__OP_NO_AUTORUN = true）。
//  坑位手册：references/platforms/zhihu-article.md
// ─────────────────────────────────────────────────────────────────────────

/**
 * 正文图的来路（2026-12-21 定案：EgoLite 实测 + 读知乎编辑器 7237.app.js 模块 33016）
 *
 * ── 为什么不能把图内联成 base64 ──────────────────────────────────────────
 * 知乎编辑器粘贴预处理对 <img> 只看 src 是不是 http(s)（htmlToEntity：isHttpSrc(img)）：
 * 不是就当场换成「图片导入失败，请重新上传」占位图，且不发任何上传请求 —— 等多久都不会好。
 * 占位图自己也在 zhimg.com 上 —— 按域名回读会把它算成「已传图床」：2026-12-21 的 007 期
 * 13/13 全是占位图，却被判成 zhimg=13。
 * 外链 http(s) 图走的是「让知乎服务器去抓图转存」（不在 zhihu/zhimg 域名 → upload:{type:"url"}），
 * 本线图床只有 HTTP，同样抓不到。
 *
 * ── 定案做法：预传取址 → 撤销清空 → 带地址整篇粘贴 ──────────────────────
 * ① 预传：图片插件带着一个隐藏的文件输入框
 *      <input type="file" multiple accept="image/webp,…,image/avif,…">
 *    给它设本地文件 → 编辑器自己上传，约 2.5s/张，得到知乎图床地址（pic-private.zhihu.com/v2-… 或 pic1.zhimg.com/80/v2-…_1440w.*）。
 *    在**空白编辑器**里逐张传：每传一张认一张新图块，按顺序把「本地文件 → 知乎地址」对上。
 *    ⚠ 编辑器自己只等约 30s（POST /api/images 按文件哈希建记录 → 每 5s 轮询 → 30s 没等到 success 就判超时）：
 *      知乎图片服务偶发处理慢过 30s（2026-12-22 实测，一阵一阵的，同一文件前后两次超时、第三次 1.4s）。
 *      超时后图块进出错态 —— 一块铺满图块的遮罩，平时写「上传失败」、鼠标悬停时才写「重试」（同一个按钮）。
 *      这不是真失败（那条图片记录事后仍是 success）。驱动点这块遮罩接着等，
 *      每张图最多 UPLOAD_RETRY_MAX 次、整篇最多 UPLOAD_RETRY_TOTAL_MAX 次，用完才判失败。
 *      ⚠ 只认「重试」两个字会永远点不到：驱动正常跑时鼠标不在图块上，遮罩写的是「上传失败」（2026-12-22 实测踩过）。
 * ② 清空：连按 Ctrl+Z 撤销到空白（每张图占一步撤销）。
 *    ⚠ 不能用 Ctrl+A + Backspace：这个编辑器里 Ctrl+A 不选全文，而是把光标重置到正文开头；
 *    ⚠ 也不能从末尾按 Backspace 逐个删图块（实测删不动）。
 * ③ 整篇粘贴：把正文里每个 <img> 的地址换成①拿到的知乎地址，其余不动，剪贴板整篇粘一次。
 *    编辑器对 zhihu/zhimg 域名的图**直接沿用、不再上传**（oC = img => !/(zhihu|zhimg)\.com/.test(img.src)）
 *    → 图的位置完全由 HTML 决定。
 *
 * ── 为什么不用「粘一段文字 → 插一张图」逐段来 ────────────────────────────
 * 2026-12-21 实测过一版：原生上传的图块落在「设文件那一刻 Draft.js 选区所在处」（编辑器代码是先
 * getEditorState() 再 AtomicBlockUtils.insertAtomicBlock），而自动化粘贴之后这个选区并不一定在正文末尾
 * → 13 张图全传成了，位置却乱：有的插进段落中间，有 8 张堆在文末且顺序倒置。依赖光标的做法不可靠。
 *
 * ⚠ 图传不上 / 有占位图 / 位置不对 = **整单失败**（不再「只贴文字 + 告警」）：双语长文的插图是正文的一半，
 *   交出去一份缺图或图错位的稿子，比失败更糟。
 */

/** 知乎编辑器「图片导入失败，请重新上传」占位图的图 ID（编辑器常量；命中即失败，绝不能算成功） */
const IMPORT_FAIL_PLACEHOLDER = '4f89913ab376925632be5823a038f938';

/** 知乎自家的图床地址（上传完成的图、粘贴时直接沿用的图都长这样） */
const ZHIHU_IMG_SRC = /^https?:\/\/[^/]*(zhimg|zhihu)\.com/i;

/** 图块自带的图注输入框的占位文案（它算进编辑器的 textContent，但不是正文） */
const CAPTION_PLACEHOLDER = '添加图片注释，不超过 140 字（可选）';

/** 图位上下文核对时，每张图前后各取多少个字（只计字母、数字、汉字） */
const CONTEXT_CHARS = 12;

/** 正文按 <img> 切段时用的图位标记（HTML 里不可能出现的串） */
const IMG_TOKEN = '\n@@OP_ZHIHU_IMG@@\n';

/** 预传时一张图：编辑器报上传超时后，最多点几次它自带的「重试」（每次要先白等编辑器的约 30s） */
export const UPLOAD_RETRY_MAX = 3;
/**
 * 预传时整篇正文：所有图加起来最多点几次「重试」。
 * 图服务整体变慢时别一张一张把时间耗光 —— 用完当场判失败，日志里说清是超时。
 * ⚠ 槽位超时预算（06_tools/lib/slot-timeout.mjs 的 NATIVE_UPLOAD_RETRY_MS）按这个数留余量，改一起改。
 */
export const UPLOAD_RETRY_TOTAL_MAX = 6;

/**
 * 出错态出现前等了多久算「超时」。编辑器自己的超时约 30s（2026-12-22 实测 30.3s），
 * 而网络不通 / 建不了记录这类失败几秒内就出错 —— 两种出错态界面一模一样，只能按耗时分。
 */
export const UPLOAD_ERROR_SLOW_MS = 25_000;

/** 出错态那块遮罩上的文字：平时「上传失败」，鼠标悬停时才是「重试」（同一个按钮；读编辑器代码 2026-12-22 证实） */
const UPLOAD_ERROR_TEXTS = ['上传失败', '重试'];

/**
 * 把正文 HTML 按 <img> 切成「文字段 / 图位」交替的序列。
 * 返回 { texts, images }：texts[k] 是第 k 个图位**之前**的文字段（可为空串），
 * texts.length === images + 1；texts 里不再含任何 <img>。
 */
export function splitByImages(html) {
  const marked = String(html || '')
    // 独占一个段落的图：连 <p> 一起换成图位（不留空段落）
    .replace(/<p>\s*<img\b[^>]*>\s*<\/p>/gi, IMG_TOKEN)
    // 其余的图（figure 包裹的 / 行内的 / 裸的）：只换 <img> 本身
    .replace(/<img\b[^>]*>/gi, IMG_TOKEN);
  const texts = marked.split(IMG_TOKEN);
  return { texts, images: texts.length - 1 };
}

/**
 * 把正文里的第 i 个 <img> 换成第 i 个已上传的知乎地址（纯函数）。
 * src 换掉，补上编辑器自己导出图片时带的那几个元数据属性（data-caption / data-size / data-rawwidth / data-rawheight），
 * alt 保留，其余属性不要（srcset 之类会让编辑器再去抓别的地址）。
 * @param {string} html
 * @param {Array<{src:string,w?:number,h?:number}>} urls 与正文里 <img> 按顺序一一对应
 * @param {{keepRest?:boolean}} [o]  keepRest = 本地图不够、 urls 比图位少时，多出来的 <img> **原样保留**
 *                                                （正文原地址；2026-12-23 起不再因此整单失败）
 */
export function rewriteImageSrcs(html, urls, { keepRest = false } = {}) {
  const list = Array.isArray(urls) ? urls : [];
  let i = 0;
  const out = String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const u = list[i];
    i++;
    if (u === undefined) return tag; // 多出来的 <img>：keepRest 时原样保留，否则留给下面的数量核对报错
    const src = String(u.src || '');
    // 地址会原样进 HTML 属性：必须是知乎图床，且不能带引号 / 尖括号 / 空白
    if (!ZHIHU_IMG_SRC.test(src) || /["'<>\s]/.test(src)) throw new Error('第 ' + i + ' 个图址不是合格的知乎图床地址：' + JSON.stringify(src.slice(0, 80)));
    const alt = /alt="([^"]*)"/i.exec(tag);
    const dims = u.w > 0 && u.h > 0 ? ' data-rawwidth="' + u.w + '" data-rawheight="' + u.h + '"' : '';
    return '<img src="' + src + '"' + (alt ? ' alt="' + alt[1] + '"' : '') + ' data-caption="" data-size="normal"' + dims + '>';
  });
  if (i < list.length || (i > list.length && !keepRest)) {
    throw new Error('正文 <img> 有 ' + i + ' 个，已上传的图有 ' + list.length + ' 个 —— 对不上');
  }
  return out;
}

/** 本地图片的像素宽高（PNG 读 IHDR，JPEG 扫 SOF 段）；读不出返回 null */
function localImageSize(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(24);
    fs.readSync(fd, buf, 0, 24, 0);
    fs.closeSync(fd);
    if (buf.toString('ascii', 1, 4) === 'PNG') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  } catch {
    /* 不是 PNG 或读不了 → 试 JPEG */
  }
  try {
    const b = fs.readFileSync(file);
    if (b[0] !== 0xff || b[1] !== 0xd8) return null;
    let i = 2;
    while (i < b.length - 9) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const mk = b[i + 1];
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) {
        return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      }
      i += 2 + b.readUInt16BE(i + 2);
    }
  } catch {
    /* 读不出 */
  }
  return null;
}

/**
 * 判定回读到的图是否全部合格（纯函数，离线可测）。
 * @param {Array<{src:string,placeholder:boolean,uploading:boolean,error?:boolean,nw:number,nh:number}>} imgs 编辑器里按顺序的图
 * @param {{expectImgs:number, localDims?:Array<{w:number,h:number}|null>, keptFrom?:number}} o
 *        keptFrom = 从第几张起（0 起）是「没有本地图、保留正文原地址」的图位 —— 这些图不在知乎图床上是预期的，
 *        只提醒不判不合格；地址相同也不算传串（原文本来就可能重复用图）。占位图 / 没加载出来照样判不合格。
 * @returns {string[]} 问题清单；空数组 = 全部合格
 */
export function judgeImages(imgs, { expectImgs = 0, localDims = [], keptFrom = Infinity } = {}) {
  const problems = [];
  if (!expectImgs) return problems;
  if (imgs.length !== expectImgs) {
    problems.push('编辑器里有图的块 ' + imgs.length + ' 个，期望 ' + expectImgs);
  }
  const seen = new Map();
  imgs.forEach((im, i) => {
    const n = i + 1;
    if (!im) return;
    const src = String(im.src || '');
    const kept = i >= keptFrom;
    if (im.placeholder) problems.push('第 ' + n + ' 张是「图片导入失败」占位图');
    else if (im.error) problems.push('第 ' + n + ' 张编辑器报上传失败');
    else if (im.uploading) problems.push('第 ' + n + ' 张还在上传中');
    else if (!ZHIHU_IMG_SRC.test(src) && !kept) problems.push('第 ' + n + ' 张的地址不在知乎图床上（' + src.slice(0, 60) + '）');
    if (!(im.nw > 0 && im.nh > 0)) problems.push('第 ' + n + ' 张没加载出来（naturalWidth=0）');
    // 同一张图传两次地址也不同；地址相同 = 图传串了 / 全是同一张占位图
    const key = src.split('?')[0].replace(/^[a-z]+:/i, '');
    if (key && !kept) {
      if (seen.has(key)) problems.push('第 ' + n + ' 张与第 ' + seen.get(key) + ' 张地址相同（图传串了）');
      else seen.set(key, n);
    }
    // 画面比例对本地文件（知乎会把宽边压到 1440，比例不变）：图位与本地文件顺序错位时在这里露馅
    const d = localDims[i];
    if (d && d.w > 0 && d.h > 0 && im.nw > 0 && im.nh > 0 && Math.abs(im.nw / im.nh - d.w / d.h) > 0.03) {
      problems.push(
        '第 ' + n + ' 张画面比例对不上：编辑器里 ' + im.nw + '×' + im.nh + '，本地文件 ' + d.w + '×' + d.h + '（图位与本地文件顺序不一致？）'
      );
    }
  });
  return problems;
}

/** 只留字母、数字、汉字（标点、空白、列表符号都不计），用来比「图前 / 图后」的边界文字 */
const lettersOnly = (s) =>
  String(s || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&[a-z]+;/gi, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

/**
 * 按块顺序取每张图「紧邻的前文 / 后文」（纯函数）。
 * @param {Array<{img?:boolean,text?:string}>} blocks 顶层块：图块 {img:true}，文字块 {text}
 * @returns {Array<{before:string,after:string}>} 第 k 项 = 第 k 张图：before 是它前面（上一张图之后）文字的末 n 个字，after 是它后面（下一张图之前）文字的前 n 个字
 */
export function imageContexts(blocks, n = CONTEXT_CHARS) {
  const out = [];
  let before = '';
  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i].img) {
      before += lettersOnly(blocks[i].text);
      continue;
    }
    let after = '';
    for (let j = i + 1; j < blocks.length && !blocks[j].img; j++) after += lettersOnly(blocks[j].text);
    out.push({ before: before.slice(-n), after: after.slice(0, n) });
    before = '';
  }
  return out;
}

/**
 * 判定图位上下文是否与源文一致（纯函数）。
 * 逐张比「图前」的结尾和「图后」的开头：两边按公共长度比 —— 编辑器少渲染几个字能看出来，多了也能看出来；
 * 有一边读不到文字（空）就不比（不冤枉）。比例核对抓不住「两张同尺寸的图调个儿」「图挪到别的段落」，这里补上。
 * @param {Array<{before:string,after:string}>} expect 源文的图位上下文
 * @param {Array<{before:string,after:string}>} live 编辑器里的图位上下文
 * @returns {string[]} 问题清单
 */
export function judgeImageContexts(expect, live) {
  const problems = [];
  const sameTail = (a, b) => {
    const m = Math.min(a.length, b.length);
    return m === 0 || a.slice(a.length - m) === b.slice(b.length - m);
  };
  const sameHead = (a, b) => {
    const m = Math.min(a.length, b.length);
    return m === 0 || a.slice(0, m) === b.slice(0, m);
  };
  const count = Math.max(expect.length, live.length);
  for (let k = 0; k < count; k++) {
    const e = expect[k];
    const l = live[k];
    if (!e) {
      problems.push('第 ' + (k + 1) + ' 张图是源文里没有的（源文 ' + expect.length + ' 张，编辑器里 ' + live.length + ' 张）');
      continue;
    }
    if (!l) {
      problems.push('第 ' + (k + 1) + ' 张图在编辑器里没找到（源文有 ' + expect.length + ' 张，编辑器里 ' + live.length + ' 张）');
      continue;
    }
    if (!sameTail(e.before, l.before) || !sameHead(e.after, l.after)) {
      problems.push(
        '第 ' + (k + 1) + ' 张图的位置对不上：图前应以「' + e.before + '」结尾、图后应以「' + e.after + '」开头；' +
          '实际图前「' + l.before + '」、图后「' + l.after + '」'
      );
    }
  }
  return problems;
}

/**
 * 图位对应的本地文件（**按正文出现顺序**）：
 *   ① 任务文件里的 job.assets.inline_images —— 投递引擎按 publish.json 的登记顺序写进来的（契约顺序，最可靠）
 *   ② 没有登记时列投递单 media-longform/ 目录，按文件名排序 —— 手填参数直跑时的兜底；
 *      文件名顺序 ≠ 正文顺序时，靠填单后的画面比例 / 图位上下文回读拦下
 * @returns {{files:string[], from:'inline_images'|'media-longform', missing:string[]}} missing = 登记了却不在磁盘上的
 */
export function resolveImageFiles(job, deliveryRoot) {
  const under = (p) => (path.isAbsolute(p) ? p : path.join(deliveryRoot, p));
  const declared = Array.isArray(job?.assets?.inline_images) ? job.assets.inline_images : [];
  const missing = declared.filter((p) => !p || !fs.existsSync(under(p))).map((p) => String(p));
  const listed = declared.filter((p) => p && fs.existsSync(under(p)));
  if (listed.length) return { files: listed.map(under), from: 'inline_images', missing };
  const dir = job?.assets?.media_dir ? under(job.assets.media_dir) : path.join(deliveryRoot, 'media-longform');
  if (!fs.existsSync(dir)) return { files: [], from: 'media-longform', missing };
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(png|jpe?g|webp|gif)$/i.test(f))
    .sort()
    .map((f) => path.join(dir, f));
  return { files, from: 'media-longform', missing };
}

/**
 * 给编辑器里图片插件的隐藏文件输入框打唯一标记 → 返回选择器；找不到返回 null。
 * ⚠ 写文章页上有 3 个文件输入框：「导入」（.pdf,.md…）、「图片」（image/webp,…,image/avif…，多选）、
 *   「封面」（.jpeg, .jpg, .png，单选）。只认 accept 里同时有 image/png 与 image/avif 且 multiple 的那一个。
 */
async function tagImageInput(page) {
  return page
    .evaluate(() => {
      for (const el of document.querySelectorAll('[data-op-img-input]')) el.removeAttribute('data-op-img-input');
      const hit = [...document.querySelectorAll('input[type=file]')].find((i) => {
        const a = i.getAttribute('accept') || '';
        return i.multiple && /image\/png/i.test(a) && /image\/avif/i.test(a);
      });
      if (!hit) return null;
      hit.setAttribute('data-op-img-input', '1');
      return '[data-op-img-input="1"]';
    })
    .catch(() => null);
}

/** 编辑器里「有图的块」（按顺序；分割线也是 figure，但里面没有 img，不算） */
const readImageBlocks = (page) =>
  page
    .evaluate((ph) => {
      const ed = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      if (!ed) return [];
      // 编辑器里的图带 loading="lazy"：视口外的图浏览器根本不发请求 → 读尺寸前先改成立即加载
      for (const i of ed.querySelectorAll('img')) i.loading = 'eager';
      const figs = [...ed.querySelectorAll('figure')].filter((f) => f.querySelector('img'));
      return figs.map((f) => {
        const img = f.querySelector('img');
        const src = img ? img.currentSrc || img.getAttribute('src') || '' : '';
        const uploader = f.querySelector('.Editable-imageUploader');
        return {
          src,
          placeholder: src.includes(ph),
          uploading: Boolean(uploader),
          // 编辑器上传组件（Editable-imageUploader）失败时状态区带 is-error 类；上传中只显示「图片上传中」
          error: Boolean(f.querySelector('.Editable-imageUploader-status.is-error, .Editable-imageUploader-progress.is-error')),
          statusText: uploader ? (uploader.textContent || '').trim().slice(0, 40) : '',
          nw: img ? img.naturalWidth : 0,
          nh: img ? img.naturalHeight : 0,
        };
      });
    }, IMPORT_FAIL_PLACEHOLDER)
    .catch(() => []);

/**
 * 一次预传的「重试」预算：每张图各自计 image，整篇正文共用 totalUsed。
 * 只在图块报上传超时时花；花光了就不再点，当场判失败（见 judgeUploadBlock）。
 */
export function newRetryBudget({ perImage = UPLOAD_RETRY_MAX, total = UPLOAD_RETRY_TOTAL_MAX } = {}) {
  return { perImage: Number(perImage), total: Number(total), image: 0, totalUsed: 0 };
}

/** 还能不能再点一次「重试」（纯函数，不动预算） */
export function canRetryUpload(budget) {
  return Boolean(budget) && budget.image < budget.perImage && budget.totalUsed < budget.total;
}

/** 花一次「重试」预算（调用方先问过 judgeUploadBlock / canRetryUpload）：这张图记一次，整篇记一次 */
export function spendRetry(budget) {
  budget.image += 1;
  budget.totalUsed += 1;
  return budget;
}

/**
 * 图块现状 → 这一步该怎么走（纯函数；预传时每读一次图块问一次）。
 * 判定顺序就是严重程度：占位图 → 出错态 → 传完 → 超时 → 停在本地预览。
 * @param {object} b readImageBlocks 读到的那一块
 * @param {{budget?:object|null, idle?:number, expired?:boolean, uploadMs?:number, waitedMs?:number|null}} o
 *   idle = 连着几轮「既不在上传、地址又不在知乎图床上」；expired = 这一张的等待时限已过；
 *   waitedMs = 这一轮上传从插入图块（或上一次点重试）到现在等了多少毫秒 —— 用来分「超时」和「快速失败」
 * @returns {{act:'done'|'fail'|'retry'|'wait', why?:string, slow?:boolean}}
 *   act = retry = 图块进了出错态且预算还够，该点它自带的「重试」；slow = 这次出错是编辑器等超时（不是一开始就失败）
 */
export function judgeUploadBlock(b, { budget = null, idle = 0, expired = false, uploadMs = 90000, waitedMs = null } = {}) {
  const fail = (why, slow = false) => ({ act: 'fail', why, slow });
  if (b.placeholder) return fail('被换成「图片导入失败」占位图');
  if (b.error) {
    // 出错态的界面只有一种（遮罩写「上传失败」/ 悬停「重试」），是超时还是快速失败只能看等了多久；
    // 状态区要是写了别的字（比如图片服务升级维护的公告），原样带上。
    const slow = waitedMs !== null && waitedMs >= UPLOAD_ERROR_SLOW_MS;
    const secs = (ms) => Math.round(ms / 1000) + 's';
    const extra = b.statusText && !UPLOAD_ERROR_TEXTS.includes(b.statusText) ? '：' + b.statusText : '';
    const what =
      waitedMs === null
        ? '编辑器报上传失败' + extra
        : slow
          ? '编辑器等上传超时（等了 ' + secs(waitedMs) + ' 没等到图处理完）' + extra
          : '编辑器报上传失败（' + secs(waitedMs) + ' 内就出错，不是超时）' + extra;
    if (canRetryUpload(budget)) return { act: 'retry', why: what, slow };
    return fail(
      what +
        (budget && budget.image > 0 ? '（已点 ' + budget.image + ' 次「重试」' + (slow ? '，每次都要先白等编辑器的约 30s' : '') + '）' : ''),
      slow
    );
  }
  if (!b.uploading && ZHIHU_IMG_SRC.test(b.src) && b.nw > 0 && b.nh > 0) return { act: 'done' };
  if (expired) {
    return fail(
      '等了 ' + Math.round(uploadMs / 1000) + 's 仍没传完（' +
        (b.uploading ? '还在上传中' : b.src ? '地址不在知乎图床上：' + String(b.src).slice(0, 80) : '图没加载出来') +
        '）'
    );
  }
  if (idle >= 8) return fail('上传停在了本地预览（' + String(b.src).slice(0, 80) + '），没有转成知乎图床地址');
  return { act: 'wait' };
}

/** 编辑器现状：字数 / 占位提示 / 图（读文字层用，和上面的图块明细互补） */
const readHealth = (page, editorSel) =>
  page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      const ph = document.querySelector('.public-DraftEditorPlaceholder-root, .public-DraftEditorPlaceholder-inner');
      const imgs = ed ? [...ed.querySelectorAll('img')] : [];
      const loaded = imgs.filter((i) => i.complete && i.naturalWidth > 0).length;
      const zhimg = imgs.filter((i) => /zhimg\.com/i.test(i.currentSrc || i.src || '')).length;
      const pubBtn = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '发布');
      return {
        chars: (ed?.textContent || '').replace(/\s+/g, '').length,
        text: (ed?.textContent || '').replace(/[\s\u200b]+/g, ''),
        placeholderVisible: Boolean(ph && ph.getBoundingClientRect().height > 0),
        imgs: imgs.length,
        imgsLoaded: loaded,
        zhimg,
        pubDisabled: pubBtn ? Boolean(pubBtn.disabled) : null,
      };
    }, editorSel)
    .catch(() => ({ chars: 0, text: '', placeholderVisible: true, imgs: 0, imgsLoaded: 0, zhimg: 0, pubDisabled: true }));

/** 编辑器顶层块的顺序：文字块给文本，图块给标记（图块里图注输入框的占位文案不是正文，不读）；读不到返回 null */
const readBlockSequence = (page, editorSel) =>
  page
    .evaluate(
      ({ sel, cap }) => {
        const ed = sel ? document.querySelector(sel) : document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
        if (!ed) return null;
        const top = [...ed.querySelectorAll('[data-block="true"]')].filter((b) => !(b.parentElement && b.parentElement.closest('[data-block="true"]')));
        return top.map((b) => {
          if (b.querySelector('img')) return { img: true };
          const text = (b.textContent || '').replace(/[\s\u200b]+/g, '');
          return text === cap ? { skip: true } : { text };
        });
      },
      { sel: editorSel, cap: CAPTION_PLACEHOLDER.replace(/\s+/g, '') },
    )
    .catch(() => null);

/** 给编辑器的图片输入框设本地文件（= 用户点了「图片 → 上传图片」选了这个文件） */
async function insertImage(page, file) {
  const sel = await tagImageInput(page);
  if (!sel) {
    throw new Error('找不到编辑器的图片上传输入框（input[type=file] 多选、accept 含 image/png 与 image/avif）—— 知乎编辑器改版？');
  }
  // 上一张已传完 → 先把输入框里留下的文件清掉，保证下一次设文件一定触发 change（同一个文件连传两次也不漏）。
  // ⚠ 只在设新文件**之前**清：设完立刻清，编辑器的上传器可能读到一个空的文件列表。
  await page
    .evaluate(() => {
      const el = document.querySelector('[data-op-img-input]');
      if (el && el.value !== '') el.value = '';
    })
    .catch(() => {});
  await page.setInputFiles(sel, [slash(file)]);
}

/**
 * 等一张**新**图块插入并上传完成。「新」= 地址不在 seen 里（已认领的图不算）。
 * 图块进了出错态（编辑器只等约 30s 的上传超时、或网络不通这类快速失败）就点它自带的「重试」接着等，直到传完或预算用完。
 * 返回 { ok, why?, img?, slow? }，img = 这张图回读到的 { src, nw, nh, … }；slow = 失败是因为编辑器等超时（不是一开始就失败）。
 * @param {object} o.budget newRetryBudget()；不传 = 出错即失败，不点重试
 * 导出只为在真实页面上实测这条通路（把状态查询伪装成「处理中」造一次超时态再撤掉；做法见坑位手册第九节），驱动内部用的是同一个函数。
 */
export async function waitNewImageDone(page, seen, { insertMs = 20000, uploadMs = 90000, budget = null, STEP = '' } = {}) {
  const fresh = async () => (await readImageBlocks(page)).filter((b) => !seen.has(b.src));
  let deadline = Date.now() + insertMs;
  let st = [];
  while (Date.now() < deadline) {
    await sleep(300);
    st = await fresh();
    if (st.length) break;
  }
  if (!st.length) return { ok: false, why: Math.round(insertMs / 1000) + 's 内编辑器里没有出现新的图块', slow: false };
  // 图块刚出现时隔一拍再读：上传组件若晚一拍渲染，别把「马上开始上传」误判成别的
  await sleep(500);
  deadline = Date.now() + uploadMs;
  let idle = 0;
  // 这一轮上传从什么时候开始等：出错态是「超时」还是「快速失败」按它来分（点一次重试重新计）
  let tAttempt = Date.now();
  for (;;) {
    st = await fresh();
    if (st.length !== 1) return { ok: false, why: '新出现的图块有 ' + st.length + ' 个（应恰好 1 个）', slow: false };
    const b = st[0];
    // 既不在上传、地址又不在知乎图床上（比如一直是本地预览 blob:）→ 连着几次都这样就不等满 90s
    idle = !b.uploading && !ZHIHU_IMG_SRC.test(b.src) ? idle + 1 : 0;
    const act = judgeUploadBlock(b, { budget, idle, expired: Date.now() > deadline, uploadMs, waitedMs: Date.now() - tAttempt });
    if (act.act === 'done') return { ok: true, img: b };
    if (act.act === 'fail') return { ok: false, why: act.why, img: b, slow: act.slow };
    if (act.act === 'retry') {
      // 失败的这一块地址记为「已认领」：重试后它要么换一个本地预览地址，要么另起一块 —— 新出现的只算重试的那一个
      seen.add(b.src);
      const c = await clickUploadRetry(page);
      if (!c.ok) return { ok: false, why: act.why + '；' + c.why, img: b, slow: act.slow };
      spendRetry(budget);
      log(
        STEP,
        '  ↻ ' + (act.slow ? '编辑器等上传超时了' : '编辑器报上传失败') + '，点图块自带的「重试」（这张第 ' + budget.image + ' 次 / 整篇第 ' + budget.totalUsed + ' 次）'
      );
      const again = await waitRetryStarted(page, seen, 12000);
      if (!again.ok) return { ok: false, why: '点了「重试」后图块没有重新上传（' + again.why + '）', img: again.img, slow: act.slow };
      deadline = Date.now() + uploadMs;
      tAttempt = Date.now();
      idle = 0;
      continue;
    }
    await sleep(400);
  }
}

/**
 * 点图块里编辑器自带的「重试」—— 上传出错态（.Editable-imageUploader-status.is-error）里那块铺满图块的可点遮罩
 * （平时写「上传失败」、鼠标悬停时写「重试」；点它 = session.start() 重新上传）。
 * 预传是逐张进行的，出错态的图块同一时刻只会有一个：不是恰好一个、找不到那块遮罩、坐标上的元素不在这个图块里 → 不点。
 * @returns {Promise<{ok:boolean, why?:string}>}（导出只为实测，见 waitNewImageDone）
 */
export async function clickUploadRetry(page) {
  const pos = await page
    .evaluate(() => {
      const ed = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      if (!ed) return { n: -1 };
      const isErr = '.Editable-imageUploader-status.is-error, .Editable-imageUploader-progress.is-error';
      const errs = [...ed.querySelectorAll('figure')].filter((f) => f.querySelector('img') && f.querySelector(isErr));
      if (errs.length !== 1) return { n: errs.length };
      const fig = errs[0];
      const box = fig.querySelector(isErr);
      // 重试控件 = 状态区里除 statusText 以外的那一块遮罩（铺满图块、cursor:pointer）：平时写「上传失败」，鼠标悬停时才写「重试」。
      // ⚠ 只认「重试」会永远点不到：驱动正常跑时鼠标停在编辑器左上角、不在图块上，遮罩写的是「上传失败」（2026-12-22 实测踩过）。
      // （这段跑在网页里，读不到模块变量，文字只能写在这里；与 UPLOAD_ERROR_TEXTS 保持一致）
      const texts = ['上传失败', '重试'];
      const btn = [...box.children].find((x) => !x.classList.contains('Editable-imageUploader-statusText') && texts.includes((x.textContent || '').trim()));
      if (!btn) return { n: 1, text: (box.textContent || '').trim().slice(0, 40) };
      // ⚠ 页面是平滑滚动：必须瞬时滚动并等两帧，否则取到的坐标还在视口外
      btn.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      return new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const r = btn.getBoundingClientRect();
            const x = r.x + r.width / 2;
            const y = r.y + r.height / 2;
            const hit = document.elementFromPoint(x, y);
            resolve({ n: 1, x, y, inside: Boolean(hit && fig.contains(hit)), vh: window.innerHeight });
          }),
        ),
      );
    })
    .catch(() => ({ n: -1 }));
  if (pos.n === -1) return { ok: false, why: '找不到正文编辑器' };
  if (pos.n !== 1) return { ok: false, why: '出错态的图块有 ' + pos.n + ' 个（应恰好 1 个）' };
  if (pos.text !== undefined) return { ok: false, why: '出错态里没有可点的「上传失败 / 重试」（状态区文字：「' + pos.text + '」）' };
  if (!(pos.inside && pos.y > 0 && pos.y < pos.vh)) return { ok: false, why: '「上传失败 / 重试」那块遮罩不在可点范围内' };
  await page.mouse.click(pos.x, pos.y, { label: '点图块的上传重试' });
  return { ok: true };
}

/**
 * 点完「重试」：等重新上传真正开始 —— 出错态消失，且编辑器里恰好出现一个新地址的图块。
 * 图块重建的那一瞬可能一个都没有，所以不能只看「出错态没了」就接着往下走。
 * @returns {Promise<{ok:boolean, why?:string, img?:object}>}
 */
export async function waitRetryStarted(page, seen, waitMs) {
  const end = Date.now() + waitMs;
  let st = [];
  let freshN = 0;
  while (Date.now() < end) {
    await sleep(300);
    st = await readImageBlocks(page);
    if (st.some((b) => b.error)) continue;
    freshN = st.filter((b) => !seen.has(b.src)).length;
    if (freshN === 1) return { ok: true };
  }
  const err = st.find((x) => x.error);
  if (err) return { ok: false, why: '仍报「' + (err.statusText || '上传失败') + '」', img: err };
  return { ok: false, why: '没有出现重新上传的图块（新地址的图块 ' + freshN + ' 个，应恰好 1 个）' };
}

/** 真鼠标点进（空白）编辑器的左上角 —— 与通用剪贴板粘贴同一落点；Draft.js 只认真点击给的光标 */
async function focusBlankEditor({ page, editorSel, STEP }) {
  const pos = await page
    .evaluate(async (sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      if (!ed) return null;
      // ⚠ 页面是平滑滚动：必须瞬时滚动并等两帧，否则取到的坐标还在视口外
      ed.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const r = ed.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + Math.min(80, r.width / 2), y: r.y + Math.min(36, r.height / 2), vh: window.innerHeight };
    }, editorSel)
    .catch(() => null);
  if (!pos || !(pos.y > 0 && pos.y < pos.vh)) throw new Error('正文编辑器不在可视范围内，没法把光标点进正文');
  await page.mouse.click(pos.x, pos.y, { label: '聚焦正文编辑器' });
  await humanDelay(250, 450, STEP);
}

/**
 * 把预传用的图块撤销干净（每张图一步撤销），正文回到空白。
 * 点过「重试」的图会多占几步撤销（每次出错 / 重新传完各是一步），extra = 整篇点过的重试次数。
 * 导出只为在真实页面上实测（带重试的预传之后能不能撤干净），驱动内部用的是同一个函数。
 */
export async function undoToBlank({ page, editorSel, STEP, images, extra = 0 }) {
  // Ctrl+Z 必须落在正文编辑器上：落到别的输入框（比如标题）会把标题撤掉
  const focused = await page
    .evaluate((sel) => document.activeElement === document.querySelector(sel), editorSel)
    .catch(() => false);
  if (!focused) throw new Error('撤销预传图块之前，正文编辑器没有键盘焦点 —— Ctrl+Z 可能落到标题上，停手');
  const cap = images * 3 + 10 + extra * 3;
  let st = await readHealth(page, editorSel);
  let presses = 0;
  for (; presses < cap && (st.imgs > 0 || st.chars > 0); presses++) {
    await page.keyboard.press('Control+z');
    await sleep(250);
    st = await readHealth(page, editorSel);
  }
  if (st.imgs > 0 || st.chars > 0) throw new Error('撤销 ' + presses + ' 次后正文仍没清空（图 ' + st.imgs + ' 个 / ' + st.chars + ' 字）');
  log(STEP, '预传用的 ' + images + ' 个图块已撤销，正文回到空白（Ctrl+Z ×' + presses + '）');
}

/**
 * 物料预检 + 图位规划（纯逻辑，不碰浏览器）：正文切成「文字 / 图位」，给每个图位按顺序配上本地文件。
 * 两处调用、同一份规则：
 *   · 运行器的 checkMaterial 钩子 —— 开浏览器**之前**就跑（图数对不上直接抛：不占空间、不留半截草稿）；
 *   · pasteZhihuBody —— 真正填正文时再规划一次。
 * 本地图少于正文图（2026-12-23 放宽）：能配上的图位按顺序配，其余 kept 个图位**保留正文原地址** ——
 *   不再整单失败；风险由 pasteZhihuBody 写进核验清单，交人判断。
 * @returns {{texts:string[], images:number, use:string[], localDims:Array<{w:number,h:number}|null>, from:string, kept:number, missing:string[]}}
 * @throws {Error} 正文图数与运行器数出来的不一致
 */
export function planZhihuImages({ args, job, html, expectImgs, STEP }) {
  const { texts, images } = splitByImages(html);
  if (images !== expectImgs) {
    throw new Error('正文切图结果（' + images + ' 张）与源文图数（' + expectImgs + ' 张）对不上 —— 改 splitByImages 前先核对');
  }
  const deliveryRoot = path.dirname(path.dirname(abs(String(args.bodyFile || ''))));
  const { files, from, missing } = resolveImageFiles(job, deliveryRoot);
  const use = files.slice(0, images);
  const kept = images - use.length;
  if (kept > 0) {
    warn(
      STEP,
      '正文有 ' + images + ' 张图，投递单里只有 ' + use.length + ' 个本地图片文件（' + from + '）' +
        (missing.length ? '；登记了却不在磁盘上：' + missing.map((m) => path.basename(m)).join('、') : '') +
        ' → 后 ' + kept + ' 个图位没有本地图，保留正文原地址（清单里记风险，请人工看一眼这几张）' +
        (missing.length ? '\n  → 上游须按正文出现顺序把图放进 operation-bundle/media-longform/ 并登记 inline_images' : '')
    );
  }
  if (files.length > images) {
    warn(
      STEP,
      '投递单里有 ' + files.length + ' 个本地图片文件，正文只有 ' + images + ' 张图 → 按' + (from === 'inline_images' ? '登记' : '文件名') + '顺序取前 ' + images + ' 个（回读会按画面比例和图位上下文核对）'
    );
  }
  return { texts, images, use, localDims: use.map((f) => localImageSize(f)), from, kept, missing };
}

/**
 * 正文写入 + 回读判定（runLongformBrowser 的自定义正文填充 pasteBody）：
 *   ⚠ 2026-12-19 根因定案（解决「正文粘进去却仍显示『请输入正文』导致无法发布」）：
 *     知乎专栏使用 Draft.js 受控编辑器：execCommand('insertHTML') 只改 DOM 不更新 React EditorState，
 *     表面有字但底层仍判为空。唯一能正确写入 Draft.js 内部状态的通路是**真实剪贴板 + Control+V**。
 *   ⚠ 2026-12-21 再定案（解决「13 张正文图全是占位图」）：图不能内联成 base64；做法见文件上方「正文图的来路」。
 *     图传不上 / 有占位图 / 位置不对 = 整单失败（抛错），绝不「只贴文字 + 告警」交人工。
 *   唯一的例外（2026-12-23）：本地图少于正文图时，没有本地图的图位保留正文原地址 —— 这几张照样要能加载出来，
 *     否则一样整单失败；能加载就在返回值里带一条风险，运行器把它并进核验清单。
 * @returns {Promise<{ok:boolean, state:object, risks:object[]}>}
 */
export async function pasteZhihuBody({ page, args, job, html, expectChars, expectImgs, editorSel, STEP }) {
  const { texts, images, use, localDims, kept, missing } = planZhihuImages({ args, job, html, expectImgs, STEP });

  // ① 预传：在空白编辑器里逐张走编辑器原生上传，按顺序记下每张图在知乎图床上的正式地址
  let urls = [];
  if (use.length > 0) {
    await focusBlankEditor({ page, editorSel, STEP });
    const uploaded = [];
    const seen = new Set();
    // 「重试」预算整篇共用；每张图的次数在循环里重置（每张最多 UPLOAD_RETRY_MAX 次）
    const budget = newRetryBudget();
    for (let k = 0; k < use.length; k++) {
      log(STEP, '正文图 ' + (k + 1) + '/' + use.length + ' 预传（编辑器原生上传）：' + path.basename(use[k]));
      budget.image = 0;
      await insertImage(page, use[k]);
      const r = await waitNewImageDone(page, seen, { budget, STEP });
      if (!r.ok) {
        throw new Error(
          '知乎正文第 ' + (k + 1) + '/' + use.length + ' 张图没传成（' + path.basename(use[k]) + '）：' + r.why + '\n' +
            (r.slow
              ? '  → 知乎图片服务当时处理偏慢（编辑器只等 30s）' + (budget.image ? '，重试预算用完了' : '') + '：过几分钟再跑\n'
              : '  → 不是超时：看一眼 ego lite 窗口（网络 / 登录态 / 图本身）再重试\n') +
            '  → 本地图在投递单 media-longform/ 里；释放槽位后重试'
        );
      }
      seen.add(r.img.src);
      uploaded.push(r.img);
      log(STEP, '  → ' + r.img.src.replace(/^https?:\/\//, '').slice(0, 90));
    }
    const bad = judgeImages(uploaded, { expectImgs: use.length, localDims });
    if (bad.length) throw new Error('知乎正文图预传后回读不合格（' + bad.length + ' 项）：\n' + bad.map((p) => '  · ' + p).join('\n'));
    urls = uploaded.map((im, k) => ({ src: im.src, w: localDims[k] ? localDims[k].w : im.nw, h: localDims[k] ? localDims[k].h : im.nh }));
    log(
      STEP,
      '正文图 ' + use.length + ' 张全部传到知乎图床 ✓' + (budget.totalUsed ? '（其中点了 ' + budget.totalUsed + ' 次「重试」）' : '') +
        (kept ? '；另 ' + kept + ' 个图位没有本地图，保留正文原地址' : '')
    );

    // ② 撤销到空白：预传只为拿地址，正文要整篇重粘
    await undoToBlank({ page, editorSel, STEP, images: use.length, extra: budget.totalUsed });
  }

  // ③ 带地址整篇粘贴（真实剪贴板，Draft.js 只认这条）；没有本地图的图位原样保留正文里的 <img>
  const finalHtml = images > 0 ? rewriteImageSrcs(html, urls, { keepRest: kept > 0 }) : html;
  const res = await pasteHtml(page, editorSel, finalHtml, {
    expectChars,
    expectImgs: images,
    strategies: ['剪贴板'],
    log: (m) => log(STEP, m),
    warn: (m) => warn(STEP, m),
  });
  if (!res.ok) {
    throw new Error('正文未能写入知乎 Draft.js 编辑器：\n' + (res.tried || []).map((x) => '  · ' + x).join('\n'));
  }

  // ④ 回读校验：图（数量 / 占位图 / 图床地址 / 去重 / 画面比例 / 图位上下文）+ 文字首尾 + 字数
  let blocks = [];
  if (images > 0) {
    const deadline = Date.now() + 45000;
    do {
      await sleep(500);
      blocks = await readImageBlocks(page);
    } while (Date.now() < deadline && (blocks.length !== images || blocks.some((b) => b.uploading || !(b.nw > 0))));
  }
  const problems = judgeImages(blocks, { expectImgs: images, localDims, keptFrom: use.length });
  if (images > 0) {
    // 图位上下文：每张图前后紧邻的文字要与源文一致
    const seq = await readBlockSequence(page, editorSel);
    if (!seq) {
      problems.push('读不到编辑器的块顺序，没法核对图位上下文');
    } else {
      const expectCtx = imageContexts(texts.flatMap((t, k) => (k ? [{ img: true }, { text: t }] : [{ text: t }])));
      const liveCtx = imageContexts(seq.filter((b) => !b.skip));
      if (expectCtx.length !== liveCtx.length) {
        problems.push('图位上下文没法比：源文 ' + expectCtx.length + ' 张图，编辑器顶层块里读到 ' + liveCtx.length + ' 张');
      } else {
        problems.push(...judgeImageContexts(expectCtx, liveCtx));
      }
    }
  }
  const health = await readHealth(page, editorSel);
  const expectText = await page
    .evaluate((h) => {
      const d = document.createElement('div');
      d.innerHTML = h;
      return (d.textContent || '').replace(/[\s\u200b]+/g, '');
    }, html)
    .catch(() => '');
  const headOk = expectText.length < 40 || health.text.includes(expectText.slice(0, 40));
  const tailOk = expectText.length < 40 || health.text.includes(expectText.slice(-40));
  if (!headOk || !tailOk) {
    problems.push('正文首尾文字与源文对不上（首段 ' + (headOk ? '✓' : '✗') + ' / 末段 ' + (tailOk ? '✓' : '✗') + '）');
  }
  if (health.chars < expectChars * 0.95) {
    problems.push('正文回读 ' + health.chars + ' 字，不足源文 ' + expectChars + ' 字的 95%');
  }
  if (problems.length) {
    throw new Error(
      '知乎正文回读校验未通过（' + problems.length + ' 项）：\n' + problems.map((p) => '  · ' + p).join('\n') +
      '\n  → 不要点发布：这份稿子缺图、图错位或缺字。释放槽位后重试'
    );
  }
  const st = {
    chars: health.chars,
    placeholderVisible: health.placeholderVisible,
    imgs: health.imgs,
    imgsLoaded: health.imgsLoaded,
    zhimg: health.zhimg,
    pubDisabled: health.pubDisabled,
  };
  log(
    STEP,
    '正文已写入 Draft.js 状态 ✓（' + st.chars + ' 字，占位符隐藏=' + !st.placeholderVisible + '，发布按钮可用=' + (st.pubDisabled === false) +
      '，图 ' + images + ' 张：' + (use.length ? '预传后带地址整篇粘入，位置与画面比例回读合格' : '') +
      (kept ? (use.length ? '；' : '') + kept + ' 张保留正文原地址' : '') + '）'
  );
  // 保留原地址的图位：能加载出来才算过，但要在核验清单里提醒人看一眼（清单干净与否决定交人还是自动点）
  const risks = [];
  if (kept > 0) {
    risks.push(
      risk(
        'warn',
        'inline_images_kept_src',
        'inline_images',
        '正文 ' + images + ' 张图里 ' + kept + ' 张没有对应的本地图，保留了正文原地址（其余 ' + use.length + ' 张已换成知乎图床）—— 请人工看一眼这几张' +
          (missing.length ? '；登记了却不在磁盘上：' + missing.map((m) => path.basename(m)).join('、') : '')
      )
    );
  }
  return { ok: !health.placeholderVisible, state: st, risks };
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
(globalThis.__OP_NO_AUTORUN
  ? null
  : dropRecycledSpaceId()
      .then(() =>
        runLongformBrowser({
          platform: PLATFORM,
          url: 'https://zhuanlan.zhihu.com/write',
          stalePattern: 'zhuanlan\\.zhihu\\.com|zhihu\\.com/creator',
          editorSel: EDITOR_SEL,
          titlePh: TITLE_PH,
          publishTexts: PUBLISH_TEXTS,
          openEditor,
          checkMaterial: planZhihuImages,
          pasteBody: pasteZhihuBody,
          onAfterBody: afterBody,
        })
      )
      .catch((e) => {
        console.error('❌ ' + (e && e.message ? e.message : e));
        if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
        process.exitCode = 1;
      }));
