// lib/longform-browser.mjs — 长文线**浏览器通道**的共用骨架
//
// ── 覆盖哪些平台 ──────────────────────────────────────────────────────
//   zhihu-article    知乎专栏文章
//   bilibili-opus    B站**专栏文章**（不是 opus 动态图文 —— 那是另一张表单）
//
// 这两个平台的表单**形态完全不同**（不同的编辑器、不同的槽位、不同的坑），
// 所以平台脚本是**两个独立文件**；但「开空间 → 填标题 → 粘正文 → 回读校验 →
// 停在发布前 → 交还控制权」这条**骨架**是同一套，抄两份必然漂移 → 抽在这里。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · **绝不点击「发布 / 发送 / 发表 / 投稿」**。本文件只**找到**它、报告它在，
//     然后 handOff 把浏览器交还给用户 —— 最后一击由人点。
//   · **绝不自动登录 / 过验证码 / 2FA**。检测到登录墙 → 停下并报错，让人手动处理。
//   · **绝不替用户猜业务字段**（专栏 / 分区 / 领域 / 合集）→ 找不到就跳过 + 告警。
//   · 填单前只拦**机器能查**的错；内容与视觉审核放在用户点发布之前。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  readArgs,
  requireArg,
  log,
  warn,
  fail,
  humanDelay,
  waitFor,
  shot,
  openSpaceAuto,
  getPage,
  closeStalePages,
  materialGuard,
  abs,
  slash,
  result,
  pickFileWithRetry,
  runDriver,
  markSideEffect,
  createSlotFinisher,
} from './runtime.mjs';
import * as cfg from './config.mjs';
import { assertAutoAllowed } from './platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from './ledger.mjs';
import { extractImgSrcs, charLen } from './longform.mjs';
import { pasteHtml, readEditorState, findInput, fillTitle } from './paste-html.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from './driver-contract.mjs';

/**
 * 空间名：ASCII 安全（投递单 id 可能带中文）+ 内容键短哈希（不同期不撞名）。
 * ⚠️ 与 06_tools/publish-all.mjs 的 safeId 规则**保持一致** —— 两边算出不同名字，
 *    编排层的「换空间名重试」就会失灵。
 */
export function safeSpaceName(prefix, platform, contentKey) {
  const key = String(contentKey || '').trim();
  const safe = key.replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 28);
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 6);
  return prefix + '-' + platform + '-' + safe + '-' + hash;
}

/**
 * 正文的纯文本长度（去掉标签后的字数）—— **兜底口径**。
 *
 * ⚠️ 这个口径**不精确**，别拿它当校验基准：
 *    用正则剥标签时，英文原文里出现的 `<`（比如 "a < 3"）会被当成标签开头，
 *    连带吞掉后面一段真文字 → 期望值虚高 ~14%（实测 33969 vs 实际 29236）。
 *    浏览器对 `<` 的处理与正则不同（`<3` 不是标签，会当普通文字显示）。
 * → 真要校验，用 `browserTextLen(page, html)`：**让浏览器自己解析一遍**，
 *    得到的 textContent 才是编辑器的同口径真相。
 */
export function htmlTextLen(html) {
  const t = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    // ⚠️ 剥标签时**不插空格**：与编辑器的 textContent 保持同口径
    //    （插了空格会多出「块数」个字符 → 比例算不准）
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return charLen(t);
}

/**
 * 在一组候选选择器里找**可见的正文编辑器**。
 * @returns {Promise<string>} 命中的选择器
 */
export async function findEditor(page, sels, o = {}) {
  const step = o.step || 'editor';
  const hit = await waitFor(
    async () => {
      for (const sel of sels) {
        const st = await page
          .evaluate((s) => {
            const el = document.querySelector(s);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
          }, sel)
          .catch(() => null);
        if (st && st.w > 50 && st.h > 20) return sel;
      }
      return null;
    },
    {
      timeout: o.timeout || 30000,
      interval: 700,
      step,
      hint: '编辑器选择器全部落空（页面改版？）',
    }
  );
  return hit;
}

/** 找一个文案完全匹配、且可见可点的元素 → 返回坐标 */
export async function findClickable(page, texts, o = {}) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('div[role=button]'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
      ];
      for (const t of list) {
        const hit = els.find((e) => {
          const s = (e.textContent || '').trim();
          if (s !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 10 && r.height > 5;
        });
        if (hit) {
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
        }
      }
      return null;
    }, texts)
    .catch(() => null);
}

