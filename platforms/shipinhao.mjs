// platforms/shipinhao.mjs — 视频号（微信视频号助手）视频发布填单（ego lite 版）
//
// 用途：把已生成好的视频物料（mp4、短标题、描述 txt、3:4 封面）填进视频号助手后台的发表表单：
//   壳首页 → 点「发表视频」让 wujie 微应用挂载 → 上传视频 → 描述 → 短标题 → 自定义封面
//   → 合集 → 位置「不显示位置」→ 视频标注「含AI生成内容」
//   → 截图 → **停在「发表」按钮前**，由用户人工点。
//
// 运行（必须经 ego-run.ps1 —— ego 运行时不透传 argv，参数只能走注参通道）：
//   pwsh -File .agents/skills/ego-publish/tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/shipinhao.mjs `
//         -ScriptArgs @{ video='C:/abs/x.mp4'; bodyFile='C:/abs/body.txt'; title='短标题≤16字';
//                        cover='C:/abs/cover-3x4.png'; source='content';
//                        contentKey='2026-xx-xxx#video'; delivery='2026-xx-xxx#video' }
//
// 参数：
//   video      mp4 绝对路径（必填）
//   bodyFile   描述纯文本文件绝对路径（必填）
//   title      短标题（必填，**≤16 字** + 符号白名单，超了直接报错）
//   cover      3:4 竖版封面绝对路径（必填，「个人主页和分享卡片」）
//   album      合集名（留空 = 不选 + 告警）。命令行优先，其次 config platforms.shipinhao.album
//   location   'off' = 不显示位置。留空 = 取 config platforms.shipinhao.hide_location
//   spaceId    可选，数字。接管已有空间
//   allowRepeat 可选，布尔。force 可选，布尔（跳过 DOM 交割护栏）
//   noDeclare  可选，布尔（单次不勾视频标注）
//   handoff    可选，默认 true（填单后把浏览器交回用户）
//   source / contentKey / delivery —— 防重复闸门用，必填
//
// 契约：**只做填单，绝不点击「发表」。** 脚本终点是发布按钮**之前**。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// ── 平台硬约束 ──────────────────────────────────────────────────────────
//   ⚠️ **标题 ≤16 字是本项目全链路最紧的上限**，且输入框 maxLength=-1（前端不拦），
//      超限**发表时**才被平台拒（2026-10-02 实例：17 字「Anthropic冲刺2万亿IPO」）。
//      所以本脚本是**唯一会 throw 的上限**——写标题那一步就该出短变体，别等撞墙。
//   符号白名单（平台红字提示口径，2026-10-08 实测原文）：
//      「符号仅支持书名号、引号、冒号、加号、问号、百分号、摄氏度，逗号可用空格替代」
//      → 连字符「-」与井号「#」均不支持，「GPT-6」在短标题里必须写作「GPT6」。
//
// ── 坑位（从 publish-kit 实测移植，逐条）─────────────────────────────────
//   ① ⚠️ **wujie 微前端，DOM 渲染在 `wujie-app` 的 shadowRoot 里** ——
//      **`body` 恒空是正常架构，不是未挂载**。判断挂载成功的标志是
//      shadowRoot 内出现 `div.input-editor` 与 `input[type=file]`。
//      本脚本的所有查询都走**深度遍历（穿透所有开放 shadowRoot）**。
//   ② ⚠️ **入口必须走壳首页「发表视频」**——深链 `/platform/post/video` **不挂载**微应用，勿用。
//   ③ 登录判据只认 URL 含 `login`（壳首页恒存在，不能作判据）。
//      跳 login.html 时**抛错停下**，让用户自己在 ego lite 窗口里扫码登录后续跑
//      （本脚本**绝不自动登录 / 绝不碰验证码 / 绝不碰 2FA**）。
//   ④ 2026-09-29 加固发表页：`/platform/post/create` 改版后微应用挂载慢**且会重挂**，
//      固定等待后 setInputFiles 连续撞 detached —— 竞态类错误重试 3 轮。
//   ⑤ 描述含 `#` 会触发话题联想，平台可能把词顶替成热榜话题（知乎同类编辑器已实证）。
//      描述步改为「type → 回读比对 → 不一致就地清空重灌（insertText）→ 再回读」，
//      仍不一致则抛错，**任何情况下都不重传视频**。
//   ⑥ 封面：hover 封面区让「编辑」浮出，按 `.edit-btn` 的**实际坐标**点击
//      （locator.click 会被 img 拦截）；弹窗里图片 input → 提交 → 轮询等「确认」出现再点
//      （图片上传期间确认按钮**不渲染**，实测约 10s 才出现；固定短等待会误判弹窗已关，
//      导致后续合集/位置点击全落遮罩上）。
//   ⑦ 合集：优先点「推荐合集：<名> 添加」快捷按钮；快捷链接可能不带 add-btn 类
//      （当日实测只剩纯文本「添加」）→ 兜底按「叶子文本=添加 + 祖先链含 推荐合集+合集名」找；
//      仍失败降级走「添加到合集」下拉：`.post-album-display` → `.option-item`
//      （**文本用 startsWith** —— 平台给选项追加了内容计数，如「每日新闻共28个内容」）。
//   ⑧ 位置：「不显示位置」选项 `.option-item` 文本**精确**相等 + h<50
//      （地点项 62px 顺带排除）；点击后必须**回读验证**，不生效重开下拉再来。
//   ⑨ 视频标注：页面上有多个 `.select-display`（位置/链接/活动/视频标注），取第一个会点错行
//      → 优先按「选择视频标注」placeholder/文本精确定位，兜底取**最靠下**的 select-display。
//      选项类名是 `.mark-tag-option`，文本「含AI生成内容」。
//   ⑩ 选项可能在视口底部之外（表单长页）→ 点击前必须 scrollIntoView 再重新量坐标。
//   ⑪ 描述逐字输入时连续换行会渲染出空行 → 正文归一化成单换行。
//
// ── 与 Playwright 版的移植差异 ──────────────────────────────────────────
//   p.locator('text=发表视频').first().click() → 深度遍历找元素 → page.mouse.click(x,y)
//   p.locator('input[placeholder*="短标题"]').fill() → 深度遍历定位 → 点击 + 键盘输入 + 回读
//   p.locator('div.input-editor').waitFor()      → 深度遍历轮询（waitFor）
//   p.mouse.click(400, 400)                        → ✅ 一致
//   p.keyboard.type(t, {delay})                    → page.keyboard.type(t) + 自己分块加随机间隔
//   p.waitForEvent('filechooser')                  → page.waitForFileChooser()
//   p.url()（同步）                                 → await page.url()（**异步**）
//
// ── 文件上传通道 ────────────────────────────────────────────────────────
//   ① 主通道：点可见上传入口 → page.waitForFileChooser() → chooser.setFiles([...])。
//   ② 兜底通道（filechooser 未触发时）：**CDP 第二通道** ——
//      页面内打 `data-mavis-bigid` 标记 → DOM.querySelector(pierce:true) 取 nodeId
//      → DOM.setFileInputFiles。pierce 是必需的：微前端的 input 在 shadowRoot 里。
//   ⚠️ raw CDP 会让 snapshot 的 ref 全部失效 —— 用了之后必须重新 snapshot。
//   ⚠️ 不用 Playwright 的 setInputFiles 直塞隐藏 input（那是红线）。

import fs from 'node:fs';
import path from 'node:path';
import {readArgs, requireArg, log, fail, warn, humanDelay, waitFor, fillLongText, shot, openSpaceAuto, getPage, closeStalePages, materialGuard, abs, slash, result, runDriver, markSideEffect, createSlotFinisher, decideHandoffGuard } from '../lib/runtime.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { commitPublish, commitEnabled, waitForCommitSlot } from '../lib/publish-commit.mjs';
import { clickVerified } from '../lib/click.mjs';
import { classifyScheduleSpec, fillShipinhaoSchedule, SCHEDULE_MODE } from '../lib/shipinhao-schedule.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';
import { risk } from '../lib/slot-report.mjs';

const STEP = 'shipinhao';

const SHELL_URL = 'https://channels.weixin.qq.com/platform';

// 平台硬约束：标题 ≤16 字 + 符号白名单（唯一会 throw 的上限）
const TITLE_MAX = 16;
const TITLE_ALLOWED = /^[一-鿿A-Za-z0-9\s《》“”‘’：+？?%℃]+$/;

// 壳首页的入口键（按文案精确找；找与点共用一个 spec）
const ENTRY_SPEC = { text: '发表视频', exact: true, minW: 5, minH: 5 };

// ─────────────────────────────────────────────────────────────────────────
//  深度查询工具（穿透 wujie 微前端的 shadowRoot）
// ─────────────────────────────────────────────────────────────────────────

/**
 * 在页面里做一次「穿透所有开放 shadowRoot」的遍历，返回所有命中元素的几何信息。
 * spec: { tags, attr:{k:v}, cls, text, exact, leaf, minW, minH, maxW, maxH }
 * ⚠️ evaluate 的回调不能访问外层变量 —— 所有条件都靠这个 spec 传进去。
 */
