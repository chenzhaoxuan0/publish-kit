#!/usr/bin/env node
// platforms/wechat-article.mjs — 公众号**长文**（news 类型）草稿通道
//
// ── 它和 wechat.mjs 有什么不同 ──────────────────────────────────────────
//   wechat.mjs（贴图 newspic）：一套图集（≤20 张）+ 短配文（≤1265 字符）
//   wechat-article.mjs（本脚本）：**一篇长正文**（可到 2 万字符）+ **单张封面**
//   → 两张表单、两套上限、两个接口参数集，**不共用一个脚本**。
//     公共的 API 逻辑（凭证/token/素材/草稿）抽在 lib/wechat-api.mjs 里，只有一份实现。
//
// ── 三件事是本脚本的核心难点 ────────────────────────────────────────────
//   ① **长文平台不分期**（2026-11-10 用户决定，红线级）：整篇正文一次推**一条**草稿。
//      **不切片、不截断**（2026-11-08 期曾按 2 万字符切 4 片，被用户判定不合格）。
//      微信 draft/add 的 content 硬上限 2 万字符：整篇超限就**明确失败并指路**，
//      绝不用分片来「绕」（剩余路径：mp.weixin.qq.com 网页后台人工粘贴，上限约 3 万字；
//      或实现公众号网页通道 —— 见 lines/translation.md）。
//   ② **正文外链图必须转存**：微信会过滤掉非自家图床的图片。
//      → 走 media/uploadimg 换成 mmbiz.qpic.cn 的地址，再写回 content。
//   ③ **出口 IP 白名单**：家宽动态 IP，变了要人工改后台。
//
// ── 契约（红线）────────────────────────────────────────────────────────
//   **只推草稿箱**。本文件里没有任何 freepublish / 群发 调用 ——
//   「发布」由用户在 mp.weixin.qq.com 后台人工点。
//
// 用法（普通 node 跑，不需要 ego lite）：
//   node .agents/skills/ego-publish/platforms/wechat-article.mjs check
//   node .agents/skills/ego-publish/platforms/wechat-article.mjs plan   --body-file <html> --title "<标题>"
//   node .agents/skills/ego-publish/platforms/wechat-article.mjs push   --body-file <html> --cover <png> --title "<标题>" \
//        --source <源id> --content-key <key> [--delivery <id>] [--slot wechat-article] [--media-dir <目录>] [--dry-run]
//   node .agents/skills/ego-publish/platforms/wechat-article.mjs verify --media-id <草稿media_id>
//
// ⚠️ 防重复闸门在**上传任何素材之前**跑：material/add_material 传的是**永久素材**，
//    重复上传会永久占素材库配额，清理要去后台手动删。

import fs from 'node:fs';
import path from 'node:path';
import { assertNotRepeated, allowRepeatFlag } from '../lib/ledger.mjs';
import { loadDriverJob, writeIntentAtomic, writeSlotResult, createFieldsReport } from '../lib/driver-contract.mjs';
import {
  API,
  loadCredential,
  ipPreflight,
  tokenHolder,
  uploadPermanentImage,
  uploadContentImage,
  addDraft,
  getDraft,
  countDrafts,
  mapWithConcurrency,
} from '../lib/wechat-api.mjs';
import {
  WECHAT_CONTENT_MAX,
  fetchImage,
  charLen,
  extractImgSrcs,
  normalizeImgSrc,
  replaceImgSrcs,
  readPngSize,
} from '../lib/longform.mjs';

const TITLE_MAX = 64; // 公众号图文标题上限（64 字符）
const STEP = 'wechat-article';

// 槽位状态：push 命令下记录副作用等级和结果文件路径，失败时也把结果落盘（编排层据此决定重跑/回队列/记失败）。
//   API 通道的副作用只有一种不可逆的：封面永久素材已上传（占素材库配额）→ material。
const slotState = { job: null, resultFile: '', sideEffect: 'none' };

