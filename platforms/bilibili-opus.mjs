#!/usr/bin/env node
// platforms/bilibili-opus.mjs — B站 **专栏文章**通道（ego lite 填单，TipTap 编辑器）
//
// ── 它和 platforms/bilibili.mjs 有什么不同 ─────────────────────────────
//   bilibili.mjs        B站**视频投稿**（分区 + 标签 + 视频文件）—— 独立表单、独立 TaskSpace
//   bilibili-opus.mjs   B站**专栏文章**（标题 + 富文本长文 + 正文图）—— 另一张表单
//   → **不共用脚本、不共用空间**：串了会把长稿填进视频投稿页。
//   ⚠️ 注册表里同时有 'bilibili-column'（lib/platforms.mjs）指同一张表单；
//      台账/投递单沿用 'bilibili-opus' 这个 key（历史绑定），两者别再各开新 key。
//
// ── 真机实测的页面事实（2026-11-10，探针 probe1~probe8）────────────────
//   ① 旧入口 member.bilibili.com/platform/upload/opus/editor **已废**：302 回创作中心首页，
//      页面上永远找不到编辑器（这正是 2026-11-10 首轮 findEditor 超时的根因）。
//   ② 新入口：创作中心 → 投稿 → 专栏投稿 → member.bilibili.com/platform/upload/text/new-article
//      （「+ 新的创作」按钮）。**编辑器可直接顶层打开**：member.bilibili.com/york/read-editor
//      —— 主文档就是 TipTap（.ProseMirror.eva3-editor），无 iframe 遮挡。
//   ③ 标题框是 **textarea**（placeholder「请输入标题（建议30字以内）」，maxlength=50）。
//   ④ 正文计数器 **/100000** 字符；粘贴的富文本（p/h3/ul/strong/em/a）全保留。
//   ⑤ ★★ **正文图的正解（2026-12-08 实测定案）**：编辑器的图片节点只认**本地文件对象**。
//      HTML 里的外链图（哪怕是图床 https 直链）一律变成「[图片上传失败]」，
//      编辑器 tooltip 原话：**「图片粘贴失败，请单独复制图片」**。
//      → data URL 内嵌（2026-11-11 的旧方案）也不行：16 张只剩 10 张，整轮跑了 26 分钟。
//      → 现在的做法（见下面「两段式」）：**纯文本先粘**（图位置留占位符），
//        再**逐张把图片文件本体塞进剪贴板**定点替换占位符 —— 实测 16/16 零死图、顺序正确。
//   ⑥ ⚠ **剪贴板里必须带文件**（DataTransfer.items.add(File)）：
//      带文件 + 带 alt 的 <img> → 编辑器把文件收成自家图片节点，alt 变成图注；
//      只给 HTML 里的地址 → 死图。
//      ⚠ 带文件时**同一事件里的文字会被吃掉**（实测：16 张图在、29 万字只剩 3700 字）
//      → 所以文字与图片必须**分开两次事件**（两段式）。
//   ⑦ TipTap 不听 execCommand 清场（图片节点删不掉）→ 清场用**真键盘 Ctrl+A + Backspace**。
//   ⑧ 底部偶发「保存失败，请尝试手动保存」toast：自动保存不可靠 —— 但契约就是停在发布前，
//      用户直接在这个页面点发布，不依赖草稿箱落库。
//   ⑨ 每日专栏篇数受账号等级限制（LV1-3 每天 1 篇；LV4-6 每天 5 篇）—— 填单不受限，
//      发布配额由人工把关。
//   ⑩ 封面：发布设置面板 → 「自定义封面」开关（**视口外必须 scrollIntoView**）→
//      开关打开才出现 `.select-cover .upload-button`（**无文字的「+」图标**，按文案找会落空）。
//      不设封面则 B站自动抓正文开头文字做封面。
//   ⑪ 「AI辅助创作声明」复选框（发布设置面板）勾了会把**图片**标识为「AI 合成」；
//      翻译线的插图是**原文官方插图**（非 AI 生成）→ **默认不勾**。
//      若某期正文图真是 AI 生成，由人工在面板里勾。
//
// ── 正文图两段式（2026-12-08 实测 16/16 通过）────────────────────────────
//   ① **纯文本先粘**：正文里的 <img> 全换成占位段落 @@OPIMGnn@@，一次粘贴事件（不带文件）
//      → 全文一次到位（实测 29412 字 / 计数器 34002，段落结构完整）。
//   ② **逐张定点替换**：点占位段落 → End → Shift+Left×占位长度 选中占位文字（回读确认）
//      → 剪贴板 = {text/html: <img src=图床https直链 alt=图注>, 文件: 图片本体}
//      → 编辑器把文件收成**原生图片节点**（eva3-enhanced-image-wrapper），图注 = alt（≤100 字）
//      → 图落在占位段落**之后**，再把占位段落清掉（End → Shift+Home → Backspace ×2）。
//   ⚠ **图床直链不是让 B站去抓图的**（实测同样失败），它只是给图片节点配一个真实可取的 URL；
//      真正生效的是**剪贴板里的文件本体**。图床顺带解决「同名覆盖」（见 lib/picgo-upload.mjs）。
//// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「发布 / 投稿」—— 停在按钮前，把浏览器交还给用户。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · **绝不替用户猜业务字段**（话题 / 文集 / 分区）→ 找不到就跳过 + 告警。
//   · **长文平台不分期**（2026-11-10 用户决定）：整篇一次填完，不切多篇、不截断。
//
// 用法（走 ego-run.ps1 注入参数，publish-all 会传齐）：
//   source / contentKey / delivery / slot / bodyFile / title / mediaDir / cover / space?

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser, findEditor, findClickable, browserTextLen } from '../lib/longform-browser.mjs';
import { log, warn, humanDelay, waitFor, abs, slash, pickFileWithRetry, sleep } from '../lib/runtime.mjs';
import { readEditorState } from '../lib/paste-html.mjs';
import { extractImgSrcs } from '../lib/longform.mjs';
import {
  setOpusVisibility,
  setOpusSwitch,
  readOpusSwitch,
  readOpusSettings,
  verifyOpusScheduleSwitch,
  OPUS_SWITCH_KEYWORDS,
} from '../lib/form-controls.mjs';
import { clickVerified } from '../lib/click.mjs';
import { parseScheduleAt, shanghaiParts } from '../core/lib/schedule-window.mjs';

const opusClickAt = (page, pt, label, step = 'bili-opus', want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 120,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

/**
 * B站专栏添加话题（Wave 4P-3 §4.1）：`.vui_dialog--content.topic-dialog`，
 * **Escape 无效**，关闭必须点弹层外空白区域（如标题区）。
 */
export async function setOpusTopics(page, topics, { step = 'bili-opus', timeoutMs = 4000, intervalMs = 150 } = {}) {
  if (!Array.isArray(topics)) return { ok: false, status: 'failed', reason: 'topics_array_expected' };
  const list = topics.map((t) => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  if (!list.length) return { ok: true, status: 'already_matched', selected: [], notFound: [] };
  if (list.length > 10) return { ok: false, status: 'failed', reason: 'topics_max_10_exceeded' };

  const btn = await page
    .evaluate(() => {
      const b = document.querySelector('button.vui_button.topic-button, button.topic-button');
      if (!b) return null;
      b.scrollIntoView && b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
    })
    .catch(() => null);
  if (!btn) return { ok: false, status: 'unverified', reason: 'topic_button_not_found' };
  await opusClickAt(page, btn, '打开B站专栏话题面板', step);

  const openDeadline = Date.now() + timeoutMs;
  let dialogOpen = false;
  while (Date.now() < openDeadline) {
    dialogOpen = await page
      .evaluate(() => Boolean(document.querySelector('.vui_dialog--content.topic-dialog input.topic-search-input[placeholder="搜索话题"], .topic-dialog .topic-search-input')))
      .catch(() => false);
    if (dialogOpen) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!dialogOpen) return { ok: false, status: 'unverified', reason: 'topic_dialog_not_opened' };

  const closeByOutsideClick = async () => {
    const out = await page
      .evaluate(() => {
        const dlg = document.querySelector('.vui_dialog--content.topic-dialog, .topic-dialog');
        if (!dlg) return null;
        const target = document.querySelector('textarea.title-input__inner') || document.querySelector('.form-item-label');
        if (target) {
          const r = target.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) return { x: r.x + Math.min(24, r.width / 2), y: r.y + Math.min(16, r.height / 2), w: 24, h: 16 };
        }
        return { x: 10, y: 10, w: 16, h: 16 };
      })
      .catch(() => null);
    if (!out) return true;
    await opusClickAt(page, out, '点击空白处关闭B站话题面板', step);
    const deadline = Date.now() + Math.min(timeoutMs, 2000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const still = await page.evaluate(() => Boolean(document.querySelector('.vui_dialog--content.topic-dialog, .topic-dialog'))).catch(() => false);
      if (!still) return true;
    }
    return false;
  };

  const selected = [];
  const notFound = [];
  let closed = false;
  try {
    for (const term of list) {
      const inpPt = await page
        .evaluate(() => {
          const inp = document.querySelector('.vui_dialog--content.topic-dialog input.topic-search-input[placeholder="搜索话题"], input.topic-search-input');
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 60), h: Math.max(r.height, 24) };
        })
        .catch(() => null);
      if (!inpPt) return { ok: false, status: 'unverified', reason: 'topic_search_input_not_found', selected, notFound };
      await opusClickAt(page, inpPt, '聚焦B站话题搜索框', step);
      await page.keyboard?.press?.('Control+a').catch(() => {});
      await page.keyboard?.press?.('Backspace').catch(() => {});
      if (page.keyboard?.insertText) await page.keyboard.insertText(term);
      else if (page.keyboard?.type) await page.keyboard.type(term);

      const waitDeadline = Date.now() + timeoutMs;
      let hit = null;
      while (Date.now() < waitDeadline) {
        hit = await page
          .evaluate((want) => {
            const dlg = document.querySelector('.vui_dialog--content.topic-dialog, .topic-dialog');
            if (!dlg) return null;
            const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
            const names = [...dlg.querySelectorAll('.topic-item-name')];
            if (!names.length) return null;
            const exact = names.find((el) => norm(el.textContent) === norm(want));
            const partial = names.find((el) => norm(el.textContent).includes(norm(want)));
            const targetName = exact || partial;
            if (!targetName) return null;
            const lab = targetName.closest('label') || targetName.parentElement?.closest('label') || targetName;
            lab.scrollIntoView && lab.scrollIntoView({ block: 'center' });
            const r = lab.getBoundingClientRect();
            const val = lab.querySelector?.('input.vui_radio--input-original')?.getAttribute?.('value') || '';
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24), name: norm(targetName.textContent), value: val };
          }, term)
          .catch(() => null);
        if (hit) break;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      if (!hit) {
        notFound.push(term);
        continue;
      }
      await opusClickAt(page, hit, `选择B站话题:${hit.name}`, step);
      await new Promise((r) => setTimeout(r, 150));
      const checked = await page
        .evaluate((name) => {
          const dlg = document.querySelector('.vui_dialog--content.topic-dialog, .topic-dialog');
          if (!dlg) return true; // dialog auto-closed after selection
          const inputs = [...dlg.querySelectorAll('input.vui_radio--input-original')];
          return inputs.some((inp) => inp.checked && String(inp.closest('label')?.textContent || '').replace(/\s+/g, '').includes(name));
        }, hit.name)
        .catch(() => false);
      if (checked) selected.push(hit.name);
      else notFound.push(term);
    }
    closed = await closeByOutsideClick();
    if (!selected.length) {
      return { ok: false, status: 'unverified', reason: `topic_not_found:${notFound.join(',')}`, selected, notFound, closed };
    }
    return { ok: true, status: 'applied', selected, notFound, closed };
  } finally {
    if (!closed) await closeByOutsideClick().catch(() => {});
  }
}