/**
 * 让**浏览器自己**解析一遍 HTML，取它的 textContent 长度。
 *
 * 为什么不用正则剥标签：见 htmlTextLen 的注释 —— 正则会多算 ~14%，
 * 拿它当校验基准会把「粘对了」判成「粘不进去」。
 *
 * @returns {Promise<number>} 文本字数（去空白）
 */
export async function browserTextLen(page, html) {
  try {
    const n = await page.evaluate((h) => {
      const d = document.createElement('div');
      d.innerHTML = h;
      return (d.textContent || '').replace(/\s+/g, '').length;
    }, html);
    return Number(n) || 0;
  } catch {
    return 0;
  }
}

/**
 * 判读回值是不是「平台按 UTF-16 单元截断」了期望值（R9 D-15a）。
 * 判据：读回值非空、比期望短、且是期望的 **UTF-16 前缀**（want.startsWith(got)）——
 *   值确实填进去了、被平台掐头去尾留了前段，这正是输入框按长度截断的签名
 *   （R9 case 15 实测：30 码点/32 单元标题 → 页面读回 30 单元）。
 * 读回为空 / 前缀都不匹配 → 不是截断，返回 null（调用方按「框架没接住值」处理）。
 *
 * @param {string} expected 期望填入的标题
 * @param {string} readback 页面读回值
 * @returns {{gotUnits:number, wantUnits:number, cut:number}|null} null = 不是平台截断
 */
export function classifyTitleTruncation(expected, readback) {
  const got = String(readback || '').trim();
  const want = String(expected || '').trim();
  if (!got || got.length >= want.length) return null;
  if (!want.startsWith(got)) return null;
  return { gotUnits: got.length, wantUnits: want.length, cut: want.length - got.length };
}

/**
 * RT-D16（r11-13 实测）：头条编辑器会把同一张正文图复制成 N 个同 src 节点 ——
 * inline_images 的 actual 按**唯一 src** 计数（N 个同 src 记 1），否则 expected 1 /
 * actual 2 全是噪音；原始节点数保留进证据（raw_nodes），不丢平台行为的痕迹。
 *
 * @param {string[]} srcs 全部 img src（可含 data URI）
 * @returns {{unique:string[], raw:number}} unique 去重后的 src 列表，raw 原始节点数
 */
export function dedupeInlineSrcs(srcs) {
  const list = Array.isArray(srcs) ? srcs.filter(Boolean) : [];
  return { unique: [...new Set(list)], raw: list.length };
}

/**
 * R11-D6：正文 `<img>` 最终 src 回读（轮询等平台把 data URI 换成平台 CDN/图床 src）。
 *
 * 背景（R11-13/14/15 实测）：头条/抖音长文把 data URI 粘入后由平台异步转存（头条实测
 * ~10s 换 CDN src），知乎/B站专栏/公众号粘入时已是图床或转存地址（无需等）。旧驱动只
 * 打「图 N 张（已加载 N）」不打最终 src → GIF 转存后是否保动画无法留证（R10 格式契约
 * 只有离线 warning，没有 live 断言）。现在把编辑器里每张图的最终 src 读出来进清单证据。
 *
 * RT-D15（r11-15 实测：B站专栏 15s 后仍 data URI）：除 src 外同时读节点上的
 * `data-imagebed` / `data-src` 属性（平台转存前的图床对账证据），data URI 滞留时
 * 至少留下「节点里记了什么」的痕迹，供人工判断是否平台尚未转存完。
 *
 * 读不到编辑器 / 超时后仍有 data URI → 如实返回（调用方记 unverified，不假清）。
 *
 * @returns {{srcs:string[], dataUris:string[], waitedMs:number,
 *            nodes:Array<{src:string, dataImagebed:string, dataSrc:string}>}}
 *          srcs/nodes 已截断到 120 字符（证据留档用）
 */
