// platforms/douyin-video.mjs — 抖音视频发布填单（ego lite 版）
//
// 用途：把 mp4 + 双封面（竖 3:4 / 横 4:3）+ 简介/话题填进抖音创作者后台的
//   **「发布视频」**表单，**停在「发布」按钮前**，由用户人工点。
//
// 运行（必须经 ego-run.ps1 —— ego 运行时不透传 argv，参数只能走 __OP_ARGS__）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/douyin-video.mjs `
//         -ScriptArgs @{ video='C:/abs/clip.mp4'; cover='C:/abs/cover-3x4.png';
//                        coverAlt='C:/abs/cover-4x3.png'; bodyFile='C:/abs/dy-body-sph.txt';
//                        title='标题'; source='content';
//                        contentKey='2026-10-21_AI热点速递卡片#video';
//                        delivery='2026-10-21_AI热点速递卡片#video' }
//
// 参数：
//   video      mp4 绝对路径（**必填**）
//   cover      竖封面 3:4 PNG 绝对路径（可选）
//   coverAlt   横封面 4:3 PNG 绝对路径（可选；抖音是双封面，两张都给最稳）
//   bodyFile   简介纯文本文件（末尾一行的 #话题 会被单独处理）
//   title      可选。抖音**有**「作品标题」输入框（限 20 字）。不传就用正文首行当标题，
//              首行会从正文里去掉（正文开头不留空行）
//   album      合集名；不传则读 config 的 platforms.douyin.album，
//              两处都没有 = 跳过合集 + 告警（**绝不猜**）
//   spaceId    接管上次的 ego lite 空间（数字）
//   space      空间名（默认 <prefix>-douyin-video）
//   allowRepeat  允许重复填单（台账已记 manual-handoff/published 时才需要）
//   force        跳过「交割护栏」
//   noDeclare    本次不勾「内容由AI生成」
//   handoff      填单后是否把浏览器交回用户（默认 true）
//
// 契约：
//   ① 只做填单，**绝不点击「发布」**。终点 = 发布按钮之前。
//   ② **绝不自动登录 / 过验证码 / 2FA**：登录态失效就抛错停下，
//      由用户自己在 ego lite 窗口里登录后重跑。
//   ③ 绝不覆盖 User-Agent、绝不注入 JS 改指纹、绝不清 profile 级 cookie。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 平台硬限制（平台规则，不是本工具的可调默认值）────────────────────────
//   标题框「添加作品标题」实测上限 **20 字**（平台建议 10-30，20 最佳）
//   简介 ≤900 字（图文线口径，2026-10-06 由 1000 降档）；**视频简介实测 1000 顶格截断**
//   → 视频线按 1000 告警、900 提醒（与 lib/plan.mjs 的 bodyMax=1000 / bodyWarn=900 对齐）
//   话题 1-5 个；封面 3:4 竖 + 4:3 横（双封面）
//   这些数字来自平台侧限制，**本脚本只做告警不做截断** —— 上游物料要按这个口径生成。
//
// ── 坑位（从 publish-kit 实测移植；playwright 版 platforms/douyin.cjs 为事实来源）────
//   ① 默认落在「发布视频」tab；但页面上那个**黑色「上传视频」按钮不是 tab** ——
//      用 /^上传视频$/ 去切 tab 会**直接触发文件选择器**，和后面的 filechooser 打架。
//      本脚本只认文案**精确等于「发布视频」**、且不是 BUTTON 的元素；找不到 = 已在视频模式。
//   ② 页面上同名元素很多（上传入口 / 封面槽 / 声明选项 / 「发布」按钮…）：
//      一律按 **getBoundingClientRect() 面积取最小** 或**取叶子节点**来定位 ——
//      点到外层容器会点空（微博的 5 个 textContent==='图片' 是同一个教训）。
//   ③ 视频 file input 单文件隐藏、accept 含 video；**走「点上传区 + filechooser」**，
//      不直塞隐藏 input（直塞不触发 UI 上传逻辑，文件不落表单）。
//   ④ 上传后要等**转码完成**（几十秒~几分钟）：条件等待（进度文案消失 +
//      封面区/视频预览出现），**不盲等**；超时要报清楚「最后状态是什么」。
//   ⑤ 「发文助手」浮窗（转码完成后弹出）会**拦截编辑器点击** —— 先整体隐藏
//      [class*="creator-help"]。
//   ⑥ 标题框：⚠️ **视频页与图文页的 placeholder 不同**（2026-10-22 实测）——
//      图文页是「添加作品标题」，**视频页是「填写作品标题，为作品获得更多流量」**。
//      写死任一个都会在另一种页面上找不到标题框 → 用 `input[placeholder*="作品标题"]` 通配。
//      上限 20 字。
//   ⑦ 话题也必须从联想面板选：.tag-hash-view-name 精确名匹配；
//      无精确匹配时取大小写不敏感变体中**浏览量最高**者（低浏览量多半是选错字眼）；
//      仍无匹配则保留纯文本，**不按 Backspace 回删**（会破坏已落地的话题）。
//      点选后焦点可能落在话题 chip 上 → 每轮前**重钉光标到文末**。
//   ⑧ 双封面：槽位**按文本**定位（coverControl 的顺序是 [横封面4:3, 竖封面3:4]，
//      按下标取会把竖图传进横编辑器）→ 传图必须点编辑器内**黑色「上传封面」按钮**走
//      filechooser（编辑器处于 AI 封面模式，直塞 input 只会把图送进「生成参考图」
//      列表、封面画布不变）→ 点「完成」→ 引导弹窗「设置横封面获更多流量」点「暂不设置」。
//      ⚠️ **模式判据（2026-10-22 content 实测订正 —— publish-kit 的旧判据在这条通道上恒失败）**：
//        · 编辑器**没有** `.dy-creator-content-modal` class（Playwright 版查得到，ego 查不到）
//        · 编辑器**标题恒为「设置封面」**；「设置竖封面 / 设置横封面」是**步骤条上的 tab**
//        · 当前模式 = 步骤条里 class 含 **`step-active`** 的那一个
//          （`<div class="step-… step-active-…">设置竖封面</div>`）
//        · 页面上另有一个 BUTTON 文本也是「设置横封面」，但它带 `data-popupid` ——
//          那是**提示气泡触发器**，不是 tab，别认错
//        → 做法：读 step-active 判定当前模式，不对就点目标 tab，再复核。
//   ⑨ 封面判据：**上传前**先取槽位 img.src 作基线，事后比对 src 是否变化
//      （2026-10-08 加固：曾静默回落默认帧）；src 未变化**只告警不 FATAL**
//      （重跑场景 src 本来就不变），指向截图让人目检。
//   ⑩ 合集区常在视口外 → 点击前必须 scrollIntoView，否则坐标点击落空、下拉未开；
//      合集选中后显示在输入框形态、**不在** .semi-select-selection-text 里，
//      校验要读全页文本。
//   ⑪ 自主声明弹窗选完单选**还要点「确定」** —— 不点的话弹窗一直遮着页面
//      （描述/话题/发布按钮全都点不到）。
//   ⑫ 收尾护栏：读「自主声明」「合集」两个读数，异常立刻大声告警
//      （publish-kit 2026-10-03 闸门：当日漏跑 collect 一直到发布时才发现）。
//   ⑬ 遗留抖音表单页有**草稿恢复**机制（reload 后旧文案复活混入新填单）
//      → 关掉所有匹配域名的旧页、开新页。
//   ⑭ 抖音**独占**跑（lib/platforms.mjs 里 douyin.exclusive = true）：
//      与其他平台并发时表单内容会掉（图文线实测 6 张只剩 1 张）。
//   ⑮ >48MB 的视频：publish-kit 侧要切 CDP 原生直传（DOM.setFileInputFiles），
//      ego lite 的 chooser.setFiles **未实测过大文件** —— 超了就告警，
//      上传卡住时让人工处理，别在已填的页面上瞎重试。
//
// ── 与 Playwright 版的移植差异 ────────────────────────────────────────────
//   p.$('input[...]')            → page.evaluate 找元素 / page.fill('loc=css:…')
//   el.inputValue()              → page.evaluate(() => el.value)
//   p.locator(sel).click()       → page.click('loc=css:…') 或按坐标 page.mouse.click
//   p.waitForEvent('filechooser')→ page.waitForFileChooser()
//   chooser.setFiles(paths)      → chooser.setFiles([...])（**路径用正斜杠**）
//   p.url() / p.title()          → **必须 await**（ego lite 里是异步的）
//   p.waitForTimeout(30000)      → waitFor(fn, {timeout, interval, step}) 条件等待
//   slots.nth(i).screenshot()    → 无元素级截图，改整页截图 + 指向人工目检
//   ctx.pages() / ctx.newPage()  → task.tabs() / task.newPage()
//   process.exit(0)              → 脚本自然结束（**不调 task.finish()**，否则页面被关）

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, openSpaceAuto, getPage, closeStalePages, fillGuard, materialGuard, abs, slash, pickFileWithRetry, result, runDriver, markSideEffect, createSlotFinisher, decideHandoffGuard } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { risk } from '../lib/slot-report.mjs';
import { clickVerified } from '../lib/click.mjs';
import { setDouyinLocationSelect, setDouyinVisibilityRadio } from '../lib/form-controls.mjs';
import { verifyDouyinSchedule } from '../lib/form-controls.mjs';
import { classifyScheduleSpec, fillDouyinSchedule, SCHEDULE_MODE } from '../lib/douyin-schedule.mjs';
import { selectTopics, resolveVideoTopics, recordTopicReadback } from '../lib/douyin-topics.mjs';
import { selectAlbum, assertAlbum } from '../lib/douyin-album.mjs';

const STEP = 'douyin-video';

const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload';

// 平台侧限制（只告警不截断）
const TITLE_MIN = 10;
const TITLE_MAX = 30; // R10 实测：视频线「作品描述 0/30」（R1 旧口径 20 是图文线；warn-only，不硬拦）
const BODY_MAX = 1000; // 视频简介实测 1000 顶格截断
const BODY_WARN = 900; // 图文线口径，视频线同样建议 ≤900
const TOPIC_MAX = 5;

// 转码可能几分钟（短视频通常 30~60s）
const TRANSCODE_TIMEOUT = 300000; // 5 分钟
// publish-kit 侧的 CDP 直传阈值；ego lite 的 chooser.setFiles 未实测过大文件
const BIG_FILE_MB = 48;

/**
 * 在浏览器内定位抖音封面编辑器的「上传封面」真实触发点（完全自包含，供 page.evaluate 序列化）：
 * 1. 先定位可见封面弹窗容器（优先 .dy-creator-content-modal / [role="dialog"] / .semi-modal），
 *    避免旧版 querySelectorAll('*').find(includes('上传封面')) 误命中 <html>/<body>。
 * 2. 区分「上传区/按钮」与「上传封面 tab」：
 *    - 若上传拖拽区（点击上传 / 拖拽文件到这里 / selectArea / upload-drag）已挂载，优先点上传区；
 *    - 否则优先点非 tab 的「上传封面」精确按钮；
 *    - 若仅存在「上传封面」tab，则返回该 tab（标记 isTab: true）以便先切换出上传区。
 * 3. 返回坐标前执行 scrollIntoView 并重测，避免窄视口下坐标落在视口外导致 chooser 超时。
 */