const deepQuery = (page, spec) =>
  page.evaluate(
    (s) => {
      const all = [];
      const walk = (root) => {
        const list = root.querySelectorAll('*');
        for (const el of list) {
          if (el.shadowRoot) walk(el.shadowRoot);
          all.push(el);
        }
      };
      walk(document);
      const hits = [];
      for (const el of all) {
        if (s.tags && s.tags.length && !s.tags.includes(el.tagName)) continue;
        if (s.attr) {
          let ok = true;
          for (const k of Object.keys(s.attr)) {
            const a = el.getAttribute ? el.getAttribute(k) : null;
            if (!a || !a.includes(s.attr[k])) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }
        if (s.cls && !(el.className || '').toString().includes(s.cls)) continue;
        if (s.leaf && el.children.length !== 0) continue;
        const t = (el.textContent || '').trim();
        if (s.text !== undefined && s.text !== null) {
          if (s.exact ? t !== s.text : !t.includes(s.text)) continue;
        }
        let r = el.getBoundingClientRect();
        if (r.width < (s.minW ?? 1) || r.height < (s.minH ?? 1)) continue;
        if (s.maxW && r.width > s.maxW) continue;
        if (s.maxH && r.height > s.maxH) continue;
      // ⚠️ 2026-10-25 实测修：视口外的元素 click/type 全部落空。
      //   （描述编辑器实测 rect y=-73 —— 页面被视频缩略图顶到下面，编辑器在视口上方，
      //    脚本按旧坐标点击 → 焦点没落到编辑器 → 回读恒为 0。）
      //   → 命中后先 scrollIntoView，**再**量 rect，拿到的一定是滚动后的新鲜坐标。
      // ⚠️ 2026-12-22 实测修：滚动必须在「文本/尺寸过滤之后」—— 否则带 text 的 spec
      //   会把全页每个元素逐个滚进视口，循环结束页面停在 DOM 最末元素，
      //   目标按钮反被滚出视口（视频号「发表视频」x≈1045 > 窗口内宽 780 → 点击落空，
      //   微应用永不挂载，表现为 180s 超时）。现在只滚命中的元素并重测坐标。
      if (s.scroll) {
        try {
          el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        } catch (_) {
          /* 滚不了就算了，用原坐标 */
        }
        r = el.getBoundingClientRect();
      }
        hits.push({
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: r.width,
          h: r.height,
          text: t.slice(0, 80),
          cls: (el.className || '').toString().slice(0, 100),
          area: r.width * r.height,
        });
      }
      return hits;
    },
    spec
  );

/** 深度查询 + 取一个（默认按面积取最小 —— 坑位 D：同名元素多个时按面积取最小） */
async function deepPick(page, spec, pick = 'minArea') {
  const hits = await deepQuery(page, spec);
  if (!hits.length) return null;
  if (pick === 'first') return hits[0];
  if (pick === 'last') return hits[hits.length - 1];
  hits.sort((a, b) => a.area - b.area);
  return hits[0];
}

/**
 * 滚动 → 等滚动动画结束 → **重新量坐标** → 返回可点的中心点。
 * ⚠️ 2026-12-21 实测：deepQuery 在 scrollIntoView 的**同一帧**里量 rect，
 *   页面带滚动动画时那个坐标是**旧的** → 点击落到别的元素上
 *   （实例：点位置行结果选中了一个地名「中共四会市交通局直属机关委员会」，
 *    合集下拉也因为点空而静默漏填）。
 *   → 滚动后必须等一会儿并**重新量一次**坐标再点。
 */
async function pickWithScroll(page, spec, pick = 'minArea') {
  const first = await deepQuery(page, { ...spec, scroll: true });
  if (!first.length) return null;
  await humanDelay(700, 1100, STEP);
  const fresh = await deepQuery(page, { ...spec, scroll: false });
  const hits = fresh.length ? fresh : first;
  if (pick === 'first') return hits[0];
  if (pick === 'last') return hits[hits.length - 1];
  hits.sort((a, b) => a.area - b.area);
  return hits[0];
}

/** 把 deepQuery 的 spec 翻译成「坐标上必须是什么」的判据：spec 里有什么条件就验什么 */
const wantOf = (spec) => ({
  texts: spec.text !== undefined && spec.text !== null && String(spec.text).trim() ? [String(spec.text)] : [],
  // 点到的常是按钮里的文字子节点、或平台在文案后追加了计数（「每日新闻共28个内容」）→ 包含即算对
  contains: true,
  cls: spec.cls || '',
  attr: spec.attr || null,
});

/**
 * 点一个 deepQuery spec 量出来的元素：滚进视口 → 等布局稳定 → **重新量** → 校验坐标上确实是它 → 点。
 * 返回 { ok, found, why }：found=false = 页面上没有这个元素；found=true 但 ok=false = 在，但这次没点成
 * （**没有点出去**），调用方按自己的重试节奏处理。
 * ⚠️ 2026-12-21/22 这个驱动的点击落空全是同一类 ——「坐标量对了、点下去不是它」：
 *   滚动同一帧量的旧坐标（选中了「中共四会市交通局…」）、弹窗比视口高（封面「确认」点空、遮罩挡住「发表」）、
 *   窄窗口把入口顶出视口（「发表视频」x≈1045 > 内宽 780）。判据统一走 lib/click.mjs。
 */
async function clickHit(page, spec, { label, pick = 'minArea', hover = false, fallback = null } = {}) {
  let hit = null;
  const pickFresh = async () => {
    hit = await pickWithScroll(page, spec, pick).catch(() => null);
  };
  return clickVerified(page, {
    // scroll 兼做「量坐标」：滚完等过了、量的是新鲜坐标；校验不过时 clickVerified 会再滚一次重量
    scroll: pickFresh,
    locate: async () => hit,
    center: true,
    settleMs: 200,
    want: wantOf(spec),
    shadow: true,
    hover,
    fallback,
    label,
    log: (_tag, msg) => log(STEP, msg),
  });
}

/**
 * 等视频上传把表单「解锁」。
 * ⚠️ 2026-12-21 实测：上传**没完成**时，合集/位置的下拉点不开（选项根本不渲染，
 *   下拉内容 dump 为空）→ 合规项静默漏填 → 发出去的视频缺合集/位置声明。
 *   判据：页面上不再有**可见的**上传进度/「上传中」标识。
 *   超时不阻断（最多等 90s）—— 后面每个合规项自己还会重试几轮。
 */
async function waitFormReady(page, { timeoutMs = 90000 } = {}) {
  const t0 = Date.now();
  let rounds = 0;
  while (Date.now() - t0 < timeoutMs) {
    rounds++;
    const busy = await page
      .evaluate(() => {
        const wj = document.querySelector('wujie-app');
        const root = wj && wj.shadowRoot;
        const scope = root || document;
        for (const el of scope.querySelectorAll('*')) {
          const cn = (el.className || '').toString();
          const t = (el.textContent || '').trim();
          const isProgress = /upload-progress|progress-bar|uploading/i.test(cn);
          const isUploadingText = /上传中|正在上传/.test(t) && t.length <= 12;
          if (!isProgress && !isUploadingText) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue; // 隐藏的不算「还在上传」
          return true;
        }
        return false;
      })
      .catch(() => false);
    if (!busy) {
      if (rounds > 1) log(STEP, `表单就绪（等上传 ${Math.round((Date.now() - t0) / 1000)}s）`);
      return true;
    }
    await humanDelay(2000, 3000, STEP);
  }
  warn(STEP, `等视频上传完成超时（${Math.round(timeoutMs / 1000)}s）—— 合规项可能点不开，仍会各重试几轮`);
  return false;
}

/** 深度读取某个 class 的文本（回读校验用） */
async function deepReadText(page, cls) {
  const hits = await deepQuery(page, { cls, minW: 1, minH: 1 });
  if (!hits.length) return '';
  return hits[hits.length - 1].text;
}

/**
 * 深度读取某个 class 的**全部**文本。
 *
 * 为什么要全部（2026-10-27 实测）：
 *   视频号表单里 `.select-placeholder` 有**多个**（位置 / 加入到合集 / 链接 /
 *   **视频标注**）。`deepReadText()` 只返回**最后一个**，
 *   而视频标注行在表单**最下方**（视口外）。
 *   → 读数据拿到的是别的行（或空字符串），回读一直判「未落」
 *   → 用户反复被告警「合规项未落：AI标注」，但实际可能已落上。
 */
async function deepReadTexts(page, cls) {
  // 不加 minH：占位符元素可能高度为 0（真正显示的是另一个元素），
  // 加了 minH 会把它过滤掉 → 回读拿到空字符串 → 假阴性。
  const hits = await deepQuery(page, { cls, minW: 1 });
  return hits.map((h) => h.text).filter(Boolean);
}

/** 页面内给深度命中的元素打 `data-mavis-bigid` 标记（CDP 第二通道的第一步） */
const markDeep = (page, spec, mark) =>
  page.evaluate(
    (s) => {
      const all = [];
      const walk = (root) => {
        const list = root.querySelectorAll('*');
        for (const el of list) {
          if (el.shadowRoot) walk(el.shadowRoot);
          all.push(el);
        }
      };
      walk(document);
      for (const el of all) {
        if (el.getAttribute && el.getAttribute('data-mavis-bigid') === s.mark) {
          el.removeAttribute && el.removeAttribute('data-mavis-bigid');
        }
      }
      for (const el of all) {
        if (s.tags && s.tags.length && !s.tags.includes(el.tagName)) continue;
        if (s.attr) {
          let ok = true;
          for (const k of Object.keys(s.attr)) {
            const a = el.getAttribute ? el.getAttribute(k) : null;
            if (!a || !a.includes(s.attr[k])) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }
        el.setAttribute('data-mavis-bigid', s.mark);
        return true;
      }
      return false;
    },
    { ...spec, mark }
  );

/**
 * CDP 第二通道：DOM.getDocument → DOM.querySelector(pierce:true) → DOM.setFileInputFiles。
 * ⚠️ raw CDP 会让 snapshot 的 ref 全部失效 —— 用了之后必须重新 snapshot。
 */
async function cdpSetFiles(page, { spec, mark, files }) {
  const marked = await markDeep(page, spec, mark);
  if (!marked) throw new Error(`CDP 通道：按条件找不到文件 input（${JSON.stringify(spec)}）`);
  const doc = await page.cdp('DOM.getDocument', { depth: 1, pierce: true });
  const rootNodeId = doc?.root?.nodeId ?? doc?.nodeId;
  if (!rootNodeId) throw new Error('CDP 通道：DOM.getDocument 没拿到 root nodeId');
  const q = await page.cdp('DOM.querySelector', {
    nodeId: rootNodeId,
    selector: `[data-mavis-bigid="${mark}"]`,
    pierce: true,
  });
  if (!q?.nodeId) throw new Error(`CDP 通道：DOM.querySelector 没找到 ${mark}`);
  await page.cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: files.map(slash) });
}

export function resolveShipinhaoLocation(args, job, statelessMode) {
  const explicitHideLoc =
    'location' in args
      ? args.location === 'off'
      : 'hide-location' in args
        ? Boolean(args['hide-location'])
        : 'hideLocation' in args
          ? Boolean(args.hideLocation)
          : job?.fields?.hide_location !== undefined
            ? Boolean(job.fields.hide_location)
            : undefined;
  const hideLoc =
    explicitHideLoc !== undefined
      ? explicitHideLoc
      : statelessMode
        ? false
        : cfg.bool('shipinhao', 'hide_location');
  return { explicitHideLoc, hideLoc };
}