const fail = (msg) => {
  console.error('❌ ' + msg);
  if (slotState.resultFile || slotState.job?.receipt_file) {
    try {
      writeSlotResult({
        resultFile: slotState.resultFile,
        receiptFile: slotState.job?.receipt_file || '',
        job: slotState.job,
        status: 'error',
        ok: false,
        transport: 'api',
        isApi: true,
        browser: 'none',
        sideEffect: slotState.sideEffect,
        failure: msg,
      });
    } catch {
      /* 落盘失败不掩盖原始错误 */
    }
  }
  process.exit(1);
};
const ok = (msg) => console.log('✅ ' + msg);
const warn = (msg) => console.warn('⚠ ' + msg);
const log = (msg) => console.log('· ' + msg);

// ── 参数：ego wrapper 注入优先，其次命令行 ──────────────────────────────
function readArgs() {
  const o = { _: [] };
  const injected = globalThis.__OP_ARGS__;
  if (injected && typeof injected === 'object') {
    for (const [k, v] of Object.entries(injected)) {
      if (v === undefined || v === null) continue;
      o[k] = v;
    }
    if (o.cmd) o._.push(o.cmd);
    return o;
  }
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      o._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    // ⚠️ 布尔 flag 不能吞掉下一个 token（--dry-run 后面没有值）
    if (next === undefined || next.startsWith('--')) o[key] = true;
    else {
      o[key] = next;
      i++;
    }
  }
  return o;
}

// ── 正文图准备 ────────────────────────────────────────────────────────────
// 优先用**本地物料**（投递单装配时已经把 16 张图落到 media-dir），
// 落不到才从图床下载 —— 发布的当刻不该依赖外网。


/**
 * 把正文里 16 张外链图准备好 → 上传微信图床 → 回填 URL。
 * @returns {{html:string, uploaded:number, reused:number, notes:string[]}}
 */
async function rehostImages(token, html, { mediaDir, dryRun }) {
  const notes = [];
  const srcs = extractImgSrcs(html);
  if (!srcs.length) return { html, uploaded: 0, reused: 0, notes };

  // 本地物料：img-01.jpg 起连续命名（投递单装配时归一化过）
  const localFiles = [];
  if (mediaDir) {
    for (let i = 1; i <= srcs.length; i++) {
      const stem = 'img-' + String(i).padStart(2, '0');
      const cands = ['jpg', 'png', 'jpeg', 'gif', 'webp', 'bmp'].map((ext) => stem + '.' + ext);
      for (const c of cands) {
        const f = path.join(mediaDir, c);
        if (fs.existsSync(f)) {
          localFiles.push(f);
          break;
        }
      }
      if (localFiles.length < i) localFiles.push(null);
    }
  }

  const notesByIdx = new Array(srcs.length).fill('');
  let uploaded = 0;
  let reused = 0;
  const pairs = await mapWithConcurrency(srcs, 3, async (raw, i) => {
    const norm = normalizeImgSrc(raw);
    if (norm.note) notesByIdx[i] = '第 ' + (i + 1) + ' 张图：' + norm.note;
    let buf = null;
    let name = 'img-' + String(i + 1).padStart(2, '0') + '.jpg';
    const hasLocal = Boolean(localFiles[i] && fs.existsSync(localFiles[i]));
    if (hasLocal) {
      buf = fs.readFileSync(localFiles[i]);
      name = path.basename(localFiles[i]);
      reused++;
    } else {
      try {
        buf = await fetchImage(norm.url, { referer: 'https://www.anthropic.com/' });
      } catch (e) {
        throw new Error(
          '第 ' + (i + 1) + ' 张正文图下载失败（' + norm.url.slice(0, 90) + '）：' + e.message +
            '\n  → 用 --media-dir 指向已装配好的本地正文图目录（img-01.jpg 起）'
        );
      }
    }
    if (dryRun) {
      if (!hasLocal) uploaded++;
      return [raw, 'https://mmbiz.qpic.cn/DRY_RUN_' + name];
    }
    const url = await uploadContentImage(token, buf, name);
    uploaded++;
    log('正文图 ' + (i + 1) + '/' + srcs.length + ' 转存微信图床 → …' + url.slice(-18));
    return [raw, url];
  });
  const map = new Map(pairs);
  notes.push(...notesByIdx.filter(Boolean));
  return { html: replaceImgSrcs(html, map), uploaded, reused, notes: [...new Set(notes)] };
}

