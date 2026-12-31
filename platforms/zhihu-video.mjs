// platforms/zhihu-video.mjs — 知乎**视频**发布填单（ego lite 版）
//
// 用途：把已经生成好的视频物料（mp4、正文 txt、封面 png）填进知乎创作中心的
//   **视频投稿页** https://www.zhihu.com/upload-video，**停在「发布」前**。
//   终点由用户人工点击，本脚本一步也不越界。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/zhihu-video.mjs `
//         -ScriptArgs @{ video='C:/abs/video/x.mp4'; cover='C:/abs/covers/cover-16x9.png';
//                        bodyFile='C:/abs/manuscript/dy-body-zhihu.txt'; title='标题';
//                        source='content'; contentKey='2026-10-21_AI热点速递卡片#video' }
//
// 参数：
//   video       mp4 绝对路径（必填）
//   cover       横版 16:9 封面 PNG/JPEG 绝对路径（必填，旧字段 cover_3x4 同样要求横版）
//   bodyFile    正文纯文本文件绝对路径（视频线用 manuscript/dy-body-zhihu.txt）
//   title       标题（填「标题」字段，正文首行不重复）
//   coverAlt    第二张封面（知乎当前只走一张自定义封面 → 忽略并告警）
//   source      固定 'content'
//   contentKey  `${期目录名}#业务线`（如 2026-10-21_AI热点速递卡片#video）
//   delivery    同 contentKey
//   spaceId     空间 id（重跑时传台账里记的那个，省得新建空间）
//   allowRepeat 允许重复填单
//   force       跳过「交割护栏」
//   noDeclare   不勾「含 AI 生成内容」
//   handoff     填单后是否把浏览器交给用户（默认 true）
//
// 契约：只做填单，**绝不点击「发布」**。脚本终点是发布按钮**之前**。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 坑位（从 publish-kit/platforms/zhihu.cjs 实测移植，本移植保持一致）────────
//   ① ⚠️ **视频脚本必须另开新页**，不能接管已有的知乎标签页再 goto ——
//      /creator 正是「想法（图文）」编辑器所在页，goto 会把已填好的想法整个冲掉。
//      2026-10-19 实测事故：先填好知乎想法再发视频，图文在发布前就没了。
//      → 本脚本用 task.newPage() 另开一页，不碰任何已有知乎页。
//   ② upload-video 页**会自动恢复上一次未发草稿**（2026-09-22 实测撞上早间遗留草稿
//      导致脏表单）→ 填字前强制清空标题与介绍旧值。
//   ③ 介绍编辑器是 Draft.js `.public-DraftEditor-content`（contenteditable），
//      **必须键盘输入**触发内部状态；直接设 innerHTML 不落 React state。
//      → 用 runtime.mjs 的 fillEditor()（先填 → 验证长度 → 兜底键盘输入）。
//   ④ ⚠️ **正文主体不能逐字 keyboard.type**：每敲一个「#」都会弹出话题联想面板，
//      平台把打的词顶替成热榜话题（实测「#英伟达」→「#书单推荐」，DOM 落成
//      <a class="zed-topic">），正文被静默污染。
//      → 主体取「第一个话题行之前」的正文（不含 '#'），交给 fillEditor；
//        话题单独处理（见⑤）。
//   ⑤ 话题必须**在联想面板里点中 `.topic-name` 精确匹配项**才落地成话题链接，
//      纯文本 #词 不算话题。找不到精确知乎话题的**保留纯文本**
//      （2026-09-22 起禁止 Backspace 回删：会整体吞掉已落地的话题链接并啃正文）。
//      本脚本的做法：每个 tag 单独输入 → 等面板 → 精确匹配就点选；
//      没匹配就收面板 + **核对正文没被平台顶替**（被顶替则回删那段并补回纯文本）。
//   ⑥ ⚠️ 联想面板**Escape 关不掉**，得点弹窗外的空白处收；点完要把光标重钉回文末
//      （Control+End —— End 只到折行行尾，会插进正文中间）。
//   ⑦ 视频标记（必填）入口「选择标记」在标题/介绍之后的**懒渲染区**，未滚动就找不到
//      → 滚动重试 4 轮再判定为「找不到」。
//   ⑧ 确认按钮宽松匹配曾**假真**（没点中确认也报成功）→ 点完必须回读：
//      弹窗已关 **且** 标记区出现「含 AI 生成内容」可见叶文本。
//   ⑨ 所属领域必须在**封面之前**选：封面步 FATAL 会把领域整体跳过（2026-10-04 实证）。
//      领域失败只告警不阻断（该字段非必填）。下拉选项常在视口外，必须 scrollIntoView
//      后再取坐标。
//   ⑩ 封面三坑（2026-10-05 当日实证）：①封面按钮会滚出视口，直接取坐标会点到
//      y=-77 的空处 → 必须先 scrollIntoView；②封面弹窗已改版（顶层「选择封面/
//      本地上传」双 tab，旧 .VideoCoverEditor-Modal 类名全落空）→ 按全文档文本找
//      「本地上传」物理点；③上传区点击触发 input.click() → **走 filechooser 拦截**。
//      生效判定：主表单封面 img src = pic*.zhimg.com（服务端回图铁证）或 blob: 预览
//      （data: base64 帧图不算生效）。
//   ⑪ 内容来源**不加**（2026-09-22 用户裁定：只标注含 AI 生成内容）。
//   ⑫ ⚠️「开始创作 → 发视频」可能先弹广告/活动弹层，新开 popup 被广告跳到
//      /topic/<id>/hot?…bidId=…&planId=…（2026-12-30 001-birthday-V2 实证）——
//      老逻辑只 warn 就继续，在错误页上找不到上传入口。→ dismissZhihuPopups 安全关弹层 +
//      关被劫持 popup 页、直接 goto /upload-video（仍被跳再重试一次）、复核 URL 才继续。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.waitForEvent('filechooser') → page.waitForFileChooser()
//   p.$('sel') / p.$eval(sel, fn) → page.evaluate((sel)=>…, sel)
//   el.inputValue()                 → page.evaluate(() => el.value)
//   p.keyboard.insertText(t)        → page.keyboard.insertText(t)   ✅ 一致
//   ctx.pages()                      → task.tabs()
//   ctx.newPage()                    → task.newPage()
//   p.url()（同步）                   → await page.url()（**异步**）

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, fillEditor, toPlainContent, openSpaceAuto, materialGuard, abs, slash, sleep, result, runDriver, markSideEffect, createSlotFinisher } from '../lib/runtime.mjs';
import { clickVerified } from '../lib/click.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { fillZhihuSchedule } from '../lib/form-controls.mjs';
import { parseScheduleAt, shanghaiParts } from '../core/lib/schedule-window.mjs';

const STEP = 'zhihu-video';
const CREATOR_URL = 'https://www.zhihu.com/creator';
const VIDEO_URL = 'https://www.zhihu.com/upload-video';
const EDITOR_SEL = '.public-DraftEditor-content';
export const ZHIHU_VIDEO_MIN_BYTES = 102400; // R17: 100KB hard minimum

export const ZHIHU_VIDEO_DECLARATIONS = {
  none: '内容无需标注',
  ai: '含 AI 生成内容',
  fiction: '含虚构演绎内容',
  marketing: '内容含营销信息',
  reprint: '内容为转载',
  personal_view: '个人观点仅供参考',
};

export const ZHIHU_VIDEO_COMMENT_POLICIES = {
  all: '任何人都可以评论',
  filtered: '仅显示我筛选后的评论',
  followers_3d: '关注我3天及以上的人能评论',
  following: '我关注的人能评论',
  none: '不允许评论',
};

const TOAST_REJECT_RE = /视频必须大于\s*100\s*KB|格式不支持|上传失败|文件过大|视频无法解析|请重新选择上传/i;

/** 是否已落在知乎视频投稿页 /upload-video（广告跳转页一律不算） */
export function isZhihuUploadVideoUrl(url) {
  return /zhihu\.com\/upload-video/i.test(String(url || ''));
}

/**
 * 安全关闭知乎广告/活动/促销弹层（坑位⑫，2026-12-30 001-birthday-V2 实证）。
 * 只点明确的关闭控件（.Modal-closeButton / aria-label=关闭 / Modal·Ad 容器内 class 含 close
 * 的按钮），仅当确有 Modal/dialog 遮罩在时按一次 Escape 兜底；**绝不**点发布/提交类按钮，
 * **绝不**主动导航离开当前页。没有弹层时是零操作 no-op。
 */
export async function dismissZhihuPopups(page, { step = STEP } = {}) {
  const res = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        if (typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
        }
        return true;
      };
      const closeSels = [
        '.Modal-closeButton',
        'button[aria-label="关闭"]',
        '[class*="Modal"] button[class*="close"]',
        '[class*="Modal"] button[class*="Close"]',
        '[class*="modal"] button[class*="close"]',
        '[class*="Ad"] button[class*="close"]',
        '[class*="Ad"] [role="button"][class*="close"]',
      ];
      const clicked = [];
      const seen = new Set();
      for (const sel of closeSels) {
        for (const el of document.querySelectorAll(sel)) {
          if (!isVis(el) || seen.has(el)) continue;
          // 保险：绝不碰发布/提交语义的控件
          const cls = String(el.className || '');
          if (/publish|submit|Confirm--primary/i.test(cls)) continue;
          if (el.closest && el.closest('[class*="Publish"], [class*="publish"]')) continue;
          seen.add(el);
          try {
            el.click();
            clicked.push(String(el.getAttribute('aria-label') || cls || el.tagName || '').slice(0, 40));
          } catch {}
        }
      }
      const hasOverlay = [...document.querySelectorAll('[class*="Modal"], [class*="modal"], [role="dialog"]')].some(isVis);
      return { clicked, hasOverlay };
    })
    .catch(() => ({ clicked: [], hasOverlay: false }));
  if (res.hasOverlay && page.keyboard && typeof page.keyboard.press === 'function') {
    await page.keyboard.press('Escape').catch(() => {});
  }
  if (res.clicked.length || res.hasOverlay) {
    await sleep(300);
    log(step, `知乎弹层清理：关闭钮 x${res.clicked.length}${res.hasOverlay ? ' + Escape（有遮罩）' : ''}`);
  }
  return { ok: true, closedButtons: res.clicked.length, sawOverlay: res.hasOverlay };
}

export function checkZhihuVideoMinBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n < ZHIHU_VIDEO_MIN_BYTES) {
    return {
      ok: false,
      bytes: n,
      minBytes: ZHIHU_VIDEO_MIN_BYTES,
      error: `知乎视频体积不达标（${n} B < ${ZHIHU_VIDEO_MIN_BYTES} B / 100KB 硬门槛，R17 实证会被平台前置 Toast 拦截）`,
    };
  }
  return { ok: true, bytes: n, minBytes: ZHIHU_VIDEO_MIN_BYTES };
}

/**
 * R17 推荐上传配方：隐藏 input.VideoUploadButton-fileInput 直接 setInputFiles 优先，
 * 失败再回退原生按钮 click → filechooser。
 */
