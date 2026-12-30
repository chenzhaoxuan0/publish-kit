// platforms/douyin-article.mjs — 抖音**长文**（文章）通道（ego lite 填单）
//
// ── 它和 platforms/douyin.mjs（图文）/ douyin-video.mjs（视频）的不同 ─────
//   douyin.mjs        抖音**图文**（图集 + 标题 + 话题）—— 独立表单
//   douyin-video.mjs  抖音**视频投稿** —— 又一张表单
//   douyin-article.mjs 抖音**文章**（长正文 + 头图 + 封面 + 话题 + 配乐）—— 第三张
//   → 三者**不共用脚本、不共用空间**：串了会把长稿填进图集（发不出去）。
//
// ── 平台形态（2026-12-08 真机实测）─────────────────────────────────────
//   入口   creator.douyin.com/creator-micro/content/upload
//          → 「发布文章」tab → 落地页「抖音等你大作文章」→ 点「我要发文」
//          → https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new
//   ⚠ 「发布文章」不是 button/a，是 div.tab-item-<hashed>（Semi Design）
//     → **不要硬编码 class 名**，按 textContent 精确匹配 + 叶子元素 + 面积最小取。
//   标题   input.semi-input，placeholder「请输入文章标题，最多不超过30个字」0/30
//   摘要   input.semi-input，placeholder「添加内容摘要或文章精彩部分吸引用户阅读，最多不超过30个字」0/30
//   正文   div.tiptap.ProseMirror（父 .editor-DoqDrA），计数器 0/20000
//   头图   「点击上传图片」／「AI 配图」
//   封面   「点击上传封面图」**（标了 *，必填）**
//   话题   「# 点击添加话题」0/5
//   发布设置 谁可以看（公开/好友可见/仅自己可见）、发布时间（立即/定时）→ **不猜**
//   按钮   「发布」「暂存离开」→ 「发布」是真正的发布入口
//
// ── 为什么只有浏览器通道（没有 API）─────────────────────────────────────
//   抖音开放平台只有视频类 OpenAPI（video.create / video.upload 等），
//   「代替用户发布内容到抖音」是**能力实验室**能力，且适用范围要求
//   「开发者主体需为党政机关或事业单位」；官方 CLI 面向个人账号开放视频/图文，
//   **没有文章形态的 API** → 文章只能走浏览器。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「发布」（那是发布入口）—— 停在按钮前，把浏览器交还给用户。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 谁可以看 / 发布时间 / 话题 / 配乐 → **绝不替用户猜**。
//
// 用法（走 ego-run.ps1 注入参数）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/douyin-article.mjs \
//         -ScriptArgs '{"source":"tutorial-action","contentKey":"…","bodyFile":"…","title":"…","cover":"…"}'

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser } from '../lib/longform-browser.mjs';
import { pasteLongformBody, findLeafByText, setAiDeclarationByText, detectBusinessField } from '../lib/longform-images.mjs';
import { findInput, fillTitle } from '../lib/paste-html.mjs';
import { log, warn, humanDelay, abs, pickFileWithRetry, slash, waitFor } from '../lib/runtime.mjs';
import { setDouyinArticleVisibility, verifyDouyinArticleSchedule, setDouyinArticleTopics, setDouyinArticleHeaderImage } from '../lib/form-controls.mjs';
import { selectMusic, clearMusic, closeMusicPanel } from '../lib/douyin-music.mjs';
import { classifyScheduleSpec, fillDouyinSchedule, SCHEDULE_MODE } from '../lib/douyin-schedule.mjs';
import * as cfg from '../lib/config.mjs';

const PLATFORM = 'douyin-article';

/** 上传页（进「发布文章」tab 的地方） */
const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload';

/** 文章编辑器直达 URL（tab 路径走不通时的兜底） */
const ARTICLE_URL =
  'https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new';

