// platforms/zhihu.mjs — 知乎「想法」图文发布（ego lite 版）
//
// 用途：把一批已生成好的图片 + 正文填进知乎创作中心的「想法」编辑器，
//   **停在「发布」按钮前**，由用户人工点。
//
// 运行（必须经 ego-run.ps1）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/zhihu.mjs `
//         -ScriptArgs @{ media='C:/abs/media'; bodyFile='C:/abs/body.md'; count=6;
//                        title='标题'; source='aesthetic'; contentKey='2026-xx-xxx' }
//
// 参数：
//   media      图集目录，按 img-01.png 起连续命名
//   bodyFile   正文纯文本文件
//   title      标题（填「标题」字段，正文首行不重复）
//   count      实际张数（默认 6）
//   force      跳过「交割护栏」
//   manualImages 跳过自动配图（人工在编辑器里补）
//   source / contentKey / delivery  —— 防重复闸门用，必填
//
// 契约：只做填单，绝不点击「发布」。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 坑位（从 publish-kit 实测移植，本移植保持一致）────────────────────────
//   ① /creator/pin 是 404，想法无独立路由，只能在创作中心首页就地发。
//   ② 图片 input 是 visibility:hidden（offsetParent === null），不能靠可见性筛。
//   ③ 正文编辑器是 Draft.js .public-DraftEditor-content（contenteditable），
//      必须键盘输入触发 Draft 内部状态；直接设 innerHTML 不落 React state。
//   ④ 遗留知乎标签页可能带旧草稿 → 交割护栏：全量 contenteditable >10 字即视为已交割。
//   ⑤ .public-DraftEditor-content 常驻 DOM 但未激活时 getBoundingClientRect() = 0×0，
//      不先点「分享此刻的想法…」进编辑态，click 会超时 invisible。
//   ⑥ 编辑态下真正的发布按钮文案是「发布」，「发想法」是未激活态那个 0 宽的占位按钮。
//      **别按「发想法」找。**
//   ⑦ **知乎想法的图不在 Draft.js 编辑器容器里**。上传成功后图落在编辑器**上方**的
//      独立图集区：div.DraggableTags > .DraggableTags-tag > img。
//      判据必须数**图集区**里的 <img> 并按 src 去重：
//        ✗ 数 .public-DraftEditor-content 内的 <img> → 恒 0（误报「未落稿」）
//        ✗ 数全页缩略图 → 恒 ≥count（侧栏推荐位造假阳性）
//   ⑧ 判据还要**逐张对上源图**：读 PNG 头拿每张源图的宽高，图集里必须能一一匹配
//      （宽高全等优先，退而求其次宽高比一致），否则「平台默认活动推广图顶替了我的图」
//      这类假阳性照样漏过。
//   ⑨ 想法 V2 表单有 TitleArea > textarea[name="title"]（maxLength=-1、非必填）。
//      标题应填这个字段，正文首行不要重复标题。
//   ⑩ 正文必须用 keyboard.insertText 插入，**不能**用 keyboard.type 逐字打：
//      每敲一个「#」都会弹出知乎话题联想面板，平台会把我们打的词顶替成热榜话题
//      （实测「#英伟达 」→「#书单推荐」，DOM 里还落成 <a class="zed-topic">），
//      正文被静默污染。insertText 不派发按键，联想面板不触发。
//   ⑪ ⚠️ **补传走 Modal 内的「本地图片上传」**：批量只进去一部分时，再点一次该入口
//      逐张补；每补一张必须看到 Modal 底部「已上传 N 张图片」的 N 真的 +1，
//      计数不涨就停手报错 —— 宁可不插，也不把残缺图集插进正文。
//
//   ⑫ ⚠️ **点「发想法」按钮后编辑器偶尔不展开** ——
//      表现：填单在「编辑器展开（宽度 > 0）」这步等满超时报
//      「条件等待超时（10000ms）。最后一次状态：null」，整条填单在**激活编辑器**
//      这里就断了（正文一个字没写、图一张没传）。
//      **别再花时间查登录态** —— 2026-10-23 那次登录态是正常的（check-login 判 logged-in），
//      纯粹是这一下点击没生效。
//      ⚠️ **2026-10-23 16.9s、2026-10-24 16.2s 两次实测复现** —— 这是**长期老问题**，
//      不是今天的回归；两次都表现为「首轮挂 → 人工重跑才过」。
//      → **2026-10-24 起改成脚本内自己重试**（见下方第 3 步）：
//        重新定位入口 → 再点 → 再等，最多 3 次、每次换一种入口、单次只等 6s。
//        知乎不再需要人工重跑，**首轮就不会因为这一步挂掉**。
//      兜底（脚本内重试 3 次仍不展开）：**只重跑知乎一个平台**，复用台账里同一个 spaceId：
//        node 06_tools/publish-all.mjs --delivery <投递单id> --platforms zhihu
//      ⚠️ 重跑**只带知乎一个平台** —— 别跑整条流水线，公众号的 6 张是永久素材，
//      重复上传会占素材库配额，要手动去后台删。
//
//   ⑬ ⚠️ **2026-10-24 实测：失败的空间会变成「用户持有」，重跑要先 claim** ——
//      表现：第一次填单失败后，台账里记的 spaceId 再 `takeOverTaskSpace()` 会报
//      「This task space is no longer assigned to the agent … hard stop」，
//      **不是**普通失败（exit code 1，脚本一行日志都没有）。
//      处置：ego 明确要求**用户开口之后**才能接管，用的是 claim 而不是 takeOver：
//        const task = await claimTaskSpace(<spaceId>)
//      claim 完 `takeOverTaskSpace(同一个 id)` 就能通。
//      ⚠️ 但**claim 之后空间里的 p1 可能是死页**（见坑位⑭）—— 直接重跑仍会失败。
//
//   ⑭ ⚠️ **2026-10-24 实测：死页关不掉 → 换空间名重跑** ——
//      表现：某个 tab 卡死后，`page.close()` 报「did not close within 2000ms」、
//      `page.reload()` 报 15s 超时、`page.goto()` 报 45s 超时、`page.evaluate()` 也超时
//      —— 但**同一空间里的其它 tab 全是好的**（evaluate 0.0s 返回）。
//      `task.cdp('Target.closeTarget')` 报成功但 tab 列表不变，`task.finish()` 也失败。
//      处置：**别在死空间里耗**，换一个新空间名重跑（脚本支持 `--space` 覆盖）：
//        pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/zhihu.mjs \
//          -ScriptArgs '{...其它参数..., "space":"op-zhihu-<投递单id>-r2"}'
//      实测换名后一次过（19.6s，6 图齐，正文回读一致，已停在「发布」前）。
//      ⚠️ 台账里要把 `space`/`space_id` 一起改掉（用 ledger-set.mjs），
//      否则 list-spaces 还会指向那个废空间。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.$('sel')                  → page.click('loc=css:sel') / page.fill(...)
//   el.inputValue()             → page.evaluate(() => el.value)
//   p.waitForEvent('filechooser')→ page.waitForFileChooser()
//   p.keyboard.insertText(t)    → page.keyboard.insertText(t)   ✅ 一致
//   p.screenshot({fullPage})     → page.screenshot({path})
//   ctx.pages()                 → task.tabs()

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, shot, openSpaceAuto, getPage, closeStalePages, fillGuard, materialGuard, abs, slash, toPlainContent, spaceNameFor, pickFileWithRetry, result, runDriver, markSideEffect, createSlotFinisher, sleep } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { clickVerified } from '../lib/click.mjs';
import { verifySchedule, fillZhihuSchedule } from '../lib/form-controls.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { parseScheduleAt, shanghaiParts } from '../core/lib/schedule-window.mjs';

const STEP = 'zhihu';

// 读源图宽高（支持 PNG / JPEG / WebP，不引第三方依赖）：源图尺寸是「图到底落没落对」的关键判据（坑位⑧）
function readImageSize(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const stat = fs.fstatSync(fd);
    const len = Math.min(stat.size, 65536);
    if (len < 12) return null;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    // PNG
    if (buf.readUInt32BE(0) === 0x89504e47 && len >= 24) {
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      return w > 0 && h > 0 ? { w, h, ratio: w / h } : null;
    }
    // JPEG (SOI = FF D8)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2;
      while (off + 4 < len) {
        if (buf[off] !== 0xff) break;
        const marker = buf[off + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          off += 2;
          continue;
        }
        const segLen = buf.readUInt16BE(off + 2);
        if (segLen < 2) break;
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          if (off + 9 <= len) {
            const h = buf.readUInt16BE(off + 5);
            const w = buf.readUInt16BE(off + 7);
            return w > 0 && h > 0 ? { w, h, ratio: w / h } : null;
          }
          break;
        }
        off += 2 + segLen;
      }
    }
    // WebP (RIFF....WEBP)
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' && len >= 30) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return w > 0 && h > 0 ? { w, h, ratio: w / h } : null;
      }
      if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const w = buf.readUInt16LE(26) & 0x3fff;
        const h = buf.readUInt16LE(28) & 0x3fff;
        return w > 0 && h > 0 ? { w, h, ratio: w / h } : null;
      }
      if (chunk === 'VP8L' && buf[20] === 0x2f) {
        const b = buf.readUInt32LE(21);
        const w = (b & 0x3fff) + 1;
        const h = ((b >> 14) & 0x3fff) + 1;
        return w > 0 && h > 0 ? { w, h, ratio: w / h } : null;
      }
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// 把图集里的图与源图一一对上：优先「宽高完全相同」，其次「宽高比一致」
function matchStripToSources(items, srcDims) {
  const used = new Set();
  let exact = 0;
  let ratio = 0;
  const dims = srcDims.filter(Boolean);
  for (const d of dims) {
    let hit = -1;
    for (let i = 0; i < items.length; i++) {
      if (used.has(i)) continue;
      const it = items[i];
      if (it && it.w === d.w && it.h === d.h) {
        hit = i;
        break;
      }
    }
    if (hit >= 0) {
      used.add(hit);
      exact++;
      continue;
    }
    for (let i = 0; i < items.length; i++) {
      if (used.has(i)) continue;
      const it = items[i];
      if (!it || !it.w || !it.h) continue;
      if (Math.abs(it.w / it.h - d.ratio) / d.ratio < 0.01) {
        hit = i;
        break;
      }
    }
    if (hit >= 0) {
      used.add(hit);
      ratio++;
    }
  }
  return { exact, ratio, matched: exact + ratio, missing: dims.length - exact - ratio };
}