export async function readInlineImageSrcs(page, o = {}) {
  const sel = Array.isArray(o.editorSel) ? o.editorSel[0] : o.editorSel;
  const timeoutMs = Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 15000;
  const intervalMs = Number(o.intervalMs) > 0 ? Number(o.intervalMs) : 1500;
  const t0 = Date.now();
  const readOnce = async () => {
    try {
      return await page.evaluate((s) => {
        const ed = document.querySelector(s);
        if (!ed) return null;
        const imgs = [...ed.querySelectorAll('img')];
        const srcs = imgs.map((el) => String(el.getAttribute('src') || '')).filter(Boolean);
        return { srcs, dataCount: srcs.filter((u) => /^(data:|blob:)/i.test(u)).length };
      }, sel);
    } catch {
      return null;
    }
  };
  let last = (await readOnce()) || { srcs: [], dataCount: 0 };
  // 只在有 data URI 残留时轮询（图床/CDN 直链平台无需等转存）
  if (last.dataCount > 0) {
    for (;;) {
      if (Date.now() - t0 >= timeoutMs) break;
      await new Promise((r) => setTimeout(r, intervalMs));
      const cur = await readOnce();
      if (cur) last = cur;
      if (last.dataCount === 0) break;
    }
  }
  const trunc = (u) => (u.length > 120 ? u.slice(0, 117) + '...' : u);
  // 节点级证据（RT-D15）：src 之外再抓 data-imagebed / data-src —— data URI 滞留时的对账线索
  let nodes = [];
  try {
    const raw = await page.evaluate((s) => {
      const ed = document.querySelector(s);
      if (!ed) return [];
      return [...ed.querySelectorAll('img')].map((el) => {
        const attrs = {};
        if (el.attributes) {
          for (const a of el.attributes) {
            if (a && a.name) attrs[a.name] = String(a.value || '');
          }
        }
        return {
          src: String(el.getAttribute('src') || ''),
          dataImagebed: String(el.getAttribute('data-imagebed') || ''),
          dataSrc: String(el.getAttribute('data-src') || ''),
          attrs,
        };
      });
    }, sel);
    if (Array.isArray(raw)) nodes = raw; // 读回不是数组（选择器变了/页面异常）→ 如实空表，不猜
  } catch {
    nodes = [];
  }
  const truncAttrs = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) out[k] = trunc(String(v || ''));
    return out;
  };
  return {
    srcs: last.srcs.map(trunc),
    dataUris: last.srcs.filter((u) => /^(data:|blob:)/i.test(u)).map(trunc),
    nodes: nodes.map((n) => ({
      src: trunc(n.src),
      dataImagebed: trunc(n.dataImagebed || ''),
      dataSrc: trunc(n.dataSrc || ''),
      attrs: truncAttrs(n.attrs),
    })),
    waitedMs: Date.now() - t0,
  };
}

/**
 * 长文线浏览器通道的完整流程。
 *
 * @param {object} o
 * @param {string} o.platform      平台 key（wechat-article 不走这里）
 * @param {string} o.url           编辑器 URL
 * @param {string} o.stalePattern  清理遗留页用的 URL 正则
 * @param {Array}  o.editorSel     编辑器候选选择器（按优先级）
 * @param {Array}  o.titlePh       标题框候选 placeholder 关键字
 * @param {Array}  o.publishTexts  「发布」按钮候选文案（**只找，不点**）
 * @param {string} [o.cover]       封面文件（可选）
 * @param {boolean} [o.coverOptional] 封面找不到槽位时只告警（知乎专栏封面可不传）
 * @param {Array}  [o.optionalFields] 业务字段（专栏/分区…）—— 找不到就跳过 + 告警
 * @param {Function} [o.checkMaterial] 物料预检钩子：开浏览器空间**之前**调用 ({ args, job, html, expectImgs, STEP })，
 *                                    抛错 = 物料不合格，整单停手（不占空间、不留半截草稿）
 * @param {Function} [o.pasteBody] 自定义正文填充钩子 ({ page, task, args, job, html, expectChars, expectImgs, editorSel, STEP })，
 *                                返回 { ok, state, risks? }（知乎专栏文章用：platforms/zhihu-article.mjs 的 pasteZhihuBody）；
 *                                risks（风险清单条目）由运行器并进这个槽位的核验清单
 * @param {Function} [o.onAfterBody] 正文粘完之后、发布之前的钩子（封面等）
 */
export function runLongformBrowser(o) {
  // 驱动统一入口：中途抛错也写出 status:'error' 的结果（带失败归类和副作用等级）
  return runDriver(() => doRunLongformBrowser(o), { step: o.platform });
}