export async function uploadZhihuVideo(page, videoFile, { step = STEP } = {}) {
  const fileArg = slash(videoFile);
  if (typeof page.setInputFiles === 'function') {
    const hasInput = await page
      .evaluate(() => !!document.querySelector('input.VideoUploadButton-fileInput'))
      .catch(() => false);
    if (hasInput) {
      try {
        await page.setInputFiles('loc=css:input.VideoUploadButton-fileInput', [fileArg]);
        log(step, '视频已提交（setInputFiles input.VideoUploadButton-fileInput 优先路径）');
        return { via: 'setInputFiles' };
      } catch (e) {
        warn(step, `setInputFiles 失败（${e.message}），回退原生 filechooser`);
      }
    }
  }
  const scanTrigger = () =>
    page
      .evaluate(() => {
        const vis = (el) => {
          const r = el.getBoundingClientRect();
          return r.width > 20 && r.height > 8 && r.y >= 0 && r.y < window.innerHeight * 2;
        };
        const WANT = ['上传视频', '选择视频', '本地上传', '点击上传'];
        const cands = [...document.querySelectorAll('button,a,div,span,label')].filter((el) => {
          const t = (el.textContent || '').trim();
          if (!vis(el)) return false;
          if (WANT.includes(t)) return true;
          return t.length < 40 && /点击上传|拖.*视频|拖.*上传|选择.*视频/.test(t);
        });
        if (!cands.length) return null;
        cands.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const el = cands[0];
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, tag: el.tagName, text: (el.textContent || '').trim().slice(0, 24) };
      })
      .catch(() => null);
  let trigger = await waitFor(scanTrigger, { timeout: 25000, interval: 400, step }).catch(() => null);
  if (!trigger) {
    // 坑位⑫：广告/活动弹层可能盖住上传入口 → 先安全关弹层，再补扫一轮
    await dismissZhihuPopups(page, { step });
    trigger = await waitFor(scanTrigger, { timeout: 8000, interval: 400, step }).catch(() => null);
  }
  if (!trigger) {
    throw new Error('未找到视频上传入口（input.VideoUploadButton-fileInput 与「上传视频」按钮均缺失）。');
  }
  const chooserPromise = page.waitForFileChooser({ timeout: 20000 });
  chooserPromise.catch(() => {});
  await humanDelay(250, 600, step);
  const ck = await clickVerified(page, {
    locate: async () => ({ x: trigger.x, y: trigger.y, w: 60, h: 28 }),
    want: { texts: [trigger.text || '上传视频'], contains: true },
    center: true,
    settleMs: 150,
    label: '打开知乎视频上传',
    log: (_t, m) => log(step, m),
  });
  if (!ck.ok) throw new Error(`知乎视频上传入口点击失败：${ck.why || 'unknown'}`);
  const chooser = await chooserPromise;
  await chooser.setFiles([fileArg]);
  log(step, '视频已提交（filechooser 回退路径）');
  return { via: 'filechooser' };
}

/**
 * R17 Toast 早退轮询：前 0-6s 高频监听 [class*="Notification"]，命中拒绝文案立刻返回 error；
 * 否则等 textarea[placeholder="标题"] 展开。
 */
export async function waitFormOrToast(
  page,
  { toastWindowMs = 6000, timeoutMs = 120000, intervalMs = 500, step = STEP } = {}
) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const snap = await page
      .evaluate(() => {
        const formReady = !!document.querySelector('textarea[placeholder="标题"]');
        const toasts = [...document.querySelectorAll('[class*="Notification"], [role="alert"]')]
          .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        return { formReady, toasts };
      })
      .catch(() => ({ formReady: false, toasts: [] }));

    if (snap.formReady) return { ok: true, via: 'form_ready' };
    const hitToast = (snap.toasts || []).find((t) => TOAST_REJECT_RE.test(t));
    if (hitToast) {
      return { ok: false, reason: 'toast_rejected', toast: hitToast };
    }
    const elapsed = Date.now() - t0;
    const waitMs = elapsed < toastWindowMs ? Math.min(intervalMs, 500) : Math.max(intervalMs, 1500);
    await sleep(waitMs);
  }
  log(step, '等待投稿表单超时');
  return { ok: false, reason: 'timeout', toast: '' };
}

/**
 * R17 Item 2 / R17C-D2 视频标记（6 枚举全支持，strict skip-unset，clickVerified）。
 * - 读回元素：button[role="combobox"] span（默认「内容无需标注」，比对前做去空白归一化）。
 * - 行点击：必须点 .VideoUploadForm-videoTypeModalOption[role=button] 行左缘 (x+20, y+h/2)，不可点内层 span 文本中心。
 * - 选中判据：行内 .VideoUploadForm-videoTypeModalIcon 含 ZDI--CheckFill24 SVG 后再点「确认」。
 */
export async function setZhihuVideoDeclaration(
  page,
  mode,
  { step = STEP, confirmReadbackTimeoutMs = 5000, confirmReadbackIntervalMs = 200 } = {}
) {
  const key = String(mode || '').trim().toLowerCase();
  const label = ZHIHU_VIDEO_DECLARATIONS[key];
  if (!label) return { ok: false, why: `unknown_declaration:${key}` };

  const compact = (s) => String(s || '').replace(/\s+/g, '');
  // R17E-D1 (Patch A): 严格优先限定到 .VideoUploadForm-selectContainer--modalTrigger（2E-2 探针实锤容器），
  // 次选含「视频标记」文本的 .VideoUploadForm-item，绝不全局回退到 document（防误读 field/comment_policy）。
  // 同时规避「首 span 为空图标 span」陷阱：优先拼合全部非空 span 文本，再回退 comboBtn.textContent。
  const readComboSnapshot = () =>
    page
      .evaluate(() => {
        const readBtnText = (btn) => {
          if (!btn) return '';
          const spans = [...btn.querySelectorAll('span')]
            .map((s) => (s.textContent || '').replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          return spans.length ? spans.join(' ') : (btn.textContent || '').replace(/\s+/g, ' ').trim();
        };
        const isVisibleEl = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          if (typeof getComputedStyle === 'function') {
            const cs = getComputedStyle(el);
            if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
          }
          return true;
        };
        const triggerWrap = document.querySelector('.VideoUploadForm-selectContainer--modalTrigger');
        const markItem =
          (triggerWrap && typeof triggerWrap.closest === 'function' && triggerWrap.closest('.VideoUploadForm-item')) ||
          [...document.querySelectorAll('.VideoUploadForm-item')].find((d) => /视频标记/.test(d.textContent || '')) ||
          null;
        const scope = triggerWrap || markItem;
        const comboBtn = scope ? scope.querySelector('button[role="combobox"]') : null;
        const text = readBtnText(comboBtn);
        const modal = document.querySelector('.VideoUploadForm-videoTypeModal');
        const modalVisible = isVisibleEl(modal);
        const comboboxTexts = [...document.querySelectorAll('button[role="combobox"]')]
          .map((b) => readBtnText(b))
          .filter(Boolean)
          .slice(0, 6);
        return {
          text,
          hasCombo: Boolean(comboBtn),
          scopedVia: triggerWrap ? 'modalTrigger' : markItem ? 'formItem' : 'none',
          modalVisible,
          comboboxTexts,
        };
      })
      .catch(() => ({ text: '', hasCombo: false, scopedVia: 'error', modalVisible: false, comboboxTexts: [] }));

  const initCombo = await readComboSnapshot();
  if (initCombo.hasCombo && compact(initCombo.text) === compact(label)) {
    return { ok: true, already: true, label, actual: initCombo.text };
  }
  const already =
    !initCombo.hasCombo &&
    (await page
      .evaluate((want) => {
        const hasPlaceholder = [...document.querySelectorAll('div,span,button')].some(
          (x) => (x.textContent || '').trim() === '选择标记' && x.offsetParent !== null
        );
        if (hasPlaceholder) return false;
        const item = [...document.querySelectorAll('.VideoUploadForm-item')].find((d) => /视频标记/.test(d.textContent || ''));
        const hay = (item ? item.textContent : document.body.textContent) || '';
        return hay.replace(/\s+/g, '').includes(want);
      }, compact(label))
      .catch(() => false));
  if (already) return { ok: true, already: true, label };

  let openBtn = null;
  for (let i = 0; i < 4 && !openBtn; i++) {
    openBtn = await page
      .evaluate(() => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const overlay = document.querySelector('button.VideoUploadForm-videoTypeSelectOverlay, [aria-label="选择视频标记"]');
        if (isVis(overlay)) {
          overlay.scrollIntoView && overlay.scrollIntoView({ block: 'center' });
          const r = overlay.getBoundingClientRect();
          return {
            via: 'overlay',
            ariaLabel: overlay.getAttribute('aria-label') || '',
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            w: Math.max(r.width, 40),
            h: Math.max(r.height, 24),
          };
        }
        const e = [...document.querySelectorAll('button,div,span')].find(
          (x) => (x.textContent || '').trim() === '选择标记' && isVis(x)
        );
        if (!e) return null;
        e.scrollIntoView && e.scrollIntoView({ block: 'center' });
        const r = e.getBoundingClientRect();
        return {
          via: 'text',
          ariaLabel: e.getAttribute('aria-label') || '',
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 40),
          h: Math.max(r.height, 24),
        };
      })
      .catch(() => null);
    if (!openBtn) {
      await page.evaluate(() => window.scrollBy && window.scrollBy(0, 600)).catch(() => {});
      await sleep(400);
    }
  }
  if (!openBtn) return { ok: false, why: 'mark_trigger_not_found' };

  const wantMark =
    openBtn.via === 'overlay'
      ? openBtn.ariaLabel
        ? { attr: { 'aria-label': openBtn.ariaLabel } }
        : { cls: 'VideoUploadForm-videoTypeSelectOverlay' }
      : { texts: ['选择标记', '选择视频标记', '视频标记'], contains: true };
  const opened = await clickVerified(page, {
    locate: async () => openBtn,
    want: wantMark,
    center: true,
    settleMs: 200,
    label: '打开视频标记弹窗',
    fallback: {
      dom: async () => {
        await page.evaluate(() => {
          const el =
            document.querySelector('button.VideoUploadForm-videoTypeSelectOverlay, [aria-label="选择视频标记"]') ||
            [...document.querySelectorAll('button,div,span')].find((x) => (x.textContent || '').trim() === '选择标记');
          if (el) el.click();
        });
      },
    },
    log: (_t, m) => log(step, m),
  });
  if (!opened.ok) return { ok: false, why: `mark_trigger_click_failed:${opened.why || 'unknown'}` };

  // R17C-D2 / R17E-D1 (Patch B): 严格左缘窄矩形，确保 clickVerified 5 采样点全落在行左缘内（不漂移出弹窗或落回文本中心）
  const optLoc = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const modal = document.querySelector('.VideoUploadForm-videoTypeModal') || document;
          const rows = [
            ...modal.querySelectorAll('.VideoUploadForm-videoTypeModalOption[role="button"]'),
            ...modal.querySelectorAll('.VideoUploadForm-videoTypeModalOption'),
          ];
          const hit = rows.find((x) => {
            const r = x.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return false;
            return (x.textContent || '').replace(/\s+/g, '').includes(want);
          });
          if (!hit) return null;
          hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          const leftOffset = Math.min(20, Math.max(8, r.width * 0.08));
          const leftX = Math.round(r.x + leftOffset);
          const maxSafeW = Math.max(8, (leftX - Math.round(r.x) - 2) * 2);
          const boxW = Math.min(20, Math.max(8, Math.min(Math.round(r.width * 0.15), maxSafeW)));
          const boxH = Math.min(24, Math.max(12, Math.round(r.height * 0.7)));
          return {
            x: leftX,
            y: Math.round(r.y + r.height / 2),
            w: boxW,
            h: boxH,
            rowLeft: Math.round(r.x),
            rowWidth: Math.round(r.width),
          };
        }, compact(label))
        .catch(() => null),
    { timeout: 6000, interval: 250, step }
  ).catch(() => null);
  if (!optLoc) return { ok: false, why: `mark_option_not_found:${label}` };

  const rowHasCheck = () =>
    page
      .evaluate((want) => {
        const modal = document.querySelector('.VideoUploadForm-videoTypeModal') || document;
        const rows = [...modal.querySelectorAll('.VideoUploadForm-videoTypeModalOption')];
        const row = rows.find((x) => (x.textContent || '').replace(/\s+/g, '').includes(want));
        if (!row) return { found: false, checked: false, hasIcon: false };
        const icon = row.querySelector('.VideoUploadForm-videoTypeModalIcon');
        if (!icon) return { found: true, checked: false, hasIcon: false };
        const html = String(icon.innerHTML || '');
        const svgs = [...icon.querySelectorAll('svg, [class*="CheckFill"]')];
        const svgCls = (s) => {
          const attr = typeof s.getAttribute === 'function' ? s.getAttribute('class') : null;
          if (typeof attr === 'string' && attr) return attr;
          if (typeof s.className === 'string') return s.className;
          if (s.className && typeof s.className.baseVal === 'string') return s.className.baseVal;
          return '';
        };
        const hasCheckSvg =
          /ZDI--CheckFill24/i.test(html) || svgs.some((s) => /ZDI--CheckFill24/i.test(svgCls(s)));
        return { found: true, checked: hasCheckSvg, hasIcon: true };
      }, compact(label))
      .catch(() => ({ found: false, checked: false, hasIcon: false }));

  // R17E-D1: 移除未验证的 DOM row.click() 降级；强制走真实鼠标左缘点击 + 左缘偏移重试
  let clickMethod = '';
  const optCk = await clickVerified(page, {
    locate: async () => optLoc,
    want: { cls: 'VideoUploadForm-videoTypeModalOption' },
    center: true,
    settleMs: 150,
    label: `选择视频标记:${label}`,
    log: (_t, m) => log(step, m),
  });
  if (optCk.ok) clickMethod = 'mouse_left_edge';
  await sleep(200);

  let chk = await rowHasCheck();
  if (!optCk.ok || (chk.hasIcon && !chk.checked)) {
    const baseLeft = typeof optLoc.rowLeft === 'number' ? optLoc.rowLeft : optLoc.x - 20;
    const retryOffsets = [10, 20, 28];
    for (const dx of retryOffsets) {
      const px = Math.round(baseLeft + dx);
      if (page.mouse && typeof page.mouse.click === 'function') {
        clickMethod = 'mouse_left_edge_retry';
        await page.mouse.click(px, optLoc.y).catch(() => {});
      }
      const polled = await waitFor(
        async () => {
          const cur = await rowHasCheck();
          return !cur.hasIcon || cur.checked ? cur : null;
        },
        { timeout: 600, interval: 150, step }
      ).catch(() => null);
      if (polled) {
        chk = polled;
        break;
      }
      chk = await rowHasCheck();
    }
  }
  const svgCheckPassed = Boolean(!chk.hasIcon || chk.checked);
  if (chk.hasIcon && !chk.checked) {
    const snap = await readComboSnapshot();
    const diag = {
      actual: snap.text || '',
      modalVisible: Boolean(snap.modalVisible),
      scopedVia: snap.scopedVia || '',
      comboboxTexts: snap.comboboxTexts || [],
      clickMethod,
      svgCheckPassed: false,
      confirmMethod: '',
    };
    return { ok: false, why: `mark_option_not_checked:${label}`, label, mode: key, actual: diag.actual, diag };
  }

  // R17E-D1 (Patch C): 确认按钮 whitespace 归一化 + scrollIntoView
  const findConfirmLoc = () =>
    page
      .evaluate(() => {
        const scope = document.querySelector('.VideoUploadForm-videoTypeModal') || document;
        const b = [...scope.querySelectorAll('button')].find((x) => {
          const r = x.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (x.textContent || '').replace(/\s+/g, '') === '确认';
        });
        if (!b) return null;
        b.scrollIntoView && b.scrollIntoView({ block: 'center' });
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
      })
      .catch(() => null);

  const confirmLoc = await findConfirmLoc();
  if (!confirmLoc) return { ok: false, why: 'mark_confirm_not_found' };

  const confCk = await clickVerified(page, {
    locate: async () => confirmLoc,
    want: { texts: ['确认', '确 认'], contains: true },
    center: true,
    settleMs: 150,
    label: '确认视频标记',
    fallback: {
      dom: async () => {
        await page.evaluate(() => {
          const scope = document.querySelector('.VideoUploadForm-videoTypeModal') || document;
          const b = [...scope.querySelectorAll('button')].find(
            (x) => (x.textContent || '').replace(/\s+/g, '') === '确认'
          );
          if (b) b.click();
        });
      },
    },
    log: (_t, m) => log(step, m),
  });
  if (!confCk.ok) return { ok: false, why: `mark_confirm_click_failed:${confCk.why || 'unknown'}` };
  const confirmMethod = confCk.how || '';

  // R17D-D1 / R17E-D1 (Patch C): 确认后双条件轮询（!modalVisible && hasCombo && 去空白文案匹配），
  // 并在 1500ms 后若弹窗仍打开则重试一次确认点击。
  const tConfirm = Date.now();
  let retriedConfirm = false;
  let lastSnap = { text: '', hasCombo: false, scopedVia: 'none', modalVisible: true, comboboxTexts: [] };

  const checkConfirmed = async () => {
    const snap = await readComboSnapshot();
    lastSnap = snap;
    if (snap.modalVisible) {
      if (!retriedConfirm && Date.now() - tConfirm >= 1500) {
        retriedConfirm = true;
        const retryLoc = await findConfirmLoc();
        if (retryLoc) {
          await clickVerified(page, {
            locate: async () => retryLoc,
            want: { texts: ['确认', '确 认'], contains: true },
            center: true,
            settleMs: 100,
            label: '重试确认视频标记',
            fallback: {
              dom: async () => {
                await page.evaluate(() => {
                  const scope = document.querySelector('.VideoUploadForm-videoTypeModal') || document;
                  const b = [...scope.querySelectorAll('button')].find(
                    (x) => (x.textContent || '').replace(/\s+/g, '') === '确认'
                  );
                  if (b) b.click();
                });
              },
            },
            log: (_t, m) => log(step, m),
          }).catch(() => {});
        }
      }
      return null;
    }
    if (snap.hasCombo) {
      const normActual = compact(snap.text);
      const notDefaultWhenExpected = key === 'none' || normActual !== '内容无需标注';
      if (normActual === compact(label) && notDefaultWhenExpected) {
        return { ok: true, actual: snap.text, snap };
      }
      return null;
    }
    // 无 combobox 时仅检查 .VideoUploadForm-item（绝不全局读 document.body）
    const itemOk = await page
      .evaluate((want) => {
        const item = [...document.querySelectorAll('.VideoUploadForm-item')].find((d) => /视频标记/.test(d.textContent || ''));
        if (!item) return { ok: false, actual: '' };
        const hay = String(item.textContent || '');
        return { ok: hay.replace(/\s+/g, '').includes(want), actual: hay.trim().slice(0, 40) };
      }, compact(label))
      .catch(() => ({ ok: false, actual: '' }));
    if (itemOk.ok) return { ok: true, actual: itemOk.actual, snap };
    return null;
  };

  const verified = await waitFor(checkConfirmed, {
    timeout: confirmReadbackTimeoutMs,
    interval: confirmReadbackIntervalMs,
    step,
  }).catch(() => null);

  if (verified && verified.ok) {
    return {
      ok: true,
      label,
      mode: key,
      actual: verified.actual || label,
      clickMethod,
      svgCheckPassed,
      confirmMethod,
      scopedVia: verified.snap?.scopedVia || '',
    };
  }
  const diag = {
    actual: lastSnap.text || '',
    modalVisible: Boolean(lastSnap.modalVisible),
    scopedVia: lastSnap.scopedVia || '',
    comboboxTexts: lastSnap.comboboxTexts || [],
    clickMethod,
    svgCheckPassed,
    confirmMethod,
  };
  const why = lastSnap.modalVisible ? 'mark_modal_still_open' : 'mark_readback_timeout';
  return { ok: false, why, label, mode: key, actual: diag.actual, diag };
}

