// platforms/douyin.mjs — 抖音图文发布（ego lite 版）
//
// 用途：把图集 + 描述填进抖音创作者后台的图文发布表单，
//   **停在「发布」按钮前**，由用户人工点。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/douyin.mjs `
//         -ScriptArgs @{ media='C:/abs/media'; bodyFile='C:/abs/body.md'; count=6;
//                        source='aesthetic'; contentKey='2026-xx-xxx' }
//
// 参数：
//   media      图集目录，按 img-01.png 起连续命名
//   bodyFile   描述纯文本文件（末尾一行的 #话题 会被单独处理）
//   title      可选。抖音**有**「作品标题」输入框（限 20 字）。不传就用正文首行当标题，
//              首行会从正文里去掉（正文开头不留空行）
//   count      实际张数（默认 6；平台上限 12）
//   album      合集名（留空 = 不选合集 + 告警，绝不猜）
//   force      跳过「交割护栏」
//   source / contentKey / delivery —— 防重复闸门用，必填
//
// 契约：只做填单，绝不点击「发布」。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 平台硬限制（平台规则，不是本工具的可调默认值）───────────────────────
//   标题 ≤20 字（2026-12-30 实测前端计数器 0/20）；图片 1-35 张（禁 GIF，≤50MB，推荐 3:4/4:3）；简介 ≤900 字
//   （2026-10-06 由 1000 降档为 900，视频简介实测 1000 顶格截断）；
//   话题 1-5 个；封面默认首图。
//   这些数字来自平台侧限制，**本脚本只做告警不做截断** —— 上游物料要按这个口径生成。
//
// ── 坑位（从 publish-kit 实测移植）──────────────────────────────────────
//   ① 切「发布图文」tab：文案必须**精确等于** 上传图文/图文/发布图文，且
//      children.length === 0（否则点到外层容器，点了没反应）。
//      抖音切 tab 时 URL 仍停在 /content/upload（SPA），URL 区分不了图文/视频。
//   ② 页面有视频/图片两个 file input：按 **accept 含 image** + multiple 选图片那个。
//      直开 post/image 时 input 可能不挂载 → 退回「点击上传」区的原生 filechooser。
//   ③ 「发文助手」浮窗（转码完成后弹出）会**拦截编辑器点击** —— 先整体隐藏。
//   ④ 话题也必须从联想面板选：`.tag-hash-view-name` 精确名匹配；
//      无精确匹配时取大小写不敏感变体中**浏览量最高**者（低浏览量多半是选错字眼）；
//      仍无匹配则保留纯文本，**不按 Backspace 回删**（会破坏已落地的话题）。
//   ⑤ 点选联想后焦点可能落在话题 chip 上 → 每轮前**重钉光标到文末**。
//   ⑥ 描述用 keyboard.type（逐字打）**与知乎相反** —— 抖音的联想面板不顶替正文，
//      但话题仍需从面板里选。
//   ⑦ 合集区常在视口外（图文页比视频页长），点击前必须 scrollIntoView，
//      否则坐标点击落空 → 下拉未开 → 「选项未找到」。
//   ⑧ 合集选中后显示在输入框形态，**不在** .semi-select-selection-text 里，
//      校验要读全页文本。
//   ⑨ ⚠️ **收尾复核要「补图」而不只是报错**：图集会在填标题/填描述/加话题/关声明弹窗
//      之中的某一步被**重置回 1 张**（重置点未定位）。所以收尾发现不足 count 时，
//      再跑一次 ensureImages()（逐张补，幂等）并复核，补齐了才算数。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.$(sel) / p.locator().click() → page.click('loc=css:…') 或按坐标 mouse.click
//   el.inputValue()              → page.evaluate(() => el.value)
//   p.keyboard.type(t, {delay})   → page.keyboard.type(t) + 自己分块加延迟
//   p.waitForEvent('filechooser') → page.waitForFileChooser()
//   p.screenshot({fullPage})      → page.screenshot({path})

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, sleep, openSpaceAuto, getPage, closeStalePages, fillGuard, materialGuard, abs, slash, spaceNameFor, result, runDriver, markSideEffect, createSlotFinisher, decideHandoffGuard } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, allowRepeatFlag, handoffPending } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { selectTopics, recordTopicReadback } from '../lib/douyin-topics.mjs';
import { selectMusic, readApplied, closeMusicPanel } from '../lib/douyin-music.mjs';
import { selectAlbum, assertAlbum } from '../lib/douyin-album.mjs';
import { fillDouyinSchedule, resolveScheduleAt } from '../lib/douyin-schedule.mjs';
import { closeSyncPublishSwitch, readDouyinPublishRadios, setDouyinVisibilityRadio, setDouyinDownloadRadio, setDouyinLocationSelect } from '../lib/form-controls.mjs';
import { verifyDouyinSchedule, editDouyinImageCover } from '../lib/form-controls.mjs';

const STEP = 'douyin';

const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload';

// 平台侧限制（只告警不截断）
const TITLE_MIN = 10;
const TITLE_MAX = 20; // 2026-12-30 实测图文页计数器 0/20（修复旧 30 与视频线混用）
const BODY_MAX = 900; // 2026-10-06 由 1000 降档
const TOPIC_MAX = 5;