(globalThis.__OP_NO_AUTORUN ? null : runDriver(async () => {
  // ── 自动化闸门 ────────────────────────────────────────────────────────
  assertAutoAllowed('shipinhao');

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
    if (args.title === undefined && (job.fields?.short_title !== undefined || job.fields?.title !== undefined)) {
      args.title = job.fields.short_title ?? job.fields.title ?? '';
    }
    if (!args.cover && (job.assets?.cover_3x4 || job.assets?.cover)) {
      args.cover = job.assets.cover_3x4 || job.assets.cover;
    }
    if (args.album === undefined && job.fields?.collection !== undefined) args.album = job.fields.collection || '';
    if (args['hide-location'] === undefined && job.fields?.hide_location !== undefined) {
      args['hide-location'] = Boolean(job.fields.hide_location);
    }
    if (args.hideLocation === undefined && job.fields?.hide_location !== undefined) {
      args.hideLocation = Boolean(job.fields.hide_location);
    }
    if (args.original === undefined && job.fields?.original !== undefined) args.original = Boolean(job.fields.original);
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    // R11（R11-03）：链接（选择链接）新字段 —— Wave 5A-2 正式写值
    if (args.link === undefined && job.fields?.link !== undefined) args.link = job.fields.link;
    // Wave 5A-2：tags / location / activity / schedule_at（严格 skip-unset）
    if (args.tags === undefined && job.fields?.tags !== undefined) args.tags = job.fields.tags;
    if (args.location === undefined && job.fields?.location !== undefined) args.location = job.fields.location;
    if (args.activity === undefined && job.fields?.activity !== undefined) args.activity = job.fields.activity;
    if (args.scheduleAt === undefined && job.fields?.schedule_at !== undefined) args.scheduleAt = job.fields.schedule_at;
    if (args.autoPublish === undefined && args['auto-publish'] === undefined) {
      args.autoPublish = job.allowed_endpoint === 'auto_publish';
    }
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);
  // 驱动自己观察到的风险：进核验清单（blocker → 自动发布不点，交人确认）
  const driverRisks = [];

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
    platform: args.slot || 'shipinhao',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, `防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // ⚠️ 2026-10-27 台账**按发布源分文件** → 必须带上本线源 id：
  //    不带 = 扫所有账（慢），且可能把别的线的同名投递单当成「已交割」而误拦。
  const pending = handoffPending(args.delivery, args.slot || 'shipinhao', source);
  if (pending && !allowRepeatFlag(args)) {
    throw new Error(
      `[交割护栏] 这条内容在视频号**已交割**（台账 status=${pending.status}${pending.url ? ' ' + pending.url : ''}），` +
        `不能重新填单。确需重发请显式传 allowRepeat=true。`
    );
  }
  if (pending) {
    warn(STEP, `已交割过（status=${pending.status}），但指定了 allowRepeat=true，继续重填`);
  }

  // ── 1. 物料准备 ───────────────────────────────────────────────────────
  const videoFile = abs(requireArg(args, 'video', 'mp4 绝对路径'));
  const bodyFile = abs(requireArg(args, 'bodyFile', '描述文件绝对路径'));
  const title = String(args.title || '').trim();
  if (!title) throw new Error('[args] 缺少必填参数 title（视频号短标题，≤16 字）');
  const coverFile = abs(requireArg(args, 'cover', '3:4 封面绝对路径'));

  // 标题超长：照填、记进清单（blocker → 自动发布不点），页面交人改短再发。
  // 以前这里直接抛错（连页面都不开）；内容问题归内容侧处理，发布侧只负责把它说清楚。
  if ([...title].length > TITLE_MAX) {
    warn(
      STEP,
      `短标题 ${[...title].length} 字超 ${TITLE_MAX} 字上限（${title}）—— 平台会截断或拒发，发布前请改短`
    );
    driverRisks.push(
      risk('blocker', 'title_over_limit', 'title', `短标题 ${[...title].length} 字，超视频号上限 ${TITLE_MAX} 字 —— 平台会截断或拒发`)
    );
  }
  if (!TITLE_ALLOWED.test(title)) {
    throw new Error(
      `短标题含平台不支持的特殊符号（${title}）—— 仅允许 中文/字母/数字/空格/书名号/引号/冒号/加号/问号/百分号/摄氏度；` +
        `连字符（如 GPT-6）须写作 GPT6，井号与逗号不支持（逗号用空格替代）`
    );
  }

  for (const [label, f] of [
    ['视频', videoFile],
    ['描述文件', bodyFile],
    ['封面', coverFile],
  ]) {
    if (!fs.existsSync(f)) throw new Error(`${label}文件不存在: ${f}`);
  }

  // 描述正文：CRLF→LF + 压成单换行（视频号编辑器逐字输入时连续换行会渲染出空行）
  const bodyRaw = fs.readFileSync(bodyFile, 'utf-8').trim();
  materialGuard(bodyRaw, { step: STEP });
  const body = bodyRaw.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n');

  const statelessMode = Boolean(args.stateless) || cfg.isStateless();
  // 合集 / 位置：**显式值才动**（R11 选择性执行收敛，R10 code-audit F-4）：publish.json/命令行
  // 没给 = 不再回退 config 自动选合集。OP_CONFIG_FALLBACK=1 可临时恢复旧兜底；位置（hide_location）
  // 常规模式保留 config 布尔合规默认；无状态模式（--stateless / OP_STATELESS=1）未显式传值则跳过（零点击、零 config_default_used）。
  let album = 'album' in args ? String(args.album || '') : '';
  if (!album && !statelessMode) {
    const cfgAlbum = cfg.hint('shipinhao', 'album');
    if (cfgAlbum) {
      if (cfg.legacyFallbackEnabled()) album = String(cfgAlbum);
      else cfg.warnFallbackDisabled('shipinhao', 'album', cfgAlbum, '视频号合集');
    }
  }
  const { explicitHideLoc, hideLoc } = resolveShipinhaoLocation(args, job, statelessMode);
  if (!album && !statelessMode && !cfg.hint('shipinhao', 'album')) cfg.warnSkipped('shipinhao', 'album', '视频号合集');
  if (explicitHideLoc === undefined) {
    if (!hideLoc && !statelessMode) cfg.warnSkipped('shipinhao', 'hide_location', '视频号位置（不显示位置）');
  }

  const force = Boolean(args.force);
  const handoff = args.handoff !== false;
  // ── 自动提交发布（2026-11-14 用户决定：新闻线也交给 agent 点发布）──────
  //   只有编排层显式传 --auto-publish 才生效；没传 = 与从前完全一样（停在发布前交还用户）。
  const autoPublish = commitEnabled(args);
  const wantDeclare =
    args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : args.noDeclare || statelessMode
        ? false
        : cfg.declareAi();
  const wantOriginal = args.original === true;

  log(
    STEP,
    `物料就绪：${path.basename(videoFile)} + 描述 ${[...body].length} 字 + 短标题「${title}」（${[...title].length} 字）` +
      ` + 3:4 封面 ${path.basename(coverFile)}`
  );

  // ── 2. 空间与页面 ─────────────────────────────────────────────────────
  let spaceName = args.space || `${cfg.spacePrefix()}-shipinhao`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  log(STEP, `spaceId=${task.spaceId}（独立空间，可与其他平台并行）`);

  // ── 3. 交割护栏（必须在导航前 —— goto 壳首页即毁单）─────────────────
  // 遗留的 /platform/post/create 页里描述框有文字：台账记着已交割才硬拦（那一页是人要点的）；
  // 台账没记 = 上次失败留下的残留 → 告警后放行，下面的 closeStalePages 会把它关掉（2026-12-22）。
  const guardDirty = force ? '' : await guardExistingPost(task);
  const guard = decideHandoffGuard({ pending, dirty: guardDirty, force, label: '视频号发表页' });
  if (guard.action === 'hard') throw new Error(guard.reason);
  if (guard.action !== 'clean') warn(STEP, guard.reason);

  // 遗留页（草稿恢复机制）→ 关掉旧页，开新页
  await closeStalePages(task, 'channels\\.weixin\\.qq\\.com', STEP);
  const page = await getPage(task, 'p1');

  // ── 4. 壳首页 → 点「发表视频」让微应用挂载 ──────────────────────────
  // ⚠️ 坑位②：深链 /platform/post/video **不挂载**微应用，必须走壳首页入口。
  // ⚠️ 2026-12-18 实测：已登录账号进入 /platform 时会短暂瞬跳 /login.html 做 SSO cookie 刷新
  //   再跳回 /platform。单次检查 /login/i 会误报「未登录」→ 必须给瞬跳回流留出稳定窗口，
  //   只有连续滞留 login 且出现扫码登录界面（或超时仍停在 login）才判真未登录。
  await page.goto(SHELL_URL, { timeout: 45000, waitUntil: 'domcontentloaded' });
  log(STEP, `视频号壳首页已导航：${await page.url().catch(() => SHELL_URL)}`);

  let entry = null;
  let loginSeenSince = 0;
  let reloadedOnBounce = false;
  const loginDeadline = Date.now() + 35000;
  while (Date.now() < loginDeadline) {
    const cur = await page.url().catch(() => '');
    if (/login/i.test(cur)) {
      if (!loginSeenSince) {
        loginSeenSince = Date.now();
        log(STEP, `检测到跳转 ${cur}，等待 SSO 自动回流（最多 10s）…`);
      }
      const stayedMs = Date.now() - loginSeenSince;
      const hasQr = await page
        .evaluate(() => {
          const t = (document.body?.innerText || '').replace(/\s+/g, '');
          return /微信扫码|扫码登录|请使用微信扫描/.test(t);
        })
        .catch(() => false);
      // 若已停留 >= 8s 且仍未回流：先尝试回跳一次 SHELL_URL 核验是否只是瞬态 cookie 刷新
      if (stayedMs >= 8000 && !reloadedOnBounce) {
        reloadedOnBounce = true;
        log(STEP, `停留 ${cur} 已 ${Math.round(stayedMs / 1000)}s，尝试回跳壳首页复核登录态…`);
        await page.goto(SHELL_URL, { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {});
        loginSeenSince = Date.now();
        await humanDelay(1500, 2200, STEP);
        continue;
      }
      if (stayedMs >= 10000 && reloadedOnBounce) {
        throw new Error(
          `视频号未登录（已跳到 ${cur}${hasQr ? '，显示微信扫码页' : ''}）\n` +
            `请在 ego lite 窗口里**手动扫码登录**视频号助手后重跑（这是**一次性**步骤，登录态会留在 ego lite 里）。\n` +
            `本脚本**绝不自动登录、绝不碰验证码 / 2FA**。`
        );
      }
      await humanDelay(800, 1200, STEP);
      continue;
    }
    loginSeenSince = 0;
    // ⚠️ 2026-12-22 实测：ego 窗口窄（内宽 780）时「发表视频」按钮在 x≈1045 视口外，
    //   deepPick 不滚动 → mouse.click 落在视口外 → 微应用永不挂载（表现为 180s 超时）
    //   → 必须先 scrollIntoView + 重新量坐标（pickWithScroll）。
    const hit = await pickWithScroll(page, ENTRY_SPEC).catch(() => null);
    if (hit) {
      entry = hit;
      break;
    }
    await humanDelay(600, 1000, STEP);
  }
  if (!entry) {
    const cur = await page.url().catch(() => '');
    if (/login/i.test(cur)) {
      throw new Error(
        `视频号未登录（已跳到 ${cur}）\n` +
          `请在 ego lite 窗口里**手动扫码登录**视频号助手后重跑（这是**一次性**步骤，登录态会留在 ego lite 里）。\n` +
          `本脚本**绝不自动登录、绝不碰验证码 / 2FA**。`
      );
    }
    throw new Error(`视频号壳首页未找到「发表视频」入口（当前 URL: ${cur}）`);
  }
  // 入口键点之前校验坐标上确实是它：点空了微应用永远不挂载，后面只会等出一个 180s 超时（12-22 窄窗口事故）
  const entryClick = await clickHit(page, ENTRY_SPEC, { label: '发表视频' });
  if (!entryClick.ok) {
    throw new Error(`视频号「发表视频」入口点击落空（${entryClick.why}）`);
  }
  log(STEP, '已点「发表视频」，等 wujie 微应用挂载…');

  // ── 5. 等微应用挂载（坑位①：DOM 在 shadowRoot 里，body 恒空是正常的）──
  // 坑位④：挂载慢且会重挂 → 轮询，命中即继续（不重传视频）
  // ⚠️ 2026-10-22 实测：未登录时**不会**停在 login.html，而是壳首页照常打开、
  //    点「发表视频」后微应用**永远挂不上**（竞态 3 轮都等不到 input）→
  //    报错会显示成「input 挂稳失败」，看不出是没登录。所以挂载阶段也盯 URL。
  const mounted = await waitFor(
    async () => {
      const cur = await page.url().catch(() => '');
      if (/login/i.test(cur)) {
        const e = new Error(
          `视频号未登录（已跳到 ${cur}）\n` +
            `请在 ego lite 窗口里**手动扫码登录**视频号助手后重跑（这是**一次性**步骤，登录态会留在 ego lite 里）。\n` +
            `本脚本**绝不自动登录、绝不碰验证码 / 2FA**。`
        );
        e.__loginRedirect = true;
        throw e;
      }
      const st = await page.evaluate(() => {
        const wj = document.querySelector('wujie-app');
        const root = wj && wj.shadowRoot;
        const ed = root ? root.querySelector('.input-editor') : null;
        const fi = root ? root.querySelector('input[type=file]') : null;
        return { editor: !!ed, file: !!fi };
      });
      return st.editor && st.file ? st : null;
    },
    { timeout: 180000, interval: 1500, step: STEP }
  ).catch((e) => {
    if (e && e.__loginRedirect) throw e;
    return null;
  });
  if (!mounted) {
    throw new Error(
      'wujie 微应用 180s 内没挂载出（.input-editor + input[type=file]）—— 请人工核对页面'
    );
  }
  log(STEP, '微应用已挂载（shadowRoot 内找到 .input-editor 与文件 input）');

  // ── 6. 上传视频 ───────────────────────────────────────────────────────
  // 坑位④：竞态类错误重试 3 轮（微应用重挂会让节点 detached）
  let upOk = false;
  for (let round = 1; round <= 3 && !upOk; round++) {
    try {
      await uploadVideo(page, videoFile);
      upOk = true;
    } catch (e) {
      // 微应用重挂 → 节点 detached / 通道找不到节点：可重试（上传动作幂等）
      if (!/detached|超时|timeout|CDP 通道|找不到|未挂载|not found/i.test(String(e.message || ''))) {
        throw e;
      }
      warn(STEP, `视频 input 未挂稳（wujie 重挂载竞态），重试 ${round}/3`);
      await humanDelay(4000, 8000, STEP);
    }
  }
  if (!upOk) throw new Error('视频 input 挂稳失败（竞态 3 轮未过）—— 请人工上传或稍后重跑');

  // ⚠️ 2026-12-21 实测：视频上传**没完成**时，合集/位置的下拉点不开
  //   （选项不渲染 → dump 为空）→ 合规项静默漏填 → 缺合集/位置声明。
  //   → 上传提交后先等表单就绪，再做合规三项（各自仍有重试兜底）。
  await waitFormReady(page);
  // 视频已经进了平台（编辑器里有内容、平台可能已存草稿）：之后出错也不能当「什么都没发生」
  markSideEffect('draft');

  // ── 7. 合规三项：合集 / 位置「不显示位置」 / 视频标注「含AI生成内容」─────
  // ⚠️ 2026-10-25 用户复盘后改序（原来这三项排在描述+封面**后面**）：
  //    这三项是**合规项**（AI 声明 / 位置 / 合集），描述与封面是**易失败项**。
  //    10-25 期描述回读 FATAL、封面切 tab FATAL，两次中止把合规项整段跳过了 ——
  //    用户拿到的是「看着填好了、其实没声明、没合集、位置还挂着」的表单。
  //    → 纪律：**合规项先做**，易失败项后做。这样即使后面中止，合规项也已经落上。
  //    （三者互不依赖：合集读 post-album-display、位置读 position-display、
  //      标注读「选择视频标注」placeholder，都不依赖描述/标题/封面是否已填。）
  //
  // ── 7.1 合集（坑位⑦）────────────────────────────────────────────────
  if (album) {
    await setAlbum(page, album);
  } else {
    log(STEP, '合集：本次未设置（未传 album，config 也没配）—— 发布前如需合集请手动选');
  }

  // ── 7.2 位置「不显示位置」或真实位置搜索（Wave 5A-2，严格 skip-unset）─────────
  const wantLocation =
    !hideLoc && args.location !== undefined && args.location !== null ? String(args.location).trim() : '';
  let locApplyRes = null;
  if (hideLoc) {
    await setHideLocation(page);
  } else if (wantLocation) {
    locApplyRes = await setShipinhaoLocation(page, wantLocation, { step: STEP });
    if (locApplyRes.ok) log(STEP, `位置已设：${locApplyRes.actual}`);
    else warn(STEP, `位置未确认（${locApplyRes.reason || 'unknown'}）`);
  } else {
    log(STEP, '位置：本次未设置「不显示位置」—— 发布前请人工确认');
  }

  // ── 7.3 视频标注「含AI生成内容」（坑位⑨⑩）──────────────────────────
  if (wantDeclare) {
    await setVideoMark(page);
  } else {
    log(STEP, 'publish.declare_ai = false 或传了 noDeclare → 未代填视频标注（平台仍可能因未标注而拦截）');
  }

  // ── 7.4 原创声明（按显式 original 控制，绝不未传代勾）───────────────────
  let originalRes = null;
  if (wantOriginal) {
    await setOriginalDeclare(page).then((r) => { originalRes = r; });
  } else {
    log(STEP, 'original 未设为 true → 跳过「声明原创」（绝不未授权代勾）');
  }

  // ── 8. 描述（坑位⑤：话题联想可能污染正文，必须回读闭环）────────────
  await fillDescription(page, body);

  // ── 9. 短标题（≤16 字，符号白名单已在上面校验过）───────────────────
  await fillShortTitle(page, title);

  // ── 10. 自定义封面（3:4 竖版，坑位⑥）────────────────────────────────
  await setCover(page, coverFile);

  // ── 13. 收尾：截图 + 停在「发表」前 ──────────────────────────────────
  // ⚠️ 2026-11-16：视频号是 wujie 微前端，「发表」键在 **shadowRoot** 里
  //   → light DOM 查询恒查不到 → 日志恒报「未找到」（11-15 实测同款，本日复现）。
  //   → 改成深遍历（穿透所有开放 shadowRoot），与 publish-commit 的查询口径一致。
  const pub = await page.evaluate(() => {
    const all = [];
    const walk = (root, depth) => {
      if (!root || depth > 12) return;
      let list = [];
      try { list = root.querySelectorAll('*'); } catch (_) { return; }
      for (const el of list) {
        if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
        all.push(el);
      }
    };
    walk(document, 0);
    const el = all.find(
      (b) => (b.textContent || '').trim() === '发表' && b.getBoundingClientRect().width > 0
    );
    return el ? { w: Math.round(el.getBoundingClientRect().width) } : null;
  });
  const shotPath = await shot(page, `shipinhao-${Date.now()}-ready`);
  log(STEP, `「发表」按钮：${pub ? `存在（未点击，w=${pub.w}）` : '未找到'}`);

  // ── 13.1 合规项收尾读数（B 通道 shot 护栏「双读数」的等价物）─────────
  // ⚠️ 2026-10-25 用户复盘：合规项（合集 / 位置 / AI 标注）漏了，用户点发布才发现。
  //   → 交割前必须**回读**这三项，缺任一项就大声告警（不 FATAL：表单项要留给人）。
  const albumTxt = await deepReadText(page, 'post-album-display');
  const locTxt = await deepReadText(page, 'position-display');
  // 视频标注行在表单最下方（视口外）→ 先滚进视口，否则回读拿不到。
  // ⚠️ **未选**时该行是 `.select-placeholder`（占位「选择视频标注」），
  //    **已选**时换成 `.select-display`（显示「含AI生成内容」）→ 两种都要找。
  await page
    .evaluate(() => {
      const wj = document.querySelector('wujie-app');
      const root = wj && wj.shadowRoot;
      const scope = root || document;
      const el = [...scope.querySelectorAll('*')].find(
        (x) => {
          const cn = (x.className || '').toString();
          if (!/select-placeholder|select-display/.test(cn)) return false;
          return /视频标注|含AI生成内容/.test((x.textContent || '').trim());
        }
      );
      if (el && el.scrollIntoView) {
        el.scrollIntoView({ block: 'center' });
      } else {
        const sc = document.scrollingElement || document.documentElement;
        sc.scrollTop = sc.scrollHeight;
      }
    })
    .catch(() => {});
  await humanDelay(600, 1200, STEP);
  // ⚠️ 2026-10-28 实测误报根因：**选中之后 `.select-placeholder` 会被 `.select-display` 取代**
  //    → 只读 placeholder 必然读空 → 每轮都报「合规项未落：AI标注」，
  //    而表单里其实已经选好了（设置路径用 `.select-display` 回读是「含AI生成内容 ✓」）。
  //    → **两个都读**：未选时 placeholder 在、已选时 display 在。
  const markTxts = [
    ...(await deepReadTexts(page, 'select-placeholder')),
    ...(await deepReadTexts(page, 'select-display')),
  ];
  const markTxt = markTxts.join(' | ');
  const compliance = [
    { name: '合集', ok: !!album && albumTxt.includes(album), got: albumTxt },
    { name: '位置', ok: locTxt === '不显示位置', got: locTxt },
    { name: 'AI标注', ok: /含AI生成内容|内容由AI生成/.test(markTxt), got: markTxt },
  ];
  const bad = compliance.filter((c) => !c.ok);
  for (const c of compliance) {
    log(STEP, `合规读数 ${c.name}：${c.ok ? '✓' : '✗'} ${JSON.stringify(String(c.got || '').slice(0, 30))}`);
  }
  if (bad.length) {
    // NOTE: use runtime's warn() instead of console.warn — runtime's warn() also
    //   writes to the result file, so the orchestrator can see this gap. console.warn
    //   is swallowed when ego cuts the stdout -> another false-success hole.
    warn(
      STEP,
      `合规项未落：${bad.map((c) => c.name).join('、')} —— ` +
        `**发布前请人工补**，或让 agent 用一次性续做脚本补齐（漏声明会被平台拦/降权）。`
    );
  }

  // ── 12.9 Wave 5A-2：链接 / 活动 / 话题 / 定时只读校验（全部严格 skip-unset）──
  const linkWanted = args.link !== undefined && args.link !== null ? String(args.link).trim() : '';
  let linkRes = null;
  if (linkWanted) {
    linkRes = await setShipinhaoLink(page, linkWanted, { step: STEP });
    if (linkRes.ok) log(STEP, `链接已选：${linkRes.actual}`);
    else warn(STEP, `链接未确认（${linkRes.reason || 'unknown'}）`);
  }
  const activityWanted = args.activity !== undefined && args.activity !== null ? String(args.activity).trim() : '';
  let activityRes = null;
  if (activityWanted) {
    activityRes = await setShipinhaoActivity(page, activityWanted, { step: STEP });
    if (activityRes.ok) log(STEP, `活动已选：${activityRes.actual}`);
    else warn(STEP, `活动未确认（${activityRes.reason || 'unknown'}）`);
  }
  const tagsWanted = args.tags;
  let tagsRes = null;
  if (Array.isArray(tagsWanted) && tagsWanted.length > 0) {
    tagsRes = await setShipinhaoTags(page, tagsWanted, { step: STEP });
    if (tagsRes.ok) log(STEP, `视频号话题已落位：${(tagsRes.chips || []).join(',')}`);
    else warn(STEP, `视频号话题未确认（${tagsRes.reason || 'unknown'}）`);
  }
  // 定时发表（v2.7.0 W1-③：三分支；具体时刻 → 真填写 + 回读，**留在「定时」态，绝不点「发表」**）
  //   · 具体时刻字符串 → 真填写（切「定时」→ 选日 → 选时/分 → 回读主输入框的值）
  //   · true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验
  //   · 缺省 / false → skip-unset（零触碰）
  const schedWanted = args.scheduleAt;
  let schedRes = null;
  const shipinhaoSchedMode = classifyScheduleSpec(schedWanted).mode;
  if (shipinhaoSchedMode === SCHEDULE_MODE.READONLY) {
    schedRes = await verifyShipinhaoSchedule(page, { step: STEP });
    if (schedRes.ok) log(STEP, `视频号定时发表只读校验 ✓（${schedRes.defaultAt}）→ 已还原「不定时」`);
    else warn(STEP, `视频号定时发表只读校验未通过（${schedRes.reason || 'unknown'}）`);
  } else if (shipinhaoSchedMode === SCHEDULE_MODE.FILL) {
    const fr = await fillShipinhaoSchedule(page, String(schedWanted), {
      step: STEP,
      now: new Date(),
      minAheadMin: 60,
      maxAheadMin: 43200,
    });
    schedRes = fr;
    if (fr.ok) log(STEP, `视频号定时发表已填入「${fr.target}」并回读一致（${fr.minutesAhead} 分钟后）→ 留在「定时」态，未点「发表」`);
    else warn(STEP, `视频号定时发表没设上：${fr.reason} —— 请人工在页面里设置（**不会降级为不定时**）`);
  }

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
      slot: args.slot || 'shipinhao',
      endpoint: autoPublish ? 'auto_publish' : 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  console.log(`  space   : ${spaceName}`);
  console.log(`  截图    : ${shotPath}`);
  console.log(
    `  合规项  : ${compliance.map((c) => `${c.name}${c.ok ? '✓' : '✗'}`).join(' ')}` +
      (bad.length ? '   ← 有缺项，发布前请人工补' : '')
  );
  console.log('════════════════════════════════════════');

  // ── 默认位置带出风险（R10 #14：页面默认「肇庆市」非空）──────────────
  if (!hideLoc && !wantLocation && locTxt && locTxt !== '不显示位置') {
    driverRisks.push(
      risk('blocker', 'default_location_carried', 'hide_location',
        `位置将按页面默认「${locTxt}」带出 —— 未设 hide_location 且平台默认位置非空，发布前请人工选「不显示位置」或确认该位置`)
    );
  }

  // 核验清单：逐字段回读 → assess() → 随结果文件/回执落盘。commitPublish 只在清单干净时点。
  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: [...(Array.isArray(args.risks) ? args.risks : []), ...driverRisks],
    expectedFields: ['short_title', 'body_file', 'video', 'cover', 'collection', 'hide_location', 'location', 'tags', 'original', 'ai_generated', 'link', 'activity', 'schedule_at'],
    spaceId: task.spaceId,
    spaceName,
    record: () => {
      // R17C P3: short_title 未传时回退 publish.json 自己的 title，不能让 truthy {source:'skipped_unset'} 盖住 title 触发 config_default_used
      const stSrcObj = job?.field_sources?.short_title;
      const stSrcTag = stSrcObj && typeof stSrcObj === 'object' ? stSrcObj.source : stSrcObj;
      const tSrcObj = job?.field_sources?.title;
      const tSrcTag = tSrcObj && typeof tSrcObj === 'object' ? tSrcObj.source : tSrcObj;
      const shortTitleSource =
        stSrcTag && stSrcTag !== 'skipped_unset'
          ? stSrcObj
          : tSrcTag && tSrcTag !== 'skipped_unset' && tSrcTag !== 'config' && tSrcTag !== 'default'
            ? { source: 'derived_from_title', value: title }
            : 'args';
      fieldsReport.applied('short_title', shortTitleSource, title, title);
      fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', body.length, body.length);
      fieldsReport.applied('video', 'job', path.basename(videoFile), path.basename(videoFile));
      fieldsReport.applied('cover', 'job', path.basename(coverFile), path.basename(coverFile));
      if (album) {
        if (albumTxt.includes(album)) fieldsReport.applied('collection', job?.field_sources?.collection || 'job', album, albumTxt);
        else fieldsReport.failed('collection', job?.field_sources?.collection || 'job', album, albumTxt, 'album_not_verified');
      } else fieldsReport.skippedUnset('collection', 'unset');
      if (hideLoc) {
        if (locTxt === '不显示位置') fieldsReport.applied('hide_location', job?.field_sources?.hide_location || 'job', true, true, locTxt);
        else fieldsReport.unverified('hide_location', job?.field_sources?.hide_location || 'job', true, locTxt || 'unverified');
      } else if (explicitHideLoc === false) {
        if (locTxt === '不显示位置') {
          fieldsReport.failed('hide_location', job?.field_sources?.hide_location || 'args', false, true, 'hide_location_unexpectedly_set');
        } else {
          fieldsReport.applied('hide_location', job?.field_sources?.hide_location || 'args', false, false, locTxt || 'not_hidden');
        }
      } else fieldsReport.skippedUnset('hide_location', 'unset');
      if (wantOriginal) {
        if (originalRes?.ok && originalRes?.checked === true) {
          fieldsReport.applied('original', job?.field_sources?.original || 'job', true, true, originalRes.reason || originalRes.status);
        } else if (originalRes?.checked === false || originalRes?.status === 'failed') {
          fieldsReport.failed('original', job?.field_sources?.original || 'job', true, false, originalRes?.reason || 'original_checkbox_unchecked');
        } else {
          fieldsReport.unverified('original', job?.field_sources?.original || 'job', true, originalRes?.reason || 'original_missing_readback');
        }
      } else if (args.original === false || job?.fields?.original === false) {
        fieldsReport.applied('original', job?.field_sources?.original || 'args', false, false);
      } else fieldsReport.skippedUnset('original', 'unset');
      if (wantDeclare) {
        if (/含AI生成内容|内容由AI生成/.test(markTxt)) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'job', true, true, markTxt);
        else fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'job', true, markTxt || 'unverified');
      } else if (args.aiGenerated === false || job?.fields?.ai_generated === false) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
      else fieldsReport.skippedUnset('ai_generated', 'unset');
      // ── link（Wave 5A-2：显式选项写入 + .choosen-link-wrap 回读）──
      if (linkWanted) {
        if (linkRes?.ok) fieldsReport.applied('link', job?.field_sources?.link || 'args', linkWanted, linkRes.actual);
        else if (linkRes?.status === 'failed') fieldsReport.failed('link', job?.field_sources?.link || 'args', linkWanted, 'failed', linkRes.reason);
        else fieldsReport.unverified('link', job?.field_sources?.link || 'args', linkWanted, linkRes?.reason || 'link_unverified');
      } else fieldsReport.skippedUnset('link', 'unset');
      if (wantLocation) {
        if (locApplyRes?.ok) fieldsReport.applied('location', job?.field_sources?.location || 'args', wantLocation, locApplyRes.actual);
        else fieldsReport.unverified('location', job?.field_sources?.location || 'args', wantLocation, locApplyRes?.reason || 'location_unverified');
      } else fieldsReport.skippedUnset('location', 'unset');
      if (Array.isArray(tagsWanted) && tagsWanted.length > 0) {
        if (tagsRes?.ok) fieldsReport.applied('tags', job?.field_sources?.tags || 'args', tagsWanted, tagsRes.chips);
        else fieldsReport.unverified('tags', job?.field_sources?.tags || 'args', tagsWanted, tagsRes?.reason || 'tags_unverified');
      } else if (Array.isArray(tagsWanted) && tagsWanted.length === 0) {
        fieldsReport.applied('tags', job?.field_sources?.tags || 'args', [], []);
      } else fieldsReport.skippedUnset('tags', 'unset');
      if (activityWanted) {
        if (activityRes?.ok) fieldsReport.applied('activity', job?.field_sources?.activity || 'args', activityWanted, activityRes.actual);
        else fieldsReport.unverified('activity', job?.field_sources?.activity || 'args', activityWanted, activityRes?.reason || 'activity_unverified');
      } else fieldsReport.skippedUnset('activity', 'unset');
      if (shipinhaoSchedMode === SCHEDULE_MODE.READONLY) {
        if (schedRes?.ok) fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', String(schedWanted), 'verified_readonly', schedRes.defaultAt);
        else fieldsReport.unverified('schedule_at', job?.field_sources?.schedule_at || 'args', String(schedWanted), schedRes?.reason || 'verify_failed');
      } else if (shipinhaoSchedMode === SCHEDULE_MODE.FILL) {
        if (schedRes?.ok) fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', schedRes.target, schedRes.value);
        else
          fieldsReport.failed(
            'schedule_at',
            job?.field_sources?.schedule_at || 'args',
            schedRes?.target || String(schedWanted),
            schedRes?.value || null,
            schedRes?.code || 'schedule_fill_failed'
          );
      } else fieldsReport.skippedUnset('schedule_at', 'unset');
    },
  });

  if (autoPublish) {
    await waitForCommitSlot(args.commitAt, { step: STEP, log });
    await commitPublish(page, {
      platform: 'shipinhao',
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
    finish('ready', { handoff: true }, true);
    if (handoff) {
      await task.handOff();
      console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发表」。');
    }
  }
  // **不调用 task.finish()** —— finish 会关掉页面，用户就点不到了。
}, { step: STEP }));


// ─────────────────────────────────────────────────────────────────────────
//  局部工具函数
// ─────────────────────────────────────────────────────────────────────────

/** 遗留的 /platform/post/create 页里描述框是否有文字（交割护栏用，导航前做） */
async function guardExistingPost(task) {
  for (const t of await task.tabs()) {
    if (!t.url || !/\/platform\/post\/create/.test(t.url)) continue;
    const filled = await t.page
      .evaluate(() => {
        const wj = document.querySelector('wujie-app');
        const root = wj && wj.shadowRoot;
        const box = root ? root.querySelector('.input-editor') : null;
        return !!(box && (box.innerText || '').trim());
      })
      .catch(() => false);
    if (filled) return { url: t.url };
  }
  return null;
}

/**
 * 上传视频：① 点**可见上传按钮** → filechooser；② 兜底 CDP 第二通道（pierce 必需）。
 *
 * ⚠️ 2026-10-22 实测修正（content 工作区，登录后实跑）：
 *   视频号的上传区是 **Ant Design 拖拽区** `span.ant-upload.ant-upload-btn`（184×431），
 *   里面藏着一个 0×0 的 `input[type=file][accept="video/mp4,video/x-m4v,video/*"]`。
 *   而这个按钮的**可见文本是「上传时长8小时内，大小不超过20GB，建议分辨率…」**
 *   —— **不含**「上传视频 / 点击上传 / 选择视频 / 从本地选择」任何一个词！
 *   → 靠文案找入口的 4 个 trigger **全部落空**，filechooser 永远等不到。
 *   正确判据：**找 input[type=file]，往上取第一个可见祖先，点它的中心**。
 *   （实测点它**能**正常弹出文件选择器。）
 */
async function uploadVideo(page, file) {
  // ① 主通道：按 input 的可见祖先定位（不依赖平台文案，改版也不怕）
  const byInput = await page.evaluate(() => {
    const wj = document.querySelector('wujie-app');
    const root = wj && wj.shadowRoot;
    const scope = root || document;
    const inp =
      scope.querySelector('input[type=file][accept*="video"]') || scope.querySelector('input[type=file]');
    if (!inp) return null;
    let el = inp.parentElement;
    while (el && el !== scope) {
      const r = el.getBoundingClientRect();
      if (r.width > 20 && r.height > 10) {
        return {
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          cls: (el.className?.toString?.() || '').slice(0, 40),
        };
      }
      el = el.parentElement;
    }
    return null;
  });

  if (byInput) {
    const chooserP = page.waitForFileChooser({ timeout: 10000 }).catch(() => null);
    await page.mouse.click(byInput.x, byInput.y, { label: '打开视频号上传' });
    const chooser = await chooserP;
    if (chooser) {
      await chooser.setFiles([slash(file)]);
      log(STEP, `视频已提交（filechooser 通道，点的是可见上传区 ${byInput.cls}）: ${path.basename(file)}`);
      return true;
    }
    log(STEP, '点可见上传区没触发文件选择器 → 换文案入口');
  } else {
    log(STEP, '没找到可见的上传区（input[type=file] 的可见祖先）→ 换文案入口');
  }

  // ② 次选：文案入口（老逻辑，留作平台改版后的兜底）
  const triggers = ['点击上传', '上传视频', '选择视频', '从本地选择'];
  for (const text of triggers) {
    const pos = await deepPick(page, { text, minW: 5, minH: 5 });
    if (!pos) continue;
    const chooserP = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
    await page.mouse.click(pos.x, pos.y, { label: '选择视频文件' });
    const chooser = await chooserP;
    if (chooser) {
      await chooser.setFiles([slash(file)]);
      log(STEP, `视频已提交（filechooser 通道，文案入口「${text}」）: ${path.basename(file)}`);
      return true;
    }
    log(STEP, `点「${text}」没触发文件选择器，换下一个入口`);
  }

  // ③ 兜底：CDP 原生文件通道（DOM.setFileInputFiles，pierce 穿透 shadowRoot）
  log(STEP, 'filechooser 未触发 → 走 CDP 原生文件通道（DOM.setFileInputFiles，pierce 穿透 shadowRoot）');
  await cdpSetFiles(page, {
    spec: { tags: ['INPUT'], attr: { type: 'file', accept: 'video' } },
    mark: 'video',
    files: [file],
  });
  log(STEP, `视频已提交（CDP 通道）: ${path.basename(file)}`);
  return true;
}

/** 读描述编辑器内容（穿透 shadowRoot） */
const readDescription = (page) =>
  page
    .evaluate(() => {
      const wj = document.querySelector('wujie-app');
      const root = wj && wj.shadowRoot;
      const box = root ? root.querySelector('.input-editor') : null;
      const el = box || document.querySelector('.input-editor');
      return el ? (el.innerText || '').replace(/​/g, '') : '';
    })
    .catch(() => '');

/** 描述编辑器（坑位⑤）：找与点共用一个 spec —— 点之前校验坐标上确实是它 */
const DESC_SPEC = { tags: ['DIV'], cls: 'input-editor', minW: 20, minH: 10 };

/**
 * 描述：逐字输入 → 点空白收起联想 → 回读比对 → 不一致就地清空重灌（insertText）→ 再回读。
 * ⚠️ 任何情况下都**不重传视频**。
 */
async function fillDescription(page, text) {
  await waitFor(async () => (await deepPick(page, DESC_SPEC)) || null, {
    timeout: 300000,
    interval: 1500,
    step: STEP,
  });
  const focusDesc = async () => {
    // 聚焦没落到编辑器上就不往下打字（打歪了可能触发页面快捷键）—— 直接报清楚原因
    const r = await clickHit(page, DESC_SPEC, { label: '聚焦视频号描述框' });
    if (!r.ok) throw new Error(`视频号描述框点击落空（${r.why}）`);
    await humanDelay(400, 900, STEP);
  };
  await focusDesc();

  await fillLongText(
    page,
    async () => (await readDescription(page)).length,
    text,
    { step: STEP }
  );
  // 点空白处收起话题联想面板（publish-kit 同款；固定坐标在页面左上空白区）
  await page.mouse.click(400, 400);
  await humanDelay(500, 1100, STEP);

  const norm = (s) => String(s || '').replace(/​/g, '').replace(/\s+/g, '');
  let now = await readDescription(page);
  if (!norm(now).includes(norm(text))) {
    warn(STEP, '描述回读与给定正文不一致（疑似话题联想面板把词顶替了）—— 就地清空重灌，不重传视频');
    await focusDesc();
    await humanDelay(300, 700, STEP);
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
    await humanDelay(400, 900, STEP);
    await page.keyboard.insertText(text);
    await humanDelay(900, 1600, STEP);
    await page.mouse.click(400, 400);
    await humanDelay(500, 1000, STEP);
    now = await readDescription(page);
    log(STEP, `重灌后描述长度: ${now.length}`);
  }
  if (!norm(now).includes(norm(text))) {
    throw new Error(
      '描述回读不一致：编辑器内容与给定正文不匹配（期望尾部 ' +
        JSON.stringify(norm(text).slice(-60)) +
        '，实际尾部 ' +
        JSON.stringify(norm(now).slice(-60)) +
        '）。请人工检查页面，勿直接发表。'
    );
  }
  log(STEP, '描述回读校验 ✓（与给定正文一致，未被平台改写）');
}

/** 短标题：定位输入框 → 点击 → 逐字输入 → 回读校验 */
async function fillShortTitle(page, title) {
  const spec = { tags: ['INPUT'], attr: { placeholder: '短标题' }, minW: 10, minH: 5 };
  await waitFor(async () => (await deepPick(page, spec)) || null, { timeout: 30000, interval: 800, step: STEP });
  const focus = await clickHit(page, spec, { label: '聚焦短标题输入框' });
  if (!focus.ok) throw new Error(`视频号短标题输入框点击落空（${focus.why}）`);
  await humanDelay(300, 800, STEP);
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  for (const c of title.match(/[\s\S]{1,20}/g) || [title]) {
    await page.keyboard.type(c);
    await humanDelay(40, 140, STEP);
  }
  await humanDelay(300, 800, STEP);
  const v = await page.evaluate(() => {
    const wj = document.querySelector('wujie-app');
    const root = wj && wj.shadowRoot;
    const scope = root || document;
    const el = [...scope.querySelectorAll('input')].find((x) =>
      /短标题/.test(x.placeholder || '')
    );
    return el ? el.value : '';
  });
  if (v.trim() !== title) {
    throw new Error(`短标题回读不一致（填的是 "${v}"，期望 "${title}"）`);
  }
  log(STEP, `短标题已填 ✓（${[...title].length} 字）`);
}

/** 自定义封面（3:4 竖版，坑位⑥）：hover → 点「编辑」→ 传图 → 轮询等「确认」→ 点 → 验弹窗关 */
async function setCover(page, file) {
  const editSpec = { cls: 'edit-btn', minW: 5, minH: 5 };
  await waitFor(async () => (await deepPick(page, editSpec)) || null, { timeout: 30000, interval: 800, step: STEP });
  // 「编辑」只在鼠标悬停在封面上时才浮出：先滚进视口、重新量，再把鼠标移到量好的位置上（滚动会改变鼠标下方是谁），
  // 校验坐标上确实是它再点。坐标点不了就退到 DOM click —— 结果由后面的「上传区出现没有」把关。
  const edit = await clickHit(page, editSpec, {
    label: '打开封面编辑',
    hover: true,
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const wj = document.querySelector('wujie-app');
          const root = wj && wj.shadowRoot;
          const el = root && root.querySelector('.edit-btn');
          if (el) el.click();
        }),
    },
  });
  if (!edit.ok) throw new Error(`封面「编辑」点击落空（${edit.why}）`);
  log(STEP, '封面「编辑」已点');

  // 传图：先等封面弹窗的**上传区真的渲染出来**再点
  // ⚠️ 2026-10-22 实测修正：点「编辑」后弹窗**渲染很慢**（publish-kit 侧也记过
  //    「图片上传期间确认按钮不渲染，实测约 10s 才出现」）。原实现点完「编辑」就
  //    立刻按文案找「上传封面」→ 弹窗还没挂载 → 4 个 trigger 全落空 → 走 CDP 兜底
  //    也找不到（DOM.querySelector 没找到 cover）→ 整条视频线中止。
  //    修法：① 条件等待 image input 出现（= 弹窗已挂载）；② 点击按 **image input 的
  //    可见祖先**定位（`div.single-cover-uploader-wrap`，48×63，文案「上传封面」），
  //    不靠文案匹配。
  const coverReady = await waitFor(
    async () => {
      const ok = await page.evaluate(() => {
        const wj = document.querySelector('wujie-app');
        const root = wj && wj.shadowRoot;
        const scope = root || document;
        return !!scope.querySelector('input[type=file][accept*="image"]');
      });
      return ok ? true : null;
    },
    { timeout: 20000, interval: 500, step: STEP }
  ).catch(() => null);
  if (!coverReady) {
    throw new Error('封面弹窗的「上传封面」区没出现（弹窗渲染慢或页面改版）—— 请人工在窗口里设封面');
  }

  const coverBtn = await page.evaluate(() => {
    const wj = document.querySelector('wujie-app');
    const root = wj && wj.shadowRoot;
    const scope = root || document;
    const inp = scope.querySelector('input[type=file][accept*="image"]');
    if (!inp) return null;
    let el = inp.parentElement;
    while (el && el !== scope) {
      try { el.scrollIntoView && el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
      const r = el.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) {
        return {
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          cls: (el.className?.toString?.() || '').slice(0, 40),
        };
      }
      el = el.parentElement;
    }
    return null;
  });

  let sent = false;
  if (coverBtn) {
    const chooserP = page.waitForFileChooser({ timeout: 8000 }).catch(() => null);
    await page.mouse.click(coverBtn.x, coverBtn.y, { label: '上传封面图片' });
    const chooser = await chooserP;
    if (chooser) {
      await chooser.setFiles([slash(file)]);
      sent = true;
      log(STEP, `自定义封面已提交（filechooser 通道，点的是 ${coverBtn.cls}）: ${path.basename(file)}`);
    }
  }

  if (!sent) {
    // 次选：文案入口
    for (const text of ['上传封面', '上传图片', '本地上传']) {
      const pos = await deepPick(page, { text, minW: 5, minH: 5 });
      if (!pos) continue;
      const chooserP = page.waitForFileChooser({ timeout: 6000 }).catch(() => null);
      await page.mouse.click(pos.x, pos.y, { label: '上传封面图片' });
      const chooser = await chooserP;
      if (chooser) {
        await chooser.setFiles([slash(file)]);
        sent = true;
        log(STEP, `自定义封面已提交（filechooser 通道，文案「${text}」）: ${path.basename(file)}`);
        break;
      }
    }
  }

  if (!sent) {
    await cdpSetFiles(page, {
      spec: { tags: ['INPUT'], attr: { type: 'file', accept: 'image' } },
      mark: 'cover',
      files: [file],
    });
    log(STEP, `自定义封面已提交（CDP 通道）: ${path.basename(file)}`);
  }

  // 轮询等「确认」出现再点（图片上传期间确认按钮不渲染，实测约 10s）
  // ⚠️ 2026-12-22 实测：封面弹窗比视口高（窗口 780×613）时「确认」在视口外（x≈891,y≈705）
  //   → 坐标点击落空 → 弹窗不关 → 遮罩挡住「发表」→ 坐标校验命中预览区 DIV 10万+。
  //   必须滚进视口、重新量、校验坐标上确实是「确认」再点（clickHit）；没点成不算点过，继续轮询。
  let okClicked = false;
  let lastWhy = '按钮一直没渲染出来';
  for (let i = 0; i < 15 && !okClicked; i++) {
    await humanDelay(1500, 2500, STEP);
    const okHit = await clickHit(
      page,
      { text: '确认', exact: true, cls: 'weui-desktop-btn_wrp', minW: 5, minH: 5 },
      { label: '确认封面' }
    );
    if (okHit.found) lastWhy = okHit.why;
    if (!okHit.ok) continue;
    okClicked = true;
    log(STEP, '封面「确认」已点');
  }
  if (!okClicked) {
    throw new Error(`封面弹窗「确认」按钮没点成（${lastWhy}）—— 中止（请人工核对封面）`);
  }
  await humanDelay(2000, 3500, STEP);

  // 验证：弹窗真的关闭（穿透 shadowRoot 查找可见的 weui-desktop-dialog__wrp）
  let closed = false;
  for (let i = 0; i < 6 && !closed; i++) {
    await humanDelay(1200, 2200, STEP);
    closed = await page
      .evaluate(() => {
        const walk = (root, depth) => {
          if (!root || depth > 12) return false;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return false; }
          for (const x of list) {
            const cls = (x.className || '').toString();
            if (cls.includes('weui-desktop-dialog__wrp')) {
              const r = x.getBoundingClientRect();
              if (r.width > 300 && r.height > 200) return true;
            }
            if (x.shadowRoot && walk(x.shadowRoot, depth + 1)) return true;
          }
          return false;
        };
        return !walk(document, 0);
      })
      .catch(() => false);
  }
  log(STEP, closed ? '封面已用自定义图落表单 ✓' : '⚠ 封面弹窗未关闭，请人工核对截图');
}

/** 合集（坑位⑦）：推荐快捷按钮 → 纯文本「添加」兜底 → 「添加到合集」下拉 → 回读 */
async function setAlbum(page, name) {
  const quick = await page.evaluate((albumName) => {
    let found = null;
    const walk = (root) => {
      if (found) return;
      for (const el of root.querySelectorAll('*')) {
        if (found) return;
        if (el.shadowRoot) walk(el.shadowRoot);
        if ((el.className || '').toString().includes('add-btn')) {
          let p2 = el;
          for (let k = 0; k < 4 && p2; k++) {
            p2 = p2.parentElement;
            if (
              p2 &&
              (p2.textContent || '').includes('推荐合集') &&
              (p2.textContent || '').includes(albumName)
            ) {
              const r = el.getBoundingClientRect();
              if (r.width > 5) {
                found = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
                return;
              }
            }
          }
        }
      }
    };
    walk(document);
    return found;
  }, name);

  const fallback = quick
    ? null
    : await page.evaluate((albumName) => {
        let found = null;
        const walk = (root) => {
          if (found) return;
          for (const el of root.querySelectorAll('*')) {
            if (found) return;
            if (el.shadowRoot) walk(el.shadowRoot);
            if ((el.textContent || '').trim() === '添加' && el.children.length === 0) {
              let p2 = el;
              for (let k = 0; k < 5 && p2; k++) {
                p2 = p2.parentElement;
                if (
                  p2 &&
                  (p2.textContent || '').includes('推荐合集') &&
                  (p2.textContent || '').includes(albumName)
                ) {
                  try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
                  try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch (_) {}
                  const r = el.getBoundingClientRect();
                  if (r.width > 5) {
                    found = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
                    return;
                  }
                }
              }
            }
          }
        };
        walk(document);
        return found;
      }, name);

  const add = quick || fallback;
  if (add) {
    await page.mouse.click(add.x, add.y, { label: '添加推荐合集' });
    await humanDelay(1800, 3000, STEP);
  } else {
    warn(STEP, '推荐合集快捷按钮未命中，降级走「添加到合集」下拉路径…');
    let picked = false;
    for (let round = 1; round <= 3 && !picked; round++) {
      // ⚠️ 2026-12-21 实测：滚动同一帧量的坐标是旧的 → 点行点到了别的元素上，下拉静默没开
      //   → 两步都走 clickHit（滚进视口、重新量、校验坐标上确实是它）；没点成不算点过。
      const opened = await clickHit(page, { cls: 'post-album-display', minW: 10, minH: 1 }, { label: '打开合集下拉' });
      if (!opened.found) break;
      if (!opened.ok) {
        warn(STEP, `合集下拉这次没点开（${opened.why}），重试 ${round}/3`);
        continue;
      }
      await humanDelay(1500, 2500, STEP);
      // ⚠️ 平台给选项追加了内容计数（「每日新闻共28个内容」）→ 用 startsWith，不用 ===
      const chosen = await clickHit(
        page,
        { cls: 'option-item', text: name, minW: 10, maxH: 60 },
        { label: '选择合集', pick: 'first' }
      );
      if (!chosen.ok) continue;
      await humanDelay(1800, 3000, STEP);
      picked = true;
    }
    if (!picked) {
      warn(STEP, `合集下拉路径也未选上（选项未出现）—— 发布前请手动点「添加到合集」选「${name}」`);
      return;
    }
  }
  const albumTxt = await deepReadText(page, 'post-album-display');
  log(
    STEP,
    albumTxt && albumTxt.includes(name)
      ? `合集已加: ${albumTxt} ✓`
      : `⚠ 合集状态异常（显示：${albumTxt}），请人工核对`
  );
}

/** 位置「不显示位置」（坑位⑧）：点行展开 → 找「不显示位置」（精确 + h<50）→ 点 → 回读 */
async function setHideLocation(page) {
  let locSet = false;
  let diag = '';
  const noLocSpec = { cls: 'option-item', text: '不显示位置', exact: true, minW: 10, maxH: 50 };
  for (let round = 1; round <= 5 && !locSet; round++) {
    // ⚠️ 2026-12-21 实测：点行用的是滚动同一帧量的旧坐标 → 选中了「中共四会市交通局直属机关委员会」
    //   → 两步都走 clickHit（滚进视口、重新量、校验坐标上确实是它）；没点成不算点过。
    const opened = await clickHit(page, { cls: 'position-display', minW: 10, minH: 1 }, { label: '打开位置下拉' });
    if (!opened.found) {
      diag = '位置行未找到';
      continue;
    }
    if (!opened.ok) {
      diag = `位置行没点开（${opened.why}）`;
      continue;
    }
    await humanDelay(1400, 2400, STEP);
    const chosen = await clickHit(page, noLocSpec, { label: '不显示位置' });
    if (!chosen.found) {
      // [2026-12-17 EP001 实测] 位置可能被平台自动定位成城市（select-display 有值），
      // 下拉结构与占位态不同 —— 失败时 dump 全部 option-item 文本，给人工/下一轮留证据。
      const dump = await page
        .evaluate(() => {
          const all = [];
          const walk = (root, depth) => {
            if (!root || depth > 12) return;
            let list = [];
            try { list = root.querySelectorAll('*'); } catch (_) { return; }
            for (const el of list) {
              if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
              all.push(el);
            }
          };
          walk(document, 0);
          return all
            .filter((e) => {
              const cn = (e.className || '').toString();
              return /option-item|select-option|dropdown/.test(cn) && e.getBoundingClientRect().width > 5;
            })
            .map((e) => ({ t: (e.textContent || '').trim().slice(0, 14), cls: (e.className || '').toString().slice(0, 40) }))
            .slice(0, 12);
        })
        .catch(() => []);
      diag = '下拉未展开或无「不显示位置」项；下拉内容 dump: ' + JSON.stringify(dump);
      continue;
    }
    if (!chosen.ok) {
      diag = `「不显示位置」没点成（${chosen.why}）`;
      continue;
    }
    await humanDelay(1800, 2800, STEP);
    const cur = await deepReadText(page, 'position-display');
    if (cur === '不显示位置') {
      locSet = true;
      log(STEP, '位置已设为不显示 ✓（回读验证）');
    } else {
      diag = `点击未生效（回读: ${JSON.stringify(cur)}）`;
    }
  }
  if (!locSet) {
    warn(STEP, `位置未设为不显示（${diag}）—— 发布前请手动点位置行选「不显示位置」`);
  }
}

/** 原创声明「声明原创」开关（2026-12-17 新增）：找 label → 点 → 回读勾选态 */
export async function setOriginalDeclare(page) {
  let origOk = false;
  let origDiag = '';
  const readOriginalChecked = () =>
    page
      .evaluate(() => {
        const all = [];
        const walk = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
            all.push(el);
          }
        };
        walk(document, 0);
        const host = all.find((el) => /declare-original-checkbox/.test(String(el.className || '')));
        if (!host) return { found: false, marker: null };
        const inp = host.querySelector('input[type="checkbox"]');
        if (inp && inp.checked) return { found: true, marker: 'checked' };
        if (/ant-checkbox-checked|is-checked/.test(host.innerHTML || '') || /ant-checkbox-checked|is-checked/.test(String(host.className || ''))) {
          return { found: true, marker: 'checked-class' };
        }
        return { found: true, marker: null };
      })
      .catch(() => ({ found: false, marker: null }));
  try {
    // ⚠ 2026-12-19 实测：视频号「声明原创」真正的可点控件是 .declare-original-checkbox .ant-checkbox-wrapper（不是左侧纯标签 div），
    //   点开后会弹出协议弹窗（含「我已阅读并同意《原创声明须知》和《使用条款》」复选框），必须先勾选阅读同意 checkbox 再点确认「声明原创」！
    //   控件在表单底部：先滚进视口，等布局稳定后**再**量坐标（同一帧量到的是滚动前的），
    //   校验坐标上确实是这个 label 再点（同 12-21 合集 / 位置行的事故）。
    const findBox = (doScroll) =>
      page.evaluate((scroll) => {
        const all = [];
        const walk = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
            all.push(el);
          }
        };
        walk(document, 0);
        const host = all.find((el) => /declare-original-checkbox/.test(String(el.className || '')));
        const inp = host?.querySelector('input[type="checkbox"]');
        if (inp && inp.checked) return { already: true };
        const lbl = host?.querySelector('label.ant-checkbox-wrapper') || host;
        if (!lbl) return null;
        if (scroll) {
          try { lbl.scrollIntoView({ block: 'center', inline: 'center' }); } catch (_) {}
          return { scrolled: true };
        }
        const r = lbl.getBoundingClientRect();
        return { already: false, x: r.x, y: r.y, width: r.width, height: r.height };
      }, doScroll);

    const boxPos = await findBox(true);
    if (!boxPos) {
      warn(STEP, '表单里没找到 .declare-original-checkbox 控件 —— 发布前请人工勾选');
      return { ok: false, checked: null, status: 'unverified', reason: 'original_checkbox_not_found' };
    }
    if (boxPos.already) {
      log(STEP, '原创声明已勾选 ✓（already checked）');
      return { ok: true, checked: true, status: 'already_checked', reason: 'already_checked' };
    }

    const ticked = await clickVerified(page, {
      locate: async () => {
        const b = await findBox(false);
        return b && !b.already ? b : null;
      },
      settleMs: 500,
      want: { cls: 'ant-checkbox-wrapper' },
      shadow: true,
      label: '勾选视频号「声明原创」',
      log: (_tag, msg) => log(STEP, msg),
    });
    if (!ticked.ok) {
      warn(STEP, `「声明原创」没勾上（${ticked.why}）—— 发布前请人工勾选`);
      const afterClickFail = await readOriginalChecked();
      if (afterClickFail.marker) {
        return { ok: true, checked: true, status: 'applied', reason: afterClickFail.marker };
      }
      return {
        ok: false,
        checked: afterClickFail.found ? false : null,
        status: afterClickFail.found ? 'failed' : 'unverified',
        reason: `original_click_failed:${ticked.why || 'unknown'}`,
      };
    }
    await humanDelay(1200, 1800, STEP);

    // 弹层内：① 先勾「我已阅读并同意《原创声明须知》和《使用条款》」checkbox → ② 点确认「声明原创 / 确定 / 同意」
    const agreeRes = await page.evaluate(() => {
      const all = [];
      const walk = (root, depth) => {
        if (!root || depth > 12) return;
        let list = [];
        try { list = root.querySelectorAll('*'); } catch (_) { return; }
        for (const el of list) {
          if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
          all.push(el);
        }
      };
      walk(document, 0);
      const dialogs = all.filter((el) => {
        const r = el.getBoundingClientRect();
        const t = el.textContent || '';
        return r.width > 280 && r.height > 140 && r.width < 1100 && /原创声明须知|我已阅读并同意/.test(t);
      });
      dialogs.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const dlg = dialogs[0];
      if (!dlg) return { hasModal: false };
      // 找到最外层 .weui-desktop-dialog（绝不能用 [class*="dialog"]，否则会停在 .weui-desktop-dialog__bd 内部漏掉 footer 按钮！）
      const fullDlg = dlg.closest('.weui-desktop-dialog') || dlg.parentElement || dlg;
      const agreeInp = fullDlg.querySelector('input.ant-checkbox-input, input[type="checkbox"]');
      const agreeLbl = agreeInp?.closest('label.ant-checkbox-wrapper') || agreeInp;
      let checkedAgree = false;
      if (agreeInp && !agreeInp.checked) {
        (agreeLbl || agreeInp).click();
        checkedAgree = true;
      } else if (agreeInp?.checked) {
        checkedAgree = true;
      }
      return { hasModal: true, checkedAgree };
    });

    if (agreeRes?.hasModal) {
      log(STEP, `原创声明协议弹窗：阅读同意已勾=${agreeRes.checkedAgree}`);
      await humanDelay(500, 800, STEP);
      // 点击外层 .weui-desktop-dialog 里的确认按钮（BUTTON.weui-desktop-btn_primary「声明原创」）
      const confirmBtn = await page.evaluate(() => {
        const all = [];
        const walk = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
            all.push(el);
          }
        };
        walk(document, 0);
        const dialogs = all.filter((el) => {
          const r = el.getBoundingClientRect();
          const t = el.textContent || '';
          return r.width > 280 && r.height > 140 && r.width < 1100 && /原创声明须知|我已阅读并同意/.test(t);
        });
        dialogs.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        const fullDlg = dialogs[0]?.closest('.weui-desktop-dialog') || dialogs[0]?.parentElement || dialogs[0];
        if (!fullDlg) return null;
        const btn = [...fullDlg.querySelectorAll('button, .weui-desktop-btn')].find((b) => {
          const t = (b.textContent || '').trim();
          const r = b.getBoundingClientRect();
          return /^(声明原创|确定|同意|确认)$/.test(t) && !b.disabled && r.width > 30 && r.height > 18;
        });
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center', inline: 'center' });
        const r = btn.getBoundingClientRect();
        return { text: btn.textContent.trim(), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
      if (confirmBtn) {
        await page.mouse.click(confirmBtn.x, confirmBtn.y, { label: `确认视频号「${confirmBtn.text}」` });
        await humanDelay(900, 1400, STEP);
        // 等待协议弹窗真正关闭（若还在则补一记 DOM click 兜底，绝不留遮罩挡住正文框）
        for (let g = 0; g < 4; g++) {
          const stillOpen = await page.evaluate(() => {
            const all = [];
            const walk = (root, depth) => {
              if (!root || depth > 12) return;
              let list = [];
              try { list = root.querySelectorAll('*'); } catch (_) { return; }
              for (const el of list) {
                if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
                all.push(el);
              }
            };
            walk(document, 0);
            const dlg = all.find((el) => el.getBoundingClientRect().width > 280 && /原创声明须知|我已阅读并同意/.test(el.textContent || ''))?.closest('.weui-desktop-dialog');
            if (!dlg || dlg.getBoundingClientRect().width <= 0) return false;
            const b = [...dlg.querySelectorAll('button')].find((x) => /^(声明原创|确定|同意)$/.test((x.textContent || '').trim()) && !x.disabled);
            if (b) b.click();
            return true;
          }).catch(() => false);
          if (!stillOpen) break;
          await humanDelay(600, 900, STEP);
        }
        log(STEP, `已点协议弹窗「${confirmBtn.text}」并关闭弹窗 ✓`);
      } else {
        warn(STEP, '原创声明弹窗未找到可用的确认按钮（可能同意框未勾稳）');
      }
    }

    // 勾选态硬证据：.declare-original-checkbox input[type=checkbox] checked
    const finalRead = await readOriginalChecked();
    const checked = finalRead.marker;
    if (checked) origOk = true;
    origDiag = checked || (finalRead.found ? 'checkbox_unchecked' : 'original_checkbox_not_found');
    if (origOk) {
      log(STEP, '原创声明已勾选 ✓（' + checked + '）');
      return { ok: true, checked: true, status: 'applied', reason: checked };
    }
    warn(STEP, '原创声明勾选未确认（' + origDiag + '）—— 发布前请人工确认');
    return {
      ok: false,
      checked: finalRead.found ? false : null,
      status: finalRead.found ? 'failed' : 'unverified',
      reason: origDiag,
    };
  } catch (e) {
    const msg = String(e?.message || e).slice(0, 120);
    warn(STEP, '原创声明步异常（' + msg + '）—— 发布前请人工勾选');
    return { ok: false, checked: null, status: 'unverified', reason: `original_error:${msg}` };
  }
}

/** 视频标注「含AI生成内容」（坑位⑨⑩）：定位标注行 → 点开 → 选项 → 回读 */
async function setVideoMark(page) {
  const row = await page.evaluate(() => {
    const wj = document.querySelector('wujie-app');
    const root = wj && wj.shadowRoot;
    const scope = root || document;
    const ph = scope.querySelector('input[placeholder*="视频标注"]');
    if (ph && ph.offsetParent !== null) {
      const r = ph.getBoundingClientRect();
      if (r.width > 10) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }
    return null;
  });
  let rowPos = row;
  if (!rowPos) {
    const ph2 = await deepPick(page, { cls: 'select-placeholder', text: '选择视频标注', exact: true, minW: 10 });
    if (ph2) {
      // 标注行常在视口底部之外 → 先滚进视口，再重新量坐标
      await page.evaluate(() => {
        const wj = document.querySelector('wujie-app');
        const root = wj && wj.shadowRoot;
        const scope = root || document;
        const el = [...scope.querySelectorAll('*')].find(
          (x) =>
            (x.className || '').toString().includes('select-placeholder') &&
            (x.textContent || '').trim() === '选择视频标注'
        );
        if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
      });
      await humanDelay(500, 1200, STEP);
      rowPos = await deepPick(page, { cls: 'select-placeholder', text: '选择视频标注', exact: true, minW: 10 });
    }
  }
  if (!rowPos) {
    // 兜底：取最靠下的 select-display（视频标注在表单最底部）
    const hits = await deepQuery(page, { cls: 'select-display', minW: 10, minH: 1 });
    if (hits.length) {
      hits.sort((a, b) => a.y - b.y);
      rowPos = hits[hits.length - 1];
    }
  }
  if (!rowPos) throw new Error('「选择视频标注」下拉未找到');

  // 下拉渲染有延迟：点开后轮询等选项出现，未出现则再点行重试（最多 3 轮）
  let opt = null;
  for (let round = 0; round < 3 && !opt; round++) {
    await page.mouse.click(rowPos.x, rowPos.y, { label: '打开视频标注' });
    for (let i = 0; i < 5 && !opt; i++) {
      await humanDelay(900, 1600, STEP);
      opt = await deepPick(page, {
        cls: 'mark-tag-option',
        text: '含AI生成内容',
        exact: true,
        minW: 10,
      });
    }
  }
  if (!opt) throw new Error('「含AI生成内容」标注选项未找到（下拉未展开？）');

  // 选项可能在视口底部之外 → 滚动进视口后重新量坐标再点（坑位⑩）
  await page.evaluate(() => {
    const wj = document.querySelector('wujie-app');
    const root = wj && wj.shadowRoot;
    const scope = root || document;
    const el = [...scope.querySelectorAll('*')].find(
      (x) =>
        (x.className || '').toString().includes('mark-tag-option') &&
        (x.textContent || '').trim() === '含AI生成内容'
    );
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
  });
  await humanDelay(500, 1200, STEP);
  const opt2 = await deepPick(page, {
    cls: 'mark-tag-option',
    text: '含AI生成内容',
    exact: true,
    minW: 10,
  });
  if (!opt2) throw new Error('滚动后「含AI生成内容」选项丢失');
  await page.mouse.click(opt2.x, opt2.y, { label: '勾选含AI生成内容' });
  await humanDelay(1400, 2400, STEP);

  const done = await deepReadText(page, 'select-display');
  log(
    STEP,
    done === '含AI生成内容'
      ? '视频标注：含AI生成内容 ✓'
      : `⚠ 视频标注状态异常（显示：${done}），请人工核对`
  );
}

// ══ Wave 5A-2 · 视频号 wujie-app.shadowRoot 共享控件（全部走 clickVerified）══════════

const SPH_LINK_MAP = {
  wechat_article: '公众号文章',
  red_envelope: '红包封面',
  sticker: '表情',
  '公众号文章': '公众号文章',
  '红包封面': '红包封面',
  '表情': '表情',
};

const sphClickAt = (page, pt, label, step = STEP, want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    shadow: true,
    center: true,
    settleMs: 120,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

async function clickBlankDescArea(page, step = STEP) {
  const pt = await page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const box = root.querySelector('.post-desc-box') || root.querySelector('.input-editor');
      if (!box) return null;
      const r = box.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return null;
      return { x: r.x + Math.min(20, r.width / 2), y: r.y + Math.min(12, r.height / 2), w: 24, h: 16 };
    })
    .catch(() => null);
  if (!pt) return false;
  await sphClickAt(page, pt, '点击空白描述区关闭浮层', step);
  return true;
}

/** 关闭位置筛选弹层（overlay 会拦截下方 link 点击；绝不二次点 .position-display-wrap） */
export async function closeShipinhaoLocationOverlay(page, step = STEP) {
  const isOpen = () =>
    page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const wrap = root.querySelector('.location-filter-wrap');
        if (!wrap) return false;
        if (wrap.style?.display === 'none') return false;
        const r = wrap.getBoundingClientRect ? wrap.getBoundingClientRect() : { width: 1, height: 1 };
        return r.width > 0 && r.height > 0;
      })
      .catch(() => false);
  if (!(await isOpen())) return true;
  await clickBlankDescArea(page, step);
  await new Promise((r) => setTimeout(r, 200));
  return !(await isOpen());
}

/**
 * 视频号定时发表 cancel-only 只读校验（Wave 4P-3 §1.1）：
 *   切「定时」label → 校验 input[value="1"].checked 与「请选择发表时间」挂载 → 点开日历面板
 *   → 切回「不定时」label（Escape 无效！）→ 校验 input[value="0"].checked 且 picker 卸载。
 */
export async function verifyShipinhaoSchedule(page, { step = STEP, timeoutMs = 4000, intervalMs = 150 } = {}) {
  const readRadios = () =>
    page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const wrap = root.querySelector('.post-time-wrap');
        if (!wrap) return null;
        const labs = [...wrap.querySelectorAll('.weui-desktop-radio-group > label.weui-desktop-form__check-label, label.weui-desktop-form__check-label')];
        const info = (val) => {
          const l = labs.find((el) => el.querySelector(`input[value="${val}"]`));
          if (!l) return null;
          l.scrollIntoView && l.scrollIntoView({ block: 'center' });
          const inp = l.querySelector(`input[value="${val}"]`);
          const r = l.getBoundingClientRect();
          return {
            checked: Boolean(inp?.checked),
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            w: Math.max(r.width, 24),
            h: Math.max(r.height, 18),
          };
        };
        const inp = wrap.querySelector('input.weui-desktop-form__input[placeholder="请选择发表时间"]') || root.querySelector('input.weui-desktop-form__input[placeholder="请选择发表时间"]');
        const ir = inp?.getBoundingClientRect?.();
        const panel = root.querySelector('.weui-desktop-picker__panel');
        const pr = panel?.getBoundingClientRect?.();
        return {
          off: info('0'),
          on: info('1'),
          pickerVisible: Boolean(inp && ir && ir.width > 0 && ir.height > 0),
          pickerPt: inp && ir && ir.width > 0 ? { x: ir.x + ir.width / 2, y: ir.y + ir.height / 2, w: Math.max(ir.width, 40), h: Math.max(ir.height, 20) } : null,
          defaultAt: inp ? String(inp.value || '').trim() : '',
          panelVisible: Boolean(panel && (!pr || (pr.width > 0 && pr.height > 0))),
        };
      })
      .catch(() => null);

  let toggled = false;
  let defaultAt = '';
  let panelOpened = false;
  try {
    const st0 = await readRadios();
    if (!st0?.on || !st0?.off) return { ok: false, status: 'unverified', reason: 'schedule_radio_not_found' };
    if (!st0.on.checked) {
      await sphClickAt(page, st0.on, '切换视频号定时发表(只读校验)', step);
      toggled = true;
    }
    const deadline = Date.now() + timeoutMs;
    let st1 = await readRadios();
    while (Date.now() < deadline && !(st1?.on?.checked && st1?.pickerVisible)) {
      await new Promise((r) => setTimeout(r, intervalMs));
      st1 = await readRadios();
    }
    if (!st1?.on?.checked || !st1?.pickerVisible) {
      return { ok: false, status: 'unverified', reason: 'schedule_picker_not_mounted' };
    }
    defaultAt = st1.defaultAt;
    if (st1.pickerPt) {
      await sphClickAt(page, st1.pickerPt, '展开视频号定时日历面板', step);
      const pDeadline = Date.now() + Math.min(timeoutMs, 2000);
      while (Date.now() < pDeadline) {
        const sn = await readRadios();
        if (sn?.panelVisible) {
          panelOpened = true;
          break;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    }
    // 必须点「不定时」label 卸载 picker 并恢复 value="0"（Escape 无效！）
    const stBack = await readRadios();
    if (stBack?.off) await sphClickAt(page, stBack.off, '恢复视频号不定时', step);
    const rDeadline = Date.now() + timeoutMs;
    let reverted = false;
    let pickerGone = false;
    while (Date.now() < rDeadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const sn = await readRadios();
      if (sn?.off?.checked && !sn?.pickerVisible) {
        reverted = true;
        pickerGone = true;
        break;
      }
    }
    const ok = Boolean(defaultAt && reverted && pickerGone);
    return {
      ok,
      status: ok ? 'verified_readonly' : 'unverified',
      defaultAt,
      panelOpened,
      reverted,
      pickerGone,
      reason: ok ? '' : 'schedule_not_restored_to_immediate',
    };
  } finally {
    if (toggled) {
      const sn = await readRadios();
      if (sn?.off && !sn.off.checked) {
        await sphClickAt(page, sn.off, '兜底恢复视频号不定时', step).catch(() => {});
      }
    }
  }
}

/** 视频号 #话题 chip（Wave 4P-3 §1.3）：回读 span.hl.topic[data-type="topic"] */
export async function setShipinhaoTags(page, tags, { step = STEP, timeoutMs = 2500 } = {}) {
  if (!Array.isArray(tags)) return { ok: false, status: 'failed', reason: 'tags_array_expected' };
  const list = tags.map((t) => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  if (!list.length) return { ok: true, status: 'already_matched', chips: [] };

  const editor = await page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const ed = root.querySelector('.post-desc-box > div.input-editor[contenteditable="true"], div.input-editor');
      if (!ed) return null;
      ed.scrollIntoView && ed.scrollIntoView({ block: 'center' });
      const r = ed.getBoundingClientRect();
      return { x: r.x + Math.min(40, r.width / 2), y: r.y + Math.min(20, r.height / 2), w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
    })
    .catch(() => null);
  if (!editor) return { ok: false, status: 'unverified', reason: 'desc_editor_not_found' };

  await sphClickAt(page, editor, '聚焦视频号描述框添加话题', step);
  for (const tag of list) {
    if (page.keyboard?.insertText) await page.keyboard.insertText(`#${tag} `);
    else if (page.keyboard?.type) await page.keyboard.type(`#${tag} `);
    await new Promise((r) => setTimeout(r, 150));
  }
  const deadline = Date.now() + timeoutMs;
  let chips = [];
  while (Date.now() < deadline) {
    chips = await page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const ed = root.querySelector('.post-desc-box > div.input-editor[contenteditable="true"], div.input-editor');
        if (!ed) return [];
        return [...ed.querySelectorAll('span.hl.topic[data-type="topic"]')].map((s) => String(s.textContent || '').trim());
      })
      .catch(() => []);
    if (list.every((t) => chips.some((c) => c === `#${t}` || c.includes(t)))) {
      return { ok: true, status: 'applied', chips };
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return { ok: false, status: 'unverified', reason: 'topic_chips_not_verified', chips };
}