export function douyinCoverUploadEvaluate() {
  const isVisible = (el) => {
    if (!el || (el.nodeType !== undefined && el.nodeType !== 1)) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 20 || r.height <= 10) return false;
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
    }
    return true;
  };
  const isTabEl = (el) => {
    if (!el) return false;
    const role = String(el.getAttribute?.('role') || '').toLowerCase();
    if (role === 'tab') return true;
    const cls = el.className?.toString?.() || '';
    if (/(?:^|[\s_-])tab(?:[\s_-]|$)|semi-tabs-tab/i.test(cls)) return true;
    const parentTab = typeof el.closest === 'function'
      ? el.closest('[role="tab"], .semi-tabs-tab, [class*="tabs-tab"], [class*="tab-item"]')
      : null;
    return Boolean(parentTab);
  };
  const isAiRefContainer = (el) => /生成参考图|参考图/.test((el?.textContent || '').trim());
  const isUploadText = (t) => t === '上传封面' || t.startsWith('上传封面') || t.includes('上传封面');
  const isDropzoneText = (t) =>
    t.length <= 80 &&
    /点击上传文件|拖拽文件到这里|点击上传|选择本地图片|本地上传/.test(t) &&
    !/参考图/.test(t);

  // ① 找可见封面编辑器容器（绝不落到 html/body）
  const modalSels = '.dy-creator-content-modal, [role="dialog"], .semi-modal, [class*="modal"], [class*="Modal"]';
  const modals = [...document.querySelectorAll(modalSels)].filter((m) => {
    if (m === document.body || m === document.documentElement) return false;
    const r = m.getBoundingClientRect();
    if (r.width <= 150 || r.height <= 120) return false;
    const t = (m.textContent || '').trim();
    return /设置封面|设置[竖横]封面|上传封面|点击上传文件|拖拽文件到这里/.test(t);
  });
  let scope =
    modals.sort((a, b) => {
      const aModal = (a.className?.toString?.() || '').includes('dy-creator-content-modal') ? 1 : 0;
      const bModal = (b.className?.toString?.() || '').includes('dy-creator-content-modal') ? 1 : 0;
      if (aModal !== bModal) return bModal - aModal;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    })[0] || null;

  if (!scope) {
    // 兜底：从最小可见叶子向上爬到编辑器大容器（限制在非 html/body）
    const leaves = [...document.querySelectorAll('*')].filter((e) => {
      if (e === document.body || e === document.documentElement) return false;
      const t = (e.textContent || '').trim();
      if (!t || t.length > 40) return false;
      if (!isUploadText(t) && !isDropzoneText(t)) return false;
      return isVisible(e);
    });
    leaves.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.width * ra.height - rb.width * rb.height;
    });
    let p = leaves[0] || null;
    for (let i = 0; i < 8 && p && p !== document.body && p !== document.documentElement; i++) {
      const r = p.getBoundingClientRect();
      if (r.width > 240 && r.height > 200) {
        scope = p;
        break;
      }
      p = p.parentElement;
    }
  }
  scope = scope || document;

  let bestDropzone = null;
  let bestExactBtn = null;
  let bestTab = null;
  let bestFallback = null;

  for (const el of scope.querySelectorAll('*')) {
    if (el === document.body || el === document.documentElement) continue;
    if (!isVisible(el)) continue;
    const t2 = (el.textContent || '').trim();
    if (!t2 || t2.length > 100) continue;
    if (isAiRefContainer(el)) continue;
    const cls = el.className?.toString?.() || '';
    const r = el.getBoundingClientRect();
    const area = r.width * r.height;
    const tab = isTabEl(el);
    const dropCls = /selectArea|upload-drag|dragger|semi-upload-drag/i.test(cls);

    if (!tab && (dropCls || isDropzoneText(t2))) {
      const cand = { el, area, kind: 'dropzone', isTab: false, hasDropCls: dropCls };
      const better =
        !bestDropzone ||
        (cand.hasDropCls && !bestDropzone.hasDropCls) ||
        (cand.hasDropCls === bestDropzone.hasDropCls && cand.area < bestDropzone.area);
      if (better) bestDropzone = cand;
      continue;
    }
    if (!isUploadText(t2)) continue;

    if (t2 === '上传封面') {
      if (tab) {
        if (!bestTab || area < bestTab.area) bestTab = { el, area, kind: 'tab', isTab: true };
      } else {
        const isUploadCls = /upload/i.test(cls) || el.tagName === 'BUTTON';
        const cand = { el, area, kind: 'button', isTab: false, isUploadCls };
        const better =
          !bestExactBtn ||
          (cand.isUploadCls && !bestExactBtn.isUploadCls) ||
          (cand.isUploadCls === bestExactBtn.isUploadCls && cand.area < bestExactBtn.area);
        if (better) bestExactBtn = cand;
      }
    } else if (!tab && t2.length <= 40) {
      if (!bestFallback || area < bestFallback.area) {
        bestFallback = { el, area, kind: 'fallback', isTab: false };
      }
    }
  }

  const chosen = bestDropzone || bestExactBtn || bestTab || bestFallback;
  if (!chosen) return null;
  if (typeof chosen.el.scrollIntoView === 'function') {
    chosen.el.scrollIntoView({ block: 'center', inline: 'center' });
  }
  const rect = chosen.el.getBoundingClientRect();
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
    area: rect.width * rect.height,
    kind: chosen.kind,
    isTab: Boolean(chosen.isTab),
  };
}

/**
 * 抖音视频槽位字段回读记录（供 createSlotFinisher 与离线单测共用，确保 path.basename 路径被实测覆盖）。
 */
export function recordDouyinVideoFields(
  fieldsReport,
  {
    job = null,
    args = {},
    title = '',
    hasTitleField = true,
    titleReadback = '',
    descText = '',
    descReadbackLen = 0,
    tagsSource = 'unset',
    topicTags = [],
    topicRes = { chips: 0, notInLib: [], notLanded: [], overLimit: [], garbled: false },
    videoFile = '',
    coverFailed = false,
    coverFile = '',
    coverAltFile = '',
    album = '',
    albumSet = false,
    wantDeclare = false,
    declarationConfirmed = false,
    declarationDialogClosed = true,
    decRead = '',
    wantAutoChapters = false,
    chaptersTriggered = false,
    chaptersNote = '',
  } = {}
) {
  if (title) {
    if (hasTitleField) fieldsReport.applied('title', job?.field_sources?.title || 'args', title, titleReadback || title);
    else fieldsReport.applied('title', job?.field_sources?.title || 'args', title, 'merged_into_body');
  } else fieldsReport.skippedUnset('title', 'unset');
  if (descReadbackLen > 0) {
    fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', descText.length, descReadbackLen);
  } else {
    fieldsReport.unverified('body_file', job?.field_sources?.body_file || 'args', descText.length, 'body_readback_empty');
  }
  recordTopicReadback(fieldsReport, tagsSource, topicTags, topicRes);
  fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile));
  if (coverFailed) {
    fieldsReport.failed('cover', 'job', coverFile || coverAltFile || 'cover', 'failed', 'cover_upload_failed');
  } else if (coverFile) {
    fieldsReport.applied(
      'cover',
      'job',
      path.basename(coverFile),
      coverAltFile ? path.basename(coverFile) + ' + ' + path.basename(coverAltFile) : path.basename(coverFile)
    );
  } else if (coverAltFile) {
    fieldsReport.applied('cover', 'job', path.basename(coverAltFile), '仅横封面（没给竖封面）');
  } else {
    fieldsReport.skippedUnset('cover', 'unset');
  }
  if (album) {
    if (albumSet) fieldsReport.applied('collection', job?.field_sources?.collection || 'job', album, album);
    else fieldsReport.failed('collection', job?.field_sources?.collection || 'job', album, 'unverified', 'album_not_verified');
  } else fieldsReport.skippedUnset('collection', 'unset');
  if (wantDeclare) {
    if (declarationConfirmed) {
      fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', true, true, decRead);
    } else {
      fieldsReport.unverified(
        'ai_generated',
        job?.field_sources?.ai_generated || 'job',
        true,
        declarationDialogClosed ? decRead || 'unverified' : 'declaration_dialog_still_open'
      );
    }
  } else if (args.aiGenerated === false || job?.fields?.ai_generated === false) {
    fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', false, false);
  } else fieldsReport.skippedUnset('ai_generated', 'unset');
  if (wantAutoChapters) {
    if (chaptersTriggered) fieldsReport.applied('auto_chapters', job?.field_sources?.auto_chapters || 'job', true, chaptersNote || 'triggered');
    else fieldsReport.unverified('auto_chapters', job?.field_sources?.auto_chapters || 'job', true, chaptersNote || 'unverified');
  } else if (args.autoChapters === false || job?.fields?.auto_chapters === false) {
    fieldsReport.applied('auto_chapters', job?.field_sources?.auto_chapters || 'job', false, false);
  } else fieldsReport.skippedUnset('auto_chapters', 'unset');
}

