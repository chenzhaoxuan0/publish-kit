// platforms/bilibili.mjs — B站视频投稿填单（ego lite 版）
//
// 用途：把已生成好的视频物料（mp4、标题、简介 txt、标签、封面图）填进 B站创作中心的投稿表单：
//   上传 mp4 → 关「通知权限」弹窗 → 标题 → 简介 → 标签（回车创建）→ 分区（未配置则保留系统推荐）
//   → 创作声明「含AI生成内容」→ 封面**双比例分传**（4:3 + 16:9 各传各图）
//   → 截图 → **停在「提交投稿」按钮前**，由用户人工点。
//
// 运行（必须经 ego-run.ps1 —— ego 运行时不透传 argv，参数只能走注参通道）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/bilibili.mjs `
//         -ScriptArgs @{ video='C:/abs/x.mp4'; bodyFile='C:/abs/body.txt'; title='标题';
//                        cover='C:/abs/cover-4x3.png'; coverAlt='C:/abs/cover-16x9.png';
//                        tags='C:/abs/bili-tags.txt'; source='content';
//                        contentKey='2026-xx-xxx#video'; delivery='2026-xx-xxx#video' }
//
// 参数：
//   video      mp4 绝对路径（必填）
//   bodyFile   简介纯文本文件绝对路径（必填）
//   title      稿件标题（必填）
//   cover      4:3「首页推荐封面」绝对路径（必填）
//   coverAlt   16:9「个人空间封面」绝对路径（可选；缺省只传 4:3 一槽）
//   tags       标签文件绝对路径（必填；文件里每行一个标签或 #tag 形式）
//   spaceId    可选，数字。接管已有空间（台账里记着 spaceId= 时由编排层传进来）
//   allowRepeat 可选，布尔（台账已交割时也要重填）
//   force      可选，布尔（跳过 DOM 交割护栏）
//   noDeclare  可选，布尔（单次不勾创作声明）
//   handoff    可选，默认 true（填单后把浏览器交回用户）
//   pageLabel  可选，默认 'p1'（复核跑时指定用哪个页：'p2' = 新开一页跑）
//   keepPages  可选，布尔（复核跑：**不**关掉已有页，保留用户已填好的表单）
//   source / contentKey / delivery —— 防重复闸门用，必填
//
// 契约：**只做填单，绝不点击「提交投稿」。** 脚本终点是发布按钮**之前**。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 平台硬限制 ──────────────────────────────────────────────────────────
//   稿件标题 B站侧上限 80 字。⚠️ publish-kit 的 bilibili.cjs **未设防**，
//   本移植也**不拦、不截断**，只告警 —— 上游物料要按这个口径生成。
//   标签上限 10 个（实测平台行为），本脚本按标签文件的实际个数填，填完逐个回读校验。
//
// ── 坑位（从 publish-kit 实测移植，逐条）─────────────────────────────────
//   ① 上传完成会弹「通知权限」对话框**遮挡表单** → 先点「知道了」（.videoup-notification-dialog）。
//   ② 标签：B站 2026-10-05 改版为「**输入后回车直接创建**」——旧版联想弹窗整个没了，
//      「点精确联想项」永远找不到候选（当日 10 词全军覆没的根因）。新流程：
//      清预填杂词 chip（点 svg.close）→ 逐词 type 并回读输入值 → Enter 创建 → 回读 chip 校验。
//   ③ 页面**默认预填「学习/练习」等推荐杂词 chip**，占满 10 个名额 → 必须先清。
//   ④ 「推荐标签垫底」逻辑**废除**（2026-10-02 教训：推荐词挤占每日词名额，且新页面会预填）。
//   ⑤ 分区：系统推荐**不可靠**（同一内容类型实测会给出不同推荐分区）。本脚本读
//      config.yaml 的 platforms.bilibili.category_hint；**未配置 → 整段跳过、不点下拉**，
//      保留平台系统推荐 + 控制台告警转人工（绝不猜一个分区填上去）。
//   ⑥ 创作声明下拉里有**两个同文本元素**：ARTICLE.vu-hover-tips（悬停气泡，不可交互）与
//      LI.bcc-option（真选项）。旧逻辑命中气泡 → 点击无效 → declared=true 假阳性
//      （当日创作声明实际为空）。本脚本只认 li.bcc-option 且文本精确相等，
//      并回读 .statement-main input.bcc-select-input-inner 的 value 验证（未选=空，选中=「含AI生成内容」）。
//   ⑦ 声明下拉有时在主表单可见，有时收进「更多设置」折叠区 —— 先直接找 select，
//      找不到才切折叠区。**无条件点「更多设置」会把它点收**（最大化下折叠区常已展开）→ 当日 FATAL。
//   ⑧ 封面**双比例分传**（2026-10-07 用户裁定）：「首页推荐封面（4:3）」与
//      「个人空间封面（16:9）」两个独立槽位各传各图，**每槽上传前主动取消「双比例同步改动」勾选**
//      （勾选 = 一张图同改两槽）。
//      ⚠️ 2026-10-22 根因修复：**切槽与投文件都不许用真实鼠标点击**。
//      旧实现「点画布区域切槽」→ 画布区覆盖着上传控件，ego lite 直接抛
//      "This action opened a file chooser, which was cancelled before the system dialog appeared"，
//      整个封面流程中断（当日双槽全空，封面没上传成功）。
//      新实现：切槽只用**合成点击**（el.click()，非可信事件 → 拉不起文件对话框）
//      + 预览区 tab 兜底，每步用目标面板的 active class 回读验证；
//      投文件用 page.setInputFiles() 直接喂弹窗里那个隐藏的 input[type=file][accept*="image"]。
//   ⑨ 封面「**完成**」是 `div.button submit`，**不是 button 标签** → 必须任意元素文本匹配定位。
//      新版编辑器上传后无「确定」步，直接「完成」即应用保存。
//   ⑩ 封面区随视频**转码延迟渲染**（2026-09-22 实测），入口文案兼容「上传封面/添加封面」，
//      入口最多**轮询 120s**。
//   ⑪ 封面终验要**重开弹窗**看两槽 canvas 是否齐备 —— 外层预览背景图**有假阳性历史**
//      （2026-10-07 实测：检出 true 但两槽实空）。
//   ⑫ 交割护栏必须在**导航前**做（导航即毁单）。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.$(sel) / p.locator(sel).click() → page.click('loc=css:…') 或按坐标 page.mouse.click
//   el.inputValue()                   → page.evaluate(() => el.value)
//   p.keyboard.type(t, {delay})        → page.keyboard.type(t) + 自己分块加随机间隔
//   p.waitForEvent('filechooser')      → page.waitForFileChooser()
//   p.screenshot({path})               → page.screenshot({path})（path 必须绝对、正斜杠）
//   p.url() / p.title()（同步）         → await page.url() / await page.title()（**异步**）
//   p.mouse.click(x, y)                → await page.mouse.click(x, y)（✅ 一致）
//
// ── 文件上传通道 ────────────────────────────────────────────────────────
//   主通道：点可见上传入口 → page.waitForFileChooser() → chooser.setFiles([...])。
//   兜底通道（filechooser 未触发时）：CDP 第二通道 —— 页面内打 `data-mavis-bigid` 标记
//   → DOM.querySelector(pierce:true) 取 nodeId → DOM.setFileInputFiles。
//   ⚠️ raw CDP 会让 snapshot 的 ref 全部失效 —— 用了之后必须重新 snapshot。
//   ⚠️ 不用 Playwright 的 setInputFiles 直塞隐藏 input（那是红线）。

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, openSpaceAuto, getPage, closeStalePages, materialGuard, abs, slash, result, runDriver, markSideEffect, createSlotFinisher, decideHandoffGuard, sleep } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { clickVerified } from '../lib/click.mjs';
import { parseScheduleAt, shanghaiParts } from '../core/lib/schedule-window.mjs';

const STEP = 'bilibili';

/**
 * Wait for Bilibili upload entry (file input or upload button) with single reload recovery.
 * Avoids passively stalling 32-33s on a blank/hung SPA render (w7l3 r12-01b root cause)
 * while preserving the full 60s budget for slow-but-working page loads.
 */
export async function waitForBiliUploadReady(
  probeFn,
  reloadFn = null,
  {
    timeoutMs = 60000,
    reloadAfterMs = 15000,
    intervalMs = 500,
    now = () => Date.now(),
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    onReload = () => {},
  } = {}
) {
  const t0 = now();
  let reloaded = false;
  let last = null;
  while (true) {
    try {
      last = await probeFn();
    } catch (e) {
      last = { ready: false, error: String(e?.message || e) };
    }
    if (last === true || last?.ready || last?.loginRequired) return last;
    const elapsed = now() - t0;
    if (!reloaded && typeof reloadFn === 'function' && elapsed >= reloadAfterMs) {
      reloaded = true;
      onReload(elapsed);
      await reloadFn();
      continue;
    }
    if (elapsed >= timeoutMs) {
      throw new Error(`B站投稿页上传入口等待超时（${timeoutMs}ms）。最后状态：${JSON.stringify(last)}`);
    }
    await sleepFn(Math.min(intervalMs, Math.max(50, timeoutMs - elapsed)));
  }
}

/**
 * Poll until a newly entered Bilibili tag chip appears in DOM, exiting immediately on match
 * instead of sleeping an unconditional 2.5-3.5s per tag.
 */
export async function waitForBiliTagCreated(
  checkFn,
  {
    timeoutMs = 3500,
    intervalMs = 250,
    now = () => Date.now(),
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}
) {
  const t0 = now();
  while (true) {
    if (await checkFn()) return true;
    const elapsed = now() - t0;
    if (elapsed >= timeoutMs) return false;
    await sleepFn(Math.min(intervalMs, Math.max(50, timeoutMs - elapsed)));
  }
}

/**
 * Wait for Bilibili video upload form expansion with idle fast-fail.
 * Keeps full 300s timeout once upload/transcode activity appears, but fails fast
 * (~20s) on a silent upload drop (no titleInput and no 上传中/转码中/剩余) so the
 * orchestrator can immediately retry on a fresh page instead of burning 300s.
 */
export async function waitForBiliFormExpand(
  pollFn,
  {
    timeoutMs = 300000,
    idleFailMs = 20000,
    intervalMs = 2000,
    now = () => Date.now(),
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {}
) {
  const t0 = now();
  let sawActivity = false;
  let last = null;
  while (true) {
    last = await pollFn();
    if (last?.titleInput && !last?.uploading) return last;
    if (last?.titleInput || last?.uploading) sawActivity = true;
    const elapsed = now() - t0;
    if (!sawActivity && elapsed >= idleFailMs) {
      throw new Error(
        `B站上传后 ${Math.round(idleFailMs / 1000)}s 内既未出现表单也未进入上传/转码状态（silent upload drop，交由重试开新页恢复）`
      );
    }
    if (elapsed >= timeoutMs) {
      throw new Error(`条件等待超时（${timeoutMs}ms）。最后一次状态：${JSON.stringify(last)}`);
    }
    await sleepFn(intervalMs);
  }
}

const UPLOAD_URL = 'https://member.bilibili.com/platform/upload/video/frame';

// 平台侧限制（只告警不截断）
const TITLE_MAX = 80; // B站投稿标题上限
const TAG_MAX = 10; // 平台标签上限（实测行为）

// ── 参数解析小工具 ────────────────────────────────────────────────────────

/** 标签来源：文件（每行一个 / #tag 形式）或内联列表（逗号/空格分隔） */
function parseTags(spec) {
  const out = [];
  const push = (s) => {
    const t = String(s || '').trim().replace(/^#+/, '').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  if (fs.existsSync(spec)) {
    for (const line of fs.readFileSync(spec, 'utf-8').split(/\r?\n/)) {
      // 一行里可能有多个：逗号 / 空格 / 制表符分隔
      for (const piece of line.split(/[,\s，、]+/)) push(piece);
    }
  } else if (!/[\\/]/.test(spec) && !/\.(txt|md|csv|json|list)$/i.test(spec)) {
    for (const piece of spec.split(/[,\s，、]+/)) push(piece);
  } else {
    throw new Error(`标签文件不存在: ${spec}`);
  }
  return out;
}

/** 读标签 chips（严格回读，publish-kit 同款口径） */
const readChips = (page) =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('#tag-container .label-item-v2-container')]
        .map((c) => ((c.querySelector('.label-item-v2-content') || {}).textContent || '').trim())
        .filter(Boolean)
    )
    .catch(() => []);

/**
 * 读平台自己的标签计数：「还可以添加 N 个标签」→ 返回 N。
 * ⚠️ 这才是**权威**的已用标签数（TAG_MAX - N）；DOM 回读会因虚拟滚动少读。
 */
const readTagCounter = (page) =>
  page
    .evaluate(() => {
      const t = [...document.querySelectorAll('body *')]
        .map((e) => (e.textContent || '').trim())
        .find((x) => x.length < 40 && /还可以添加\s*\d+\s*个标签/.test(x));
      const m = t && t.match(/还可以添加\s*(\d+)\s*个标签/);
      return m ? Number(m[1]) : null;
    })
    .catch(() => null);