// ── 主流程 ────────────────────────────────────────────────────────────────
async function main() {
  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args['body-file'] && !args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (!args.title && job.fields?.title) args.title = job.fields.title;
    if (!args.cover && job.assets?.cover) args.cover = job.assets.cover;
    if (!args['media-dir'] && !args.mediaDir && job.assets?.media_dir) args.mediaDir = job.assets.media_dir;
    if (args.digest === undefined && job.fields?.digest !== undefined) args.digest = job.fields.digest || '';
    if (args['source-url'] === undefined && args.sourceUrl === undefined && job.fields?.source_url !== undefined) {
      args.sourceUrl = job.fields.source_url || '';
    }
    if (!args._.length) args._.push('push');
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);
  slotState.job = job;
  slotState.resultFile = String(args['result-json'] || args.resultJson || '').trim();
  const cmd = args._[0];

  if (!cmd || !['check', 'plan', 'push', 'verify', 'list'].includes(cmd)) {
    console.log(
      '用法：\n' +
        '  node .agents/skills/ego-publish/platforms/wechat-article.mjs check\n' +
        '  node .agents/skills/ego-publish/platforms/wechat-article.mjs list\n' +
        '  node .agents/skills/ego-publish/platforms/wechat-article.mjs plan --body-file <html> --title "<标题>"\n' +
        '  node .agents/skills/ego-publish/platforms/wechat-article.mjs push --body-file <html> --cover <png> --title "<标题>" \\\n' +
        '       --source <源id> --content-key <key> [--delivery <id>] [--slot wechat-article] [--media-dir <目录>] [--dry-run]\n' +
        '  node .agents/skills/ego-publish/platforms/wechat-article.mjs verify --media-id <草稿media_id>'
    );
    process.exit(cmd ? 1 : 0);
  }

  await ipPreflight();
  const cred = loadCredential(args['app-id']);
  const holder = tokenHolder(cred);
  let token = await holder.get();
  console.log('凭证来源：' + cred.source + '（appId=' + cred.appId + '）');

  if (cmd === 'check') {
    ok('token 获取成功，公众号长文 API 通道可用。');
    process.exit(0);
  }

  if (cmd === 'list') {
    const cnt = await countDrafts(token);
    if (cnt.errcode) fail('查草稿数量失败：' + JSON.stringify(cnt));
    console.log('草稿箱草稿总数：' + cnt.total_count);
    process.exit(0);
  }

  if (cmd === 'verify') {
    const mediaId = String(args['media-id'] || args.mediaId || '').trim();
    if (!mediaId) fail('缺少 --media-id（要核验的草稿 media_id）');
    const j = await getDraft(token, mediaId);
    if (j.errcode) {
      console.error('草稿核验失败：' + JSON.stringify(j));
      console.error('DRAFT_VERIFY: not_found media_id=…' + mediaId.slice(-6) + ' errcode=' + j.errcode);
      process.exit(1);
    }
    const f = (j.news_item && j.news_item[0]) || {};
    console.log('草稿在：标题「' + (f.title || '(无标题)') + '」 ' + (f.article_type || '') + ' 正文 ' + charLen(f.content || '') + ' 字符');
    console.log('DRAFT_VERIFY: ok media_id=…' + mediaId.slice(-6) + ' title=' + (f.title || ''));
    process.exit(0);
  }

  // ── plan / push 共用：正文文件 + 标题 ────────────────────────────────
  const bodyFile = String(args['body-file'] || args.bodyFile || '').trim();
  if (!bodyFile) fail('缺少 --body-file（长文正文 HTML）');
  if (!fs.existsSync(bodyFile)) fail('正文文件不存在：' + bodyFile);
  const html = fs.readFileSync(bodyFile, 'utf8');
  const title = String(args.title || '').trim();
  if (!title) fail('缺少 --title（公众号图文标题必填）');
  // 标题上限在任何上传之前查：API 通道没有页面可改，超长只会白占一条永久素材配额
  if (charLen(title) > TITLE_MAX) {
    fail('标题 ' + charLen(title) + ' 字超公众号上限 ' + TITLE_MAX + '：' + title);
  }

  const maxChars = parseInt(args['max-chars'] || String(WECHAT_CONTENT_MAX), 10) || WECHAT_CONTENT_MAX;
  if (maxChars > WECHAT_CONTENT_MAX) {
    warn('--max-chars ' + maxChars + ' 超过微信硬上限 ' + WECHAT_CONTENT_MAX + '，按硬上限执行');
  }
  const cap = Math.min(maxChars, WECHAT_CONTENT_MAX);

  // ── 长文平台不分期（红线）────────────────────────────────────────────
  // 整篇超微信 API 硬上限 → 明确失败并指路，绝不切片来「绕」。
  // （2026-11-08 期曾切 4 片，用户判定不合格 —— 不分期、不截断是内容纪律。）
  if (charLen(html) > cap) {
    fail(
      '正文 ' + charLen(html) + ' 字符超微信 draft/add 硬上限 ' + cap + '。\n' +
        '  长文平台（公众号/知乎专栏/B站专栏）**不分期**：整篇一条草稿，不切片、不截断（2026-11-10 用户决定）。\n' +
        '  剩余路径：\n' +
        '    · mp.weixin.qq.com 网页后台人工粘贴（正文上限约 3 万字，本稿 ' + charLen(html) + ' 字符，注意超限风险）；\n' +
        '    · 或实现公众号网页通道（ego lite 填表，见 lines/translation.md 的通道计划）。'
    );
  }

  // 物料守卫：正文含 undefined/NaN 一律拒绝（上游生成 bug 会把这种字面量推进已发布文章）
  if (/undefined|NaN|\[object Object\]/.test(html)) {
    fail('[物料守卫] 正文含 undefined/NaN/[object Object]，疑似上游生成 bug：先修文件再推送');
  }

  const total = charLen(html);
  const imgSrcs = extractImgSrcs(html);
  console.log('');
  console.log('════════════════════════════════════════');
  console.log('  公众号长文（news 类型）· 只推草稿箱 · 整篇一稿（不分期）');
  console.log('  正文    : ' + bodyFile + '（' + total + ' 字符 / API 上限 ' + cap + '）');
  console.log('  标题    : ' + title + '（' + charLen(title) + ' 字 / 上限 ' + TITLE_MAX + '）');
  console.log('  正文图  : ' + imgSrcs.length + ' 张外链（转存微信图床）');
  console.log('════════════════════════════════════════');

  if (cmd === 'plan') {
    console.log('');
    console.log('  将建的草稿：1 条（整篇，标题不带分片后缀）');
    console.log('');
    console.log('  （plan 不联网、不上传、不建草稿）');
    process.exit(0);
  }

  // ── push ────────────────────────────────────────────────────────────
  const source = args.source;
  const contentKey = args.contentKey || args['content-key'];
  if (!source || !contentKey) {
    fail(
      '缺少 --source / --content-key —— 没有它们就算不出内容指纹，防重复检查是假的。\n' +
        '  source     : sources.yaml 里的源 id（如 translation）\n' +
        '  contentKey : 上游内容唯一标识（如 2026-11-08_agent记忆精译）'
    );
  }
  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'wechat-article',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  console.log('防重复检查通过（source=' + source + ', content_key=' + contentKey + '）');

  const cover = String(args.cover || '').trim();
  if (!cover) fail('缺少 --cover（公众号长文必须有封面：thumb_media_id 必填）');
  if (!fs.existsSync(cover)) fail('封面不存在：' + cover);
  const cdim = readPngSize(cover);
  const csize = fs.statSync(cover).size;
  console.log('  封面    : ' + path.basename(cover) + '（' + (cdim ? cdim.w + 'x' + cdim.h : '非 PNG') + '，' + (csize / 1024 / 1024).toFixed(1) + 'MB）');

  const dryRun = Boolean(args['dry-run']);
  if (dryRun) {
    const r = await rehostImages(token, html, { mediaDir: args['media-dir'] || args.mediaDir, dryRun: true });
    console.log('');
    console.log('  正文图  : ' + (r.reused + r.uploaded) + ' 张（' + r.reused + ' 张用本地物料，' + r.uploaded + ' 张需下载）');
    r.notes.forEach((n) => console.log('  ⚠ ' + n));
    console.log('');
    console.log('════════════════════════════════════════');
    console.log('DRY-RUN：没有上传任何素材，没有创建草稿。');
    console.log('════════════════════════════════════════');
    process.exit(0);
  }

  // ① 正文图转存 → 回填 URL
  console.log('');
  console.log('  ── 正文图转存（media/uploadimg）──');
  const rehost = await rehostImages(token, html, { mediaDir: args['media-dir'] || args.mediaDir, dryRun: false });
  rehost.notes.forEach((n) => console.log('  ⚠ ' + n));
  console.log('  正文图  : ' + rehost.uploaded + ' 张已转存（' + rehost.reused + ' 张来自本地物料）');

  // ② 转存后整篇校验（不分期：转存只改图 URL，正文仍是一篇）
  const finalContent = rehost.html;
  if (charLen(finalContent) > cap) {
    fail(
      '转存后正文 ' + charLen(finalContent) + ' 字符超微信 draft/add 硬上限 ' + cap + '（图床 URL 替换会拉长字符数）。\n' +
        '  长文平台**不分期** → 不切片。到这里才超限说明正文贴着上限，缩一点正文（如精简外链参数）再跑。'
    );
  }

  // ③ 封面 → 永久素材（**只传一次**）
  console.log('');
  console.log('  ── 封面上传永久素材（material/add_material）──');
  const thumbId = await uploadPermanentImage(token, cover);
  // 永久素材已经进了素材库（占配额）：之后建草稿失败也不能当「什么都没发生」重跑
  slotState.sideEffect = 'material';
  console.log('  封面 media_id：…' + thumbId.slice(-8));

  // ④ 建草稿（**整篇一条**，标题不带任何分片后缀）
  console.log('');
  console.log('  ── 建草稿（draft/add，article_type=news）──');
  const drafts = [];
  const openComment =
    args.openComment === true ||
    args['open-comment'] === true ||
    job?.fields?.open_comment === true;
  const hasOnlyFans =
    args.onlyFansComment !== undefined ||
    args['only-fans-comment'] !== undefined ||
    job?.fields?.only_fans_comment !== undefined;
  const onlyFansComment =
    args.onlyFansComment === true ||
    args['only-fans-comment'] === true ||
    job?.fields?.only_fans_comment === true;
  const article = {
    article_type: 'news',
    title,
    author: String(args.author || '').trim(),
    digest: String(args.digest || '').trim(),
    content: finalContent,
    content_source_url: String(args['source-url'] || args.sourceUrl || '').trim(),
    thumb_media_id: thumbId,
    need_open_comment: openComment ? 1 : 0,
    only_fans_can_comment: onlyFansComment ? 1 : 0,
  };
  {
    const res =
    (job?.receipt_file &&
      writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
        run_id: job.run_id,
        job_id: job.job_id,
        attempt: job.attempt,
        input_digest: job.input_digest,
        slot: args.slot || 'wechat-article',
        endpoint: 'draft',
      }),
    await addDraft(token, article));
    if (!res.media_id) {
      if (res.errcode === 48001) {
        fail('48001：账号无 draft/add 权限（接口权限被回收？）。到后台「设置与开发-接口权限」核对。');
      }
      if (res.errcode === 45166 || /content|字|长度/i.test(res.errmsg || '')) {
        fail(
          '推草稿失败（正文长度相关 errcode=' + res.errcode + '）:' + JSON.stringify(res) +
            '\n  长文平台**不分期** → 不切片。微信 API 承载不下这篇整稿' +
            '（正文 ' + charLen(finalContent) + ' 字符）。\n' +
            '  → 走 mp.weixin.qq.com 网页后台人工粘贴（上限约 3 万字），或实现公众号网页通道。'
        );
      }
      fail('推草稿失败：' + JSON.stringify(res));
    }
    drafts.push({ mediaId: res.media_id, title, chars: charLen(finalContent) });
    console.log('  ✓ 整篇已入草稿箱（1 条，' + charLen(finalContent) + ' 字符）  media_id=…' + res.media_id.slice(-8) + '  ' + title);
  }

  // ⑤ 独立核验（坑位⑴：回包成功但草稿没落库）
  console.log('');
  console.log('  ── 独立核验草稿是否真的落库 ──');
  let verified = 0;
  for (const d of drafts) {
    const g = await getDraft(token, d.mediaId);
    if (g.errcode) {
      warn('核验失败 …' + d.mediaId.slice(-6) + '：' + JSON.stringify(g));
    } else {
      verified++;
      console.log('  ✓ …' + d.mediaId.slice(-6) + ' 在箱里（正文 ' + charLen(((g.news_item || [{}])[0] || {}).content || '') + ' 字符）');
    }
  }
  if (verified !== drafts.length) {
    fail(
      drafts.length + ' 片里只有 ' + verified + ' 片核验到了 → 草稿没全部落库。' +
        '\n  ⚠ 素材已经上传（永久占素材库配额），草稿却没建出来。' +
        '\n  → 到后台素材管理手动删掉多出来的封面素材；正文图不占永久素材配额。'
    );
  }
  // Wave 6A-fix (D3): draft/add + getDraft verified -> promote sideEffect from material -> draft
  slotState.sideEffect = 'draft';

  // 机器可读输出
  console.log('');
  console.log('DRAFT_MEDIA_IDS: ' + drafts.map((d) => d.mediaId).join(','));
  console.log('DRAFT_MEDIA_ID: ' + drafts[0].mediaId);
  console.log('DRAFT_COUNT: ' + drafts.length);
  if (job?.receipt_file) {
    fieldsReport.applied('title', job.field_sources?.title || 'args', title, title);
    fieldsReport.applied('body_file', job.field_sources?.body_file || 'args', total, charLen(finalContent));
    fieldsReport.applied('cover', 'job', path.basename(cover), thumbId);
    if (article.digest) fieldsReport.applied('digest', job.field_sources?.digest || 'args', article.digest, article.digest);
    else fieldsReport.skippedUnset('digest', 'unset');
    if (article.content_source_url) fieldsReport.applied('source_url', job.field_sources?.source_url || 'args', article.content_source_url, article.content_source_url);
    else fieldsReport.skippedUnset('source_url', 'unset');
    if (openComment) fieldsReport.applied('open_comment', job.field_sources?.open_comment || 'args', true, true);
    else fieldsReport.skippedUnset('open_comment', 'unset');
    if (hasOnlyFans) fieldsReport.applied('only_fans_comment', job.field_sources?.only_fans_comment || 'args', onlyFansComment, onlyFansComment ? 1 : 0, 'draft_api_per_draft');
    else fieldsReport.skippedUnset('only_fans_comment', 'unset');
    // 统一结果：结果文件 + 回执同一份内容（身份 / 状态 / 核验清单 / 副作用等级）
    // ⚠️ R8 D9 修补：逐字段回读要真的传进 writeSlotResult（之前漏传 → 清单永远空壳 clean=true）
    writeSlotResult({
      resultFile: slotState.resultFile,
      receiptFile: job.receipt_file,
      job,
      status: 'ready',
      ok: true,
      endpoint: 'draft',
      transport: 'api',
      isApi: true,
      browser: 'none',
      sideEffect: slotState.sideEffect,
      fieldsReport: fieldsReport.finalize(['title', 'body_file', 'cover', 'digest', 'source_url', 'open_comment', 'only_fans_comment']),
      extra: {
        draftId: drafts[0].mediaId.slice(-6),
        draftMediaId: drafts[0].mediaId,
        draftVerified: verified === drafts.length,
        noteExtra: `整篇已入草稿箱（1 条，${charLen(finalContent)} 字符）`,
        draft_media_id: drafts[0].mediaId,
        thumb_media_id: thumbId,
      },
    });
  }
  console.log('');
  console.log('下一步（契约，人工）：');
  console.log('  1. mp.weixin.qq.com「内容管理-草稿」核对这 ' + drafts.length + ' 条（整篇一篇一稿），逐条点「发布」；');
  console.log('  2. 发布成功后把链接告诉 agent 回填台账（status: published + url）；');
  console.log('  3. ⚠ 封面走的是**永久素材**，会留在素材库并占配额；正文图走 media/uploadimg，不占永久素材配额。');
  process.exit(0);
}

main().catch((e) => fail(e.stack || e.message));