/** 视频号真实位置搜索（Wave 4P-3 §1.4）：绝不二次点 .position-display-wrap 关闭 */
export async function setShipinhaoLocation(page, location, { step = STEP, timeoutMs = 4000, intervalMs = 150 } = {}) {
  const want = String(location || '').trim();
  if (!want) return { ok: true, status: 'already_matched', skipped: true };

  const trig = await page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const el = root.querySelector('.post-position-wrap .position-display-wrap, .position-display');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 20) };
    })
    .catch(() => null);
  if (!trig) return { ok: false, status: 'unverified', reason: 'location_trigger_not_found' };

  try {
    await sphClickAt(page, trig, '展开视频号位置选择器', step);
    const waitDeadline = Date.now() + timeoutMs;
    let searchPt = null;
    while (Date.now() < waitDeadline) {
      searchPt = await page
        .evaluate(() => {
          const root = document.querySelector('wujie-app')?.shadowRoot || document;
          const inp = root.querySelector('input.weui-desktop-form__input[placeholder="搜索附近位置"]');
          const btn = root.querySelector('.location-filter-wrap .weui-desktop-search__btn, .weui-desktop-search__btn');
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          const br = btn?.getBoundingClientRect?.();
          return {
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
            w: Math.max(r.width, 40),
            h: Math.max(r.height, 20),
            btnPt: btn && br && br.width > 0 ? { x: br.x + br.width / 2, y: br.y + br.height / 2, w: Math.max(br.width, 20), h: Math.max(br.height, 20) } : null,
          };
        })
        .catch(() => null);
      if (searchPt) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (!searchPt) return { ok: false, status: 'unverified', reason: 'location_search_input_not_found' };

    await sphClickAt(page, searchPt, '聚焦位置搜索框', step);
    await page.keyboard?.press?.('Control+a').catch(() => {});
    await page.keyboard?.press?.('Backspace').catch(() => {});
    if (page.keyboard?.insertText) await page.keyboard.insertText(want);
    else if (page.keyboard?.type) await page.keyboard.type(want);
    if (searchPt.btnPt) await sphClickAt(page, searchPt.btnPt, '搜索位置', step);

    const optDeadline = Date.now() + timeoutMs;
    let opt = null;
    while (Date.now() < optDeadline) {
      opt = await page
        .evaluate((q) => {
          const root = document.querySelector('wujie-app')?.shadowRoot || document;
          const items = [...root.querySelectorAll('.location-filter-wrap .common-option-list-wrap .location-item, .location-item')];
          if (!items.length) return null;
          const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
          const exact = items.find((i) => norm(i.querySelector('.name')?.textContent || i.textContent) === norm(q));
          const partial = items.find((i) => norm(i.textContent).includes(norm(q)));
          const hit = exact || partial;
          if (!hit) return null;
          hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          const name = String(hit.querySelector('.name')?.textContent || hit.textContent || '').trim();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24), name };
        }, want)
        .catch(() => null);
      if (opt) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (!opt) return { ok: false, status: 'unverified', reason: 'location_candidate_not_found' };
    await sphClickAt(page, opt, '选择视频号位置', step);
    await new Promise((r) => setTimeout(r, 200));
    const actual = await page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const el = root.querySelector('.post-position-wrap .position-display-wrap .location-name, .post-position-wrap .position-display-wrap, .position-display');
        return String(el?.textContent || '').replace(/\s+/g, ' ').trim();
      })
      .catch(() => '');
    const ok = Boolean(actual && (actual.includes(want) || actual.includes(opt.name)));
    return { ok, status: ok ? 'applied' : 'unverified', actual, reason: ok ? '' : 'location_readback_mismatch' };
  } finally {
    await closeShipinhaoLocationOverlay(page, step).catch(() => {});
  }
}