const EDITOR_SEL = [
  '.editor-DoqDrA .tiptap.ProseMirror',
  'div.tiptap.ProseMirror',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入文章标题'];
const SUMMARY_PH = ['添加内容摘要', '文章摘要'];

/** 发布入口文案（**只找，不点**） */
const PUBLISH_TEXTS = ['发布'];

/** 封面弹层里的上传入口候选文案 */
const COVER_LOCAL_TEXTS = ['本地上传', '上传图片', '选择图片', '自定义上传', '上传封面'];

/** 抖音文章正文上限（实测计数器 0/20000） */
const BODY_MAX = 20000;

/** 标题 / 摘要上限（实测计数器都是 0/30） */
const TITLE_MAX = 30;
const SUMMARY_MAX = 30;

/** 进编辑器：上传页 → 「发布文章」tab → 「我要发文」；走不通就直接开文章 URL */
async function openEditor({ page, STEP }) {
  await page.goto(UPLOAD_URL, { timeout: 60000 });
  const url = await page.url();
  if (/login|passport/i.test(url)) {
    throw new Error(
      '抖音未登录（跳到 ' + url + '）\n' +
        '请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }

  const tab = await findLeafByText(page, ['发布文章']);
  if (tab) {
    log(STEP, '点「发布文章」tab');
    await page.mouse.click(tab.x, tab.y, { label: '切到发布文章' });
    await humanDelay(1200, 2500, STEP);
    const go = await findLeafByText(page, ['我要发文']);
    if (go) {
      await page.mouse.click(go.x, go.y, { label: '我要发文' });
      await humanDelay(1500, 3000, STEP);
    } else {
      log(STEP, '落地页没找到「我要发文」→ 直接开文章编辑器 URL');
      await page.goto(ARTICLE_URL, { timeout: 60000 });
    }
  } else {
    log(STEP, '没找到「发布文章」tab → 直接开文章编辑器 URL');
    await page.goto(ARTICLE_URL, { timeout: 60000 });
  }

  const u2 = await page.url();
  if (/login|passport/i.test(u2)) {
    throw new Error(
      '抖音未登录（跳到 ' + u2 + '）\n' +
        '请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }
}

/** 正文填充 */
async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP }) {
  // 长文平台**不分期**（红线 8）：超限明确失败并指路，绝不切片、不截断。
  if (expectChars > BODY_MAX) {
    throw new Error(
      '正文 ' + expectChars + ' 字超抖音文章上限 ' + BODY_MAX + ' 字。\n' +
      '  长文平台不分期 → 不切片、不截断。\n' +
      '  → 抖音是**短内容平台**：长稿请走微博长文 / 头条长文，或把这一槽位从本期投递单里去掉。'
    );
  }
  const bodyFile = abs(String(args.bodyFile || ''));
  const bodyDir = path.dirname(bodyFile);
  const baseDirs = [bodyDir, path.dirname(bodyDir)];
  const r = await pasteLongformBody(page, {
    editorSel,
    html,
    baseDirs,
    expectChars,
    expectImgs,
    step: STEP,
  });
  return { ok: true, state: r.state };
}

/** 封面上传：点「点击上传封面图」→ 原生 filechooser */
async function uploadCover(page, file, o = {}) {
  const STEP = o.step || 'cover';
  if (!file || !fs.existsSync(file)) return { ok: false, why: '封面文件不存在：' + file };

  const trig = await findLeafByText(page, ['点击上传封面图', '上传封面图', '上传封面']);
  if (!trig) return { ok: false, why: '找不到「点击上传封面图」入口' };
  // ⚠ 2026-12-09 实测：抖音的封面入口会**直接唤起原生文件选择器**（不走弹层）——
  //   点之前必须先挂 waitForFileChooser，否则 playwright 会把选择器取消掉并抛
  //   "cancelled before the system dialog appeared"（异常没人接 → 整条脚本中止）。
  //   约 4s 内挂到了 → 直接 setFiles；没挂到 → 按老路走弹层里的「本地上传」。
  const chooserP = page.waitForFileChooser({ timeout: 4000 }).catch(() => null);
  await page.mouse.click(trig.x, trig.y, { label: '打开封面设置' });
  let chooser = await chooserP;
  let via = '点击上传封面图 → 原生文件选择器（直连）';
  if (!chooser) {
    await humanDelay(1200, 2500, STEP);
    const locate = async () => findLeafByText(page, COVER_LOCAL_TEXTS);
    try {
      chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
      via = '点击上传封面图 → 弹层 → ' + COVER_LOCAL_TEXTS[0];
    } catch (e) {
      return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
    }
  }
  await chooser.setFiles([slash(file)]);
  await humanDelay(1200, 2000, STEP);
  // 抖音文章上传封面后会弹出「编辑封面」裁剪框（大图可能延迟 3-8s 才出现且按钮才可点）；
  // 先轮询等「编辑封面」确认按钮就绪，再只在该模态框内点「确定/完成」关闭遮罩，绝不触碰页面底部的「发布」按钮。
  const findCropConfirm = () =>
    page
      .evaluate(() => {
        const mods = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')].filter((m) => {
          const r = m.getBoundingClientRect();
          return r.width > 200 && r.height > 150 && /编辑封面|裁剪/.test(m.textContent || '');
        });
        const m = mods[mods.length - 1];
        if (!m) return null;
        const b = [...m.querySelectorAll('button')].find(
          (x) => /^(确定|完成|保存)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 20
        );
        if (!b) return null;
        b.scrollIntoView({ block: 'center', inline: 'center' });
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (b.textContent || '').trim() };
      })
      .catch(() => null);

  let cropConfirm = null;
  const appearDeadline = Date.now() + 10000;
  while (Date.now() < appearDeadline && !cropConfirm) {
    cropConfirm = await findCropConfirm();
    if (!cropConfirm) await new Promise((r) => setTimeout(r, 450));
  }
  if (cropConfirm) {
    await page.mouse.click(cropConfirm.x, cropConfirm.y, { label: '确认抖音文章封面裁剪' });
    await humanDelay(1200, 2000, STEP);
    // 等待裁剪完成并关闭弹窗（大图 4K 封面并发上传时「完成」按钮转圈可达 20-30s，放宽至 35s 且转圈中绝不重复点击）
    const isCropOpen = () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')].some((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 200 && r.height > 150 && /编辑封面/.test(m.textContent || '');
          })
        )
        .catch(() => false);
    const cropDeadline = Date.now() + 35000;
    let retriedDom = false;
    while (Date.now() < cropDeadline && (await isCropOpen())) {
      const spinning = await page
        .evaluate(() => {
          const mods = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')].filter(
            (m) => m.getBoundingClientRect().width > 200 && /编辑封面/.test(m.textContent || '')
          );
          const m = mods[mods.length - 1];
          if (!m) return false;
          return Boolean(
            m.querySelector('.semi-spin, .semi-button-loading, [class*="loading"], [class*="spin"], svg[class*="spin"]')
          );
        })
        .catch(() => false);
      if (!spinning && !retriedDom) {
        retriedDom = true;
        await page
          .evaluate(() => {
            const mods = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')].filter(
              (m) => m.getBoundingClientRect().width > 200 && /编辑封面/.test(m.textContent || '')
            );
            const m = mods[mods.length - 1];
            const b = m && [...m.querySelectorAll('button')].find((x) => /^(确定|完成|保存)$/.test((x.textContent || '').trim()) && !x.disabled);
            if (b) b.click();
          })
          .catch(() => {});
      }
      await humanDelay(900, 1200, STEP);
    }
    const stillOpen = await isCropOpen();
    log(STEP, stillOpen ? '⚠ 编辑封面裁剪框仍未关闭，请人工确认' : `已关闭「编辑封面」裁剪框（点「${cropConfirm.text}」）✓`);
    if (stillOpen) return { ok: false, via, why: 'crop_modal_still_open' };
  }
  return { ok: true, via };
}