/**
 * B站专栏选择文集（Wave 4P-3 §4.2）：`.vui_dialog--content.collection-dialog`。
 * **绝不**自动点击「创建文集」；未命中时诚实返回 `anthology_not_found`（不泄露账号现有文集名），
 * 并用 `.vui_dialog--close` 关闭弹层。
 */
export async function setOpusAnthology(page, anthology, { step = 'bili-opus', timeoutMs = 4000, intervalMs = 150 } = {}) {
  const want = String(anthology || '').trim();
  if (!want) return { ok: true, status: 'already_matched', skipped: true };

  const btn = await page
    .evaluate(() => {
      const b = document.querySelector('button.vui_button.collection-button, button.collection-button');
      if (!b) return null;
      b.scrollIntoView && b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
    })
    .catch(() => null);
  if (!btn) return { ok: false, status: 'unverified', reason: 'anthology_button_not_found' };
  await opusClickAt(page, btn, '打开B站专栏文集弹窗', step);

  const openDeadline = Date.now() + timeoutMs;
  let dialogOpen = false;
  while (Date.now() < openDeadline) {
    dialogOpen = await page
      .evaluate(() => Boolean(document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog')))
      .catch(() => false);
    if (dialogOpen) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!dialogOpen) return { ok: false, status: 'unverified', reason: 'anthology_dialog_not_opened' };

  const closeDialog = async () => {
    const cls = await page
      .evaluate(() => {
        const dlg = document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog');
        if (!dlg) return null;
        const x = dlg.querySelector('.vui_dialog--close');
        if (!x) return null;
        const r = x.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 20), h: Math.max(r.height, 20) };
      })
      .catch(() => null);
    if (!cls) return true;
    await opusClickAt(page, cls, '关闭B站专栏文集弹窗', step);
    await new Promise((r) => setTimeout(r, 200));
    const still = await page.evaluate(() => Boolean(document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog'))).catch(() => false);
    if (still) {
      await page
        .evaluate(() => {
          const x = document.querySelector('.vui_dialog--content.collection-dialog .vui_dialog--close, .collection-dialog .vui_dialog--close');
          if (x && typeof x.click === 'function') x.click();
        })
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
    return !(await page.evaluate(() => Boolean(document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog'))).catch(() => false));
  };

  try {
    const scan = await page
      .evaluate((targetName) => {
        const dlg = document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog');
        if (!dlg) return { count: 0, hit: null };
        const labels = [...dlg.querySelectorAll('.vui_radio-group.collection-list label.collection-radio, label.collection-radio')];
        let hit = null;
        for (const lab of labels) {
          const nameEl = lab.querySelector('.collection-name');
          const title = String(nameEl?.getAttribute?.('title') || nameEl?.textContent || '').trim();
          if (title === targetName) {
            lab.scrollIntoView && lab.scrollIntoView({ block: 'center' });
            const r = lab.getBoundingClientRect();
            hit = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24), title };
            break;
          }
        }
        return { count: labels.length, hit };
      }, want)
      .catch(() => ({ count: 0, hit: null }));

    if (!scan.hit) {
      // 严禁自动点「创建文集」；diag 只记计数，绝不泄漏账号已有文集名！
      return { ok: false, status: 'unverified', reason: 'anthology_not_found', diag: { availableCount: scan.count } };
    }

    await opusClickAt(page, scan.hit, '选择已有B站文集', step);
    const confirmDeadline = Date.now() + timeoutMs;
    let confirmPt = null;
    while (Date.now() < confirmDeadline) {
      confirmPt = await page
        .evaluate(() => {
          const dlg = document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog');
          if (!dlg) return null;
          const btn2 = [...dlg.querySelectorAll('.vui_dialog--footer button, .collection-action button')].find(
            (b) => String(b.textContent || '').trim() === '确定'
          );
          if (!btn2 || btn2.disabled || /vui_button--disabled/.test(String(btn2.className || ''))) return null;
          const r = btn2.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 32), h: Math.max(r.height, 24) };
        })
        .catch(() => null);
      if (confirmPt) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (!confirmPt) {
      return { ok: false, status: 'unverified', reason: 'anthology_confirm_disabled' };
    }
    await opusClickAt(page, confirmPt, '确认B站文集', step);

    const closeDeadline = Date.now() + timeoutMs;
    let closed = false;
    let btnText = '';
    while (Date.now() < closeDeadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const st = await page
        .evaluate(() => ({
          open: Boolean(document.querySelector('.vui_dialog--content.collection-dialog, .collection-dialog')),
          btnText: String(document.querySelector('button.vui_button.collection-button, button.collection-button')?.textContent || '').trim(),
        }))
        .catch(() => ({ open: true, btnText: '' }));
      btnText = st.btnText;
      if (!st.open) {
        closed = true;
        break;
      }
    }
    if (!closed) return { ok: false, status: 'unverified', reason: 'anthology_dialog_not_closed' };
    return { ok: true, status: 'applied', actual: btnText || want };
  } finally {
    await closeDialog().catch(() => {});
  }
}
// 并发版 uploadImages（带 SHA-1 磁盘缓存）
import { uploadMany } from '../lib/picgo-upload.mjs';

const PLATFORM = 'bilibili-opus';

const EDITOR_URL = 'https://member.bilibili.com/york/read-editor';
const DRAFT_LIST_URL = 'https://member.bilibili.com/york/read-draft?';

const EDITOR_SEL = [
  '.ProseMirror',
  '.tiptap.ProseMirror',
  '.eva3-editor',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入标题', '标题'];

const PUBLISH_TEXTS = ['发布', '投稿', '提交发布'];

/** 进编辑器：直接顶层开 read-editor；编辑器没出再走 read-draft → 点「+ 新的创作」 */
async function openEditor({ page, STEP }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/passport|login/i.test(url)) {
    throw new Error(
      'B站未登录（跳到 ' + url + '）\n' +
        '请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }
  try {
    await findEditor(page, EDITOR_SEL, { timeout: 12000, step: STEP });
    log(STEP, '已直接打开专栏编辑器（read-editor）');
    return;
  } catch (_) {
    /* 直接开没出编辑器 → 走草稿箱入口 */
  }
  log(STEP, 'read-editor 没直接出编辑器 → 改走 read-draft 点「新的创作」');
  await page.goto(DRAFT_LIST_URL, { timeout: 60000 });
  await humanDelay(4000, 6000, STEP);
  const pos = await page.evaluate(() => {
    const els = [...document.querySelectorAll('button, div[role=button], a, span')];
    const hit = els.find((e) => {
      const s = (e.textContent || '').trim();
      if (!/新的创作|新建专栏|写专栏/.test(s)) return false;
      const r = e.getBoundingClientRect();
      return r.width > 50 && r.height > 20;
    });
    if (!hit) return null;
    const r = hit.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!pos) {
    throw new Error('read-draft 页没找到「新的创作」入口（页面改版？）—— 人工确认专栏投稿入口后再跑');
  }
  await page.mouse.click(pos.x, pos.y, { label: '新建专栏创作' });
  await findEditor(page, EDITOR_SEL, { timeout: 20000, step: STEP });
  log(STEP, '已进专栏编辑器：' + (await page.url()));
}

/** 图片位 → 本地物料文件（投递单装配时 img-01 起连续命名）。
 *  R11（R10 #12 / code-audit P1-B）：schema 允许 gif/webp 正文图（media-longform 保留原扩展名），
 *  旧版只认 .jpg/.png → gif 物料必报「缺本地物料」整单失败。候选补 .gif/.webp；
 *  动图存活性由平台转存决定（validator 对 bilibili.article gif 出 warning，交接后人工确认）。 */
export function localImageFile(mediaDir, i) {
  const nn = String(i + 1).padStart(2, '0');
  const cands = [
    'img-' + nn + '.jpg',
    'img-' + nn + '.jpeg',
    'img-' + nn + '.png',
    'img-' + nn + '.gif',
    'img-' + nn + '.webp',
  ];
  for (const c of cands) {
    const f = path.join(mediaDir, c);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

/** 文件魔数 → MIME（media-longform 里 .jpg 名字的文件可能是真 PNG；gif/webp 按魔数报真类型） */
export function mimeOf(buf) {
  if (buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 6 && (buf.toString('ascii', 0, 3) === 'GIF' || buf.toString('ascii', 0, 6) === 'GIF89a' || buf.toString('ascii', 0, 6) === 'GIF87a')) return 'image/gif';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

// ══ 正文图两段式（2026-12-08 实测 16/16 零死图）══════════════════════════════

/**
 * 正文 <img> → **占位段落**（两段式第一步）。
 *
 * 为什么要占位符：编辑器的图片节点只认本地文件对象；而且**带文件的粘贴事件会把
 * 同一事件里的文字吃掉**（实测：16 张图在、29 万字只剩 3700 字）
 * → 文字与图片必须分成两批事件，图片的位置就靠占位符锚定。
 */
function buildMarkerHtml(html) {
  const items = [];
  const push = (tag) => {
    const idx = items.length + 1;
    const marker = '@@OPIMG' + String(idx).padStart(2, '0') + '@@';
    const alt = (/\balt="([^"]*)"/.exec(tag) || [, ''])[1];
    const src = (/\bsrc="([^"]*)"/.exec(tag) || [, ''])[1];
    items.push({ idx, marker, alt, src });
    return '<p>' + marker + '</p>';
  };
  // 图通常独占一个 <p> → 先整段替换，再兜底替换裸 <img>
  let out = html.replace(/<p[^>]*>\s*<img[^>]*>\s*<\/p>/gi, (m) => push(m));
  out = out.replace(/<img[^>]*>/gi, (tag) => push(tag));
  return { html: out, items };
}

/** 编辑器现状：图数 / 死图 / 占位符残留 / 每张图的图注 */
async function imgStats(page) {
  return page
    .evaluate(() => {
      const ed = document.querySelector('.ProseMirror');
      if (!ed) return { dead: true };
      const imgs = [...ed.querySelectorAll('img')];
      const failed = [...ed.querySelectorAll('[class*=image-box]')].filter((b) => /upload-failed/i.test(String(b.className || ''))).length;
      const txt = ed.textContent || '';
      return {
        imgs: imgs.length,
        failed,
        markers: (txt.match(/@@OPIMG\d+@@/g) || []).length,
        chars: txt.replace(/\s+/g, '').length,
        pics: imgs.map((i) => {
          const blk = i.closest('[class*=image-wrapper]') || i.parentElement;
          return {
            alt: String(i.getAttribute('alt') || '').trim(),
            caption: String((blk && blk.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 140),
          };
        }),
      };
    })
    .catch(() => ({ dead: true, imgs: 0, failed: 0, markers: 0, chars: 0, pics: [] }));
}

/** 合成**纯文本**富文本粘贴（**不带文件**）—— 两段式第一步：全文一次到位 */
async function pasteTextOnly(page, htmlChunk) {
  return page.evaluate((x) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    ed.focus();
    try {
      const dt = new DataTransfer();
      dt.setData('text/html', x);
      dt.setData('text/plain', x.replace(/<[^>]+>/g, '').slice(0, 20000));
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return { ok: true };
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
  }, htmlChunk);
}

/**
 * 合成「图片文件 + 带图注的 <img>」粘贴 —— 两段式第二步。
 *
 * ⚠ **必须带文件**（DataTransfer.items.add(File)）：编辑器的图片节点只认本地文件对象，
 *   只给 HTML 里的地址 → 一律「[图片上传失败]」（tooltip：图片粘贴失败，请单独复制图片）。
 *   带文件 + 带 alt 的 <img> → 收成自家图片节点，alt 变成图注（≤100 字）。
 * ⚠ src 用**图床 https 直链**：图床直链不是让 B站去抓图的（实测同样失败），
 *   它只是给图片节点配一个真实可取的 URL；真正生效的是剪贴板里的文件本体。
 */
async function pasteImageFile(page, o) {
  return page.evaluate((x) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    try {
      const dt = new DataTransfer();
      dt.setData('text/html', '<img src="' + x.src + '" alt="' + x.alt + '">');
      const bin = atob(x.b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      dt.items.add(new File([arr], x.name, { type: x.mime }));
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return { ok: true, files: dt.files.length };
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
  }, o);
}

/** TipTap 不听 execCommand 清场 → 真键盘 Ctrl+A + Backspace（probe8 实测能删净图片节点） */
async function realClear(page) {
  const pos = await page.evaluate(() => {
    const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]');
    if (!el) return null;
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 200), y: r.y + 30 };
  });
  if (pos) await page.mouse.click(pos.x, pos.y, { label: '聚焦正文编辑器' });
  await page.keyboard.press('Control+a');
  await humanDelay(200, 400, PLATFORM);
  await page.keyboard.press('Backspace');
  await humanDelay(500, 900, PLATFORM);
}

/** 找占位符所在段落 → 滚进视口 → 返回坐标（**视口外必须先滚**，否则点击落空） */
async function locateMarker(page, marker) {
  return page.evaluate((mk) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return null;
    const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let node = null;
    while (w.nextNode()) {
      if ((w.currentNode.nodeValue || '').indexOf(mk) >= 0) { node = w.currentNode; break; }
    }
    if (!node) return null;
    const p = node.parentElement;
    p.scrollIntoView({ block: 'center' });
    const r = p.getBoundingClientRect();
    return { x: Math.round(r.x + 4), y: Math.round(r.y + r.height / 2) };
  }, marker);
}

/** 单次 evaluate 用 DOM Range + Selection 选中整段占位文字（**回读确认**） */
async function selectMarkerText(page, marker) {
  const res = await page.evaluate((mk) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let node = null;
    while (w.nextNode()) {
      if ((w.currentNode.nodeValue || '').indexOf(mk) >= 0) {
        node = w.currentNode;
        break;
      }
    }
    if (!node) return { ok: false, why: '编辑器里找不到占位符 ' + mk };
    const p = node.parentElement;
    if (p && p.scrollIntoView) p.scrollIntoView({ block: 'center' });
    ed.focus();
    const val = node.nodeValue || '';
    const idx = val.indexOf(mk);
    const range = document.createRange();
    range.setStart(node, idx);
    range.setEnd(node, idx + mk.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const got = String(sel.toString());
    if (got.indexOf(mk) < 0) {
      return { ok: false, why: '没选中占位符（选区=' + JSON.stringify(got.slice(0, 30)) + '）' };
    }
    return { ok: true, sel: got };
  }, marker);
  return res || { ok: false, why: '选区 evaluate 失败' };
}

/** 清掉用完的占位段落：DOM Range 选中占位文本 → Backspace（删字）→ 若空段仍在则 Backspace（并掉空段） */
async function removeMarkerParagraph(page, marker) {
  const sel = await selectMarkerText(page, marker);
  if (!sel.ok) return { ok: true, skipped: true };
  await page.keyboard.press('Backspace');
  await humanDelay(80, 160, PLATFORM);
  const stillHasNode = await page.evaluate((mk) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return false;
    const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    while (w.nextNode()) {
      if ((w.currentNode.nodeValue || '').indexOf(mk) >= 0) return true;
    }
    return false;
  }, marker).catch(() => false);
  if (stillHasNode) {
    await page.keyboard.press('Backspace');
    await humanDelay(80, 160, PLATFORM);
  } else {
    // 若刚才那行变成空 <p>，再按一次 Backspace 并掉空段
    await page.keyboard.press('Backspace');
    await humanDelay(80, 160, PLATFORM);
  }
  return { ok: true };
}

/**
 * 正文填充（**两段式**）：① 纯文本一次粘 → ② 正文图逐张定点替换。
 *
 * 2026-12-08 实测：16 张图、零 upload-failed、顺序与原文一致、正文 29540 字完整。
 */
async function pasteBody({ page, args, html, expectChars, expectImgs, STEP }) {
  const mediaDir = args.mediaDir ? abs(String(args.mediaDir)) : '';
  const tried = [];
  const built = buildMarkerHtml(html);
  log(STEP, '两段式填正文：纯文本 ' + Math.round(built.html.length / 1024) + 'KB，正文图 ' + built.items.length + ' 张（占位符定点替换）');

  // ① 清场（坑位⑧：read-editor 偶发带出草稿恢复内容）
  const before = await readEditorState(page, '.ProseMirror');
  if (before.found && before.chars > 0) {
    warn(STEP, '编辑器初始非空（' + before.chars + ' 字，草稿恢复？）→ 真键盘清空后填写');
    await realClear(page);
  }

  // ② 纯文本一次粘（不带文件）
  const applied = await pasteTextOnly(page, built.html);
  if (!applied.ok) {
    tried.push('纯文本粘贴失败：' + applied.why);
    return { ok: false, tried, state: await readEditorState(page, '.ProseMirror') };
  }
  await humanDelay(1500, 3000, STEP);
  const afterText = await imgStats(page);
  log(STEP, '纯文本已落位：' + afterText.chars + ' 字，占位符 ' + afterText.markers + ' 个待替换');

  // ③ 正文图：先配图床 URL（给图片节点一个真实可取的 src），再逐张定点替换
  const pics = [];
  for (const it of built.items) {
    const f = localImageFile(mediaDir, it.idx - 1);
    if (!f) {
      tried.push('第 ' + it.idx + ' 张正文图缺本地物料（media-longform/img-' + String(it.idx).padStart(2, '0') + '.jpg|.png|.gif|.webp）');
      continue;
    }
    pics.push({ it, file: f });
  }

  let uploaded = [];
  if (pics.length) {
    try {
      uploaded = await uploadMany(pics.map((x) => ({ path: x.file })), {
        prefix: 'op-bili',
        concurrency: 3,
        log: (m) => log(STEP, m),
      });
    } catch (e) {
      warn(STEP, '图床上传失败（' + (e && e.message ? e.message : e) + '）→ 图片改用自身 data URL 当 src（文件本体仍然生效）');
      uploaded = [];
    }
  }

  let done = 0;
  for (const x of pics) {
    const buf = fs.readFileSync(x.file);
    const mime = mimeOf(buf);
    const b64 = buf.toString('base64');
    const up = uploaded.find((u) => u.path === path.resolve(x.file));
    const src = up ? up.https : 'data:' + mime + ';base64,' + b64;
    const rawAlt = String(x.it.alt || '').trim();
    const rawAltChars = [...rawAlt];
    const alt = rawAltChars.slice(0, 100).join('');
    if (rawAltChars.length > 100) {
      warn(
        STEP,
        `第 ${x.it.idx} 张图注 ${rawAltChars.length} 字，超过 B站 100 字上限 → ` +
          `保留前 100 字并继续上传图片`
      );
    }

    const beforeStats = await imgStats(page);
    const sel = await selectMarkerText(page, x.it.marker);
    if (!sel.ok) { tried.push('第 ' + x.it.idx + ' 张：' + sel.why); continue; }

    const r = await pasteImageFile(page, {
      b64, name: up ? up.name : path.basename(x.file), mime, src, alt,
    });
    if (!r.ok) { tried.push('第 ' + x.it.idx + ' 张粘贴失败：' + r.why); continue; }

    const added = await waitFor(
      async () => {
        const sNow = await imgStats(page);
        return !sNow.dead && sNow.imgs > beforeStats.imgs ? sNow : null;
      },
      { timeout: 8000, interval: 200, step: STEP }
    ).catch(() => null);
    await humanDelay(180, 380, STEP);

    // 图落在占位段落之后 → 再把占位段落清掉（清之前先记图数，防误删图）
    const c1 = added || (await imgStats(page));
    await removeMarkerParagraph(page, x.it.marker);
    const c2 = await imgStats(page);
    if (c2.imgs < c1.imgs) {
      tried.push('第 ' + x.it.idx + ' 张：清理占位段把图片删掉了 → 撤销');
      await page.keyboard.press('Control+z');
      await humanDelay(300, 600, STEP);
      continue;
    }
    done++;
    if (done <= 2 || done === pics.length) log(STEP, '正文图 ' + done + '/' + pics.length + ' 已落位（第 ' + x.it.idx + ' 张）');
  }

  // ④ 图片对账（DOM 判据：数量 / 死图 / 占位符残留 / 图注逐张对上）
  const v = await verifyImages(page, built.items.length, built.items.map((i) => String(i.alt || '').slice(0, 100)), STEP);
  if (!v.ok) tried.push(...v.problems);

  // ⑤ 文字校验（下界 ≥90%；上界要把图注算进去 —— 图注会渲染成可见文字）
  const st = await readEditorState(page, '.ProseMirror');
  const charsOk = !expectChars || st.chars >= expectChars * 0.9;
  if (!charsOk) {
    tried.push('粘贴后文字 ' + st.chars + '/' + expectChars);
    return { ok: false, tried, state: st };
  }
  const upper = (expectChars || 0) + (expectImgs || 0) * 100 + 400;
  if (expectChars && st.chars > upper) {
    tried.push('文字 ' + st.chars + ' 远超期望 ' + expectChars + '（疑似草稿恢复/重复粘贴污染）');
    return { ok: false, tried, state: st };
  }
  if (!v.ok) return { ok: false, tried, state: st };
  return { ok: true, state: st };
}

/**
 * 图片逐张对账：数量 / upload-failed / 占位符残留 / 图注逐张对上。
 * 判据全是 DOM 的（截图只是留档，不是判据）。
 */
async function verifyImages(page, expectCount, expectAlts, STEP) {
  const s = await imgStats(page);
  const problems = [];
  if (s.dead) problems.push('编辑器没了');
  if (s.imgs !== expectCount) problems.push('编辑器共 ' + s.imgs + ' 张图 ≠ 期望 ' + expectCount + ' 张');
  if (s.failed) problems.push('upload-failed 死图 ' + s.failed + ' 张');
  if (s.markers) problems.push('占位符残留 ' + s.markers + ' 个');
  const want = expectAlts || [];
  const bad = [];
  let altOk = 0;
  for (let i = 0; i < want.length; i++) {
    const w = String(want[i] || '').trim();
    if (!w) continue; // 上游没写 alt 的图不强求
    const p = (s.pics || [])[i];
    const hit = p && (p.alt === w || String(p.caption || '').indexOf(w.slice(0, 12)) >= 0);
    if (hit) altOk++; else bad.push(i + 1);
  }
  if (bad.length) problems.push('图注没对上：第 ' + bad.join('/') + ' 张');
  if (!problems.length) {
    log(STEP, '图片对账 ✓ ' + s.imgs + '/' + expectCount + ' 张、零死图、零占位符残留、图注逐张对上');
    return { ok: true, problems: [], state: s };
  }
  warn(STEP, '图片对账不一致：' + problems.join('；') + ' —— 请人工在页面里逐张核对');
  return { ok: false, problems, state: s };
}
/**
 * 专栏封面（2026-11-10 probe10/probe11 实测的精确路径）：
 *   发布设置面板 → 「自定义封面」开关（vui_switch，**视口外必须 scrollIntoView 再点**）
 *   → 开关打开后出现 `.select-cover .upload-button`（**无文字的「+」图标按钮**，按文案找会落空）
 *   → 点它唤起文件选择器 → setFiles。
 * 不勾「AI辅助创作声明」：B站这个声明勾了会把**图片**标识为「AI 合成」，
 * 翻译线的插图是**原文官方插图**（不是 AI 生成）→ 默认不勾；
 * 若某期正文图真是 AI 生成的，由人工在面板里勾（见汇报/坑位注释）。
 */
async function uploadCoverViaPanel(page, coverFile, STEP) {
  // ① 展开发布设置面板（已展开则不动 —— 「可见范围」行可见 = 已展开）
  const panelVisible = await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].find(
      (e) => !e.children.length && (e.textContent || '').trim() === '可见范围'
    );
    return !!el && el.getBoundingClientRect().height > 0;
  });
  if (!panelVisible) {
    const pos = await page.evaluate(() => {
      const hit = [...document.querySelectorAll('button, div[role=button], a, span, div')].find((e) => {
        const s = (e.textContent || '').trim();
        if (s !== '发布设置') return false;
        const r = e.getBoundingClientRect();
        return r.width > 10 && r.height > 5;
      });
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!pos) return { ok: false, why: '没找到「发布设置」入口' };
    await page.mouse.click(pos.x, pos.y, { label: '展开发布设置面板' });
    await humanDelay(1500, 2500, STEP);
  }

  // ② 自定义封面开关
  const sw = await page.evaluate(() => {
    const s = document.querySelector('[class*=vui_switch--switch]');
    if (!s) return null;
    const checked = /is-checked/.test(String(s.className || ''));
    if (!checked) s.scrollIntoView({ block: 'center' });
    const r = s.getBoundingClientRect();
    return { checked, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!sw) return { ok: false, why: '没找到「自定义封面」开关（发布设置面板没展开？）' };
  // ⚠ 记下「是不是我们开的」—— 后面封面上传失败要把开关**关回去**：
  //   开关开着但没图 = 发布时没有封面（比不设封面更糟；不设封面 B站会自己抓正文文字做封面）。
  const openedByUs = !sw.checked;
  if (openedByUs) {
    await page.mouse.click(sw.x, sw.y, { label: '开自定义封面' });
    await humanDelay(2500, 4000, STEP);
  }
  const back = async (why) => {
    if (!openedByUs) return { ok: false, why };
    const s2 = await page
      .evaluate(() => {
        const s = document.querySelector('[class*=vui_switch--switch]');
        if (!s) return null;
        const r = s.getBoundingClientRect();
        return { checked: /is-checked/.test(String(s.className || '')), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (s2 && s2.checked) {
      await page.mouse.click(s2.x, s2.y, { label: '关自定义封面（没传上封面，别留空开关）' });
      await humanDelay(1500, 2500, STEP);
    }
    return { ok: false, why: why + '（已把「自定义封面」开关关回去 → B站会自动抓正文文字做封面）' };
  };

  // ③ 无文字的「+」上传按钮 → 可能是「直接唤起文件选择器」或「弹本地上传对话框」
  //    实测支持双路径：点前先挂短 waitForFileChooser + 检查「本地上传」按钮（含 plain div），最多重试 3 轮。
  const dlgVisible = () =>
    page.evaluate(() => {
      const hit = [...document.querySelectorAll('button, div[role=button], a, span, label, div')].find((e) => {
        const s = (e.textContent || '').trim();
        if (s !== '本地上传' && s !== '上传本地图片') return false;
        if (e.children.length > 2) return false;
        const r = e.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
      return !!hit;
    }).catch(() => false);

  const findPlusBtn = () =>
    page
      .evaluate(() => {
        const b =
          document.querySelector('.select-cover .upload-button') ||
          document.querySelector('.select-cover [class*="upload"]') ||
          document.querySelector('[class*="cover"] .upload-button');
        if (!b) return null;
        b.scrollIntoView({ block: 'center', inline: 'center' });
        const r = b.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);

  let directChooser = null;
  let dlgOpened = false;
  for (let attempt = 1; attempt <= 3 && !directChooser && !dlgOpened; attempt++) {
    const plusBtn = await findPlusBtn();
    if (!plusBtn) {
      await humanDelay(800, 1200, STEP);
      continue;
    }
    await humanDelay(250, 450, STEP);
    const chooserP = page.waitForFileChooser({ timeout: 3000 }).catch(() => null);
    if (attempt === 3) {
      await page.evaluate(() => {
        const b =
          document.querySelector('.select-cover .upload-button') ||
          document.querySelector('.select-cover [class*="upload"]') ||
          document.querySelector('[class*="cover"] .upload-button');
        if (b) {
          b.scrollIntoView({ block: 'center', inline: 'center' });
          b.click();
        }
      });
    } else {
      await page.mouse.click(plusBtn.x, plusBtn.y, { label: '点封面上传按钮（第 ' + attempt + ' 次）' });
    }
    directChooser = await chooserP;
    if (directChooser) break;
    dlgOpened = await waitFor(
      async () => ((await dlgVisible()) ? true : null),
      { timeout: 4500, interval: 350, step: STEP }
    ).catch(() => false);
    if (!dlgOpened && attempt < 3) {
      await humanDelay(600, 1200, STEP);
    }
  }

  let chooser = directChooser;
  if (!chooser && dlgOpened) {
    chooser = await pickFileWithRetry(
      page,
      async () =>
        page
          .evaluate(() => {
            const hits = [...document.querySelectorAll('button, div[role=button], a, span, label, div')]
              .filter((e) => {
                const s = (e.textContent || '').trim();
                if (s !== '本地上传' && s !== '上传本地图片') return false;
                if (e.children.length > 2) return false;
                const r = e.getBoundingClientRect();
                return r.width > 20 && r.height > 10;
              });
            hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const hit = hits[0];
            if (!hit) return null;
            hit.scrollIntoView({ block: 'center', inline: 'center' });
            const r = hit.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })
          .catch(() => null),
      { attempts: 3, timeout: 15000, step: STEP }
    );
  }
  if (chooser) {
    await chooser.setFiles([slash(coverFile)]);
  } else {
    // 兜底：若页面内置了封面区域 <input type="file">，直接通过 setInputFiles 提交
    const hasFileInput = await page
      .evaluate(() => Boolean(document.querySelector('.select-cover input[type="file"], input[type="file"][accept*="image"]')))
      .catch(() => false);
    if (!hasFileInput) {
      return await back('点 + 按钮 3 轮后仍未弹出文件选择器或「本地上传」对话框 —— 请人工补封面');
    }
    const sel = (await page.evaluate(() => Boolean(document.querySelector('.select-cover input[type="file"]'))).catch(() => false))
      ? '.select-cover input[type="file"]'
      : 'input[type="file"][accept*="image"]';
    await page.setInputFiles(sel, [slash(coverFile)]);
  }
  await humanDelay(1800, 2800, STEP);
  // ④ 轮询最多 ~24s：上传大图后裁剪弹窗「选择封面的截取位置」可能延迟数秒才弹出，
  //    因此把「检测裁剪弹窗 → 点确定」放进同一轮询循环里，直到 .select-cover 出现封面图为止。
  let hasImg = false;
  let cropClicked = 0;
  const pollDeadline = Date.now() + 24000;
  while (Date.now() < pollDeadline && !hasImg) {
    const cropOk = await page
      .evaluate(() => {
        // 优先直接命中 B站 VUI 裁剪弹窗确认按钮（实测类名为 button.vui_dialog--btn-confirm，100x34）
        const directBtns = [
          ...document.querySelectorAll('button.vui_dialog--btn-confirm, .vui_dialog--footer button.vui_button--blue, .vui_dialog--footer button'),
        ].filter((b) => {
          const t = (b.textContent || '').trim();
          const r = b.getBoundingClientRect();
          return /^(确定|确认|完成)$/.test(t) && !b.disabled && r.width >= 20 && r.height >= 16;
        });
        let b = directBtns[directBtns.length - 1] || null;
        if (!b) {
          const heading = [...document.querySelectorAll('div, span, p, h1, h2, h3, header')].find((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return (t === '选择封面的截取位置' || /截取位置|裁剪封面/.test(t)) && t.length < 24 && r.width > 40 && r.height > 10;
          });
          let scope = heading ? heading.parentElement : null;
          while (scope && scope !== document.body) {
            const r = scope.getBoundingClientRect();
            const txt = scope.textContent || '';
            if (r.width >= 360 && r.height >= 240 && /(确定|确认|完成)/.test(txt)) break;
            scope = scope.parentElement;
          }
          if (scope) {
            const cands = [...scope.querySelectorAll('button, a, div, span')].filter((x) => {
              const t = (x.textContent || '').trim();
              const r = x.getBoundingClientRect();
              return /^(确定|确认|完成)$/.test(t) && x.children.length <= 2 && !x.disabled && r.width >= 20 && r.width <= 260 && r.height >= 16 && r.height <= 80;
            });
            cands.sort((a, b2) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b2.getBoundingClientRect().width * b2.getBoundingClientRect().height);
            b = cands[0] || null;
          }
        }
        if (!b) return null;
        const clickEl = b.closest('button, [role="button"]') || b;
        clickEl.scrollIntoView({ block: 'center', inline: 'center' });
        const r = clickEl.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (clickEl.textContent || '').trim() };
      })
      .catch(() => null);
    if (cropOk) {
      cropClicked++;
      log(STEP, `检测到 B站封面裁剪弹窗 → 点击「${cropOk.text}」（第 ${cropClicked} 次）`);
      if (cropClicked % 2 === 1) {
        await page.mouse.click(cropOk.x, cropOk.y, { label: '确认B站专栏封面截取位置' });
      } else {
        await page
          .evaluate(() => {
            const b =
              [...document.querySelectorAll('button.vui_dialog--btn-confirm, .vui_dialog--footer button')].find(
                (x) => /^(确定|确认|完成)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width >= 20
              ) || null;
            if (b) b.click();
          })
          .catch(() => {});
      }
      await humanDelay(1000, 1500, STEP);
    } else {
      await new Promise((r) => setTimeout(r, 1200));
    }
    // ⚠ 2026-12-19 实测：B站专栏确认封面裁剪后，.select-cover 会被替换成 .cover-image（内含 hdslb.com 的 300x169 <img>）！
    hasImg = await page
      .evaluate(() => {
        const img =
          document.querySelector('.cover-image img, [class*="cover-image"] img, .select-cover img') ||
          [...document.querySelectorAll('img')].find((i) => /hdslb\.com\/bfs\/new_dyn\//.test(i.src || '') && i.getBoundingClientRect().width > 120);
        return Boolean(img && img.getBoundingClientRect().width > 40);
      })
      .catch(() => false);
  }
  if (!hasImg) return await back('上传后 24s 封面区没看到图片（可能被拒 —— 建议人工到面板里看一眼）');
  log(STEP, 'B站专栏自定义封面缩略图已落位（.cover-image img 回读 ✓）');
  return { ok: true };
}

/** 正文之后：封面（尽力）+ 显式 ai_generated 声明 + 业务字段告警 */
async function afterBody({ page, args, STEP, job, fieldsReport }) {
  const cover = abs(String(args.cover || '').trim());
  if (cover) {
    let r;
    try {
      r = await uploadCoverViaPanel(page, cover, STEP);
    } catch (e) {
      r = { ok: false, why: e && e.message ? e.message : String(e) };
    }
    if (r.ok) {
      log(STEP, '封面上传完成（发布设置 → 自定义封面）');
      if (fieldsReport) fieldsReport.applied('cover', 'job', cover, cover);
    } else {
      warn(STEP, '封面上传没成功：' + r.why + ' —— 请人工在「发布设置」里补封面（封面文件在投递单 covers/）');
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
    }
  } else {
    warn(STEP, '没给封面（--cover）—— 不设则 B站自动抓正文开头文字做封面');
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  }

  // 通用 B站 VUI 声明复选框读写 helper（label.vui_checkbox 内含 input.vui_checkbox--input-original，Vue 异步更新后回读）
  const setVuiDeclarationCheckbox = async (patternStr, desired) => {
    const readState = () =>
      page
        .evaluate((pat) => {
          const re = new RegExp(pat);
          const labels = [...document.querySelectorAll('label.vui_checkbox, label[role="checkbox"], .declaration-item label')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return re.test(t) && r.width > 20 && r.height > 12;
          });
          const host = labels[0] || null;
          if (!host) return { found: false };
          host.scrollIntoView({ block: 'center', inline: 'center' });
          const box = host.querySelector('input[type="checkbox"]');
          const checked = box ? Boolean(box.checked) : /vui_checkbox--checked|is-checked|checked/.test(String(host.className || ''));
          const r = host.getBoundingClientRect();
          return { found: true, checked, x: r.x + Math.min(20, r.width / 2), y: r.y + r.height / 2 };
        }, patternStr)
        .catch(() => ({ found: false }));

    const st0 = await readState();
    if (!st0.found) return { found: false };
    if (st0.checked === desired) return { found: true, toggled: false, nowChecked: st0.checked };
    await page.mouse.click(st0.x, st0.y, { label: `切换B站声明(${patternStr})` });
    await new Promise((r) => setTimeout(r, 350));
    let st1 = await readState();
    if (st1.found && st1.checked !== desired) {
      await page
        .evaluate((pat) => {
          const re = new RegExp(pat);
          const host = [...document.querySelectorAll('label.vui_checkbox, label[role="checkbox"], .declaration-item label')].find((el) =>
            re.test((el.textContent || '').trim())
          );
          if (!host) return;
          const box = host.querySelector('input[type="checkbox"]');
          (box || host).click();
        }, patternStr)
        .catch(() => {});
      await new Promise((r) => setTimeout(r, 350));
      st1 = await readState();
    }
    return { found: true, toggled: true, nowChecked: Boolean(st1.checked) };
  };

  // ① 原创声明：「声明此文章为原创，未经授权禁止转载《原创声明》」（仅当显式 original: true 时勾选）
  const wantOriginal =
    args.original !== undefined
      ? Boolean(args.original)
      : job?.fields?.original !== undefined
        ? Boolean(job.fields.original)
        : undefined;
  if (wantOriginal !== undefined) {
    const origRes = await setVuiDeclarationCheckbox('声明此文章为原创', wantOriginal);
    if (origRes.found && origRes.nowChecked === wantOriginal) {
      log(STEP, `原创声明：${wantOriginal ? '已勾选 ✓' : '保持未勾 ✓'}`);
      if (fieldsReport) fieldsReport.applied('original', job?.field_sources?.original || 'args', wantOriginal, origRes.nowChecked);
    } else if (!origRes.found) {
      warn(STEP, '未找到 B站专栏「声明此文章为原创」复选框 —— 请人工核对');
      if (fieldsReport) fieldsReport.unverified('original', job?.field_sources?.original || 'args', wantOriginal, 'original_checkbox_not_found');
    } else {
      warn(STEP, `B站专栏原创声明勾选未生效（期望 ${wantOriginal} / 实际 ${origRes.nowChecked}）—— 请人工核对`);
      if (fieldsReport) fieldsReport.failed('original', job?.field_sources?.original || 'args', wantOriginal, origRes.nowChecked, 'original_checkbox_mismatch');
    }
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('original', 'unset');
  }

  // ② AI辅助创作声明：显式映射 ai_generated（true=勾选并回读 / false=验证未勾 / 未传=保持不勾）
  const wantAi =
    args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : job?.fields?.ai_generated !== undefined
        ? Boolean(job.fields.ai_generated)
        : false;
  const aiRes = await setVuiDeclarationCheckbox('AI辅助创作', wantAi);
  if (fieldsReport) {
    if (args.aiGenerated === undefined && job?.fields?.ai_generated === undefined) {
      fieldsReport.skippedUnset('ai_generated', 'unset');
    } else if (aiRes.found && aiRes.nowChecked === wantAi) {
      log(STEP, `AI辅助创作声明：${wantAi ? '已勾选 ✓' : '保持未勾 ✓'}`);
      fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', wantAi, aiRes.nowChecked);
    } else if (!aiRes.found) {
      fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'args', wantAi, 'ai_checkbox_not_found');
    } else {
      fieldsReport.failed('ai_generated', job?.field_sources?.ai_generated || 'args', wantAi, aiRes.nowChecked, 'ai_checkbox_mismatch');
    }
  }

  // ③④⑤ P1 发布设置（2026-12-21 合成填写轮 10/10 PASS 固化，lib/form-controls.mjs）：
  //    可见范围 / 评论开关 / 精选评论 —— **只在 args 显式给值时动**，绝不猜（红线#3）。
  //    定时发布：只做只读校验（开→时间控件出现→关回）；设未来时间 = owner 决策
  //    （B站时间控件是 div-picker，round1 未验证设值路径 → 见 verifyOpusScheduleSwitch 注释）。
  //    ⚠ 发布设置面板已被 uploadCoverViaPanel 展开（没封面时面板默认展开，实测两次 panelVisible=true）。
  //
  //    ⚠ R9 实测出的两条平台互斥，执行顺序必须配合（D-09a / D-09b）：
  //    · 「定时发布专栏不支持仅自己可见」（页面 toast 原话）→ 定时只读校验必须在
  //      visibility=self **之前**做（此时可见范围还是默认「所有人」）；
  //    · 「精选评论」开关行在评论开关=关时会**整行隐藏**（R9 case 09 截图：面板里没有该行）
  //      → featured 要在 comment_enabled=false **之前**设。
  //    → 固定顺序：定时只读校验 → 可见范围 → 精选评论 → 评论开关。
  const wantVisibility =
    args.visibility !== undefined ? String(args.visibility).trim() : job?.fields?.visibility !== undefined ? String(job.fields.visibility).trim() : undefined;
  const wantComments =
    args.commentEnabled !== undefined
      ? Boolean(args.commentEnabled)
      : job?.fields?.comment_enabled !== undefined
        ? Boolean(job.fields.comment_enabled)
        : undefined;
  const wantFeatured =
    args.featuredComment !== undefined
      ? Boolean(args.featuredComment)
      : job?.fields?.featured_comment !== undefined
        ? Boolean(job.fields.featured_comment)
        : undefined;

  // ── ① 定时发布（v2.7.0：owner 已决策 → 真填写；必须在 visibility=self 之前，见上）────
  //   具体时刻 → 开定时开关 → 设日期/时间 → 回读 → 留在定时态，交人工点发布；
  //   true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（verified_readonly，不再算 applied）
  let opusScheduleFailed = false;
  {
    const rawSched = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
    const schedParsed = parseScheduleAt(rawSched);
    const schedSrc = job?.field_sources?.schedule_at || 'args';
    if (schedParsed.kind === 'unset') {
      if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');
    } else if (!schedParsed.ok) {
      warn(STEP, `专栏定时发布格式非法（${schedParsed.code}）→ 不写定时`);
      opusScheduleFailed = true;
      if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, String(rawSched), 'failed', schedParsed.code);
    } else if (schedParsed.kind === 'verify' || args.verifySchedule === true) {
      const sv = await verifyOpusScheduleSwitch(page, { step: STEP });
      if (sv.ok) {
        log(STEP, `定时发布开关校验 ✓ 开→时间控件出现（${sv.picker.hasDate && sv.picker.hasTime ? '日期+时间两个 div-picker' : JSON.stringify(sv.picker)}）→ 关回（未设未来时间）`);
        if (fieldsReport) fieldsReport.verifiedReadonly('schedule_at', schedSrc, 'control_opens', sv.picker);
      } else {
        warn(STEP, `定时发布开关只读校验没过：${sv.why} —— 请人工确认「发布设置」面板状态`);
        if (fieldsReport) fieldsReport.unverified('schedule_at', schedSrc, 'control_opens', sv.why || 'verify_failed');
      }
    } else {
      const ofr = await fillOpusSchedule(page, shanghaiParts(schedParsed.ms), { step: STEP });
      if (ofr.ok) {
        log(STEP, `专栏定时发布已填入并回读：${ofr.readback}（停在定时态，交人工点发布）`);
        if (fieldsReport) fieldsReport.applied('schedule_at', schedSrc, String(rawSched), ofr.readback);
      } else {
        warn(STEP, `专栏定时发布填写失败（${ofr.reason}）→ 交人工，不降级为立即发布`);
        opusScheduleFailed = true;
        if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, String(rawSched), ofr.reason || 'failed', ofr.reason || 'schedule_fill_failed');
      }
    }
  }

  // ── ② 可见范围 ──────────────────────────────────────────────────────
  if (wantVisibility !== undefined && wantVisibility !== '') {
    const vr = await setOpusVisibility(page, wantVisibility, { step: STEP });
    if (vr.ok) {
      log(STEP, `可见范围已设为「${vr.label}」（radio.checked 回读 ✓）`);
      if (fieldsReport) fieldsReport.applied('visibility', job?.field_sources?.visibility || 'args', wantVisibility, vr.label);
    } else {
      warn(STEP, `可见范围没设上：${vr.why} —— 请人工在「发布设置」里选`);
      if (fieldsReport) fieldsReport.unverified('visibility', job?.field_sources?.visibility || 'args', wantVisibility, vr.why || 'visibility_not_set');
    }
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('visibility', 'unset');
  }

  // ── ③ 精选评论（必须在评论开关=关之前设，否则整行被平台隐藏）─────────
  if (wantFeatured !== undefined) {
    const fr = await setOpusSwitch(page, OPUS_SWITCH_KEYWORDS.featured, wantFeatured, { step: STEP });
    if (fr.ok) {
      log(STEP, `精选评论=${wantFeatured ? '开' : '关'}（is-checked 回读 ✓）`);
      if (fieldsReport) fieldsReport.applied('featured_comment', job?.field_sources?.featured_comment || 'args', wantFeatured, fr.checked);
    } else if (!fr.found && wantComments === false) {
      // R9 D-09a 实测：评论关闭后平台**隐藏**「精选评论」行 —— 这是平台规则不是驱动失明，
      // 如实说明并把两个字段的互斥讲清楚，不伪装 applied。
      const whyBoth = 'featured_requires_comments_on（平台在评论开关=关时隐藏「精选评论」行，R9 case 09 截图佐证）';
      warn(STEP, `精选评论与关闭评论互斥：${whyBoth} —— 请人工决定评论开（保留精选）还是关（无精选）`);
      if (fieldsReport) fieldsReport.unverified('featured_comment', job?.field_sources?.featured_comment || 'args', wantFeatured, whyBoth);
    } else {
      warn(STEP, `精选评论没设上：${fr.why} —— 请人工在「发布设置」里核对`);
      if (fieldsReport) fieldsReport.unverified('featured_comment', job?.field_sources?.featured_comment || 'args', wantFeatured, fr.why || 'switch_not_set');
    }
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('featured_comment', 'unset');
  }

  // ── ④ 评论开关（最后设：关掉后精选评论行会消失，见上）────────────────
  if (wantComments !== undefined) {
    const cr = await setOpusSwitch(page, OPUS_SWITCH_KEYWORDS.comment, wantComments, { step: STEP });
    if (cr.ok) {
      log(STEP, `评论开关=${wantComments ? '开' : '关'}（is-checked 回读 ✓）`);
      if (fieldsReport) fieldsReport.applied('comment_enabled', job?.field_sources?.comment_enabled || 'args', wantComments, cr.checked);
      // 评论关掉之后复核精选评论（平台可能随之隐藏/取消精选）—— 如实改判，不沿用旧读数
      if (wantComments === false && wantFeatured === true) {
        const re = await readOpusSwitch(page, OPUS_SWITCH_KEYWORDS.featured);
        if (!re) {
          warn(STEP, '评论已关 → 「精选评论」行随之消失（平台行为）→ featured_comment 改判「评论关闭期间无法保持」，请人工发布前确认');
          if (fieldsReport) fieldsReport.unverified('featured_comment', job?.field_sources?.featured_comment || 'args', wantFeatured, 'featured_hidden_after_comments_off（评论关闭后平台隐藏该行）');
        } else if (!re.checked) {
          warn(STEP, '评论已关 → 精选评论被平台取消勾选 → featured_comment 改判 unverified，请人工发布前确认');
          if (fieldsReport) fieldsReport.unverified('featured_comment', job?.field_sources?.featured_comment || 'args', wantFeatured, 'featured_unset_after_comments_off');
        } else {
          log(STEP, '评论已关 → 精选评论仍保持勾选（平台保留状态）✓');
        }
      }
    } else {
      warn(STEP, `评论开关没设上：${cr.why} —— 请人工在「发布设置」里核对`);
      if (fieldsReport) fieldsReport.unverified('comment_enabled', job?.field_sources?.comment_enabled || 'args', wantComments, cr.why || 'switch_not_set');
    }
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('comment_enabled', 'unset');
  }

  // 话题 / 文集（Wave 5A-1）：显式传值才操作；未传严格 skip-unset
  const wantOpusTopics = args.topics !== undefined ? args.topics : job?.fields?.topics;
  if (wantOpusTopics === undefined || wantOpusTopics === null || (Array.isArray(wantOpusTopics) && wantOpusTopics.length === 0)) {
    const hit = await findClickable(page, ['添加话题']);
    if (hit) warn(STEP, '检测到「添加话题」入口，未显式给 topics → 保持零触碰。');
    if (fieldsReport) fieldsReport.skippedUnset('topics', 'unset');
  } else {
    const tr = await setOpusTopics(page, wantOpusTopics, { step: STEP });
    if (tr.ok) {
      log(STEP, `B站专栏话题已选：${(tr.selected || []).join('/')}`);
      if (fieldsReport) fieldsReport.applied('topics', job?.field_sources?.topics || 'args', wantOpusTopics, tr.selected);
    } else if (tr.status === 'failed') {
      warn(STEP, `B站专栏话题失败：${tr.reason}`);
      if (fieldsReport) fieldsReport.failed('topics', job?.field_sources?.topics || 'args', wantOpusTopics, 'failed', tr.reason);
    } else {
      warn(STEP, `B站专栏话题未确认：${tr.reason || 'unknown'}`);
      if (fieldsReport) fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', wantOpusTopics, tr.reason || 'topics_unverified');
    }
  }

  const wantAnthology = args.anthology !== undefined ? String(args.anthology || '').trim() : job?.fields?.anthology !== undefined ? String(job.fields.anthology || '').trim() : '';
  if (!wantAnthology) {
    const hit = await findClickable(page, ['选择文集']);
    if (hit) warn(STEP, '检测到「选择文集」入口，未显式给 anthology → 保持零触碰。');
    if (fieldsReport) fieldsReport.skippedUnset('anthology', 'unset');
  } else {
    const ar = await setOpusAnthology(page, wantAnthology, { step: STEP });
    if (ar.ok) {
      log(STEP, 'B站专栏文集已选 ✓');
      if (fieldsReport) fieldsReport.applied('anthology', job?.field_sources?.anthology || 'args', wantAnthology, ar.actual || wantAnthology);
    } else {
      warn(STEP, `B站专栏文集未确认：${ar.reason || 'unknown'}`);
      if (fieldsReport) fieldsReport.unverified('anthology', job?.field_sources?.anthology || 'args', wantAnthology, ar.reason || 'anthology_unverified');
    }
  }
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
export {
  PLATFORM as BILI_OPUS_PLATFORM,
  EDITOR_URL as BILI_OPUS_EDITOR_URL,
  openEditor as biliOpusOpenEditor,
  pasteBody as biliOpusPasteBody,
  afterBody as biliOpusAfterBody,
  uploadCoverViaPanel,
  realClear as biliOpusRealClear,
};

/**
 * v2.7.0（W2 live 修复）：B站专栏「定时发布」真填写。
 *
 * 实测 DOM（2026-12-31 live 探针 bilibili-article-probe2.json）：
 *   div.date-time-picker
 *     div.date-picker-wrapper
 *       div.date-input                ← 不是 INPUT，是可点 div（点它开日历）
 *         div.date-input-content > div.date-input-text   ← 回读值："2026-12-31"（初始 "选择日期"）
 *       div.calendar-popup（打开后）
 *         div.date-picker
 *           div.date-picker-header
 *             svg.vui_icon.nav-icon[disabled]   ← 上一月（窗口外时 disabled）
 *             svg.vui_icon.nav-icon[disabled]   ← 上一年
 *             div.current-month                 ← "2026年 12月"
 *             svg.vui_icon.nav-icon             ← 下一月
 *             svg.vui_icon.nav-icon[disabled]   ← 下一年
 *           div.weekdays / div.calendar-grid
 *             div.date-cell                     ← 文本只有「日号」；class: disabled / other-month / today
 *     div.time-picker-wrapper
 *       div.time-input                ← 可点 div（点它开时间浮层）
 *         div.time-input-content > div.time-input-text   ← 回读值："23:12"（初始 "选择时间"）
 *       div.time-popup（打开后）
 *         div.time-picker > div.time-columns
 *           div.time-column            ← 24 个 div.time-item（00..23，窗口外的带 disabled）
 *           div.time-column-spacer
 *           div.time-column            ← 60 个 div.time-item（00..59）
 *         div.action-bar > div.button-group
 *           button.clear-button "清空" / button.confirm-button "确定"   ← 只写回表单，不是发布
 *
 * 流程：开定时开关 → 点日历翻到目标月 → 点目标日格 → 点时间控件 → 选时 → 选分 → 点「确定」写回
 *      → 回读 .date-input-text / .time-input-text == 目标（Asia/Shanghai）→ 留在定时态（**绝不点发布**）。
 * 回读不一致一律如实失败（schedule_readback_mismatch），绝不降级为「立即发布」。
 */
export async function fillOpusSchedule(page, target, { step = 'bili-opus', timeoutMs = 4000, intervalMs = 200 } = {}) {
  const wantDate = `${target.y}-${target.mo}-${target.da}`;
  const wantTime = `${target.hh}:${target.mm}`;
  const norm = (s) => String(s || '').replace(/\s+/g, '');
  const dateMatches = (s) => norm(s) === norm(wantDate);
  const timeMatches = (s) => {
    const t = norm(s);
    return t === norm(wantTime) || t === norm(`${target.hh}时${target.mm}分`);
  };

  // ① 可见范围必须是「所有人」——「定时发布专栏不支持仅自己可见」
  const st0 = await readOpusSettings(page).catch(() => null);
  const selfPicked = st0 ? st0.radios.some((r) => /仅自己可见/.test(r.label || '') && r.checked) : false;
  if (selfPicked) {
    return { ok: false, status: 'failed', reason: 'visibility_self_conflict（定时发布专栏不支持仅自己可见）' };
  }

  // ② 开定时开关
  const sw = await readOpusSwitch(page, OPUS_SWITCH_KEYWORDS.schedule).catch(() => null);
  if (!sw) return { ok: false, status: 'failed', reason: 'schedule_switch_not_found' };
  if (!sw.checked) {
    const on = await setOpusSwitch(page, OPUS_SWITCH_KEYWORDS.schedule, true, { step });
    if (!on.ok) return { ok: false, status: 'failed', reason: 'schedule_switch_on_failed' };
    await humanDelay(800, 1400, step);
  }

  // ③ 读 picker 当前显示值（.date-input-text / .time-input-text）
  const readPicker = () =>
    page
      .evaluate(() => {
        const root = document.querySelector('div.date-time-picker');
        if (!root) return null;
        const grab = (sel) => {
          const el = root.querySelector(sel);
          return el ? String(el.innerText || '').replace(/\s+/g, ' ').trim() : '';
        };
        return {
          dateText: grab('.date-input-text'),
          timeText: grab('.time-input-text'),
          text: String(root.innerText || '').replace(/\s+/g, ' ').trim(),
        };
      })
      .catch(() => null);

  let cur = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    cur = await readPicker();
    if (cur) break; // picker 已出现（.date-input-text 占位文本也是非空）
    await sleep(150);
  }
  if (!cur) return { ok: false, status: 'failed', reason: 'schedule_picker_not_shown' };
  if (dateMatches(cur.dateText) && timeMatches(cur.timeText)) {
    return { ok: true, status: 'applied', readback: `${wantDate} ${wantTime}`, alreadySet: true };
  }

  // ④ 选日期
  if (!dateMatches(cur.dateText)) {
    const d = await pickOpusDate(page, target, { step, timeoutMs });
    if (!d.ok) return { ok: false, status: 'failed', reason: d.reason, diag: d.diag };
  }

  // ⑤ 选时间
  const cur2 = (await readPicker()) || cur;
  if (!timeMatches(cur2.timeText)) {
    const t = await pickOpusTime(page, target, { step, timeoutMs });
    if (!t.ok) return { ok: false, status: 'failed', reason: t.reason, diag: t.diag };
  }

  // ⑥ 回读（两个显示值都要等于目标）→ 留在定时态
  const after = await readPicker();
  if (!dateMatches(after?.dateText) || !timeMatches(after?.timeText)) {
    return { ok: false, status: 'failed', reason: 'schedule_readback_mismatch', diag: after };
  }
  return { ok: true, status: 'applied', readback: `${wantDate} ${wantTime}`, diag: after };
}

/**
 * 日历：点 .date-input → 翻月到目标月 → 点目标日格（排除 disabled / other-month）。
 */
async function pickOpusDate(page, target, { step = 'bili-opus', timeoutMs = 4000 } = {}) {
  const openHit = await page
    .evaluate(() => {
      const el = document.querySelector('div.date-time-picker .date-input');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!openHit) return { ok: false, reason: 'schedule_date_input_not_found' };
  const c1 = await clickVerified(page, {
    locate: async () => openHit,
    center: true,
    settleMs: 300,
    want: {},
    label: '打开专栏日期选择器',
  });
  if (!c1.ok) return { ok: false, reason: 'schedule_date_input_click_failed', diag: c1 };
  await humanDelay(500, 900, step);

  // 翻月（窗口外的月份导航是 disabled 的 → 只能翻到窗口内的月份）
  for (let i = 0; i < 14; i++) {
    const nav = await page
      .evaluate(
        ({ y, mo }) => {
          const head = document.querySelector('div.date-time-picker .date-picker-header');
          if (!head) return null;
          const label = head.querySelector('.current-month');
          if (!label) return null;
          const m = String(label.innerText || '').match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
          const curY = m ? Number(m[1]) : null;
          const curM = m ? Number(m[2]) : null;
          const lr = label.getBoundingClientRect();
          const arrows = [...head.querySelectorAll('svg.nav-icon')].filter((s) => !/disabled/.test(String(s.className || '')));
          const want = Number(y) * 12 + Number(mo);
          const cur = curY === null || curM === null ? null : curY * 12 + curM;
          const side = cur === null ? 'next' : cur < want ? 'next' : 'prev';
          const arrow = arrows.find((s) => {
            const r = s.getBoundingClientRect();
            return side === 'next' ? r.x > lr.x : r.x < lr.x;
          });
          if (!arrow) return { curY, curM, nav: null };
          const r = arrow.getBoundingClientRect();
          return { curY, curM, nav: side, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        },
        { y: target.y, mo: target.mo }
      )
      .catch(() => null);
    if (!nav) return { ok: false, reason: 'schedule_calendar_not_open' };
    if (nav.curY === Number(target.y) && nav.curM === Number(target.mo)) break;
    if (!nav.nav) return { ok: false, reason: 'schedule_calendar_month_unreachable', diag: nav };
    const cn = await clickVerified(page, {
      locate: async () => nav,
      center: true,
      settleMs: 250,
      want: {},
      label: nav.nav === 'next' ? '切到下一月' : '切到上一月',
    });
    if (!cn.ok) return { ok: false, reason: 'schedule_calendar_nav_click_failed', diag: cn };
    await humanDelay(400, 700, step);
  }

  // 点目标日格（同一日号可能出现两次：上月尾 / 本月 / 下月头 → 只取本月且未 disabled 的那个）
  const cell = await page
    .evaluate((day) => {
      const cells = [...document.querySelectorAll('div.date-time-picker .calendar-grid .date-cell')];
      const hit = cells.find(
        (c) =>
          String(c.innerText || '').trim() === day &&
          !/disabled/.test(String(c.className || '')) &&
          !/other-month/.test(String(c.className || ''))
      );
      if (!hit) return null;
      hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    }, target.da)
    .catch(() => null);
  if (!cell) return { ok: false, reason: 'schedule_date_cell_not_found' };
  const c2 = await clickVerified(page, {
    locate: async () => cell,
    center: true,
    settleMs: 250,
    want: { texts: [target.da], contains: true },
    label: '选择专栏定时日期',
  });
  if (!c2.ok) return { ok: false, reason: 'schedule_date_cell_click_failed', diag: c2 };
  await humanDelay(500, 900, step);
  return { ok: true };
}

/**
 * 时间：点 .time-input → 选小时（24 列）→ 选分钟（60 列）→ 点「确定」（只把时间写回表单）。
 */
async function pickOpusTime(page, target, { step = 'bili-opus', timeoutMs = 4000 } = {}) {
  const openHit = await page
    .evaluate(() => {
      const el = document.querySelector('div.date-time-picker .time-input');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!openHit) return { ok: false, reason: 'schedule_time_input_not_found' };
  const c1 = await clickVerified(page, {
    locate: async () => openHit,
    center: true,
    settleMs: 300,
    want: {},
    label: '打开专栏时间选择器',
  });
  if (!c1.ok) return { ok: false, reason: 'schedule_time_input_click_failed', diag: c1 };
  await humanDelay(500, 900, step);

  const pickIn = async (text, colSize, label) => {
    const hit = await page
      .evaluate(
        ({ t, size }) => {
          const cols = [...document.querySelectorAll('div.date-time-picker .time-popup .time-columns > .time-column')];
          const col = cols.find((c) => c.querySelectorAll('.time-item').length === size);
          if (!col) return null;
          const item = [...col.querySelectorAll('.time-item')].find(
            (i) => String(i.innerText || '').trim() === t && !/disabled/.test(String(i.className || ''))
          );
          if (!item) return null;
          item.scrollIntoView && item.scrollIntoView({ block: 'center' });
          const r = item.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        },
        { t: text, size: colSize }
      )
      .catch(() => null);
    if (!hit) return { ok: false, why: 'item_not_found' };
    const c = await clickVerified(page, {
      locate: async () => hit,
      center: true,
      settleMs: 220,
      want: { texts: [text], contains: true },
      label,
    });
    if (!c.ok) return { ok: false, why: 'click_failed', diag: c };
    await humanDelay(300, 600, step);
    return { ok: true };
  };

  const h = await pickIn(target.hh, 24, '选择定时小时');
  if (!h.ok) return { ok: false, reason: h.why === 'item_not_found' ? 'schedule_hour_not_found' : 'schedule_hour_click_failed', diag: h.diag };
  const m = await pickIn(target.mm, 60, '选择定时分钟');
  if (!m.ok) return { ok: false, reason: m.why === 'item_not_found' ? 'schedule_minute_not_found' : 'schedule_minute_click_failed', diag: m.diag };

  // 点时间浮层的「确定」——只把时间写回表单（不是发布/提交）
  const okHit = await page
    .evaluate(() => {
      const popup = document.querySelector('div.date-time-picker .time-popup');
      if (!popup) return null;
      const btn =
        popup.querySelector('button.confirm-button') ||
        [...popup.querySelectorAll('button')].find((b) => String(b.innerText || '').replace(/\s+/g, '') === '确定');
      if (!btn) return null;
      btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!okHit) return { ok: false, reason: 'schedule_time_confirm_not_found' };
  const c2 = await clickVerified(page, {
    locate: async () => okHit,
    center: true,
    settleMs: 250,
    want: { texts: ['确定'], contains: true },
    label: '确认定时时间（仅写回表单，不点发布）',
  });
  if (!c2.ok) return { ok: false, reason: 'schedule_time_confirm_click_failed', diag: c2 };
  await humanDelay(500, 900, step);
  return { ok: true };
}

(globalThis.__OP_NO_AUTORUN ? null : runLongformBrowser({
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'member\\.bilibili\\.com/(platform/upload|york)',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  // RT-D15（r11-15 实测）：B站专栏 15s 后编辑器 src 仍 data URI（图床直链轮走的是
  // 先行 data URI 路径）→ 正文图 src 等待窗单独放宽到 30s，给平台转存一个合理窗口；
  // 仍未换 → 照旧如实 platform_src_pending（附节点 data-imagebed 对账线索），不伪报 clean。
  inlineSrcTimeoutMs: 30000,
  openEditor,
  pasteBody,
  onAfterBody: afterBody,
}).catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
  process.exitCode = 1;
}));