async function doRunLongformBrowser(o) {
  const STEP = o.platform;
  assertAutoAllowed(o.platform);

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  const source = job?.source_id || requireArg(args, 'source', '源 id（sources.yaml，如 translation）');
  const contentKey = job?.content_key || args.contentKey || args['content-key'];
  if (!contentKey) throw new Error('[args] 缺少必填参数 contentKey');
  const slotName = job?.slot || args.slot || o.platform;
  const deliveryId = job?.delivery_id || args.delivery;
  if (job?.fields?.body_file && !args.bodyFile) {
    args.bodyFile = path.isAbsolute(job.fields.body_file)
      ? job.fields.body_file
      : path.join(path.dirname(path.dirname(job.job_file)), job.fields.body_file);
  }
  if (job?.fields?.title !== undefined && args.title === undefined) args.title = job.fields.title;
  if (job?.assets?.cover && !args.cover) args.cover = job.assets.cover;
  if (job?.assets?.media_dir && !args.mediaDir && !args.imgDir) {
    args.mediaDir = job.assets.media_dir;
    args.imgDir = job.assets.media_dir;
  }
  if (job?.fields?.ai_generated !== undefined && args.aiGenerated === undefined) args.aiGenerated = job.fields.ai_generated;
  if (job?.fields?.crosspost_weitoutiao !== undefined && args.crosspostWeitoutiao === undefined) {
    args.crosspostWeitoutiao = job.fields.crosspost_weitoutiao;
  }
  if (job?.fields?.digest !== undefined && args.digest === undefined) args.digest = job.fields.digest;
  if (job?.fields?.source_url !== undefined && args.sourceUrl === undefined) args.sourceUrl = job.fields.source_url;
  if (job?.fields?.collection !== undefined && args.collection === undefined) args.collection = job.fields.collection;
  // R11（R11-02）：作者字段转正（wechat.article 编辑器 input#author，内容元数据非业务字段）。
  // schema wechat.article.author 已转 optional，这里补 job→args 映射（驱动 wechat-article-browser
  // 的 onAfterBody 读 args.author 填框并回读）。
  if (job?.fields?.author !== undefined && args.author === undefined) args.author = job.fields.author;
  // R11（R11-06）：头条 cover_mode（单图/三图/无封面）转正后的 job→args 映射
  if (job?.fields?.cover_mode !== undefined && args.coverMode === undefined) args.coverMode = job.fields.cover_mode;
  // P1 表单字段（2026-12-21 合成轮固化的驱动能力；schema 里仍是 unsupported →
  // 现阶段只经手填 ScriptArgs 直跑，bundle 一旦显式带这些字段会被 bundle-validator 拦下，
  // 这里的映射只服务 job 契约将来把这些字段转正后的场景）：
  if (job?.fields?.visibility !== undefined && args.visibility === undefined) args.visibility = job.fields.visibility;
  if (job?.fields?.comment_enabled !== undefined && args.commentEnabled === undefined) args.commentEnabled = job.fields.comment_enabled;
  if (job?.fields?.featured_comment !== undefined && args.featuredComment === undefined) args.featuredComment = job.fields.featured_comment;
  if (job?.fields?.schedule_at !== undefined && args.scheduleAt === undefined) args.scheduleAt = job.fields.schedule_at;
  if (job?.fields?.location !== undefined && args.location === undefined) args.location = job.fields.location;
  if (job?.fields?.music !== undefined && args.music === undefined) args.music = job.fields.music;
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  // 防重复闸门（**在任何浏览器动作之前**）
  assertNotRepeated({
    source,
    contentKey,
    platform: slotName,
    delivery: deliveryId,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  log(STEP, '防重复检查通过（source=' + source + ', content_key=' + contentKey + '）');

  const bodyFile = abs(requireArg(args, 'bodyFile', '长文正文 HTML 文件'));
  if (!fs.existsSync(bodyFile)) throw new Error('正文文件不存在：' + bodyFile);
  const html = fs.readFileSync(bodyFile, 'utf8');
  const title = String(args.title || '').trim();
  if (!title) throw new Error('[args] 缺少 title（标题必填）');

  // 物料守卫：undefined/NaN 一律拒绝
  materialGuard(title + html, { step: STEP });

  const expectImgs = extractImgSrcs(html).length;
  // ⚠️ 期望字数要用**浏览器自己解析**（正则口径会虚高 ~14%，见 browserTextLen），
  //    所以要等 page 拿到之后才算 → 见下面「页面就绪」那一段。
  let expectChars = 0;

  // 平台脚本可以先验物料（正文图与本地图片文件对不对得上之类）：不合格就停在**开浏览器空间之前**，
  // 不占空间、不留半截草稿。钩子抛错 = 物料不合格。
  // （2026-12-22 加；首个使用者：知乎专栏文章的正文图，见 platforms/zhihu-article.mjs 的 planZhihuImages）
  if (o.checkMaterial) await o.checkMaterial({ args, job, html, expectImgs, STEP });

  // ── 空间 ────────────────────────────────────────────────────────────
  const spaceName = args.space || safeSpaceName(cfg.spacePrefix(), o.platform, contentKey);
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  log(STEP, 'spaceId=' + task.spaceId + '（独立空间，可与其他平台并行）');

  // 交割护栏：台账里这条已交割 → 不许重填
  const pending = handoffPending(args.delivery, args.slot || o.platform, source);
  if (pending) {
    throw new Error(
      '[交割护栏] 这条内容在本平台**已交割**（台账 status=' + pending.status +
        (pending.url ? ' ' + pending.url : '') + '），不能重新填单。' +
        '请先确认平台上那条要不要发；确需重发请显式传 allowRepeat=true。'
    );
  }

  // 清理遗留页：平台的「草稿恢复」会让旧内容在 reload 后复活混入新填单
  if (o.stalePattern) await closeStalePages(task, o.stalePattern, STEP);

  const page = await getPage(task, 'p1');

  // ── 打开编辑器 ──────────────────────────────────────────────────────
  // 平台脚本可以自己接管「怎么进编辑器」（有的平台要先点创作中心的入口）。
  if (o.openEditor) {
    await o.openEditor({ page, STEP });
  } else {
    await page.goto(o.url, { timeout: 60000 });
  }
  log(STEP, '已打开：' + (await page.url()));

  // 登录墙检测（**不自动登录**）
  const urlNow = await page.url();
  if (/login|signin|passport|passport\.weibo/i.test(urlNow)) {
    throw new Error(
      '未登录（跳到登录页：' + urlNow + '）\n' +
        '请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }

  // 期望字数：**让浏览器自己解析一遍**（正则剥标签会虚高 ~14%，见 browserTextLen）。
  // ⚠️ 必须在编辑器页**加载完之后**算 —— 2026-11-10 实测：新页上立即 evaluate 会静默失败
  //    → 回落到正则口径 33969（虚高）→ 字数闸门把粘好了的 29559 判成「没粘进去」→ 白跑一整轮重试。
  expectChars = await browserTextLen(page, html);
  if (!expectChars) {
    await humanDelay(1500, 2500, STEP);
    expectChars = await browserTextLen(page, html);
  }
  if (!expectChars) {
    expectChars = htmlTextLen(html);
    warn(STEP, 'browserTextLen 两次都失败 → 回落正则口径 ' + expectChars + ' 字（虚高 ~14%，字数闸门会偏严）');
  }
  log(
    STEP,
    '物料就绪：正文 ' + expectChars + ' 字 / ' + charLen(html) + ' 字符，' +
      expectImgs + ' 张图，标题「' + title + '」'
  );

  // ── 激活编辑器 ──────────────────────────────────────────────────────
  const editorSel = await findEditor(page, o.editorSel, { step: STEP });
  log(STEP, '编辑器选择器：' + editorSel);

  const edPos = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 200), y: r.y + Math.min(r.height / 2, 60) };
  }, editorSel);
  if (edPos) await page.mouse.click(edPos.x, edPos.y, { label: '聚焦正文编辑器' });
  await humanDelay(500, 1200, STEP);

  // ── 标题 ────────────────────────────────────────────────────────────
  const titleHit = await findInput(page, o.titlePh);
  if (!titleHit) {
    throw new Error(
      '找不到标题输入框（候选：' + o.titlePh.join(' / ') + '）—— 页面改版？' +
        '\n  → 人工在 ego lite 窗口里确认表单结构后再改选择器'
    );
  }
  // 平台截断识别（R9 D-15a）：读回值是期望值的 **UTF-16 前缀** → 值其实填进去了，
  // 是**平台按 UTF-16 单元数截断**（如抖音长文标题 30 单元上限；R9 case 15 实测：
  // 30 码点/32 UTF-16 的标题被截到 30 UTF-16，末尾丢 2 字）。这不是「框架没接住」，
  // 不能整槽中止 —— 否则其它已 applied 字段的清单全空（R9 实测教训）。
  // → 截断：记 failed(truncated_by_platform_utf16) 并继续填后续字段，人工决定改标题或接受；
  //   其它不一致（读回为空/半截/错值）才判「框架没接住值」并中止。
  let titleTruncated = null;
  const t = await fillTitle(page, titleHit.selector, title);
  if (!t.ok) {
    titleTruncated = classifyTitleTruncation(title, t.value);
    if (titleTruncated) {
      warn(
        STEP,
        `标题被**平台按 UTF-16 单元**截断：填入 ${titleTruncated.wantUnits} 单元，页面读回 ${titleTruncated.gotUnits} 单元（丢尾 ${titleTruncated.cut} 单元）。` +
          `值已进页面 —— 是平台截断，不是框架没接住。标题按「给了没落成原样」记进清单，` +
          `后续字段照常填；要原样标题请人工改短到 ${titleTruncated.gotUnits} 单元以内（或投递单换 ≤30 UTF-16 单元的标题）。`
      );
    } else {
      throw new Error('标题回读不一致（填的是 "' + t.value + '"）—— 框架没接住值，**没有**填进去');
    }
  }
  log(STEP, titleTruncated ? '标题已填（但被平台截断，见上）' : '标题已填并回读一致 ✓');

  // ── 正文（HTML 粘贴 + 回读校验）────────────────────────────────────
  // 平台编辑器的正文机制差异大（Draft.js 整篇粘 / TipTap 要按图片边界分段）：
  // 平台脚本可以传 pasteBody 钩子**自定义正文填充**，返回 {ok, state, risks?} 即可（risks 并进核验清单）；
  // 不传就走通用的「整篇 HTML 三策略粘贴」。
  let st;
  const pasteRisks = [];
  if (o.pasteBody) {
    const r = await o.pasteBody({ page, task, args, job, html, expectChars, expectImgs, editorSel, STEP });
    if (!r || !r.ok) {
      throw new Error(
        '正文没粘进去（平台自定义 pasteBody 失败）：\n' +
          ((r && r.tried) || [])
            .map((x) => '  · ' + x)
            .join('\n') +
          '\n  当前状态：' + JSON.stringify(r && r.state) +
          '\n  → 请人工在 ego lite 窗口里看一眼编辑器'
      );
    }
    st = r.state;
    if (Array.isArray(r.risks) && r.risks.length) pasteRisks.push(...r.risks);
  } else {
    const paste = await pasteHtml(page, editorSel, html, {
      expectChars,
      expectImgs,
      log: (m) => log(STEP, m),
      warn: (m) => warn(STEP, m),
    });
    if (!paste.ok) {
      throw new Error(
        '正文没粘进去（三条策略全试过）：\n' +
          (paste.tried || []).map((x) => '  · ' + x).join('\n') +
          '\n  当前状态：' + JSON.stringify(paste.state) +
          '\n  → 请人工在 ego lite 窗口里看一眼编辑器，判断是选择器变了还是平台不收 HTML 粘贴'
      );
    }
    st = paste.state;
  }
  log(STEP, '正文回读校验 ✓ 文字 ' + st.chars + ' 字，图 ' + st.imgs + ' 张（已加载 ' + st.imgsLoaded + '）');
  // 正文已经进了编辑器：从这一刻起页面是有内容的
  markSideEffect('draft');
  // ⚠️ **缺图告警按「源文有几张图」对账，不按编辑器里有几个 <img>**（2026-12-08 修）。
  //   微博头条文章编辑器会自己插**空的 <img> 占位**（src 是平台占位图，未加载）
  //   → 正文本来 0 张图，编辑器里却有 58 个 img 节点、0 个加载成功
  //   → 老口径报「58 张图没加载出来」，是**噪声**（文字 12039 字与源文一致，正文是好的）。
  //   真正要报的是：**源文有图、但有一张没加载出来** → 那张图要人工补。
  //   判定：源文图数 > 0，且编辑器里「加载成功的图」少于源文图数。
  const missingImgs = expectImgs > 0 ? Math.max(0, expectImgs - st.imgsLoaded) : 0;
  if (missingImgs > 0) {
    warn(
      STEP,
      '正文里有 ' + missingImgs + ' 张图**没加载出来**（外链图被平台挡住了）。' +
        '文字是完整的，但图要人工补 —— 物料在投递单的 media-longform/ 目录（img-01.jpg 起）。'
    );
  } else if (st.imgs > expectImgs) {
    // 编辑器多出来的 img 节点 = 平台自己的占位，不是我们的图 → 只留痕，不告警
    log(STEP, '（编辑器里有 ' + st.imgs + ' 个 <img>，源文图数 ' + expectImgs + ' → 多出来的是平台占位，不是漏图）');
  }

  if (titleTruncated) {
    // 平台把标题截短了：标题不是原样落上 → 如实记 failed（槽位不干净，交人决定），
    // 不伪装 applied；截断详情（单元数）进 actual/reason 供人工判读（R9 D-15a）。
    fieldsReport.failed(
      'title',
      job?.field_sources?.title || 'args',
      title,
      `截到 ${titleTruncated.gotUnits} UTF-16 单元（丢尾 ${titleTruncated.cut}）`,
      'truncated_by_platform_utf16'
    );
  } else {
    fieldsReport.applied('title', job?.field_sources?.title || 'args', title, title);
  }
  fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', expectChars, st.chars, { imgs: st.imgs, imgsLoaded: st.imgsLoaded });
  // 源文有图、但编辑器里没加载出来的那些 → 记「给了没填上」，清单里点明要人工补几张
  if (missingImgs > 0) fieldsReport.failed('inline_images', 'job', expectImgs, st.imgsLoaded, 'images_not_loaded');

  // ── R11-D5/D6：inline_images 清单上报 + 正文图最终 src 回读 ──────────────
  // 旧口径：图全加载成功时 fieldsReport 从不写 inline_images → finalize 把它标成
  // unverified missing_readback（R11 五个长文 case 全中，「图全传上」进不了 clean 清单）。
  // 现在：图齐 → 读最终 src（等平台把 data URI 换成 CDN/图床 src，头条 ~10s）→
  // applied（证据带最终 src 样本，GIF 转存格式可断言）；仍有 data URI → 如实 unverified。
  if (expectImgs === 0) {
    fieldsReport.skippedUnset('inline_images', 'unset');
  } else if (missingImgs === 0) {
    const rb = await readInlineImageSrcs(page, {
      editorSel,
      timeoutMs: o.inlineSrcTimeoutMs || 15000,
      intervalMs: o.inlineSrcIntervalMs || 1500,
    });
    // RT-D16（r11-13 实测）：平台会把同一张图复制成 N 个同 src 节点 —— actual 按
    // **唯一 src** 计数，原始节点数留证据（raw_nodes），避免 expected 1 / actual 2 噪音。
    const dd = dedupeInlineSrcs(rb.srcs);
    const dupNote =
      dd.raw > dd.unique.length
        ? `（平台复制了 ${dd.raw - dd.unique.length} 个同 src 节点，按唯一 src 计数，原始节点数 ${dd.raw}）`
        : '';
    log(
      STEP,
      '正文图最终 src 回读：' + dd.unique.length + ' 张（节点 ' + dd.raw + ' 个' + (dupNote ? '，已去重' : '') +
        '；data URI 残留 ' + rb.dataUris.length + '，等待 ' + Math.round(rb.waitedMs / 1000) + 's）'
    );
    for (const s of dd.unique.slice(0, 8)) log(STEP, '  · ' + s);
    if (rb.dataUris.length === 0 && dd.unique.length > 0) {
      fieldsReport.applied('inline_images', 'job', expectImgs, dd.unique.length, {
        final_srcs: dd.unique.slice(0, 8),
        raw_nodes: dd.raw,
        waited_ms: rb.waitedMs,
        ...(dupNote ? { dedup_note: '平台复制了 ' + (dd.raw - dd.unique.length) + ' 个同 src 节点（RT-D16 口径：按唯一 src 计数）' } : {}),
      });
    } else if (rb.dataUris.length === 0 && dd.unique.length === 0) {
      // 编辑器读不到 img（可能选择器变了）→ 不假清，如实未确认
      fieldsReport.unverified('inline_images', 'job', expectImgs, 'editor_imgs_not_read（编辑器里没读到 <img>，选择器可能变了）');
    } else {
      // RT-D15（r11-15 实测）：data URI 滞留时把节点级对账线索（data-imagebed/data-src）
      // 一并写进 reason —— 只是证据，不是「已转存」的结论，绝不为提 clean 率伪报 applied。
      const bedHints = rb.nodes
        .filter((n) => /^(data:|blob:)/i.test(n.src) && (n.dataImagebed || n.dataSrc))
        .map((n) => `data-imagebed=${n.dataImagebed || '∅'}/data-src=${n.dataSrc || '∅'}`)
        .slice(0, 4);
      const hint = bedHints.length ? `；节点属性对账线索：${bedHints.join(' | ')}` : '';
      const stalledAttrs = rb.nodes
        .filter((n) => /^(data:|blob:)/i.test(n.src))
        .map((n) => n.attrs || { src: n.src, 'data-imagebed': n.dataImagebed, 'data-src': n.dataSrc });
      warn(
        STEP,
        `正文里还有 ${rb.dataUris.length} 张图在 ${Math.round(rb.waitedMs / 1000)}s 后仍是 data URI（平台未转存完）—— 最终 src 未回读到，清单如实记未确认`
      );
      warn(STEP, `[RT-D15] 滞留 <img> 全量属性快照：${JSON.stringify(stalledAttrs)}`);
      fieldsReport.unverified(
        'inline_images',
        'job',
        expectImgs,
        `platform_src_pending（${rb.dataUris.length} 张仍 data URI，等待上限 ${Math.round((o.inlineSrcTimeoutMs || 15000) / 1000)}s）${hint}`
      );
    }
  }

  // ── 正文之后的钩子（封面、业务字段）──────────────────────────────
  if (o.onAfterBody) await o.onAfterBody({ page, task, args, STEP, editorSel, job, fieldsReport });

  // ── 停在「发布」前 ──────────────────────────────────────────────────
  const pub = await page.evaluate((texts) => {
    const els = [...document.querySelectorAll('button, a[role=button], div[role=button]')];
    for (const t of texts) {
      const hit = els.find((b) => (b.textContent || '').trim() === t && b.getBoundingClientRect().width > 0);
      if (hit) return { found: true, text: t, w: Math.round(hit.getBoundingClientRect().width) };
    }
    return { found: false };
  }, o.publishTexts);
  const shotPath = await shot(page, o.platform + '-' + Date.now() + '-ready');

  console.log('');
  console.log('════════════════════════════════════════');
  console.log('STATUS: 已停在「发布」前，等待用户人工点击');
  console.log('  spaceId : ' + task.spaceId);
  console.log('  空间    : ' + spaceName);
  console.log('  截图    : ' + shotPath);
  console.log('  「发布」按钮: ' + (pub.found ? '存在（未点击，w=' + pub.w + '）' : '未找到（请人工确认提交入口）'));
  console.log('════════════════════════════════════════');

  if (job?.receipt_file) {
    writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: slotName,
      endpoint: 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready', platform: o.platform, title });
  // 统一结果：结果文件 + 回执同一份内容（身份 / 状态 / 核验清单 / 副作用等级）。
  // onAfterBody 钩子（封面等）已经把自己的字段记进了 fieldsReport。
  createSlotFinisher({
    job,
    fieldsReport,
    // 风险 = 编排层随任务文件带来的 + 正文钩子（正文图对账等）在填单时发现的
    risks: [...(args.risks || []), ...pasteRisks],
    expectedFields: o.reportFields || ['title', 'body_file', 'cover', 'inline_images'],
    spaceId: task.spaceId,
    spaceName,
    endpoint: 'handoff',
  })('ready', { platform: o.platform, title, shotPath, shot_path: shotPath, publish_button: pub.found }, true);

  if (args.handoff !== false) {
    await task.handOff();
    console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。');
  }
  return { spaceId: task.spaceId, spaceName, paste: st, publish: pub, shotPath };
}


/**
 * 封面上传（走编辑器里的「上传封面 → 本地图片上传」）。
 *
 * ⚠️ 找不到入口时**不硬来**：返回 {ok:false, why}，由调用方决定是告警（知乎专栏封面可不传）
 *    还是报错（必须封面的平台）。**绝不猜**哪个按钮是封面上传。
 *
 * @param {object} page
 * @param {string} file  封面绝对路径
 */
export async function uploadCoverImage(page, file, o = {}) {
  const STEP = o.step || 'cover';
  const texts = o.texts || ['上传封面', '设置封面', '添加封面', '封面'];
  const localTexts = o.localTexts || ['本地图片上传', '本地上传', '上传图片'];
  if (!file || !fs.existsSync(file)) return { ok: false, why: '没有封面文件：' + file };

  const trig = await page
    .evaluate((list) => {
      const els = [...document.querySelectorAll('button, div[role=button], a, span, div')];
      for (const t of list) {
        const hit = els.find(
          (e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 10
        );
        if (hit) {
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
        }
      }
      return null;
    }, texts)
    .catch(() => null);
  if (!trig) return { ok: false, why: '找不到封面入口（候选文案：' + texts.join(' / ') + '）' };
  await page.mouse.click(trig.x, trig.y, { label: '打开封面设置' });
  await humanDelay(1200, 2500, STEP);

  const chooser = await pickFileWithRetry(
    page,
    async () =>
      page
        .evaluate((list) => {
          const els = [...document.querySelectorAll('button, div[role=button], a, span, li, div')];
          for (const t of list) {
            const hit = els.find(
              (e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 10
            );
            if (hit) {
              const r = hit.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
          }
          return null;
        }, localTexts)
        .catch(() => null),
    { attempts: 3, timeout: 15000, step: STEP }
  );
  await chooser.setFiles([slash(file)]);
  await humanDelay(1500, 3000, STEP);
  return { ok: true, via: trig.text };
}