/** 正文之后：摘要 + 封面 + 话题/发布设置 + AI 声明 */
async function afterBody({ page, args, job, fieldsReport, STEP }) {
  // ── 摘要（≤30 字；没有就留空，不编）──────────────────────────────
  const sum = String(args.digest || args.summary || '').trim();
  if (!sum) {
    warn(STEP, '没给摘要（--digest）—— 保持空白（人工可补，平台会自己截正文开头）');
    if (fieldsReport) fieldsReport.skippedUnset('digest', 'unset');
  } else if (sum.length > SUMMARY_MAX) {
    // ⚠ 口径=UTF-16 单元（R9 D-15a 实测：抖音长文输入框按 UTF-16 单元计数/截断，不是码点）
    warn(
      STEP,
      '摘要 ' + sum.length + ' 单元（UTF-16）超上限 ' + SUMMARY_MAX + ' 单元 → **不填也不截断**（截断会改内容），请人工在页面里写一句短摘要'
    );
    if (fieldsReport) fieldsReport.failed('digest', 'args', sum, 'too_long', 'exceeds_max_30');
  } else {
    const hit = await findInput(page, SUMMARY_PH);
    if (!hit) {
      warn(STEP, '找不到摘要输入框 → 保持空白（人工可补）');
      if (fieldsReport) fieldsReport.unverified('digest', 'args', sum, 'input_not_found');
    } else {
      const t = await fillTitle(page, hit.selector, sum);
      if (t.ok) {
        log(STEP, '摘要已填并回读一致 ✓（' + sum.length + '/' + SUMMARY_MAX + ' UTF-16 单元）');
        if (fieldsReport) fieldsReport.applied('digest', 'args', sum, sum);
      } else {
        warn(STEP, '摘要回读不一致 → 保持空白，请人工补');
        if (fieldsReport) fieldsReport.unverified('digest', 'args', sum, 'readback_mismatch');
      }
    }
  }

  // ── 封面（标了 *，必填）─────────────────────────────────────────────
  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn(STEP, '没给封面（--cover）—— 抖音文章封面**必填**，请人工上传（物料在投递单 covers/）');
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  } else if (!fs.existsSync(cover)) {
    warn(STEP, '封面文件不存在：' + cover + ' → 抖音封面必填，请人工上传');
    if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'missing', 'cover_file_missing');
  } else {
    const r = await uploadCover(page, cover, { step: STEP });
    if (r.ok) {
      log(STEP, '封面上传完成（入口：' + r.via + '）');
      // R9 D-10b：actual 报**文件路径**（人看得懂落了哪个文件）；入口描述降为 evidence
      if (fieldsReport) fieldsReport.applied('cover', 'job', cover, cover, { via: r.via });
    } else {
      warn(STEP, '封面上传没成功：' + r.why + ' → 抖音封面必填，请人工上传（文件：' + cover + '）');
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
    }
  }

  // ── 文章头图（Wave 5A-1）：显式 has_header_image / header_image 才动，严格 skip-unset ──
  const wantHasHeader =
    args.hasHeaderImage !== undefined
      ? args.hasHeaderImage
      : job?.fields?.has_header_image !== undefined
        ? job.fields.has_header_image
        : undefined;
  const rawHeaderImg = String(args.headerImage || job?.assets?.header_image || job?.fields?.header_image || '').trim();
  const headerImgPath = rawHeaderImg ? abs(rawHeaderImg) : '';
  if (wantHasHeader === undefined && !headerImgPath) {
    if (fieldsReport) {
      fieldsReport.skippedUnset('has_header_image', 'unset');
      fieldsReport.skippedUnset('header_image', 'unset');
    }
  } else if (wantHasHeader === true && headerImgPath && !fs.existsSync(headerImgPath)) {
    warn(STEP, '文章头图文件不存在：' + headerImgPath);
    if (fieldsReport) {
      fieldsReport.failed('header_image', job?.field_sources?.header_image || 'job', headerImgPath, 'missing', 'header_image_file_missing');
      fieldsReport.unverified('has_header_image', job?.field_sources?.has_header_image || 'args', true, 'header_image_file_missing');
    }
  } else {
    const hr = await setDouyinArticleHeaderImage(page, wantHasHeader, headerImgPath, { step: STEP });
    if (hr.ok) {
      log(STEP, `文章头图：${hr.label}${hr.uploaded ? '（已上传）' : ''}`);
      if (fieldsReport) {
        if (wantHasHeader !== undefined) fieldsReport.applied('has_header_image', job?.field_sources?.has_header_image || 'args', Boolean(wantHasHeader), hr.hasHeader, hr.label);
        else fieldsReport.skippedUnset('has_header_image', 'unset');
        if (headerImgPath) fieldsReport.applied('header_image', job?.field_sources?.header_image || 'job', headerImgPath, hr.uploaded ? headerImgPath : 'not_uploaded');
        else fieldsReport.skippedUnset('header_image', 'unset');
      }
    } else {
      warn(STEP, `文章头图设置未确认：${hr.reason || 'unknown'}`);
      if (fieldsReport) {
        if (wantHasHeader !== undefined) fieldsReport.unverified('has_header_image', job?.field_sources?.has_header_image || 'args', Boolean(wantHasHeader), hr.reason || 'header_image_unverified');
        else fieldsReport.skippedUnset('has_header_image', 'unset');
        if (headerImgPath) fieldsReport.unverified('header_image', job?.field_sources?.header_image || 'job', headerImgPath, hr.reason || 'header_image_upload_unverified');
        else fieldsReport.skippedUnset('header_image', 'unset');
      }
    }
  }

  // ── 谁可以看 / 发布时间 / 话题 / 配乐（Wave 5A-1 固化）────
  const wantTopics = args.topics !== undefined ? args.topics : job?.fields?.topics;
  if (wantTopics === undefined || wantTopics === null || (Array.isArray(wantTopics) && wantTopics.length === 0)) {
    const talk = await detectBusinessField(page, ['点击添加话题', '添加话题']);
    if (talk.found) warn(STEP, '检测到「' + talk.text + '」入口（上限 5 个）→ 未显式给 topics，保持零触碰（话题是内容侧决定的事）');
    if (fieldsReport) fieldsReport.skippedUnset('topics', 'unset');
  } else {
    const tr = await setDouyinArticleTopics(page, wantTopics, { step: STEP });
    if (tr.ok) {
      log(STEP, `抖音长文话题已选：${(tr.selected || []).join('/')}（${tr.countText || ''}）`);
      if (fieldsReport) fieldsReport.applied('topics', job?.field_sources?.topics || 'args', wantTopics, tr.selected, tr.countText);
    } else if (tr.status === 'failed') {
      warn(STEP, `抖音长文话题失败：${tr.reason}`);
      if (fieldsReport) fieldsReport.failed('topics', job?.field_sources?.topics || 'args', wantTopics, 'failed', tr.reason);
    } else {
      warn(STEP, `抖音长文话题未确认：${tr.reason || 'unknown'}`);
      if (fieldsReport) fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', wantTopics, tr.reason || 'topics_unverified');
    }
  }

  const wantVisibility =
    args.visibility !== undefined ? String(args.visibility).trim() : job?.fields?.visibility !== undefined ? String(job.fields.visibility).trim() : undefined;
  if (wantVisibility) {
    const vr = await setDouyinArticleVisibility(page, wantVisibility, { step: STEP });
    if (vr.ok) {
      log(STEP, `谁可以看已设为「${vr.label}」（input.checked 回读 ✓）`);
      if (fieldsReport) fieldsReport.applied('visibility', job?.field_sources?.visibility || 'args', wantVisibility, vr.label);
    } else {
      warn(STEP, `谁可以看没设上：${vr.why} —— 请人工在页面里选`);
      if (fieldsReport) fieldsReport.unverified('visibility', job?.field_sources?.visibility || 'args', wantVisibility, vr.why || 'visibility_not_set');
    }
  } else {
    const who = await detectBusinessField(page, ['谁可以看', '公开', '仅自己可见']);
    if (who.found) warn(STEP, '检测到「谁可以看」设置 → 保持平台默认「公开」，要改请人工在页面里选（或投递单显式给 visibility）');
    if (fieldsReport) fieldsReport.skippedUnset('visibility', 'unset');
  }

  // 发布时间（v2.7.0 W1-①：**具体时刻 → 真填写**，review 模式也填）：
  //   · 具体时刻字符串（"2027-01-01 20:00" / ISO-8601 带时区 / "20:00"）
  //     → lib/douyin-schedule.mjs 的 resolveScheduleAt（守 ≥2h、≤14d 窗口）→ selectSchedule 真填 + 回读
  //       → 停在「定时发布」按钮前交人工点最后的提交（**绝不自动点**）
  //   · true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（保留兼容，不留定时副作用）
  //   · 缺省 / false → skip-unset（零触碰）
  const rawScheduleAt = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
  const schedSrc = job?.field_sources?.schedule_at || 'args';
  const schedMode = classifyScheduleSpec(rawScheduleAt).mode;
  const isSchedReadonly = schedMode === SCHEDULE_MODE.READONLY;
  const hasSchedValue = schedMode === SCHEDULE_MODE.FILL;
  const scheduleState = { scheduleSet: false, scheduleFailed: false };
  if (isSchedReadonly || args.verifySchedule) {
    const sv = await verifyDouyinArticleSchedule(page, { step: STEP });
    if (sv.ok) {
      log(STEP, `发布时间控件校验 ✓ 定时 radio 可选、时间输入框默认值「${sv.defaultAt}」（未改）→ 已回选「立即发布」`);
      if (fieldsReport) fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'verify_only', rawScheduleAt ? String(rawScheduleAt) : 'readonly_verify', 'verified_readonly', sv.defaultAt);
    } else {
      warn(STEP, `发布时间控件校验没过：${sv.why} —— 请人工在页面里核对`);
      if (fieldsReport) fieldsReport.unverified('schedule_at', job?.field_sources?.schedule_at || 'verify_only', rawScheduleAt ? String(rawScheduleAt) : 'readonly_verify', sv.why || 'verify_failed');
    }
  } else if (hasSchedValue) {
    const fr = await fillDouyinSchedule(page, String(rawScheduleAt), {
      step: STEP,
      now: new Date(),
      minAheadMin: 120,
      maxAheadMin: 20160,
    });
    if (fr.ok) {
      log(STEP, `定时发布已填入「${fr.target}」并回读一致（${fr.minutesAhead} 分钟后）→ 停在「定时发布」按钮前交人工点`);
      if (fieldsReport) fieldsReport.applied('schedule_at', schedSrc, fr.target, fr.value);
      scheduleState.scheduleSet = true;
    } else {
      warn(STEP, `定时发布时间没设上：${fr.reason} —— 请人工在页面里设置（**不会降级为立即发布**）`);
      if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, fr.target || String(rawScheduleAt), fr.value || null, fr.code || 'schedule_fill_failed');
      scheduleState.scheduleFailed = true;
    }
  } else {
    if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');
  }

  // 配乐（D27）：显式 music 曲名 → 复用 lib/douyin-music.mjs（收藏 tab → 精确曲名 → 使用）；
  //   clearMusic=true → 点行右侧垃圾桶撤销（round1 实测文章页与图文页同构）。
  const musicName = String(args.music || job?.fields?.music || '').trim();
  const wantClearMusic = args.clearMusic !== undefined ? Boolean(args.clearMusic) : false;
  if (musicName) {
    const mr = await selectMusic(page, musicName, { step: STEP, tab: '收藏', budgetMs: 20000 });
    if (mr.ok && mr.applied) {
      if (fieldsReport) fieldsReport.applied('music', job?.field_sources?.music || 'args', musicName, mr.appliedName || musicName);
    } else {
      warn(STEP, `配乐没设上：${mr.reason || 'unknown'} —— 请人工在页面里选（配乐是锦上添花，不阻断）`);
      if (fieldsReport) fieldsReport.unverified('music', job?.field_sources?.music || 'args', musicName, mr.reason || 'music_not_applied');
    }
    if (wantClearMusic) {
      const cm = await clearMusic(page, { step: STEP });
      if (cm.ok) log(STEP, '配乐已撤销（垃圾桶）—— 如需换曲请人工在页面里选');
      else warn(STEP, '配乐撤销失败：' + (cm.reason || '') + ' —— 请人工点行右侧垃圾桶');
    }
  } else if (wantClearMusic) {
    const cm = await clearMusic(page, { step: STEP });
    if (cm.ok) log(STEP, '配乐已撤销（垃圾桶）');
    else warn(STEP, '配乐撤销失败：' + (cm.reason || '') + ' —— 请人工点行右侧垃圾桶');
  } else {
    const music = await detectBusinessField(page, ['点击添加合适作品风格音乐', '添加配乐']);
    if (music.found) warn(STEP, '检测到「选择配乐」入口 → **不替你选**（要配乐请投递单显式给 music 曲名）');
    if (fieldsReport) fieldsReport.skippedUnset('music', 'unset');
  }
  // 配乐抽屉关不干净会挡住后面的声明/发布入口 → 兜底再关一次（closeMusicPanel 幂等）
  await closeMusicPanel(page).catch(() => {});

  // ── AI 声明（显式 ai_generated 优先；支持抖音「自主声明/添加声明」弹窗 + 内联复选兜底）──
  const wantAi = args.aiGenerated !== undefined ? Boolean(args.aiGenerated) : cfg.declareAi();
  if (wantAi) {
    let d = { ok: false, why: '' };
    const declTrig = await page
      .evaluate(() => {
        const hits = [...document.querySelectorAll('[class*="selectText"], button, div, span')].filter((el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return /^(请选择自主声明|添加声明|自主声明|内容声明)$/.test(t) && r.width > 10 && r.height > 10 && r.width < 300;
        });
        hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        if (!hits.length) return null;
        hits[0].scrollIntoView({ block: 'center', inline: 'center' });
        const r = hits[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (hits[0].textContent || '').trim() };
      })
      .catch(() => null);
    if (declTrig) {
      await page.mouse.click(declTrig.x, declTrig.y, { label: '打开抖音文章自主声明' });
      await humanDelay(1000, 1800, STEP);
      const opt = await page
        .evaluate(() => {
          const hits = [...document.querySelectorAll('div, li, span, label')].filter((el) => {
            const t = (el.textContent || '').replace(/\s+/g, '');
            const r = el.getBoundingClientRect();
            return el.children.length === 0 && /内容由AI生成|含AI生成内容|AI生成/.test(t) && t.length <= 20 && r.width > 5 && r.height > 5;
          });
          hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          if (!hits.length) return null;
          hits[0].scrollIntoView({ block: 'center', inline: 'center' });
          const r = hits[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (hits[0].textContent || '').trim() };
        })
        .catch(() => null);
      if (opt) {
        await page.mouse.click(opt.x, opt.y, { label: '勾选AI声明选项' });
        await humanDelay(800, 1400, STEP);
        await page.evaluate(() => {
          const mods = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"], .Modal')].filter(
            (m) => m.getBoundingClientRect().width > 100 && /声明/.test(m.textContent || '')
          );
          const sc = mods[mods.length - 1] || document;
          const b = [...sc.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '确定' && x.getBoundingClientRect().width > 10);
          if (b) b.click();
        }).catch(() => {});
        await humanDelay(800, 1400, STEP);
        d = { ok: true, picked: opt.text };
      }
    }
    if (!d.ok) {
      d = await setAiDeclarationByText(page, { step: STEP, texts: ['内容由AI生成', '含AI生成内容', 'AI生成'] });
    }
    if (d.ok) {
      log(STEP, 'AI 声明：' + d.picked);
      if (fieldsReport) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true, d.picked);
    } else {
      warn(STEP, 'AI 声明没设上：' + (d.why || '') + ' —— 请人工在页面里勾');
      if (fieldsReport) fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'args', true, d.why || 'not_found');
    }
  } else if (fieldsReport) {
    if (args.aiGenerated === false || job?.fields?.ai_generated === false) {
      fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
    } else {
      fieldsReport.skippedUnset('ai_generated', 'unset');
    }
  }

  // 驱动返回对象：定时稿状态（v2.7.0 W1-① 契约：scheduleSet / scheduleFailed）
  return { ...scheduleState, schedule_at: scheduleState.scheduleSet ? 'set' : scheduleState.scheduleFailed ? 'failed' : 'unset' };
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
export {
  PLATFORM as DOUYIN_ARTICLE_PLATFORM,
  ARTICLE_URL as DOUYIN_ARTICLE_URL,
  pasteBody as douyinArticlePasteBody,
  uploadCover as douyinArticleUploadCover,
  afterBody as douyinArticleAfterBody,
};

(globalThis.__OP_NO_AUTORUN ? null : runLongformBrowser({
  platform: PLATFORM,
  url: ARTICLE_URL,
  stalePattern: 'creator\\.douyin\\.com',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  openEditor,
  pasteBody,
  onAfterBody: afterBody,
}).catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
  process.exitCode = 1;
}));