/** 视频号链接（Wave 4P-3 §1.5）：先关闭 location overlay，再选链接并回读 .choosen-link-wrap */
export async function setShipinhaoLink(page, linkValue, { step = STEP, timeoutMs = 3000, intervalMs = 150 } = {}) {
  const raw = String(linkValue || '').trim();
  const label = SPH_LINK_MAP[raw];
  if (!label) {
    // External URLs cannot be attached via Shipinhao's official link picker (only wechat_article / red_envelope / sticker).
    // Record as unverified so report.unverified reflects the platform limitation honestly instead of a driver crash.
    const status = /^https?:\/\//i.test(raw) ? 'unverified' : 'failed';
    return { ok: false, status, reason: `unknown_link_type:${raw}` };
  }

  // 先确保 location 浮层关闭（overlay 会拦截 link 点击！）
  await closeShipinhaoLocationOverlay(page, step);

  const trig = await page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const el = root.querySelector('.post-link-wrap .link-display-wrap, .link-display-wrap');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 20) };
    })
    .catch(() => null);
  if (!trig) return { ok: false, status: 'unverified', reason: 'link_trigger_not_found' };

  await sphClickAt(page, trig, '展开视频号链接选项', step);
  const optDeadline = Date.now() + timeoutMs;
  let opt = null;
  while (Date.now() < optDeadline) {
    opt = await page
      .evaluate((want) => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const items = [...root.querySelectorAll('.link-list-options .link-option-item, .link-option-item')];
        const hit = items.find((el) => String(el.textContent || '').replace(/\s+/g, '').includes(want));
        if (!hit) return null;
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24) };
      }, label)
      .catch(() => null);
    if (opt) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (!opt) return { ok: false, status: 'unverified', reason: `link_option_not_found:${label}` };

  await sphClickAt(page, opt, `选择视频号链接:${label}`, step);
  const readDeadline = Date.now() + timeoutMs;
  let actual = '';
  while (Date.now() < readDeadline) {
    actual = await page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const el = root.querySelector('.post-link-wrap .choosen-link-wrap, .choosen-link-wrap');
        return String(el?.textContent || '').replace(/\s+/g, ' ').trim();
      })
      .catch(() => '');
    if (actual.includes(label)) return { ok: true, status: 'applied', actual };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, status: 'unverified', reason: 'link_readback_mismatch', actual };
}