/**
 * R17 Item 3 / R17C-D2 原创视频 checkbox（label.css-m3qfri > input.css-1i5t6yb[type=checkbox]）。
 * label 与父容器无文本，平台默认 checked=true；严格 read-first：一致则免点返回 already_matched。
 */
export async function setZhihuVideoOriginal(page, desired, { step = STEP } = {}) {
  const want = Boolean(desired);
  const read = () =>
    page
      .evaluate(() => {
        const box =
          document.querySelector('label.css-m3qfri input[type="checkbox"].css-1i5t6yb') ||
          document.querySelector('.VideoUploadForm-typeContainer label.css-m3qfri input[type="checkbox"]') ||
          document.querySelector('.VideoUploadForm-typeContainer input[type="checkbox"]');
        if (!box) return { found: false };
        // R17B-D2: 优先点击可见的 label.css-m3qfri 或 button.css-idfw94，避免隐藏 input 或过大容器落点偏移
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const cands = [
          box.closest('label.css-m3qfri'),
          box.closest('button.css-idfw94'),
          box.closest('label'),
          box.closest('button'),
          document.querySelector('.VideoUploadForm-typeContainer label.css-m3qfri'),
          document.querySelector('.VideoUploadForm-typeContainer button.css-idfw94'),
          document.querySelector('.VideoUploadForm-typeContainer'),
        ];
        const target = cands.find(isVis) || box;
        target.scrollIntoView && target.scrollIntoView({ block: 'center' });
        const r = target.getBoundingClientRect();
        return {
          found: true,
          checked: Boolean(box.checked),
          targetTag: target.tagName || '',
          targetCls: String(target.className || ''),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 20),
          h: Math.max(r.height, 20),
        };
      })
      .catch(() => ({ found: false }));

  const st0 = await read();
  if (!st0.found) return { ok: false, why: 'original_checkbox_not_found' };
  if (st0.checked === want) {
    return { ok: true, already: true, status: 'already_matched', checked: st0.checked };
  }

  await clickVerified(page, {
    locate: async () => st0,
    want: {},
    center: true,
    settleMs: 150,
    label: `切换原创视频=${want}`,
    fallback: {
      dom: async () => {
        await page.evaluate(() => {
          const box = document.querySelector('.VideoUploadForm-typeContainer input[type="checkbox"]');
          const lbl = box && (box.closest('label.css-m3qfri') || box.closest('label') || box.closest('button'));
          if (lbl && typeof lbl.click === 'function') lbl.click();
          else if (box && typeof box.click === 'function') box.click();
        });
      },
    },
    log: (_t, m) => log(step, m),
  });
  await sleep(200);
  let st1 = await read();
  if (st1.found && st1.checked !== want) {
    await page
      .evaluate(() => {
        const box = document.querySelector('.VideoUploadForm-typeContainer input[type="checkbox"]');
        if (box) box.click();
      })
      .catch(() => {});
    await sleep(200);
    st1 = await read();
  }
  log(step, `原创视频：${st1.checked}（期望 ${want}）`);
  return st1.found && st1.checked === want
    ? { ok: true, status: 'toggled', checked: st1.checked }
    : { ok: false, why: 'original_readback_mismatch', checked: st1.checked };
}

/**
 * R17 Item 1 / R17B-D3 评论权限（5 枚举全支持：.CommentSetting .css-1cm0pv2 → .CommentSetting-submenuBox）。
 */