// ⚠ 导入即跑是平台脚本的惯例；测试先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
//   （本文件还导出图片上传完成判据 decideUploadAction / isStalled，见文件末尾）
(globalThis.__OP_NO_AUTORUN
  ? null
  : runDriver(async () => {
  assertAutoAllowed('zhihu');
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
    if (args.commentPolicy === undefined && job.fields?.comment_policy !== undefined) args.commentPolicy = job.fields.comment_policy;
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
    if (args.circle === undefined && job.fields?.circle !== undefined) args.circle = job.fields.circle;
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (args.autoPublish === undefined && args['auto-publish'] === undefined) {
      args.autoPublish = job.allowed_endpoint === 'auto_publish';
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  // ── 防重复发布闸门（开浏览器之前）──────────────────────────────────
  const source = requireArg(args, 'source', '源 id（sources.yaml，如 aesthetic）');
  const contentKey = args.contentKey || args['content-key'];
  if (!contentKey) throw new Error('[args] 缺少必填参数 contentKey');
  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'zhihu',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const mediaDir = abs(requireArg(args, 'media', '图集目录'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '正文文件'));
  const title = args.title ? String(args.title).trim() : '';
  const count = parseInt(args.count || '6', 10);
  const force = Boolean(args.force);
  const manualImages = Boolean(args.manualImages || args['manual-images']);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);

  if (!fs.existsSync(bodyFile)) throw new Error(`正文文件不存在: ${bodyFile}`);
  if (!fs.existsSync(mediaDir)) throw new Error(`图集目录不存在: ${mediaDir}`);

  const bodyRaw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(title + bodyRaw, { step: STEP });

  // 想法编辑器是**纯文本**配文（不是富文本正文）→ 去掉 markdown 标题井号。
  // 另外：标题单独落在「标题」字段，正文首行若与标题相同则去掉，避免重复两遍。
  let body = args['raw-content'] ? bodyRaw : toPlainContent(bodyRaw);
  if (title) {
    const lines = body.split(/\r?\n/);
    if (lines[0] && lines[0].trim() === title.trim()) {
      body = lines.slice(1).join('\n').trim();
      log(STEP, '正文首行与标题相同，已去掉（标题单独落「标题」字段）');
    }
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
        `  若上游用的是 card_00-cover.png 这类命名，先跑 ingest-delivery 归一化。`
    );
  }
  // 源图宽高：后面「图落对了没」的判据要用（坑位⑧）
  const srcDims = imgs.map((f) => readImageSize(f));
  const noDim = srcDims.filter((d) => !d).length;
  if (noDim) log(STEP, `${noDim}/${count} 张源图读不到尺寸，判据退化为张数匹配`);
  log(STEP, `物料就绪：${count} 张图 + 正文 ${body.length} 字` + (title ? ` + 标题「${title}」` : ''));

  // ── 2. 空间与页面 ─────────────────────────────────────────────────────
  // 每个平台一个独立 Space —— 这样多个平台可以并行停在「发布」前，
  // 用户可以在 A 平台待点的状态下切去处理 B 平台。
  // ⚠️ 2026-10-22 补：**一期一个空间**（op-zhihu-<投递单id>）。
  //   固定名会在第二天撞「handOff 之后不可接管」的硬停止（详见 runtime.mjs 的 spaceNameFor）。
  let spaceName =
    args.space || spaceNameFor(cfg.spacePrefix(), 'zhihu', args.contentKey || args.delivery);
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // 坑位④：遗留知乎**想法页**可能带旧草稿 → 交割护栏 + 关旧页
  //   只管非 upload-video 的知乎页（=想法页），upload-video 页原样保留
  //   （否则会把已填好的视频表单一起关掉）
  //
  //   ⚠️ 2026-10-20 实测修正：**「是不是已交割」由台账说了算，不是 DOM**。
  //      页面上有文字有两种情况：
  //        · 台账 status = filled   → 那是人正要点的交割稿，**绝不能碰** → 硬拦
  //        · 台账 status = pending  → 上次脚本失败留下的残留，重载即可 → 警告后放行
  //      只看 DOM 会把「上轮崩了留下的脏表单」也当交割稿，白白卡住流程。
  const tabs = await task.tabs();
  const keepVideo = tabs.filter((t) => t.url && /zhihu\.com\/upload-video/.test(t.url));
  if (keepVideo.length) log(STEP, `检测到 ${keepVideo.length} 个知乎视频投稿页（已填表单），原样保留不碰`);
  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'zhihu', source);
  if (pending) {
    throw new Error(
      `[交割护栏] 这条内容在知乎**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。请先确认平台上那条要不要发；确需重发请显式传 allowRepeat=true。`
    );
  }
  await fillGuardOnPinTabs(task, force);

  const page = await getPage(task, 'p1');
  await page.goto('https://www.zhihu.com/creator', { timeout: 45000 });
  // ⚡ 条件等待：等「发想法」按钮出现就继续（比盲等 6~10 秒快得多）
  await waitFor(
    async () => {
      const ok = await page.evaluate(() =>
        [...document.querySelectorAll('button')].some(
          (b) => (b.textContent || '').trim() === '发想法' && b.getBoundingClientRect().width > 0
        )
      );
      return ok ? true : null;
    },
    { timeout: 25000, interval: 500, step: STEP }
  );

  const url = await page.url();
  if (/signin|login/i.test(url)) {
    throw new Error(`知乎未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }
  // 登录态判定：页面上「发想法」按钮在不在（未登录无此按钮）
  const loggedIn = await page.evaluate(() =>
    [...document.querySelectorAll('button')].some(
      (b) => (b.textContent || '').trim() === '发想法' && b.getBoundingClientRect().width > 0
    )
  );
  if (!loggedIn) throw new Error(`知乎未登录或未加载完成（无「发想法」按钮）: ${await page.url()}`);
  log(STEP, `知乎创作中心已开：${await page.url()} ✓ 登录态正常`);

  // ── 3. 激活想法编辑器（坑位⑤ + 坑位⑫）───────────────────────────────
  // ⚠️ 2026-10-20 实测修正：publish-kit 那套「点 placeholder 文字元素」的路子
  //    在**当前的知乎页面上已经失效** —— 「分享此刻的想法...同步到圈子发想法」
  //    只是一段 placeholder 文本，匹配到的是外层容器 DIV，点它不激活编辑器
  //    （编辑器保持 0×0）。**可靠入口是正文区那个文案恰为「发想法」的按钮**
  //    （BUTTON，75×32）。下面按「按钮 → placeholder 文字」顺序试。
  //
  // ⚠️ 坑位⑫（2026-10-23 16.9s / 2026-10-24 16.2s 两次实测复现）：
  //    点「发想法」**偶尔不生效** —— 编辑器保持 0×0 → 条件等待超时 →
  //    整条填单在激活这一步就断了（正文一个字没写、图一张没传）。
  //    旧处置是「人工重跑整轮」，等于**首轮必挂**（10-23 首轮也是 3/4）。
  //    → 现在改成**脚本内自己重试**：重新定位入口 → 再点 → 再等，
  //      每次重试**换一种入口**（发想法按钮 → placeholder 文字 → 再回按钮），
  //      单次只等 6s（不把 10s×N 全耗在同一种点上）。
  //    这样知乎不再需要人工重跑，**首轮就不会挂**。
  const ACTIVATION_ATTEMPTS = 3;
  let activation = null; // { how, w } —— 成功后才填
  for (let attempt = 1; attempt <= ACTIVATION_ATTEMPTS; attempt++) {
    // 第 2 次优先走 placeholder 文字，其余走「发想法」按钮
    const prefer = attempt === 2 ? 'placeholder' : 'button';
    const activated = await page.evaluate((preferMode) => {
      // 已展开就别再点（点「发想法」会把已开的编辑器收起来）
      const ed0 = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
      if (ed0 && ed0.getBoundingClientRect().width > 0) return { alreadyOpen: true };
      // 文案恰为「发想法」的按钮（可靠入口）
      let btn = null;
      for (const el of document.querySelectorAll('button')) {
        if ((el.textContent || '').trim() === '发想法' && el.getBoundingClientRect().width > 0) {
          btn = el;
          break;
        }
      }
      // placeholder 文字元素（老版页面）
      let ph = null;
      for (const el of document.querySelectorAll('div,span,button,a')) {
        const t = (el.textContent || '').trim();
        if (t === '分享此刻的想法...' || t === '分享此刻的想法…' || (t.length > 4 && t.length < 20 && /分享此刻的想法/.test(t))) {
          const r = el.getBoundingClientRect();
          if (r.width > 20 && r.height > 5) {
            ph = el;
            break;
          }
        }
      }
      const pick = preferMode === 'placeholder' ? ph || btn : btn || ph;
      if (!pick) return null;
      const r = pick.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        tag: pick.tagName,
        how: pick === btn ? '发想法按钮' : 'placeholder文字',
      };
    }, prefer);

    if (activated && activated.alreadyOpen) {
      log(STEP, '想法编辑器已处于编辑态');
      activation = { how: '已展开' };
      break;
    }
    if (!activated) {
      warn(STEP, `第 ${attempt} 次没找到「发想法」入口 → 换一种入口再试`);
    } else {
      log(STEP, `激活编辑器（第 ${attempt}/${ACTIVATION_ATTEMPTS} 次，${activated.how}）: ${JSON.stringify(activated)}`);
      await page.mouse.click(activated.x, activated.y, { label: '激活想法编辑器' });
      // ⚡ 条件等待：编辑器展开（宽度 > 0）就继续（单次 6s，失败就换入口）
      try {
        const w = await waitFor(
          async () => {
            const ww = await page.evaluate(() => {
              const ed = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
              return ed ? Math.round(ed.getBoundingClientRect().width) : 0;
            });
            return ww > 0 ? ww : null;
          },
          { timeout: 6000, interval: 300, step: STEP }
        );
        activation = { how: activated.how, w };
        break;
      } catch (e) {
        warn(STEP, `第 ${attempt} 次点击没展开编辑器（${e.message}）→ 换一种入口再试`);
      }
    }
    // 重试前给页面一点时间（知乎编辑器展开是异步的），顺便等页面重排
    await humanDelay(800, 1600, STEP);
  }

  if (!activation) {
    throw new Error(
      `未找到「发想法」入口，编辑器无法激活（页面改版？）` +
        `（已尝试 ${ACTIVATION_ATTEMPTS} 次：发想法按钮 / placeholder 文字）`
    );
  }

  const edOpen = await page.evaluate(() => {
    const ed = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
    const r = ed ? ed.getBoundingClientRect() : { width: 0, height: 0 };
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
  log(STEP, `编辑器尺寸: ${JSON.stringify(edOpen)}`);
  if (edOpen.w === 0) {
    throw new Error(
      `想法编辑器激活后仍为 0 宽，未能进入编辑态。\n` +
        `  已尝试 ${ACTIVATION_ATTEMPTS} 次「发想法」按钮与 placeholder 文字两种入口。\n` +
        `  请人工在 ego lite 窗口里点一下「发想法」看能否展开，再决定要不要改选择器。`
    );
  }

  // ── 4. 标题落「标题」字段（坑位⑨）──────────────────────────────────
  let text = body;
  if (title) {
    const hasTitleField = await page.evaluate(
      () => !!document.querySelector('textarea[name="title"], textarea[placeholder="标题"]')
    );
    if (hasTitleField) {
      const sel = 'loc=css:textarea[name="title"], textarea[placeholder="标题"]';
      await page.fill(sel, title);
      await humanDelay(500, 1000, STEP);
      const v = await page.evaluate(() => {
        const t = document.querySelector('textarea[name="title"], textarea[placeholder="标题"]');
        return t ? t.value : '';
      });
      log(STEP, `标题字段已填: ${JSON.stringify(v)}${v === title ? ' ✓' : ' ✗ 回读不一致'}`);
      if (v !== title) throw new Error(`标题字段回读不一致，疑似 React 未接收（填的是 "${v}"）`);
    } else {
      text = `${title}\n${body}`;
      warn(STEP, '未找到「标题」输入框，标题退回并入正文首行');
    }
  }

  // 图集区读数（坑位⑦：严禁把未关闭的上传图片 Modal 里的预览缩略图算进图集）
  // R17B-D6：专属图集容器 .DraggableTags 内按源图最小宽度放宽阈值（避免合法小图如 16×16 被当头像滤掉）；
  // 回退到 .WriteArea 时仍保持 >=200 护栏防头像/图标混入。
  const minSrcWidth = srcDims.filter(Boolean).reduce((m, d) => Math.min(m, d.w || 200), 200);
  const readStrip = () =>
    page.evaluate((minW) => {
      const strip = document.querySelector('.DraggableTags');
      const scope = strip || document.querySelector('.WriteArea');
      if (!scope) return { hasStrip: false, total: 0, items: [] };
      const floor = strip ? Math.max(1, Math.min(200, minW)) : 200;
      const seen = new Map();
      for (const im of scope.querySelectorAll('img')) {
        if (im.closest('.Modal, .Modal-wrapper, .Modal-inner, [role="dialog"]')) continue;
        const src = im.currentSrc || im.src || '';
        if (!src || !im.naturalWidth || im.naturalWidth < floor) continue; // 头像/图标不算
        const key = src.split('?')[0];
        if (!seen.has(key)) {
          seen.set(key, {
            w: im.naturalWidth,
            h: im.naturalHeight,
            box: Math.round(im.getBoundingClientRect().width),
          });
        }
      }
      return { hasStrip: !!strip, total: seen.size, items: [...seen.values()] };
    }, minSrcWidth);

  // ── 5. 传图（三层 UI，坑位②）──────────────────────────────────────
  const findPicBtn = () =>
    page.evaluate(() => {
      const ed = document.querySelector('.public-DraftEditor-content');
      if (!ed) return null;
      const edBox = ed.getBoundingClientRect();
      const cands = [...document.querySelectorAll('button')]
        .map((el) => ({ el, r: el.getBoundingClientRect() }))
        .filter(
          ({ r }) =>
            r.width >= 15 &&
            r.width <= 30 &&
            r.height >= 15 &&
            r.height <= 30 &&
            r.x > edBox.x - 60 &&
            r.x < edBox.x + edBox.width &&
            r.y > edBox.y - 5 &&
            r.y < edBox.y + 180
        );
      if (!cands.length) return null;
      cands.sort((a, b) => a.r.x - b.r.x);
      // 工具栏顺序 # / 表情 / 图片 / 视频 / 图表 —— 图片是第 3 个
      const r = cands[Math.min(2, cands.length - 1)].r;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, n: cands.length };
    });

  if (!manualImages) {
    // L1 图片工具栏按钮（icon BUTTON，无文本）
    const picBtn = await findPicBtn();
    if (!picBtn) throw new Error('未找到图片工具栏按钮（icon 定位失败，页面改版？）');
    log(STEP, `L1 图片工具栏按钮: ${JSON.stringify(picBtn)}`);
    await page.mouse.click(picBtn.x, picBtn.y, { label: '打开图片工具' });

    // ⚡ 条件等待：Popover「上传图片」出现就继续
    const upPos = await waitFor(
      async () =>
        page
          .evaluate(() => {
            const el = [...document.querySelectorAll('button,div[role=button],a,span,li')].find(
              (x) => (x.textContent || '').trim() === '上传图片' && x.getBoundingClientRect().width > 10
            );
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })
          .catch(() => null),
      { timeout: 10000, interval: 250, step: STEP }
    );
    if (!upPos) throw new Error('L1 已点开但未找到 Popover「上传图片」（页面改版？）');
    log(STEP, `L2 Popover「上传图片」: ${JSON.stringify(upPos)}`);
    await page.mouse.click(upPos.x, upPos.y, { label: '打开上传图片面板' });

    // ⚡ 条件等待：Modal 内「本地图片上传」出现就继续
    const localPos = await waitFor(
      async () =>
        page
          .evaluate(() => {
            const el = [...document.querySelectorAll('button,div[role=button],a,span,li,div')].find(
              (x) => (x.textContent || '').trim() === '本地图片上传' && x.getBoundingClientRect().width > 10
            );
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })
          .catch(() => null),
      { timeout: 10000, interval: 250, step: STEP }
    );
    if (!localPos) throw new Error('L2 已点开但未找到 Modal「本地图片上传」（页面改版？）');
    log(STEP, `L3「本地图片上传」: ${JSON.stringify(localPos)}`);

    // ⚠️ 2026-10-22 改造：用 pickFileWithRetry（最多 3 次，每次**重新定位**）。
    //   content 工作区实测：坐标与成功那轮完全一致，filechooser 就是不弹 → 整条线中止。
    const chooser = await pickFileWithRetry(
      page,
      async () =>
        page
          .evaluate(() => {
            const el = [...document.querySelectorAll('button,div[role=button],a,span,li,div')].find(
              (x) => (x.textContent || '').trim() === '本地图片上传' && x.getBoundingClientRect().width > 10
            );
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })
          .catch(() => null),
      { attempts: 3, timeout: 15000, step: STEP }
    );
    await chooser.setFiles(imgs.map(slash));
    log(STEP, `已通过 filechooser 提交 ${count} 张图，等待上传进 Modal…`);

    // 等图片**进 Modal**（正面证据 = Modal 内 blob 预览 ≥count×2）
    // 1) 等 Modal 出现 + 预览 blob 就位（每张渲染两层 → blob = count×2）
    // ⚠️ 这一步只判「**预览渲染齐了没**」，**不判「传完几张」** ——
    //    「传完几张」只认文字计数（见下方 waitUploaded / 本文件末尾的 decideUploadAction）。
    //    2026-11-28 那版把 blob 当成了传完判据（blob 够就直接插入、不等计数）→
    //    9 次实测里从无一次成功，产出 4/6、5/6 残缺图集（2026-12-04 定案）。
    const modalOk = await waitFor(
      async () => {
        const st = await page
          .evaluate(() => {
            const modal = document.querySelector('.Modal');
            if (!modal) return { modal: false, blobs: 0 };
            const blobs = [...modal.querySelectorAll('img')].filter((x) =>
              (x.currentSrc || x.src || '').startsWith('blob:')
            ).length;
            const hasInsert = [...modal.querySelectorAll('button')].some(
              (b) => (b.textContent || '').trim() === '插入图片' && b.getBoundingClientRect().width > 0
            );
            return { modal: true, blobs, hasInsert };
          })
          .catch(() => null);
        if (!st) return null;
        log(STEP, `Modal 预览 blob=${st.blobs} 插入按钮=${st.hasInsert}`);
        return st.blobs >= count * 2 && st.hasInsert ? st : null;
      },
      { timeout: 90000, interval: 600, step: STEP }
    );
    log(STEP, '图片已上传进 Modal ✓');

    // ⚠️ 2026-10-20 实测修正：**不要逐张点选预览图**。
    //   publish-kit 那套「逐张点选再插入」在**当前的知乎 UI 上是多余的，而且反而会掉图**：
    //   本地图片上传后的预览**已经全部自动选中**（Modal 底部写着「已上传 6 张图片」，
    //   计数是 6/18），再逐张点一遍等于把自动选中态 toggle 掉 —— 实测只落了 5/6 张。
    //   实测：不点选，直接点「插入图片」→ 6 张全部落进图集区（1440×1920 = 3:4 ✓）。
    //   （「公共图片库」tab 是另一条路，可能仍需点选；本脚本只走「本地图片上传」。）

    // 等图片**真正上传完**再插。
    // ⚠️ 2026-10-20 实测：blob 预览一出现就点「插入图片」会**掉图**（实测 4/6、5/6 都出现过）。
    //   原因：blob 预览是**本地**的（每张渲染两层 → blob=12），此时**图片可能还没传完 CDN**。
    //   真正的完成标志是 Modal 底部的「已上传 N 张图片」和计数「N/M」都对上 count。
    //   实测：等这个条件满足后再点「插入图片」→ 6/6 全落。
    const modalState = () =>
      page
        .evaluate(() => {
          const modal = document.querySelector('.Modal');
          if (!modal) return { open: false, uploaded: 0, counter: 0, blobs: 0 };
          const txt = modal.innerText || '';
          const up = txt.match(/已上传\s*(\d+)\s*张图片/);
          const cnt = txt.match(/(\d+)\s*\/\s*(\d+)/);
          const blobs = [...modal.querySelectorAll('img')].filter((x) =>
            (x.currentSrc || x.src || '').startsWith('blob:')
          ).length;
          return {
            open: true,
            uploaded: up ? parseInt(up[1], 10) : 0,
            counter: cnt ? parseInt(cnt[1], 10) : 0,
            blobs,
          };
        })
        .catch(() => null);

    /**
     * 等 Modal 里的图真正上传完。
     * ⚠️ 2026-12-04：判据本体在本文件末尾的 decideUploadAction（可离线单测）。
     *    **只有文字计数算准**（已上传 N 张 + 计数 N/M 都对上 count）；
     *    blob 层数恒等于「选中张数×2」，**不代表传完几张**（实测计数才 1 时 blob 已是 12）。
     *    → 计数不到齐 = 有图没传完 → 交给调用方走「重新上传」，**绝不插残缺图集**。
     * @returns {{state:Object, action:'ready'|'retry'|'abort', reason:string}}
     */
    const waitUploaded = async (timeout) => {
      let last = null;
      const history = [];
      try {
        const r = await waitFor(
          async () => {
            const s = await modalState();
            if (!s || !s.open) return null;
            last = s;
            history.push(s.uploaded);
            log(STEP, `Modal 状态 已上传=${s.uploaded} 计数=${s.counter} blob层=${s.blobs}`);
            const verdict = decideUploadAction(s, count);
            if (verdict.action === 'ready' || verdict.action === 'abort') {
              return { state: s, action: verdict.action, reason: verdict.reason };
            }
            if (isStalled(history, 24)) {
              return {
                state: s,
                action: 'retry',
                reason: `${verdict.reason}（连续 24 次停在 ${s.uploaded}/${count}，判定卡住 → 提前重传）`,
              };
            }
            return null;
          },
          { timeout, interval: 600, step: STEP }
        );
        return r;
      } catch (e) {
        // 超时 = 计数没到齐 = 有图没传完（**不是**「blob 够就算齐」）
        const s = last || { open: true, uploaded: 0, counter: 0, blobs: 0 };
        const verdict = decideUploadAction(s, count);
        return { state: s, action: 'retry', reason: `${verdict.reason}（等待 ${timeout}ms 内未达标）` };
      }
    };

    /**
     * 计数没到齐时的**干净重传**：关掉 Modal，从头再走一遍「上传图片 → 本地图片上传 →
     * 一次性提交全部 count 张」。
     *
     * ⚠️ 2026-12-04：**为什么不用「逐张补传」**（旧实现，2026-11-25 用过）：
     *    Modal 的「本地图片上传」是 multi-select input。逐张 setFiles 会
     *    **整体替换**文件列表 → 正在排队没传完的那张被挤掉 →
     *    计数从 5 涨到 6，但图集里仍是 5 张不同图（实测 2026-11-25 a1）。
     *    → 计数 +1 **不等于**多了一张不同的图。
     *    干净重传 = 重新提交**全部** count 张，队列从零开始，不会有重复图。
     *
     * @returns {{state:Object, action:'ready'|'retry'|'abort', reason:string}}
     */
    const reuploadAll = async () => {
      log(STEP, '计数没到齐 → 关闭 Modal，干净重传全部图片（不用逐张补传）');
      // 关 Modal：点右上角关闭按钮；找不到就按 Esc
      const closed = await page
        .evaluate(() => {
          const modal = document.querySelector('.Modal');
          if (!modal) return 'no-modal';
          const btn = [...modal.querySelectorAll('button,div[role=button],svg')].find((b) => {
            const t = (b.getAttribute('aria-label') || b.textContent || '').trim();
            return /关闭|close/i.test(t) || /close/i.test(b.className || '');
          });
          if (!btn) return 'no-close-btn';
          const r = btn.getBoundingClientRect();
          if (!r || r.width <= 0 || r.height <= 0) return 'close-btn-invisible';
          btn.click();
          return 'clicked';
        })
        .catch(() => 'eval-failed');
      if (closed !== 'clicked') {
        log(STEP, `关 Modal 按钮不可用（${closed}）→ 按 Esc 兜底`);
        await page.keyboard.press('Escape').catch(() => {});
      }
      await humanDelay(1200, 2000, STEP);
      // 等 Modal 真的关掉（关不掉就不能重传，避免叠两个 Modal）
      const gone = await waitFor(
        async () => (await modalState().catch(() => null))?.open === false,
        { timeout: 8000, interval: 500, step: STEP }
      ).catch(() => null);
      if (!gone) {
        throw new Error('关不掉上传 Modal，无法干净重传。已停手，请人工核对页面。');
      }

      // 从头再走一遍：L1 图片工具栏 → L2 Popover「上传图片」→ L3 Modal「本地图片上传」
      const picBtn2 = await findPicBtn();
      if (!picBtn2) throw new Error('重传：未找到 L1 图片工具栏按钮（页面改版？）');
      log(STEP, `重传：点击 L1 图片工具栏按钮: ${JSON.stringify(picBtn2)}`);
      await page.mouse.click(picBtn2.x, picBtn2.y, { label: '打开图片工具(重传)' });

      const upPos = await waitFor(
        async () =>
          page
            .evaluate(() => {
              const el = [...document.querySelectorAll('button,div[role=button],a,span,li')].find(
                (x) => (x.textContent || '').trim() === '上传图片' && x.getBoundingClientRect().width > 10
              );
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })
            .catch(() => null),
        { timeout: 10000, interval: 250, step: STEP }
      );
      if (!upPos) throw new Error('重传：未找到「上传图片」入口（页面改版？）');
      await page.mouse.click(upPos.x, upPos.y, { label: '打开上传图片面板(重传)' });
      const localPos = await waitFor(
        async () =>
          page
            .evaluate(() => {
              const el = [...document.querySelectorAll('button,div[role=button],a,span,li,div')].find(
                (x) => (x.textContent || '').trim() === '本地图片上传' && x.getBoundingClientRect().width > 10
              );
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })
            .catch(() => null),
        { timeout: 10000, interval: 250, step: STEP }
      );
      if (!localPos) throw new Error('重传：未找到「本地图片上传」入口（页面改版？）');
      const chooser = await pickFileWithRetry(
        page,
        async () =>
          page
            .evaluate(() => {
              const el = [...document.querySelectorAll('button,div[role=button],a,span,li,div')].find(
                (x) => (x.textContent || '').trim() === '本地图片上传' && x.getBoundingClientRect().width > 10
              );
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })
            .catch(() => null),
        { attempts: 3, timeout: 15000, step: STEP }
      );
      await chooser.setFiles(imgs.map(slash));
      log(STEP, `已重新提交全部 ${count} 张图，等待重新上传…`);
      return await waitUploaded(45000);
    };

    // ── 上传完成判据（2026-12-04 重写，判据本体见本文件末尾的 decideUploadAction）──
    // ⚠️ **blob 层数不是「传完几张」的判据**：它是 Modal 内 blob 预览的层数，
    //    恒等于「选中张数 × 2」，在 filechooser 提交完几秒内就跳到 count×2。
    //    实测：计数才 1 时 blob 已是 12（2026-11-30 成功轮日志）。
    //    2026-11-28 那版「blob 够 count×2 就判定都在、不补传、直接插入」→
    //    **9 次实测里从无一次成功**，反倒产出 4/6、5/6 的残缺图集。
    //    唯一真信号 = Modal 底部「已上传 N 张图片」/「N/M」的**文字计数**。
    let gate = await waitUploaded(45000);
    if (gate.action === 'abort') {
      // Modal 里图片数超出目标 → 会插出重复图 → 停手报错，绝不插
      throw new Error(`${gate.reason}。已停手，请人工核对页面。`);
    }
    for (let retryRound = 1; retryRound <= 2 && gate.action !== 'ready'; retryRound++) {
      // 计数没到齐 = 确有图没传完 → 干净重传（重新提交全部图，不逐张补传）
      log(STEP, `${gate.reason} → 干净重传（第 ${retryRound}/2 次）`);
      await humanDelay(1200, 1800, STEP);
      gate = await reuploadAll();
      if (gate.action === 'abort') {
        throw new Error(`${gate.reason}。已停手，请人工核对页面。`);
      }
    }
    if (gate.action !== 'ready') {
      // 重传后仍不齐 → 绝不插残缺图集 → 停手报错（宁可失败也不发缺图的）
      throw new Error(
        `重传后计数仍未到齐（${gate.reason}）。` +
          `已停手，**不插入残缺图集**（宁可不发，也不发缺图的）。请人工核对页面。`
      );
    }
    const st = gate.state;
    log(STEP, `图片已上传完（已上传=${st.uploaded} 张），可以插入 ✓`);

    // 点「插入图片」→ 图落进**图集区**（不是编辑器容器，见坑位⑦）
    // ⚠️ 7–8 张图换行到第 2 行会把「插入图片」顶出窄视口底部 → 先 scrollIntoView + 核验弹窗关闭 + DOM click 兜底
    const modalStillOpen = () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('.Modal, .Modal-inner')].some((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 80 && /插入图片|上传图片/.test(m.textContent || '');
          })
        )
        .catch(() => false);
    const locateInsertBtn = () =>
      page.evaluate(() => {
        const el = [...document.querySelectorAll('.Modal button, .Modal-inner button')].find(
          (b) => (b.textContent || '').trim() === '插入图片' && b.getBoundingClientRect().width > 0
        );
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        const inView = r.top >= 0 && r.bottom <= window.innerHeight && r.left >= 0 && r.right <= window.innerWidth;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, inView, disabled: Boolean(el.disabled) };
      });
    const insPos = await locateInsertBtn();
    if (!insPos) throw new Error('未找到「插入图片」按钮');
    log(STEP, `点「插入图片」: ${JSON.stringify(insPos)}`);
    if (insPos.inView) {
      await page.mouse.click(insPos.x, insPos.y, { label: '插入图片' });
    } else {
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('.Modal button, .Modal-inner button')].find(
          (b) => (b.textContent || '').trim() === '插入图片' && b.getBoundingClientRect().width > 0
        );
        if (el) el.click();
      });
    }
    await humanDelay(1800, 2800, STEP);
    if (await modalStillOpen()) {
      warn(STEP, '点「插入图片」后上传弹窗仍未关闭 → 用 DOM click 兜底重试');
      await page.evaluate(() => {
        const el = [...document.querySelectorAll('.Modal button, .Modal-inner button')].find(
          (b) => (b.textContent || '').trim() === '插入图片' && b.getBoundingClientRect().width > 0
        );
        if (el) {
          el.scrollIntoView({ block: 'center', inline: 'center' });
          el.click();
        }
      });
      await humanDelay(2000, 3200, STEP);
    }

    // 等图片真正落进**图集区**，并逐张对上源图（坑位⑦⑧）
    //   注：知乎会把图重编码成 1440×1920（源图是 1080×1440），所以
    //   **「宽高全等」永远是 0，只有「比例一致」能匹配上** —— 判据按比例走。
    const strip = await waitFor(
      async () => {
        const st = await readStrip().catch(() => null);
        if (!st) return null;
        const m = matchStripToSources(st.items, srcDims);
        log(
          STEP,
          `图集=${st.total} 张，与源图匹配=${m.matched}/${count}（宽高全等 ${m.exact} / 仅比例一致 ${m.ratio}）`
        );
        return m.missing === 0 && st.total >= count && (srcDims.some(Boolean) ? m.matched >= srcDims.filter(Boolean).length : true) ? { st, m } : null;
      },
      { timeout: 60000, interval: 600, step: STEP }
    );
    log(
      STEP,
      `图片已上稿 ✓（图集区 ${strip.st.total} 张，与 ${count} 张源图匹配：宽高全等 ${strip.m.exact} / 仅比例一致 ${strip.m.ratio}）`
    );
    await shot(page, `zhihu-${Date.now()}-images`);
    // 图已经进了编辑器：从这一刻起页面是有内容的
    markSideEffect('draft');
  } else {
    warn(STEP, '--manual-images：已跳过自动配图，图集区为空；配图需人工补齐后再点发布');
  }

  // ── 6. 填正文（Draft.js contenteditable）─────────────────────────────
  // ⚠️ 坑位⑩：**必须用 insertText，不能用 keyboard.type**。
  //   逐字 type 时每敲一个「#」都会弹出话题联想面板，平台会把我们打的词顶替成
  //   热榜话题（实测「#英伟达 」→「#书单推荐」，DOM 里落成 <a class="zed-topic">），
  //   正文被静默污染。insertText 一次性插入、不派发按键，联想面板不触发。
  const edPos = await page.evaluate(() => {
    const e = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
    if (!e) return null;
    e.scrollIntoView({ block: 'center' });
    const r = e.getBoundingClientRect();
    return {
      x: r.x + Math.min(r.width / 2, 200),
      y: r.y + r.height / 2 + 10,
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  });
  if (!edPos) throw new Error('未找到想法编辑器（.public-DraftEditor-content）');
  log(STEP, `编辑器坐标: ${JSON.stringify(edPos)}`);
  if (edPos.w > 0) await page.mouse.click(edPos.x, edPos.y, { label: '聚焦正文编辑器' });
  await humanDelay(500, 1000, STEP);

  await page.keyboard.insertText(text);
  await humanDelay(1500, 2500, STEP);

  const state = await page.evaluate(() => {
    const e = document.querySelector('.public-DraftEditor-content, [contenteditable="true"]');
    const full = e ? (e.innerText || '').replace(/​/g, '') : '';
    return { len: full.trim().length, head: full.slice(0, 40), full, tail: full.slice(-120) };
  });
  log(STEP, `正文已填 ${state.len} 字（首行: ${state.head.replace(/\n/g, ' ')}）`);
  log(STEP, `正文尾部: ${JSON.stringify(state.tail)}`);

  // 回读校验：去掉全部空白后，我们给的正文必须原样出现在编辑器里。
  // 少了 = 被平台改写（联想面板顶替 / 截断），必须在这里就炸掉，不能带着脏稿交割。
  const norm = (s) => (s || '').replace(/​/g, '').replace(/\s+/g, '');
  if (!norm(state.full).includes(norm(text))) {
    throw new Error(
      '正文回读不一致：编辑器内容与我们给的正文不匹配（可能被平台改写或截断）。\n' +
        `  期望尾部: ${JSON.stringify(norm(text).slice(-80))}\n` +
        `  实际尾部: ${JSON.stringify(norm(state.full).slice(-80))}`
    );
  }
  log(STEP, '正文回读校验 ✓（与给定正文一致，未被平台改写）');

  // ── 收起话题联想浮层（2026-11-16 实测，坑位⑬）───────────────────────
  //   正文最后一行是话题标签（…#科技热点）→ 平台在光标处弹出「话题建议」浮层
  //   → 浮层**正好盖住右下角的「发布」按钮**（截图实证）
  //   → 闸门③ elementFromPoint 命中的是浮层里的「#科技热点」而不是发布键
  //   → 判「坐标上不是发布键」→ **整轮填单白做**（11-16 连续两次实测复现）。
  //   → 填完正文先把浮层关掉：点标题栏把焦点移走（光标离开正文 → 浮层收起）。
  //   ⚠ 关不掉也不在这里炸：闸门③会拦住（宁可漏发，不可误点）。
  //   ⚠ 2026-12-23：落点校验 —— 这一下必须落在标题框自己身上。点歪了（浮层盖住了标题栏）
  //   就会往正文里插一个话题，而正文回读校验在这之前已经做完了。校验不过就不点，走下面的 Esc。
  try {
    const moved = await clickVerified(page, {
      locate: () =>
        page.evaluate(() => {
          const el = document.querySelector('textarea[name="title"]');
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (!r || r.width <= 0 || r.height <= 0) return null;
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      want: { attr: { name: 'title' } },
      label: '点标题栏（移开焦点，收起话题浮层）',
      log: (_tag, msg) => log(STEP, msg),
    });
    if (moved.ok) await humanDelay(400, 800, STEP);
    else if (moved.found) log(STEP, `标题栏没点上（${moved.why}）→ 不点，直接按 Esc 收浮层`);
    const stillOpen = await page.evaluate(() => {
      // 话题建议浮层：一列「#话题」条目（右侧带「讨论」计数）
      for (const n of document.querySelectorAll('div,ul,section')) {
        const t = (n.innerText || '').trim();
        if (!t || t.length > 400) continue;
        if (t.charAt(0) === '#' && t.indexOf('讨论') >= 0) {
          const r = n.getBoundingClientRect();
          if (r.height > 40 && r.width > 40) return t.slice(0, 30).replace(/\n/g, ' ');
        }
      }
      return '';
    });
    if (stillOpen) {
      log(STEP, `话题联想浮层仍在（${stillOpen}…）→ 按 Esc 再试一次`);
      await page.keyboard.press('Escape');
      await humanDelay(400, 800, STEP);
    } else {
      log(STEP, '话题联想浮层已收起 ✓（不收的话「发布」按钮被盖住 → 点不出去）');
    }
  } catch {
    /* 收浮层失败不该拖垮填单：闸门③会拦住 */
  }

  // 收尾复核：填完正文后图集区仍在位
  let imagesMismatch = null;
  if (!manualImages) {
    const s2 = await readStrip().catch(() => null);
    if (s2) {
      const m2 = matchStripToSources(s2.items, srcDims);
      log(STEP, `收尾复核：图集 ${s2.total} 张，与源图匹配 ${m2.matched}/${count}（宽高全等 ${m2.exact}）`);
      // 图集区对不上源图：记进核验清单（images 给了没填全）→ 页面照样交人，由人补图或点发布
      if (m2.missing !== 0) {
        imagesMismatch = m2.matched;
        warn(STEP, `填完正文后图集区对不上源图了（匹配 ${m2.matched}/${count}，可能正文输入清掉了图），请人工确认。`);
      }
    }
  }
  // ── 6.5 Wave 4A 扩展控件（R17-B：严格 skip-unset，未填零点击）──────
  await applyZhihuPinSettings(page, { args, job, fieldsReport, step: STEP });

  await shot(page, `zhihu-${Date.now()}-body`);

  // ── 7. 契约：停「发布」前（坑位⑥）──────────────────────────────────
  const pub = await page.evaluate(() => {
    const el = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '发布' && b.getBoundingClientRect().width > 0
    );
    return el ? { w: Math.round(el.getBoundingClientRect().width) } : null;
  });
  const shotPath = await shot(page, `zhihu-${Date.now()}-ready`);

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
      slot: args.slot || 'zhihu',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  空间    : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log(`  「发布」按钮: ${pub ? `存在（未点击，w=${pub.w}）` : '未找到'}`);
  console.log('════════════════════════════════════════');

  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['title', 'body_file', 'images', 'comment_policy', 'schedule_at', 'circle'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      if (title) fieldsReport.applied('title', job?.field_sources?.title || 'args', title, title);
      else fieldsReport.skippedUnset('title', job?.field_sources?.title || 'unset');
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', body.length, body.length);
      if (imagesMismatch !== null) fieldsReport.failed('images', 'job', count, imagesMismatch, 'images_mismatch_after_body');
      else fieldsReport.applied('images', 'job', count, count);
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'zhihu',
      step: STEP,
      task,
      spaceId: task.spaceId,
      spaceName,
      bodyText: text,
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
}, { step: STEP }));


// ── 交割护栏：只针对想法页，不碰 upload-video 页 ───────────────────────
// ⚠️ 这里是**警告级**：硬拦由台账（handoffPending）负责。
//    页面上有文字但台账说 pending = 上次失败留下的残留，重载即清。
async function fillGuardOnPinTabs(task, force) {
  if (force) {
    warn('guard', '已用 --force 跳过交割护栏');
    return;
  }
  for (const t of await task.tabs()) {
    if (!t.url || !/zhihu\.com/.test(t.url) || /upload-video/.test(t.url)) continue;
    const filled = await t.page
      .evaluate(() =>
        [...document.querySelectorAll('textarea, [contenteditable="true"]')]
          .map((e) => ((e.value || e.textContent || '')).trim())
          .filter((s) => s.length > 10)
          .map((s) => s.slice(0, 30))
      )
      .catch(() => []);
    if (filled.length) {
      warn(
        'guard',
        `知乎想法页有残留文字 ${JSON.stringify(filled)}（台账未记交割 → 判为上次失败的残留，`
          + '重新加载后会被清掉）。若这其实是人正要点的稿，请先在台账把 status 改成 filled。'
      );
    }
  }
}

/**
 * 知乎「想法」图片上传**完成判据**（纯函数，可离线单测；原 lib/zhihu-upload-gate.mjs，2026-12-23 并入）
 *
 * ⚠️ 2026-12-04 定案（9 次历史实测交叉验证，见 05_ops/CHANGELOG.md）：
 *   Modal 里有两个数，**只有文字计数是真信号**：
 *     · 文字计数 = Modal 底部「已上传 N 张图片」/「N/M」→ 真正传完 CDN 的张数 ✅
 *     · blob 层数 = Modal 内 `img[src^=blob:]` 的数量 → **恒等于「选中张数 × 2」**，
 *       在 filechooser 提交完 3 秒内就跳到 count×2，与传完几张**完全无关** ❌
 *
 *   历史实测（计数 / blob / 图集结果）：
 *     11-25 a1  卡5 blob12 → 逐张补传 → 计数到6 → 图集 5/6 ❌（补传把排队那张挤掉了）
 *     11-25 a2  5→6      → 图集 6/6 ✅
 *     11-26     0→3→6    → 图集 6/6 ✅
 *     11-28 a1  5→6      → 图集 6/6 ✅
 *     11-28 a2  卡5 blob12 → blob兜底 → 图集 5/6 ❌
 *     11-29     2→3→6    → 图集 6/6 ✅
 *     11-30     1→5→6    → 图集 6/6 ✅
 *     12-04 a1  卡4 blob12 → blob兜底 → 图集 4/6 ❌
 *     12-04 a2  卡5 blob12 → blob兜底 → 图集 5/6 ❌
 *   → **每次成功，计数都先到 6；每次失败，计数都没到 6。** blob 兜底分支从无一次成功。
 *
 * 判据（唯一）：
 *   1. 计数 uploaded >= count 且 counter >= count → 全部传完 → 可以插入。
 *   2. 计数没到齐 → **需要干净重传**（重新提交全部图，不是逐张补传：
 *      Modal 的「本地图片上传」是 multi-select input，逐张 setFiles 会
 *      **整体替换**文件列表 → 排队中那张被挤掉 → 计数 +1 但图集仍少一张，
 *      2026-11-25 a1 实测：补传后计数 6/6，图集只有 5 张不同图）。
 *   3. blob 层数**只用于确认 Modal 已渲染出预览**（count×2 = 预览齐了），
 *      **绝不**用作「传完几张」的判据；
 *      若 blob > count×2（平台把新图**追加**而非替换）→ 判重复上传，必须中止。
 *
 * 纯函数设计：输入状态 → 输出动作决定 → 可离线断言，不碰真实平台。
 */

/**
 * @typedef {Object} UploadState
 * @property {boolean} open      Modal 是否开着
 * @property {number}  uploaded  「已上传 N 张图片」的 N
 * @property {number}  counter  「N/M」的 N
 * @property {number}  blobs    Modal 内 blob 预览层数
 */

/**
 * 判定一次状态该做什么。
 * @param {UploadState} st
 * @param {number} count 目标张数
 * @returns {{action:'wait'|'ready'|'retry'|'abort', reason:string, done:number}}
 */
export function decideUploadAction(st, count) {
  if (!st || !st.open) {
    return { action: 'wait', reason: 'Modal 未打开', done: 0 };
  }
  const uploaded = Number(st.uploaded) || 0;
  const counter = Number(st.counter) || 0;
  const blobs = Number(st.blobs) || 0;

  // 0) 预览层数超了 → 平台把新图**追加**而非替换 → 会插出重复图，必须中止
  if (blobs > count * 2) {
    return {
      action: 'abort',
      reason: `Modal 预览层数 ${blobs} > ${count * 2}（疑似重复上传，会插出重复图）→ 中止`,
      done: uploaded,
    };
  }

  // 1) 计数到齐 → 全部传完，可以插入
  if (uploaded >= count && counter >= count) {
    return {
      action: 'ready',
      reason: `计数 ${uploaded}/${counter} 已达目标 ${count}`,
      done: count,
    };
  }

  // 2) 计数没到齐 → 需要干净重传（blob 不作判据）
  const previewReady = blobs >= count * 2;
  return {
    action: 'retry',
    reason:
      `计数 ${uploaded}/${counter} 未达 ${count}` +
      (previewReady
        ? `（blob 预览已齐 ${blobs} 层，但 blob 不代表传完）`
        : `（blob 预览 ${blobs} 层，还没齐 ${count * 2}）`),
    done: uploaded,
  };
}

/**
 * 判定「计数是否卡住」（连续 stallPolls 次没涨）。
 * @param {number[]} history 历次观测到的计数（按时间升序）
 * @param {number} stallPolls
 */
export function isStalled(history, stallPolls = 6) {
  if (history.length < stallPolls) return false;
  const tail = history.slice(-stallPolls);
  return tail.every((v) => v === tail[0]);
}

// ── Wave 4A: zhihu.pin R17-B 精确选择器扩展控件（严格 skip-unset）────────

export const ZHIHU_PIN_COMMENT_POLICIES = {
  all: '任何人都可以评论',
  filtered: '仅显示我筛选后的评论',
  followers_3d: '关注我3天及以上的人能评论',
  following: '我关注的人能评论',
  none: '不允许评论',
};

async function openZhihuPinSettingsPopover(page, step = STEP) {
  const locateTrig = () =>
    page
      .evaluate(() => {
        const btns = [...document.querySelectorAll('button[aria-label="发布设置"]')].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const btn = btns[0];
        if (!btn) return null;
        btn.scrollIntoView && btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);

  return clickVerified(page, {
    locate: locateTrig,
    want: { attr: { 'aria-label': '发布设置' } },
    center: true,
    settleMs: 150,
    label: '打开想法发布设置',
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const btn = [...document.querySelectorAll('button[aria-label="发布设置"]')].find(
            (b) => b.getBoundingClientRect().width > 0
          );
          if (btn) btn.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
}

export async function setZhihuPinCommentPolicy(page, policyKey, { step = STEP, timeoutMs = 3000 } = {}) {
  const key = String(policyKey || '').trim().toLowerCase();
  const label = ZHIHU_PIN_COMMENT_POLICIES[key];
  if (!label) return { ok: false, status: 'unverified', reason: `unknown_comment_policy:${key}` };

  const opened = await openZhihuPinSettingsPopover(page, step);
  if (!opened.ok) return { ok: false, status: 'unverified', reason: `settings_popover_not_opened:${opened.why || 'unknown'}` };

  const rowLoc = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const popover = document.querySelector('div.css-1cfayde');
          const scope = popover && popover.getBoundingClientRect().width > 0 ? popover : document;
          const row = [...scope.querySelectorAll('button.Button.css-1qzaon3, div.css-1cfayde button')]
            .find((b) => {
              const r = b.getBoundingClientRect();
              return r.width > 0 && r.height > 0 && /评论权限/.test(b.textContent || '');
            });
          if (!row) return null;
          row.scrollIntoView && row.scrollIntoView({ block: 'center' });
          const r = row.getBoundingClientRect();
          const valEl = row.querySelector('.css-1gtde9q');
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, current: String(valEl?.textContent || '').trim() };
        })
        .catch(() => null),
    { timeout: timeoutMs, interval: 150, step }
  ).catch(() => null);
  if (!rowLoc) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return {
      ok: false,
      status: 'unverified',
      reason: 'comment_policy_row_not_found',
      diag: { actual: null, optionClicked: false, menuVisible: false, optionsFound: 0 },
    };
  }

  const compact = (s) => String(s || '').replace(/\s+/g, '');
  if (compact(rowLoc.current) === compact(label)) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: true, status: 'already_matched', label, actual: rowLoc.current };
  }

  const expandCk = await clickVerified(page, {
    locate: async () => rowLoc,
    want: { texts: ['评论权限'], contains: true },
    center: true,
    settleMs: 120,
    label: '展开想法评论权限',
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const row = [...document.querySelectorAll('button.Button.css-1qzaon3, div.css-1cfayde button')]
            .find((b) => /评论权限/.test(b.textContent || ''));
          if (row) row.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
  if (!expandCk.ok) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return {
      ok: false,
      status: 'unverified',
      reason: `comment_policy_expand_failed:${expandCk.why || 'unknown'}`,
      diag: { actual: rowLoc.current || null, optionClicked: false, menuVisible: false, optionsFound: 0 },
    };
  }

  // R19-A1：等 5 个可见选项挂载后再定位目标（兼容精简 mock：超时前若已有目标项也兜底放行）
  let optLoc = null;
  let optionsCount = 0;
  const optDeadline = Date.now() + timeoutMs;
  while (Date.now() < optDeadline) {
    const snap = await page
      .evaluate((want) => {
        const opts = [...document.querySelectorAll('button.Button.css-1w0tj8x')].filter((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        const hit = opts.find((b) => String(b.textContent || '').replace(/\s+/g, '').includes(want));
        if (!hit) return { count: opts.length, hit: null };
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { count: opts.length, hit: { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } };
      }, compact(label))
      .catch(() => ({ count: 0, hit: null }));
    optionsCount = snap.count || 0;
    if (snap.hit) {
      optLoc = snap.hit;
      if (snap.count >= 5 || Date.now() + 300 >= optDeadline) break;
    }
    await sleep(150);
  }
  if (!optLoc) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return {
      ok: false,
      status: 'unverified',
      reason: `comment_option_not_found:${label}`,
      diag: { actual: rowLoc.current || null, optionClicked: false, menuVisible: optionsCount > 0, optionsFound: optionsCount },
    };
  }

  const pickCk = await clickVerified(page, {
    locate: async () => optLoc,
    want: { texts: [label], contains: true },
    center: true,
    settleMs: 120,
    label: `选择评论权限:${label}`,
    fallback: {
      dom: () =>
        page.evaluate((want) => {
          const hit = [...document.querySelectorAll('button.Button.css-1w0tj8x')].find((b) =>
            String(b.textContent || '').replace(/\s+/g, '').includes(want)
          );
          if (hit) hit.click();
        }, compact(label)),
    },
    log: (_t, m) => log(step, m),
  });
  if (!pickCk.ok) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    const diag = { actual: null, optionClicked: false, menuVisible: optionsCount > 0, optionsFound: optionsCount };
    return { ok: false, status: 'unverified', reason: `comment_option_click_failed:${pickCk.why || 'unknown'}`, diag };
  }

  // R18-D1 / R19-A1：弹层可能自动关闭 → 回读必须脱离弹层轮询到 timeoutMs（≤3000ms）；
  // 若弹层关闭导致 .css-1gtde9q 不在 DOM 中，重开一次「发布设置」核验持久化值；
  // 选中标记兼容 SVGAnimatedString（getAttribute/className.baseVal），summary 文本为兜底。
  const readCommentState = () =>
    page
      .evaluate((want) => {
        const svgCls = (s) => {
          const attr = typeof s.getAttribute === 'function' ? s.getAttribute('class') : null;
          if (typeof attr === 'string' && attr) return attr;
          if (typeof s.className === 'string') return s.className;
          if (s.className && typeof s.className.baseVal === 'string') return s.className.baseVal;
          return '';
        };
        const options = [...document.querySelectorAll('button.Button.css-1w0tj8x')].filter(
          (b) => b.getBoundingClientRect().width > 0 && b.getBoundingClientRect().height > 0
        );
        const opt = options.find((b) => String(b.textContent || '').replace(/\s+/g, '').includes(want));
        const hasCheck = Boolean(opt) && [...opt.querySelectorAll('svg')].some((s) => /ZDI--Check24/i.test(svgCls(s)));
        const summaryEl = document.querySelector('button.Button.css-1qzaon3 .css-1gtde9q, .css-1gtde9q');
        const summary = String(summaryEl?.textContent || '').trim();
        const summaryMatch = summary.replace(/\s+/g, '') === want;
        const menuVisible = options.length > 0;
        const diag = { actual: summary || null, optionClicked: true, menuVisible, optionsFound: options.length };
        if (hasCheck || summaryMatch) return { ok: true, hasCheck, summary, diag };
        return { ok: false, diag };
      }, compact(label))
      .catch(() => null);

  const deadline = Date.now() + timeoutMs;
  let verified = null;
  let reopened = false;
  let diag = { actual: null, optionClicked: true, menuVisible: false, optionsFound: 0 };
  const startedAt = Date.now();
  while (Date.now() < deadline) {
    const probe = await readCommentState();
    if (probe) {
      diag = probe.diag || diag;
      if (probe.ok) {
        verified = probe;
        break;
      }
      if (!reopened && !diag.menuVisible && !diag.actual && Date.now() - startedAt >= 450) {
        reopened = true;
        const re = await openZhihuPinSettingsPopover(page, step).catch(() => ({ ok: false }));
        if (re?.ok) {
          await sleep(250);
          const probe2 = await readCommentState();
          if (probe2) {
            diag = { ...(probe2.diag || diag), reopened: true };
            if (probe2.ok) {
              verified = probe2;
              break;
            }
          }
        }
      }
    }
    await sleep(150);
  }

  await page.keyboard?.press?.('Escape').catch(() => {});
  if (!verified?.ok) {
    return {
      ok: false,
      status: 'unverified',
      reason: 'comment_policy_readback_mismatch',
      label,
      diag,
    };
  }
  log(step, `想法评论权限：${label}（check=${verified.hasCheck} summary="${verified.summary}"）✓`);
  return { ok: true, status: 'applied', label, actual: verified.summary || label, hasCheck: verified.hasCheck, diag };
}

export async function setZhihuPinCircle(page, circleName, { step = STEP, timeoutMs = 3000 } = {}) {
  const want = String(circleName || '').trim();
  if (!want) return { ok: false, status: 'unverified', reason: 'circle_empty' };

  const compact = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const locateTrig = () =>
    page
      .evaluate(() => {
        const hit = [...document.querySelectorAll('div.css-uvu9rq')].find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && /同步到圈子/.test(el.textContent || '');
        });
        if (!hit) return null;
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);

  const openCk = await clickVerified(page, {
    locate: locateTrig,
    want: { texts: ['同步到圈子'], contains: true },
    center: true,
    settleMs: 120,
    label: '打开同步到圈子',
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const el = [...document.querySelectorAll('div.css-uvu9rq')].find((x) => x.getBoundingClientRect().width > 0);
          if (el) el.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
  if (!openCk.ok) return { ok: false, status: 'unverified', reason: `circle_trigger_not_found:${openCk.why || 'unknown'}` };

  const boxReady = await waitFor(
    async () => page.evaluate(() => Boolean(document.querySelector('div.RingSetting-submenuBox'))).catch(() => false),
    { timeout: timeoutMs, interval: 150, step }
  ).catch(() => false);
  if (!boxReady) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, status: 'unverified', reason: 'circle_popover_not_opened' };
  }

  const findCircleChoice = () =>
    page
      .evaluate((target) => {
        const box = document.querySelector('div.RingSetting-submenuBox');
        if (!box) return null;
        const items = [...box.querySelectorAll('div.css-1uoyhde')];
        const hit = items.find((item) => {
          const nm = item.querySelector('.css-2zu1e2');
          return nm && String(nm.textContent || '').replace(/\s+/g, '').toLowerCase() === target;
        });
        if (!hit) return null;
        const choose = hit.querySelector('div.css-185m2h5') || hit;
        choose.scrollIntoView && choose.scrollIntoView({ block: 'center' });
        const r = choose.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, name: String(hit.querySelector('.css-2zu1e2')?.textContent || '').trim() };
      }, compact(want))
      .catch(() => null);

  let choice = await findCircleChoice();
  if (!choice) {
    // Search via input.Input[placeholder="查找更多圈子"]
    const searched = await page
      .evaluate((q) => {
        const inp = document.querySelector('div.RingSetting-submenuBox input.Input[placeholder="查找更多圈子"]');
        if (!inp) return false;
        inp.focus && inp.focus();
        inp.value = q;
        inp.dispatchEvent && inp.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }, want)
      .catch(() => false);
    if (searched) {
      choice = await waitFor(findCircleChoice, { timeout: timeoutMs, interval: 200, step }).catch(() => null);
    }
  }

  if (!choice) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, status: 'unverified', reason: `circle_not_found:${want}` };
  }

  const pickCk = await clickVerified(page, {
    locate: async () => choice,
    want: { texts: ['选择'], contains: true },
    center: true,
    settleMs: 120,
    label: `选择圈子:${want}`,
    fallback: {
      dom: () =>
        page.evaluate((target) => {
          const box = document.querySelector('div.RingSetting-submenuBox');
          if (!box) return;
          const hit = [...box.querySelectorAll('div.css-1uoyhde')].find((item) => {
            const nm = item.querySelector('.css-2zu1e2');
            return nm && String(nm.textContent || '').replace(/\s+/g, '').toLowerCase() === target;
          });
          const choose = hit && (hit.querySelector('div.css-185m2h5') || hit);
          if (choose) choose.click();
        }, compact(want)),
    },
    log: (_t, m) => log(step, m),
  });
  if (!pickCk.ok) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, status: 'unverified', reason: `circle_select_failed:${pickCk.why || 'unknown'}` };
  }
  log(step, `同步到圈子：${choice.name || want} ✓`);
  return { ok: true, status: 'applied', circle: choice.name || want };
}

async function isZhihuPinScheduleToggleVisible(page) {
  return page
    .evaluate(() => {
      const el = document.querySelector('div.css-1er8cjk label.css-cebez9');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })
    .catch(() => false);
}

async function ensureZhihuPinScheduleToggleVisible(page, step = STEP, timeoutMs = 2500) {
  // 给 comment_policy 收尾的 Escape 留出 React 提交时间，避免误把已开弹层点关
  await sleep(250);
  if (await isZhihuPinScheduleToggleVisible(page)) return { ok: true };

  // 最多尝试 2 轮：优先检查弹层是否已开但被评论子菜单展开遮挡，再按需重开「发布设置」
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await page
      .evaluate(() => {
        const pop = document.querySelector('div.css-1cfayde');
        const popOpen = Boolean(pop && pop.getBoundingClientRect().width > 0);
        const optsOpen = [...document.querySelectorAll('button.Button.css-1w0tj8x')].some((b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        return { popOpen, optsOpen };
      })
      .catch(() => ({ popOpen: false, optsOpen: false }));

    if (state.popOpen && state.optsOpen) {
      await clickVerified(page, {
        locate: () =>
          page
            .evaluate(() => {
              const row = [...document.querySelectorAll('button.Button.css-1qzaon3')].find((b) => {
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && /评论权限/.test(b.textContent || '');
              });
              if (!row) return null;
              const r = row.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
            })
            .catch(() => null),
        want: { texts: ['评论权限'], contains: true },
        center: true,
        settleMs: 150,
        label: '收起评论权限子菜单',
        fallback: {
          dom: () =>
            page.evaluate(() => {
              const row = [...document.querySelectorAll('button.Button.css-1qzaon3')].find((b) => /评论权限/.test(b.textContent || ''));
              if (row) row.click();
            }),
        },
        log: (_t, m) => log(step, m),
      }).catch(() => {});
    } else if (!state.popOpen) {
      const opened = await openZhihuPinSettingsPopover(page, step);
      if (!opened?.ok && attempt === 1) {
        return { ok: false, reason: `settings_popover_not_opened:${opened?.why || 'unknown'}` };
      }
    }

    const deadline = Date.now() + Math.max(800, Math.floor(timeoutMs / 2));
    while (Date.now() < deadline) {
      if (await isZhihuPinScheduleToggleVisible(page)) return { ok: true };
      await sleep(150);
    }
  }
  return { ok: false, reason: 'schedule_toggle_not_found' };
}

export async function applyZhihuPinSettings(page, { args = {}, job = null, fieldsReport = null, step = STEP } = {}) {
  const wantPolicy = args.commentPolicy !== undefined ? String(args.commentPolicy).trim() : '';
  if (!wantPolicy) {
    if (fieldsReport) fieldsReport.skippedUnset('comment_policy', 'unset');
  } else {
    const r = await setZhihuPinCommentPolicy(page, wantPolicy, { step });
    if (r.ok) {
      if (fieldsReport) fieldsReport.applied('comment_policy', job?.field_sources?.comment_policy || 'args', wantPolicy, r.actual || r.label);
    } else {
      const diagStr = r.diag ? ` diag=${JSON.stringify(r.diag)}` : '';
      warn(step, `想法评论权限未确认（${r.reason}${diagStr}）`);
      if (fieldsReport) fieldsReport.unverified('comment_policy', job?.field_sources?.comment_policy || 'args', wantPolicy, `${r.reason}${diagStr}`);
    }
  }

  // v2.7.0：具体时刻字符串 → 真填写（弹窗设日期时间 → 弹窗「确认」只应用到表单 → 回读 → 留在定时态）；
  // true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（verified_readonly，不再算 applied）
  const rawSchedule = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
  const wantSchedule = rawSchedule === undefined || rawSchedule === null ? '' : String(rawSchedule).trim();
  const schedParsed = parseScheduleAt(rawSchedule);
  const schedSrc = job?.field_sources?.schedule_at || 'args';
  if (schedParsed.kind === 'unset' || (rawSchedule === undefined && !wantSchedule)) {
    if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');
  } else if (!schedParsed.ok) {
    warn(step, `想法定时发布格式非法（${schedParsed.code}）：不写定时`);
    if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, wantSchedule, 'failed', schedParsed.code);
  } else if (schedParsed.kind === 'verify') {
    const ready = await ensureZhihuPinScheduleToggleVisible(page, step);
    if (!ready.ok) {
      warn(step, `想法定时发布设置未打开（${ready.reason || 'unknown'}）`);
      if (fieldsReport) fieldsReport.unverified('schedule_at', schedSrc, wantSchedule, ready.reason || 'schedule_toggle_not_found');
    } else {
      const sr = await verifySchedule(page, {
        toggleSelector: 'div.css-1er8cjk label.css-cebez9',
        checkboxSelector: 'div.css-1er8cjk input[type="checkbox"].css-1i5t6yb',
        modalSelector: 'div.Modal-wrapper',
        modalHeading: '开启定时发布',
        cancelSelector: 'button.css-e7n7wj',
        cancelText: '取消',
        step,
      });
      await page.keyboard?.press?.('Escape').catch(() => {});
      if (sr.ok) {
        if (fieldsReport) fieldsReport.verifiedReadonly('schedule_at', schedSrc, wantSchedule, sr.pickers);
      } else {
        warn(step, `想法定时发布只读校验未完成（${sr.reason}）`);
        if (fieldsReport) fieldsReport.unverified('schedule_at', schedSrc, wantSchedule, sr.reason);
      }
    }
  } else {
    const ready = await ensureZhihuPinScheduleToggleVisible(page, step);
    if (!ready.ok) {
      warn(step, `想法定时发布设置未打开（${ready.reason || 'unknown'}）→ 定时未填写（绝不降级为立即发布）`);
      if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, wantSchedule, 'failed', ready.reason || 'schedule_toggle_not_found');
    } else {
      const fr = await fillZhihuSchedule(page, shanghaiParts(schedParsed.ms), {
        step,
        toggleSelector: 'div.css-1er8cjk label.css-cebez9',
        checkboxSelector: 'div.css-1er8cjk input[type="checkbox"].css-1i5t6yb',
        modalSelector: 'div.Modal-wrapper',
        modalHeading: '开启定时发布',
        cancelSelector: 'button.css-e7n7wj',
        confirmSelector: 'button.css-14y7lrs',
      });
      if (fr.ok) {
        log(step, `想法定时发布已填入并回读：${fr.readback}（停在表单，交人工点发布）`);
        if (fieldsReport) fieldsReport.applied('schedule_at', schedSrc, String(wantSchedule), fr.readback);
      } else {
        warn(step, `想法定时发布填写失败（${fr.reason}）→ 交人工，不降级为立即发布`);
        if (fieldsReport) fieldsReport.failed('schedule_at', schedSrc, String(wantSchedule), fr.reason || 'failed', fr.reason || 'schedule_fill_failed');
      }
    }
  }

  const wantCircle = args.circle !== undefined ? String(args.circle).trim() : '';
  if (!wantCircle) {
    if (fieldsReport) fieldsReport.skippedUnset('circle', 'unset');
  } else {
    const cr = await setZhihuPinCircle(page, wantCircle, { step });
    if (cr.ok) {
      if (fieldsReport) fieldsReport.applied('circle', job?.field_sources?.circle || 'args', wantCircle, cr.circle);
    } else {
      warn(step, `想法同步到圈子未确认（${cr.reason}）`);
      if (fieldsReport) fieldsReport.unverified('circle', job?.field_sources?.circle || 'args', wantCircle, cr.reason);
    }
  }
}