runDriver(async () => {
  assertAutoAllowed('douyin');
  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.media && job.assets?.media_dir) args.media = job.assets.media_dir;
    if (!args.count && Array.isArray(job.assets?.images)) args.count = String(job.assets.images.length);
    if (args.title === undefined && job.fields?.title !== undefined) args.title = job.fields.title ?? '';
    if (args.tags === undefined && Array.isArray(job.fields?.tags)) args.tags = job.fields.tags;
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (args.album === undefined && job.fields?.collection !== undefined) args.album = job.fields.collection || '';
    if (args.music === undefined && job.fields?.music !== undefined) args.music = job.fields.music || '';
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    if (args.samePublish === undefined && job.fields?.same_publish !== undefined) args.samePublish = job.fields.same_publish;
    // R16-A：发布设置字段组（谁可以看/保存权限/位置，探针 douyin-media-probe §2/§3）
    if (args.visibility === undefined && job.fields?.visibility !== undefined) args.visibility = job.fields.visibility;
    if (args.allowDownload === undefined && job.fields?.allow_download !== undefined) args.allowDownload = job.fields.allow_download;
    if (args.location === undefined && job.fields?.location !== undefined) args.location = job.fields.location;
    // Wave 5A-1：schedule_at 只读校验 + fields.cover 独立封面路由
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
    if (args.cover === undefined && job.fields?.cover !== undefined) args.cover = job.fields.cover;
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
      '[args] 缺少必填参数 contentKey（期目录名#业务线，如 2026-10-21_AI热点速递卡片#image）'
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

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const mediaDir = abs(requireArg(args, 'media', '图集目录'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '描述文件'));
  const title = args.title ? String(args.title).trim() : '';
  const count = parseInt(args.count || '6', 10);
  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);
  // ── 定时发布（2026-11-14 用户决定；仅 picture 线传这个参数时生效）──────
  //   抖音支持「定时发布」：上传时把发布时间设成未来某刻，平台到点自动发。
  //   这条路径会**代替**「停在发布前」——脚本自己点「发布」提交定时。
  //   其他线不传 → 行为与从前完全一样（仍停在发布前等人工点）。
  const rawScheduleSpec = args.scheduleAt !== undefined ? args.scheduleAt : (args['schedule-at'] ?? '');
  const isScheduleReadonlyVerify =
    rawScheduleSpec === true || /^(readonly_verify|verified_readonly)$/i.test(String(rawScheduleSpec || '').trim());
  const scheduleSpec = isScheduleReadonlyVerify ? '' : String(rawScheduleSpec || '').trim();
  // 窗口校验提前做（开页面前就能判越界）；**不抛错中断驱动** —— 越界要记 failed 并交人工，
  //   绝不静默降级为立即发布（v2.7.0 W1-③）。
  let scheduleAt = null;
  let scheduleResolveErr = null;
  if (scheduleSpec) {
    try {
      scheduleAt = resolveScheduleAt(scheduleSpec, { now: new Date(), minAheadMin: 120, maxAheadMin: 20160 });
    } catch (e) {
      scheduleResolveErr = e;
    }
  }
  const statelessMode = Boolean(args.stateless) || cfg.isStateless();
  // 合集：**显式值才动**（R11 选择性执行收敛）：publish.json/命令行没给 = 不再回退 config
  // 自动选合集（旧兜底让「上游删字段=关字段」失效，R10 code-audit F-2）。
  // OP_CONFIG_FALLBACK=1 可临时恢复旧兜底；要保留默认值请显式写进 sources.yaml/publish.json。
  let album = 'album' in args ? args.album : '';
  if (!album && !statelessMode) {
    const cfgAlbum = cfg.hint('douyin', 'album');
    if (cfgAlbum) {
      if (cfg.legacyFallbackEnabled()) album = cfgAlbum;
      else cfg.warnFallbackDisabled('douyin', 'album', cfgAlbum, '抖音图文合集');
    }
  }
  // **其它发布线**的合集名（用于跨线点名：表单上是别的线的合集 → 立刻报出来）
  const foreignAlbums = String(args['foreign-albums'] ?? args.foreignAlbums ?? '')
    .split(/[,;、\s]+/)
    .filter(Boolean);

  if (!fs.existsSync(bodyFile)) throw new Error(`描述文件不存在: ${bodyFile}`);
  if (!fs.existsSync(mediaDir)) throw new Error(`图集目录不存在: ${mediaDir}`);

  const raw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(raw, { step: STEP });

  const bodyNorm = raw.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n');
  const main = bodyNorm.split('\n#')[0]; // 去掉末尾的话题行
  const bodyTopicTags = (bodyNorm.match(/#[^\s#]+/g) || []).map((x) => x.slice(1));
  const hasExplicitTags = Array.isArray(args.tags);
  const topicTags = hasExplicitTags
    ? args.tags.map((tag) => String(tag).trim().replace(/^#/, '')).filter(Boolean)
    : bodyTopicTags;

  // ⚠️ 2026-10-20 实测修正：抖音**有**「作品标题」输入框（placeholder=「添加作品标题」，限 20 字）。
  //   之前误判成「抖音没有标题框」→ 标题一直空着。
  //   现在：**正文首行当标题**（首行通常是钩子），首行从正文里去掉，
  //   并且**去掉正文开头的空行**（用户反馈「描述第一行有空行」）。
  // ⚠️ 2026-11-09 修正：稿件首行是 **markdown 标题**（`# 标题`）——
  //   原逻辑有两个毛病：
  //     ① 不传 --title 时把「# 标题」整行塞进标题框 → 标题里多一个 #（还多吃一个字配额）；
  //     ② 传了 --title 时，正文首行与标题相同也去不掉 → **描述里与标题重复一遍**。
  //   → 统一：**标题取首行标题文本（去掉 # 标记）**；正文首行是同一个标题时从正文里去掉。
  const stripHeading = (s) => String(s || '').replace(/^#{1,6}\s+/, '').trim();
  let descBody = main;
  const lines = main.split('\n');
  const firstHeadingText = stripHeading(lines[0] || '');
  let finalTitle = title ? stripHeading(title) : '';
  if (!finalTitle && firstHeadingText) finalTitle = firstHeadingText;
  if (finalTitle && firstHeadingText && firstHeadingText === finalTitle.trim()) {
    descBody = lines.slice(1).join('\n');
  }
  // 去掉正文开头的空行（首行被挪去做标题后最容易留下一个空行）
  descBody = descBody.replace(/^\n+/, '').trim();

  if (topicTags.length > TOPIC_MAX) {
    warn(STEP, `话题 ${topicTags.length} 个，超过平台上限 ${TOPIC_MAX} 个`);
  }
  if ([...descBody].length > BODY_MAX) {
    warn(STEP, `描述正文 ${[...descBody].length} 字，超过平台简介上限 ${BODY_MAX} 字（超了会被截断）`);
  }
  if (finalTitle && [...finalTitle].length > TITLE_MAX) {
    warn(
      STEP,
      `标题 ${[...finalTitle].length} 字，超过抖音「作品标题」上限 ${TITLE_MAX} 字（平台会截断）：${finalTitle}`
    );
  } else if (finalTitle && [...finalTitle].length < TITLE_MIN) {
    warn(STEP, `标题 ${[...finalTitle].length} 字，低于抖音建议的 ${TITLE_MIN} 字`);
  }

  const dirEntries = fs.readdirSync(mediaDir);
  const byIdx = new Map();
  for (const f of dirEntries) {
    const m = f.match(/^img-(\d+)\.(png|jpe?g|webp)$/i);
    if (!m) continue;
    const idx = parseInt(m[1], 10);
    if (!byIdx.has(idx)) byIdx.set(idx, path.join(mediaDir, f));
  }
  const imgs = [];
  const missing = [];
  for (let i = 1; i <= count; i++) {
    const hit = byIdx.get(i);
    if (hit && fs.existsSync(hit)) imgs.push(hit);
    else missing.push(path.join(mediaDir, `img-${String(i).padStart(2, '0')}.(png|jpg|jpeg|webp)`));
  }
  if (missing.length) {
    throw new Error(
      `图片缺失（按 img-01.(png|jpg|jpeg|webp) 起连续命名约定）：\n  ${missing.join('\n  ')}\n` +
        `  若上游用的是 card_00-cover.png 这类命名，先跑 platformize 步归一化到 upload-kit/media。`
    );
  }
  log(
    STEP,
    `物料就绪：${count} 张图 + 描述 ${[...descBody].length} 字 + 话题 ${topicTags.length} 个` +
      (finalTitle ? ` + 标题「${finalTitle}」` : '')
  );

  // ── 2. 空间与页面（每平台一个独立 Space，可并行停在发布前）──────────
  // ⚠️ 空间名必须带**投递单/内容键**：固定名会在第二天撞「handOff 之后不可接管」的
  //   硬停止（ego lite 规定交割后 agent 不能自行接管）。详见 runtime.mjs 的 spaceNameFor。
  let spaceName =
    args.space || spaceNameFor(cfg.spacePrefix(), 'douyin', args.contentKey || args.delivery);
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // 遗留抖音表单页可能有已填内容 → 交割护栏 + 关旧页
  await closeStalePages(task, 'creator\\.douyin\\.com', STEP);
  const page = await getPage(task, 'p1');

  // ── 传图辅助（定义放前面，后面多处要用）──────────────────────────────
  /** 读「已添加 N 张图片」的真实计数（0 = 没读到） */
  const addedCount = () =>
    page
      .evaluate(() => {
        const m = (document.body.innerText || '').match(/已添加\s*(\d+)\s*张图片/);
        return m ? parseInt(m[1], 10) : 0;
      })
      .catch(() => 0);

  /** 找上传入口：已有图 → 「继续添加」；没有 → 拖拽区「点击上传」/ 黑色「上传图文」主按钮 */
  const findUploadEntry = () =>
    page.evaluate(() => {
      const box = (el, text) => {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text };
      };
      // ① 已有图 → 「继续添加」（优先点内层按钮或带图标卡片）
      let el = [...document.querySelectorAll('button,div[role=button],a,span,div')].find(
        (x) =>
          (x.textContent || '').trim() === '继续添加' &&
          x.children.length <= 1 &&
          x.getBoundingClientRect().width > 5
      );
      if (el) return box(el, '继续添加');
      // ② 拖拽区文字「点击上传 或直接将图片文件拖入此区域」（取叶子节点，避免点到外层）
      //    ⚠️ **必须只认带「图片」的文案**（2026-10-22 实测坑）：
      //       切「发布图文」tab 的那一瞬间，页面上还是**视频版**的
      //       「点击上传 或直接将视频文件拖入此区域」。若不校验文案，
      //       findUploadEntry 会立刻命中视频版入口 → 点它唤不起图片选择器
      //       → filechooser 等 15s 超时报「waitForFileChooser timed out」。
      //       切完 tab 必须等**图文态**的入口出现再点。
      el = [...document.querySelectorAll('div,span,label')].find(
        (x) =>
          /点击上传/.test((x.textContent || '').trim()) &&
          /图片/.test((x.textContent || '').trim()) &&
          x.children.length === 0 &&
          x.getBoundingClientRect().width > 5
      );
      if (el) return box(el, '点击上传');
      // ③ 黑色主按钮「上传图文」
      el = [...document.querySelectorAll('button')].find(
        (x) => (x.textContent || '').trim() === '上传图文' && x.getBoundingClientRect().width > 5
      );
      if (el) return box(el, '上传图文按钮');
      return null;
    });

  /** 点入口 → 拦截 filechooser → 塞文件
   *  ⚠️ 2026-10-22 实测：**点击入口偶发唤不起文件选择器**（坐标与成功那轮完全一致，
   *    filechooser 等 15s 超时）—— 微博脚本上踩过同一个坑。
   *    处置：每次点击前先滚进视口重测坐标，最多重试 3 次。
   */
  async function pickFiles(entry, files) {
    let chooser = null;
    for (let attempt = 1; attempt <= 3 && !chooser; attempt++) {
      const fresh = await findUploadEntry().catch(() => null);
      if (fresh) entry = fresh;
      await sleep(250);
      const chooserP = page.waitForFileChooser({ timeout: 6000 }).catch(() => null);
      await page.mouse.click(entry.x, entry.y, { label: '添加图片' });
      chooser = await chooserP;
      if (!chooser) {
        warn(STEP, `第 ${attempt} 次点上传入口（${entry.text} @ ${Math.round(entry.x)},${Math.round(entry.y)}）没唤起文件选择器，重试`);
        await humanDelay(400, 800, STEP);
      }
    }
    if (!chooser) {
      throw new Error(
        `点上传入口 3 次都没唤起文件选择器（抖音上传入口偶发吞点击）。请人工核对页面后重跑。`
      );
    }
    await chooser.setFiles(files.map(slash));
    return true;
  }

  /**
   * 数**编辑图片区里实际显示的缩略图**数量。
   * ⚠️ 不要用「已添加 N 张图片」那个文字计数 —— 它统计的是**上传队列**，
   *    会在图片还没渲染落位时就显示 N（实测：文字说 6，实际只显示了 1 张）。
   *    可靠判据：从「继续添加」按钮往上找到含缩略图的父容器，数其中 w>20&h>20 的图。
   */
  async function gridImageCount() {
    return page
      .evaluate(() => {
        const plus = [...document.querySelectorAll('button,div[role=button],a,span')].find(
          (x) => (x.textContent || '').trim() === '继续添加' && x.getBoundingClientRect().width > 5
        );
        if (!plus) return 0;
        let p = plus.parentElement;
        for (let d = 0; d < 5 && p; d++) {
          const imgs = [...p.querySelectorAll('img')].filter((x) => {
            const r = x.getBoundingClientRect();
            return r.width > 20 && r.height > 20;
          });
          if (imgs.length) return imgs.length;
          p = p.parentElement;
        }
        return 0;
      })
      .catch(() => 0);
  }

  /**
   * 确保图集区有 count 张图。逐张加（每张等缩略图真正落位）。
   * 幂等：已经是 count 张就直接返回。所以可以在脚本开头调一次、结尾再调一次。
   */
  async function ensureImages() {
    let added = await gridImageCount();
    if (added >= count) {
      log(STEP, `图集已齐（${added}/${count} 张），跳过`);
      return added;
    }
    log(STEP, `当前已添加 ${added} 张，逐张添加（不走批量多选 —— 抖音多选会掉图）`);
    while (added < count) {
      const e2 = await waitFor(
        async () => (await findUploadEntry()) || null,
        { timeout: 15000, interval: 400, step: STEP }
      ).catch(() => null);
      if (!e2) {
        throw new Error(
          `补第 ${added + 1} 张时上传入口一直不出现（当前 ${added}/${count} 张）。请人工核对页面。`
        );
      }
      await pickFiles(e2, [imgs[added]]);
      // 等**实际缩略图**落位（不是等文字计数）
      await waitFor(
        async () => {
          const n = await gridImageCount();
          return n >= added + 1 ? n : null;
        },
        { timeout: 15000, interval: 400, step: STEP }
      );
      added = await gridImageCount();
      log(STEP, `已添加 ${added}/${count} 张`);
      // 首张图上传会触发 /upload -> /post/image 路由切换，等「继续添加」按钮彻底稳定后再点第 2 张，避免首击吞事件白等重试
      if (added === 1 && count > 1) {
        await sleep(900);
      }
    }
    return added;
  }

  // ── 3. 打开发布页 + 切「发布图文」tab ────────────────────────────────
  await page.goto(UPLOAD_URL, { timeout: 45000 });
  // ⚡ 用**条件等待**代替固定延时：等上传入口出现就继续（比盲等 5~9 秒快得多，
  //    而且页面慢的时候不会因为延时不够而误判）。
  await waitFor(
    async () => {
      const ok = await page.evaluate(() => {
        const t = [...document.querySelectorAll('div,span,a,button')].some(
          (e) => /^上传图文$|^图文$|^发布图文$/.test((e.textContent || '').trim())
        );
        return t || !!document.querySelector('input[type=file]');
      });
      return ok ? true : null;
    },
    { timeout: 20000, interval: 500, step: STEP }
  );

  const url = await page.url();
  if (/login|passport/i.test(url)) {
    throw new Error(`抖音未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }
  log(STEP, `抖音创作者后台已开：${await page.url()}`);

  // ── 3. 确认在「发布图文」tab ─────────────────────────────────────────
  // ⚠️ 2026-10-20 实测修正：顶部 tab 是「发布视频 | 发布图文 | 发布全景视频 | 发布文章」，
  //   而**拖拽区下面那个黑色「上传图文」主按钮不是 tab** —— 它就是上传按钮。
  //   之前用 `/^上传图文$|^图文$|^发布图文$/` 匹配，**优先命中了上传按钮**，
  //   el.click() 直接触发了文件选择器 → 和后面的 setInputFiles 打架 → 6 张只进 1 张。
  //   现在：tab 只认「发布图文」，且排除 button 元素。
  const tabClicked = await page.evaluate(() => {
    const el = [...document.querySelectorAll('div,span,a')].find(
      (e) =>
        (e.textContent || '').trim() === '发布图文' &&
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
  log(STEP, `「发布图文」tab clicked: ${tabClicked}`);
  if (!tabClicked) warn(STEP, '未找到「发布图文」tab（可能默认已在图文模式）');
  // ⚡ 等上传入口出现（而不是盲等 2.5~5 秒）
  await waitFor(
    async () => {
      const e = await findUploadEntry();
      return e ? e : null;
    },
    { timeout: 15000, interval: 400, step: STEP }
  );

  // ── 4. 传图 ──────────────────────────────────────────────────────────
  // ⚠️ 2026-10-20 实测修正（抖音图文）：
  //   1) 页面上**常态没有** `input[type=file]` —— 它是**点击上传入口时才临时挂载**的。
  //      所以不能靠「先探测 input 再 setInputFiles」：那条路会把 6 个文件塞进去
  //      而抖音**只处理第一个**（实测「已添加1张图片」）。
  //   2) 抖音图文是「**每张图一张卡片**」：要逐张加 —— 点上传入口 → filechooser → 一张 →
  //      等「已添加 N 张图片」计数 +1 → 再点「继续添加」加下一张。
  //   3) 判据必须读**「已添加 N 张图片」这个真实计数**。之前用「页面里小尺寸缩略图数」
  //      太松，把页面上无关的缩略图算进去了 → 6 张只进 1 张却报成功。
  //   4) 平台上限是**最多 35 张**（页面上写「最多支持上传35张图片，图片格式不支持gif格式」），
  //      不是 publish-kit 记的 12 张。格式：jpg/jpeg/png/webp，**不支持 gif**。
  //   5) ⚠️ **「已添加 N 张图片」这个文字计数不可信** —— 它统计的是**上传队列**，
  //      会在缩略图还没渲染落位时就显示 N。实测：文字说 6、截图只有 1 张、
  //      几秒后 DOM 里 6 张都在。**判据必须数编辑图片区里实际显示的缩略图**
  //      （从「继续添加」按钮往上找含图的父容器，数其中 w>20&h>20 的 img）。
  //   6) ⚠️ **缩略图是延迟渲染的** —— 所以「传完立刻截图」会拍到只显示 1 张的中间态。
  //      收尾必须等实际缩略图数 == count 再截图。
  // （addedCount / findUploadEntry / pickFiles / gridImageCount / ensureImages 定义在上面）

  // 逐张添加（确定性最高：一次一张，等计数 +1）
  //
  // ⚠️ 抖音的 filechooser **批量多选不可靠**（2026-10-20 连测 8 次）：
  //    同一份代码、同一个环境，批量给 6 张文件，结果在 6/6、1/6、0/6 之间跳。
  //    而且上传进行中页面会短暂**没有上传入口**（拖拽区被替换成编辑区）。
  //
  //    **单张上传是稳定的**（第一张每次都成功），计数单调递增，不会有回退要防。
  //    所以：**放弃批量快路径，逐张来**。慢几秒，换来确定性。
  //
  // ⚠️⚠️ 另外还有一个更要命的现象：**图集会在后面某步被重置回 1 张**。
  //    实测「计数单调递增到 6」之后，页面最终只显示 1 张 —— 重置发生在
  //    填标题/填描述/加话题/关声明弹窗之中的某一步（具体哪一步没定位到）。
  //    所以：**ensureImages() 在脚本开头调一次、结尾再调一次**，
  //    结尾那次保证最终状态是 6 张。
  await ensureImages();
  await shot(page, `douyin-${Date.now()}-images`);

  // ── 5. 标题（「作品标题」输入框，placeholder=「添加作品标题」，限 20 字）────
  // ⚠️ 2026-10-20 实测：抖音**确实有**标题框。之前用 `input[placeholder*="标题"], input[maxlength="30"]`
  //   探测，「添加作品标题」这个 placeholder 匹配得到，但脚本判断「无标题框」走的是
  //   `title` 为空的分支（因为没传 --title）→ 标题一直空着。
  const titleSel = 'loc=css:input[placeholder="添加作品标题"]';
  const hasTitleField = await page.evaluate(
    () => !!document.querySelector('input[placeholder="添加作品标题"]')
  );
  if (hasTitleField && finalTitle) {
    // 交割护栏：标题已填（疑似已交割）即拒绝重填
    const cur = await page.evaluate(() => {
      const t = document.querySelector('input[placeholder="添加作品标题"]');
      return t ? t.value : '';
    });
    if (cur.trim()) {
      // 交割护栏：台账说了算（2026-12-22）—— 记着已交割才硬拦；没记 = 残留，告警后照填
      const g = decideHandoffGuard({
        pending: handoffPending(args.delivery, args.slot || 'douyin', source),
        dirty: cur.trim(),
        force,
        label: '抖音图文表单',
      });
      if (g.action === 'hard') throw new Error(g.reason);
      if (g.action !== 'clean') warn(STEP, g.reason);
    }
    await page.fill(titleSel, finalTitle);
    const v = await page.evaluate(() => {
      const t = document.querySelector('input[placeholder="添加作品标题"]');
      return t ? t.value : '';
    });
    log(STEP, `标题已填: ${JSON.stringify(v)}${v === finalTitle ? ' ✓' : ' ✗ 回读不一致'}`);
    if (v !== finalTitle) throw new Error(`标题回读不一致（填的是 "${v}"）`);
  } else if (finalTitle) {
    warn(STEP, '未找到「添加作品标题」输入框，标题退回并入描述首行');
    descBody = `${finalTitle}\n${descBody}`;
  } else {
    log(STEP, '无标题（正文首行也没法提取）');
  }

  // ── 6. 描述 + 话题（坑位③④⑤⑥）────────────────────────────────────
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
  if (!edPos) throw new Error('未找到描述编辑器（.ql-editor / contenteditable / textarea）');
  log(STEP, `描述编辑器坐标: ${JSON.stringify(edPos)}`);

  // 坑位③：先隐藏「发文助手」浮窗，否则它会拦截编辑器点击
  await page.evaluate(() => {
    document.querySelectorAll('[class*="creator-help"]').forEach((el) => {
      el.style.display = 'none';
    });
  });

  await page.mouse.click(edPos.x, edPos.y, { label: '聚焦抖音描述框' });
  await humanDelay(250, 600, STEP);

  // 描述正文（**首行已挪去标题字段**，这里不再重复；开头空行已清）
  const descText = descBody;

  // ⚡ 2026-10-22 提速：正文**不含 # 话题**（话题在下一段单独打），
  //    所以联想面板不会顶替正文 → 可以**一次性 insertText**
  //    （实测 687 字：逐块 type 要 9.1s，insertText 约 0.5s，省 ~8.5s）。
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
  try {
    await page.keyboard.insertText(descText);
    await humanDelay(250, 600, STEP);
    const got = await readDesc();
    if (got.length >= descText.length * 0.9) {
      descFast = true;
      log(STEP, `描述正文已填（insertText 一次插入，${[...descText].length} 字）`);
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
    log(
      STEP,
      `描述正文已填（逐块输入，${[...descText].length} 字，回读 ${got2.length} 字）` +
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
  if (topicRes.garbled) {
    warn(STEP, '话题区检测到疑似碎片 —— 请人工核对截图再发布（不要直接点发布）');
  }
  await page.keyboard.press('Escape');
  await shot(page, `douyin-${Date.now()}-body`);

  // ── 7. 配乐（2026-10-22 起自动化，之前一直是人工选「收藏配乐 Opus 37」）──
  // ⚠️ 放在**话题之后**：配乐会开右侧抽屉遮挡页面，先把正文/话题填完最稳。
  //    失败**本身**不 FATAL（配乐是锦上添花）—— 但「失败后抽屉关不掉」是 FATAL：
//    抽屉会挡住合集下拉，坐标不可靠就可能点中**别的发布线**的合集（见下方）。
  // 配乐：**显式值才动**（R11 选择性执行收敛，R10 code-audit F-1）：publish.json/命令行没给
  // = 不再回退 config 选曲（省每槽 20-40s 选曲流程，也消除「未启用字段被静默填上」）。
  // OP_CONFIG_FALLBACK=1 可临时恢复旧兜底。
  let musicName = 'music' in args ? String(args.music || '') : '';
  if (!musicName && !statelessMode) {
    const cfgMusic = cfg.hint('douyin', 'music');
    if (cfgMusic) {
      if (cfg.legacyFallbackEnabled()) musicName = cfgMusic;
      else cfg.warnFallbackDisabled('douyin', 'music', cfgMusic, '抖音配乐');
    }
  }
  let musicRes = null; // 收尾读数要用（实际曲名可能与配置名不同 → 按实际曲名判）
  if (!musicName) {
    if (!statelessMode) {
      cfg.warnSkipped('douyin', 'music', '抖音配乐（config 有值但未显式启用时已在上方提示）');
    }
  } else {
    musicRes = await selectMusic(page, musicName, { step: STEP });
    if (!musicRes.ok) {
      warn(STEP, `配乐未自动设置（${musicRes.reason}）—— 请人工在发布页选「${musicName}」`);
    } else if (musicRes.appliedName && musicRes.appliedName !== musicName) {
      warn(STEP, `配乐按平台实际曲名「${musicRes.appliedName}」选中（配置名是「${musicName}」）`);
    }
    // ⚠️ 配乐失败 → 抽屉可能关不掉 → **挡住合集下拉**（坑位⑧）。
    //   后果不是「少一首歌」，而是**合集坐标不可靠 → 可能点中别的合集**
    //   （2026-10-27 实测：表单上落成了「审美积累」而不是「每日新闻」）。
    //   → 抽屉关不掉 = 后续填单不可信 → 直接抛错，不把这张表单交出去。
    await closeMusicPanel(page);
    const drawerLeft = await page
      .evaluate(() => {
        const el = document.querySelector('[class*="music-side-sheet"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 50 && r.height > 50;
      })
      .catch(() => false);
    if (drawerLeft) {
      throw new Error(
        `[配乐] 配乐没设上（${musicRes.reason}），而且**音乐抽屉关不掉** → ` +
          `合集下拉会被它挡住（可能点中别的合集）→ 本次填单作废，请人工关掉抽屉后重跑`
      );
    }
  }

  // ── 8. 合集 + 自主声明 ──────────────────────────────────────────────
  //
  // ⚠️ 2026-10-27 实测教训（**配乐失败连累合集**）：
  //   配乐失败时右侧音乐抽屉可能**关不掉**（Escape 无效 + 遮罩点击没命中）→
  //   抽屉盖在页面上 → 点「打开合集下拉」的坐标被吞掉 → 下拉根本没开 →
  //   「审美积累」当然找不到 → 报「选项未找到（平台未推荐该合集？）」。
  //   （配乐坑位⑧早就写过这个坑，但那时 closeMusicPanel 是唯一防线，它也会失手。）
  //   → 现在：合集步骤之前**再关一次**抽屉，并检查它到底关没关；关不掉就明说。
  await closeMusicPanel(page);
  const drawerLeft = await page
    .evaluate(() => {
      const sheet = document.querySelector('[class*="music-side-sheet"]');
      if (!sheet) return false;
      const r = sheet.getBoundingClientRect();
      return r.width > 50 && r.height > 50;
    })
    .catch(() => false);
  if (drawerLeft) {
    warn(STEP, '音乐抽屉还开着（多半是配乐没设成）—— 会挡住合集下拉，请人工核对');
  }

  // ── 合集（2026-10-27 换成 lib/douyin-album.mjs 的**真值读数**版）────────────
  //  ⚠️ 为什么换：原来的校验是 `document.body.innerText.includes(album)` ——
  //     **全页文本包含即算过**。下拉开着的时候，选项列表里就含这个合集名 →
  //     点没点上都判「已选 ✓」。2026-10-27 实测：日志打「合集已选: 每日新闻 ✓」，
  //     表单上却是**「审美积累」**（另一条发布线的合集）→ 内容进错栏目还静默通过。
  //     另外原找法命中的是 `.option-left-*`（**封面图+标题**容器）而不是标题，
  //     坐标点在图上，命中哪个选项全看布局漂移。
  //  现在：读**控件真值** / 点标题 / 点前校验命中的是同一选项行 / 选完回读真值，
  //        不符就重试，仍不符 → 抛错（并报出**实际值**）。
  //  ⚠️ 合集失败**不立刻中断**：先把自主声明也做完（两个都是合规项），
  //     再在收尾前把合集的错误抛出来 —— 不把这张表单交出去让人误发布。
  let albumErr = null;
  try {
    await selectAlbum(page, album, { step: STEP, foreignAlbums });
  } catch (e) {
    albumErr = e;
    warn(STEP, `合集没选上（先把自主声明做完，最后再报错）：${(e && e.message) || e}`);
  }

  // 自主声明「内容由AI生成」——显式 ai_generated / aiGenerated 优先，无状态模式禁用本机 config 兜底
  const wantAiDeclare =
    args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : job?.fields?.ai_generated !== undefined
        ? Boolean(job.fields.ai_generated)
        : statelessMode
          ? false
          : cfg.bool('douyin', 'self_declare');
  if (wantAiDeclare) {
    const declared = await page.evaluate(() => {
      const labels = ['内容由AI生成', '含AI生成内容', '自主声明'];
      const el = [...document.querySelectorAll('label,span,div,button')].find((x) => {
        const t = (x.textContent || '').trim();
        return labels.some((l) => t === l) && x.getBoundingClientRect().width > 5;
      });
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: el.textContent.trim() };
    });
    if (declared) {
      await page.mouse.click(declared.x, declared.y, { label: '打开自主声明' });
      await humanDelay(1000, 2000, STEP);
      const opt = await page.evaluate(() => {
        const el = [...document.querySelectorAll('div,li,span,a,label')].find(
          (x) => (x.textContent || '').trim() === '内容由AI生成'
        );
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (opt) {
        await page.mouse.click(opt.x, opt.y, { label: '勾选内容由AI生成' });
        await humanDelay(900, 1800, STEP);
        log(STEP, '自主声明「内容由AI生成」已选 ✓');
      } else {
        warn(STEP, '未找到「内容由AI生成」选项，请人工核对');
      }

      // ⚠️ 2026-10-20 实测：选完单选**还必须点「确定」**把声明弹窗关掉，
      //    否则弹窗一直遮着页面（描述、话题、发布按钮都点不到）。
      const confirm = await page.evaluate(() => {
        // 声明弹窗在 .semi-modal / .Modal 内；「确定」按钮文案精确匹配
        const scopes = [
          document.querySelector('.semi-modal'),
          document.querySelector('[class*="modal"]'),
          document.querySelector('.Modal'),
          document,
        ];
        for (const sc of scopes) {
          if (!sc) continue;
          const btn = [...sc.querySelectorAll('button')].find(
            (b) =>
              (b.textContent || '').trim() === '确定' &&
              b.getBoundingClientRect().width > 0 &&
              b.getBoundingClientRect().height > 0
          );
          if (btn) {
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          }
        }
        return null;
      });
      if (confirm) {
        await page.mouse.click(confirm.x, confirm.y, { label: '确认声明' });
        await humanDelay(900, 1800, STEP);
        log(STEP, '声明弹窗已点「确定」关闭 ✓');
      } else {
        warn(STEP, '未找到声明弹窗的「确定」按钮 —— 弹窗可能还开着，会挡住发布，请人工关闭');
      }
    } else {
      warn(STEP, '未找到自主声明入口，请人工核对');
    }
  } else {
    log(STEP, 'platforms.douyin.self_declare = false，跳过自主声明（AI 内容请人工在发布页勾）');
  }

  // 合集失败处理（R9 D-14a 对齐视频流口径）：跨线串味（命中其它发布线合集）属硬红线必须抛错；
  // 定位不到控件/账号无该合集 → 记告警并继续交人（不阻断已填好的描述/图/话题/配乐/声明，
  // 自动发布仍会被清单拦截）—— 不再让合集一步失败把**整槽清单**拖成全空（R9 case 14 实测教训）。
  if (albumErr) {
    const albumMsg = String((albumErr && albumErr.message) || albumErr);
    const isCrossLineCollision = /跨线|其它发布线|别的线|foreign|另一条发布线/i.test(albumMsg);
    if (isCrossLineCollision || autoPublish) throw albumErr;
    warn(STEP, `合集「${album}」未选上（控件没找到或没选上）：${albumMsg} —— 记为待人工补选并继续交人`);
  }

  // ── 8.4 防未授权默认联发（「同时发布」必须保持关闭，Appendix B 红线）──────
  const readSyncState = () =>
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
  // RT-D14（R11-05 图文线实测）：坐标点击可能不粘住（复核仍开）——关闭序列收进
  // lib/form-controls.closeSyncPublishSwitch：坐标点击 → 复核 → 仍开改 DOM 直点 checkbox
  // → 复核 → 仍开重读坐标补一次 → 复核；回弹绝不掩盖，最终真值进 actual（R11-D8 口径不变）。
  const syncRes = await closeSyncPublishSwitch(page, {
    read: readSyncState,
    delay: (a, b) => humanDelay(a, b, STEP),
    log: (m) => log(STEP, m),
    warn: (m) => warn(STEP, m),
  });
  // RT-D14 收口（P0，2026-12-26）：关闭序列（坐标点 → DOM 直点 → 补点）全部尝试后复核
  // 仍为开态（bounced=true）=「点击失效」却因清单无 reason 伪装成 clean —— 把回弹升级为
  // blocker 风险，强制 cleanForAuto=false（清单层 reasons 非空），自动发布必被拦截，根除
  // 「点了没关成却标干净」的假安全信号。
  const driverRisks = Array.isArray(args.risks) ? args.risks : [];
  if (syncRes.bounced === true) {
    warn(STEP, '⚠ 「同时发布」关闭后复核仍为开态 —— 请人工在页面里关掉再发布');
    driverRisks.push({
      level: 'blocker',
      rule: 'same_publish_bounced',
      field: 'same_publish',
      message: '「同时发布」三连点击后复核仍开（RT-D14 bounced）→ cleanForAuto=false，请人工关闭「同时发布」',
    });
    log(STEP, 'same_publish 回弹未关成功（RT-D14）→ 已注入 blocker 风险，cleanForAuto=false');
  } else if (syncRes.clicked || syncRes.domClicked) {
    log(STEP, '已关闭未授权默认「同时发布」开关 ✓');
  }
  // R11（R11-05）same_publish：图文线只支持 false 的默认态（true 需选目标，owner 业务）。
  // R11-D8：actual 统一「同时发布开关此刻开着吗」的目标布尔口径（旧版传 !wasChecked，
  // 控件没找到时会算出 actual:true，看起来像没关）。
  if (args.samePublish === true || args.samePublish === 'true') {
    fieldsReport.unverified('same_publish', job?.field_sources?.same_publish || 'args', true, 'same_publish_true_not_implemented（驱动只保证默认「不同时发布」）');
  } else if (syncRes.bounced === true || Boolean(syncRes.wasChecked)) {
    fieldsReport.failed('same_publish', job?.field_sources?.same_publish || 'default', false, Boolean(syncRes.wasChecked), 'same_publish_bounced');
  } else if (args.samePublish === false && !syncRes.found) {
    fieldsReport.unverified('same_publish', job?.field_sources?.same_publish || 'args', false, 'same_publish_control_not_found');
  } else {
    const evidence = syncRes.found ? `复核读数=${syncRes.wasChecked ? '开' : '关'}` : '控件未读到（8.4 兜底已跑）';
    fieldsReport.applied('same_publish', job?.field_sources?.same_publish || 'default', false, Boolean(syncRes.wasChecked), `不同时发布（默认态，8.4 已防误开；${evidence}）`);
  }

  // ── 8.45 发布设置字段组（R16-A：visibility / allow_download / location）────────
  // 探针 douyin-media-probe §2/§3：图文线与视频线发布设置同构同默认（公开=true / 允许=true；
  // input value 编码 公开=0/好友=2/仅自己=1、允许=1/不允许=0 仅辅助断言）。
  // 显式给值才写（红线#3 不猜业务字段）；写路径走 lib/form-controls.mjs clickVerified 版
  // helper（先读后点 + 回读隐藏 input.checked 唯一真信号；图文线发布设置行在视口下方
  // y≈1314-1400，helper 内置 scrollIntoView）。
  {
    // P0 Skip-Unset（2026-12-26，审计 §2.2-1）：visibility/allow_download/location 全未给值
    // → 免发布设置整组只读扫描（readDouyinPublishRadios 全量 DOM 读数只为这三个显式写字段
    // 的「先读后点」与告警服务；都不写就零扫描）。「同时发布」防误开的 8.4 安全协议是红线
    // 最小检测（读态 + 仅误开才点关），无条件保留、不并入本门控。
    const anyRadioVal = (v) => v !== undefined && v !== null && String(v) !== '';
    const needRadioScan = anyRadioVal(args.visibility) || anyRadioVal(args.allowDownload) || anyRadioVal(args.location);
    if (!needRadioScan) {
      log(STEP, '发布设置 3 项（visibility/allow_download/location）全部未给值 → 跳过发布设置读数与写操作（skip-unset 快速通道，零扫描零写；「同时发布」防误开兜底已在 8.4 无条件跑过）');
      fieldsReport.skippedUnset('visibility', 'unset');
      fieldsReport.skippedUnset('allow_download', 'unset');
      fieldsReport.skippedUnset('location', 'unset');
    } else {
      const radioRead = await readDouyinPublishRadios(page);
      log(STEP, '发布设置读数（R16-A）：' + JSON.stringify(radioRead));
      const srcOf = (f) => job?.field_sources?.[f] || 'args';
      // 谁可以看：public/friends/self（与视频线同枚举；默认=公开）
      const wantVis = args.visibility === undefined || args.visibility === null ? null : String(args.visibility);
      if (wantVis !== null) {
        const visRes = await setDouyinVisibilityRadio(page, wantVis, { step: STEP, fieldsReport, srcOf });
        if (visRes.ok) log(STEP, `谁可以看=${visRes.label} ✓（${visRes.via}）`);
      } else {
        fieldsReport.skippedUnset('visibility', 'unset');
      }
      // 保存权限：true=允许（页面默认）/ false=不允许
      const wantDl = args.allowDownload === undefined || args.allowDownload === null ? null : Boolean(args.allowDownload);
      if (wantDl !== null) {
        const dlRes = await setDouyinDownloadRadio(page, wantDl, { step: STEP, fieldsReport, srcOf });
        if (dlRes.ok) log(STEP, `保存权限=${dlRes.label} ✓（${dlRes.via}）`);
      } else {
        fieldsReport.skippedUnset('allow_download', 'unset');
      }
      // 位置：Semi Select 与视频线同构（placeholder「输入相关位置，让更多人看到你的作品」
      // 已参数化进 setDouyinLocationSelect）；选不中候选如实 unverified（五分支口径不变）。
      const wantLoc = args.location !== undefined && args.location !== null ? String(args.location).trim() : '';
      if (wantLoc) {
        const locRes = await setDouyinLocationSelect(page, wantLoc, { step: STEP, fieldsReport, srcOf });
        if (locRes.ok) log(STEP, `位置已设（${locRes.tier || 'poi'} 匹配）：${locRes.text}`);
      } else {
        fieldsReport.skippedUnset('location', 'unset');
      }
    }
  }

  // ── 8.45 定时发布（Wave 6A-fix D1：先于 /poster/ 封面编辑运行，避免跨路由后设置区 DOM 未水合导致 datetime_input_not_shown）──
  //   v2.7.0 W1-③：具体时刻 → **真填写**（复用 lib/douyin-schedule.mjs 的 resolveScheduleAt + selectSchedule）；
  //   readonly_verify → 旧版 cancel-only 只读校验；缺省 / false → 零触碰。
  let scheduleVerifyRes = null;
  let scheduleFillRes = null;
  const scheduleRequested = Boolean(scheduleSpec);
  if (isScheduleReadonlyVerify) {
    scheduleVerifyRes = await verifyDouyinSchedule(page, { step: STEP });
    if (!scheduleVerifyRes.ok) {
      warn(STEP, `图文定时发布只读校验未通过：${scheduleVerifyRes.reason || 'unknown'}`);
    }
  } else if (scheduleSpec) {
    if (scheduleResolveErr) {
      // 窗口越界（<2h / >14d）或格式错 → 记 failed；表单保持「立即发布」但**绝不自动发布**
      scheduleFillRes = {
        ok: false,
        set: false,
        value: '',
        target: null,
        code: scheduleResolveErr.code || 'schedule_parse_failed',
        reason: scheduleResolveErr.message,
      };
      warn(STEP, `定时发布时刻不可用：${scheduleResolveErr.message} —— 不降级为立即发布，交人工处理`);
    } else {
      scheduleFillRes = await fillDouyinSchedule(page, scheduleSpec, {
        step: STEP,
        now: new Date(),
        minAheadMin: 120,
        maxAheadMin: 20160,
        resolved: scheduleAt,
      });
      if (scheduleFillRes.ok) {
        log(STEP, `定时发布已填入「${scheduleFillRes.target}」并回读一致（${scheduleFillRes.minutesAhead} 分钟后）→ 停在「定时发布」按钮前交人工点`);
      } else {
        warn(STEP, `定时发布时间没设上：${scheduleFillRes.reason} —— 请人工在页面里设置（**不会降级为立即发布**）`);
      }
    }
  }

  // ── 8.48 Wave 5A-1：图文编辑封面（独立路由 /publish/poster/，严格 skip-unset）────
  const wantImageCover = args.cover !== undefined && args.cover !== null && String(args.cover).trim() !== '' && args.cover !== false ? args.cover : null;
  let coverEditRes = null;
  if (wantImageCover !== null) {
    coverEditRes = await editDouyinImageCover(page, wantImageCover, { step: STEP });
    if (coverEditRes.ok) {
      log(STEP, `图文封面编辑完成 ✓（mode=${coverEditRes.mode}, grid=${coverEditRes.gridAfter}）`);
    } else {
      warn(STEP, `图文封面编辑未确认：${coverEditRes.reason || 'unknown'}`);
    }
  }

  // ── 8. 收尾复核：图集必须在**最后**是齐的 ───────────────────────────
  // 缩略图是**延迟渲染**的：脚本刚跑完时可能只显示了 1 张，几秒后才全部落位
  // （2026-10-20 实测：文字计数说 6、截图只有 1 张、稍后 DOM 里 6 张都在）。
  // 所以收尾 ensureImages() 一次，并且等实际缩略图数 == count 才截图。
  const finalAdded = await waitFor(
    async () => {
      const n = await gridImageCount();
      return n >= count ? n : null;
    },
    { timeout: 20000, interval: 800, step: STEP }
  ).catch(async () => await gridImageCount());
  // 图没上全：记进核验清单（images 给了没填上）→ 页面照样交人，由人补图或点发布；
  // 以前这里直接抛错 → 整槽 failed + 锁槽，人还得先 release。
  let imagesIncomplete = finalAdded < count;
  if (imagesIncomplete) {
    // ⚠️ 已知现象：图集会在后面某步被**重置回 1 张**（2026-10-20 实测，
    //    重置发生在填标题/填描述/加话题/关声明弹窗之中的某一步）。
    //    所以这里不只报错，而是**再补一次图**（ensureImages 逐张补，幂等），
    //    补齐了才算数 —— 补不上就记进清单让人来看。
    log(STEP, `收尾复核只认出 ${finalAdded}/${count} 张 → 补图（可能是中途被重置）`);
    const re = await ensureImages().catch((e) => {
      warn(STEP, `补图失败：${e.message}`);
      return 0;
    });
    if (re < count) {
      warn(STEP, `图片没上全：抖音只显示了 ${finalAdded}/${count} 张缩略图（补图后仍 ${re}/${count}）。请人工核对页面。`);
    } else {
      log(STEP, `补图后图集 ${re}/${count} 张 ✓（按实际缩略图数）`);
      imagesIncomplete = false;
    }
  } else {
    log(STEP, `收尾复核：图集 ${finalAdded}/${count} 张 ✓（按实际缩略图数）`);
  }
  // 图已经进了编辑器：从这一刻起页面是有内容的（刷新即丢，但不是「什么都没发生」）
  markSideEffect('draft');

  // ── 9. 契约：停「发布」前 ───────────────────────────────────────────
  const pub = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '发布' && b.getBoundingClientRect().width > 0
    );
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { w: Math.round(r.width), x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  // 配乐收尾读数（扩展信息区应显示「曲名 + 修改音乐」）
  const musicState = await readApplied(page);
  const musicAppliedName = musicRes?.appliedName || musicName;
  const musicOk = musicName && musicState.applied && musicState.text.includes(musicAppliedName);
  // 合规项收尾读数（合集 / 自主声明）——2026-10-25 起与视频号口径一致
  const declTxt = await page
    .evaluate(() => {
      const els = [...document.querySelectorAll('[class*="selectText"]')].filter(
        (x) => x.getBoundingClientRect().width > 0
      );
      const hit = els.find((x) => {
        const t = (x.textContent || '').trim();
        return t === '内容由AI生成' || t === '含AI生成内容';
      });
      return hit ? (hit.textContent || '').trim() : '';
    })
    .catch(() => '');
  // 合集收尾：**读控件真值**并与期望比对（2026-10-27 起，见 lib/douyin-album.mjs）
  //  ⚠️ 原来是 `document.body.innerText.includes(album)` —— 全页文本包含即算过，
  //     假阳性把「表单上其实是别的合集」糊过去了（2026-10-27 新闻线串到「审美积累」）。
  //     现在：读不到控件 → 告警放行；读到且不对 → **抛错**（不把这张表单交出去）。
  let albumSet = false;
  let albumGot = '';
  if (album && !albumErr) {
    // ⚠ 只在没有已记录的合集错误时才做收尾复核（与视频流口径一致）：
    //   合集失败已走「记告警、继续交人」路径（见上方），这里再抛错会把
    //   已填好的整张表单连同**整槽清单**一起作废（R9 case 14 教训）。
    //   assertAlbum 的「读到≠期望 → 抛错」防线保留 —— 那是防跨线串味的硬红线。
    const chk = await assertAlbum(page, album, { step: STEP, foreignAlbums });
    albumSet = chk.ok === true;
    albumGot = albumSet ? album : '(读不到)';
  } else if (album && albumErr) {
    albumGot = '未选上（见上方合集错误）';
  }
  const shotPath = await shot(page, `douyin-${Date.now()}-ready`);

  console.log('');
  console.log('════════════════════════════════════════');
  console.log(
    scheduleFillRes && !scheduleFillRes.ok
      ? 'STATUS: 定时排期失败（不降级为立即发布），停在「发布」前等待用户人工处理'
      : scheduleRequested
        ? 'STATUS: 定时发布已填入，停在「定时发布」前等待用户人工点击'
        : autoPublish
          ? 'STATUS: 准备自动提交发布'
          : 'STATUS: 已停在「发布」前，等待用户人工点击'
  );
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
      slot: args.slot || 'douyin',
      endpoint: autoPublish && !scheduleRequested ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({
    spaceId: task.spaceId,
    spaceName,
    status: 'ready',
    scheduleSet: Boolean(scheduleFillRes && scheduleFillRes.ok),
    scheduleFailed: Boolean(scheduleFillRes && !scheduleFillRes.ok),
  });
  console.log(`  空间    : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log(`  「发布」按钮: ${pub ? `存在（未点击，w=${pub.w}）` : '未找到'}`);
  if (musicName) {
    console.log(
      `  配乐    : ${musicOk ? `已选「${musicAppliedName}」✓` : `⚠ 未确认（读数：${JSON.stringify(musicState.text.slice(0, 40))}）—— 请人工核对`}`
    );
  }
  // ⚠️ 合规项缺任一项 → 大声告警（2026-10-25 用户复盘：漏声明用户点发布才发现）
  const compliance = [
    { name: '合集', ok: albumSet, got: albumSet ? album : albumGot || '未选' },
    { name: 'AI声明', ok: declTxt === '内容由AI生成' || declTxt === '含AI生成内容', got: declTxt },
  ];
  const bad = compliance.filter((c) => !c.ok);
  console.log(
    `  合规项  : ${compliance.map((c) => `${c.name}${c.ok ? '✓' : '✗'}`).join(' ')}` +
      (bad.length ? '   ← 有缺项，发布前请人工补' : '')
  );
  if (bad.length) {
    // NOTE: runtime's warn() also writes to the result file -> the
    //   orchestrator can surface it as a gap. console.warn gets swallowed.
    warn(
      STEP,
      `合规项未落：${bad.map((c) => c.name).join('、')} —— **发布前请人工补**` +
        `（漏 AI 声明会被平台拦/降权）。`
    );
  }
  if (topicRes.notInLib.length) {
    console.log(
      `  ⚠ 跳过 ${topicRes.notInLib.length} 个话题（抖音话题库里没有，未写进正文）: ${topicRes.notInLib.join('/')}`
    );
  }
  if (topicRes.notLanded.length) {
    console.log(
      `  ⚠ 另有 ${topicRes.notLanded.length} 个话题库里有点但没落成 chip: ${topicRes.notLanded.join('/')}`
    );
  }
  if (topicRes.overLimit.length) {
    console.log(
      `  ⚠ 另有 ${topicRes.overLimit.length} 个话题未填（已达抖音上限 ${TOPIC_MAX} 个）: ${topicRes.overLimit.join('/')}`
    );
  }
  console.log(`  ✓ 话题 chip: ${topicRes.chips} 个落地`);
  console.log('════════════════════════════════════════');

  // ── 9.5 统一提交闸门（WP0：移除定时直点分支，全部提交走 commitPublish）──────
  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: driverRisks,
    expectedFields: ['title', 'body_file', 'images', 'tags', 'collection', 'music', 'ai_generated', 'same_publish', 'visibility', 'allow_download', 'location', 'schedule_at', 'cover'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      if (finalTitle) fieldsReport.applied('title', job?.field_sources?.title || 'args', finalTitle, finalTitle);
      else fieldsReport.skippedUnset('title', 'unset');
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', descBody.length, descBody.length);
      if (imagesIncomplete) fieldsReport.failed('images', 'job', count, finalAdded, 'images_incomplete');
      else fieldsReport.applied('images', 'job', count, finalAdded);
      const tagsSource = hasExplicitTags ? job?.field_sources?.tags || 'job' : 'unset';
      recordTopicReadback(fieldsReport, tagsSource, topicTags, topicRes);
      if (musicName) {
        if (musicOk) fieldsReport.applied('music', job?.field_sources?.music || (job?.fields?.music !== undefined ? 'job' : 'config'), musicName, musicAppliedName);
        else fieldsReport.failed('music', job?.field_sources?.music || (job?.fields?.music !== undefined ? 'job' : 'config'), musicName, musicState.text, 'music_not_verified');
      } else if (job?.provided_fields?.includes('music')) {
        fieldsReport.failed('music', job?.field_sources?.music || 'job', job?.fields?.music, '', 'empty_music_not_applied');
      } else fieldsReport.skippedUnset('music', 'unset');
      if (album) {
        if (albumSet) fieldsReport.applied('collection', job?.field_sources?.collection || 'job', album, albumGot);
        else fieldsReport.failed('collection', job?.field_sources?.collection || 'job', album, albumGot, 'album_not_verified');
      } else fieldsReport.skippedUnset('collection', 'unset');
      if (wantAiDeclare) {
        const aiOk = declTxt === '内容由AI生成' || declTxt === '含AI生成内容';
        if (aiOk) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', true, true, declTxt);
        else fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'job', true, 'declaration_not_confirmed');
      } else if (args.aiGenerated === false || job?.fields?.ai_generated === false) {
        fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', false, false);
      } else fieldsReport.skippedUnset('ai_generated', 'unset');
      if (isScheduleReadonlyVerify) {
        if (scheduleVerifyRes?.ok) {
          fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', String(rawScheduleSpec), 'verified_readonly', scheduleVerifyRes.defaultAt);
        } else {
          fieldsReport.unverified('schedule_at', job?.field_sources?.schedule_at || 'args', String(rawScheduleSpec), scheduleVerifyRes?.reason || 'verify_failed');
        }
      } else if (scheduleRequested) {
        if (scheduleFillRes?.ok) {
          fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', scheduleFillRes.target, scheduleFillRes.value);
        } else {
          fieldsReport.failed('schedule_at', job?.field_sources?.schedule_at || 'args', scheduleFillRes?.target || scheduleSpec, scheduleFillRes?.value || null, scheduleFillRes?.code || 'schedule_fill_failed');
        }
      } else {
        fieldsReport.skippedUnset('schedule_at', 'unset');
      }
      if (wantImageCover !== null) {
        if (coverEditRes?.ok) {
          fieldsReport.applied('cover', job?.field_sources?.cover || 'args', String(wantImageCover), coverEditRes.status || 'applied', { mode: coverEditRes.mode, gridAfter: coverEditRes.gridAfter });
        } else if (coverEditRes?.status === 'failed') {
          fieldsReport.failed('cover', job?.field_sources?.cover || 'args', String(wantImageCover), 'failed', coverEditRes.reason);
        } else {
          fieldsReport.unverified('cover', job?.field_sources?.cover || 'args', String(wantImageCover), coverEditRes?.reason || 'cover_edit_unverified');
        }
      } else {
        fieldsReport.skippedUnset('cover', 'unset');
      }
    },
  });

  if (scheduleRequested && !(scheduleFillRes && scheduleFillRes.ok)) {
    // 排期失败 → publish-commit 的 scheduleFailed 闸门：禁止降级为立即发布，交还人工处理
    await commitPublish(page, {
      platform: 'douyin',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: descText,
      scheduleAt: scheduleSpec || scheduleAt?.target,
      scheduleFailed: true,
      probe: Boolean(args.publishProbe || args['publish-probe']),
      report: finish.report(),
      finish: finish.fromCommit,
      markSideEffect,
      log,
      warn,
    });
  } else if (scheduleRequested) {
    // 定时稿已填入 → 交人工点最后的「定时发布」（红线：绝不自动点定时发布的最终提交）
    finish('ready', { handoff: true, scheduleSet: true }, true);
    if (handoff) {
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「定时发布」。');
    }
  } else if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'douyin',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: descText,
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
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。');
    }
  }
  // **不调用 task.finish()** —— finish 会关掉页面，用户就点不到了。
}, { step: STEP });