export async function setZhihuVideoCommentPolicy(page, policy, { step = STEP, timeoutMs = 5000, settleWaitMs = 2000 } = {}) {
  const key = String(policy || '').trim().toLowerCase();
  const label = ZHIHU_VIDEO_COMMENT_POLICIES[key];
  if (!label) return { ok: false, why: `unknown_comment_policy:${key}` };

  // R17D-D1: 打开评论权限前，先等待视频标记弹层完全关闭且声明 combobox 不再处于 aria-expanded="true"
  const waitMarkSettled = async (ms = settleWaitMs) =>
    waitFor(
      async () => {
        const settled = await page
          .evaluate(() => {
            const modal = document.querySelector('.VideoUploadForm-videoTypeModal');
            if (modal && modal.offsetParent !== null) {
              const mr = modal.getBoundingClientRect();
              if (mr.width > 0 && mr.height > 0) return false;
            }
            const markItem = [...document.querySelectorAll('.VideoUploadForm-item')].find((d) => /视频标记/.test(d.textContent || ''));
            const expandedCombo =
              markItem && markItem.querySelector('button[role="combobox"][aria-expanded="true"]');
            if (expandedCombo) return false;
            const anyMarkCombo = markItem && markItem.querySelector('button[role="combobox"]');
            if (anyMarkCombo && anyMarkCombo.getAttribute('aria-expanded') === 'true') return false;
            return true;
          })
          .catch(() => true);
        return settled ? true : null;
      },
      { timeout: ms, interval: 150, step }
    ).catch(() => false);

  await waitMarkSettled(settleWaitMs);

  const policyTexts = Object.values(ZHIHU_VIDEO_COMMENT_POLICIES);
  const declTexts = Object.values(ZHIHU_VIDEO_DECLARATIONS).map((s) => s.replace(/\s+/g, ''));
  const readTrig = () =>
    page
      .evaluate((allLabels) => {
        const isVis = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const direct =
          document.querySelector('.CommentSetting .css-1cm0pv2') ||
          document.querySelector('.CommentSetting button, .CommentSetting [role="button"]') ||
          document.querySelector('.CommentSetting');
        let el = isVis(direct) ? direct : null;
        if (!el) {
          // 兜底：CSS hash 变动时按 5 枚举文案精确寻找可见触发器
          const cands = [...document.querySelectorAll('.CommentSetting *, .WritePinToolbar *, .VideoUploadForm *, button, div, span')].filter((n) => {
            if (!isVis(n)) return false;
            const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
            return allLabels.includes(t);
          });
          cands.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          });
          el = cands[0] || null;
        }
        if (!el) return { found: false };
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return {
          found: true,
          text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 40),
          h: Math.max(r.height, 20),
        };
      }, policyTexts)
      .catch(() => ({ found: false }));

  // R17B-D3: 不再 0ms 单次判定即放弃；短暂轮询等待懒渲染并滚动入视口
  let t0 = await waitFor(
    async () => {
      const t = await readTrig();
      if (t.found) return t;
      await page.evaluate(() => {
        const cs = document.querySelector('.CommentSetting');
        if (cs && cs.scrollIntoView) cs.scrollIntoView({ block: 'center' });
      }).catch(() => {});
      return null;
    },
    { timeout: timeoutMs, interval: 300, step }
  ).catch(() => ({ found: false }));
  if (!t0 || !t0.found) return { ok: false, why: 'comment_setting_trigger_not_found' };
  if (t0.text.includes(label)) return { ok: true, already: true, label, policy: key };

  const openMenu = async (trig) =>
    clickVerified(page, {
      locate: async () => trig,
      want: { texts: [trig.text], contains: true },
      center: true,
      settleMs: 150,
      label: '打开评论权限菜单',
      log: (_t, m) => log(step, m),
    });

  let openedMenu = await openMenu(t0);
  if (!openedMenu.ok) {
    const hitNorm = String(openedMenu.why || '').replace(/\s+/g, '');
    const hitDecl = declTexts.some((dt) => hitNorm.includes(dt)) || /VideoUploadForm-videoTypeSelectOverlay|Select-button/i.test(hitNorm);
    if (hitDecl) {
      log(step, `评论权限坐标校验命中声明控件（${openedMenu.why}），等待收拢后重试一次`);
      await waitMarkSettled(settleWaitMs);
      await sleep(300);
      t0 = await readTrig();
      if (t0.found) openedMenu = await openMenu(t0);
    }
    if (!openedMenu.ok) {
      // 仅在仍未命中的情况下走 DOM click 兜底（且重新等待）
      await page.evaluate((allLabels) => {
        const el =
          document.querySelector('.CommentSetting .css-1cm0pv2') ||
          document.querySelector('.CommentSetting button, .CommentSetting [role="button"], .CommentSetting') ||
          [...document.querySelectorAll('button, div, span')].find((n) => allLabels.includes((n.textContent || '').trim()));
        if (el) el.click();
      }, policyTexts);
    }
  }
  const optLoc = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const menu = document.querySelector('.CommentSetting-submenuBox') || document;
          const items = [...menu.querySelectorAll('.css-13ev0i, [role="option"], [role="menuitem"], button, div, span')];
          const hit = items.find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (el.textContent || '').trim() === want;
          });
          if (!hit) return null;
          hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }, label)
        .catch(() => null),
    { timeout: 5000, interval: 200, step }
  ).catch(() => null);
  if (!optLoc) return { ok: false, why: `comment_option_not_found:${label}` };

  await clickVerified(page, {
    locate: async () => ({ x: optLoc.x, y: optLoc.y, w: 120, h: 28 }),
    want: { texts: [label], contains: true },
    center: true,
    settleMs: 150,
    label: `选择评论权限:${label}`,
    fallback: {
      dom: async () => {
        await page.evaluate((want) => {
          const menu = document.querySelector('.CommentSetting-submenuBox') || document;
          const hit = [...menu.querySelectorAll('.css-13ev0i, [role="option"], [role="menuitem"], button, div, span')].find(
            (el) => (el.textContent || '').trim() === want
          );
          if (hit) hit.click();
        }, label);
      },
    },
    log: (_t, m) => log(step, m),
  });
  await sleep(200);
  const t1 = await readTrig();
  const ok = t1.found && t1.text.includes(label);
  log(step, `评论权限：${t1.text}（期望「${label}」）`);
  return ok ? { ok: true, label, policy: key } : { ok: false, why: 'comment_readback_mismatch', actual: t1.text };
}

/**
 * R17B-D1 / R17C-D1: 等待知乎视频封面弹窗（.VideoCoverEditor-Modal）中本地图预览就绪并点击「确认选择」，
 * 核验弹窗已关闭或主表单缩略图更新为 zhimg CDN。
 * - 若弹窗仅剩关闭 ✕（无「重新上传」/「确认选择」/ ReactCrop）持续 >= onlyCloseFailFastMs (默认 8000ms)，
 *   主动关闭弹窗并快速失败返回 cover_ratio_unsupported_by_modal（竖版封面会卡死弹窗）。
 * - 点击「确认选择」后等待弹窗关闭/缩略图更新 >= 6s（实测关闭延迟 >1.5s）。
 */
export async function confirmZhihuVideoCoverModal(
  page,
  { step = STEP, maxAttempts = 12, pollMs = 1500, closeWaitMs = 6500, onlyCloseFailFastMs = 8000, beforeSrcs = null } = {}
) {
  const isCoverModalOpen = () =>
    page
      .evaluate(() => {
        const sels = '.VideoCoverEditor-Modal, [class*="VideoCoverEditor"], [class*="Modal"], [role="dialog"]';
        return [...document.querySelectorAll(sels)].some((e) => {
          const r = e.getBoundingClientRect();
          if (r.width <= 350 || r.height <= 120) return false;
          return /确认选择|重新上传|本地上传|选择封面/.test(e.textContent || '');
        });
      })
      .catch(() => false);

  const readFormThumbSrc = () =>
    page
      .evaluate(() => {
        const im = document.querySelector('img.VideoUploadForm-image');
        return im ? String(im.currentSrc || im.src || '').trim() : '';
      })
      .catch(() => '');

  const beforeSet = new Set(
    (Array.isArray(beforeSrcs) ? beforeSrcs : []).map((s) => String(s || '').trim()).filter(Boolean)
  );
  if (beforeSrcs === null) {
    const initSrc = await readFormThumbSrc();
    if (initSrc) beforeSet.add(initSrc);
  }

  // 仅当主表单缩略图更新为「非上传前旧图」的真实 zhimg/blob URL 才算 thumb_updated，
  // 避免视频默认首帧已占着 img.VideoUploadForm-image 时在点击后 0ms 误判 thumb_updated 并跳过等待/重试。
  const hasZhimgFormThumb = async () => {
    const src = await readFormThumbSrc();
    if (!src || beforeSet.has(src)) return false;
    return /^https:\/\/[a-z0-9-]+\.zhimg\.com\//i.test(src) || /^blob:/i.test(src);
  };

  const clickCloseDom = () =>
    page
      .evaluate(() => {
        const exact = document.querySelector('.VideoCoverEditor-Modal');
        const m = (exact && exact.getBoundingClientRect().width > 350 ? exact : null) ||
          [...document.querySelectorAll('[class*="Modal"], [role="dialog"]')].find((e) => e.getBoundingClientRect().width > 350);
        if (!m) return false;
        const closeBtn =
          m.querySelector('button[aria-label="关闭"]') ||
          [...m.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '' && b.getBoundingClientRect().width > 0);
        if (closeBtn) {
          closeBtn.click();
          return true;
        }
        return false;
      })
      .catch(() => false);

  const clickConfirmDom = () =>
    page
      .evaluate(() => {
        const pickModal = () => {
          const exact = document.querySelector('.VideoCoverEditor-Modal');
          if (exact && exact.getBoundingClientRect().width > 350) return exact;
          const mods = [...document.querySelectorAll('[class*="Modal"], [role="dialog"]')].filter((e) => {
            const r = e.getBoundingClientRect();
            return r.width > 350 && /确认选择|重新上传|本地上传|选择封面/.test(e.textContent || '');
          });
          return mods[mods.length - 1] || null;
        };
        const m = pickModal();
        const b =
          m &&
          ([...m.querySelectorAll('button.Button--primary')].find((x) => /确认选择|确定|完成|保存/.test((x.textContent || '').trim())) ||
            [...m.querySelectorAll('button')].find((x) => /^(确认选择|确定|完成|保存)$/.test((x.textContent || '').trim())));
        if (b && !b.disabled) {
          b.click();
          return true;
        }
        return false;
      })
      .catch(() => false);

  let lastDiag = null;
  let onlyCloseSince = 0;
  for (let i = 0; i < maxAttempts; i++) {
    await sleep(pollMs);
    const pos = await page
      .evaluate((attemptIdx) => {
        const exact = document.querySelector('.VideoCoverEditor-Modal');
        const mods = [...document.querySelectorAll('[class*="Modal"], [role="dialog"]')].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 350 && /确认选择|重新上传|本地上传|选择封面/.test(e.textContent || '');
        });
        const m = (exact && exact.getBoundingClientRect().width > 350 ? exact : null) || mods[mods.length - 1] || null;
        if (!m) return { closed: true };
        const btns = [...m.querySelectorAll('button')];
        const b =
          btns.find((x) => /Button--primary/.test(String(x.className || '')) && /^(确认选择|确定|完成|保存)$/.test((x.textContent || '').trim())) ||
          btns.find((x) => /^(确认选择|确定|完成|保存)$/.test((x.textContent || '').trim()));
        if (!b) {
          const hasReupload = btns.some((x) => /重新上传/.test((x.textContent || '').trim()));
          const hasCrop = Boolean(m.querySelector('.ReactCrop, [class*="ReactCrop"], [class*="drag-handle"]'));
          const nonEmptyBtns = btns.filter((x) => (x.textContent || '').trim() !== '').length;
          const onlyClose = !hasReupload && !hasCrop && nonEmptyBtns === 0 && btns.length >= 1;
          return {
            waiting: true,
            reason: 'confirm_btn_missing',
            onlyClose,
            btnCount: btns.length,
            hasReupload,
            hasCrop,
            modalCls: String(m.className || ''),
          };
        }
        const mediaEls = [...m.querySelectorAll('img, canvas, video')];
        const hasLoadedPreview =
          mediaEls.some((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 40 || r.height <= 40) return false;
            if (el.tagName === 'CANVAS') return true;
            if (el.tagName === 'VIDEO') return Number(el.readyState || 0) >= 1;
            return Number(el.naturalWidth || 0) > 0;
          }) ||
          [...m.querySelectorAll('div, span')].some(
            (el) => el.style && el.style.backgroundImage && el.style.backgroundImage !== 'none'
          ) ||
          /重新上传|裁剪|更换/.test(m.textContent || '');
        const isDisabled =
          Boolean(b.disabled) || b.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(b.className || ''));
        if (isDisabled || (!hasLoadedPreview && attemptIdx < 2)) {
          return {
            waiting: true,
            isDisabled,
            hasLoadedPreview,
            mediaCount: mediaEls.length,
            btnText: (b.textContent || '').trim(),
            modalCls: String(m.className || ''),
          };
        }
        b.scrollIntoView && b.scrollIntoView({ block: 'center', inline: 'center' });
        const r = b.getBoundingClientRect();
        return {
          x: Math.round(r.x + r.width / 2),
          y: Math.round(r.y + r.height / 2),
          w: Math.max(r.width, 40),
          h: Math.max(r.height, 24),
          text: (b.textContent || '').trim(),
          hasLoadedPreview,
        };
      }, i)
      .catch(() => null);

    if (pos?.closed) {
      log(step, '封面弹窗已自动关闭 ✓');
      return { ok: true, how: 'already_closed', text: '' };
    }
    if (!pos || pos.waiting) {
      lastDiag = pos;
      if (pos?.onlyClose) {
        if (!onlyCloseSince) onlyCloseSince = Date.now();
        if (Date.now() - onlyCloseSince >= onlyCloseFailFastMs) {
          await clickCloseDom();
          log(step, `封面弹窗仅含关闭按钮持续 ${Date.now() - onlyCloseSince}ms → fail-fast 关闭并返回 cover_ratio_unsupported_by_modal`);
          return {
            ok: false,
            why: 'cover_ratio_unsupported_by_modal',
            hint: '知乎视频封面弹窗未挂载裁剪器/重新上传/确认选择（竖版封面会卡死弹窗），请改用横版 16:9 封面（如 1280×720）',
            diag: pos,
          };
        }
      } else {
        onlyCloseSince = 0;
      }
      continue;
    }

    onlyCloseSince = 0;
    const ck = await clickVerified(page, {
      locate: async () => pos,
      want: { texts: [pos.text || '确认选择'], contains: true },
      center: true,
      settleMs: 150,
      label: '确认选择封面',
      fallback: { dom: clickConfirmDom },
      log: (_t, m) => log(step, m),
    });
    if (!ck.ok) {
      await clickConfirmDom();
    }

    // R17C-D1: 实测确认后关闭延迟 >1.5s，等待窗放宽至 >=6s，弹窗关闭或主表单更新 zhimg CDN 即算完成
    const done = await waitFor(
      async () => {
        if (!(await isCoverModalOpen())) return 'modal_closed';
        if (await hasZhimgFormThumb()) return 'thumb_updated';
        return null;
      },
      { timeout: closeWaitMs, interval: 400, step }
    ).catch(() => null);
    if (!done) {
      await clickConfirmDom();
      const done2 = await waitFor(
        async () => {
          if (!(await isCoverModalOpen())) return 'modal_closed';
          if (await hasZhimgFormThumb()) return 'thumb_updated';
          return null;
        },
        { timeout: Math.max(3000, Math.round(closeWaitMs / 2)), interval: 400, step }
      ).catch(() => null);
      if (!done2) {
        lastDiag = { waiting: true, reason: 'modal_still_open_after_click', text: pos.text };
        continue;
      }
    }
    log(step, `已点「${pos.text}」且封面已确认生效（${done || 'thumb_updated'}）✓`);
    return { ok: true, how: ck.how || 'dom', text: pos.text };
  }
  log(step, `封面确认弹窗等待超时诊断：${JSON.stringify(lastDiag)}`);
  return { ok: false, why: 'cover_confirm_timeout', diag: lastDiag };
}