/** 封面弹窗是否已打开 */
const coverDialogOpen = (page) =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('.bcc-dialog')].some(
        (x) => /封面制作/.test(x.textContent || '') && x.getBoundingClientRect().width > 0
      )
    )
    .catch(() => false);

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
//  （R11-D1 离线回归需要直接调 applyVideoMoreSettings，见 06_tools/tests/r11-defects.test.mjs）
(globalThis.__OP_NO_AUTORUN ? null : runDriver(async () => {
  // ── 自动化闸门 ────────────────────────────────────────────────────────
  assertAutoAllowed('bilibili');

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
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (!args.cover && (job.assets?.cover_4x3 || job.assets?.cover)) args.cover = job.assets.cover_4x3 || job.assets.cover;
    if (!args.coverAlt && job.assets?.cover_16x9) args.coverAlt = job.assets.cover_16x9;
    if (!args.tags && Array.isArray(job.fields?.tags) && job.fields.tags.length) args.tags = job.fields.tags.join(',');
    if (args.category_hint === undefined && job.fields?.category !== undefined) args.category_hint = job.fields.category || '';
    if (args.album === undefined && job.fields?.collection !== undefined) args.album = job.fields.collection || '';
    if (args.sourceType === undefined && job.fields?.source_type !== undefined) args.sourceType = job.fields.source_type;
    if (args.sourceUrl === undefined && job.fields?.source_url !== undefined) args.sourceUrl = job.fields.source_url;
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    // ── R11（R11-04）更多设置字段组：先读状态，显式给值才按需点击 ──────────
    if (args.watermark === undefined && job.fields?.watermark !== undefined) args.watermark = job.fields.watermark;
    if (args.videoVisibility === undefined && job.fields?.video_visibility !== undefined) args.videoVisibility = job.fields.video_visibility;
    if (args.recreateAllowed === undefined && job.fields?.recreate_allowed !== undefined) args.recreateAllowed = job.fields.recreate_allowed;
    if (args.closeDanmaku === undefined && job.fields?.close_danmaku !== undefined) args.closeDanmaku = job.fields.close_danmaku;
    if (args.commentEnabled === undefined && job.fields?.comment_enabled !== undefined) args.commentEnabled = job.fields.comment_enabled;
    if (args.featuredComment === undefined && job.fields?.featured_comment !== undefined) args.featuredComment = job.fields.featured_comment;
    if (args.hideInSpace === undefined && job.fields?.hide_in_space !== undefined) args.hideInSpace = job.fields.hide_in_space;
    if (args.contentDeclaration === undefined && job.fields?.content_declaration !== undefined) args.contentDeclaration = job.fields.content_declaration;
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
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
    if (args.fansDynamic === undefined && job.fields?.fans_dynamic !== undefined) args.fansDynamic = job.fields.fans_dynamic;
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
    platform: args.slot || 'bilibili',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // 台账说「已交割」= 人正要点的交割稿 → 硬拦（台账才是事实源，DOM 只是二手信号）
  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'bilibili', source);
  if (pending && !allowRepeatFlag(args)) {
    throw new Error(
      `[交割护栏] 这条内容在 B站**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) {
    warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);
  }

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const videoFile = abs(requireArg(args, 'video', 'mp4 绝对路径'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '简介文件绝对路径'));
  const title = String(args.title || '').trim();
  if (!title) throw new Error('[args] 缺少必填参数 title（B站稿件标题）');
  const coverFile = abs(requireArg(args, 'cover', '4:3 封面绝对路径'));
  const coverAlt = args.coverAlt || args['cover-alt'] ? abs(args.coverAlt || args['cover-alt']) : '';
  const tagsSpec = requireArg(args, 'tags', '标签文件绝对路径');
  const tagsFile = abs(tagsSpec);
  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);
  const wantDeclare =
    args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : args.noDeclare
        ? false
        : cfg.declareAi();
  // 合集：**显式值才动**（R11 选择性执行收敛，R10 code-audit F-3）：publish.json/命令行没给
  // = 不再回退 config 自动进合集下拉。OP_CONFIG_FALLBACK=1 可临时恢复旧兜底。
  let collectionName = String(args.album || args.collection || '').trim();
  if (!collectionName) {
    const cfgAlbum = cfg.hint('bilibili', 'album');
    if (cfgAlbum) {
      if (cfg.legacyFallbackEnabled()) collectionName = String(cfgAlbum).trim();
      else cfg.warnFallbackDisabled('bilibili', 'album', cfgAlbum, 'B站视频合集');
    }
  }
  const explicitSourceType = args.sourceType ? String(args.sourceType).trim().toLowerCase() : '';

  for (const [label, f] of [
    ['视频', videoFile],
    ['简介文件', bodyFile],
    ['4:3 封面', coverFile],
  ]) {
    if (!fs.existsSync(f)) throw new Error(`${label}文件不存在: ${f}`);
  }
  if (coverAlt && !fs.existsSync(coverAlt)) throw new Error(`16:9 封面文件不存在: ${coverAlt}`);

  // 简介归一化：CRLF→LF + 压多换行（B站编辑器空行问题，同视频号）；
  // 简介只取正文 —— 末尾的 #标签行走独立标签栏（publish-kit 同款处理）
  const bodyRaw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(bodyRaw, { step: STEP });
  const body = bodyRaw.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n').split('\n#')[0].trim();

  const tags = parseTags(tagsFile);
  if (!tags.length) {
    throw new Error(
      `标签文件里没有解析出标签: ${tagsFile}\n` +
        `  （B站标签是要**人自己定**的，脚本不设默认标签 —— 空标签会静默落错标签）`
    );
  }
  if (tags.length > TAG_MAX) {
    warn(STEP, `标签 ${tags.length} 个，超过平台上限 ${TAG_MAX} 个（多出来的会被平台拒）`);
  }
  if ([...title].length > TITLE_MAX) {
    warn(
      STEP,
      `标题 ${[...title].length} 字，超过 B站投稿标题上限 ${TITLE_MAX} 字（平台会截断，脚本不拦）：${title}`
    );
  }
  log(
    STEP,
    `物料就绪：${path.basename(videoFile)} + 简介 ${[...body].length} 字 + 标签 ${tags.length} 个` +
      ` + 封面 ${coverAlt ? '4:3 + 16:9 双图' : '仅 4:3'}`
  );

  // ── 2. 空间与页面 ─────────────────────────────────────────────────────
  let spaceName = args.space || `${cfg.spacePrefix()}-bilibili`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // ── 3. 交割护栏（必须在导航前 —— 导航即毁单）─────────────────────────
  // 遗留的 B站投稿页如果标题已填：台账记着已交割才硬拦（那一页是人要提交的）；
  // 台账没记 = 上次失败留下的残留 → 告警后放行，下面的关旧页会把它清掉（2026-12-22）。
  const guardDirty = force ? '' : await page_guard_title(task);
  const guard = decideHandoffGuard({ pending, dirty: guardDirty, force, label: 'B站投稿表单' });
  if (guard.action === 'hard') throw new Error(guard.reason);
  if (guard.action !== 'clean') warn(STEP, guard.reason);

  // 遗留页可能有草稿恢复机制 → 关掉旧页，开新页
  // ⚠️ **复核跑**（`--keep-pages` + `--page-label`）：**保留**已有页，在指定页上重跑一条线。
  //    用途：改完脚本想在**新页面**上完整验证一遍上传链路，又不能动用户已经填好、
  //    正等着点「立即投稿」的那个表单（复核跑会在 B站多出一份草稿，事后可丢）。
  //    默认行为不变：不传就是「关掉旧页 + 用 p1」。
  const keepPages = Boolean(args.keepPages || args['keep-pages']);
  const pageLabel = String(args.pageLabel || args['page-label'] || 'p1');
  if (keepPages) {
    log(STEP, `已指定 --keep-pages：保留现有页（复核跑），本页用 ${pageLabel}`);
  } else {
    await closeStalePages(task, 'member\\.bilibili\\.com', STEP);
  }
  const page = await getPage(task, pageLabel);

  // ── 4. 打开投稿页 + 登录态判定 ───────────────────────────────────────
  await page.goto(UPLOAD_URL, { timeout: 45000, waitUntil: 'domcontentloaded' });

  // ⚠️ 2026-10-22 content 实测踩坑：B站上传完会弹**浏览器级**「通知权限」请求框，
  //    ego lite 遇到它会**硬停止**（"A browser permission prompt for notifications
  //    has appeared. The user now controls this task space."）→ 整条链路中断，
  //    且 agent 不能自行接管。
  //    处置：**上传前用 CDP 预授 notifications 权限**，弹框就不会出现。
  //    （页内那个 .videoup-notification-dialog 是另一回事，脚本后面照旧点「知道了」。）
  //    ⚠ raw CDP 会让 snapshot 的 ref 失效 —— 这里在取任何 ref 之前调用，安全。
  //    ⚠ **必须用 page.cdp**：实测 `task.cdp('Browser.grantPermissions')` 会报
  //      「'Browser.grantPermissions' wasn't found」（task.cdp 只支持 Target 级方法），
  //      page.cdp 才通（返回 {}）。
  try {
    await page.cdp('Browser.grantPermissions', {
      permissions: ['notifications'],
      origin: 'https://member.bilibili.com',
    });
    log(STEP, '已预授 notifications 权限（避免上传后弹浏览器权限框被硬停）');
  } catch (e) {
    warn(
      STEP,
      `预授通知权限失败（${e.message}）—— 上传后若弹浏览器权限框，需要用户在 ego lite 窗口点一次允许`
    );
  }

  // 等上传入口出现（条件等待 + textContent 免 reflow + 15s 单次 reload 自愈，避免 w7l3 r12-01b 32-33s 空等）
  const readyRes = await waitForBiliUploadReady(
    () =>
      page.evaluate(() => {
        if (/passport\.bilibili\.com/i.test(location.href || '')) {
          return { ready: false, loginRequired: true, url: location.href };
        }
        const hasInput = !!document.querySelector('input[type=file][accept*="mp4"]');
        if (hasInput) return { ready: true, url: location.href };
        const txt = document.body?.textContent || '';
        return { ready: /点击上传|上传视频|选择视频/.test(txt), url: location.href };
      }),
    () => page.goto(UPLOAD_URL, { timeout: 30000, waitUntil: 'domcontentloaded' }),
    {
      timeoutMs: 60000,
      reloadAfterMs: 15000,
      intervalMs: 500,
      onReload: (elapsed) => warn(STEP, `B站投稿页 ${Math.round(elapsed / 1000)}s 未渲染上传入口 → 单次重载恢复`),
    }
  );

  const url = readyRes?.url || (await page.url());
  if (readyRes?.loginRequired || /passport\.bilibili\.com/i.test(url)) {
    throw new Error(
      `B站未登录：${url}\n请在 ego lite 窗口里手动登录（扫码）后重跑。本脚本**不会**替你登录或过验证码。`
    );
  }
  log(STEP, `B站投稿页已开：${url}`);

  // ── 5. 上传 mp4 ───────────────────────────────────────────────────────
  // 主通道：点可见上传入口 → filechooser → setFiles
  // 兜底通道：CDP DOM.setFileInputFiles（原生文件通道，同样会触发 UI 上传逻辑）
  const uploaded = await uploadVideo(page, videoFile);
  if (!uploaded) throw new Error(`视频上传失败：${videoFile}`);

  // 等表单展开：标题框出现 **且** 不在「上传中/转码中/剩余」
  log(STEP, '视频已提交，等待表单展开（转码中）…');
  await waitForBiliFormExpand(
    () =>
      page.evaluate(() => {
        const t = (document.body.textContent || '').replace(/\s+/g, ' ');
        return {
          titleInput: !!document.querySelector('input[placeholder="请输入稿件标题"]'),
          uploading: /上传中|转码中|剩余/.test(t),
        };
      }),
    { timeoutMs: 300000, idleFailMs: 20000, intervalMs: 2000 }
  );
  log(STEP, '表单已展开');
  // 视频已经进了平台（编辑器里有内容、平台可能已存草稿）：之后出错也不能当「什么都没发生」
  markSideEffect('draft');

  // ── 6. 关「通知权限」弹窗（坑位①：遮挡表单）────────────────────────
  await closeNotificationDialog(page);

  // ── 7. 标题 ───────────────────────────────────────────────────────────
  const TITLE_SEL = 'input[placeholder="请输入稿件标题"]';
  await fillPlainInput(page, TITLE_SEL, title, 'B站稿件标题');
  const titleRead = await page.evaluate(() => {
    const t = document.querySelector('input[placeholder="请输入稿件标题"]');
    return t ? t.value : '';
  });
  if (titleRead.trim() !== title) {
    throw new Error(`标题回读不一致（填的是 "${titleRead}"，期望 "${title}"）`);
  }
  log(STEP, `标题已填 ✓（${[...title].length} 字）`);

  // ── 8. 简介（contenteditable 富文本）─────────────────────────────────
  await fillRichText(page, body);
  const descRead = await page.evaluate(() => {
    const el =
      document.querySelector('.ql-editor') || document.querySelector('[contenteditable="true"]');
    return el ? (el.innerText || el.textContent || '').replace(/​/g, '').trim() : '';
  });
  const norm = (s) => String(s || '').replace(/​/g, '').replace(/\s+/g, '');
  if (!norm(descRead).includes(norm(body).slice(0, 30))) {
    warn(
      STEP,
      `简介回读与输入不一致（读到 ${descRead.length} 字 / 期望 ${body.length} 字），请人工核对截图`
    );
  } else {
    log(STEP, `简介已填 ✓（回读 ${descRead.length} 字）`);
  }

  // ── 9. 分区（坑位⑤：未配置就整段跳过，绝不猜）─────────────────────────
  const category =
    'category_hint' in args ? String(args.category_hint || '') : cfg.hint('bilibili', 'category_hint');
  if (!category) {
    cfg.warnSkipped('bilibili', 'category_hint', 'B站分区');
    fieldsReport.skippedUnset('category', 'unset');
  } else {
    const catRes = await setCategory(page, category);
    if (catRes.ok) {
      fieldsReport.applied('category', job?.field_sources?.category || 'args', category, catRes.actual || category);
    } else {
      fieldsReport.failed('category', job?.field_sources?.category || 'args', category, catRes.actual || 'unverified', 'category_click_unverified');
    }
  }

  // ── 9.2 类型（自制/转载）显式控制，未传不改表单默认 ───────────────────
  if (explicitSourceType === 'self' || explicitSourceType === 'reprint') {
    const typeLabel = explicitSourceType === 'reprint' ? '转载' : '自制';
    const typeHit = await page.evaluate((lbl) => {
      const el = [...document.querySelectorAll('.check-radio-v2-container, [role="radio"], label, span')].find(
        (x) => (x.textContent || '').trim() === lbl && x.getBoundingClientRect().width > 0
      );
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, typeLabel);
    if (typeHit) {
      await page.mouse.click(typeHit.x, typeHit.y, { label: `B站类型=${typeLabel}` });
      await humanDelay(300, 600, STEP);
      fieldsReport.applied('source_type', job?.field_sources?.source_type || 'args', explicitSourceType, typeLabel);
      if (explicitSourceType === 'reprint' && args.sourceUrl) {
        await fillPlainInput(page, 'input[placeholder*="来源"], input[placeholder*="转载"]', String(args.sourceUrl), '转载来源链接').catch(() => {});
      }
    } else {
      // R9 D-13a：页面定位不到「自制/转载」行时，把**投稿页可见的设置行文本**采样出来
      // 进告警 —— 现场证据随日志留档，下一轮就能判「平台真没有这行」还是「文案变了」。
      // （R9 case 13 实测截图：视野内只有 封面/标题/创作声明/分区/标签/简介/定时发布/加入合集，无「类型」行。）
      const visibleRows = await page
        .evaluate(() => {
          const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
          const out = [];
          for (const el of document.querySelectorAll('div,span,label')) {
            if (el.children.length !== 0) continue;
            const t = clean(el.textContent);
            if (!t || t.length > 14) continue;
            const r = el.getBoundingClientRect();
            if (r.width < 20 || r.height < 10) continue;
            if (/设置|封面|标题|声明|分区|标签|简介|定时|合集|来源|类型|发布/.test(t)) out.push(t);
          }
          return [...new Set(out)].slice(0, 14);
        })
        .catch(() => []);
      const evidence = visibleRows.length ? `投稿页可见设置行：[${visibleRows.join(' / ')}]` : '（可见设置行采样为空）';
      warn(STEP, `未找到类型选项「${typeLabel}」—— ${evidence}。若平台确已移除该行，请人工发布前自查「自制/转载」标记（R9 D-13a）`);
      fieldsReport.failed('source_type', job?.field_sources?.source_type || 'args', explicitSourceType, 'not_found', 'type_option_missing（' + evidence + '）');
    }
  } else {
    fieldsReport.skippedUnset('source_type', 'unset');
  }

  // ── 9.5 合集/播单（精确匹配，绝不模糊猜测）────────────────────────────
  let collectionResult = { status: 'unset' };
  if (collectionName) {
    collectionResult = await setBilibiliCollectionExact(page, collectionName);
    if (collectionResult.ok) {
      log(STEP, `合集/播单已精确匹配选定：「${collectionName}」✓`);
      fieldsReport.applied('collection', job?.field_sources?.collection || 'args', collectionName, collectionResult.got);
    } else {
      warn(STEP, `合集/播单未选上（期望「${collectionName}」，${collectionResult.reason}）—— 绝不猜相似项，请人工核对`);
      fieldsReport.failed('collection', job?.field_sources?.collection || 'args', collectionName, collectionResult.got || '', collectionResult.reason || 'collection_mismatch');
    }
  } else {
    fieldsReport.skippedUnset('collection', 'unset');
  }

  // ── 10. 创作声明（Wave 4C：5 个安全枚举 + 兼容 legacy ai_generated）──────
  const wantContentDecl = args.contentDeclaration ?? job?.fields?.content_declaration;
  if (wantContentDecl !== undefined && wantContentDecl !== null && String(wantContentDecl).trim() !== '') {
    const rawDecl = String(wantContentDecl).trim();
    if (BILIBILI_FORBIDDEN_DECLARATIONS.has(rawDecl)) {
      warn(STEP, `创作声明命中红线禁止项（${rawDecl}）→ 拒绝写入`);
      fieldsReport.failed('content_declaration', job?.field_sources?.content_declaration || 'args', rawDecl, 'blocked', 'forbidden_declaration');
    } else {
      const dr = await setBilibiliVideoContentDeclaration(page, rawDecl, { step: STEP });
      if (dr.ok) {
        log(STEP, `创作声明：${dr.label} ✓`);
        fieldsReport.applied('content_declaration', job?.field_sources?.content_declaration || 'args', rawDecl, dr.status || 'applied', dr.label);
      } else if (dr.status === 'failed') {
        warn(STEP, `创作声明失败（${dr.reason}）`);
        fieldsReport.failed('content_declaration', job?.field_sources?.content_declaration || 'args', rawDecl, 'failed', dr.reason);
      } else {
        const diagStr = dr.diag ? ` diag=${JSON.stringify(dr.diag)}` : '';
        warn(STEP, `创作声明未确认（${dr.reason}${diagStr}）`);
        fieldsReport.unverified('content_declaration', job?.field_sources?.content_declaration || 'args', rawDecl, `${dr.reason}${diagStr}`);
      }
    }
    fieldsReport.skippedUnset('ai_generated', 'legacy_superseded');
  } else if (wantDeclare) {
    await setDeclaration(page);
    fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true, '含AI生成内容');
    fieldsReport.skippedUnset('content_declaration', 'legacy_ai_generated_used');
  } else {
    log(STEP, 'ai_generated = false 或传了 noDeclare → 跳过创作声明（未碰声明控件）');
    fieldsReport.skippedUnset('ai_generated', job?.field_sources?.ai_generated || 'unset');
    fieldsReport.skippedUnset('content_declaration', 'unset');
  }

  // ── 10.2 定时发布（v2.7.0）─────────────────────────────────────────────
  //   具体时刻 → 真填写：开定时开关 → 设日期/时/分 → 回读 → 留在定时态，交人工点「提交投稿」
  //   true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（verified_readonly，不再算 applied）
  let biliScheduleFailed = false;
  const rawBiliSchedule = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
  const schedParsed = parseScheduleAt(rawBiliSchedule);
  const schedSrc = job?.field_sources?.schedule_at || 'args';
  if (schedParsed.kind === 'unset') {
    fieldsReport.skippedUnset('schedule_at', 'unset');
  } else if (!schedParsed.ok) {
    warn(STEP, `B站定时发布格式非法（${schedParsed.code}）→ 不写定时`);
    biliScheduleFailed = true;
    fieldsReport.failed('schedule_at', schedSrc, String(rawBiliSchedule), 'failed', schedParsed.code);
  } else if (schedParsed.kind === 'verify') {
    const sr = await verifyBilibiliVideoSchedule(page, { step: STEP });
    if (sr.ok) {
      fieldsReport.verifiedReadonly('schedule_at', schedSrc, String(rawBiliSchedule), sr.dates?.join(' ') || '');
    } else {
      warn(STEP, `B站定时发布只读校验未完成（${sr.reason}）`);
      fieldsReport.unverified('schedule_at', schedSrc, String(rawBiliSchedule), sr.reason);
    }
  } else {
    const sf = await fillBilibiliVideoSchedule(page, shanghaiParts(schedParsed.ms), { step: STEP });
    if (sf.ok) {
      log(STEP, `B站定时发布已填入并回读：${sf.readback}（停在定时态，交人工点「提交投稿」）`);
      fieldsReport.applied('schedule_at', schedSrc, String(rawBiliSchedule), sf.readback);
    } else {
      warn(STEP, `B站定时发布填写失败（${sf.reason}）→ 交人工，不降级为立即发布`);
      if (sf.diagDom) {
        const dj = JSON.stringify(sf.diagDom);
        for (let i = 0; i < dj.length; i += 3000) warn(STEP, 'B站定时发布失败 DOM 现状[' + i + ']：' + dj.slice(i, i + 3000));
      }

      biliScheduleFailed = true;
      fieldsReport.failed('schedule_at', schedSrc, String(rawBiliSchedule), sf.reason || 'failed', sf.reason || 'schedule_fill_failed');
    }
  }

  // ── 10.5 更多设置（R11-04）：展开 → 14 项读状态 → 显式给值的安全项按需点击 ──
  // 铁律：**先读状态**；默认已开的开关（水印/允许二创）目标值一致就不点（禁止盲点把开关点关）；
  // 粉丝动态输入框（含 value="aaaaaaaa" 脏默认）只观察不写；商业推广/必火推广只读不碰。
  const moreSettings = await applyVideoMoreSettings(page, args, { job, fieldsReport });
  void moreSettings;

  // ── 11. 封面（坑位⑧⑨⑩⑪：双比例分传 + 完成 + 终验）─────────────────
  const coversOk = await setCovers(page, coverFile, coverAlt);

  // ── 12. 标签（坑位②③：**必须放在填单最后**）─────────────────────────
  // ⚠️ 2026-10-22 实测：标签放在**填单中途**（简介之后）时，平台重绘会把刚建的 chip
  //    冲掉 —— 9 个只落 5 个（补漏轮也补不回来，输入框同时还在丢值）。
  //    放在**其他字段都填完之后**（与人工操作顺序一致）→ 9 个全部落上、平台计数 = 9。
  let tagsApplied = false;
  let tagsReadback = [];
  const dialogStillOpen = await coverDialogOpen(page).catch(() => false);
  if (!dialogStillOpen) {
    await fillTags(page, tags);
    tagsReadback = await readChips(page).catch(() => []);
    tagsApplied = tagsReadback.length > 0;
  } else {
    warn(
      STEP,
      '封面弹窗仍未关闭 → **跳过标签**（此时点标签会点在弹窗上 → 拉起文件选择器 → 脚本崩）'
    );
  }

  // ── 13. 收尾：截图 + 停在「提交投稿」前 ──────────────────────────────
  const pub = await page.evaluate(() => {
    // ⚠️ 按钮文案有两个版本：「提交投稿」/「立即投稿」（2026-10-22 实测新页是后者）
    const el = [...document.querySelectorAll('button,div,a,span')].find(
      (b) =>
        /^(提交投稿|立即投稿)$/.test((b.textContent || '').trim()) &&
        b.getBoundingClientRect().width > 0
    );
    return el
      ? { w: Math.round(el.getBoundingClientRect().width), text: (el.textContent || '').trim() }
      : null;
  });
  const shotPath = await shot(page, `bilibili-${Date.now()}-ready`);
  log(STEP, `投稿按钮：${pub ? `存在（未点击，「${pub.text}」w=${pub.w}）` : '未找到'}`);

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
      slot: args.slot || 'bilibili',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log('════════════════════════════════════════');

  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  // category / source_type / collection / ai_generated 在填单过程中已经记进 fieldsReport。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['title', 'body_file', 'video', 'tags', 'cover', 'collection', 'category', 'source_type', 'content_declaration', 'ai_generated', 'schedule_at', 'watermark', 'video_visibility', 'recreate_allowed', 'close_danmaku', 'comment_enabled', 'featured_comment', 'hide_in_space', 'fans_dynamic', 'subtitles'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      fieldsReport.applied('title', job?.field_sources?.title || 'args', title, titleRead);
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', body.length, descRead.length);
      fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile));
      if (tagsApplied) fieldsReport.applied('tags', job?.field_sources?.tags || 'args', tags, tagsReadback);
      else fieldsReport.failed('tags', job?.field_sources?.tags || 'args', tags, tagsReadback, dialogStillOpen ? 'skipped_cover_dialog_open' : 'tags_not_applied');
      if (coversOk) fieldsReport.applied('cover', 'job', path.basename(coverFile), path.basename(coverFile));
      else fieldsReport.failed('cover', 'job', path.basename(coverFile), 'incomplete', 'cover_upload_incomplete');
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'bilibili',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: body,
      probe: Boolean(args.publishProbe || args['publish-probe']),
      report: finish.report(),
      finish: finish.fromCommit,
      markSideEffect,
      scheduleFailed: biliScheduleFailed,
      log,
      warn,
    });
  } else {
    finish('ready', { handoff: true, ...(biliScheduleFailed ? { scheduleFailed: true } : {}) }, true);
    if (handoff) {
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「提交投稿」。');
    }
  }
  // **不调用 task.finish()** —— finish 会关掉页面，用户就点不到了。
}, { step: STEP }));

// 离线回归导出（R11-D1/D1b：06_tools/tests/r11-defects.test.mjs 直接调；applyVideoMoreSettings 已在定义处 export）
export { ensureMoreSettingsOpen, moreSettingsOpen };


// ─────────────────────────────────────────────────────────────────────────
//  局部工具函数
// ─────────────────────────────────────────────────────────────────────────

/** 读遗留 B站页的标题框是否已填（交割护栏用，导航前做） */
async function page_guard_title(task) {
  for (const t of await task.tabs()) {
    if (!t.url || !/member\.bilibili\.com/.test(t.url)) continue;
    const v = await t.page
      .evaluate(() => {
        const el = document.querySelector('input[placeholder="请输入稿件标题"]');
        return el ? el.value.trim() : '';
      })
      .catch(() => '');
    if (v) return { url: t.url, title: v };
  }
  return null;
}

/** 关「通知权限」对话框（坑位①）。真实 mouse.click，不用合成 click */
async function closeNotificationDialog(page) {
  const pos = await page.evaluate(() => {
    const d = document.querySelector('.videoup-notification-dialog');
    if (!d) return null;
    const b = [...d.querySelectorAll('button, .bcc-btn')].find((x) =>
      /知道了|我知道|关闭/.test(x.textContent || '')
    );
    const target = b || d.querySelector('[class*="close"]');
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (r.width <= 0) return null;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (target.textContent || '').trim() };
  });
  if (!pos) {
    log(STEP, '未发现「通知权限」弹窗（可能本轮未弹）');
    return false;
  }
  await page.mouse.click(pos.x, pos.y, { label: '关闭通知权限弹窗' });
  await humanDelay(900, 1800, STEP);
  log(STEP, `「通知权限」弹窗已关（点了「${pos.text || '关闭'}」）`);
  return true;
}

/** 填普通 input：先 fill，失败/没落上就退回「点击 + 逐字输入」 */
async function fillPlainInput(page, selector, text, label) {
  try {
    await page.fill(selector, text);
    await humanDelay(250, 600, STEP);
    const v = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? el.value : '';
    }, selector);
    if (v.trim() === text.trim()) return true;
    warn(STEP, `${label}：fill 后回读不一致，改用键盘输入`);
  } catch (e) {
    warn(STEP, `${label}：fill 失败（${e.message}），改用键盘输入`);
  }
  // 兜底：定位坐标 → 点击 → 键盘输入
  const pos = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, selector);
  if (!pos) throw new Error(`${label}：找不到输入框 ${selector}`);
  await page.mouse.click(pos.x, pos.y, { label: `聚焦${label}` });
  await humanDelay(200, 500, STEP);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  for (const c of text.match(/[\s\S]{1,30}/g) || [text]) {
    await page.keyboard.type(c);
    await humanDelay(30, 110, STEP);
  }
  return true;
}

/** 填富文本简介（contenteditable）。逐字输入 + 回读 */
async function fillRichText(page, text) {
  const pos = await page.evaluate(() => {
    const el =
      document.querySelector('.ql-editor') || document.querySelector('[contenteditable="true"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.x + 60, y: r.y + 20 };
  });
  if (!pos) throw new Error('未找到简介编辑器（.ql-editor / [contenteditable="true"]）');
  await page.mouse.click(pos.x, pos.y, { label: '聚焦B站简介框' });
  await humanDelay(250, 600, STEP);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  for (const c of text.match(/[\s\S]{1,30}/g) || [text]) {
    await page.keyboard.type(c);
    await humanDelay(30, 110, STEP);
  }
  await humanDelay(300, 900, STEP);
  log(STEP, `简介正文已输入（${[...text].length} 字）`);
}

/** 清预填杂词 chip（坑位③）：不属于目标标签的一律删掉 */
async function removeForeignChips(page, tags) {
  for (let round = 0; round < 3; round++) {
    const targets = await page.evaluate((want) => {
      const out = [];
      for (const chip of [...document.querySelectorAll('#tag-container .label-item-v2-container')]) {
        const t = ((chip.querySelector('.label-item-v2-content') || {}).textContent || '').trim();
        if (want.includes(t)) continue;
        const svg = chip.querySelector('svg.close');
        if (!svg) continue;
        const r = svg.getBoundingClientRect();
        if (r.width <= 0) continue;
        out.push({ t, x: r.x + r.width / 2, y: r.y + r.height / 2 });
      }
      return out;
    }, tags);
    if (!targets.length) return;
    for (const c of targets) {
      await page.mouse.click(c.x, c.y, { label: '删除预填标签' });
      await humanDelay(500, 1100, STEP);
      log(STEP, `已删除预填杂词 chip: ${c.t}`);
    }
  }
}

/** 标签：逐词 type → 回读输入值 → Enter 创建 → 回读 chip（坑位②） */
async function fillTags(page, tags) {
  // ⚠️ 封面弹窗还开着就别动标签：坐标会点在弹窗上 → 拉起文件选择器 → 脚本直接崩
  //   （2026-10-22 实测踩过：封面失败后继续填标签，脚本在 mouse.click 上抛 filechooser 异常退出）
  if (await coverDialogOpen(page)) {
    warn(STEP, '封面弹窗还开着 → 跳过标签（避免点到弹窗触发文件选择器）');
    return;
  }
  await removeForeignChips(page, tags);

  const inputPos = await page.evaluate(() => {
    const el = [...document.querySelectorAll('input')].find(
      (x) => /标签/.test(x.placeholder || '') && x.getBoundingClientRect().width > 0
    );
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!inputPos) {
    warn(STEP, '标签输入框未找到 —— 本单无标签，发布前请人工补');
    return;
  }

  // ⚠️ 2026-10-22 新增：**先问平台哪些标签允许自定义添加**。
  //   B站把部分热词设成「话题专用」，平台侧直接拒建（回车后输入框被清空、无 chip、
  //   无提示）—— 脚本反复重试也没用。实测「Claude」就是这种词：
  //   GET /x/vupre/web/topic/tag/check?tag=Claude
  //   → {"data":{"code":-1,"content":"当前tag为话题专用，不允许自定义添加，可在话题搜索页进行搜索"}}
  //   → 预检命中就跳过并如实告警，别再让「发布前请人工补」背锅。
  const blocked = new Map();
  try {
    const res = await page.evaluate(async (list) => {
      const out = {};
      await Promise.all(
        list.map(async (t) => {
          try {
            const r = await fetch(`/x/vupre/web/topic/tag/check?tag=${encodeURIComponent(t)}`, {
              credentials: 'include',
            });
            const j = await r.json();
            const d = (j && j.data) || {};
            out[t] = { code: d.code, content: d.content || '' };
          } catch (_) {
            out[t] = { code: null, content: '' };
          }
        })
      );
      return out;
    }, tags);
    for (const [t, v] of Object.entries(res || {})) {
      if (v && v.code === -1) blocked.set(t, v.content);
    }
  } catch (e) {
    warn(STEP, `标签可创建性预检失败（${String(e.message).slice(0, 60)}）→ 按常规逐词创建`);
  }
  for (const [t, c] of blocked) {
    log(STEP, `标签「${t}」平台不允许自定义添加（${c}）→ 跳过`);
  }

  const failed = [];

  /**
   * 建一个标签。
   * ⚠️ **节奏不能快**（2026-10-22 实测）：B站的标签组件有自己的防抖/重绘，
   *    连着快速加标签时，**刚建的 chip 会被平台重绘冲掉**（当时 9 个只落 5 个：
   *    创建后立刻回读还在，几秒后消失，平台计数也跟着变成 5）。
   *    放慢到「打字后 ≥2.2s、回车后 ≥2.5s」后，9 个全部落上（平台计数 = 9）。
   */
  const createTag = async (t) => {
    for (let i = 0; i < 3; i++) {
      if ((await readChips(page)).includes(t)) return true;

      // ⚠️ **每次都要重新定位输入框**（2026-10-22 实测的真凶）：
      //    chip 变多 → 标签行换行 → 输入框的 y 坐标下移。复用一次算好的坐标，
      //    从第 5 个标签起就点空了 → 输入框没焦点 → 键盘输入打不进去 →
      //    回读输入值是 ""（报「输入值异常」）→ 标签建不出来。
      //    （对照实验：每步都重算坐标的写法，9 个标签全部落上。）
      const pos = await page.evaluate(() => {
        const el = [...document.querySelectorAll('input')].find(
          (x) => /标签/.test(x.placeholder || '') && x.getBoundingClientRect().width > 0
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!pos) {
        warn(STEP, '标签输入框没找到');
        return false;
      }
      await page.mouse.click(pos.x, pos.y, { label: '聚焦标签输入框' });
      // 点空了就直接重试（打字前先确认焦点真在输入框上）
      const focused = await page.evaluate(() => {
        const el = document.activeElement;
        return !!(el && el.tagName === 'INPUT' && /标签/.test(el.placeholder || ''));
      });
      if (!focused) {
        warn(STEP, `标签输入框没获得焦点（第 ${i + 1} 次）→ 重新定位再试`);
        continue;
      }
      // 重试时多等一会：输入框组件可能被平台重绘过，要等它稳定下来再打字
      await humanDelay(i === 0 ? 250 : 700, i === 0 ? 450 : 1200, STEP);
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Delete');
      await humanDelay(180, 320, STEP);
      // 逐字 type（publish-kit 同款：type 后必须回读输入值）
      for (const c of t.match(/[\s\S]{1,20}/g) || [t]) {
        await page.keyboard.type(c);
        await humanDelay(40, 100, STEP);
      }
      // 条件等待输入值稳定（替代固定 2.2-3.0s 盲等）
      let val = null;
      await waitForBiliTagCreated(
        async () => {
          val = await page.evaluate(() => {
            const i2 = [...document.querySelectorAll('input')].find((x) =>
              /标签/.test(x.placeholder || '')
            );
            return i2 ? i2.value : null;
          });
          return val === t;
        },
        { timeoutMs: 1800, intervalMs: 200 }
      );
      if (val !== t) {
        warn(STEP, `标签「${t}」输入值异常（读到 ${JSON.stringify(val)}），重试`);
        continue;
      }
      // 回车创建（权威口径 = 平台自己的「还可以添加 N 个标签」，不是 DOM 回读数）
      await page.keyboard.press('Enter');
      if (await waitForBiliTagCreated(async () => (await readChips(page)).includes(t), { timeoutMs: 3200, intervalMs: 250 })) {
        return true;
      }
      // 兜底：点平台的「推荐标签」项（.hot-tag-item）
      const cand = await page.evaluate((tag) => {
        const el = [...document.querySelectorAll('.hot-tag-item')].find(
          (e) => (e.textContent || '').trim() === tag && e.getBoundingClientRect().width > 0
        );
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, t);
      if (cand) {
        await page.mouse.click(cand.x, cand.y, { label: '选择标签候选' });
        if (await waitForBiliTagCreated(async () => (await readChips(page)).includes(t), { timeoutMs: 3200, intervalMs: 250 })) {
          return true;
        }
      }
    }
    return false;
  };

  for (const t of tags) {
    if (blocked.has(t)) {
      continue;
    }
    const ok = await createTag(t);
    log(STEP, `${ok ? '✓' : '✗'} 标签 ${t}`);
    if (!ok) failed.push(t);
  }

  // ⚠️ 补漏轮：平台重绘可能把刚建的 chip 冲掉 → 收尾按 chip 列表再核一遍并补
  {
    const chips = await readChips(page);
    const missing = tags.filter((t) => !blocked.has(t) && !chips.includes(t));
    if (missing.length) {
      log(STEP, `补漏轮：${missing.join('、')} 没落上，再来一次`);
      for (const t of missing) {
        const ok = await createTag(t);
        if (ok) {
          const i = failed.indexOf(t);
          if (i >= 0) failed.splice(i, 1);
        }
      }
    }
  }
  const selected = await readChips(page);
  // ⚠️ 2026-10-22 修正：**「容器虚拟滚动」是错的结论**。
  //   权威口径是平台自己的计数「还可以添加 N 个标签」：N=5 就说明只落了 5 个（10-N），
  //   不是渲染虚拟化。之前把「DOM 回读 5 / 创建 10」当成虚拟滚动 → 5 个标签真丢了没人管。
  //   正确做法：**平台计数为准**，DOM 回读只作辅助。
  const remain = await readTagCounter(page);
  const used = remain === null ? null : TAG_MAX - remain;
  log(
    STEP,
    `标签回读（DOM 可见 ${selected.length} 个 / 平台计数 ${used ?? '?'} 个 / 创建 ${tags.length} 个）：` +
      `${selected.join(',')}` +
      (used !== null && used < tags.length ? ` ⚠ 平台只认 ${used} 个，缺 ${tags.length - used} 个` : '')
  );
  if (failed.length) {
    warn(STEP, `有 ${failed.length} 个标签没落上（${failed.join(',')}）—— 发布前请人工补`);
  }
  if (blocked.size) {
    warn(
      STEP,
      `有 ${blocked.size} 个标签平台不允许自定义添加（${[...blocked.keys()].join(',')}）` +
        ' → 平台侧规则，只能走 B站话题搜索页添加，不是脚本 bug'
    );
  }
}

/** 分区（坑位⑤）：点 .video-human-type .select-controller → 滚入视口点面板里的一级分区 → 回读（含 DOM click 兜底） */
async function setCategory(page, category) {
  let lastCur = null;
  for (let round = 1; round <= 3; round++) {
    const zc = await page.evaluate(() => {
      const c = document.querySelector('.video-human-type .select-controller');
      if (!c) return null;
      c.scrollIntoView({ block: 'center', inline: 'center' });
      const r = c.getBoundingClientRect();
      if (r.width <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!zc) {
      await humanDelay(1200, 2200, STEP);
      continue;
    }
    await page.mouse.click(zc.x, zc.y, { label: '打开分区下拉' });
    await humanDelay(1000, 1600, STEP);
    const opt = await page.evaluate((name) => {
      const e = [...document.querySelectorAll('*')].find(
        (x) =>
          x.offsetParent !== null &&
          x.childElementCount === 0 &&
          (x.textContent || '').trim() === name &&
          /item-cont-main|drop-list-v2-item|f-item-content/.test((x.className || '').toString() + ' ' + (x.parentElement?.className || '').toString())
      );
      if (!e) return null;
      e.scrollIntoView({ block: 'center', inline: 'center' });
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, category);
    if (!opt) {
      warn(STEP, `分区面板未出现「${category}」项（第 ${round} 轮），重试…`);
      continue;
    }
    await humanDelay(200, 350, STEP);
    await page.mouse.click(opt.x, opt.y, { label: '选择分区' });
    await humanDelay(800, 1400, STEP);
    let cur = await page.evaluate(() => {
      const e = document.querySelector('.video-human-type .select-item-cont');
      return e ? (e.textContent || '').trim() : null;
    });
    if (cur !== category) {
      // 坐标点击未命中（常见于下拉内部滚动容器裁切）→ DOM click 兜底（点节点及其父项）
      await page.evaluate((name) => {
        const e = [...document.querySelectorAll('*')].find(
          (x) =>
            x.offsetParent !== null &&
            x.childElementCount === 0 &&
            (x.textContent || '').trim() === name &&
            /item-cont-main|drop-list-v2-item|f-item-content/.test((x.className || '').toString() + ' ' + (x.parentElement?.className || '').toString())
        );
        if (!e) return;
        e.scrollIntoView({ block: 'center', inline: 'center' });
        e.click();
        if (e.parentElement) e.parentElement.click();
      }, category);
      await humanDelay(800, 1400, STEP);
      cur = await page.evaluate(() => {
        const e = document.querySelector('.video-human-type .select-item-cont');
        return e ? (e.textContent || '').trim() : null;
      });
    }
    lastCur = cur;
    if (cur === category) {
      log(STEP, `分区：${category}（回读 ✓）`);
      return { ok: true, actual: cur };
    }
    warn(STEP, `分区点击未生效（回读 ${JSON.stringify(cur)}），重试…`);
  }
  warn(STEP, `分区未设为「${category}」（保留系统推荐 ${JSON.stringify(lastCur)}）—— 发布前请人工改选`);
  return { ok: false, actual: lastCur };
}

/** 找创作声明下拉（坑位⑥⑦）：优先 .statement-main 精确定位，必要时切「更多设置」 */
async function findDeclarationSelect(page) {
  return page.evaluate(() => {
    const stmt = document.querySelector('.statement-main .bcc-select');
    if (stmt && stmt.offsetParent !== null) {
      stmt.scrollIntoView({ block: 'center' });
      const r = stmt.getBoundingClientRect();
      if (r.width > 0) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    const e = [...document.querySelectorAll('input')].find(
      (x) => x.placeholder && x.placeholder.includes('创作声明') && x.offsetParent !== null
    );
    if (e) {
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    const lab = [...document.querySelectorAll('*')].find(
      (el) =>
        el.childElementCount === 0 &&
        el.textContent.trim() === '创作声明' &&
        el.offsetParent !== null &&
        el.closest('.statement-main')
    );
    if (!lab) return null;
    const lr = lab.getBoundingClientRect();
    let best = null;
    let bestD = Infinity;
    for (const s of document.querySelectorAll('[class*="bcc-select"]')) {
      if (s.offsetParent === null) continue;
      const r = s.getBoundingClientRect();
      const d = Math.abs(r.y + r.height / 2 - (lr.y + lr.height / 2));
      if (d < bestD && r.width > 50) {
        bestD = d;
        best = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
    }
    return bestD < 120 ? best : null;
  });
}

/**
 * 读创作声明当前值：input.value 优先；回退到选择框的显示文本。
 * ⚠️ 2026-11-02：回退分支必须排除下拉列表里的选项节点，
 *   否则「列表里有含AI生成内容」会被误判成「已选中」→ 合规项假阳性。
 */
async function readDeclarationValue(page) {
  return page.evaluate(() => {
    const inp = document.querySelector('.statement-main input.bcc-select-input-inner');
    const v = inp ? (inp.value || '').trim() : '';
    if (v) return v;
    const cands = [
      ...document.querySelectorAll(
        '.statement-main [class*="select-selection"], .statement-main [class*="select-value"], .statement-main [class*="selection"]'
      ),
    ];
    const hit = cands.find((e) => {
      const t = (e.textContent || '').trim();
      if (!t || t.length > 20) return false;
      if (e.closest('[class*="dropdown"], [class*="option"], [role="listbox"]')) return false;
      return true;
    });
    return hit ? (hit.textContent || '').trim() : null;
  });
}

/** 创作声明：真实鼠标点开下拉 → 只认 li.bcc-option → 回读 input 值验证（坑位⑥） */
async function setDeclaration(page) {
  let declared = false;
  for (const toggle of [false, true, false]) {
    if (declared) break;
    if (toggle) {
      // 坑位⑦：声明可能收在「更多设置」折叠区里 —— 只在这时候才展开
      // RT-D17（2026-12-24 probe）：入口 span.label 内新增 span.des 提示子节点，叶子全等匹配
      // 永远落空 → 改结构化：span.label 前缀匹配 + 可见判，优先「父容器 div.title / 含
      // span.des」的新结构命中防误伤（旧 UI 纯叶子同样前缀命中，双向兼容）。
      const more = await page.evaluate(() => {
        const visible = (x) => x && x.offsetParent !== null;
        const cands = [...document.querySelectorAll('span.label')].filter(
          (x) => (x.textContent || '').trim().startsWith('更多设置') && visible(x)
        );
        const e =
          cands.find(
            (x) =>
              x.parentElement &&
              (/title/i.test(String(x.parentElement.className || '')) || x.querySelector('span.des'))
          ) || cands[0];
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (more) {
        await page.mouse.click(more.x, more.y, { label: '展开更多设置' });
        await humanDelay(900, 1600, STEP);
      }
    }
    const sel = await findDeclarationSelect(page);
    if (!sel) continue;
    await page.mouse.click(sel.x, sel.y, { label: '打开创作声明' });
    for (let i = 0; i < 5 && !declared; i++) {
      await humanDelay(800, 1400, STEP);
      const opt = await page.evaluate(() => {
        // ⚠️ 只认 li.bcc-option —— 同文本的 ARTICLE.vu-hover-tips 是悬停气泡，点它无效
        // ⚠️ 2026-11-02 实测：选项文案有变体（「含AI生成内容（必选）」等）→ 归一化后模糊匹配
        const norm = (s) => (s || '').replace(/\s+/g, '');
        const e = [...document.querySelectorAll('li.bcc-option')].find((x) => {
          if (x.offsetParent === null) return false;
          const n = norm(x.textContent);
          return n.includes('AI生成');
        });
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: norm(e.textContent) };
      });
      if (!opt) continue;
      await page.mouse.click(opt.x, opt.y, { label: '勾选含AI生成内容' });
      await humanDelay(800, 1500, STEP);
      let val = await readDeclarationValue(page);
      if (!(val && /AI/.test(val))) {
        // ⚠️ 2026-11-02 实测：坐标点击没生效（回读空）→ 改用 DOM click。
        //   ego lite 的 page 没有 locator()，所以用 evaluate 触发真实 DOM click
        //   （React/Vue 的事件代理会接住冒泡的 click）。
        try {
          const clicked = await page.evaluate(() => {
            const norm = (s) => (s || '').replace(/\s+/g, '');
            const e = [...document.querySelectorAll('li.bcc-option')].find((x) =>
              norm(x.textContent).includes('AI生成')
            );
            if (!e) return false;
            e.scrollIntoView({ block: 'center' });
            e.click();
            return true;
          });
          if (!clicked) throw new Error('没找到 li.bcc-option');
          await humanDelay(800, 1500, STEP);
          val = await readDeclarationValue(page);
        } catch (e) {
          warn(STEP, `DOM click 兜底失败：${String((e && e.message) || e).slice(0, 60)}…`);
        }
      }
      if (val && /AI/.test(val)) declared = true;
      else warn(STEP, `声明点击未生效（回读 ${JSON.stringify(val)}），重开下拉重试…`);
    }
  }
  if (!declared) {
    throw new Error(
      '创作声明未写上（li.bcc-option 精确点击 + 回读 3 轮未过，已开启声明时必填项不放行）—— 发布前请人工选「含AI生成内容」'
    );
  }
  log(STEP, '创作声明：含AI生成内容（回读验证 ✓）');
}

// ══ R11（R11-04）B站视频「更多设置」14 项：先读状态，显式给值才按需点击 ═══════════
// 证据：results/loop-r10/page-options-r10.md §3.1 + data/bilibili-video-after-more.json
//（水印 checkbox 默认开 / 允许二创默认开 / 关闭弹幕·评论·精选评论默认未勾 /
//  在个人空间-投稿中隐藏 switch 默认关 / 粉丝动态输入框含 value="aaaaaaaa" 脏默认）。

/** 折叠区是否已展开：以「添加水印」行可见为准（坑位⑦：无条件点「更多设置」会把它点收） */
async function moreSettingsOpen(page) {
  return page
    .evaluate(() => {
      const hit = [...document.querySelectorAll('*')].find(
        (el) =>
          el.childElementCount === 0 &&
          (el.textContent || '').trim() === '添加水印' &&
          el.offsetParent !== null
      );
      return Boolean(hit);
    })
    .catch(() => false);
}

async function ensureMoreSettingsOpen(page, o = {}) {
  // R11-D1b（R11-04 实测）：入口出现前先轮询等待，不早退（失败仍如实 false → 上层
  // skipped_unset + 告警，非阻塞），只读安全策略不变。
  // RT-D17 根因闭环（2026-12-24 live probe，results/loop-r12/bili-more-settings-probe.md）：
  // 入口不是「晚渲染」而是**换了 DOM 形状** —— 标题从叶子 <span class="label">更多设置</span>
  // 变成 <span class="label">更多设置<span class="des">（含声明与权益、视频元素、互动管理等）
  // </span><span…图标/></span>，叶子全等匹配从此永远落空（R11-04/rt2 两轮的「缺席」全是假象）。
  // ① 入口匹配改结构化：span.label 且 textContent.trim().startsWith('更多设置') + offsetParent
  //    可见；优先取「父容器 div.title / 内含 span.des」的新结构命中防误伤（旧 UI 纯叶子同样
  //    前缀命中，双向兼容）。② 移除 document 滚动懒加载：probe 实证 document.scrollingElement
  //    不可滚（真实滚动容器是 div.cc-content-scroll），旧滚动是空操作，且入口上传后即在 DOM。
  // ③ 等待窗 30s → 5s 短轮询兜底：点击真实头部 1 次即展开，无需长等；点击循环保留「点前查
  //    开态 + 点后复核」。
  const waitMs = Number(o.waitMs) > 0 ? Number(o.waitMs) : 5000;
  const deadline = Date.now() + waitMs;
  let entrySeen = false;
  while (Date.now() < deadline) {
    const state = await page
      .evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        // RT-D17 改版：span.label 自身文本仍是「更多设置」但多了 span.des/图标子节点 →
        // 前缀 + 可见判；优先新结构（父容器 title / 含 span.des）防误命中。
        const entryHit = (() => {
          const cands = [...document.querySelectorAll('span.label')].filter(
            (el) => (el.textContent || '').trim().startsWith('更多设置') && visible(el)
          );
          return Boolean(
            cands.find(
              (el) =>
                el.parentElement &&
                (/title/i.test(String(el.parentElement.className || '')) || el.querySelector('span.des'))
            ) || cands[0]
          );
        })();
        const openHit = Boolean(
          [...document.querySelectorAll('*')].find(
            (el) =>
              el.childElementCount === 0 &&
              (el.textContent || '').trim() === '添加水印' &&
              visible(el)
          )
        );
        return { open: openHit, entry: entryHit };
      })
      .catch(() => null);
    if (state) {
      if (state.open) return true;
      if (state.entry) {
        entrySeen = true;
        break;
      }
    }
    await humanDelay(500, 900, STEP);
  }
  if (!entrySeen) return moreSettingsOpen(page);
  for (let i = 0; i < 3; i++) {
    if (await moreSettingsOpen(page)) return true;
    const more = await page
      .evaluate(() => {
        const visible = (x) => x && x.offsetParent !== null;
        const cands = [...document.querySelectorAll('span.label')].filter(
          (x) => (x.textContent || '').trim().startsWith('更多设置') && visible(x)
        );
        const e =
          cands.find(
            (x) =>
              x.parentElement &&
              (/title/i.test(String(x.parentElement.className || '')) || x.querySelector('span.des'))
          ) || cands[0];
        if (!e) return null;
        e.scrollIntoView({ block: 'center' });
        const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (!more) return false;
    await page.mouse.click(more.x, more.y, { label: '展开更多设置' });
    await humanDelay(1000, 1800, STEP);
  }
  return moreSettingsOpen(page);
}

/** 逐项读状态（页面原文 label → 最近含控件的行容器）。读不到 = null，不猜。 */
function readMoreSettingsState(page) {
  return page.evaluate(() => {
    const visible = (el) => el && el.offsetParent !== null;
    const leafByText = (text) =>
      [...document.querySelectorAll('*')].find(
        (el) =>
          el.childElementCount === 0 &&
          (el.textContent || '').trim() === text &&
          visible(el)
        ) || null;
    // RT-D17 改版（2026-12-24 probe）：杜比/Hi-Res 等行文案被平台内嵌提示（「杜比音效 稿件需
    // 满足…」），叶子全等落空 → 前缀命中取文本最短者（多条前缀命中时防「开启」误中「开启精选
    // 评论」这类前缀兄弟）。
    const leafByPrefix = (text) => {
      const hits = [...document.querySelectorAll('*')].filter(
        (el) =>
          el.childElementCount === 0 &&
          (el.textContent || '').trim().startsWith(text) &&
          visible(el)
      );
      hits.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
      return hits[0] || null;
    };
    const readCheckLabel = (lab) => {
      const inp = lab.querySelector('input[type="checkbox"]');
      return {
        checked: inp ? Boolean(inp.checked) : /bcc-checkbox-checked/i.test(String(lab.className || '')),
        disabled: inp ? Boolean(inp.disabled) : false,
      };
    };
    // 叶子文案 → 最近（同 Y 线）的 bcc-checkbox（互动设置三勾共用一个父容器，按 Y 距离挑；
    // 同 Y 并列时按 X 距离破平 —— 关闭弹幕/关闭评论/开启精选评论同行三勾不能互串）；
    // 叶子找不着时回退：label.bcc-checkbox 整体文本前缀匹配（textContent 含提示 → startsWith
    // 命中，span.des 类提示文案不再致盲）。
    const nearestCheckbox = (leaf) => {
      const direct = leaf.closest('label.bcc-checkbox');
      if (direct && visible(direct)) return direct;
      let row = leaf.parentElement;
      for (let d = 0; d < 8 && row && row !== document.body; d++) {
        const cands = [...row.querySelectorAll('label.bcc-checkbox')].filter(visible);
        if (cands.length) {
          const lr = leaf.getBoundingClientRect();
          cands.sort((a, b) => {
            const ra = a.getBoundingClientRect();
            const rb = b.getBoundingClientRect();
            return (
              Math.abs(ra.y + ra.height / 2 - (lr.y + lr.height / 2)) -
                Math.abs(rb.y + rb.height / 2 - (lr.y + lr.height / 2)) ||
              Math.abs(ra.x + ra.width / 2 - (lr.x + lr.width / 2)) -
                Math.abs(rb.x + rb.width / 2 - (lr.x + lr.width / 2))
            );
          });
          return cands[0];
        }
        row = row.parentElement;
      }
      return null;
    };
    const checkboxFor = (text) => {
      const leaf = leafByText(text) || leafByPrefix(text);
      if (leaf) {
        const hit = nearestCheckbox(leaf);
        if (hit) return readCheckLabel(hit);
      }
      const labs = [...document.querySelectorAll('label.bcc-checkbox')].filter(visible);
      const hits = labs.filter((lab) => (lab.textContent || '').trim().startsWith(text));
      if (!hits.length) return null;
      hits.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
      return readCheckLabel(hits[0]);
    };
    const switchFor = (text) => {
      const leaf = leafByText(text) || leafByPrefix(text);
      if (!leaf) return null;
      let row = leaf.parentElement;
      for (let d = 0; d < 8 && row && row !== document.body; d++) {
        const sws = [...row.querySelectorAll('.switch-container')].filter(visible);
        if (sws.length) {
          const sw = sws[0];
          const inp = sw.querySelector('input[type="checkbox"], input[type="radio"]');
          const roll = sw.querySelector('.switch-roll, [class*="switch-roll"]');
          const cls = String((roll || sw).className || '') + ' ' + String(sw.className || '');
          return {
            // R2T-D3 收尾（r12b live 实证，r12b-retest-report §2.4）：该控件无 input/aria，
            // ON 唯一标记 = 容器类 switch-container-active（before: `switch-container` →
            // after: `switch-container switch-container-active`，roll 类不变）→ 判据集合补一行。
            checked: Boolean((inp && inp.checked) || /checked|switch-on|switch-container-active/i.test(cls)),
            x: sw.getBoundingClientRect().x + sw.getBoundingClientRect().width / 2,
            y: sw.getBoundingClientRect().y + sw.getBoundingClientRect().height / 2,
            // 原始态（容器/roll 完整 className、aria、input）随读数带出：标记缺失/再改版时，
            // 点击前后写日志与 fieldsReport 留证（switch_diag），读不出就如实 unverified。
            diag: {
              containerCls: String(sw.className || ''),
              rollCls: String((roll && roll.className) || ''),
              hasRoll: Boolean(roll),
              ariaChecked: sw.getAttribute ? sw.getAttribute('aria-checked') : null,
              inpChecked: inp ? Boolean(inp.checked) : null,
            },
          };
        }
        row = row.parentElement;
      }
      return null;
    };
    // 可见范围 radio：span.check-radio-v2-name（页面实测类名），选中态多信号判。
    // RT-D17 改版防再伤：文案全等优先，被提示文案污染时回退前缀（取文本最短者）；选中
    // 标记 probe 实测 DOM 无默认显式标记、点后才有 class 变化且落点不确定（name 或容器）
    // → 自 name 向上读 2 层（radio 容器为止）多信号判，不到行级防跨项误读。
    const radioByName = (text) => {
      const cands = [...document.querySelectorAll('span, div')].filter(
        (el) =>
          /check-radio-v2-name|check-radio-name/i.test(String(el.className || '')) &&
          (el.textContent || '').trim().startsWith(text) &&
          visible(el)
      );
      const name =
        cands.find((el) => (el.textContent || '').trim() === text) ||
        cands.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length)[0];
      if (!name) return null;
      const rect = name.getBoundingClientRect();
      // 锚点：name 向上 2 层内第一个 radio 组件级元素（check-radio 类 / 含 radio input）；
      // 选中标记只读 name + 组件容器两层（不到行级，防跨项误读；probe：默认无显式标记、
      // 点后 class 变化落点不定）。
      const lvl = [name, name.parentElement].filter(Boolean);
      const anchor = lvl.find(
        (n) => /check-radio/i.test(String(n.className || '')) || (n.querySelector && n.querySelector('input[type="radio"]'))
      );
      if (!anchor) return null;
      // D3（R15 探针 2026-12-25 翻转实验实锤，loop-r15 §3）：选中标记的唯一活信号 = name 的
      // **前兄弟** SPAN.check-radio-v2-box 上的 check-radio-v2-box-checked 类（容器/name 两层
      // 类恒定、无 input/aria/data-*）→ 补第五路信号；既有 input.checked / 类正则路径保留
      // 作兼容（其他 check-radio-v2 场景未来若回归 input 形态不受伤）。
      const box =
        (anchor.querySelector && anchor.querySelector('.check-radio-v2-box')) ||
        (name.previousElementSibling && /(^|\s)check-radio-v2-box(\s|$)/.test(String(name.previousElementSibling.className || ''))
          ? name.previousElementSibling
          : null) ||
        null;
      const boxChecked = Boolean(
        box && /(^|\s)check-radio-v2-box-checked(\s|$)/.test(String(box.className || ''))
      );
      const checked =
        boxChecked ||
        Boolean(
          lvl.some((n) => {
            const inp = n.querySelector && n.querySelector('input[type="radio"]');
            return (inp && inp.checked) || /checked|active|is-checked/i.test(String(n.className || ''));
          })
        );
      return { checked, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    };
    // 粉丝动态输入框：只观察（脏默认 value="aaaaaaaa" 不带出、不写）
    let fanValue = null;
    {
      const leaf = leafByText('粉丝动态');
      let row = leaf && leaf.parentElement;
      for (let d = 0; d < 8 && row && row !== document.body; d++) {
        const inputs = [...row.querySelectorAll('input[type="text"], input:not([type])')].filter(
          (i) => visible(i) && !/checkbox|radio/i.test(i.type || 'text')
        );
        if (inputs.length) {
          fanValue = String(inputs[0].value || '');
          break;
        }
        row = row.parentElement;
      }
    }
    return {
      watermark: checkboxFor('添加水印'),
      visibilityPublic: radioByName('公开可见'),
      visibilitySelf: radioByName('仅自己可见'),
      recreateAllowed: checkboxFor('允许二创'),
      dolby: checkboxFor('杜比音效'),
      hires: checkboxFor('Hi-Res无损音质'),
      closeDanmaku: checkboxFor('关闭弹幕'),
      closeComment: checkboxFor('关闭评论'),
      featuredComment: checkboxFor('开启精选评论'),
      fanDynamicValue: fanValue,
      hideInSpace: switchFor('在个人空间-投稿中隐藏'),
      commercialPromotion: checkboxFor('增加商业推广信息'),
    };
  });
}

export const BILIBILI_VIDEO_DECLARATIONS = {
  none: '内容无需标注',
  ai: '含AI生成内容',
  fiction: '含虚构演绎内容',
  personal_view: '个人观点，仅供参考',
  reprint: '内容为转载',
};
export const BILIBILI_FORBIDDEN_DECLARATIONS = new Set(['内容含营销信息', '内容为自制：未经作者允许，禁止转载', 'marketing', 'self_made', 'original_auth']);

const biliClickAt = (page, pt, label, step = STEP, want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 80,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

export async function setBilibiliVideoContentDeclaration(page, value, { step = STEP, timeoutMs = 3000 } = {}) {
  const raw = String(value || '').trim();
  const label = BILIBILI_VIDEO_DECLARATIONS[raw] || (raw === 'ai_generated' ? BILIBILI_VIDEO_DECLARATIONS.ai : '');
  if (!label || BILIBILI_FORBIDDEN_DECLARATIONS.has(raw)) {
    return { ok: false, status: 'failed', reason: `forbidden_or_unknown_content_declaration:${raw}` };
  }
  const read = () =>
    page
      .evaluate(() => {
        const inp = document.querySelector('.statement-main .bcc-select input.bcc-select-input-inner, .statement-main input.bcc-select-input-inner');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return { value: String(inp.value || '').trim(), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
  const cur = await read();
  if (!cur) return { ok: false, status: 'unverified', reason: 'statement_select_not_found' };
  if (cur.value === label) return { ok: true, status: 'already_matched', actual: cur.value, label };
  await biliClickAt(page, cur, '打开创作声明下拉', step);
  await humanDelay(500, 900, step);
  const opt = await page
    .evaluate((want) => {
      const opts = [...document.querySelectorAll('.statement-main li.bcc-option, .bcc-select-list-wrap li.bcc-option')];
      const hit = opts.find((li) => String(li.textContent || '').replace(/\s+/g, '') === want.replace(/\s+/g, ''));
      if (!hit) return null;
      hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, n: opts.length };
    }, label)
    .catch(() => null);
  if (!opt) {
    await page.evaluate(() => document.querySelector('.statement-main .section-title-content-main')?.click()).catch(() => {});
    return { ok: false, status: 'unverified', reason: `content_declaration_option_not_found:${label}` };
  }
  await biliClickAt(page, opt, `选择创作声明:${label}`, step);
  await humanDelay(500, 900, step);
  const deadline = Date.now() + timeoutMs;
  let after = null;
  while (Date.now() < deadline) {
    after = await read();
    if (after && after.value === label) {
      return { ok: true, status: 'applied', actual: after.value, label, diag: { actual: after.value, optionClicked: true, menuVisible: false, optionsFound: opt.n } };
    }
    await sleep(150);
  }
  return { ok: false, status: 'unverified', reason: 'content_declaration_readback_mismatch', diag: { actual: after?.value || null, optionClicked: true, menuVisible: false, optionsFound: opt.n } };
}

/**
 * v2.7.0：B站视频「定时发布」真填写（.time-container .switch-container + .time-picker，div-picker）。
 *   开定时开关 → 日期 div-picker 日历选天 → 时/分 bcc 下拉选值 → 回读 p.date-show / 输入框 == 目标时刻
 *   → **留在定时态**（不点「提交投稿」，也绝不点任何发布按钮）。
 * 回读不一致一律如实返回 {ok:false, reason}，调用方记 failed + scheduleFailed（禁止降级为立即发布）。
 */
/**
 * 失败取证：把「定时发布」区域的 DOM 现状 dump 出来（开关 / picker / 页面文案）。
 * 2026-12-31 W2：schedule_picker_not_ready 只有一个 reason 看不出根因 → 附 DOM 现状。
 */
async function dumpBiliTimeArea(page) {
  return page
    .evaluate(() => {
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
      const q = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return { found: false };
        const r = el.getBoundingClientRect();
        return {
          found: true,
          cls: String(el.className || '').slice(0, 140),
          text: clean(el.innerText || el.textContent).slice(0, 160),
          visible: r.width > 0 && r.height > 0,
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
      };
      const body = clean(document.body ? document.body.innerText : '');
      return {
        timeContainer: q('.time-container'),
        timeSwitchWrp: q('.time-switch-wrp'),
        switchContainer: q('.time-container .switch-container'),
        switchContainer2: q('.time-switch-wrp .switch-container'),
        timePicker: q('.time-picker'),
        dateShow: q('.time-picker p.date-show'),
        dateShows: [...document.querySelectorAll('.time-picker p.date-show')].map((p) => clean(p.textContent)),
        selectInputs: [...document.querySelectorAll('.time-picker .bcc-select-input-inner')].map((i) => ({ value: String(i.value || ''), text: clean(i.innerText) })),
        timeTexts: (body.match(/定时.{0,40}/g) || []).slice(0, 8),
        pickerHtml: (document.querySelector('.time-picker') || null) ? document.querySelector('.time-picker').outerHTML.slice(0, 6000) : null,
        navArrows: [...document.querySelectorAll('.time-picker [class*="arrow" i], .time-picker [class*="prev" i], .time-picker [class*="next" i], .time-picker [class*="nav" i]')].slice(0, 20).map((el) => {
          const r = el.getBoundingClientRect();
          return { tag: el.tagName, cls: String(el.className || '').slice(0, 100), text: clean(el.textContent || '').slice(0, 24), visible: r.width > 0 && r.height > 0, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
        }),
        leafTexts: [...document.querySelectorAll('.time-picker *')].filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const t = clean(el.textContent || '');
          if (!t || t.length > 8) return false;
          return ![...el.children].some((c) => { const cr = c.getBoundingClientRect(); return cr.width > 0 && cr.height > 0 && clean(c.textContent || '').length > 0; });
        }).slice(0, 200).map((el) => {
          const r = el.getBoundingClientRect();
          return { tag: el.tagName, cls: String(el.className || '').slice(0, 100), text: clean(el.textContent || '').slice(0, 12), rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
        }),

        calendars: [...document.querySelectorAll('[class*="calendar" i], [class*="datepicker" i], [class*="date-picker" i], .bcc-calendar')].map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            cls: String(el.className || '').slice(0, 140),
            text: clean(el.textContent || '').slice(0, 120),
            visible: r.width > 0 && r.height > 0,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            cells: [...el.querySelectorAll('td, [class*="cell" i], [class*="day" i]')].slice(0, 45).map((c) => {
              const cr = c.getBoundingClientRect();
              return {
                tag: c.tagName,
                cls: String(c.className || '').slice(0, 90),
                text: clean(c.textContent || '').slice(0, 12),
                visible: cr.width > 0 && cr.height > 0,
              };
            }),
          };
        }).slice(0, 6),
        timeLikeRows: [...document.querySelectorAll('[class*="time" i]')].slice(0, 20).map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName,
            cls: String(el.className || '').slice(0, 100),
            text: clean(el.innerText || el.textContent).slice(0, 80),
            visible: r.width > 0 && r.height > 0,
          };
        }),
      };
    })
    .catch(() => null);
}

export async function fillBilibiliVideoSchedule(page, target, { step = STEP, timeoutMs = 4000, intervalMs = 200 } = {}) {
  // ── 分钟粒度：B站视频定时面板的**分钟列只有 5 分钟一档** ──
  //   2026-12-31 W2 live 取证（span.time-picker-panel-select-item）：
  //     小时列 24 项 00..23（class 含 time-select-disabled 的不可选）/ 分钟列 12 项 00,05,…,55
  //   → 请求分钟若不是 5 的倍数，平台**根本无法表达**该时刻：向下吸附到最近的 5 分钟槽；
  //     若吸附后距今不足 6 分钟则改为向上取整（保 ≥5 分钟提前量），并**显式告警**说明被吸附。
  let mm = Number(target.mm);
  let snappedFrom = null;
  if (mm % 5 !== 0) {
    const down = Math.floor(mm / 5) * 5;
    const up = down + 5;
    const nowSh = new Date(Date.now() + 8 * 3600 * 1000);
    const nowHM = nowSh.getUTCHours() * 60 + nowSh.getUTCMinutes();
    const candHM = Number(target.hh) * 60 + down;
    mm = candHM - nowHM < 6 ? up : down;
    snappedFrom = Number(target.mm);
    warn(step, 'B站定时分钟粒度只有 5 分钟（平台分钟列只提供 00,05,…,55）→ 请求 ' + target.mm + ' 分已吸附为 ' + String(mm).padStart(2, '0') + ' 分');
  }
  const wantDate = `${target.y}-${target.mo}-${target.da}`;
  const wantDateAlt = [wantDate, `${target.y}/${target.mo}/${target.da}`, `${Number(target.mo)}月${Number(target.da)}日`];
  const wantHm = `${target.hh}:${String(mm).padStart(2, '0')}`;
  const norm = (s) => String(s || '').replace(/\s+/g, '');

  const read = () =>
    page
      .evaluate(() => {
        const sw = document.querySelector('.time-container .switch-container, .time-switch-wrp .switch-container');
        if (!sw) return null;
        // ⚠ 2026-12-31 W2 live：定时发布这一行在视口**下方**（y≈1090 > 视口高 1065）→
        //   不滚进视口就点 → 坐标落在视口外 → 点击落空 → .time-picker 不出现（schedule_picker_not_ready）。
        sw.scrollIntoView && sw.scrollIntoView({ block: 'center' });
        const r = sw.getBoundingClientRect();
        const boxes = [...document.querySelectorAll('.time-picker .bcc-select-input-inner')].map((i) => String(i.value || '').trim());
        const shows = [...document.querySelectorAll('.time-picker p.date-show')].map((p) => String(p.textContent || '').trim());
        return {
          active: /switch-container-active/.test(String(sw.className || '')),
          picker: Boolean(document.querySelector('.time-picker')),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          inputs: boxes,
          timezone: boxes[0] || null,
          dates: shows,
        };
      })
      .catch(() => null);

  const matches = (st) => {
    if (!st) return false;
    const flat = norm([...(st.dates || []), ...(st.inputs || [])].join(' '));
    const hasDate = wantDateAlt.some((d) => flat.includes(norm(d)));
    const hasTime = flat.includes(norm(wantHm)) || ((st.inputs || []).includes(target.hh) && (st.inputs || []).includes(target.mm));
    return hasDate && hasTime;
  };

  const before = await read();
  if (!before) return { ok: false, status: 'unverified', reason: 'schedule_switch_not_found' };
  if (!before.active) {
    await biliClickAt(page, before, '开启定时开关', step);
    await humanDelay(500, 900, step);
  }
  let on = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    on = await read();
    if (on && on.active && on.picker && (on.dates || []).length >= 2) break;
    await sleep(150);
  }
  if (!on || !on.active || !on.picker || (on.dates || []).length < 2) {
    return { ok: false, status: 'failed', reason: 'schedule_picker_not_ready', diag: on, diagDom: await dumpBiliTimeArea(page) };
  }
  if (matches(on)) return { ok: true, status: 'applied', readback: `${wantDate} ${wantHm}`, alreadySet: true };

  // ── 日期：点开日历（p.date-show 第一个）→ 翻到目标年月 → 点目标日 ──
  //   2026-12-31 W2 live 取证：B站视频定时面板 = .time-picker
  //     p.date-show[0] = 日期 / p.date-show[1] = 时刻(HH:MM) / .bcc-select-input-inner = 时区(UTC+08:00)
  //     月份头文本形如 "2026年12月"；前后月是**图标**（class 含 arrow/left/right，不是 button）。
  const datePt = await page
    .evaluate(() => {
      const el = document.querySelector('.time-picker p.date-show') || document.querySelector('.time-picker .bcc-select-input-inner');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!datePt) return { ok: false, status: 'failed', reason: 'schedule_date_control_not_found' };
  await biliClickAt(page, datePt, '打开日期选择器', step);
  await humanDelay(350, 650, step);

  const monthState = () =>
    page
      .evaluate(() => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const pt = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; };
        const desc = (el) => (String(el.className || '') + ' ' + String(el.getAttribute?.('aria-label') || '') + ' ' + String(el.getAttribute?.('title') || '')).toLowerCase();
        const scope = [...document.querySelectorAll('.time-picker *')].filter(isVis);
        const headEl = scope.find((el) => /^\d{4}\s*年\s*\d{1,2}\s*月$/.test(String(el.textContent || '').replace(/\s+/g, ' ').trim()));
        const head = headEl ? String(headEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const m = head.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
        const icons = scope.filter((el) => !el.children.length);
        const left = icons.find((el) => /left|prev|arrow_l|上一/.test(desc(el)));
        const right = icons.find((el) => /right|next|arrow_r|下一/.test(desc(el)));
        return { head, y: m ? Number(m[1]) : 0, mo: m ? Number(m[2]) : 0, left: left ? pt(left) : null, right: right ? pt(right) : null, leftCls: left ? String(left.className || '').slice(0, 90) : null, rightCls: right ? String(right.className || '').slice(0, 90) : null };
      })
      .catch(() => null);

  const dayCells = () =>
    page
      .evaluate(() => {
        const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const pt = (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; };
        const scope = [...document.querySelectorAll('.time-picker *')].filter(isVis);
        const cells = scope.filter((el) => /cell|day|date-item|calendar-item|calendar-cell/i.test(String(el.className || '')));
        const out = [];
        for (const c of cells) {
          const t = String(c.textContent || '').replace(/\s+/g, '').trim();
          if (!/^\d{1,2}$/.test(t)) continue;
          out.push({ text: t, disabled: /disabled|prev-month|next-month|other-month|outside|forbid/i.test(String(c.className || '')), cls: String(c.className || '').slice(0, 90), pt: pt(c) });
        }
        return out;
      })
      .catch(() => []);

  let dateOk = false;
  for (let nav = 0; nav < 24; nav++) {
    // 目标日期已是面板当前日期（如目标就是今天）→ 不必点日格
    const stNow = await read();
    if (stNow && (stNow.dates || []).some((d) => norm(d) === norm(wantDate))) { dateOk = true; break; }
    const ms = await monthState();
    if (!ms || !ms.y) break;
    const targetIdx = Number(target.y) * 12 + Number(target.mo);
    const curIdx = ms.y * 12 + ms.mo;
    if (curIdx !== targetIdx) {
      const arrow = curIdx < targetIdx ? ms.right : ms.left;
      if (!arrow) break;
      await biliClickAt(page, arrow, curIdx < targetIdx ? '日期选择器下一月' : '日期选择器上一月', step);
      await humanDelay(300, 600, step);
      continue;
    }
    const cells = await dayCells();
    const want = String(Number(target.da));
    const dayHit = cells.find((c) => !c.disabled && c.text === want);
    if (!dayHit) break;
    await biliClickAt(page, dayHit.pt, '选择日期 ' + target.y + '-' + target.mo + '-' + target.da, step);
    await humanDelay(450, 800, step);
    const st2 = await read();
    dateOk = !!(st2 && (st2.dates || []).some((d) => norm(d) === norm(wantDate)));
    break;
  }
  if (!dateOk) return { ok: false, status: 'failed', reason: 'schedule_date_pick_failed', diag: await read(), diagDom: await dumpBiliTimeArea(page) };
  if (!dateOk) return { ok: false, status: 'failed', reason: 'schedule_date_pick_failed', diag: await read(), diagDom: await dumpBiliTimeArea(page) };

  // ── 时 / 分：B站视频的时间**不是** bcc-select 下拉 ──
  //   2026-12-31 W2 live 取证（diagDom）：.time-picker 里 p.date-show 有**两个** → [日期 "2026-12-31", 时间 "04:59"]；
  //   .bcc-select-input-inner 只有一个 → 那是**时区**（UTC+08:00），不是时/分。
  //   → 时间走「第二个 p.date-show」触发器，点开后按文本选时/分。
  const pickTimeByShow = async () => {
    const trig = await page
      .evaluate(() => {
        const shows = [...document.querySelectorAll('.time-picker p.date-show')];
        const el = shows.find((p) => /^\d{1,2}:\d{2}$/.test(String(p.textContent || '').trim())) || shows[1];
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: String(el.textContent || '').trim() };
      })
      .catch(() => null);
    if (!trig) return { ok: false, reason: 'schedule_time_trigger_not_found' };
    await biliClickAt(page, trig, '打开定时时间选择器', step);
    await humanDelay(500, 900, step);

    // 时刻面板结构（2026-12-31 W2 live 取证）：span.time-picker-panel-select-item 分**两列**
    //   · 小时列 24 项 00..23（class 含 time-select-disabled 的不可选；time-selected = 当前值）
    //   · 分钟列 12 项 00,05,…,55（**平台只有 5 分钟粒度**）
    // 按 x 坐标聚类分列（不依赖父节点结构，两种 DOM 变体都适用）。
    const dumpCols = () =>
      page
        .evaluate(() => {
          const isVis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          const items = [...document.querySelectorAll('[class*="time-picker-panel-select-item"]')].filter(isVis);
          const byX = new Map();
          for (const el of items) {
            const r = el.getBoundingClientRect();
            const k = Math.round(r.x / 8) * 8;
            if (!byX.has(k)) byX.set(k, []);
            byX.get(k).push({
              text: String(el.textContent || '').replace(/\s+/g, '').trim(),
              disabled: /disabled|forbid/i.test(String(el.className || '')),
              selected: /selected/i.test(String(el.className || '')),
              cls: String(el.className || '').slice(0, 90),
              rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            });
          }
          const cols = [...byX.values()].sort((a, b) => b.length - a.length);
          const hourCol = cols.find((c) => c.length >= 20) || cols[0] || [];
          const minCol = cols.find((c) => c !== hourCol && c.length > 0) || [];
          const showEl = document.querySelector('.time-picker p.time-picker-show');
          return { hourCol, minCol, show: showEl ? String(showEl.textContent || '').trim() : null, itemCount: items.length };
        })
        .catch(() => ({ hourCol: [], minCol: [], show: null, itemCount: 0 }));

    const clickCol = async (col, want, label) => {
      const wantTxt = String(want).padStart(2, '0');
      const hit =
        col.find((o) => !o.disabled && o.text === wantTxt) ||
        col.find((o) => !o.disabled && o.text === String(Number(wantTxt)));
      if (!hit) return false;
      const c = await biliClickAt(page, { x: hit.rect.x + hit.rect.w / 2, y: hit.rect.y + hit.rect.h / 2, w: hit.rect.w, h: hit.rect.h }, label + ' ' + wantTxt, step);
      if (!c || !c.ok) return false;
      await humanDelay(400, 800, step);
      return true;
    };

    let cols = await dumpCols();
    if (!cols.itemCount) return { ok: false, reason: 'schedule_time_panel_not_found', dump: cols };
    const hourOk = await clickCol(cols.hourCol, target.hh, '选择定时小时');
    if (!hourOk) return { ok: false, reason: 'schedule_hour_pick_failed', dump: cols };
    cols = await dumpCols();
    if (!cols.itemCount) {
      // 点完小时后面板可能收起 → 再点一次时刻触发器把面板叫回来
      const trig2 = await page
        .evaluate(() => {
          const shows = [...document.querySelectorAll('.time-picker p.date-show')];
          const el = shows.find((p) => /^\d{1,2}:\d{2}$/.test(String(p.textContent || '').trim())) || shows[1];
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        })
        .catch(() => null);
      if (trig2) {
        await biliClickAt(page, trig2, '重新打开定时时间选择器', step);
        await humanDelay(500, 900, step);
        cols = await dumpCols();
      }
    }
    const minOk = await clickCol(cols.minCol, mm, '选择定时分钟');
    if (!minOk) return { ok: false, reason: 'schedule_minute_pick_failed', dump: cols };
    return { ok: true, dump: cols };
  };
  const tp = await pickTimeByShow();
  if (!tp.ok) {
    return { ok: false, status: 'failed', reason: tp.reason, diag: await read(), diagDom: await dumpBiliTimeArea(page) };
  }

  const after = await read();
  if (!matches(after)) {
    return { ok: false, status: 'failed', reason: 'schedule_readback_mismatch', diag: after };
  }
  return { ok: true, status: 'applied', readback: `${wantDate} ${wantHm}`, diag: after };
}

export async function verifyBilibiliVideoSchedule(page, { step = STEP, timeoutMs = 3000 } = {}) {
  const read = () =>
    page
      .evaluate(() => {
        const sw = document.querySelector('.time-container .switch-container, .time-switch-wrp .switch-container');
        if (!sw) return null;
        // ⚠ 2026-12-31 W2 live：定时发布这一行在视口**下方**（y≈1090 > 视口高 1065）→
        //   不滚进视口就点 → 坐标落在视口外 → 点击落空 → .time-picker 不出现（schedule_picker_not_ready）。
        sw.scrollIntoView && sw.scrollIntoView({ block: 'center' });
        const r = sw.getBoundingClientRect();
        const boxes = [...document.querySelectorAll('.time-picker .bcc-select-input-inner')].map((i) => String(i.value || '').trim());
        const shows = [...document.querySelectorAll('.time-picker p.date-show')].map((p) => String(p.textContent || '').trim());
        return {
          active: /switch-container-active/.test(String(sw.className || '')),
          picker: Boolean(document.querySelector('.time-picker')),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          timezone: boxes[0] || null,
          dates: shows,
        };
      })
      .catch(() => null);
  const before = await read();
  if (!before) return { ok: false, status: 'unverified', reason: 'schedule_switch_not_found' };
  if (before.active) return { ok: false, status: 'unverified', reason: 'schedule_already_active_not_toggled', diag: before };
  await biliClickAt(page, before, '开启定时开关(只读核对)', step);
  await humanDelay(500, 900, step);
  let on = null;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    on = await read();
    if (on && on.active && on.picker && on.dates.length >= 2) break;
    await sleep(150);
  }
  if (!on || !on.active || !on.picker || on.dates.length < 2) {
    if (on?.active) await biliClickAt(page, on, '关闭定时开关复原', step);
    return { ok: false, status: 'unverified', reason: 'schedule_picker_not_ready', diag: on };
  }
  await biliClickAt(page, on, '关闭定时开关复原(只读)', step);
  await humanDelay(500, 900, step);
  let off = null;
  const deadline2 = Date.now() + timeoutMs;
  while (Date.now() < deadline2) {
    off = await read();
    if (off && !off.active && !off.picker) break;
    await sleep(150);
  }
  if (!off || off.active || off.picker) {
    return { ok: false, status: 'unverified', reason: 'schedule_toggle_not_restored', diag: off };
  }
  return { ok: true, status: 'verified_readonly', timezone: on.timezone, dates: on.dates };
}

export async function uploadBilibiliVideoSubtitle(page, file, language = '中文', { step = STEP } = {}) {
  const f = abs(String(file || '').trim());
  if (!f || !/\.srt$/i.test(f)) {
    warn(step, `字幕文件校验失败（必须是 .srt）：${file}`);
    return { ok: false, status: 'failed', reason: 'subtitle_must_be_srt' };
  }
  if (!fs.existsSync(f)) {
    warn(step, `字幕文件不存在：${f}`);
    return { ok: false, status: 'failed', reason: 'subtitle_file_missing' };
  }
  log(step, `准备上传字幕：${path.basename(f)}（语言=${language || '中文'}）`);
  const btn = await page
    .evaluate(() => {
      const row = document.querySelector('.setting-label.subtitle-setting-wrp');
      const b = [...(row?.querySelectorAll('button') || [])].find((x) => /上传字幕/.test(x.textContent || '') && x.getBoundingClientRect().width > 0);
      if (!b) return null;
      b.scrollIntoView && b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!btn) return { ok: false, status: 'unverified', reason: 'subtitle_upload_button_not_found' };
  await biliClickAt(page, btn, '打开上传字幕弹窗', step);
  await humanDelay(500, 900, step);
  const dialog = await page
    .evaluate(() => {
      const d = [...document.querySelectorAll('.bcc-dialog')].find((x) => x.getBoundingClientRect().width > 0 && /上传字幕/.test(x.textContent || ''));
      if (!d) return null;
      const inp = d.querySelector('.modal-content-upload-select input.bcc-select-input-inner');
      const r = inp?.getBoundingClientRect();
      return inp ? { lang: String(inp.value || '').trim(), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null;
    })
    .catch(() => null);
  if (!dialog) return { ok: false, status: 'unverified', reason: 'subtitle_dialog_not_opened' };
  const wantLang = String(language || '中文').trim() || '中文';
  if (dialog.lang && dialog.lang !== wantLang) {
    await biliClickAt(page, dialog, '打开字幕语言列表', step);
    await humanDelay(400, 700, step);
    const li = await page
      .evaluate((want) => {
        const d = [...document.querySelectorAll('.bcc-dialog')].find((x) => /上传字幕/.test(x.textContent || ''));
        const opts = [...(d?.querySelectorAll('li.bcc-option') || [])];
        const hit = opts.find((o) => String(o.textContent || '').replace(/\s+/g, '') === want.replace(/\s+/g, ''));
        if (!hit) return null;
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      }, wantLang)
      .catch(() => null);
    if (!li) return { ok: false, status: 'unverified', reason: `subtitle_language_not_found:${wantLang}` };
    await biliClickAt(page, li, `选择字幕语言:${wantLang}`, step);
    await humanDelay(400, 700, step);
  }
  const uploadBtn = await page
    .evaluate(() => {
      const d = [...document.querySelectorAll('.bcc-dialog')].find((x) => /上传字幕/.test(x.textContent || ''));
      const b = [...(d?.querySelectorAll('button') || [])].find((x) => /上传文件/.test(x.textContent || ''));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!uploadBtn) return { ok: false, status: 'unverified', reason: 'subtitle_upload_file_button_not_found' };
  const chooserP = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
  await biliClickAt(page, uploadBtn, '选择字幕文件', step);
  const chooser = await chooserP;
  if (!chooser) return { ok: false, status: 'unverified', reason: 'subtitle_filechooser_not_triggered' };
  await chooser.setFiles([slash(f)]);
  await humanDelay(800, 1400, step);
  const confirm = await page
    .evaluate(() => {
      const d = [...document.querySelectorAll('.bcc-dialog')].find((x) => /上传字幕/.test(x.textContent || ''));
      const b = d?.querySelector('.bcc-dialog__footer button.bcc-button--primary');
      if (!b) return null;
      if (b.disabled || /is-disabled/.test(String(b.className || ''))) return { disabled: true };
      const r = b.getBoundingClientRect();
      return { disabled: false, x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!confirm || confirm.disabled) return { ok: false, status: 'unverified', reason: 'subtitle_confirm_disabled' };
  await biliClickAt(page, confirm, '确认上传字幕', step);
  await humanDelay(800, 1400, step);
  const closed = await page.evaluate(() => ![...document.querySelectorAll('.bcc-dialog')].some((x) => x.getBoundingClientRect().width > 0)).catch(() => false);
  if (!closed) return { ok: false, status: 'unverified', reason: 'subtitle_dialog_not_closed' };
  return { ok: true, status: 'applied', actual: `${path.basename(f)}@${wantLang}`, language: wantLang };
}

/**
 * 更多设置整组：展开 → 读 → 显式给值的安全项按需点击（读状态不同才点）→ 复核 → 清单。
 * 只读项：粉丝动态（脏值不写）、杜比/Hi-Res（P2 且可能 disabled）、商业推广/必火推广（红线只读）。
 * ⚠ R11-D1（R11-04 实测）：本函数所有清单写入都走**调用方传入的 fieldsReport** ——
 *   它是 runDriver 闭包变量，不再直接引用（旧版直接引用 → ReferenceError 整单崩）。
 */
export async function applyVideoMoreSettings(page, args, { job, fieldsReport, waitMs } = {}) {
  if (!fieldsReport) throw new Error('applyVideoMoreSettings 缺少 fieldsReport 参数（R11-D1 契约）');
  const src = (f) => job?.field_sources?.[f] || 'args';
  const report = { open: false, read: null, applied: [], unverified: [], notes: [] };
  // P0 Skip-Unset 快速通道（2026-12-26，审计 §2.2-1）：7 个更多设置字段全部未给值时
  // 零点击、零展开、零 DOM 扫描，直接如实记 skipped_unset 返回（省 15–25s/槽的
  // ensureMoreSettingsOpen 展开 + readMoreSettingsState 全量扫读；「有的就操作，没有的就跳过」）。
  const MORE_SETTINGS_ARGS = {
    watermark: args.watermark,
    video_visibility: args.videoVisibility,
    recreate_allowed: args.recreateAllowed,
    close_danmaku: args.closeDanmaku,
    comment_enabled: args.commentEnabled,
    featured_comment: args.featuredComment,
    hide_in_space: args.hideInSpace,
    fans_dynamic: args.fansDynamic,
    subtitles: args.subtitles,
  };
  const moreKeys = Object.keys(MORE_SETTINGS_ARGS);
  const anyMoreSet = moreKeys.some((k) => MORE_SETTINGS_ARGS[k] !== undefined && MORE_SETTINGS_ARGS[k] !== null);
  if (!anyMoreSet) {
    log(STEP, '更多设置 7 项（watermark/video_visibility/recreate_allowed/close_danmaku/comment_enabled/featured_comment/hide_in_space）全部未给值 → 跳过展开与扫描（skip-unset 快速通道，零点击）');
    for (const f of moreKeys) fieldsReport.skippedUnset(f, 'unset');
    report.notes.push('more_settings_all_unset_shortcircuit');
    return report;
  }
  report.open = await ensureMoreSettingsOpen(page, { waitMs });
  if (!report.open) {
    warn(STEP, '「更多设置」折叠区未展开（页面上既没有「添加水印」也没有「更多设置」入口）—— 14 项设置本轮不可读，请人工确认表单');
    for (const f of moreKeys) {
      fieldsReport.skippedUnset(f, 'unset');
    }
    return report;
  }
  const st = await readMoreSettingsState(page);
  report.read = st;
  // R2T-D4（r12-01 live 实测：日志模板写死 8 键，visibilitySelf/dolby/hires 无 live 留证）
  log(
    STEP,
    '更多设置读数：' +
      JSON.stringify({
        watermark: st.watermark?.checked ?? null,
        visibilityPublic: st.visibilityPublic?.checked ?? null,
        visibilitySelf: st.visibilitySelf?.checked ?? null,
        recreateAllowed: st.recreateAllowed?.checked ?? null,
        dolby: st.dolby?.checked ?? null,
        hires: st.hires?.checked ?? null,
        closeDanmaku: st.closeDanmaku?.checked ?? null,
        closeComment: st.closeComment?.checked ?? null,
        featuredComment: st.featuredComment?.checked ?? null,
        hideInSpace: st.hideInSpace?.checked ?? null,
        fanDynamic: st.fanDynamicValue === null ? null : JSON.stringify(st.fanDynamicValue).slice(0, 12),
      })
  );
  if (st.fanDynamicValue && st.fanDynamicValue !== 'aaaaaaaa') {
    report.notes.push(`粉丝动态输入框有非占位值 ${JSON.stringify(st.fanDynamicValue.slice(0, 20))} —— 只读观察，请人工核对`);
    warn(STEP, `⚠ 粉丝动态输入框有值 ${JSON.stringify(st.fanDynamicValue.slice(0, 20))}（驱动只读不写）—— 发布前请人工核对`);
  }
  if (st.commercialPromotion?.checked) {
    warn(STEP, '⚠ 「增加商业推广信息」为勾选态（红线只读项，驱动绝不写）—— 发布前请人工确认取消');
  }

  // R2T-D2（r12-01 live：开启精选评论点击后回读=false，互串 vs 平台互斥现场不可分辨）：
  // 互动三勾（关闭弹幕/关闭评论/开启精选评论）诊断快照 —— label/htmlFor(inputId)/checked/cls
  // 点击前后各采一次；回读不符时按数据区分「兄弟互串」vs「平台互斥嫌疑」，不强行判定、不盲点。
  // 页面原语必须自包含（ego lite new Function 重建拿不到闭包）。
  const triDiag = () =>
    page
      .evaluate(() => {
        const visible = (el) => el && el.offsetParent !== null;
        const grab = (text) => {
          const lab = [...document.querySelectorAll('label.bcc-checkbox')]
            .filter(visible)
            .find((l) => (l.textContent || '').trim().startsWith(text));
          if (!lab) return null;
          const inp = lab.querySelector('input[type="checkbox"]');
          return {
            checked: inp ? Boolean(inp.checked) : /bcc-checkbox-checked/i.test(String(lab.className || '')),
            labelFor: (lab.getAttribute && lab.getAttribute('for')) || '',
            inputId: inp ? inp.id || '' : '',
            cls: String(lab.className || ''),
          };
        };
        return {
          closeDanmaku: grab('关闭弹幕'),
          closeComment: grab('关闭评论'),
          featuredComment: grab('开启精选评论'),
        };
      })
      .catch(() => null);

  /** checkbox 类安全项：目标一致不点（禁止盲点默认已开的开关），点了必复核 */
  const applyCheckbox = async (name, leafText, want, current) => {
    if (want === undefined || want === null) {
      fieldsReport.skippedUnset(name, 'unset');
      return;
    }
    if (typeof want !== 'boolean') {
      fieldsReport.failed(name, src(name), want, current?.checked ?? null, 'invalid_type_boolean_expected');
      return;
    }
    if (!current) {
      fieldsReport.unverified(name, src(name), want, 'control_not_found（页面改版？）');
      return;
    }
    if (current.disabled) {
      fieldsReport.unverified(name, src(name), want, 'control_disabled');
      return;
    }
    if (current.checked === want) {
      fieldsReport.applied(name, src(name), want, current.checked, 'already_at_target（先读后免点）');
      return;
    }
    // 需要变更：滚到行 → clickVerified 点行内 checkbox label（遮挡校验）→ 复核
    // RT-D17 改版兼容：叶子全等优先，被提示文案污染时回退前缀（取文本最短者）。
    const locateLabel = () =>
      page.evaluate((text) => {
        const visible = (el) => el && el.offsetParent !== null;
        const exact = [...document.querySelectorAll('*')].find(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === text && visible(el)
        );
        let leaf = exact;
        if (!leaf) {
          const hits = [...document.querySelectorAll('*')].filter(
            (el) => el.childElementCount === 0 && (el.textContent || '').trim().startsWith(text) && visible(el)
          );
          hits.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
          leaf = hits[0] || null;
        }
        if (!leaf) return null;
        // 叶子自己的 label 优先（互动设置三勾同行：Y 并列必须按 X 破平，不能互串）
        const direct = leaf.closest ? leaf.closest('label.bcc-checkbox') : null;
        if (direct && visible(direct)) {
          direct.scrollIntoView({ block: 'center' });
          const dr = direct.getBoundingClientRect();
          return { x: dr.x, y: dr.y, w: dr.width, h: dr.height };
        }
        let row = leaf.parentElement;
        for (let d = 0; d < 8 && row && row !== document.body; d++) {
          const labs = [...row.querySelectorAll('label.bcc-checkbox')].filter(visible);
          if (labs.length) {
            const lr = leaf.getBoundingClientRect();
            labs.sort((a, b) => {
              const ra = a.getBoundingClientRect();
              const rb = b.getBoundingClientRect();
              const dy =
                Math.abs(ra.y + ra.height / 2 - (lr.y + lr.height / 2)) -
                Math.abs(rb.y + rb.height / 2 - (lr.y + lr.height / 2));
              if (dy !== 0) return dy;
              return (
                Math.abs(ra.x + ra.width / 2 - (lr.x + lr.width / 2)) -
                Math.abs(rb.x + rb.width / 2 - (lr.x + lr.width / 2))
              );
            });
            const lab = labs[0];
            lab.scrollIntoView({ block: 'center' });
            const r = lab.getBoundingClientRect();
            return { x: r.x, y: r.y, w: r.width, h: r.height };
          }
          row = row.parentElement;
        }
        return null;
      }, leafText);
    const isTrio = name === 'close_danmaku' || name === 'comment_enabled' || name === 'featured_comment';
    const triBefore = isTrio ? await triDiag() : null;
    const clicked = await clickVerified(page, {
      locate: locateLabel,
      want: { cls: 'bcc-checkbox' },
      center: false,
      settleMs: 350,
      label: `切换更多设置·${leafText}`,
      log: (_tag, msg) => log(STEP, msg),
    });
    if (!clicked.ok) {
      // R2T-D4 家族备注：拒点 reason 落 bilibili.log（此前只进 fieldsReport，live 复盘断档）
      log(STEP, `更多设置·${leafText} 点击被拒：${clicked.why || 'clickVerified 未点成'}`);
      fieldsReport.unverified(name, src(name), want, `click_unverified（${clicked.why || 'clickVerified 未点成'}）`);
      return;
    }
    await humanDelay(900, 1500, STEP);
    const readbackOne = (state) =>
      state &&
      (name === 'watermark'
        ? state.watermark
        : name === 'recreate_allowed'
          ? state.recreateAllowed
          : name === 'close_danmaku'
            ? state.closeDanmaku
            : name === 'comment_enabled'
              ? state.closeComment
              : name === 'featured_comment'
                ? state.featuredComment
                : null);
    const after = await readMoreSettingsState(page);
    const got = readbackOne(after);
    if (got && Boolean(got.checked) === want) {
      fieldsReport.applied(name, src(name), want, got.checked, 'clicked_and_verified');
      return;
    }
    if (isTrio) {
      // 回读不符：采兄弟终态 + 候选根因（数据说话，不强行判定）；只有「兄弟被翻回」实锤互串才重试一次
      const triAfter = await triDiag();
      const KEY = { close_danmaku: 'closeDanmaku', comment_enabled: 'closeComment', featured_comment: 'featuredComment' };
      const sibKeys = Object.entries(KEY)
        .filter(([n]) => n !== name)
        .map(([, k]) => k);
      const sibFlippedBack = sibKeys.some((k) => triBefore?.[k]?.checked === true && triAfter?.[k]?.checked === false);
      const cand = sibFlippedBack ? 'sibling_interference' : 'platform_mutual_exclusion_suspect';
      log(
        STEP,
        `${name} 回读未达目标（回读=${got ? got.checked : 'null'}）三勾诊断：${JSON.stringify({
          before: triBefore,
          after: triAfter,
          candidate: cand,
        })}`
      );
      if (sibFlippedBack) {
        log(STEP, `${name} 兄弟互串实锤（同组兄弟被翻回）→ 安全重试一次并留证`);
        const retry = await clickVerified(page, {
          locate: locateLabel,
          want: { cls: 'bcc-checkbox' },
          center: false,
          settleMs: 350,
          label: `重试切换更多设置·${leafText}`,
          log: (_tag, msg) => log(STEP, msg),
        });
        if (retry.ok) {
          await humanDelay(900, 1500, STEP);
          const got2 = readbackOne(await readMoreSettingsState(page));
          const triFinal = await triDiag();
          if (got2 && Boolean(got2.checked) === want) {
            fieldsReport.applied(name, src(name), want, got2.checked, 'clicked_and_verified(retry_after_sibling_interference)');
          } else {
            fieldsReport.unverified(
              name,
              src(name),
              want,
              `click_not_verified（重试后回读=${got2 ? got2.checked : 'null'}；tri_diag=${JSON.stringify({ before: triBefore, after: triFinal, candidate: cand })}）`
            );
          }
          return;
        }
        log(STEP, `${name} 重试点击被拒：${retry.why || ''}`);
      }
      if (name === 'featured_comment' && cand === 'platform_mutual_exclusion_suspect' && triAfter?.closeComment?.checked === true) {
        warn(STEP, '⚠ 「关闭评论」勾选下「开启精选评论」点击后回读未生效（平台互斥嫌疑）—— 如实上报 unverified，请人工确认精选评论实际状态');
      }
      fieldsReport.unverified(
        name,
        src(name),
        want,
        `click_not_verified（回读=${got ? got.checked : 'null'}；tri_diag=${JSON.stringify({ before: triBefore, after: triAfter, candidate: cand })}）`
      );
      return;
    }
    fieldsReport.unverified(name, src(name), want, `click_not_verified（回读=${got ? got.checked : 'null'}）`);
  };

  // 可见范围 radio（public/self）
  // R2T-D1（r12-01/r11-04b live 两轮复现）：裸 token 'check-radio-v2' 在平台命中链任何一层都不
  // 存在（实测类名 check-radio-v2-name / check-radio-v2-container）→ clickVerified 恒拒点；
  // 且默认「公开可见」DOM 无选中标记（两轮读数 visibilityPublic/self 均 false）。
  // 语义：两个 radio 都读不到标记 = 平台默认 public 态 → public 目标免点 applied（不盲点）；
  // self 目标必须真点 + clickVerified + 选中标记复核，标记仍读不到 → 如实 unverified（不谎报 applied）。
  const applyVisibility = async (want) => {
    if (want === undefined || want === null) {
      fieldsReport.skippedUnset('video_visibility', 'unset');
      return;
    }
    const map = { public: '公开可见', self: '仅自己可见' };
    if (!map[want]) {
      fieldsReport.failed('video_visibility', src('video_visibility'), want, want, 'invalid_enum');
      return;
    }
    const curPublic = st.visibilityPublic?.checked;
    const curSelf = st.visibilitySelf?.checked;
    const atTarget = want === 'public' ? curPublic === true : curSelf === true;
    if (atTarget) {
      fieldsReport.applied('video_visibility', src('video_visibility'), want, want, 'already_at_target（先读后免点）');
      return;
    }
    if (curPublic === undefined && curSelf === undefined) {
      fieldsReport.unverified('video_visibility', src('video_visibility'), want, 'radio_state_not_read');
      return;
    }
    if (curPublic === false && curSelf === false && want === 'public') {
      // 两个 radio 都无选中标记 = 平台默认公开态（probe 实测默认 DOM 无标记）→ 免点，不盲点
      fieldsReport.applied('video_visibility', src('video_visibility'), want, want, 'dom_no_marker_default_public');
      return;
    }
    const target = want === 'public' ? st.visibilityPublic : st.visibilitySelf;
    if (!target || !target.x) {
      fieldsReport.unverified('video_visibility', src('video_visibility'), want, 'radio_target_not_found');
      return;
    }
    const radioClicked = await clickVerified(page, {
      locate: async () => {
        const fresh = await readMoreSettingsState(page);
        const t = want === 'public' ? fresh?.visibilityPublic : fresh?.visibilitySelf;
        if (!t || !t.x) return null;
        return { x: t.x, y: t.y, w: 60, h: 24 };
      },
      // R2T-D1：锚平台实测容器 token（name span 命中时向上 5 层也能对上）
      want: { cls: 'check-radio-v2-container' },
      center: true,
      settleMs: 350,
      label: `更多设置·可见范围=${map[want]}`,
      log: (_tag, msg) => log(STEP, msg),
    });
    if (!radioClicked.ok) {
      log(STEP, `可见范围 ${map[want]} 点击被拒：${radioClicked.why || ''}`);
      fieldsReport.unverified('video_visibility', src('video_visibility'), want, `click_unverified（${radioClicked.why || ''}）`);
      return;
    }
    await humanDelay(900, 1500, STEP);
    const after = await readMoreSettingsState(page);
    const ok =
      want === 'public'
        ? Boolean(after?.visibilityPublic?.checked)
        : Boolean(after?.visibilitySelf?.checked);
    if (ok) fieldsReport.applied('video_visibility', src('video_visibility'), want, want, 'clicked_and_verified');
    else
      fieldsReport.unverified(
        'video_visibility',
        src('video_visibility'),
        want,
        'click_not_verified（点后选中标记仍读不到 —— 平台未在 DOM 落标记，如实上报不谎报 applied）'
      );
  };

  // switch（在个人空间-投稿中隐藏）
  // R2T-D3（r12-01 live：点击过 clickVerified 但回读=false）：① 点击落点改到开关实体
  // （.switch-roll 的可点中心，不点容器空白）；② ON 态判据已定性（r12b live：容器类
  // switch-container-active，读数层已收进判据集合）→ switch_diag 只在「点后标记仍读不到」
  // 时留证（平台再改版/标记缺失的兜底），正常闭环不再产生诊断尾巴。
  const applySwitch = async (want) => {
    if (want === undefined || want === null) {
      fieldsReport.skippedUnset('hide_in_space', 'unset');
      return;
    }
    if (typeof want !== 'boolean') {
      fieldsReport.failed('hide_in_space', src('hide_in_space'), want, null, 'invalid_type_boolean_expected');
      return;
    }
    if (!st.hideInSpace) {
      fieldsReport.unverified('hide_in_space', src('hide_in_space'), want, 'switch_not_found');
      return;
    }
    if (st.hideInSpace.checked === want) {
      fieldsReport.applied('hide_in_space', src('hide_in_space'), want, st.hideInSpace.checked, 'already_at_target（先读后免点）');
      return;
    }
    log(STEP, `hide_in_space 点击前态留证：${JSON.stringify(st.hideInSpace.diag || { checked: st.hideInSpace.checked })}`);
    const switchClicked = await clickVerified(page, {
      locate: () =>
        page.evaluate(() => {
          const visible = (el) => el && el.offsetParent !== null;
          const T = '在个人空间-投稿中隐藏';
          // 叶子全等优先，被提示文案污染时回退前缀（取文本最短者，RT-D17 同款口径）
          let leaf = [...document.querySelectorAll('*')].find(
            (el) => el.childElementCount === 0 && (el.textContent || '').trim() === T && visible(el)
          );
          if (!leaf) {
            const hits = [...document.querySelectorAll('*')].filter(
              (el) => el.childElementCount === 0 && (el.textContent || '').trim().startsWith(T) && visible(el)
            );
            hits.sort((a, b) => (a.textContent || '').trim().length - (b.textContent || '').trim().length);
            leaf = hits[0] || null;
          }
          if (!leaf) return null;
          let row = leaf.parentElement;
          for (let d = 0; d < 8 && row && row !== document.body; d++) {
            const sw = [...row.querySelectorAll('.switch-container')].filter(visible)[0];
            if (sw) {
              // R2T-D3：量开关实体（.switch-roll）的矩形做采样与落点，容器只做校验 token
              const roll = sw.querySelector('.switch-roll, [class*="switch-roll"]') || sw;
              roll.scrollIntoView({ block: 'center' });
              const r = roll.getBoundingClientRect();
              return { x: r.x, y: r.y, w: r.width, h: r.height };
            }
            row = row.parentElement;
          }
          return null;
        }),
      want: { cls: 'switch-container' },
      center: false,
      settleMs: 350,
      label: '切换更多设置·在个人空间-投稿中隐藏',
      log: (_tag, msg) => log(STEP, msg),
    });
    if (!switchClicked.ok) {
      log(STEP, `hide_in_space 点击被拒：${switchClicked.why || ''}`);
      fieldsReport.unverified('hide_in_space', src('hide_in_space'), want, `click_unverified（${switchClicked.why || ''}）`);
      return;
    }
    await humanDelay(900, 1500, STEP);
    const after = await readMoreSettingsState(page);
    if (after?.hideInSpace && Boolean(after.hideInSpace.checked) === want) {
      fieldsReport.applied('hide_in_space', src('hide_in_space'), want, after.hideInSpace.checked, 'clicked_and_verified');
    } else {
      // ON 标记仍读不到（平台改版/标记缺失兜底）：回读 class/aria 序列留证，如实 unverified（不谎报 applied）
      const seq = { before: st.hideInSpace.diag || null, after: after?.hideInSpace?.diag || null };
      log(STEP, `hide_in_space 点击后回读未达目标，前后态留证：${JSON.stringify(seq)}`);
      fieldsReport.unverified('hide_in_space', src('hide_in_space'), want, `click_not_verified（switch_diag=${JSON.stringify(seq)}）`);
    }
  };

  await applyVisibility(args.videoVisibility);
  await applyCheckbox('watermark', '开启', args.watermark === undefined ? undefined : Boolean(args.watermark), st.watermark);
  await applyCheckbox('recreate_allowed', '允许二创', args.recreateAllowed === undefined ? undefined : Boolean(args.recreateAllowed), st.recreateAllowed);
  await applyCheckbox('close_danmaku', '关闭弹幕', args.closeDanmaku === undefined ? undefined : Boolean(args.closeDanmaku), st.closeDanmaku);
  // comment_enabled（true=允许评论）映射到页面「关闭评论」checkbox（勾=关）
  await applyCheckbox(
    'comment_enabled',
    '关闭评论',
    args.commentEnabled === undefined ? undefined : !Boolean(args.commentEnabled),
    st.closeComment
  );
  // R12B-2 互斥联动（P0，2026-12-26）：comment_enabled=false（页面「关闭评论」勾上）时，
  // 平台把「开启精选评论」置灰（R12b/R14-A/R15 三轮 live 实锤硬件互斥）——绝不点击置灰
  // 控件，如实记跳过 + 明确告警，不再进 applyCheckbox 的「点了等回读不符」弯路。
  if (args.commentEnabled === false && args.featuredComment === true) {
    log(STEP, 'featured_comment 与 comment_enabled=false 平台互斥（R12B-2）：「开启精选评论」在关评论下被平台置灰 → 不点击，如实记 unverified（featured_comment_disabled_by_comment_off）');
    warn(STEP, '⚠ comment_enabled=false 与 featured_comment=true 平台互斥 → 精选评论本轮未开启，如需开启请先允许评论（featured_comment_disabled_by_comment_off）');
    // R17B-D5: 用户显式传入了 featured_comment=true，不能谎报 skipped/not_provided，必须如实记入 unverified
    fieldsReport.unverified('featured_comment', src('featured_comment'), true, 'featured_comment_disabled_by_comment_off');
  } else {
    await applyCheckbox('featured_comment', '开启精选评论', args.featuredComment === undefined ? undefined : Boolean(args.featuredComment), st.featuredComment);
  }
  await applySwitch(args.hideInSpace);

  // Wave 4C 粉丝动态（最多 233 字；先读后写，严格 skip-unset）
  const wantFans = args.fansDynamic ?? job?.fields?.fans_dynamic;
  if (wantFans === undefined || wantFans === null || String(wantFans) === '') {
    fieldsReport.skippedUnset('fans_dynamic', 'unset');
  } else if (typeof wantFans !== 'string' || wantFans.length > 233) {
    fieldsReport.failed('fans_dynamic', src('fans_dynamic'), wantFans, st.fanDynamicValue ?? null, 'fans_dynamic_must_be_string_max_233');
  } else {
    const readFans = (scroll = false) =>
      page
        .evaluate((doScroll) => {
          const ed = document.querySelector('.archive-info-editor[editor_id="dynamic_at_editor"] .ql-editor');
          if (!ed) return null;
          if (doScroll && ed.scrollIntoView) ed.scrollIntoView({ block: 'center' });
          const r = ed.getBoundingClientRect();
          return { value: String(ed.innerText ?? ed.textContent ?? '').trim(), x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
        }, scroll)
        .catch(() => null);
    const fanCur = await readFans(true);
    if (!fanCur) {
      warn(STEP, '未找到粉丝动态编辑器（dynamic_at_editor .ql-editor）');
      fieldsReport.unverified('fans_dynamic', src('fans_dynamic'), wantFans, 'fans_dynamic_editor_not_found');
    } else if (fanCur.value === wantFans.trim()) {
      log(STEP, `粉丝动态已一致，免写 ✓（${fanCur.value.length} 字）`);
      fieldsReport.applied('fans_dynamic', src('fans_dynamic'), wantFans, fanCur.value, 'already_at_target（先读后免写）');
    } else {
      if (fanCur.value) {
        log(STEP, `粉丝动态含预填值 ${JSON.stringify(fanCur.value.slice(0, 24))} → 清空后写入目标值`);
      }
      await biliClickAt(page, fanCur, '聚焦粉丝动态编辑器', STEP);
      await humanDelay(300, 600, STEP);
      // R19-A3：Quill 编辑器优先 Control+A + Backspace 清空预填脏值（如 "aaaaaaaa"），并用 insertText 写入中文
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.press('Delete').catch(() => {});
      if (typeof page.keyboard.insertText === 'function') {
        await page.keyboard.insertText(wantFans).catch(() => {});
      } else {
        await page.keyboard.type(wantFans).catch(() => {});
      }
      await humanDelay(500, 900, STEP);
      let fanAfter = await readFans();
      if (!fanAfter || fanAfter.value !== wantFans.trim()) {
        // 兜底：DOM 聚焦 + 全选删除后重试 type
        await page
          .evaluate(() => {
            const ed = document.querySelector('.archive-info-editor[editor_id="dynamic_at_editor"] .ql-editor');
            if (ed) ed.focus();
          })
          .catch(() => {});
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.type(wantFans).catch(() => {});
        await humanDelay(500, 900, STEP);
        fanAfter = await readFans();
      }
      if (fanAfter && fanAfter.value === wantFans.trim()) {
        log(STEP, `粉丝动态已写入并回读 ✓（${fanAfter.value.length} 字）`);
        fieldsReport.applied('fans_dynamic', src('fans_dynamic'), wantFans, fanAfter.value, 'typed_and_verified');
      } else {
        warn(STEP, `粉丝动态回读不一致（actual=${JSON.stringify((fanAfter?.value || '').slice(0, 60))}）`);
        fieldsReport.unverified('fans_dynamic', src('fans_dynamic'), wantFans, `fans_dynamic_readback_mismatch:${JSON.stringify((fanAfter?.value || '').slice(0, 60))}`);
      }
    }
  }

  // Wave 4C 字幕（.srt 上传；严格 skip-unset）
  const wantSubs = args.subtitles ?? job?.fields?.subtitles;
  if (wantSubs === undefined || wantSubs === null || String(wantSubs).trim() === '') {
    fieldsReport.skippedUnset('subtitles', 'unset');
  } else {
    const rawSubs = typeof wantSubs === 'object' ? wantSubs : { path: String(wantSubs) };
    const subFile = rawSubs.path || rawSubs.file || '';
    const subLang = rawSubs.language || rawSubs.lang || '中文';
    const sr = await uploadBilibiliVideoSubtitle(page, subFile, subLang, { step: STEP });
    if (sr.ok) {
      log(STEP, `字幕上传完成并回读 ✓：${sr.actual}`);
      fieldsReport.applied('subtitles', src('subtitles'), typeof wantSubs === 'object' ? wantSubs : String(wantSubs), sr.actual, sr.language || subLang);
    } else if (sr.status === 'failed') {
      warn(STEP, `字幕上传失败（${sr.reason}）`);
      fieldsReport.failed('subtitles', src('subtitles'), typeof wantSubs === 'object' ? wantSubs : String(wantSubs), 'failed', sr.reason);
    } else {
      warn(STEP, `字幕上传未确认（${sr.reason}）`);
      fieldsReport.unverified('subtitles', src('subtitles'), typeof wantSubs === 'object' ? wantSubs : String(wantSubs), sr.reason);
    }
  }
  return report;
}

/**
 * 上传 mp4。
 * ① 主通道：点可见上传入口 → filechooser → setFiles
 * ② 兜底通道：CDP DOM.setFileInputFiles（原生文件通道）
 */
async function uploadVideo(page, file) {
  const triggers = ['点击上传', '上传视频', '选择视频'];
  for (const text of triggers) {
    const pos = await page.evaluate((t) => {
      const cands = [...document.querySelectorAll('div,span,button,a,label')].filter((el) => {
        const txt = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return txt.includes(t) && r.width > 5 && r.height > 5 && r.width < 400;
      });
      if (!cands.length) return null;
      cands.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const r = cands[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, text);
    if (!pos) continue;
    const chooserP = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
    await page.mouse.click(pos.x, pos.y, { label: '选择视频文件' });
    const chooser = await chooserP;
    if (chooser) {
      await chooser.setFiles([slash(file)]);
      log(STEP, `视频已提交（filechooser 通道）: ${path.basename(file)}`);
      return true;
    }
    log(STEP, `点「${text}」没触发文件选择器，换下一个入口`);
  }
  // 兜底：CDP 原生文件通道
  log(STEP, 'filechooser 未触发 → 走 CDP 原生文件通道（DOM.setFileInputFiles）');
  await cdpSetFiles(page, {
    mark: 'video',
    selector: 'input[type=file][accept*="mp4"]',
    files: [file],
  });
  log(STEP, `视频已提交（CDP 通道）: ${path.basename(file)}`);
  return true;
}

/**
 * CDP 第二通道：页面内打 `data-mavis-bigid` 标记 → DOM.querySelector(pierce:true)
 * → DOM.setFileInputFiles。
 * ⚠️ raw CDP 会让 snapshot 的 ref 全部失效 —— 用了之后必须重新 snapshot。
 */
async function cdpSetFiles(page, { mark, selector, files }) {
  const marked = await page.evaluate(
    (s) => {
      const el = document.querySelector(s.selector);
      if (!el) return false;
      el.setAttribute('data-mavis-bigid', s.mark);
      return true;
    },
    { mark, selector }
  );
  if (!marked) throw new Error(`CDP 通道：找不到 ${selector}`);
  const doc = await page.cdp('DOM.getDocument', { depth: 1, pierce: true });
  const rootNodeId = doc?.root?.nodeId ?? doc?.nodeId;
  if (!rootNodeId) throw new Error('CDP 通道：DOM.getDocument 没拿到 root nodeId');
  const q = await page.cdp('DOM.querySelector', {
    nodeId: rootNodeId,
    selector: `[data-mavis-bigid="${mark}"]`,
    pierce: true,
  });
  if (!q?.nodeId) throw new Error(`CDP 通道：DOM.querySelector 没找到 ${selector}`);
  await page.cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: files.map(slash) });
}

/**
 * 打开封面制作弹窗（坑位⑩：封面区随转码延迟渲染，入口最多轮询 120s）
 */
async function openCoverDialog(page) {
  if (await coverDialogOpen(page)) return true;
  // [2026-12-17 EP001 实测] 单入口点击常落空（可能点在系统推荐封面条上）→ 双入口策略各试一轮
  const strategies = [
    {
      name: 'text',
      find: () =>
        page.evaluate(() => {
          const vis = [...document.querySelectorAll('div,button,span,a')]
            .filter(
              (d) =>
                /上传封面|添加封面|封面设置/.test((d.textContent || '').trim()) &&
                d.children.length <= 2
            )
            .filter((d) => {
              const r = d.getBoundingClientRect();
              return r.width > 5 && r.width < 300;
            });
          vis.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          if (!vis.length) return null;
          vis[0].scrollIntoView({ block: 'center', inline: 'center' });
          const r = vis[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }),
      domClick: () =>
        page.evaluate(() => {
          const vis = [...document.querySelectorAll('div,button,span,a')]
            .filter(
              (d) =>
                /上传封面|添加封面|封面设置/.test((d.textContent || '').trim()) &&
                d.children.length <= 2
            )
            .filter((d) => {
              const r = d.getBoundingClientRect();
              return r.width > 5 && r.width < 300;
            });
          vis.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          if (!vis.length) return false;
          vis[0].scrollIntoView({ block: 'center', inline: 'center' });
          vis[0].click();
          return true;
        }),
    },
    {
      name: 'cover-main',
      find: () =>
        page.evaluate(() => {
          const el = document.querySelector('.cover-main');
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x + Math.min(r.width / 2, 120), y: r.y + r.height / 2 };
        }),
      domClick: () =>
        page.evaluate(() => {
          const el = document.querySelector('.cover-main');
          if (!el) return false;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          el.click();
          return true;
        }),
    },
  ];
  let opened = false;
  for (const st of strategies) {
    const area = await waitFor(
      async () => {
        const a = await st.find().catch(() => null);
        return a || null;
      },
      { timeout: 60000, interval: 3000, step: STEP }
    ).catch(() => null);
    if (!area) continue;
    await humanDelay(250, 450, STEP);
    const fresh = (await st.find().catch(() => null)) || area;
    await page.mouse.click(fresh.x, fresh.y, { label: '打开封面制作（' + st.name + '）' });
    opened = await waitFor(
      async () => ((await coverDialogOpen(page)) ? true : null),
      { timeout: 10000, interval: 500, step: STEP }
    ).catch(() => false);
    if (!opened) {
      await st.domClick().catch(() => false);
      opened = await waitFor(
        async () => ((await coverDialogOpen(page)) ? true : null),
        { timeout: 8000, interval: 500, step: STEP }
      ).catch(() => false);
    }
    if (opened) break;
    log(STEP, '入口「' + st.name + '」点击后弹窗未打开 → 换下一入口');
  }
  if (!opened) {
    throw new Error('封面弹窗两种入口都未打开（页面改版？）—— 请人工在页面里点「上传封面」');
  }
  return true;
}

/** 找封面弹窗里的「完成」（坑位⑨：是 div.button submit，不是 button 标签） */
async function findDoneButton(page) {
  return page.evaluate(() => {
    const hits = [...document.querySelectorAll('*')].filter(
      (x) =>
        (x.textContent || '').trim() === '完成' &&
        x.children.length === 0 &&
        x.getBoundingClientRect().width > 0
    );
    if (!hits.length) return null;
    const prefer = hits.find((x) => /submit|button/i.test((x.className || '').toString()));
    const el = prefer || hits[hits.length - 1];
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, cls: (el.className || '').toString() };
  });
}

/**
 * 关封面弹窗：点「完成」并确认弹窗真的关了
 *
 * ⚠️ 2026-10-22 实测：点「完成」时平台会弹**二次确认**——
 *    「检测到个人空间封面（16:9）未修改，未修改可能导致不同场景封面展示不一致。
 *      是否将「4:3封面」的改动同步到「16:9封面」？」（按钮：不同步，手动编辑 / 确认同步）
 *    出现 = **16:9 槽其实没被改**（多半是文件投到了 4:3 槽）。
 *    处置：选「不同步，手动编辑」（保住 4:3 的成果），并**大声告警**让 16:9 走人工/重投。
 */
async function closeCoverDialog(page) {
  for (let i = 0; i < 10; i++) {
    await humanDelay(700, 1400, STEP);
    const fin = await findDoneButton(page);
    if (!fin) continue;
    await page.mouse.click(fin.x, fin.y, { label: '封面完成' });
    await humanDelay(1200, 2000, STEP);

    // 二次确认框（「不同步，手动编辑」/「确认同步」）？
    const sync = await page.evaluate(() => {
      const el = [...document.querySelectorAll('*')].find(
        (x) =>
          x.children.length === 0 &&
          (x.textContent || '').trim() === '不同步，手动编辑' &&
          x.getBoundingClientRect().width > 0
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (sync) {
      await page.mouse.click(sync.x, sync.y, { label: '不同步，手动编辑' });
      warn(
        STEP,
        '平台提示「16:9 未修改」→ 已选【不同步，手动编辑】。' +
          '⚠ 这说明 16:9 槽**没拿到我们的图**（多半文件投到了 4:3 槽）—— 发布前请人工核对个人空间封面'
      );
      await humanDelay(1200, 2000, STEP);
      continue;
    }

    if (!(await coverDialogOpen(page))) {
      log(STEP, '封面弹窗「完成」已点 ✓');
      return true;
    }
  }
  warn(STEP, '封面弹窗「完成」没点上 —— 弹窗可能还开着，会挡住发布，请人工关闭');
  return false;
}

/** 封面弹窗里两槽的 active 状态 */
const readCoverSlots = (page) =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('.cover-editor-panel-canvas > div')].map((d) => ({
        title: ((d.querySelector('.cover-editor-panel-canvas-title') || {}).textContent || '')
          .trim()
          .slice(0, 14),
        active: /(^|\s)active(\s|$)/.test(d.className || ''),
      }))
    )
    .catch(() => []);

/**
 * 封面弹窗右侧预览区的两个 tab（首页推荐 / 个人空间）——**它才是「上传目标槽位」的选择器**。
 * ⚠️ 2026-10-22 实测：点槽位面板标题会让面板的 active class 变，但**预览 tab 不跟着变**；
 *    文件仍投给 tab 指向的槽 → 16:9 槽其实没被改，点「完成」时平台弹
 *    「检测到个人空间封面（16:9）未修改，是否将 4:3 同步到 16:9？」→ 表单封面仍是系统帧。
 *    正确做法：切槽 = 点预览 tab，并要求「tab 选中 + 面板 active」两个指示器一致。
 */
const readCoverTabs = (page) =>
  page
    .evaluate(() => {
      const out = {};
      for (const e of document.querySelectorAll('button, div, span')) {
        if (e.children.length) continue;
        const t = (e.textContent || '').trim();
        if ((t === '首页推荐' || t === '个人空间') && e.getBoundingClientRect().width > 0) {
          out[t] = /(^|\s)active(\s|$)/.test(e.className || '');
        }
      }
      return out;
    })
    .catch(() => ({}));

/** 当前 active 的封面槽位标题（投文件前读：它就是文件要去的地方） */
const readActiveSlotTitle = (page) =>
  page
    .evaluate(() => {
      const p = [...document.querySelectorAll('.cover-editor-panel-canvas > div')].find((d) =>
        /(^|\s)active(\s|$)/.test(d.className || '')
      );
      if (!p) return null;
      return ((p.querySelector('.cover-editor-panel-canvas-title') || {}).textContent || '')
        .trim()
        .slice(0, 14);
    })
    .catch(() => null);

/**
 * 两槽画布的「指纹」（中心 + 四角像素）——用来判**文件到底投到了哪个槽**。
 * ⚠️ 2026-10-22 实测：只切面板不动预览 tab 时，文件会投给 tab 指向的槽；
 *    光看「canvas 齐备」完全看不出投错（两个槽都会显示同一张图的裁切预览）。
 */
const readCoverFingerprints = (page) =>
  page
    .evaluate(() => {
      const out = {};
      for (const p of document.querySelectorAll('.cover-editor-panel-canvas > div')) {
        const title = ((p.querySelector('.cover-editor-panel-canvas-title') || {}).textContent || '')
          .trim()
          .slice(0, 12);
        const c = p.querySelector('canvas');
        if (!c) {
          out[title] = 'no-canvas';
          continue;
        }
        let px = 'ERR';
        try {
          const ctx = c.getContext('2d');
          px = [
            [4, 4],
            [c.width >> 1, c.height >> 1],
            [c.width - 5, c.height - 5],
            [4, c.height - 5],
            [c.width - 5, 4],
          ]
            .map(([x, y]) => {
              const d = ctx.getImageData(x, y, 1, 1).data;
              return `${d[0]},${d[1]},${d[2]},${d[3]}`;
            })
            .join('|');
        } catch (_) {
          /* tainted canvas 等 */
        }
        out[title] = px;
      }
      return out;
    })
    .catch(() => ({}));

/**
 * 两槽画布的**中心像素**（只取中心，比多点指纹稳）——用于「重开弹窗后图还在不在」的终验。
 * 允许 ±16 的色差（重绘抗锯齿会带来 1~2 的抖动）。
 */
const readCoverCenters = (page) =>
  page
    .evaluate(() => {
      const out = {};
      for (const p of document.querySelectorAll('.cover-editor-panel-canvas > div')) {
        const title = ((p.querySelector('.cover-editor-panel-canvas-title') || {}).textContent || '')
          .trim()
          .slice(0, 12);
        const c = p.querySelector('canvas');
        if (!c) {
          out[title] = null;
          continue;
        }
        try {
          const d = c.getContext('2d').getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
          out[title] = [d[0], d[1], d[2]];
        } catch (_) {
          out[title] = null;
        }
      }
      return out;
    })
    .catch(() => ({}));

/** 两个 RGB 是否在容差内相等 */
const nearSame = (a, b, tol = 16) =>
  Array.isArray(a) && Array.isArray(b) && a.every((v, i) => Math.abs(v - b[i]) <= tol);

/**
 * 切封面槽位（2026-10-22 根因修复）
 *
 * ⚠️ 旧实现用 page.mouse.click 点槽位「画布区域」切槽 —— 画布区覆盖着上传控件，
 *    ego lite 会直接抛
 *    "This action opened a file chooser, which was cancelled before the system dialog appeared"，
 *    整个 setCoverSlot 中断 → 双槽全空（当日封面没上传成功）。
 * ✅ 新实现：**只用合成点击**（el.click()，非可信事件 → 不可能拉起文件对话框）
 *    + 预览区 tab 兜底；每一步都要求「预览 tab 选中 **且** 目标面板 active」。
 */
async function activateCoverSlot(page, slotTitleSrc, label) {
  const tabText = slotTitleSrc.includes('首页') ? '首页推荐' : '个人空间';

  /** 点预览 tab（合成点击：非可信事件 → 不可能拉起文件对话框） */
  const clickTab = () =>
    page.evaluate((want) => {
      const hit = [...document.querySelectorAll('button, div, span')].find((e) => {
        if (e.children.length) return false;
        if ((e.textContent || '').trim() !== want) return false;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.width < 160;
      });
      if (!hit) return false;
      hit.click();
      return true;
    }, tabText);

  /** 点目标面板的标题文本（同样是合成点击；这是老代码里唯一能切面板的手段） */
  const clickPanelTitle = () =>
    page.evaluate((src) => {
      const dlg = [...document.querySelectorAll('.bcc-dialog')].find(
        (x) => /封面制作/.test(x.textContent || '') && x.getBoundingClientRect().width > 0
      );
      if (!dlg) return false;
      const p = [...dlg.querySelectorAll('.cover-editor-panel-canvas > div')].find((d) => {
        const t = d.querySelector('.cover-editor-panel-canvas-title');
        return t && (t.textContent || '').includes(src);
      });
      if (!p) return false;
      const span = p.querySelector('.cover-editor-panel-canvas-title > span.text');
      (span || p.querySelector('.cover-editor-panel-canvas-title') || p).click();
      return true;
    }, slotTitleSrc);

  /**
   * ⚠️ B站的两个指示器**不总是同步**（2026-10-22 连续实测）：
   *   · 点面板标题 → 面板 active 变（tab 大概率也跟着变）
   *   · 点预览 tab → tab 选中变（**面板 active 可能不变** —— 实测停在 4:3）
   * 所以两条路都走一遍，**最终判据 = active 面板是不是目标槽**。
   */
  for (let i = 0; i < 3; i++) {
    await clickTab();
    await humanDelay(700, 1200, STEP);
    let slots = await readCoverSlots(page);
    let active = slots.find((s) => s.active);
    if (!active || !active.title.includes(slotTitleSrc)) {
      await clickPanelTitle();
      await humanDelay(700, 1200, STEP);
      slots = await readCoverSlots(page);
      active = slots.find((s) => s.active);
    }
    const tabs = await readCoverTabs(page);
    if (active && active.title.includes(slotTitleSrc)) {
      log(
        STEP,
        `槽位「${slotTitleSrc}」已就位（active 面板=${active.title} / 预览 tab「${tabText}」=${!!tabs[tabText]}）✓`
      );
      return true;
    }
    log(
      STEP,
      `切槽第 ${i + 1} 次没到位（active 面板=${active ? active.title : '无'}）→ 再试`
    );
  }
  warn(
    STEP,
    `槽位「${slotTitleSrc}」切不过去（active 面板没切过去）` +
      ' —— 请人工在弹窗右侧切到对应比例后再上传'
  );
  return false;
}

/**
 * 投封面文件（2026-10-22 根因修复）
 *
 * ✅ 主通道：page.setInputFiles(selector, [file]) —— 直接喂弹窗里那个隐藏的
 *    input[type=file][accept*="image"]，**不点任何上传触发器**（触发器点击在 ego lite
 *    会抛 filechooser 异常）。Playwright 会补发 input/change 事件，平台逻辑照常跑。
 *    实测：一次投递即生效，外层预览 bg 从系统帧 URL 变成新上传的 archive URL。
 * ⚠️ 兜底：CDP DOM.setFileInputFiles + 手动派发 change（raw CDP 不派发事件）。
 */
async function setCoverFile(page, file, label) {
  const marked = await page.evaluate(() => {
    const dlg = [...document.querySelectorAll('.bcc-dialog')].find(
      (x) => /封面制作/.test(x.textContent || '') && x.getBoundingClientRect().width > 0
    );
    if (!dlg) return false;
    const fi = dlg.querySelector('input[type=file][accept*="image"]');
    if (!fi) return false;
    fi.setAttribute('data-mavis-bigid', 'cover-file');
    return true;
  });
  if (!marked) throw new Error('封面弹窗里找不到图片 file input');

  try {
    await page.setInputFiles('[data-mavis-bigid="cover-file"]', [slash(file)]);
    log(STEP, `${label} 已提交（setInputFiles 通道）: ${path.basename(file)}`);
    return;
  } catch (e) {
    warn(STEP, `setInputFiles 失败（${String(e.message).slice(0, 90)}）→ 走 CDP 原生文件通道`);
  }
  await cdpSetFiles(page, {
    mark: 'cover-file',
    selector: '[data-mavis-bigid="cover-file"]',
    files: [file],
  });
  await page.evaluate(() => {
    const fi = document.querySelector('[data-mavis-bigid="cover-file"]');
    if (fi) {
      fi.dispatchEvent(new Event('input', { bubbles: true }));
      fi.dispatchEvent(new Event('change', { bubbles: true }));
    }
  });
  log(STEP, `${label} 已提交（CDP 通道）: ${path.basename(file)}`);
}

/** 外层封面预览的背景图 URL（封面是否真落到表单的权威信号） */
const readOuterCoverBg = (page) =>
  page
    .evaluate(() => {
      const zone = document.querySelector('.cover-main');
      if (!zone) return null;
      const b = [...zone.querySelectorAll('*')].find(
        (d) => d.style && d.style.backgroundImage && d.style.backgroundImage !== 'none'
      );
      return b ? b.style.backgroundImage.slice(0, 200) : null;
    })
    .catch(() => null);

/**
 * 单槽上传：切槽 → 取消「双比例同步改动」→ 上传 → 裁剪「确定」（坑位⑧）
 */
async function setCoverSlot(page, slotTitleSrc, file, label) {
  await openCoverDialog(page);
  // [2026-12-17 EP001 实测] 新版弹窗默认视图没有槽位面板（实测 slots 等待 15s 超时、状态 null）。
  // 先 dump 留证 → 切「本地上传」视图 → 关「智能生成封面」卡片，再等槽位。
  {
    const dump = await page.evaluate(() => {
      const mods = [...document.querySelectorAll('.bcc-dialog')].filter(
        (x) => /封面制作/.test(x.textContent || '') && x.getBoundingClientRect().width > 0
      );
      const m = mods[mods.length - 1];
      if (!m) return { open: false };
      const leaves = [...m.querySelectorAll('div,button,span')]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return e.children.length <= 1 && r.width > 5 && (e.textContent || '').trim().length > 0 && (e.textContent || '').trim().length < 20;
        })
        .slice(0, 20)
        .map((e) => ({ t: (e.textContent || '').trim(), cls: (e.className || '').toString().slice(0, 40) }));
      return { open: true, leaves };
    });
    log(STEP, '封面弹窗结构 dump: ' + JSON.stringify(dump));
    const tab = await page.evaluate(() => {
      const cands = [...document.querySelectorAll('div,button,span,label')]
        .filter((e) => {
          const t2 = (e.textContent || '').trim();
          return /^本地上传$/.test(t2) && e.getBoundingClientRect().width > 5;
        })
        .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      if (!cands.length) return null;
      const r = cands[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (tab) {
      await page.mouse.click(tab.x, tab.y, { label: '切「本地上传」视图' });
      log(STEP, '已切「本地上传」视图');
      await humanDelay(1200, 2000, STEP);
    }
    for (let i = 0; i < 4; i++) {
      const slotsNow = await readCoverSlots(page).catch(() => []);
      if (slotsNow.length >= 2) break;
      const dis = await page.evaluate(() => {
        const el = [...document.querySelectorAll('*')].find(
          (x) =>
            x.children.length === 0 &&
            (x.textContent || '').trim() === '不使用' &&
            x.getBoundingClientRect().width > 0
        );
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (!dis) break;
      await page.mouse.click(dis.x, dis.y, { label: '关「智能生成封面」卡片' });
      log(STEP, '已关「智能生成封面」卡片');
      await humanDelay(900, 1600, STEP);
    }
  }
  // 弹窗刚挂载时两个槽位可能还没渲染出来（实测面板要晚一拍才出现）
  await waitFor(
    async () => ((await readCoverSlots(page)).length >= 2 ? true : null),
    { timeout: 15000, interval: 500, step: STEP }
  ).catch(() => warn(STEP, '封面弹窗里的两个槽位没在 15s 内出现'));

  // 切槽（只用合成点击 —— 真实点击画布区会抛 filechooser 异常，见 activateCoverSlot）
  await activateCoverSlot(page, slotTitleSrc, label);

  // ⚠️ 每槽上传前主动取消「双比例同步改动」（勾选 = 一张图同改两槽）
  const sync = await page.evaluate(() => {
    const lab =
      document.querySelector('label.sync-checkbox.bcc-checkbox') ||
      document.querySelector('.sync-checkbox-wrapper');
    const inp = lab ? lab.querySelector('input[type=checkbox]') : null;
    if (!inp) return { found: false, checked: false };
    if (!inp.checked) return { found: true, checked: false };
    const r = lab.getBoundingClientRect();
    return { found: true, checked: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (sync.checked) {
    await page.mouse.click(sync.x, sync.y, { label: '取消双比例同步改动' });
    await humanDelay(600, 1200, STEP);
    log(STEP, `已取消「双比例同步改动」（${label}）`);
  }

  // 上传：直接喂隐藏 input（不点上传触发器）
  const activeTitle = await readActiveSlotTitle(page);
  const fpBefore = await readCoverFingerprints(page);
  await setCoverFile(page, file, label);
  await humanDelay(2500, 4500, STEP);

  // ⚠️ 终验「文件投到哪个槽」：**投之前 active 的那个面板**就是目标槽（预览 tab 决定的），
  //   它的画布指纹必须变；没变 = 文件没落到这个槽（切槽失败 / 平台没接住）。
  //   （另一槽有时也会跟着变 —— 平台会把 4:3 的改动**镜像**到 16:9 预览，属正常现象）
  const fpAfter = await readCoverFingerprints(page);
  const tKey =
    activeTitle && fpAfter[activeTitle] !== undefined
      ? activeTitle
      : Object.keys(fpAfter).find((k) => k.includes(slotTitleSrc));
  const oKey = Object.keys(fpAfter).find((k) => k !== tKey);
  const targetChanged = tKey ? fpBefore[tKey] !== fpAfter[tKey] : false;
  const otherChanged = oKey && oKey in fpBefore ? fpBefore[oKey] !== fpAfter[oKey] : false;
  log(
    STEP,
    `${label} 槽位校验：目标槽「${tKey}」${targetChanged ? '已变 ✓' : '**没变** ✗'}` +
      `${oKey ? ` / 另一槽「${oKey}」${otherChanged ? '也跟着变了（平台镜像预览）' : '未变 ✓'}` : ''}`
  );
  if (!targetChanged) {
    throw new Error(
      `${label}：文件投进去后目标槽画布没变化 —— 可能预览 tab 没切过去，或平台没接住文件`
    );
  }

  // 裁剪「确定」（新版编辑器可能没有这步，有就点）
  for (let i = 0; i < 3; i++) {
    const btn = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.bcc-dialog button.bcc-button--primary')].find(
        (x) => (x.textContent || '').trim() === '确定' && x.getBoundingClientRect().width > 0
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!btn) break;
    await page.mouse.click(btn.x, btn.y, { label: '封面裁剪确定' });
    await humanDelay(1800, 3000, STEP);
    log(STEP, `封面「确定」已点（第 ${i + 1} 次，${label}）`);
  }
}

/** 封面：双比例分传 + 终验（坑位⑧⑨⑩⑪） */
/**
 * P0 提速（2026-12-26，审计 §2.2-3 / R10 P2-A 落地）：封面重开弹窗终验是否可免。
 * 全部信号齐全才免（bg URL 已换成新上传 + 外层预览在场 + 弹窗关闭前双槽中心像素都读到
 * 且给了 alt 时两槽互异）；任一不确定 → 重开弹窗核验（旧行为兜底，不降证据标准）。
 * 纯函数（离线可测）；fpDone = { 标题 → [r,g,b] | null }（readCoverCenters 口径）。
 */
export function shouldSkipCoverReopenVerify({ bgChanged, outer, fpDone, coverAlt }) {
  if (!bgChanged || !outer) return false;
  const entries = Object.entries(fpDone || {});
  const validCount = entries.filter(([, rgb]) => Array.isArray(rgb) && rgb.length === 3).length;
  // readCoverCenters 截断标题至 12 字（如「首页推荐封面（4:3）双」「个人空间封面（16:9）」），按子串匹配而非精确键名
  const findRgb = (kw) => entries.find(([k]) => String(k).includes(kw))?.[1];
  const rgb43 = findRgb('首页推荐封面');
  const rgb169 = findRgb('个人空间封面');
  const distinct =
    !coverAlt ||
    (Array.isArray(rgb43) && Array.isArray(rgb169) && !nearSame(rgb43, rgb169));
  return distinct && validCount >= (coverAlt ? 2 : 1);
}

async function setCovers(page, coverFile, coverAlt) {
  // ⚠️ 基线 = 平台自动截的那张系统帧（封面区渲染完才有）。新页面上封面区在应用封面
  //    之前**根本没有底图**（基线 = null），这种情况「有 bg 且不是系统帧」也算成。
  const bgBaseline = await waitFor(
    async () => {
      const bg = await readOuterCoverBg(page);
      return bg || null;
    },
    { timeout: 8000, interval: 800, step: STEP }
  ).catch(() => null);
  log(STEP, `封面基线（系统自动帧）：${bgBaseline || '（新页面，暂无底图）'}`);

  try {
    await setCoverSlot(page, '首页推荐封面', coverFile, '4:3 封面');
    if (coverAlt) await setCoverSlot(page, '个人空间封面', coverAlt, '16:9 封面');
  } catch (e) {
    warn(STEP, `封面自动上传未完成：${e.message}`);
    warn(STEP, '封面弹窗保持打开 —— 请人工选图并点「完成」，再点「提交投稿」');
    return false;
  }

  // 点「完成」之前的双槽画布**中心像素**（重开弹窗后拿它比对 = 真图还在不在）
  const fpDone = await readCoverCenters(page);

  await closeCoverDialog(page);
  await humanDelay(1200, 2200, STEP);

  // 外层预览验证（注意：**有假阳性历史**，所以后面必须重开弹窗做双槽终验）
  const outer = await page.evaluate(() => {
    const zone = document.querySelector('.cover-main');
    if (!zone) return false;
    return [...zone.querySelectorAll('*')].some(
      (d) => d.style && d.style.backgroundImage && d.style.backgroundImage !== 'none'
    );
  });
  log(STEP, outer ? '封面外层预览已检出 ✓' : '⚠ 封面背景图未检出，请人工核对截图');

  // ⚠️ **外层 bg URL 变化才是「封面真落到表单」的权威信号**（2026-10-22 实测）：
  //    只看「有背景图」有假阳性（系统自动截的帧也算），要看 URL 是否换成新上传那张。
  const bgAfter = await readOuterCoverBg(page);
  const bgChanged = !!bgAfter && (!bgBaseline || bgBaseline !== bgAfter);
  log(
    STEP,
    `封面外层 bg：${bgBaseline} → ${bgAfter}${bgChanged ? ' ✓ 已换成新上传的封面' : ' ⚠ 没换（封面可能没落到表单）'}`
  );

  // P0 提速：免重开终验判定收进 shouldSkipCoverReopenVerify（纯函数，离线单测锚点）
  const skipReopenVerify = shouldSkipCoverReopenVerify({ bgChanged, outer, fpDone, coverAlt });
  if (skipReopenVerify) {
    log(
      STEP,
      `封面免重开终验（skip 提速）：外层 bg 已换 ✓ 外层预览在场 ✓ 弹窗内中心像素已验 ${JSON.stringify(fpDone)}（双图且两槽互异）`
    );
    log(STEP, `封面已用自定义图落表单 ✓（${coverAlt ? '4:3 + 16:9 双图分传' : '仅 4:3'}）`);
    return true;
  }
  log(
    STEP,
    `外层信号不全（bgChanged=${bgChanged} outer=${outer}）→ 重开弹窗做双槽中心像素终验`
  );
  // 重开弹窗做双槽终验：**比对画布中心像素**（不是「有没有 canvas」——那个判据太弱，
  // 平台系统帧也满足；多点指纹也过严——「完成」后的重绘会改边角像素）。
  try {
    await openCoverDialog(page);
    const fpCheck = await readCoverCenters(page);
    const slots = Object.entries(fpCheck).map(([title, rgb]) => ({
      title,
      same: nearSame(fpDone[title], rgb),
      rgb: rgb ? rgb.join(',') : 'null',
    }));
    const slotsOk = slots.length >= 2 && slots.every((s) => s.same);
    log(STEP, `封面双槽终验（中心像素比对）: ${JSON.stringify(slots)}`);
    if (!slotsOk) {
      warn(STEP, '双槽指纹与上传后不一致（期望 4:3 + 16:9 各一张且没串槽）—— 请人工核对截图');
    }
    await closeCoverDialog(page);
    if (slotsOk && outer && bgChanged) {
      log(STEP, `封面已用自定义图落表单 ✓（${coverAlt ? '4:3 + 16:9 双图分传' : '仅 4:3'}）`);
    } else {
      warn(
        STEP,
        `封面终验未全过（双槽指纹一致=${slotsOk} / 外层有图=${outer} / bg URL 已换=${bgChanged}）—— 请人工核对截图`
      );
    }
  } catch (e) {
    warn(STEP, `封面终验异常：${e.message}`);
  }
  return true;
}

/** 合集/播单精确匹配选择器（WP3 红线：绝不模糊猜测） */
async function setBilibiliCollectionExact(page, collectionName) {
  const want = String(collectionName || '').trim();
  if (!want) return { ok: false, reason: 'empty_collection' };
  try {
    const trig = await page.evaluate(() => {
      const labels = [...document.querySelectorAll('div,span,label')].filter((el) =>
        /合集|播单/.test((el.textContent || '').trim())
      );
      for (const lbl of labels) {
        const row = lbl.closest('.form-item, .upload-item, div[class*="season"], div[class*="collection"]') || lbl.parentElement;
        if (!row) continue;
        const box = row.querySelector('.bcc-select-input-container, .select-controller, [role="combobox"], input');
        if (box) {
          box.scrollIntoView({ block: 'center' });
          const r = box.getBoundingClientRect();
          if (r.width > 10 && r.height > 10) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
      }
      return null;
    });
    if (!trig) return { ok: false, reason: 'collection_dropdown_not_found' };
    await page.mouse.click(trig.x, trig.y, { label: '打开B站合集下拉' });
    await humanDelay(400, 800, STEP);
    const opt = await page.evaluate((targetName) => {
      const items = [...document.querySelectorAll('.bcc-option, li, [role="option"], div[class*="option"]')].filter(
        (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
      );
      const exactMatches = items.filter((el) => (el.textContent || '').trim() === targetName);
      if (exactMatches.length > 1) return { ambiguous: true, count: exactMatches.length };
      if (!exactMatches.length) return null;
      exactMatches[0].scrollIntoView({ block: 'center' });
      const r = exactMatches[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, want);
    if (!opt) return { ok: false, reason: 'exact_option_not_found', got: '' };
    if (opt.ambiguous) return { ok: false, reason: `ambiguous_collection_count_${opt.count}`, got: '' };
    await page.mouse.click(opt.x, opt.y, { label: `精确选中合集=${want}` });
    await humanDelay(300, 600, STEP);
    return { ok: true, got: want };
  } catch (e) {
    return { ok: false, reason: String(e.message || e) };
  }
}