/** 视频号活动（Wave 4P-3 §1.6）：找不到诚实报 activity_not_found 并点空白描述区关闭 */
export async function setShipinhaoActivity(page, activity, { step = STEP, timeoutMs = 3000, intervalMs = 150 } = {}) {
  const want = String(activity || '').trim();
  if (!want) return { ok: true, status: 'already_matched', skipped: true };

  const trig = await page
    .evaluate(() => {
      const root = document.querySelector('wujie-app')?.shadowRoot || document;
      const el = root.querySelector('.post-activity-wrap .activity-display-wrap, .activity-display-wrap');
      if (!el) return null;
      el.scrollIntoView && el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 20) };
    })
    .catch(() => null);
  if (!trig) return { ok: false, status: 'unverified', reason: 'activity_trigger_not_found' };

  try {
    await sphClickAt(page, trig, '展开视频号活动选择器', step);
    const inpPt = await page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        const inp = root.querySelector('.activity-filter-wrap input[placeholder="搜索活动"], input[placeholder="搜索活动"]');
        if (!inp) return null;
        const r = inp.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 20) };
      })
      .catch(() => null);
    if (inpPt) {
      await sphClickAt(page, inpPt, '聚焦活动搜索框', step);
      await page.keyboard?.press?.('Control+a').catch(() => {});
      await page.keyboard?.press?.('Backspace').catch(() => {});
      if (page.keyboard?.insertText) await page.keyboard.insertText(want);
      else if (page.keyboard?.type) await page.keyboard.type(want);
    }

    const optDeadline = Date.now() + timeoutMs;
    let opt = null;
    while (Date.now() < optDeadline) {
      opt = await page
        .evaluate((q) => {
          const root = document.querySelector('wujie-app')?.shadowRoot || document;
          const items = [...root.querySelectorAll('.activity-filter-wrap .common-option-list-wrap .option-item')];
          const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
          const hit = items.find((el) => {
            const t = norm(el.textContent);
            if (!t) return false;
            if (q !== '不参与活动' && t === '不参与活动') return false;
            return t === norm(q) || t.includes(norm(q));
          });
          if (!hit) return null;
          hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 40), h: Math.max(r.height, 24), text: String(hit.textContent || '').trim() };
        }, want)
        .catch(() => null);
      if (opt) break;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    if (!opt) return { ok: false, status: 'unverified', reason: 'activity_not_found' };
    await sphClickAt(page, opt, `选择视频号活动:${opt.text}`, step);
    await new Promise((r) => setTimeout(r, 150));
    const actual = await page
      .evaluate(() => {
        const root = document.querySelector('wujie-app')?.shadowRoot || document;
        return String(root.querySelector('.post-activity-wrap .activity-display-wrap')?.textContent || '').trim();
      })
      .catch(() => '');
    return { ok: true, status: 'applied', actual: actual || opt.text };
  } finally {
    await clickBlankDescArea(page, step).catch(() => {});
  }
}