/**
 * 读取知乎视频投稿页主表单（弹窗外）的封面缩略图真实 DOM 证据。
 * - 不依赖易在 position:fixed 下为 null 的裸 offsetParent，改为 getBoundingClientRect + getComputedStyle 判可见；
 * - 同时覆盖 <img>（含 img.VideoUploadForm-image）与封面容器 CSS background-image: url(...)；
 * - 显式标记 broken（complete && naturalWidth === 0），绝不把坏图或 data: 占位图伪造为生效。
 */
export function readZhihuVideoCoverProbe(page) {
  return page
    .evaluate(() => {
      const inModal = (el) => Boolean(el && typeof el.closest === 'function' && el.closest('[class*="Modal"], [class*="modal"], [role="dialog"]'));
      const isVisibleBox = (el, minW = 60, minH = 40) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width < minW || r.height < minH) return false;
        if (typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
        }
        return true;
      };
      const imgs = [...document.querySelectorAll('img')]
        .filter((im) => {
          if (inModal(im)) return false;
          const cls = String(im.className || '');
          const isFormCover = /VideoUploadForm-image/i.test(cls);
          return isFormCover ? isVisibleBox(im, 40, 24) : isVisibleBox(im, 60, 40);
        })
        .map((im) => {
          const r = im.getBoundingClientRect();
          const cls = String(im.className || '').slice(0, 60);
          return {
            src: String(im.currentSrc || im.src || '').trim(),
            w: Math.round(r.width),
            h: Math.round(r.height),
            cls,
            kind: 'img',
            isFormCover: /VideoUploadForm-image/i.test(cls),
            broken: Boolean(im.complete === true && Number(im.naturalWidth || 0) === 0),
          };
        });
      const bgs = [];
      const bgSeen = new Set();
      const bgSels = '[class*="VideoUploadForm-image"], [class*="VideoUploadForm-cover"], [class*="VideoUploadForm"] [style*="background-image"], [class*="Cover"]';
      for (const el of document.querySelectorAll(bgSels)) {
        if (inModal(el) || !isVisibleBox(el, 60, 40)) continue;
        const rawBg =
          (el.style && el.style.backgroundImage) ||
          (typeof getComputedStyle === 'function' ? getComputedStyle(el)?.backgroundImage : '') ||
          '';
        if (!rawBg || rawBg === 'none') continue;
        const m = /url\(\s*["']?([^"')]+)["']?\s*\)/i.exec(rawBg);
        const src = m ? String(m[1] || '').trim() : '';
        if (!src || bgSeen.has(src)) continue;
        bgSeen.add(src);
        const r = el.getBoundingClientRect();
        const cls = String(el.className || '').slice(0, 60);
        bgs.push({
          src,
          w: Math.round(r.width),
          h: Math.round(r.height),
          cls,
          kind: 'bg',
          isFormCover: /VideoUploadForm/i.test(cls),
          broken: false,
        });
      }
      const editBtn = [...document.querySelectorAll('button, div, span, a')]
        .filter((e) => !inModal(e) && isVisibleBox(e, 10, 10) && /^(更改封面|更换封面|选封面|上传封面|重新上传|修改封面)$/.test((e.textContent || '').trim()))
        .map((e) => (e.textContent || '').trim());
      return { imgs, bgs, btn: editBtn.join('/') };
    })
    .catch(() => ({ imgs: [], bgs: [], btn: '' }));
}

/**
 * 知乎视频封面严格回读校验：坚持真实页面缩略图证据（zhimg CDN / blob / 新增远端图，排除 data: 与坏图），
 * 若未出现真实预览证据仍诚实返回 { ok: false }。
 */
export async function verifyZhihuVideoCoverReadback(
  page,
  { beforeSrcs = [], attempts = 6, intervalMs = 2000, step = STEP } = {}
) {
  const beforeSet = new Set(
    (Array.isArray(beforeSrcs) ? beforeSrcs : []).map((s) => String(s || '').trim()).filter(Boolean)
  );
  const ZHIMG_RE = /^https:\/\/[a-z0-9-]+\.zhimg\.com\//i;
  const REMOTE_RE = /^https?:\/\/[^/\s]+/i;
  const isUsable = (item) => Boolean(item && item.src && !item.broken && !/^data:/i.test(item.src));

  let lastProbe = { imgs: [], bgs: [], btn: '' };
  for (let i = 0; i < attempts; i++) {
    const probe = await readZhihuVideoCoverProbe(page);
    lastProbe = probe;
    const allPreviews = [...(probe.imgs || []), ...(probe.bgs || [])].filter(isUsable);
    const ordered = [
      ...allPreviews.filter((x) => x.isFormCover),
      ...allPreviews.filter((x) => !x.isFormCover),
    ];
    const zhimgHit = ordered.find((x) => ZHIMG_RE.test(x.src) && !beforeSet.has(x.src));
    if (zhimgHit) {
      return { ok: true, why: `封面 ${zhimgHit.kind}=新 zhimg CDN（${zhimgHit.src.slice(0, 48)}…）`, src: zhimgHit.src, kind: zhimgHit.kind };
    }
    const blobHit = ordered.find((x) => /^blob:/i.test(x.src) && !beforeSet.has(x.src));
    if (blobHit) {
      return { ok: true, why: `封面 ${blobHit.kind}=新 blob 预览`, src: blobHit.src, kind: blobHit.kind };
    }
    const changedRemote = ordered.find((x) => REMOTE_RE.test(x.src) && !beforeSet.has(x.src));
    if (changedRemote) {
      return { ok: true, why: `封面 ${changedRemote.kind} 已更新（${changedRemote.src.slice(0, 48)}…）`, src: changedRemote.src, kind: changedRemote.kind };
    }
    const anyZhimg = ordered.find((x) => ZHIMG_RE.test(x.src));
    if (/更改|更换/.test(probe.btn) && anyZhimg) {
      return { ok: true, why: `按钮「${probe.btn}」+ zhimg=${anyZhimg.src.slice(0, 40)}`, src: anyZhimg.src, kind: anyZhimg.kind };
    }
    if (i + 1 < attempts && intervalMs > 0) await sleep(intervalMs);
  }
  log(
    step,
    `封面回读未检出有效缩略图诊断：before=${beforeSet.size} imgs=${(lastProbe.imgs || []).length} bgs=${(lastProbe.bgs || []).length} btn=${JSON.stringify(lastProbe.btn || '')}`
  );
  return { ok: false, why: 'no_cover_preview', lastProbe };
}

/**
 * R17 Item 5 定时发布只读校验弹窗（验证日期/时/分控件存在 → 必点「取消」，绝不点「确认」）。
 */
export async function verifyZhihuVideoSchedule(page, { step = STEP } = {}) {
  const trig = await page
    .evaluate(() => {
      const box =
        document.querySelector('.VideoUploadForm-scheduledPublish label') ||
        document.querySelector('.VideoUploadForm-scheduledPublish input[type="checkbox"]') ||
        document.querySelector('.VideoUploadForm-scheduledPublish');
      if (!box) return null;
      box.scrollIntoView && box.scrollIntoView({ block: 'center' });
      const inp = document.querySelector('.VideoUploadForm-scheduledPublish input[type="checkbox"]');
      const r = box.getBoundingClientRect();
      return {
        checked: inp ? Boolean(inp.checked) : false,
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
      };
    })
    .catch(() => null);
  if (!trig) return { ok: false, why: 'schedule_control_not_found' };

  await clickVerified(page, {
    locate: async () => ({ x: trig.x, y: trig.y, w: 40, h: 20 }),
    want: {},
    center: true,
    settleMs: 150,
    label: '打开定时发布弹窗（只读校验）',
    log: (_t, m) => log(step, m),
  });
  const modal = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const picker = document.querySelector('.ScheduledPublishModal-timePicker');
          if (!picker) return null;
          const btns = [...picker.querySelectorAll('button')].map((b) => (b.textContent || '').trim()).filter(Boolean);
          const root = picker.closest('.Modal, .Modal-wrapper, [role="dialog"]') || document;
          const cancel = [...root.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '取消' && b.offsetParent !== null);
          if (!cancel) return null;
          const cr = cancel.getBoundingClientRect();
          return {
            buttons: btns,
            cancel: { x: cr.x + cr.width / 2, y: cr.y + cr.height / 2 },
          };
        })
        .catch(() => null),
    { timeout: 5000, interval: 250, step }
  ).catch(() => null);
  if (!modal) return { ok: false, why: 'schedule_modal_not_opened' };

  // 严格只点「取消」，绝不点「确认」
  await clickVerified(page, {
    locate: async () => ({ x: modal.cancel.x, y: modal.cancel.y, w: 60, h: 28 }),
    want: { texts: ['取消'], contains: true },
    center: true,
    settleMs: 150,
    label: '取消关闭定时发布弹窗',
    log: (_t, m) => log(step, m),
  });
  await sleep(200);
  const closed = await page
    .evaluate(() => {
      const picker = document.querySelector('.ScheduledPublishModal-timePicker');
      const inp = document.querySelector('.VideoUploadForm-scheduledPublish input[type="checkbox"]');
      return (!picker || picker.offsetParent === null) && !(inp && inp.checked);
    })
    .catch(() => false);
  log(step, `定时发布弹窗只读校验：buttons=${JSON.stringify(modal.buttons)} closed=${closed}`);
  return closed
    ? { ok: true, defaultParts: modal.buttons }
    : { ok: false, why: 'schedule_cancel_not_verified', defaultParts: modal.buttons };
}

/**
 * v2.7.0：知乎视频「定时发布」真填写（Item 5 弹窗，与 zhihu.article / zhihu.pin 同一套日期/时/分控件逻辑）。
 * 只点弹窗「确认」（把时间应用到表单）—— 绝不点页面上的发布按钮。
 */
export async function fillZhihuVideoSchedule(page, target, { step = STEP } = {}) {
  return fillZhihuSchedule(page, target, {
    step,
    toggleSelector: '.VideoUploadForm-scheduledPublish label',
    checkboxSelector: '.VideoUploadForm-scheduledPublish input[type="checkbox"]',
    modalSelector: '.Modal, .Modal-wrapper, [role="dialog"]',
    modalHeading: '定时发布',
    pickerSelector: '.ScheduledPublishModal-timePicker button, .ScheduledPublishModal-timePicker button.InputButton',
    cancelSelector: '',
    confirmSelector: '',
    confirmText: '确认',
    cancelText: '取消',
  });
}