if (!globalThis.__OP_NO_AUTORUN) runDriver(async () => {
  assertAutoAllowed('douyin');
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
    if (!args.cover && (job.assets?.cover_3x4 || job.assets?.cover)) args.cover = job.assets.cover_3x4 || job.assets.cover;
    if (!args.coverAlt && job.assets?.cover_4x3) args.coverAlt = job.assets.cover_4x3;
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (args.album === undefined && job.fields?.collection !== undefined) args.album = job.fields.collection || '';
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    if (args.autoChapters === undefined && job.fields?.auto_chapters !== undefined) args.autoChapters = job.fields.auto_chapters;
    // ── R11（R11-05）抖音视频发布设置字段组 ─────────────────────────────
    if (args.samePublish === undefined && job.fields?.same_publish !== undefined) args.samePublish = job.fields.same_publish;
    if (args.allowDownload === undefined && job.fields?.allow_download !== undefined) args.allowDownload = job.fields.allow_download;
    if (args.trial === undefined && job.fields?.trial !== undefined) args.trial = job.fields.trial;
    if (args.location === undefined && job.fields?.location !== undefined) args.location = job.fields.location;
    // R16-A：谁可以看（public/friends/self，探针 douyin-media-probe §1）
    if (args.visibility === undefined && job.fields?.visibility !== undefined) args.visibility = job.fields.visibility;
    // Wave 5A-1：定时发布 cancel-only 只读校验（严格 skip-unset）
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
    if (args.autoPublish === undefined && args['auto-publish'] === undefined) {
      args.autoPublish = job.allowed_endpoint === 'auto_publish';
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  // ── 防重复发布闸门（开浏览器之前）──────────────────────────────────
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
    platform: args.slot || 'douyin',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // 「是不是已交割」由**台账**说了算，不是 DOM：
  //   台账 status = manual-handoff / published → 人正要点的交割稿，绝不能碰 → 硬拦
  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'douyin', source);
  if (pending && !allowRepeatFlag(args)) {
    throw new Error(
      `[交割护栏] 这条内容在抖音**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const videoFile = abs(requireArg(args, 'video', 'mp4 视频文件'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '简介文件'));
  const coverFile = args.cover ? abs(args.cover) : '';
  const coverAltFile = args.coverAlt ? abs(args.coverAlt) : '';
  const title = args.title ? String(args.title).trim() : '';
  const force = Boolean(args.force);
  const noDeclare = Boolean(args.noDeclare);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);
  const statelessMode = Boolean(args.stateless) || cfg.isStateless();
  // 合集：命令行优先，其次 config（无状态模式下严禁读取本机 config 默认值）；都没有 = 留空（跳过 + 告警），绝不猜
  let album = 'album' in args ? String(args.album || '') : '';
  if (!album && !statelessMode) {
    const cfgAlbum = cfg.hint('douyin', 'album');
    if (cfgAlbum) {
      if (cfg.legacyFallbackEnabled()) album = String(cfgAlbum);
      else cfg.warnFallbackDisabled('douyin', 'album', cfgAlbum, '抖音视频合集');
    }
  }
  // **其它发布线**的合集名（跨线点名：表单上是别的线的合集 → 立刻报出来）
  const foreignAlbums = String(args['foreign-albums'] ?? args.foreignAlbums ?? '')
    .split(/[,;、\s]+/)
    .filter(Boolean);

  if (!fs.existsSync(videoFile)) throw new Error(`视频文件不存在：${videoFile}`);
  if (!fs.existsSync(bodyFile)) throw new Error(`简介文件不存在：${bodyFile}`);
  for (const [label, f] of [
    ['竖封面', coverFile],
    ['横封面', coverAltFile],
  ]) {
    if (f && !fs.existsSync(f)) throw new Error(`${label}文件不存在：${f}`);
  }
  if (!coverFile && !coverAltFile) {
    // 没给封面不拦填单，但清单会记「必填项没给」→ 这个槽位不自动点发布，交人确认封面（抖音会用视频默认首帧）
    warn(STEP, '未传封面 —— 抖音会用视频默认首帧做封面；清单记「必填项没给」，不自动发布，交人确认');
  } else if (!coverFile) {
    warn(STEP, '未传竖封面（cover），只设横封面');
  } else if (!coverAltFile) {
    warn(STEP, '未传横封面（coverAlt），只设竖封面 —— 抖音双封面要两张');
  }

  const videoMB = fs.statSync(videoFile).size / 1024 / 1024;
  if (videoMB > BIG_FILE_MB) {
    warn(
      STEP,
      `视频 ${videoMB.toFixed(1)}MB > ${BIG_FILE_MB}MB：publish-kit 侧要切 CDP 原生直传，` +
        `ego lite 的 chooser.setFiles 未实测过大文件 —— 上传卡住时别重试，人工处理`
    );
  }

  const raw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(raw, { step: STEP });

  const bodyNorm = raw.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n');
  const main = bodyNorm.split('\n#')[0]; // 去掉末尾的话题行
  const { topicTags, source: tagsSource } = resolveVideoTopics(args, job, bodyNorm);

  // ⚠️ 抖音**有**「作品标题」输入框（placeholder=「添加作品标题」，限 20 字）。
  //   和图文版一致：**正文首行当标题**，首行从正文去掉，正文开头不留空行。
  let descBody = main;
  let finalTitle = title;
  if (!finalTitle) {
    const firstLine = (main.split('\n')[0] || '').trim();
    if (firstLine) finalTitle = firstLine;
  }
  if (finalTitle) {
    const lines = main.split('\n');
    if (lines[0] && lines[0].trim() === finalTitle.trim()) {
      descBody = lines.slice(1).join('\n');
    }
  }
  descBody = descBody.replace(/^\n+/, '').trim();

  // 简介实际长度 = 正文 + 话题（话题也是打进去的）
  const typedLen =
    [...descBody].length +
    topicTags.reduce((n, t) => n + 1 + [...t].length, 0);
  if (topicTags.length > TOPIC_MAX) {
    warn(STEP, `话题 ${topicTags.length} 个，超过平台上限 ${TOPIC_MAX} 个`);
  }
  if (typedLen > BODY_MAX) {
    warn(STEP, `简介 ${typedLen} 字，超过视频简介上限 ${BODY_MAX} 字（平台会截断）`);
  } else if (typedLen > BODY_WARN) {
    warn(STEP, `简介 ${typedLen} 字，超过图文线口径 ${BODY_WARN} 字（视频线硬上限 ${BODY_MAX}，超了会截断）`);
  }
  if (finalTitle && [...finalTitle].length > TITLE_MAX) {
    warn(
      STEP,
      `标题 ${[...finalTitle].length} 字，超过抖音「作品标题」上限 ${TITLE_MAX} 字（平台会截断）：${finalTitle}`
    );
  } else if (finalTitle && [...finalTitle].length < TITLE_MIN) {
    warn(STEP, `标题 ${[...finalTitle].length} 字，低于抖音建议的 ${TITLE_MIN} 字`);
  }

  log(
    STEP,
    `物料就绪：视频 ${videoMB.toFixed(1)}MB + 简介 ${typedLen} 字 + 话题 ${topicTags.length} 个` +
      (finalTitle ? ` + 标题「${finalTitle}」` : '') +
      (coverFile ? ' + 竖封面' : '') +
      (coverAltFile ? ' + 横封面' : '')
  );

  // ── 2. 空间与页面（视频线单独一个空间，不跟图文线抢标签页）──────────
  let spaceName = args.space || `${cfg.spacePrefix()}-douyin-video`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // 遗留抖音表单页可能有已填内容 → 交割护栏 + 关旧页
  await closeStalePages(task, 'creator\\.douyin\\.com', STEP);
  const page = await getPage(task, 'p1');

  // ── 3. 打开发布页 + 确认在「发布视频」tab ────────────────────────────
  await page.goto(UPLOAD_URL, { timeout: 45000 });
  await waitFor(
    async () => {
      const ok = await page.evaluate(() => {
        const t = document.body.innerText || '';
        return (
          !!document.querySelector('input[type=file]') ||
          /上传视频|点击上传|拖入|视频文件|mp4/i.test(t) ||
          t.includes('发布视频')
        );
      });
      return ok ? true : null;
    },
    { timeout: 20000, interval: 500, step: STEP }
  );

  const url = await page.url();
  if (/login|passport/i.test(url)) {
    throw new Error(
      `抖音未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑（本脚本不自动登录、不过验证码）。`
    );
  }
  log(STEP, `抖音创作者后台已开：${url}`);

  // 坑位①：只点文案**精确等于「发布视频」**的 tab，且排除 BUTTON。
  //   （黑色「上传视频」按钮不是 tab —— 点它会直接弹文件选择器。）
  const tabClicked = await page.evaluate(() => {
    const el = [...document.querySelectorAll('div,span,a')].find(
      (e) =>
        (e.textContent || '').trim() === '发布视频' &&
        e.tagName !== 'BUTTON' &&
        e.children.length <= 1 &&
        e.getBoundingClientRect().width > 5
    );
    if (el) {
      el.click();
      return true;
    }
    return false;
  });
  log(
    STEP,
    `「发布视频」tab clicked: ${tabClicked}` +
      (tabClicked ? '' : '（默认即发布视频；未找到 tab 不影响后续）')
  );

  // ── 4. 传视频 ─────────────────────────────────────────────────────────
  // 坑位②③：同名元素很多 → 取叶子节点 + 面积最小；上传走「点入口 + filechooser」。

  /** 找视频上传入口：叶子节点优先（「点击上传」「上传视频」「拖入」等），再退回面积最小 */
  const findUploadEntry = () =>
    page.evaluate(() => {
      const box = (el, text) => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, area: r.width * r.height, text };
      };
      const leaves = [];
      const all = [];
      for (const el of document.querySelectorAll('div,span,label,a,button,p')) {
        const t = (el.textContent || '').trim();
        if (!t || !/点击上传|上传视频|拖入|拖拽到|选择视频/.test(t)) continue;
        const b = box(el, t);
        if (!b) continue;
        all.push(b);
        if (el.children.length === 0) leaves.push(b);
      }
      const cands = leaves.length ? leaves : all;
      if (!cands.length) return null;
      cands.sort((a, b) => a.area - b.area);
      return cands[0];
    });

  // ⚠️ 2026-11-01 修：这里原来写的是 `const entry`，但下面的重试分支会
  //    `entry = again` 重新赋值 → 抛 "Assignment to constant variable."，
  //    视频线在「第 1 次点上传入口没唤起文件选择器」后**必挂**。必须是 let。
  let entry = await waitFor(async () => (await findUploadEntry()) || null, {
    timeout: 20000,
    interval: 500,
    step: STEP,
  });
  log(STEP, `上传入口命中：${entry.text}（${Math.round(entry.w)}×${Math.round(entry.h)}）`);

  // 坑位③：必须走原生 filechooser（直塞隐藏 input 不触发 UI 上传逻辑）
  // ⚠️ 2026-10-22 实测：**点击入口偶发唤不起文件选择器**（与微博/抖音图文同一个坑），
  //    filechooser 等 20s 超时 → 整条视频线中止。处置：最多重试 3 次。
  let chooser = null;
  for (let attempt = 1; attempt <= 3 && !chooser; attempt++) {
    const chooserP = page.waitForFileChooser({ timeout: 15000 }).catch(() => null);
    await page.mouse.click(entry.x, entry.y, { label: '上传视频' });
    chooser = await chooserP;
    if (!chooser) {
      warn(STEP, `第 ${attempt} 次点上传入口没唤起文件选择器，重试`);
      await humanDelay(600, 1400, STEP);
      const again = await findUploadEntry();
      if (again) entry = again;
    }
  }
  if (!chooser) {
    throw new Error('点上传入口 3 次都没唤起文件选择器（抖音上传入口偶发吞点击）—— 请人工核对页面后重跑。');
  }
  await chooser.setFiles([slash(videoFile)]);
  log(STEP, `视频已提交：${slash(videoFile)}（${videoMB.toFixed(1)}MB），等待上传与转码…`);

  // ── 5. 等上传 + 转码完成（坑位④）─────────────────────────────────────
  // ⚠️ 2026-10-22 实测踩坑：**页面上有一段帮助文案**
  //   「点击发布后，如作品还在上传中，请勿关闭页面，等待上传发布完成」
  //   它含「上传中」三个字，但**不是进度**。用裸正则 /上传中/ 判进度会永远为真
  //   → 视频早就传完、转码早就完成，脚本却一直等到 300s 超时。
  //   处置：**按行**判进度，并排除已知帮助文案；真正的进度带百分比或进行时态。
  const probeState = () =>
    page.evaluate(() => {
      const lines = (document.body.innerText || '').split('\n');
      const uploading = lines.some((l) => {
        const t = l.trim();
        if (!t) return false;
        if (/请勿关闭页面|点击发布后|等待上传发布完成|发布后如作品/.test(t)) return false;
        if (!/上传|转码|处理|排队/.test(t)) return false;
        return /\d+%/.test(t) || /^(正在|上传中|转码中|排队中|处理中)/.test(t) || /进行中/.test(t);
      });
      return {
        uploading,
        hasCoverSlot: !!document.querySelector('[class*="coverControl"]'),
        hasVideo: !!document.querySelector('video'),
        // ⚠️ 视频页的标题框 placeholder 是「填写作品标题，为作品获得更多流量」，
        //    **不是**图文页的「添加作品标题」→ 用「作品标题」通配，两种页面都命中
        hasTitle: !!document.querySelector('input[placeholder*="作品标题"]'),
      };
    });

  let streak = 0;
  let lastState = null;
  const state = await waitFor(
    async () => {
      const s = await probeState();
      lastState = s;
      const ready = !s.uploading && (s.hasCoverSlot || (s.hasVideo && s.hasTitle));
      streak = ready ? streak + 1 : 0;
      // 要**连续 3 次**都就绪：避免「刚开始上传、进度文案还没出现」被误判成完成
      return streak >= 3 ? s : null;
    },
    { timeout: TRANSCODE_TIMEOUT, interval: 2000, step: STEP }
  ).catch(() => {
    throw new Error(
      `视频上传/转码在 ${Math.round(TRANSCODE_TIMEOUT / 1000)}s 内没完成。\n` +
        `  最后状态：${JSON.stringify(lastState)}\n` +
        `  （uploading=进度文案还在 / hasCoverSlot=封面区出现 / hasVideo=视频预览 / hasTitle=标题框）\n` +
        `  可能原因：视频太大、网络慢、或页面改版（封面区 class 变了）。请人工看 ego lite 窗口里的上传进度。`
    );
  });
  log(STEP, `上传 + 转码完成：${JSON.stringify(state)}`);
  // 视频已经进了平台（编辑器里有内容、平台可能已存草稿）：之后出错也不能当「什么都没发生」
  markSideEffect('draft');

  // ── 6. 交割护栏 ───────────────────────────────────────────────────────
  // 台账已判过「有没有待人点的交割稿」，这里 DOM 里再有文字只可能是上次失败的残留 → 警告后放行
  await fillGuard(page, { threshold: 10, force, soft: true });

  // 坑位⑤：「发文助手」浮窗（转码完成后弹出）会**拦截编辑器点击** —— 先整体隐藏
  await page.evaluate(() => {
    document.querySelectorAll('[class*="creator-help"]').forEach((el) => {
      el.style.display = 'none';
    });
  });

  // ── 7. 标题（「作品标题」输入框，限 20 字）────────────────────────────
  // ⚠️ 2026-10-22 实测：**视频页**的 placeholder 是「填写作品标题，为作品获得更多流量」，
  //    图文页才是「添加作品标题」→ 用 `*="作品标题"` 通配，两种页面都命中。
  const TITLE_SEL = 'loc=css:input[placeholder*="作品标题"]';
  const titleSel = TITLE_SEL;
  const hasTitleField = await page.evaluate(
    () => !!document.querySelector('input[placeholder*="作品标题"]')
  );
  let titleReadback = '';
  if (hasTitleField && finalTitle) {
    // 交割护栏：标题已填（疑似已交割）即拒绝重填
    const cur = await page.evaluate(() => {
      const t = document.querySelector('input[placeholder*="作品标题"]');
      return t ? t.value : '';
    });
    if (cur.trim()) {
      // 交割护栏：台账说了算（2026-12-22）—— 开头 handoffPending 已经查过台账，走到这里说明没记交割
      // → 页面上的标题只可能是残留，告警后照填
      const g = decideHandoffGuard({ pending, dirty: cur.trim(), force, label: '抖音视频表单' });
      if (g.action === 'hard') throw new Error(g.reason);
      if (g.action !== 'clean') warn(STEP, g.reason);
    }
    await page.fill(titleSel, finalTitle);
    const v = await page.evaluate(() => {
      const t = document.querySelector('input[placeholder*="作品标题"]');
      return t ? t.value : '';
    });
    titleReadback = v;
    log(STEP, `标题已填: ${JSON.stringify(v)}${v === finalTitle ? ' ✓' : ' ✗ 回读不一致'}`);
    if (v !== finalTitle) throw new Error(`标题回读不一致（填的是 "${v}"）`);
  } else if (finalTitle) {
    warn(STEP, '未找到「作品标题」输入框，标题退回并入简介首行');
    descBody = `${finalTitle}\n${descBody}`;
  } else {
    log(STEP, '无标题（正文首行也没法提取）');
  }

  // ── 8. 简介 + 话题（坑位⑦）───────────────────────────────────────────
  const edPos = await page.evaluate(() => {
    const e = document.querySelector('.ql-editor, [contenteditable="true"]');
    if (e) {
      const r = e.getBoundingClientRect();
      if (r.width > 50 && r.height > 20) {
        e.scrollIntoView({ block: 'center' });
        const r2 = e.getBoundingClientRect();
        return { x: r2.x + 60, y: r2.y + 20, w: Math.round(r2.width), h: Math.round(r2.height) };
      }
    }
    const t = document.querySelector('textarea[placeholder*="描述"], textarea[placeholder*="标题"]');
    if (t) {
      const r = t.getBoundingClientRect();
      return { x: r.x + 60, y: r.y + 15, w: Math.round(r.width), h: Math.round(r.height), ta: true };
    }
    return null;
  });
  if (!edPos) throw new Error('未找到简介编辑器（.ql-editor / contenteditable / textarea）');
  log(STEP, `简介编辑器坐标: ${JSON.stringify(edPos)}`);

  await page.mouse.click(edPos.x, edPos.y, { label: '聚焦抖音简介框' });
  await humanDelay(250, 600, STEP);

  if (force) {
    // --force 重填前清空编辑器（keyboard.type 是追加式，不清空会叠成超长/混入旧文）
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await humanDelay(300, 800, STEP);
    log(STEP, '编辑器已清空（force）');
  }

  // 简介正文（**首行已挪去标题字段**，这里不再重复；开头空行已清）
  const descText = descBody;

  // ⚡ 2026-10-22 提速：正文**不含 # 话题**（话题在下一段单独打），
  //    所以联想面板不会顶替正文 → 可以**一次性 insertText**
  //    （实测 958 字：逐块 type 要 12s，insertText 约 0.6s，省 ~11s）。
  //    ⚠ insertText 不保证触发编辑器的 input 事件 → **必须回读校验**，
  //      对不上就**自动退回**逐块 type（不把半截正文交割出去）。
  const readDesc = () =>
    page
      .evaluate(() => {
        const e = document.querySelector('.ql-editor, [contenteditable="true"]');
        if (!e) return '';
        return (e.innerText || e.textContent || '').trim();
      })
      .catch(() => '');

  let descFast = false;
  let descReadbackLen = 0;
  try {
    await page.keyboard.insertText(descText);
    await humanDelay(250, 600, STEP);
    const got = await readDesc();
    descReadbackLen = got.length;
    if (got.length >= descText.length * 0.9) {
      descFast = true;
      log(STEP, `简介正文已填（insertText 一次插入，${[...descText].length} 字）`);
    } else {
      warn(
        STEP,
        `insertText 后回读到 ${got.length} 字（期望 ${[...descText].length}）→ 退回逐块输入`
      );
    }
  } catch (e) {
    warn(STEP, `insertText 失败（${e.message}）→ 退回逐块输入`);
  }

  if (!descFast) {
    // 兜底：清空后逐块重打（分块 + 随机间隔，模拟真人节奏）
    await page.evaluate(() => {
      const e = document.querySelector('.ql-editor, [contenteditable="true"]');
      if (e && e.focus) {
        e.focus();
        const sel = window.getSelection();
        if (sel && sel.selectAllChildren) {
          sel.selectAllChildren(e);
          sel.collapseToEnd();
        }
      }
    });
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    const chunks = descText.match(/[\s\S]{1,30}/g) || [descText];
    for (const c of chunks) {
      await page.keyboard.type(c);
      await humanDelay(30, 110, STEP);
    }
    const got2 = await readDesc();
    descReadbackLen = got2.length;
    log(
      STEP,
      `简介正文已填（逐块输入，${[...descText].length} 字，回读 ${got2.length} 字）` +
        (got2.length < descText.length * 0.9 ? ' ✗ 回读偏短' : '')
    );
  }

  // 话题：见 lib/douyin-topics.mjs（**单轮 + 精确回删**，2026-10-22 重写）
  // ⚠️ 2026-10-22 实测报障（用户：「最后几个 tag 是混乱状态」）：
  //    10-21 期实测尾部是「#Anthropic #SpaceX #OpenAI #ChatGPT #v#AA大人AI日报人人工
  //    智能大模型AAILLLM」——前 4 个是干净 chip，后面全是交织碎片。
  //    根因经真机探针定位为**两条**：
  //      a) 抖音的联想面板**永远把你输入的词回显成一个候选（浏览量 0）**，
  //         只按「精确名匹配」判会把 count=0 的假候选当真 → 点下去不落 chip；
  //      b) 用 selectAllChildren+collapseToEnd 挪光标会**破坏编辑器 selection 状态**
  //         → 面板不弹、文本插错位置（碎片与 0 候选的共同根因）。
  //    现在的做法：Control+End 定位 + 只认浏览量>0 的候选 + 没有就立刻精确回删。
  await page.keyboard.press('Control+End');
  const topicRes = await selectTopics(page, topicTags, { step: STEP, max: TOPIC_MAX });
  // 驱动自己观察到的风险：进核验清单（blocker → 自动发布不点）。以前只 warn 一句，
  // 12-22 每日新闻抖音视频就带着这句「不要直接点发布」被自动发出去了。
  const driverRisks = [];
  if (topicRes.garbled) {
    warn(STEP, '话题区检测到疑似碎片 —— 请人工核对截图再发布（不要直接点发布）');
    driverRisks.push(risk('blocker', 'topics_garbled', 'tags', '话题区检测到疑似碎片 —— 请人工核对后再发'));
  }
  await page.keyboard.press('Escape');
  await shot(page, `douyin-video-${Date.now()}-body`);

  // ── 双封面实现（坑位⑧⑨）─────────────────────────────────────────────
  async function setCovers() {
    const targets = [];
    if (coverFile) targets.push({ slot: '竖封面', file: coverFile, want: '设置竖封面' });
    if (coverAltFile) targets.push({ slot: '横封面', file: coverAltFile, want: '设置横封面' });
    if (!targets.length) return '';

    /** 取封面槽里 img 的 src（判据用） */
    const slotSrcByWord = (word) =>
      page.evaluate((w) => {
        for (const el of document.querySelectorAll('[class*="coverControl"]')) {
          if ((el.textContent || '').includes(w)) {
            const img = el.querySelector('img');
            return img ? img.src || '' : '';
          }
        }
        return null;
      }, word);

    // ⚠️ 基线快照**必须在上传之前**取（publish-kit 2026-10-19 修）：
    //    拿「已落上的自定义封面」和「已落上的自定义封面」比，src 必然相同 → 每次都误报失败。
    const srcBefore = {};
    for (const t of targets) srcBefore[t.slot] = await slotSrcByWord(t.slot);

    for (const t of targets) {
      // ① 点封面槽位（**按文本定位**，不能按下标：coverControl 顺序是 [横,竖]）
      const readSlotBox = () =>
        page.evaluate((word) => {
          const el = [...document.querySelectorAll('[class*="coverControl"]')].find(
            (d) => (d.textContent || '').includes(word) && d.getBoundingClientRect().width > 0
          );
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 60) };
        }, t.slot);
      let slotBox = await readSlotBox();
      if (!slotBox) {
        warn(STEP, `封面槽位「${t.slot}」未找到（可能页面改版），跳过这个封面`);
        continue;
      }
      await humanDelay(250, 450, STEP);
      slotBox = (await readSlotBox()) || slotBox;
      // ⚠️ 点完槽位**要等编辑器真的挂上来**（2026-10-22 实测）：
      //    上一个封面的「完成」关掉编辑器后，页面会短暂重排；此时点槽位可能点空 →
      //    编辑器没开 → 后面「找不到步骤页」。所以：点 → 等编辑器出现（最多 3 次重试）。
      let editorReady = false;
      for (let attempt = 1; attempt <= 3 && !editorReady; attempt++) {
        if (attempt === 3) {
          // 第 3 次改用 DOM click 兜底（防止窄视口下固定侧栏遮挡坐标点击）
          await page.evaluate((word) => {
            const el = [...document.querySelectorAll('[class*="coverControl"]')].find(
              (d) => (d.textContent || '').includes(word) && d.getBoundingClientRect().width > 0
            );
            if (!el) return false;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            el.click();
            return true;
          }, t.slot);
        } else {
          await page.mouse.click(slotBox.x, slotBox.y, { label: `打开${t.slot}` });
        }
        editorReady = await waitFor(
          async () => {
            const ok = await page.evaluate(() => {
              // 编辑器挂载的信号：步骤条（step-）或上传区（selectArea/上传封面）在
              const hasStep = [...document.querySelectorAll('div')].some(
                (e) =>
                  (e.className?.toString?.() || '').includes('step') &&
                  /设置[竖横]封面/.test((e.textContent || '').trim()) &&
                  e.getBoundingClientRect().width > 0
              );
              const hasUpload = [...document.querySelectorAll('*')].some(
                (e) =>
                  (e.textContent || '').trim().startsWith('上传封面') &&
                  e.getBoundingClientRect().width > 20
              );
              return hasStep || hasUpload;
            });
            return ok ? true : null;
          },
          { timeout: 6000, interval: 400, step: STEP }
        ).catch(() => null);
        if (!editorReady) {
          warn(STEP, `第 ${attempt} 次点「${t.slot}」槽位没打开封面编辑器，重试`);
          await humanDelay(800, 1600, STEP);
          // 页面可能重排过 → 重新滚进视口并取坐标
          const again = await readSlotBox();
          if (again) slotBox = again;
        }
      }
      if (!editorReady) {
        throw new Error(
          `点「${t.slot}」槽位 3 次都没打开封面编辑器（可能页面改版）。请人工在窗口里设${t.slot}。`
        );
      }

      // ② 校验/切换编辑器模式（防把横图传进竖编辑器）
      //    ⚠️ 2026-10-22 实测修正（content 工作区）：
      //       a) 封面编辑器**没有** `.dy-creator-content-modal` 这个 class
      //          （publish-kit 的 Playwright 版能查到，ego lite 通道查不到）→
      //          原来「modal 为 null → 模式校验恒失败 → 整条视频线中止」。
      //       b) 编辑器的**标题**恒为「设置封面」；「设置竖封面 / 设置横封面」是
      //          **步骤条上的两个 tab**（`<div class="step-… step-active-…">`），
      //          当前模式 = **class 含 `step-active` 的那一个**。
      //       c) 页面上还有个 BUTTON 文本也是「设置横封面」，但它带
      //          `data-popupid`/`aria-describedby` —— 那是**提示气泡的触发器**，不是 tab。
      //    处置：先读当前模式（step-active），不对就**点目标 tab**，再复核。
      const readMode = (want) =>
        page.evaluate((w) => {
          const steps = [...document.querySelectorAll('div')].filter((e) => {
            const t = (e.textContent || '').trim();
            if (t !== '设置竖封面' && t !== '设置横封面') return false;
            const cls = e.className?.toString?.() || '';
            if (!cls.includes('step')) return false; // 排除提示气泡触发器
            return e.getBoundingClientRect().width > 0;
          });
          const act = steps.find((e) => (e.className?.toString?.() || '').includes('active'));
          const tgt = steps.find((e) => (e.textContent || '').trim() === w);
          const tr = tgt ? tgt.getBoundingClientRect() : null;
          // ⚠️ 2026-10-23 实测：步骤条存在但**没有 active 标记**是常态 ——
          //   抖音在「一个封面已设过」之后打开另一个封面的编辑器，
          //   步骤条仍渲染，但 active 类名换成了别的写法 → 只按 class 含 'active' 读不到。
          //   → 判据补一层：**目标 tab 自己带 active 标记**也算命中（等价于已在目标模式）。
          const tgtActive = tgt ? (tgt.className?.toString?.() || '').includes('active') : false;
          return {
            activeText: act ? (act.textContent || '').trim() : tgtActive ? w : '',
            found: !!tgt,
            x: tr ? tr.x + tr.width / 2 : 0,
            y: tr ? tr.y + tr.height / 2 : 0,
          };
        }, want);

      let mode = await readMode(t.want);
      if (!mode.found) {
        // ⚠️ 2026-10-22 实测：**没有步骤条 ≠ 错**。
        //   抖音在「某个封面已经设过」之后，再开另一个封面的编辑器是
        //   **单模式直传面板**（只有「上传封面 + 点击上传文件或拖拽文件到这里」，
        //   步骤条整个不渲染）—— 此时模式由「点的是哪个槽」决定，本来就必然对。
        //   处置：信任槽位，告警后继续；**不要**在这里 FATAL（原来会在这里把整条视频线打断）。
        warn(
          STEP,
          `封面编辑器没有步骤条（单模式直传面板）→ 模式由所点槽位「${t.slot}」决定，继续`
        );
      } else if (mode.activeText !== t.want) {
        log(STEP, `封面编辑器当前在「${mode.activeText || '未知'}」模式 → 切到「${t.want}」`);
        await page.mouse.click(mode.x, mode.y, { label: `切到${t.want}` });
        await humanDelay(1200, 2200, STEP);
        mode = await readMode(t.want);
        if (mode.activeText !== t.want) {
          // ⚠️ 2026-10-23 实测修正（10-22 那版在这里 FATAL，结果把整条视频线打断）：
          //   点击目标 tab 后**读不到 active 标记**（activeText 为空 = 未知），
          //   与「读到了另一个模式」是**两件事**：
          //     · 读到了另一个模式（如仍是「设置竖封面」）= 真的进错编辑器 → 必须中止防错传；
          //     · 读不到（未知）= 抖音换了 active 类名/把标记挪到容器上 → 模式由所点槽位决定，
          //       与 10-22 记录的「单模式直传面板」同源，**信任槽位继续**。
          //   → 只有「明确读到别的模式」才中止。
          if (mode.activeText) {
            throw new Error(
              `封面编辑器未进入「${t.want}」模式（当前 ${mode.activeText}），中止防错传（可能页面改版）。` +
                `请人工在窗口里设${t.slot}。`
            );
          }
          warn(
            STEP,
            `切到「${t.want}」后读不到模式标记（未知）→ 模式由所点槽位「${t.slot}」决定，继续`
          );
        }
      }
      if (mode.found) log(STEP, `封面编辑器已进入「${t.want}」模式 ✓`);

      // ③ 点编辑器内「上传封面」→ 原生 filechooser → setFiles
      //    （编辑器处于 AI 封面模式，直塞 input 只会把图送进「生成参考图」列表）
      //    ⚠️ 2026-10-22 / 2026-12-29 实测兼容：
      //       · 竖封面旧版有独立「上传封面」按钮；新版可能先有「截取封面 / 上传封面」tab，
      //         点 tab 只会切出「点击上传文件或拖拽文件到这里」拖拽区而不会弹 chooser；
      //       · 横封面是组合文案「上传封面点击上传文件或拖拽文件到这里」（selectArea）；
      //       → 若首测仅见「上传封面」tab，先点 tab 切出上传区，再进入 pickFileWithRetry。
      const locateUpload = async () => page.evaluate(douyinCoverUploadEvaluate);

      const firstProbe = await locateUpload();
      if (firstProbe?.isTab) {
        log(STEP, `${t.slot}：检测到「上传封面」tab，先切到上传面板再唤起文件选择器`);
        await page.mouse.click(firstProbe.x, firstProbe.y, { label: `切到${t.slot}上传面板` });
        await humanDelay(500, 900, STEP);
      }

      // 页面重排、模式切换会改变封面入口坐标；每次重试都重新定位当前可见编辑器。
      const fc = await pickFileWithRetry(page, locateUpload, {
        attempts: 3,
        timeout: 10000,
        step: `${STEP}/${t.slot}`,
      });
      await fc.setFiles([slash(t.file)]);
      log(STEP, `${t.slot} 已通过 filechooser 提交: ${slash(t.file)}`);

      // ④ 等封面出现在编辑器里（封面检测在后台，文本不必然出现 → 软等待）
      //    ⚠️ **这里的等待是「软等待」—— 等到了也不代表封面成了，等不到也不代表失败**
      //       （真判据在 ⑦：槽位 img.src 前后是否变化）。
      //    2026-10-29 实测：**每一次都等满 15s 然后放弃**（竖封面 15.5s + 横封面 15.5s
      //    ≈ 31s 纯浪费），而 ⑦ 的 src 验证照样 ✓（封面确实是成的）。
      //       → 平台在后台做封面检测，编辑器里那张预览图本来就不会出现。
      //    → 缩到 4s：留够「上传 → 平台渲染」的最低余量，拿不到预览图就走，
      //       靠 ⑦ 的 DOM 真判据兜底。**不碰任何点击行为，只缩短等待。**
      await waitFor(
        async () => {
          const ok = await page.evaluate(() => {
            // 编辑器容器：优先 .dy-creator-content-modal，没有就按「上传封面」按钮往上找大容器
            const modal = document.querySelector('.dy-creator-content-modal');
            let scope = modal;
            if (!scope) {
              const up = [...document.querySelectorAll('*')].find(
                (e) => {
                  const t3 = (e.textContent || '').trim();
                  if (t3 !== '上传封面' && !t3.startsWith('上传封面')) return false;
                  return e.getBoundingClientRect().width > 20;
                }
              );
              let p = up;
              for (let i = 0; i < 8 && p; i++) {
                const r = p.getBoundingClientRect();
                if (r.width > 200 && r.height > 200) {
                  scope = p;
                  break;
                }
                p = p.parentElement;
              }
            }
            scope = scope || document;
            return [...scope.querySelectorAll('img')].some((i) => {
              const r = i.getBoundingClientRect();
              return r.width > 20 && r.height > 20;
            });
          });
          return ok ? true : null;
        },
        { timeout: 4000, interval: 800, step: STEP }
      ).catch(() => {
        warn(STEP, `${t.slot}：编辑器里没等到封面预览图（平台检测在后台，文本不必然出现）—— 以 ⑦ 的 src 验证为准`);
      });

      // ⑤ 点「完成」
      const done = await page.evaluate(async () => {
        const modal = document.querySelector('.dy-creator-content-modal');
        let scope = modal;
        if (!scope) {
          const up = [...document.querySelectorAll('*')].find(
            (e) => {
              const t3 = (e.textContent || '').trim();
              if (t3 !== '上传封面' && !t3.startsWith('上传封面')) return false;
              return e.getBoundingClientRect().width > 20;
            }
          );
          let p = up;
          for (let i = 0; i < 8 && p; i++) {
            const r = p.getBoundingClientRect();
            if (r.width > 200 && r.height > 200) {
              scope = p;
              break;
            }
            p = p.parentElement;
          }
        }
        scope = scope || document;
        const cands = [...scope.querySelectorAll('button,div')].filter(
          (x) => (x.textContent || '').trim() === '完成' && x.getBoundingClientRect().width > 0
        );
        // ⚠️ 2026-12-09 实测（12-09 期连挂两次）：封面编辑器的「完成」按钮常在**视口下方**
        //   （ego 浏览器窗口高只有 634px）→ 直接按 getBoundingClientRect 取坐标，
        //   落点在视口外 → mouse.click 落空 → **模态框不关** → 遮罩把后面的
        //   「合集下拉」和「自主声明」坐标点击全吞掉（合集选不中、AI 声明面板开不出来）。
        //   修：① 优先取完全落在视口内的候选；② 都不在视口内就把候选滚进视口再取坐标。
        const inView = (x) => {
          const r = x.getBoundingClientRect();
          return (
            r.top >= 0 && r.left >= 0 &&
            r.bottom <= window.innerHeight && r.right <= window.innerWidth
          );
        };
        let el = cands.filter(inView).pop();
        if (!el) {
          el = cands.pop();
          if (el) {
            el.scrollIntoView({ block: 'center', inline: 'center' });
            await new Promise((res) => setTimeout(res, 400));
          }
        }
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!done) throw new Error(`封面编辑器的「完成」按钮未找到（${t.slot}）`);
      await page.mouse.click(done.x, done.y, { label: '完成封面' });
      await humanDelay(2000, 3500, STEP);

      // ⚠️ 2026-12-09：点完「完成」**必须验证模态框真的关了**。
      //   实测「完成」点到了但模态框仍在（截图可见）→ 后面的合集/自主声明全被遮罩吞掉，
      //   表单交出去等于漏声明「内容由AI生成」。
      //   → 关不掉就自己关（Escape → 关闭按钮），并大声告警。
      if (await coverEditorOpen()) {
        warn(
          STEP,
          `${t.slot}：点「完成」后封面编辑器仍开着 —— 自动关掉（否则合集/自主声明点不到）`
        );
        await closeCoverEditor(page);
      }

      // ⑥ 引导弹窗「设置横封面获更多流量」→ 暂不设置
      const skipGuide = await page.evaluate(() => {
        let best = null;
        for (const el of document.querySelectorAll('button,div,span')) {
          if ((el.textContent || '').trim() !== '暂不设置') continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0) continue;
          const area = r.width * r.height;
          if (!best || area < best.area) best = { x: r.x + r.width / 2, y: r.y + r.height / 2, area };
        }
        return best;
      });
      if (skipGuide) {
        await page.mouse.click(skipGuide.x, skipGuide.y, { label: '暂不设置' });
        await humanDelay(1200, 2000, STEP);
      }
      log(STEP, `${t.slot} 已完成`);
    }

    // ⑦ 硬验证：槽位 img.src 前后变化（publish-kit 2026-10-08 加固）
    //    src 未变化**不抛 FATAL**：可能是「这张本来就是当前封面」的重跑场景，
    //    也可能是平台静默回落默认帧 —— 两种都指向「目检截图」，不该替人按停。
    const srcFails = [];
    for (const t of targets) {
      const after = await slotSrcByWord(t.slot);
      const changed = !!after && after !== srcBefore[t.slot];
      log(
        STEP,
        `${changed ? '✓' : '✗'} ${t.slot} ${
          changed ? 'src 已更新（自定义封面落上，DOM 验证）' : 'src 未变化'
        }`
      );
      if (!changed) srcFails.push(t.slot);
    }

    // ⑧ 平台自己的封面质检结论也要读回来（2026-12-23 R8 实测发现的信息缺口）：
    //    封面传上去了、src 也对了，但抖音会就地给出「封面不佳 / XX存在 N 个问题，会导致作品流量减少
    //    （如：请勿使用截屏当封面）」或「封面效果检测通过」。这不是上传失败（publish.json / 驱动都没错），
    //    而是内容质量提示 —— 人工点发布前恰恰需要看到它。进清单的 warn 风险（提醒不拦），不进 fieldsReport。
    //    ⚠️ 结论**渲染得晚**（R8 复跑实测：封面落上后 ~10s 内还不出现，1 分钟后探针才读到）
    //    → 轮询最多 10s；文案口径也不固定（「封面存在N个问题」「竖封面存在1个问题」都出现过）→ 宽匹配。
    try {
      const readQuality = () =>
        page.evaluate(() => {
          const t = (document.body.innerText || '').replace(/\s+/g, ' ');
          if (/封面\s*效果\s*检测\s*通过/.test(t)) return { verdict: 'pass' };
          if (!/封面不佳|存在\s*\d*\s*个问题/.test(t)) return null; // 结论还没渲染（也可能平台不给了）
          const idx = t.search(/存在\s*\d*\s*个问题/);
          const rest = idx >= 0 ? t.slice(idx) : '';
          const em = rest.search(/好封面|优质封面|添加合集|添加标签|发布设置/);
          const detail = (em >= 0 ? rest.slice(0, em) : rest.slice(0, 120)).trim();
          const cm = t.match(/存在\s*(\d+)\s*个问题/);
          return { verdict: 'flagged', count: cm ? cm[1] : '', detail };
        });
      const quality = await waitFor(readQuality, { timeout: 10000, interval: 1000, step: STEP }).catch(() => null);
      if (quality?.verdict === 'flagged') {
        const msg =
          `平台检测封面不佳${quality.count ? `（${quality.count} 个问题）` : ''}` +
          `${quality.detail ? `：${quality.detail}` : ''} —— 封面已传上，但平台提示会影响流量，人工确认是否换封面`;
        warn(STEP, msg);
        driverRisks.push(risk('warn', 'cover_quality_flagged', 'cover', msg));
      } else if (quality?.verdict === 'pass') {
        log(STEP, '封面质量检测通过 ✓');
      } else {
        log(STEP, '封面质检结论未出现（平台可能在后台继续检测）—— 发布前以页面为准');
      }
    } catch {
      /* 质检结论读不到就算了，不阻断 */
    }

    const coverShotPath = await shot(page, `douyin-video-${Date.now()}-cover`);
    if (srcFails.length) {
      warn(
        STEP,
        `封面槽位 src 未变化：${srcFails.join('/')}。两种可能：(a) 平台静默回落默认帧（真失败）；` +
          `(b) 这张封面本来就是当前封面（重跑场景，src 不变是正常的）。` +
          `请目检截图 ${coverShotPath} 确认，**不要盲目重跑**（已填页面重跑会污染表单）。`
      );
    }
    return coverShotPath;
  }

  /** 封面编辑器是否开着（步骤条 / 「上传封面」区任一命中即算开着） */
  const coverEditorOpen = () =>
    page
      .evaluate(() => {
        const step = [...document.querySelectorAll('div')].some((e) => {
          const t = (e.textContent || '').trim();
          const cls = e.className?.toString?.() || '';
          return (t === '设置竖封面' || t === '设置横封面') && cls.includes('step');
        });
        const upload = [...document.querySelectorAll('*')].some((e) => {
          const t = (e.textContent || '').trim();
          return (t === '上传封面' || t.startsWith('上传封面')) && e.getBoundingClientRect().width > 20;
        });
        return step || upload;
      })
      .catch(() => false);

  /**
   * 关掉封面编辑器（封面步失败时调用）。
   * ⚠️ 2026-10-25：封面编辑器是模态框，失败退出时它**还开着** →
   *    后面的合集/自主声明点不到（点空）。所以失败路径必须先把它关掉。
   */
  async function closeCoverEditor(pg) {
    if (!(await coverEditorOpen())) return;
    await pg.keyboard.press('Escape').catch(() => {});
    await humanDelay(1200, 2000, STEP);
    if (await coverEditorOpen()) {
      const pos = await pg
        .evaluate(() => {
          const btn = [...document.querySelectorAll('[class*="close"],[aria-label*="关闭"],[aria-label*="Close"]')].find(
            (e) => {
              const r = e.getBoundingClientRect();
              return r.width > 5 && r.height > 5;
            }
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null);
      if (pos) {
        await pg.mouse.click(pos.x, pos.y, { label: '关闭封面编辑器' });
        await humanDelay(1200, 2000, STEP);
      }
    }
    log(STEP, (await coverEditorOpen()) ? '⚠ 封面编辑器仍开着（可能挡住后面的步骤）—— 请人工关闭' : '封面编辑器已关闭 ✓');
  }

  // ── 9. 双封面（竖 3:4 + 横 4:3）（坑位⑧⑨）─────────────────────────────
  // 为什么排在合集/声明**前面**：封面编辑器是模态框，先做掉，
  // 免得声明弹窗（还没关）盖住封面槽位。
  //
  // ⚠️ 2026-10-25 用户复盘后改：封面步**失败不再 FATAL**。
  //    原来封面一失败就 throw → 后面的「合集 + 自主声明」整段被跳过 →
  //    用户点发布才发现没声明「内容由AI生成」（10-25 期实际发生）。
  //    → 封面是锦上添花，声明是**合规项**：封面失败 → 告警 + 关掉封面编辑器
  //      + 继续把合集/声明做完，最后由收尾护栏读数把关。
  let coverShot = '';
  let coverFailed = false;
  try {
    coverShot = await setCovers();
  } catch (e) {
    coverFailed = true;
    warn(
      STEP,
      `封面步失败：${String(e.message || e).slice(0, 160)} —— ` +
        `继续做合集/自主声明（合规项必达）；禁止自动发布，请人工补封面后发布`
    );
    await closeCoverEditor(page);
  }

  // ── 10. 合集（2026-10-27 换成 lib/douyin-album.mjs 的**真值读数**版）──────
  //  ⚠️ 原来：找「面积最小的同名叶子」→ 点它 → 用 `body.innerText.includes(album)` 判过。
  //     后者是**假阳性**（下拉开着时选项列表里就有这个名字）。
  //     2026-10-27 实测：日志打「合集已选: 每日新闻 ✓」，表单上却是「审美积累」
  //     （另一条发布线的合集）→ 内容进错栏目还静默通过。
  //  现在：读**控件真值** / 点标题 / 点前校验命中同一选项行 / 选完回读真值，不符就抛错。
  let albumErr = null;
  try {
    await selectAlbum(page, album, { step: STEP, foreignAlbums });
  } catch (e) {
    albumErr = e;
    warn(STEP, `合集没选上（先把自主声明做完，最后再报错）：${(e && e.message) || e}`);
  }

  // ── 11. 自主声明「内容由AI生成」（坑位⑪）─────────────────────────────
  const wantDeclare =
    args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : noDeclare || statelessMode
        ? false
        : cfg.bool('douyin', 'self_declare');
  let declarationDialogClosed = true;
  /** 读自主声明读数（视频标注「含AI生成内容」也认） */
  const readDeclare = () =>
    page.evaluate(() => {
      const els = [...document.querySelectorAll('[class*="selectText"]')].filter(
        (x) => x.getBoundingClientRect().width > 0
      );
      const hit = els.find((x) => {
        const t = (x.textContent || '').trim();
        return t === '内容由AI生成' || t === '含AI生成内容';
      });
      if (hit) return (hit.textContent || '').trim();
      return els.length ? (els[0].textContent || '').trim() : '';
    });

  if (!wantDeclare) {
    if (noDeclare) {
      log(STEP, 'noDeclare=true → 本次不勾自主声明（发布前请人工确认）');
    } else if (args.aiGenerated === false || job?.fields?.ai_generated === false) {
      log(STEP, 'ai_generated=false → 显式关闭自主声明，跳过勾选');
    } else if (!statelessMode) {
      cfg.warnSkipped('douyin', 'self_declare', '抖音自主声明（内容由AI生成）');
    }
  } else {
    // [2026-12-17 EP001 实测] 平滑滚动 + 表单重排会让坐标漂移（点空到描述框上），
    // 必须「测量 → 命中校验 → 重测」闭环；3 轮不中改用 DOM click 兜底。
    let dsel = null;
    for (let i = 0; i < 3; i++) {
      dsel = await page.evaluate(() => {
        const el = [...document.querySelectorAll('[class*="selectText"]')].find(
          (x) => (x.textContent || '').trim() === '请选择自主声明'
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!dsel) break;
      const hitOk = await page.evaluate(({ x, y }) => {
        const el = document.elementFromPoint(x, y);
        if (!el) return false;
        const s = (el.className || '').toString() + (el.textContent || '');
        return /selectText|自主声明/.test(s);
      }, { x: dsel.x, y: dsel.y });
      if (hitOk) break;
      log(STEP, '声明入口坐标漂移（第 ' + (i + 1) + ' 次），重测');
      await humanDelay(800, 1400, STEP);
      dsel = null;
    }
    if (dsel === null) {
      // 坐标始终不中 → DOM click 兜底（绕过 hit-test，直接触发元素事件）
      const domClicked = await page.evaluate(() => {
        const el = [...document.querySelectorAll('[class*="selectText"]')].find(
          (x) => (x.textContent || '').trim() === '请选择自主声明'
        );
        if (!el) return false;
        el.click();
        return true;
      });
      if (domClicked) {
        log(STEP, '声明入口已用 DOM click 兜底触发');
        dsel = { x: 0, y: 0, dom: true };
      }
    }
    if (!dsel) {
      const cur = await readDeclare();
      if (cur === '内容由AI生成' || cur === '含AI生成内容') {
        log(STEP, `自主声明已设置过（${cur}），跳过`);
      } else {
        warn(STEP, '未找到自主声明入口（请选择自主声明），请人工核对');
      }
    } else {
      if (!dsel.dom) await page.mouse.click(dsel.x, dsel.y, { label: '打开自主声明' });
      await humanDelay(1500, 2500, STEP);
      // [2026-12-17 EP001 实测] 点击可能被遮罩吞掉 → elementFromPoint 留证
      {
        const hit = await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y);
          return el
            ? { tag: el.tagName, cls: (el.className || '').toString().slice(0, 50), t: (el.textContent || '').trim().slice(0, 14) }
            : null;
        }, { x: dsel.x, y: dsel.y });
        log(STEP, '声明入口坐标命中: ' + JSON.stringify(hit));
        const dumpDecl = await page.evaluate(() => {
          const mods = [...document.querySelectorAll('[class*="modal"],[class*="Modal"],.semi-modal')]
            .filter((e) => e.offsetParent && e.getBoundingClientRect().width > 100);
          const m = mods[mods.length - 1];
          if (!m) return { modal: false };
          const leaves = [...m.querySelectorAll('div,li,span,label')]
            .filter((e) => {
              const r = e.getBoundingClientRect();
              return e.children.length <= 1 && r.width > 5 && (e.textContent || '').trim().length > 0 && (e.textContent || '').trim().length < 20;
            })
            .slice(0, 15)
            .map((e) => ({ t: (e.textContent || '').trim(), cls: (e.className || '').toString().slice(0, 40) }));
          return { modal: true, leaves };
        });
        log(STEP, '自主声明弹窗 dump: ' + JSON.stringify(dumpDecl));
      }
      // ⚠️ 2026-11-02 实测：抖音自主声明弹窗**渲染慢 + 文案有变体** → 单次查找直接抛。
      //   修：① 轮询等待（最多 ~12s）；② 文案归一化 + 变体匹配；③ 兜底找弹窗里的 radio。
      let opt = null;
      for (let i = 0; i < 6 && !opt; i++) {
        opt = await page.evaluate(() => {
          const norm = (s) => (s || '').replace(/\s+/g, '');
          const WANT = ['内容由AI生成', '含AI生成内容', 'AI生成内容'];
          const isWant = (t) => {
            const n = norm(t);
            if (!n) return false;
            if (WANT.some((w) => norm(w) === n)) return true;
            if (n.includes('AI生成') && n.includes('内容') && n.length <= 24) return true;
            // [2026-12-17 EP001 实测] 放宽：含「AI」+含「生成」的短文本也认（文案变体兜底）
            return n.includes('AI') && n.includes('生成') && n.length <= 20;
          };
          let best = null;
          for (const el of document.querySelectorAll('div,li,span,a,label')) {
            const t = (el.textContent || '').trim();
            if (!isWant(t)) continue;
            if (el.children.length > 0) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 5 || r.height <= 5) continue;
            const area = r.width * r.height;
            if (!best || area < best.area) best = { x: r.x + r.width / 2, y: r.y + r.height / 2, area, text: t };
          }
          return best;
        });
        if (!opt) await humanDelay(900, 1600, STEP);
      }
      if (!opt) {
        opt = await page.evaluate(() => {
          const radios = [...document.querySelectorAll('input[type=radio]')].filter((r) => {
            const host = r.closest('label') || r.parentElement;
            const l = ((host && host.textContent) || '').replace(/\s+/g, '');
            return l.includes('AI生成');
          });
          const r0 = radios[0];
          if (!r0) return null;
          r0.scrollIntoView({ block: 'center' });
          const rc = r0.getBoundingClientRect();
          return { x: rc.x + rc.width / 2, y: rc.y + rc.height / 2, area: 0, text: 'radio' };
        });
        if (opt) warn(STEP, '「内容由AI生成」选项文本没匹配上 → 改点弹窗里的 radio');
      }
      if (!opt) throw new Error('「内容由AI生成」声明选项未找到（已轮询 ~12s + radio 兜底）');
      await page.mouse.click(opt.x, opt.y, { label: '勾选AI生成声明' });
      await humanDelay(900, 1800, STEP);

      // ⚠️ 坑位⑪：选完单选**还必须点「确定」**把声明弹窗关掉，
      //    否则弹窗一直遮着页面（简介、话题、发布按钮都点不到）。
      const checkDeclClosed = () =>
        page.evaluate(() => {
          const candidates = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')];
          return !candidates.some((el) => {
            const r = el.getBoundingClientRect();
            const text = (el.textContent || '').replace(/\s+/g, '');
            return r.width > 0 && r.height > 0 && text.includes('对作品内容添加声明');
          });
        }).catch(() => false);
      const findDeclConfirm = () =>
        page.evaluate(() => {
          const dialogs = [
            ...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal'),
          ].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 100 && r.height > 50 && (el.textContent || '').includes('对作品内容添加声明');
          });
          const scopes = [...dialogs.reverse(), document];
          for (const sc of scopes) {
            if (!sc) continue;
            const btn = [...sc.querySelectorAll('button')].find(
              (b) =>
                (b.textContent || '').trim() === '确定' &&
                b.getBoundingClientRect().width > 0 &&
                b.getBoundingClientRect().height > 0
            );
            if (btn) {
              btn.scrollIntoView({ block: 'center', inline: 'center' });
              const r = btn.getBoundingClientRect();
              const inView = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, inView };
            }
          }
          return null;
        });
      const confirm = await findDeclConfirm();
      if (!confirm) {
        declarationDialogClosed = false;
        warn(STEP, '未找到声明弹窗的「确定」按钮 —— 弹窗可能还开着，会挡住发布，请人工关闭');
      } else {
        if (confirm.inView) {
          await page.mouse.click(confirm.x, confirm.y, { label: '确认声明' });
          await humanDelay(900, 1600, STEP);
        }
        declarationDialogClosed = await checkDeclClosed();
        if (!declarationDialogClosed) {
          // 窄视口下弹窗底部按钮可能被裁切 → 直接用 DOM click 关闭声明弹窗
          await page.evaluate(() => {
            const dialogs = [
              ...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal'),
            ].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 100 && r.height > 50 && (el.textContent || '').includes('对作品内容添加声明');
            });
            const sc = dialogs[dialogs.length - 1] || document;
            const btn = [...sc.querySelectorAll('button')].find(
              (b) => (b.textContent || '').trim() === '确定' && b.getBoundingClientRect().width > 0
            );
            if (btn) btn.click();
          });
          await humanDelay(900, 1600, STEP);
          declarationDialogClosed = await checkDeclClosed();
        }
        if (declarationDialogClosed) log(STEP, '声明弹窗已关闭并复核 ✓');
        else warn(STEP, '已点击声明确认，但弹窗仍可见；声明尚未完成');
      }
      const val = await readDeclare();
      log(
        STEP,
        val === '内容由AI生成' || val === '含AI生成内容'
          ? `自主声明: ${val} ✓`
          : `⚠ 自主声明状态异常（读数: ${val}），请人工核对`
      );
    }
  }

  // 合集失败处理：跨线串味（命中其它发布线合集）属于硬红线必须抛错；
  // 账号里尚未新建的目标合集则记为告警并继续交人（不阻断已填好的视频/标题/封面/声明，自动发布仍会被拦截）。
  if (albumErr) {
    const albumMsg = String((albumErr && albumErr.message) || albumErr);
    const isCrossLineCollision = /跨线|其它发布线|别的线|foreign/i.test(albumMsg);
    if (isCrossLineCollision || autoPublish) {
      throw albumErr;
    }
    warn(STEP, `合集「${album}」未选上（账号中尚无该合集或未命中）：${albumMsg} —— 记为待人工补选并继续交人`);
  }

  // ── 12. 收尾护栏：自主声明 + 合集读数（坑位⑫）────────────────────────
  // 合集读数改成**控件真值**（原来也是 `body.innerText.includes` 的假阳性判据）
  let albumSet = false;
  if (album && !albumErr) {
    const chk = await assertAlbum(page, album, { step: STEP, foreignAlbums });
    albumSet = chk.ok === true;
  }
  const decRead = await readDeclare().catch(() => '');
  const declarationConfirmed =
    !wantDeclare ||
    (declarationDialogClosed && (decRead === '内容由AI生成' || decRead === '含AI生成内容'));
  if (decRead === '内容由AI生成' || decRead === '含AI生成内容') {
    log(STEP, `自主声明读数 ✓（${decRead}）`);
  } else {
    warn(STEP, `自主声明未设置（读数: ${decRead || '空'}）—— 发布前请人工补选「内容由AI生成」`);
  }
  if (!album) {
    log(STEP, '合集读数跳过（platforms.douyin.album 未配置，无从核对）');
  } else if (albumSet) {
    log(STEP, `合集读数 ✓（${album}，控件真值）`);
  }

  // ── 13. 契约：停「发布」前 ───────────────────────────────────────────
  const pub = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '发布' && b.getBoundingClientRect().width > 0
    );
    return el ? { w: Math.round(el.getBoundingClientRect().width) } : null;
  });
  log(STEP, pub ? `「发布」按钮存在（w=${pub.w}，**未点击**）` : '未找到「发布」按钮 —— 请人工核对页面');
  if (coverShot) log(STEP, `封面截图: ${coverShot}`);
  if (topicRes.notInLib.length) {
    log(STEP, `跳过 ${topicRes.notInLib.length} 个话题（抖音话题库里没有）: ${topicRes.notInLib.join('/')}`);
  }
  if (topicRes.notLanded.length) {
    log(STEP, `另有 ${topicRes.notLanded.length} 个话题库里有点但没落成 chip: ${topicRes.notLanded.join('/')}`);
  }
  if (topicRes.overLimit.length) {
    log(
      STEP,
      `另有 ${topicRes.overLimit.length} 个话题未填（已达抖音上限 ${TOPIC_MAX} 个）: ${topicRes.overLimit.join('/')}`
    );
  }
  log(STEP, `话题 chip: ${topicRes.chips} 个落地`);

  // ── 12.5 防未授权默认联发（「同时发布」必须保持关闭，Appendix B 红线）──────
  const readVideoSyncState = () =>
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
      .catch(() => ({ found: false, wasChecked: false }));
  let syncRes = await readVideoSyncState();
  if (syncRes.wasChecked && syncRes.x) {
    await page.mouse.click(syncRes.x, syncRes.y, { label: '关闭默认同时发布' });
    await humanDelay(400, 800, STEP);
    syncRes = await readVideoSyncState();
    if (!syncRes.wasChecked) {
      log(STEP, '已关闭未授权默认「同时发布」开关 ✓');
    } else {
      warn(STEP, '⚠ 「同时发布」关闭后复核仍为开态 —— 请人工在页面里关掉再发布');
      driverRisks.push(risk('blocker', 'same_publish_bounced', 'same_publish', '「同时发布」关闭后复核仍开 → cleanForAuto=false，请人工关闭'));
    }
  }

  // ── 12.55 发布设置字段组（R11-05，R10 data/douyin-video-publish-form.json 证据）────
  // 读：同时发布组 / 谁可以看 / 保存权限 / 发布时间 / 试看 / 付费开关（只读）。
  // 写：仅 allow_download 显式给值时按需点（先读后点）；same_publish=true 不实现（unverified）；
  //     trial / paid_switch 属付费类，只读不碰；location 显式给值才动，选不中如实 unverified。
  let publishSettingsRead = null;
  let allowDownloadApplied = null;
  let locationApplied = null;
  // 定时发布状态（v2.7.0 W1-②）：具体时刻 → 真填写；定时稿**绝不自动提交**（交人工点最后的「定时发布」）
  let scheduleRequested = false;
  let scheduleSet = false;
  let scheduleFailed = false;
  {
    const readPublishSettings = () =>
      page.evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        // Semi Design：radio 文本叶子 → 上溯找带 input 的容器（R10 实测 checks 以 checkbox 形态出现）
        const stateOf = (text) => {
          const leaf = [...document.querySelectorAll('*')].find(
            (el) =>
              el.childElementCount === 0 &&
              (el.textContent || '').trim() === text &&
              visible(el)
          );
          if (!leaf) return null;
          let row = leaf.parentElement;
          for (let d = 0; d < 8 && row && row !== document.body; d++) {
            const inps = [...row.querySelectorAll('input[type="checkbox"], input[type="radio"]')];
            if (inps.length) {
              const inp = inps[0];
              const rect = leaf.getBoundingClientRect();
              return {
                checked: Boolean(inp.checked) || /checked|active/i.test(String(row.className || '')),
                x: rect.x + rect.width / 2,
                y: rect.y + rect.height / 2,
              };
            }
            row = row.parentElement;
          }
          return null;
        };
        const checkByLabel = (text) => {
          // R11-D9（R10 页面数据）：付费开关文案是「提示：打开付费开关，用户需付费才可观看视频」——
          // 旧 startsWith 匹配恒落空（读数 null）。改**包含**匹配（长度窗放宽），并兼容
          // Semi Design 开关（div.semi-switch > input.semi-switch-native-control）没有
          // checkbox 可查时按 switch class 读态。
          const leaf = [...document.querySelectorAll('*')].find(
            (el) =>
              el.childElementCount === 0 &&
              (el.textContent || '').trim().includes(text) &&
              (el.textContent || '').trim().length <= text.length + 40 &&
              visible(el)
          );
          if (!leaf) return null;
          let row = leaf.parentElement;
          for (let d = 0; d < 8 && row && row !== document.body; d++) {
            const inps = [...row.querySelectorAll('input[type="checkbox"]')];
            if (inps.length) return { checked: Boolean(inps[0].checked) };
            const sw = [...row.querySelectorAll('.semi-switch, [class*="switch"]')].filter(visible)[0];
            if (sw) {
              const inp = sw.querySelector('input');
              return {
                checked: inp ? Boolean(inp.checked) : /checked|semi-switch-checked/i.test(String(sw.className || '')),
              };
            }
            row = row.parentElement;
          }
          return null;
        };
        return {
          syncOff: stateOf('不同时发布'),
          syncOn: stateOf('同时发布到'),
          visibilityPublic: stateOf('公开'),
          visibilityFriends: stateOf('好友可见'),
          visibilitySelf: stateOf('仅自己可见'),
          allowDownload: stateOf('允许'),
          forbidDownload: stateOf('不允许'),
          trialOff: stateOf('无试看'),
          trialOn: stateOf('有试看'),
          paidSwitch: checkByLabel('打开付费开关'),
        };
      });
    // P0 Skip-Unset：5 个发布设置字段全部未给值 → 免全量 DOM 扫描（上方各字段分支本就
    // 按「显式给值才动」走 skipped_unset，唯一无条件开销就是这次全量读）。
    const anyScanVal = (v) => v !== undefined && v !== null && String(v) !== '';
    const needSettingsScan =
      anyScanVal(args.visibility) ||
      anyScanVal(args.allowDownload) ||
      anyScanVal(args.trial) ||
      anyScanVal(args.location) ||
      anyScanVal(args.scheduleAt) ||
      args.samePublish === true ||
      args.samePublish === 'true';
    publishSettingsRead = needSettingsScan ? await readPublishSettings() : null;
    if (!needSettingsScan) {
      // P0 Skip-Unset 快速通道（2026-12-26，审计 §2.2-1）：visibility/allow_download/trial/
      // location 全未给值且 same_publish 不为 true → 跳过整段发布设置 DOM 扫描（零扫描零写）。
      // 安全协议核实（任务边界）：「默认误开 same_publish」的最小检测是 12.5
      // closeSyncPublishSwitch（读态 + 仅误开才点关，Appendix B 红线）——无条件保留，已跑过；
      // 付费开关平台默认未勾、未开通付费账号整块 display:none（D9 探针 douyin-media-probe §D9），
      // 不扫描也就没有 trialOff=null 的假盲区告警；显式传值时走完整核验与回读，口径不变。
      log(STEP, '发布设置 5 项（visibility/allow_download/trial/location/same_publish=true）全部未给值 → 跳过发布设置 DOM 扫描与写操作（skip-unset 快速通道；same_publish 防误开兜底已在 12.5 无条件跑过）');
    } else {
      log(
        STEP,
        '发布设置读数（R11）：' +
          JSON.stringify({
            syncOff: publishSettingsRead?.syncOff?.checked ?? null,
            visibilityPublic: publishSettingsRead?.visibilityPublic?.checked ?? null,
            visibilityFriends: publishSettingsRead?.visibilityFriends?.checked ?? null,
            visibilitySelf: publishSettingsRead?.visibilitySelf?.checked ?? null,
            allowDownload: publishSettingsRead?.allowDownload?.checked ?? null,
            trialOff: publishSettingsRead?.trialOff?.checked ?? null,
            paidSwitch: publishSettingsRead?.paidSwitch?.checked ?? null,
          })
      );
      if (publishSettingsRead?.paidSwitch?.checked) {
        warn(STEP, '⚠ 付费开关为勾选态（契约只读禁止写入，默认应未勾）—— 发布前请人工确认取消');
      }
      // R11-D9 假盲区消除（P0，2026-12-26；探针 douyin-media-probe §D9 实锤）：未开通付费
      // 账号的试看/付费块整体 display:none —— trialOff/paidSwitch 双 null 不是「盲区」而是
      // 「平台隐藏门控」。只读探测（绝不点击隐藏控件）：叶子存在但不可见且上溯有 display:none
      // 祖先 → 输出结构化 hidden_gated_block 证据，替代吓人的盲区告警；叶子真不存在才告警。
      if (!publishSettingsRead?.trialOff || !publishSettingsRead?.paidSwitch) {
        const hiddenProbe = await page
          .evaluate(() => {
            const probe = (text) => {
              const leaf = [...document.querySelectorAll('*')].find(
                (el) => el.childElementCount === 0 && (el.textContent || '').trim() === text
              );
              if (!leaf) return { present: false };
              if (leaf.offsetParent !== null) return { present: true, visible: true };
              let row = leaf.parentElement;
              for (let d = 0; d < 8 && row && row !== document.body; d++) {
                const cs = getComputedStyle(row);
                if (cs.display === 'none' || cs.visibility === 'hidden' || row.getAttribute('aria-hidden') === 'true') {
                  return {
                    present: true,
                    visible: false,
                    gated: true,
                    gate: { tag: row.tagName, cls: String(row.className || '').slice(0, 60), display: cs.display, visibility: cs.visibility, ariaHidden: row.getAttribute('aria-hidden') },
                  };
                }
                row = row.parentElement;
              }
              return { present: true, visible: false, gated: false };
            };
            return { trialOff: probe('无试看'), paid: probe('打开付费开关') };
          })
          .catch(() => null);
        const gated =
          hiddenProbe &&
          ((hiddenProbe.trialOff && hiddenProbe.trialOff.present && hiddenProbe.trialOff.gated === true) ||
            (hiddenProbe.paid && hiddenProbe.paid.present && hiddenProbe.paid.gated === true));
        if (gated) {
          log(STEP, '试看/付费块隐藏态探测（D9）hidden_gated_block=' + JSON.stringify(hiddenProbe) + ' —— 容器 display:none（账号未开通付费，平台隐藏整块），非危险盲区，不告警不点击');
        } else {
          warn(
            STEP,
            `⚠ 试看/付费开关未读到（trialOff=${publishSettingsRead?.trialOff ? '读到' : 'null'}，paidSwitch=${publishSettingsRead?.paidSwitch ? '读到' : 'null'}；隐藏态探测=${JSON.stringify(hiddenProbe)}）—— 危险态侦测有盲区，发布前请人工确认「无试看」已选且付费开关未勾`
          );
        }
      }
    }

    // same_publish：false/缺省 = 保持「不同时发布」（12.5 已兜底关掉误开）；true 不实现。
    // R11-D8：expected/actual 统一用**目标布尔**口径（actual=「同时发布开关此刻开着吗」），
    // 旧版传 `!syncOn?.checked`，读数为 null 时会算出 actual:true，看起来像不一致（R11-05 实测）。
    if (args.samePublish === true || args.samePublish === 'true') {
      fieldsReport.unverified('same_publish', job?.field_sources?.same_publish || 'args', true, 'same_publish_true_not_implemented（同时发布目标属 owner 业务，驱动只保证默认关）');
    } else {
      const syncNowOn = publishSettingsRead?.syncOn
        ? Boolean(publishSettingsRead?.syncOn?.checked)
        : Boolean(syncRes.wasChecked);
      const syncKnown = Boolean(publishSettingsRead?.syncOn) || Boolean(syncRes.found);
      const syncEvidence = publishSettingsRead?.syncOn
        ? `syncOn 读数=${publishSettingsRead.syncOn.checked ? '开' : '关'}`
        : syncRes.found
          ? `12.5 复核读数=${syncRes.wasChecked ? '开' : '关'}`
          : 'syncOn 未读到（12.5 防误开兜底已跑）';
      if (syncNowOn) {
        fieldsReport.failed('same_publish', job?.field_sources?.same_publish || 'default', false, syncNowOn, 'same_publish_bounced');
      } else if (args.samePublish === false && !syncKnown) {
        fieldsReport.unverified('same_publish', job?.field_sources?.same_publish || 'args', false, 'same_publish_control_not_found');
      } else {
        fieldsReport.applied('same_publish', job?.field_sources?.same_publish || 'default', false, syncNowOn, `不同时发布（默认态，12.5 已防误开；${syncEvidence}）`);
      }
    }
    // allow_download：显式给值 → 先读后点 + 复核；缺省 = skipped
    const wantDownload = args.allowDownload === undefined || args.allowDownload === null ? null : Boolean(args.allowDownload);
    if (wantDownload !== null) {
      const target = publishSettingsRead && (wantDownload ? publishSettingsRead.allowDownload : publishSettingsRead.forbidDownload);
      if (!target) {
        fieldsReport.unverified('allow_download', job?.field_sources?.allow_download || 'args', wantDownload, 'radio_not_found（页面改版？）');
      } else if (target.checked) {
        allowDownloadApplied = wantDownload;
        fieldsReport.applied('allow_download', job?.field_sources?.allow_download || 'args', wantDownload, wantDownload, 'already_at_target（先读后免点）');
      } else {
        const radioClicked = await clickVerified(page, {
          locate: async () => {
            const fresh = await readPublishSettings();
            const t = wantDownload ? fresh?.allowDownload : fresh?.forbidDownload;
            if (!t || !t.x) return null;
            return { x: t.x, y: t.y, w: 60, h: 22 };
          },
          want: {},
          center: true,
          settleMs: 300,
          label: `保存权限=${wantDownload ? '允许' : '不允许'}`,
          log: (_tag, msg) => log(STEP, msg),
        });
        if (!radioClicked.ok) {
          fieldsReport.unverified('allow_download', job?.field_sources?.allow_download || 'args', wantDownload, `click_unverified（${radioClicked.why || ''}）`);
        } else {
          await humanDelay(600, 1000, STEP);
          const after = await readPublishSettings();
          const got = wantDownload ? after?.allowDownload?.checked : after?.forbidDownload?.checked;
          if (got) {
            allowDownloadApplied = wantDownload;
            fieldsReport.applied('allow_download', job?.field_sources?.allow_download || 'args', wantDownload, wantDownload, 'clicked_and_verified');
          } else {
            fieldsReport.unverified('allow_download', job?.field_sources?.allow_download || 'args', wantDownload, 'click_not_verified');
          }
        }
      }
    } else {
      fieldsReport.skippedUnset('allow_download', 'unset');
    }
    // visibility（R16-A）：谁可以看 radio（公开/好友可见/仅自己可见），显式给值才动。
    // 默认=公开（探针 douyin-media-probe §1）；写路径走 lib/form-controls.mjs
    // setDouyinVisibilityRadio（clickVerified 版：先读后点 + 回读 input.checked 唯一真信号
    // —— label/svg 类与 HTML checked attribute 恒定不可信；选仅自己可见无二次确认弹窗）。
    if (args.visibility !== undefined && args.visibility !== null) {
      const visRes = await setDouyinVisibilityRadio(page, args.visibility, {
        step: STEP,
        fieldsReport,
        srcOf: (f) => job?.field_sources?.[f] || 'args',
      });
      if (visRes.ok) log(STEP, `谁可以看=${visRes.label} ✓（${visRes.via}）`);
    } else {
      fieldsReport.skippedUnset('visibility', 'unset');
    }
    // trial / paid_switch：付费类只读，显式给值如实 unverified。
    // R11-D9：reason 用**真实读数**说话 —— trialOff 未读到（null）就写「未读到」，
    // 不再断言「页面默认 无试看」（旧文案在读数缺失时掩盖了危险态侦测盲区）。
    if (args.trial !== undefined && args.trial !== null) {
      const trialRead = publishSettingsRead?.trialOff;
      const paidRead = publishSettingsRead?.paidSwitch;
      const why = trialRead
        ? `trial_read_only_in_r11（付费相关只读；页面读数 trialOff.checked=${Boolean(trialRead.checked)}，paidSwitch=${paidRead ? String(Boolean(paidRead.checked)) : '未读到'}）`
        : 'trial_read_only_in_r11（付费相关只读；读数未读到（trialOff=null，radio/开关未渲染或改版）—— 不默认断言「无试看」，发布前请人工确认试看与付费开关状态）';
      fieldsReport.unverified('trial', job?.field_sources?.trial || 'args', args.trial, why);
    } else {
      fieldsReport.skippedUnset('trial', 'unset');
    }
    // location：显式给值才动
    // D2（R15 探针 2026-12-25 实锤）：控件已换 Semi Design Select（行祖先 8 层内无任何
    //   input，未打开态只有 placeholder SPAN「输入地理位置」）→ 旧「叶子→祖先找 input」
    //   判据恒 location_input_not_found。整段逻辑抽到 lib/form-controls.mjs
    //   setDouyinLocationSelect（Semi Select 定位 + filterable 过滤 + POI 名头词候选匹配
    //   + 回读确认；候选格式不符 → 如实 unverified 并附候选样本，不猜相似地名）。
    const wantLoc = args.location !== undefined && args.location !== null ? String(args.location).trim() : '';
    if (wantLoc) {
      const locRes = await setDouyinLocationSelect(page, wantLoc, {
        step: STEP,
        fieldsReport,
        srcOf: (f) => job?.field_sources?.[f] || 'args',
      });
      if (locRes.ok) {
        log(STEP, `位置已设（${locRes.tier || 'poi'} 匹配）：${locRes.text}`);
        locationApplied = locRes.text;
      }
    } else {
      fieldsReport.skippedUnset('location', 'unset');
    }
    // 发布时间（v2.7.0 W1-②：**具体时刻 → 真填写**，review 模式也填）：
    //   · 具体时刻字符串 → lib/douyin-schedule.mjs 的 resolveScheduleAt（守 ≥2h、≤14d 窗口）→ selectSchedule 真填 + 回读
    //     → 停在「定时发布」按钮前交人工点最后的提交（**绝不自动点**）
    //   · true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（切定时 → 验面板 → 恢复立即发布）
    //   · 缺省 / false → skip-unset（零触碰）
    const wantVideoSched = args.scheduleAt;
    const schedSrc = job?.field_sources?.schedule_at || 'args';
    const schedMode = classifyScheduleSpec(wantVideoSched).mode;
    if (schedMode === SCHEDULE_MODE.READONLY) {
      const sv = await verifyDouyinSchedule(page, { step: STEP });
      if (sv.ok) {
        fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', String(wantVideoSched), 'verified_readonly', sv.defaultAt);
      } else {
        warn(STEP, `抖音视频定时发布只读校验未通过：${sv.reason || 'unknown'}`);
        fieldsReport.unverified('schedule_at', job?.field_sources?.schedule_at || 'args', String(wantVideoSched), sv.reason || 'verify_failed');
      }
    } else if (schedMode === SCHEDULE_MODE.FILL) {
      scheduleRequested = true;
      const fr = await fillDouyinSchedule(page, String(wantVideoSched), {
        step: STEP,
        now: new Date(),
        minAheadMin: 120,
        maxAheadMin: 20160,
      });
      if (fr.ok) {
        log(STEP, `定时发布已填入「${fr.target}」并回读一致（${fr.minutesAhead} 分钟后）→ 停在「定时发布」按钮前交人工点`);
        fieldsReport.applied('schedule_at', schedSrc, fr.target, fr.value);
        scheduleSet = true;
      } else {
        warn(STEP, `定时发布时间没设上：${fr.reason} —— 请人工在页面里设置（**不会降级为立即发布**）`);
        fieldsReport.failed('schedule_at', schedSrc, fr.target || String(wantVideoSched), fr.value || null, fr.code || 'schedule_fill_failed');
        scheduleFailed = true;
      }
    } else {
      fieldsReport.skippedUnset('schedule_at', 'unset');
    }
  }

  // ── 12.6 扩展信息 → 视频章节「智能生成」（2026-12-19 用户需求：点「智能章节」→「智能生成」→「知道了」后台异步生成，不阻塞发布）──
  const wantAutoChapters = args.autoChapters === true || args.autoChapters === 'true';
  let chaptersTriggered = false;
  let chaptersNote = '';
  if (wantAutoChapters) {
    try {
      const chEntry = await page.evaluate(() => {
        const hits = [...document.querySelectorAll('div, span, button, a')].filter((el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return r.width > 24 && r.height > 14 && /智能章节已上线|智能生成|添加章节/.test(t) && t.length < 36;
        });
        hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        const h = hits[0];
        if (!h) return null;
        h.scrollIntoView({ block: 'center', inline: 'center' });
        const r = h.getBoundingClientRect();
        return { text: h.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!chEntry) {
        chaptersNote = 'chapter_entry_not_found';
        log(STEP, '视频章节入口未出现（短视频可能不展示智能章节）→ 跳过');
      } else {
        await page.mouse.click(chEntry.x, chEntry.y, { label: '打开抖音视频章节' });
        await humanDelay(1200, 1800, STEP);
        // 在章节面板/弹窗里点「智能生成」
        const genBtn = await page.evaluate(() => {
          const cands = [...document.querySelectorAll('button, [role="button"], div, span')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return r.width > 30 && r.height > 18 && el.children.length <= 2 && /^(智能生成|一键生成|开始智能生成|AI智能生成)$/.test(t) && !el.disabled;
          });
          cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          const b = cands[0];
          if (!b) return null;
          b.scrollIntoView({ block: 'center', inline: 'center' });
          const r = b.getBoundingClientRect();
          return { text: b.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        if (genBtn) {
          await page.mouse.click(genBtn.x, genBtn.y, { label: `点视频章节「${genBtn.text}」` });
          await humanDelay(1200, 1800, STEP);
          chaptersTriggered = true;
          chaptersNote = genBtn.text;
        }
        // 若弹出「知道了」异步提示框，点击「知道了」关闭遮罩，让后台继续生成且不阻挡发布
        for (let k = 0; k < 4; k++) {
          const ackBtn = await page.evaluate(() => {
            const cands = [...document.querySelectorAll('button, [role="button"], div, span')].filter((el) => {
              const t = (el.textContent || '').trim();
              const r = el.getBoundingClientRect();
              return r.width > 30 && r.height > 18 && el.children.length <= 1 && /^(知道了|我知道了|好的|确定)$/.test(t) && !el.disabled;
            });
            cands.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const b = cands[0];
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { text: b.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
          });
          if (ackBtn) {
            await page.mouse.click(ackBtn.x, ackBtn.y, { label: `关闭智能章节提示「${ackBtn.text}」` });
            await humanDelay(600, 900, STEP);
            chaptersTriggered = true;
            chaptersNote = (chaptersNote ? chaptersNote + '→' : '') + ackBtn.text;
            break;
          }
          await humanDelay(500, 800, STEP);
        }
        // 若章节抽屉仍在，按 Escape 收起避免挡住发布按钮
        await page.keyboard.press('Escape').catch(() => {});
        await humanDelay(400, 600, STEP);
        if (chaptersTriggered) {
          log(STEP, `视频章节「智能生成」已触发并后台生成中 ✓（${chaptersNote}）`);
        } else {
          chaptersNote = 'smart_gen_btn_not_found';
          warn(STEP, '已点开视频章节但未找到「智能生成」按钮（可能时长/权限限制），可人工在扩展信息里触发');
        }
      }
    } catch (e) {
      chaptersNote = String(e?.message || e).slice(0, 80);
      warn(STEP, `视频章节智能生成异常（${chaptersNote}），不影响发布`);
    }
  }

  const shotPath = await shot(page, `douyin-video-${Date.now()}-ready`);

  // 自动发布只在核验清单干净时点（封面没落上 / 声明没回读到 / 合集没选上 → 清单不干净 → 交人）。
  // 这里先算出来只为打日志和决定意向文件的 endpoint；真正的闸门在 commitPublish（闸门⓪）。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: [...(Array.isArray(args.risks) ? args.risks : []), ...driverRisks],
    expectedFields: ['title', 'body_file', 'tags', 'video', 'cover', 'collection', 'ai_generated', 'auto_chapters', 'same_publish', 'visibility', 'allow_download', 'trial', 'location', 'schedule_at'],
    // 没给封面 = 清单不干净：自动发布的槽位也交人（封面是发出去的东西的一部分，不让平台随手挑一帧）
    requiredFields: ['cover'],
    spaceId: task.spaceId,
    spaceName,
    record: () =>
      recordDouyinVideoFields(fieldsReport, {
        job,
        args,
        title,
        hasTitleField,
        titleReadback,
        descText,
        descReadbackLen,
        tagsSource,
        topicTags,
        topicRes,
        videoFile,
        coverFailed,
        coverFile,
        coverAltFile,
        album,
        albumSet,
        wantDeclare,
        declarationConfirmed,
        declarationDialogClosed,
        decRead,
        wantAutoChapters,
        chaptersTriggered,
        chaptersNote,
      }),
  });
  const report = finish.report();
  // 定时稿**绝不自动提交**：填了定时就交人工点最后的「定时发布」（红线：永不点定时发布的最终提交）
  const allowAutoHere = autoPublish && report.cleanForAuto && !scheduleRequested;
  if (autoPublish && !report.cleanForAuto) {
    for (const r of report.reasons) warn(STEP, `不自动发布：${r} —— 已改为人工交接`);
  }
  if (scheduleRequested) {
    warn(STEP, scheduleSet ? '定时发布已填入 → 定时稿交人工点最后的「定时发布」，不自动提交' : '定时排期失败 → 交人工处理（**不会降级为立即发布**）');
  }

  console.log('');
  console.log('════════════════════════════════════════');
  console.log(
    scheduleFailed
      ? 'STATUS: 定时排期失败（不降级为立即发布），停在「发布」前等待用户人工处理'
      : scheduleSet
        ? 'STATUS: 定时发布已填入，停在「定时发布」前等待用户人工点击'
        : allowAutoHere
          ? 'STATUS: 准备自动提交发布'
          : 'STATUS: 已停在「发布」前，等待用户人工点击'
  );
  console.log(`  spaceId : ${task.spaceId}`);
  if (job?.receipt_file) {
    writeIntentAtomic(job.receipt_file.replace(/.receipt.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: args.slot || 'douyin-video',
      endpoint: allowAutoHere ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready', scheduleSet, scheduleFailed });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log(`  核验    : ${report.cleanForAuto ? '干净 ✓' : report.reasons.join('；')}`);
  console.log('════════════════════════════════════════');

  if (allowAutoHere) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'douyin-video',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: bodyNorm,
      probe: Boolean(args.publishProbe || args['publish-probe']),
      report,
      finish: finish.fromCommit,
      markSideEffect,
      log,
      warn,
    });
  } else {
    finish('ready', { handoff: true, scheduleSet, scheduleFailed }, true);
    if (handoff) {
      await task.handOff();
      console.log(
        scheduleSet
          ? '已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「定时发布」。'
          : '已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。'
      );
    }
  }
  // **不调用 task.finish()** —— finish 会关掉 space 及其所有页面，用户就点不到了。
}, { step: STEP });