// ── 小工具 ────────────────────────────────────────────────────────────────

/** 读介绍编辑器（Draft.js）的文本与位置 */
function readEditor(page) {
  return page.evaluate((sel) => {
    const ed = document.querySelector(sel);
    if (!ed) return null;
    const r = ed.getBoundingClientRect();
    return {
      text: (ed.innerText || '').replace(/​/g, ''),
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      count: document.querySelectorAll(sel).length,
    };
  }, EDITOR_SEL);
}

/** 聚焦介绍编辑器（坐标点击，避开选择器歧义） */
async function focusEditor(page) {
  const ed = await page.evaluate((sel) => {
    const els = [...document.querySelectorAll(sel)].filter(
      (e) => e.getBoundingClientRect().width > 50
    );
    if (!els.length) return null;
    const el = els[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 200), y: r.y + r.height / 2 + 8, n: els.length };
  }, EDITOR_SEL);
  if (!ed) throw new Error('未找到介绍编辑器（.public-DraftEditor-content）');
  if (ed.n > 1) log(STEP, `⚠ 页面上有 ${ed.n} 个编辑器，用第一个`);
  await page.mouse.click(ed.x, ed.y, { label: '聚焦介绍编辑器' });
  await humanDelay(400, 900, STEP);
  return ed;
}

/** 点弹窗外空白处收联想面板（Escape 关不掉）。找不到安全空白点就返回 null */
async function clickOutside(page) {
  const pt = await page.evaluate(() => {
    const cands = [{ x: 300, y: 500 }, { x: 24, y: 300 }, { x: 1200, y: 700 }];
    for (const c of cands) {
      if (c.x < 2 || c.y < 2) continue;
      const top = document.elementFromPoint(c.x, c.y);
      if (!top) continue;
      if (/^(BUTTON|A|INPUT|TEXTAREA|SELECT)$/.test(top.tagName)) continue;
      if (top.closest('button,a,input,textarea,select,[role=button]')) continue;
      return { x: c.x, y: c.y, tag: top.tagName };
    }
    return null;
  });
  if (!pt) return null;
  await page.mouse.click(pt.x, pt.y, { label: '点空白收起联想' });
  return pt;
}

/** 联想面板里「精确匹配」的候选话题位置（.topic-name 文案 = '#词' 或 '词'） */
function findTagCandidate(page, kw) {
  return page.evaluate(
    (name) => {
      const items = document.querySelectorAll('.TopicSuggestion-Popover .Menu-item');
      for (const el of items) {
        const nm = el.querySelector('.topic-name');
        if (!nm) continue;
        const t = (nm.textContent || '').trim();
        if (t !== '#' + name && t !== name) continue;
        const r = nm.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.y < 0 || r.y > window.innerHeight) continue;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return null;
    },
    kw
  );
}

if (!globalThis.__OP_NO_AUTORUN) runDriver(async () => {
  // 自动化闸门：平台脚本开头必须调，防止「不小心」给 manual 平台跑自动化
  assertAutoAllowed('zhihu');

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.video && job.assets?.video?.path) args.video = job.assets.video.path;
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (!args.cover && (job.assets?.cover || job.assets?.cover_3x4)) args.cover = job.assets.cover || job.assets.cover_3x4;
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (args.field === undefined && job.fields?.field !== undefined) args.field = job.fields.field || '';
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    if (args.contentDeclaration === undefined && job.fields?.content_declaration !== undefined) args.contentDeclaration = job.fields.content_declaration;
    if (args.original === undefined && job.fields?.original !== undefined) args.original = job.fields.original;
    if (args.commentPolicy === undefined && job.fields?.comment_policy !== undefined) args.commentPolicy = job.fields.comment_policy;
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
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
    platform: args.slot || 'zhihu',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // 交割护栏的硬拦由台账负责（DOM 只当二次信号）
  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'zhihu', source);
  if (pending && !args.allowRepeat) {
    throw new Error(
      `[交割护栏] 这条内容在知乎**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。请先确认平台上那条要不要发；确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) {
    warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);
  }

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const videoFile = abs(requireArg(args, 'video', 'mp4 绝对路径'));
  const coverFile = abs(requireArg(args, 'cover', '横版 16:9 封面 PNG/JPEG 绝对路径'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '正文纯文本文件'));
  const title = args.title ? String(args.title).trim() : '';
  const coverAlt = args.coverAlt ? abs(String(args.coverAlt)) : '';
  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);

  if (!fs.existsSync(videoFile)) throw new Error(`视频文件不存在: ${videoFile}`);
  const minCheck = checkZhihuVideoMinBytes(fs.statSync(videoFile).size);
  if (!minCheck.ok) {
    throw new Error(`[preflight] ${minCheck.error}（文件：${videoFile}）`);
  }
  if (!fs.existsSync(coverFile)) throw new Error(`封面文件不存在: ${coverFile}`);
  if (!fs.existsSync(bodyFile)) throw new Error(`正文文件不存在: ${bodyFile}`);
  if (coverAlt) {
    warn(STEP, '知乎视频封面当前只走一张自定义封面，coverAlt 已忽略（不静默丢弃，明确告知）');
  }

  const bodyRaw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(bodyRaw, { step: STEP });

  // 主体 = 第一个话题行之前的内容；话题行 = **整行只有 #词** 的行
  // ⚠️ 判定必须要求「整行都是 #词」：否则 markdown 小标题（'## 小标题'）会被
  //    误当成话题行，把正文从那儿截断（实测风险，话题行形如 '#英伟达 #Anthropic'）。
  const bodyNorm = (args['raw-content'] ? bodyRaw : toPlainContent(bodyRaw))
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '\n');
  const tagLine =
    bodyNorm
      .split('\n')
      .find((l) => /^\s*(#\S+\s*)+$/.test(l) && /#/.test(l)) || '';
  const main = tagLine ? bodyNorm.slice(0, bodyNorm.indexOf(tagLine)).trim() : bodyNorm;
  const topicTags = (tagLine.match(/#[^\s#]+/g) || []).map((x) => x.slice(1));
  const videoMb = fs.statSync(videoFile).size / (1024 * 1024);
  if (videoMb > 48) {
    warn(
      STEP,
      `视频 ${videoMb.toFixed(1)}MB > 48MB：filechooser 通道可能失败。` +
        `若上传卡住，请先出压缩版（本项目视频线目标 ≤35MB）。`
    );
  }
  log(
    STEP,
    `物料就绪：视频 ${videoMb.toFixed(1)}MB + 封面 ${path.basename(coverFile)} + 介绍 ${bodyNorm.length} 字` +
      `（主体 ${main.length} 字 / 话题 ${topicTags.length} 个）` +
      (title ? ` + 标题「${title}」` : '')
  );

  // ── 2. 空间（另开新页，坑位①）─────────────────────────────────────────
  let spaceName = args.space || `${cfg.spacePrefix()}-zhihu-video`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // ⚠️ 不接管任何已有知乎页：已有页可能是用户正要点的「想法」交割稿（坑位①）
  const page = await task.newPage();
  log(STEP, `另开新页 ${page.label}（不碰已有知乎页）`);

  // ── 3. 创作中心 → 开始创作 → 发视频 ───────────────────────────────────
  await page.goto(CREATOR_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => {
    warn(STEP, `打开创作中心有告警（${e.message}），继续等入口`);
  });

  const url = await page.url();
  if (/signin|login/i.test(url)) {
    throw new Error(`知乎未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑（本脚本绝不自动登录）。`);
  }

  // 坑位⑫：创作中心可能先弹广告/活动弹层（把「开始创作」盖住）→ 先安全清理
  await dismissZhihuPopups(page, { step: STEP });

  const startBtn = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const el = [...document.querySelectorAll('div,button,span,a')].find(
            (x) =>
              (x.textContent || '').trim() === '开始创作' &&
              x.getBoundingClientRect().width > 0 &&
              x.getBoundingClientRect().height > 0
          );
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null),
    { timeout: 25000, interval: 500, step: STEP }
  ).catch(() => null);
  if (!startBtn) {
    throw new Error(
      `未找到「开始创作」入口（页面改版？或未登录）。当前 URL: ${await page.url()}\n` +
        `请在 ego lite 窗口里确认知乎已登录，再重跑。`
    );
  }
  await page.mouse.click(startBtn.x, startBtn.y, { label: '打开开始创作菜单' });
  await sleep(2000);

  const videoBtn = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const el = [...document.querySelectorAll('a,button,div,span,li,p')].find((x) => {
            const t = (x.textContent || '').trim();
            const r = x.getBoundingClientRect();
            return (
              (t === '发视频' || (t.length < 12 && t.includes('发视频') && !t.includes('写'))) &&
              r.width > 0 &&
              r.height > 0
            );
          });
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null),
    { timeout: 15000, interval: 400, step: STEP }
  ).catch(() => null);
  if (!videoBtn) {
    throw new Error('未找到「发视频」入口（创作中心菜单改版？）');
  }

  // 「发视频」通常**另开标签页**：先等 popup 事件，再退回扫任务空间的标签页
  // ⚠️ 不要死等 popup 超时（20s 白等）：popup 与「标签页已开」谁先到算谁。
  const popupPromise = page.waitForEvent('popup', { timeout: 15000 }).catch(() => null);
  await page.mouse.click(videoBtn.x, videoBtn.y, { label: '点击发视频' });
  let videoPage = await Promise.race([popupPromise, sleep(5000).then(() => null)]);
  if (videoPage && typeof videoPage.url !== 'function') videoPage = null;

  // popup 没抓到 → 扫任务空间的标签页（新标签页可能开得慢，最多等 10 秒）
  if (!videoPage) {
    for (let i = 0; i < 10; i++) {
      const tabs = await task.tabs();
      const hit = tabs.find((t) => t.url && /zhihu\.com\/upload-video/.test(t.url));
      if (hit) {
        videoPage = hit.page;
        break;
      }
      await sleep(1000);
    }
  }
  if (!videoPage) {
    warn(STEP, '没抓到 upload-video 标签页，当前页直接 goto /upload-video');
    await page.goto(VIDEO_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch(() => {});
    videoPage = page;
  } else if (videoPage !== page) {
    // 新标签页可能还没被任务空间纳管，纳管一下（失败不阻断）
    try {
      const managed = await task.pages();
      if (!managed.includes(videoPage)) await task.adopt(videoPage);
    } catch (_) {
      /* 纳管失败不阻断 */
    }
  }

  const vurl = await videoPage.url();
  if (/signin|login/i.test(vurl)) {
    throw new Error(`知乎未登录：${vurl}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }

  // ── 坑位⑫ 广告弹层劫持恢复（2026-12-30 001-birthday-V2 实证）──────────────
  // 「发视频」新开的 popup 可能被广告跳到 /topic/<id>/hot?…bidId=…&planId=…。
  // 恢复：关掉被劫持的 popup 页（若有）→ 回主页直接 goto /upload-video（仍被跳转
  // 再重试一次）→ 关弹层 → 复核确在 /upload-video 才继续填单。
  if (!isZhihuUploadVideoUrl(vurl)) {
    warn(STEP, `当前页不是 upload-video（${vurl}），疑似广告弹层劫持 → 直接导航 /upload-video 恢复`);
    if (videoPage !== page) {
      await Promise.resolve(videoPage.close?.()).catch(() => {});
      videoPage = page;
    }
    let landed = '';
    for (let i = 0; i < 2 && !isZhihuUploadVideoUrl(landed); i++) {
      await videoPage.goto(VIDEO_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => {
        warn(STEP, `goto /upload-video 有告警（${e.message}），继续`);
      });
      await dismissZhihuPopups(videoPage, { step: STEP });
      landed = String(await videoPage.url());
      if (!isZhihuUploadVideoUrl(landed)) {
        warn(STEP, `第 ${i + 1} 次 goto 后仍不在 upload-video（${landed}），再试`);
      }
    }
    if (!isZhihuUploadVideoUrl(landed)) {
      throw new Error(
        `无法落到知乎视频投稿页 /upload-video（当前 ${landed}）。\n` +
          `可能被平台广告持续跳转或未登录 —— 请在 ego lite 窗口人工确认后重跑（本脚本绝不自动登录）。`
      );
    }
  }
  const vurlFinal = String(await videoPage.url());
  if (/signin|login/i.test(vurlFinal)) {
    throw new Error(`知乎未登录：${vurlFinal}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }
  log(STEP, `知乎视频投稿页已开：${vurlFinal}`);

  // ── 4. 上传视频（R17：setInputFiles 优先，失败回退原生 filechooser）─────────
  const upRes = await uploadZhihuVideo(videoPage, videoFile, { step: STEP });
  log(STEP, `视频已提交（${upRes.via}，${videoMb.toFixed(1)}MB），等待表单展开（含 0-6s Toast 早退）…`);

  // ── 5. 等投稿表单展开（含 0-6s Notification Toast 早退）──────────────────
  const formRes = await waitFormOrToast(videoPage, { toastWindowMs: 6000, timeoutMs: 120000, intervalMs: 500, step: STEP });
  if (!formRes.ok) {
    if (formRes.reason === 'toast_rejected') {
      throw new Error(`知乎视频被平台前置校验拒绝（Toast）：${formRes.toast}`);
    }
    throw new Error(
      '投稿表单没有展开（标题框未出现）——视频可能还在转码或上传失败。\n' +
        '  请人工看一眼页面；确认视频已在页上再重跑。'
    );
  }
  log(STEP, '投稿表单已展开 ✓');
  // 视频已经进了平台（编辑器里有内容、平台可能已存草稿）：之后出错也不能当「什么都没发生」
  markSideEffect('draft');

  // ── 6. 交割护栏（DOM 二次信号）+ 旧草稿清理（坑位②）──────────────────
  // 台账已判过「有没有待人点的交割稿」，这里 DOM 里再有文字只可能是草稿恢复/上次残留
  const dirty = await videoPage
    .evaluate(() =>
      [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .map((e) => ((e.value || e.textContent || '')).trim())
        .filter((s) => s.length > 10)
        .map((s) => s.slice(0, 30))
    )
    .catch(() => []);
  if (dirty.length && !force) {
    warn(
      STEP,
      `投稿页有残留文字 ${JSON.stringify(dirty)}（台账未记交割 → 判为草稿恢复/上次失败的残留，下面会清空重填）`
    );
  }

  // 标题：先清空再填（草稿恢复竞态，publish-kit 填两次复核）
  const titleInfo = await videoPage.evaluate(() => {
    const tas = [...document.querySelectorAll('textarea[placeholder="标题"]')];
    if (!tas.length) return null;
    const el = tas[0];
    const r = el.getBoundingClientRect();
    return { n: tas.length, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!titleInfo) throw new Error('未找到「标题」输入框（页面改版？）');
  const setTitle = async (text) => {
    if (titleInfo.n === 1) {
      await videoPage.fill('loc=css:textarea[placeholder="标题"]', '');
      await videoPage.fill('loc=css:textarea[placeholder="标题"]', text);
      return;
    }
    // 选择器会歧义 → 坐标点击 + 键盘输入
    await videoPage.mouse.click(titleInfo.x, titleInfo.y, { label: '聚焦知乎标题框' });
    await videoPage.keyboard.press('Control+A');
    await videoPage.keyboard.press('Delete');
    await videoPage.keyboard.insertText(text);
  };
  if (title) {
    await setTitle(title);
    await humanDelay(600, 1200, STEP);
    let v = await videoPage.evaluate(() => {
      const t = document.querySelector('textarea[placeholder="标题"]');
      return t ? t.value : '';
    });
    if (v !== title) {
      // 二次回填（命中草稿恢复竞态）
      await setTitle(title);
      await humanDelay(500, 1000, STEP);
      v = await videoPage.evaluate(() => {
        const t = document.querySelector('textarea[placeholder="标题"]');
        return t ? t.value : '';
      });
    }
    if (v !== title) {
      throw new Error(`标题回读不一致（读回 ${JSON.stringify(v)}，期望 ${JSON.stringify(title)}）`);
    }
    log(STEP, `标题已填「${v}」✓`);
  } else {
    log(STEP, '未传 title → 标题框留空（由人工补）');
  }

  // ── 7. 填介绍正文（Draft.js contenteditable，坑位③④）──────────────────
  // 编辑器唯一性检查：fillEditor 用选择器点，多个同名会歧义
  const edCount = await videoPage.evaluate((sel) => document.querySelectorAll(sel).length, EDITOR_SEL);
  if (edCount === 0) throw new Error('未找到介绍编辑器（.public-DraftEditor-content）');
  if (edCount > 1) {
    throw new Error(
      `页面上有 ${edCount} 个 .public-DraftEditor-content，选择器会歧义 —— 页面改版了，请人工核对。`
    );
  }

  // 主体不含 '#'（话题单独处理）→ 用 fillEditor 填：先 fill（Draft.js 不吃），
  // 再兜底键盘输入。**不逐字 type 带 '#' 的正文**（会被联想面板顶替）。
  const mainLen = await fillEditor(videoPage, EDITOR_SEL, main, {
    step: STEP,
    minLen: Math.max(1, Math.floor(main.length * 0.8)),
  });
  log(STEP, `介绍主体已填 ${mainLen} 字（不含话题行）`);

  // ── 8. 逐个话题：联想面板里点精确匹配项（坑位⑤⑥）─────────────────────
  let linked = 0;
  const plainTags = [];
  const fixedTags = [];
  for (const kw of topicTags) {
    const before = await readEditor(videoPage);
    const beforeLen = before ? before.text.length : 0;
    // 确认光标还在编辑器里（fillEditor 的兜底路径会留在编辑器，但兜一次底）
    await focusEditor(videoPage);
    await videoPage.keyboard.press('Control+End');
    await humanDelay(150, 400, STEP);
    // 单独输入这个 tag（联想面板靠按键触发）；命中精确候选就点它
    await videoPage.keyboard.type(' #' + kw);
    const hit = await waitFor(
      async () => {
        const p = await findTagCandidate(videoPage, kw).catch(() => null);
        return p || null;
      },
      { timeout: 5000, interval: 400, step: STEP }
    ).catch(() => null);
    if (hit) {
      await videoPage.mouse.click(hit.x, hit.y, { label: `选中话题 #${kw}` });
      await humanDelay(800, 1500, STEP);
      linked++;
      continue;
    }
    // 没有精确话题 → 收面板保留纯文本，并核对正文没被平台顶替
    await clickOutside(videoPage);
    await humanDelay(400, 900, STEP);
    await focusEditor(videoPage);
    await videoPage.keyboard.press('Control+End');
    await humanDelay(150, 400, STEP);
    const after = await readEditor(videoPage);
    const afterText = after ? after.text : '';
    if (afterText.includes('#' + kw)) {
      plainTags.push(kw);
      continue;
    }
    // ⚠️ 正文被平台顶替成了别的词（每敲一个「#」都会触发联想面板顶替）→
    //    回删刚输入的那一段（此时没有落地的话题链接，删除安全），再补纯文本
    const junk = afterText.length - beforeLen;
    if (junk > 0 && junk <= 60) {
      await videoPage.keyboard.press('Control+End');
      for (let i = 0; i < junk; i++) await videoPage.keyboard.press('Shift+ArrowLeft');
      await videoPage.keyboard.insertText(' #' + kw);
      await humanDelay(400, 900, STEP);
      const fixed = await readEditor(videoPage);
      if (fixed && fixed.text.includes('#' + kw)) {
        fixedTags.push(kw);
        log(STEP, `话题「#${kw}」被平台顶替 → 已回删并补成纯文本`);
      } else {
        plainTags.push(kw);
        warn(STEP, `话题「#${kw}」顶替后未能自动修正，请人工核对正文尾部`);
      }
    } else {
      plainTags.push(kw);
      warn(STEP, `话题「#${kw}」被平台顶替且无法定位回删长度（Δ=${junk}），请人工核对正文尾部`);
    }
  }
  log(
    STEP,
    `话题处理完成：点选 ${linked} 个 / 保留纯文本 ${plainTags.length} 个` +
      (plainTags.length ? `（${plainTags.join('/')}）` : '') +
      (fixedTags.length ? ` / 顶替后修正 ${fixedTags.length} 个` : '')
  );

  // 回读校验：主体必须原样还在（少了 = 正文被吞/被改写）
  const finalEd = await readEditor(videoPage);
  const norm = (s) => (s || '').replace(/​/g, '').replace(/\s+/g, '');
  if (!finalEd || !norm(finalEd.text).includes(norm(main))) {
    throw new Error(
      '介绍正文回读不一致：编辑器内容里找不到我们给的正文（可能被平台改写或截断）。\n' +
        `  期望尾部: ${JSON.stringify(norm(main).slice(-80))}\n` +
        `  实际尾部: ${JSON.stringify(norm(finalEd ? finalEd.text : '').slice(-80))}`
    );
  }
  log(STEP, '介绍正文回读校验 ✓（主体未被平台改写）');
  await shot(videoPage, `zhihu-video-${Date.now()}-body`);

  // ── 9. 视频标记（6 枚举全支持，保留 ai_generated 向后兼容，坑位⑦⑧）──────────
  const explicitDecl = args.contentDeclaration !== undefined ? String(args.contentDeclaration).trim().toLowerCase() : '';
  const wantDeclare =
    explicitDecl
      ? explicitDecl
      : args.aiGenerated !== undefined
        ? (args.aiGenerated ? 'ai' : '')
        : args.noDeclare
          ? ''
          : (cfg.declareAi() ? 'ai' : '');
  let declResult = null;
  if (!wantDeclare) {
    log(STEP, '未指定视频标记且 declare_ai=false/noDeclare，跳过视频标记');
    fieldsReport.skippedUnset('content_declaration', 'unset');
  } else {
    declResult = await setZhihuVideoDeclaration(videoPage, wantDeclare, { step: STEP });
    if (declResult.ok) {
      log(STEP, `视频标记：${declResult.label}（${declResult.already ? '已有' : '回读验证 ✓'}）`);
      if (explicitDecl) {
        fieldsReport.applied('content_declaration', job?.field_sources?.content_declaration || 'args', wantDeclare, wantDeclare, declResult.label);
      }
    } else {
      const diagStr = declResult.diag ? JSON.stringify(declResult.diag) : JSON.stringify({ actual: declResult.actual || '' });
      warn(STEP, `视频标记未完成（${declResult.why || 'unknown'}）diag=${diagStr} —— 发布前请人工核对`);
      if (explicitDecl) {
        fieldsReport.unverified(
          'content_declaration',
          job?.field_sources?.content_declaration || 'args',
          wantDeclare,
          `${declResult.why || 'unverified'} | diag=${diagStr}`
        );
      }
    }
  }

  // ── 9.5 原创视频 / 评论权限 / 定时发布只读校验（R17，严格 skip-unset）──────
  if (args.original === undefined) {
    fieldsReport.skippedUnset('original', 'unset');
  } else {
    const origRes = await setZhihuVideoOriginal(videoPage, Boolean(args.original), { step: STEP });
    if (origRes.ok) {
      fieldsReport.applied('original', job?.field_sources?.original || 'args', Boolean(args.original), origRes.checked);
    } else {
      warn(STEP, `原创视频设置未确认（${origRes.why}）—— 请人工核对`);
      fieldsReport.unverified('original', job?.field_sources?.original || 'args', Boolean(args.original), origRes.why);
    }
  }

  const wantCommentPolicy = args.commentPolicy !== undefined ? String(args.commentPolicy).trim().toLowerCase() : '';
  if (!wantCommentPolicy) {
    fieldsReport.skippedUnset('comment_policy', 'unset');
  } else {
    const cpRes = await setZhihuVideoCommentPolicy(videoPage, wantCommentPolicy, { step: STEP });
    if (cpRes.ok) {
      fieldsReport.applied('comment_policy', job?.field_sources?.comment_policy || 'args', wantCommentPolicy, cpRes.label);
    } else {
      warn(STEP, `评论权限设置未确认（${cpRes.why}）—— 请人工核对`);
      fieldsReport.unverified('comment_policy', job?.field_sources?.comment_policy || 'args', wantCommentPolicy, cpRes.why);
    }
  }

  // v2.7.0：具体时刻 → 真填写（Item 5 弹窗设日期时间 → 弹窗「确认」只应用到表单 → 回读 → 留在定时态）；
  // true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（verified_readonly，不再算 applied）
  {
    const rawSched = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
    const schedParsed = parseScheduleAt(rawSched);
    const schedSrc = job?.field_sources?.schedule_at || 'args';
    if (schedParsed.kind === 'unset') {
      fieldsReport.skippedUnset('schedule_at', 'unset');
    } else if (!schedParsed.ok) {
      warn(STEP, `定时发布格式非法（${schedParsed.code}）→ 不写定时`);
      fieldsReport.failed('schedule_at', schedSrc, String(rawSched), 'failed', schedParsed.code);
    } else if (schedParsed.kind === 'verify') {
      const sv = await verifyZhihuVideoSchedule(videoPage, { step: STEP });
      if (sv.ok) {
        fieldsReport.verifiedReadonly('schedule_at', schedSrc, String(rawSched), sv.defaultParts || []);
      } else {
        warn(STEP, `定时发布弹窗只读校验未通过（${sv.why}），未点确认`);
        fieldsReport.unverified('schedule_at', schedSrc, String(rawSched), sv.why);
      }
    } else {
      const fv = await fillZhihuVideoSchedule(videoPage, shanghaiParts(schedParsed.ms));
      if (fv.ok) {
        log(STEP, `定时发布已填入并回读：${fv.readback}（停在表单，交人工点发布）`);
        fieldsReport.applied('schedule_at', schedSrc, String(rawSched), fv.readback);
      } else {
        warn(STEP, `定时发布填写失败（${fv.reason}）→ 交人工，不降级为立即发布`);
        fieldsReport.failed('schedule_at', schedSrc, String(rawSched), fv.reason || 'failed', fv.reason || 'schedule_fill_failed');
      }
    }
  }

  // ── 10. 所属领域（必须在封面之前，坑位⑨）──────────────────────────────
  // R11 选择性执行收敛（R10 code-audit F-5）：显式值才动，config 兜底默认关闭。
  let field = args.field ? String(args.field).trim() : '';
  if (!field) {
    const cfgField = cfg.hint('zhihu', 'field_hint');
    if (cfgField) {
      if (cfg.legacyFallbackEnabled()) field = String(cfgField).trim();
      else cfg.warnFallbackDisabled('zhihu', 'field_hint', cfgField, '知乎视频所属领域');
    }
  }
  let fieldOk = false;
  if (!field) {
    cfg.warnSkipped('zhihu', 'field_hint', '知乎所属领域');
    fieldsReport.skippedUnset('field', 'unset');
  } else {
    try {
      const dd = await videoPage.evaluate(() => {
        const items = [...document.querySelectorAll('.VideoUploadForm-item')];
        const el = items.find((d) => /所属领域/.test(d.textContent || ''));
        const box = el && el.querySelector('.VideoUploadForm-selectContainer');
        if (!box) return null;
        box.scrollIntoView({ block: 'center' });
        const r = box.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!dd) throw new Error('「所属领域」下拉未找到');
      await videoPage.mouse.click(dd.x, dd.y, { label: '打所属领域下拉' });
      await sleep(2000);
      await videoPage.evaluate((name) => {
        for (const el of document.querySelectorAll('*')) {
          if ((el.textContent || '').trim() === name && el.children.length === 0) {
            el.scrollIntoView({ block: 'center' });
            return;
          }
        }
      }, field);
      await sleep(800);
      const opt = await videoPage.evaluate((name) => {
        for (const el of document.querySelectorAll('*')) {
          if ((el.textContent || '').trim() === name && el.children.length === 0) {
            const r = el.getBoundingClientRect();
            if (r.width > 10) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          }
        }
        return null;
      }, field);
      if (!opt) throw new Error(`领域选项「${field}」未找到`);
      await videoPage.mouse.click(opt.x, opt.y, { label: `选所属领域 ${field}` });
      await sleep(1500);
      fieldOk = await videoPage.evaluate((name) => {
        const items = [...document.querySelectorAll('.VideoUploadForm-item')];
        const el = items.find((d) => /所属领域/.test(d.textContent || ''));
        return !!(el && (el.textContent || '').includes(name));
      }, field);
      log(
        STEP,
        `所属领域：${field}` + (fieldOk ? '（回读验证 ✓）' : '（回读未确认，发布前请人工核对）')
      );
      if (fieldOk) fieldsReport.applied('field', job?.field_sources?.field || 'args', field, field);
      else fieldsReport.unverified('field', job?.field_sources?.field || 'args', field, 'readback_mismatch');
    } catch (e) {
      warn(STEP, `所属领域未设置（${e.message}）；该字段非必填，可人工补选，不阻断`);
      fieldsReport.failed('field', job?.field_sources?.field || 'args', field, 'error', e.message);
    }
  }

  // ── 11. 自定义封面（横版 16:9，坑位⑩）────────────────────────────────
  const modalVis = () =>
    videoPage.evaluate(() =>
      [...document.querySelectorAll('[class*="Modal"], [class*="modal"]')].some(
        (e) => e.offsetParent && e.getBoundingClientRect().width > 350
      )
    );

  if (!(await modalVis())) {
    // [2026-12-17 EP001 实测适配] 旧入口 .VideoUploadForm-imageEditButton 已变 0x0 隐藏元素，
    // 新版可见入口是文本按钮「选封面」。可见文本按钮优先（面积最小者=叶子），旧类名兜底（要求可见）。
    const b = await videoPage.evaluate(() => {
      const cands = [];
      for (const el of document.querySelectorAll('div,button,span,a')) {
        const txt = (el.textContent || '').trim();
        if (!/^(选封面|选择视频封面|更改视频封面|修改封面|更换封面)$/.test(txt)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) continue;
        cands.push({ el, x: r.x + r.width / 2, y: r.y + r.height / 2, area: r.width * r.height });
      }
      cands.sort((p, q) => p.area - q.area);
      if (cands[0]) {
        cands[0].el.scrollIntoView({ block: 'center' });
        const r2 = cands[0].el.getBoundingClientRect();
        return { x: Math.round(r2.x + r2.width / 2), y: Math.round(r2.y + r2.height / 2), t: '选封面(文本入口)' };
      }
      const el = document.querySelector('.VideoUploadForm-imageEditButton');
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      if (r.width < 5) return null;
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), t: 'imageEditButton' };
    });
    if (!b) throw new Error('封面入口未找到（「选封面」等可见按钮都没有）——页面改版，需人工');
    await sleep(800);
    await videoPage.mouse.click(b.x, b.y, { label: '打开封面设置' });
    let opened = false;
    for (let i = 0; i < 5 && !opened; i++) {
      await sleep(2000);
      opened = await modalVis();
    }
    if (!opened) {
      throw new Error(`封面弹窗未打开（入口=${b.t}，坐标 ${JSON.stringify(b)}）——检查页面浮层/视口`);
    }
  }

  // 切「本地上传」tab（全文档文本匹配，取可见宽度最大者）
  const tabPos = await videoPage.evaluate(() => {
    const els = [...document.querySelectorAll('div,span,li')].filter(
      (x) => x.offsetParent && (x.textContent || '').trim() === '本地上传'
    );
    if (!els.length) return null;
    const el = els.map((e) => ({ e, r: e.getBoundingClientRect() })).sort((a, b) => b.r.width - a.r.width)[0];
    return { x: Math.round(el.r.x + el.r.width / 2), y: Math.round(el.r.y + el.r.height / 2) };
  });
  if (tabPos) {
    await videoPage.mouse.click(tabPos.x, tabPos.y, { label: '切到本地上传' });
    await sleep(2200);
  } else {
    warn(STEP, '未找到「本地上传」tab（可能已在该 tab 上），继续尝试上传区');
  }

  // 定位上传区 → filechooser 拦截
  const zone = await videoPage.evaluate(() => {
    const el = [...document.querySelectorAll('div')]
      .filter(
        (x) =>
          x.offsetParent &&
          /点击上传|拖入此区域/.test(x.textContent || '') &&
          x.children.length <= 8
      )
      .pop();
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  });
  if (!zone) {
    throw new Error('本地上传区未找到（「点击上传/拖入此区域」缺失）——弹窗结构改版，需人工');
  }
  // 记录上传前封面图快照，避免把默认视频帧误判或漏判
  const beforeCoverProbe = await readZhihuVideoCoverProbe(videoPage);
  const beforeSrcs = [
    ...(beforeCoverProbe.imgs || []).map((x) => x.src),
    ...(beforeCoverProbe.bgs || []).map((x) => x.src),
  ].filter(Boolean);

  const coverChooserPromise = videoPage.waitForFileChooser({ timeout: 15000 });
  coverChooserPromise.catch(() => {});
  await videoPage.mouse.click(zone.x, zone.y, { label: '选择本地封面' });
  const coverChooser = await coverChooserPromise;
  await coverChooser.setFiles([slash(coverFile)]);
  log(STEP, `封面已提交（filechooser 路径）: ${path.basename(coverFile)}`);

  // 等弹窗里本地图预览加载完毕且「确认选择」按钮可点 → 滚动入视口后点击并核验弹窗关闭/缩略图更新
  const confRes = await confirmZhihuVideoCoverModal(videoPage, { step: STEP, beforeSrcs });
  if (!confRes.ok) {
    if (confRes.why === 'cover_ratio_unsupported_by_modal') {
      throw new Error(`${confRes.why}：${confRes.hint}`);
    }
    throw new Error(`上传后未完成「确认选择」或弹窗未关闭（${confRes.why || 'unknown'}）—— 图片可能未受理，需人工检查弹窗`);
  }
  await sleep(2500);

  // 封面生效终判：zhimg CDN（含 picx/pica/pic1..N.zhimg.com）或新出现的 blob/CDN 预览
  const coverReadback = await verifyZhihuVideoCoverReadback(videoPage, { beforeSrcs, attempts: 6, intervalMs: 2000, step: STEP });
  if (!coverReadback.ok) {
    throw new Error('封面未生效（无 zhimg CDN/blob 预览）——请人工在页面里换封面');
  }
  log(STEP, `封面已生效 ✓（${coverReadback.why}）`);
  await shot(videoPage, `zhihu-video-${Date.now()}-cover`);

  // ── 12. 契约：停在「发布」前 ──────────────────────────────────────────
  const pub = await videoPage.evaluate(() => {
    const el = [...document.querySelectorAll('button,a')].find(
      (b) => /^(发布视频|发布)$/.test((b.textContent || '').trim()) && b.getBoundingClientRect().width > 0
    );
    return el ? { text: (el.textContent || '').trim(), w: Math.round(el.getBoundingClientRect().width) } : null;
  });
  const shotPath = await shot(videoPage, `zhihu-video-${Date.now()}-ready`);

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
      slot: args.slot || 'zhihu-video',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log('════════════════════════════════════════');
  log(STEP, `「${pub ? pub.text : '发布'}」按钮：${pub ? `存在（未点击，w=${pub.w}）` : '未找到'}`);

  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['title', 'body_file', 'video', 'cover', 'content_declaration', 'ai_generated', 'original', 'comment_policy', 'schedule_at', 'field'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      if (args.title) fieldsReport.applied('title', job?.field_sources?.title || 'args', args.title, args.title);
      else fieldsReport.skippedUnset('title', 'unset');
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', main.length, main.length);
      fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile));
      fieldsReport.applied('cover', 'job', path.basename(coverFile), path.basename(coverFile));
      if (wantDeclare === 'ai') {
        if (declResult?.ok) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', true, true);
        else fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'job', true, declResult?.why || 'unverified');
      } else if (job?.fields?.ai_generated === false) {
        fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', false, false);
      } else {
        fieldsReport.skippedUnset('ai_generated', 'unset');
      }
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(videoPage, {
      platform: 'zhihu-video',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: bodyNorm,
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
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。');
    }
  }
  // **不调用 task.finish()** —— finish 会关掉页面，用户就点不到了。
}, { step: STEP });

