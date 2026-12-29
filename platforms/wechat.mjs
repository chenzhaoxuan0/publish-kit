#!/usr/bin/env node
// platforms/wechat.mjs — 公众号贴图（newspic）API 草稿通道
//
// 用途：走微信官方 API 把一组图片 + 配文推进公众号**草稿箱**。
//   本 skill 里只有这一个不经浏览器（其余平台用 ego lite 填单），
//   所以它没有登录态、没有交割护栏，只有**凭证**与**出口 IP**两件事要照看。
//
// 契约：**只推草稿箱，绝不调用任何发布类 API**（freepublish / 群发）。
//   「发布」必须由用户在 mp.weixin.qq.com 后台人工点击。
//   个人主体账号的 freepublish/群发 API 权限已于 2025-07 被微信官方回收，
//   所以本脚本不去碰那些接口：宁可停在草稿箱，也不留一条能误触群发的代码路径。
//
// 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
//
// 用法（普通 node 跑，不需要 ego lite）：
//   node platforms/wechat.mjs ip
//   node platforms/wechat.mjs check
//   node platforms/wechat.mjs push --media <图片目录> --title "<标题 ≤20 字>" \
//        [--body-file <纯文本正文>] [--count N] [--dry-run]
//
// 也可走 ego-run.ps1（参数用 JSON）：
//   pwsh -File bin/ego-run.ps1 -Script platforms/wechat.mjs \
//         -ScriptArgs '{"cmd":"push","media":"C:/abs/media","title":"…","bodyFile":"C:/abs/b.md"}'
//
// 凭证（按顺序，环境变量优先）：
//   1. 环境变量 WECHAT_APP_ID / WECHAT_APP_SECRET
//   2. config.yaml 的 platforms.wechat.app_id / app_secret
//      —— 必填项，没配直接报错并给出补法。脚本不猜，也不去别的目录翻凭证文件。
//      获取：mp.weixin.qq.com → 设置与开发 → 基本配置
//
// 出口 IP 记录：与 config.yaml 同目录的 wechat-ip.json（last_ip + 变更历史，最近 20 条）。
//   家宽动态 IP 场景：任务开始先跑 ip 子命令；IP 变了用户可并行去后台改白名单，
//   之后回来重试 check/push（白名单改动 5-10 分钟生效）。
//
// 图片约定：
//   .png/.jpg；单条 newspic 上限 20 张（微信平台限制，可用 platforms.wechat.max_images 覆盖），
//   **首张即封面**。顺序按投递单归一化后的连续命名（img-01.png 起），
//   封面在 img-01——因为归一化时已按上游 manifest 的 images.order 排好（封面最先）。
//
// 返回：草稿 media_id。「发布」是人工动作，发布成功后自行回填台账。
//
// ── 坑位（实测，别再踩）────────────────────────────────────────────
//   ⑴ **「push 回包成功」不等于「草稿真的存在」**（2026-10-24 实测）
//      当天 push 回报「贴图草稿已入草稿箱（newspic，6 图），media_id 尾号 …2reWdR」，
//      但事后核查：素材库里**确实多了 6 张永久素材**（今天 11:15 入库），
//      而草稿箱里**没有这一条** —— draft/count 与 batchget 全量翻页都是 95 条旧稿，
//      既没有 media_id 尾号 2reWdR 的，也没有标题含 Typewolf 的。
//      → 「素材落库、草稿没落库」是真实存在的失败形态，API 回包救不了你。
//      → **每期推完草稿都要独立核一遍**：`node 06_tools/wechat-verify.mjs`（只读，不占配额）。
//      → 修复路径：`--material-ids` 复用**已经上传过**的永久素材重建草稿
//        （不重新上传 → 不占额外素材库配额），见下方用法。
//        ⚠ 用它之前必须确认草稿箱里**真的没有**本期草稿，否则会做出两条重复草稿。
//   ⑵ `material/add_material` 传的是**永久素材**，重复上传**永久占素材库配额**，
//      清理要去后台素材管理手动删 —— 所以「重建草稿」优先复用，不要重新上传。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cfg from '../lib/config.mjs';
import { assertNotRepeated, allowRepeatFlag } from '../lib/ledger.mjs';
import { toPlainContent } from '../lib/runtime.mjs';
import { loadDriverJob, writeIntentAtomic, writeSlotResult, createFieldsReport } from '../lib/driver-contract.mjs';
import { runEgoScript } from '../core/lib/ego-direct.mjs';
import {
  loadCredential,
  maxImages,
  ipPreflight,
  tokenHolder,
  uploadPermanentImage,
  addDraft,
  getDraft,
  countDrafts,
  listDrafts,
  mapWithConcurrency,
} from '../lib/wechat-api.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DRAFT_SETTINGS_SCRIPT = path.resolve(THIS_DIR, '..', 'lib', 'wechat-draft-settings.mjs');

// Forward only the runtime settings and selected draft fields, never the API arguments.
export function runDraftSettings(args, settings, run = runEgoScript) {
  const stateless = args.stateless ?? (process.env.OP_STATELESS === '1');
  return run({
    scriptPath: DRAFT_SETTINGS_SCRIPT,
    args: {
      ...settings,
      handoff: true,
      configPath: args.configPath ?? cfg.paths.CONFIG_PATH,
      stateless,
      configFallback: args.configFallback ?? (process.env.OP_CONFIG_FALLBACK ?? ''),
      screenshot_dir: args.screenshot_dir ?? cfg.screenshotDir({ stateless: Boolean(stateless) }),
      publish_kit_home: args.publish_kit_home ?? (process.env.PUBLISH_KIT_HOME || ''),
    },
    timeoutMs: 90000,
  });
}

const TITLE_MAX = 20; // newspic 标题上限（2026-11-14 用户裁定：微信贴图标题 20 字；旧值 32 是错的）
const BODY_WARN = 1100; // 贴图配文建议上限（超过仅告警，不阻断）
// newspic content 实测硬上限（经二分实测确定：1265 字通过 / 1266 字失败 → errcode 45166
// "invalid content hint"）。官方文档写的是 2 万字符，那是普通图文类型的上限；
// newspic 贴图类型的 content 会被服务端额外限制，超限一律报 45166 且 errmsg 不给具体阈值。
// 这里留 30 字余量，避免中英混排时按 code point 计数与字节计数的差异踩线。
const BODY_MAX = 1265;
// UTF-8 字节**参考线**（2026-12-10 用户裁定：只告警、不拦发布）。
//   实测依据：2375 / 2544~2678 / 2741 / 2762 字节均推送成功，唯一真 45166 事故在 2858 字节（1250 字符）。
//   原 2200 这条线把 2603 / 2662 / 2678 字节的正常稿全拦在门外（把字符数和字节数混了口径）。
//   真硬上限是上面的 BODY_MAX = 1265 字符；字节只在超过「最高已知成功值」时提醒一句。
const BODY_MAX_BYTES = 2678;

// 出口 IP 记录 / 凭证 / token / 素材 / 草稿 —— 全部抽到 lib/wechat-api.mjs。
//   本文件只留**贴图（newspic）这个通道特有**的逻辑（列图、转草稿、参数契约）。

// 槽位状态：push 命令下记录副作用等级和结果文件路径，失败时也把结果落盘（编排层据此决定重跑/回队列/记失败）。
//   API 通道的副作用只有一种不可逆的：永久素材已上传（占素材库配额）→ material。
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

// ── 参数：ego wrapper 注入优先，其次命令行 ──────────────────────────────
function readArgs() {
  const out = { _: [] };
  const injected = globalThis.__OP_ARGS__;
  if (injected && typeof injected === 'object') {
    for (const [k, v] of Object.entries(injected)) {
      if (v === undefined || v === null) continue;
      out[k] = v;
    }
    if (out.cmd) out._.push(out.cmd);
    return out;
  }
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    // ⚠️ 布尔 flag 不能吞掉下一个 token。
    //    旧写法 out[key] = argv[++i] 会让 `--dry-run`（后面没有值）拿到 undefined，
    //    判定为假 → 以为在 dry-run，实际把草稿真推上去了。2026-10-20 踩过。
    if (next === undefined || next.startsWith('--')) {
      out[key] = true; // 无值 flag → true
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

// ── 凭证 / 出口 IP / token ───────────────────────────────────────────────
// 凭证读取、出口 IP 比对与记录、access_token 全部在 lib/wechat-api.mjs
// （与公众号长文通道 wechat-article.mjs 共用同一份实现）。
let _cred = null;
let _holder = null;

// ── 图片清单 ────────────────────────────────────────────────────────────
// 投递单归一化后是 img-01.png 起连续命名，**顺序已经对了**（封面在 img-01，
// 因为归一化时按上游 manifest 的 images.order 排过）。
// 所以优先按数字序；只有遇到非连续命名才退回「cover 最先 / end 最后」启发式。
function listImages(mediaDir, count) {
  if (!mediaDir || !fs.existsSync(mediaDir)) fail(`--media 目录不存在：${mediaDir}`);
  let files = fs
    .readdirSync(mediaDir)
    .filter((f) => /\.(png|jpe?g)$/i.test(f) && !/_blank/i.test(f));

  const contiguous = files.every((f) => /^img-\d+\.(png|jpe?g)$/i.test(f));
  if (contiguous) {
    files.sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  } else {
    // 启发式：cover 类最先、编号卡其次、end 类最后（自然排序）
    const groupOf = (n) => (/cover/i.test(n) ? 0 : /end/i.test(n) ? 2 : 1);
    const nat = (s) => s.replace(/\d+/g, (m) => m.padStart(6, '0'));
    files.sort((a, b) => groupOf(a) - groupOf(b) || nat(a).localeCompare(nat(b)));
  }

  if (count) files = files.slice(0, count);
  if (!files.length) fail(`目录里没有可用图片（.png/.jpg，排除 *_blank）：${mediaDir}`);
  const max = maxImages();
  if (files.length > max) {
    fail(`图片 ${files.length} 张超过 newspic 上限 ${max} 张，用 --count 截取或拆分。`);
  }
  return files.map((f) => path.join(mediaDir, f));
}

// ── 上传与推草稿 ────────────────────────────────────────────────────────
// 上传永久素材 / 建草稿的接口细节在 lib/wechat-api.mjs；这里只保留
// 「token 失效自动续一次」这层通道特有的重试。
async function uploadImage(token, file, retry = true) {
  try {
    return await uploadPermanentImage(token, file);
  } catch (e) {
    if (retry && e.errcode === 40001) {
      return uploadPermanentImage(await _holder.refresh(), file);
    }
    fail('上传永久素材失败 ' + path.basename(file) + '：' + e.message);
  }
}

async function pushDraft(token, { title, content, mediaIds, openComment = false, onlyFansComment = false }) {
  return addDraft(token, {
    article_type: 'newspic',
    title,
    content,
    need_open_comment: openComment ? 1 : 0,
    only_fans_can_comment: onlyFansComment ? 1 : 0,
    image_info: { image_list: mediaIds.map((image_media_id) => ({ image_media_id })) },
  });
}

// ── 内容处理 ────────────────────────────────────────────────────────────
// newspic（贴图）的 content 是**纯文本配文**，不是富文本正文。
// 而上游（aesthetic）的 wechat.md 是**图文长文**格式 —— 带 `#` / `##` 小标题。
// 直接塞进去，页面里会原样显示「## 它是什么」这种符号。
// 转换逻辑见 lib/runtime.mjs 的 toPlainContent（知乎想法共用同一套）。

// ── 主流程 ──────────────────────────────────────────────────────────────
async function main() {
  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.media && job.assets?.media_dir) args.media = job.assets.media_dir;
    if (!args.count && Array.isArray(job.assets?.images)) args.count = String(job.assets.images.length);
    if (!args.title && job.fields?.title) args.title = job.fields.title;
    if (!args['body-file'] && !args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (!args._.length) args._.push('push');
    args.verify = true;
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);
  slotState.job = job;
  slotState.resultFile = String(args['result-json'] || args.resultJson || '').trim();
  const cmd = args._[0];

  if (cmd === 'ip') {
    const r = await ipPreflight();
    if (!r) {
      process.exitCode = 1;
      return;
    }
    process.exitCode = r.changed ? 2 : 0;
    setTimeout(() => process.exit(process.exitCode || 0), 15000).unref();
    return;
  }

  if (!cmd || !['check', 'push', 'list', 'verify'].includes(cmd)) {
    console.log(
      '用法：\n' +
        '  node platforms/wechat.mjs ip\n' +
        '  node platforms/wechat.mjs check\n' +
        '  node platforms/wechat.mjs list\n' +
        '  node platforms/wechat.mjs verify --media-id <草稿media_id>   # 核验草稿真的在箱里（只读）\n' +
        '  node platforms/wechat.mjs push --media <图片目录> --title "<标题 ≤20 字>" [--body-file <纯文本>] [--count N] [--dry-run]\n' +
        '  node platforms/wechat.mjs push --media <图片目录> --title "<标题 ≤20 字>" --body-file <纯文本> \\\n' +
        '       --material-ids "<id1,id2,…>"   # 复用已上传的永久素材重建草稿（不重新上传、不占额外配额）'
    );
    process.exit(cmd ? 1 : 0);
  }

  // check/push/list 前自动比对出口 IP（fail-soft：探测失败不阻塞，token 步骤仍会兜底拦截）
  await ipPreflight();

  _cred = loadCredential(args['app-id']);
  console.log(`凭证来源：${_cred.source}（appId=${_cred.appId}）`);
  _holder = tokenHolder(_cred);
  const token = await _holder.get();

  if (cmd === 'check') {
    ok('token 获取成功，API 通道可用。');
    process.exit(0);
  }

  if (cmd === 'list') {
    // 草稿列表：只读。用来核对「推了但没记台账」的草稿。
    const cnt = await countDrafts(token);
    if (cnt.errcode) {
      fail(`查草稿数量失败：${JSON.stringify(cnt)}`);
    }
    console.log(`草稿箱草稿总数：${cnt.total_count}`);
    const j = await listDrafts(token);
    if (j.errcode) {
      fail(`取草稿列表失败：${JSON.stringify(j)}`);
    }
    for (const it of j.item || []) {
      const news = it.content?.news_item || [];
      const first = news[0] || {};
      console.log(
        `  media_id …${String(it.media_id).slice(-8)}  ${it.update_time}  ` +
          `「${first.title || '(无标题)'}」 ${first.article_type || ''} ` +
          `${first.image_info?.image_list?.length || 0} 图`
      );
    }
    process.exit(0);
  }

  if (cmd === 'verify') {
    // **核验草稿到底存不存在**（只读）
    // 为什么需要：2026-10-24 实测，`draft/add` 可以**回包成功但草稿没落库** ——
    //   素材库里确实多了 6 张永久素材，草稿箱里却查不到这一条。
    //   光看 push 的回包会误判成「已入草稿箱」，于是「素材占了配额、草稿却没有」。
    //   → 每期推完都要独立核一遍；核不到就用 --material-ids 复用素材重建。
    const mediaId = String(args['media-id'] || args.mediaId || '').trim();
    if (!mediaId) {
      fail('缺少 --media-id（要核验的草稿 media_id）');
    }
    const j = await getDraft(token, mediaId);
    if (j.errcode) {
      console.error(`草稿核验失败：${JSON.stringify(j)}`);
      console.error(`DRAFT_VERIFY: not_found media_id=…${mediaId.slice(-6)} errcode=${j.errcode}`);
      process.exit(1);
    }
    const f = j.news_item?.[0] || {};
    const imgs = f.image_info?.image_list?.length || 0;
    console.log(
      `草稿在：标题「${f.title || '(无标题)'}」 ${f.article_type || ''} ${imgs} 图` +
        `  update_time=${j.update_time}`
    );
    console.log(`DRAFT_VERIFY: ok media_id=…${mediaId.slice(-6)} imgs=${imgs}`);
    process.exit(0);
  }

  // ── push ─────────────────────────────────────────────────────────────
  let content = '';
  let rawContent = '';
  if (args['body-file'] || args.bodyFile) {
    const bodyPath = args['body-file'] || args.bodyFile;
    if (!fs.existsSync(bodyPath)) fail(`--body-file 不存在：${bodyPath}`);
    rawContent = fs.readFileSync(bodyPath, 'utf8').trim();
    content = args['raw-content'] ? rawContent : toPlainContent(rawContent);
    if ([...content].length > BODY_MAX) {
      fail(`正文 ${[...content].length} 字符超过 content 硬上限 ${BODY_MAX}。`);
    }
    if ([...content].length > BODY_WARN) {
      warn(`正文 ${[...content].length} 字符超过建议值 ${BODY_WARN}，贴图配文宜短。`);
    }
    // 物料守卫：推草稿是 API 通道的「准交付」动作，正文含 undefined/NaN 一律拒绝
    // ——曾有上游生成脚本的 bug 把「undefined。」推进已发布文章，返工需删稿重发
    if (/undefined|NaN|\[object Object\]/.test(content)) {
      fail('[物料守卫] body-file 含 undefined/NaN，疑似上游生成 bug：先修文件再推送');
    }
  }

  // ── push ─────────────────────────────────────────────────────────────
  // 防重复发布闸门（在**上传任何素材之前**）。
  // 公众号走 material/add_material 传的是**永久素材**，重复上传会占素材库配额，
  // 清理要去后台素材管理手动删 —— 所以这一关必须在上传前。
  const source = args.source;
  // CLI 的 --content-key 会变成 'content-key'；JSON 注参时习惯用 contentKey —— 两种都认
  const contentKey = args.contentKey || args['content-key'];
  if (!source || !contentKey) {
    fail(
      '缺少 --source / --contentKey —— 没有它们就算不出内容指纹，防重复检查是假的。\n' +
        '  source     : sources.yaml 里的源 id（如 aesthetic）\n' +
        '  contentKey : 上游内容唯一标识（如 2026-10-20_bento-grids）'
    );
  }
  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'wechat',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  console.log(`防重复检查通过（source=${source}, content_key=${contentKey}）`);

  // 上游稿件的第一行通常是 `# 标题`。newspic 的 title 独立成字段，
  // 所以：没给 --title 就从正文首行提取；正文里把这一行去掉（否则标题会重复出现两遍）。
  let bodyLines = rawContent ? rawContent.split(/\r?\n/) : [];
  let h1 = '';
  if (bodyLines.length && /^#\s+/.test(bodyLines[0])) {
    h1 = bodyLines[0].replace(/^#\s+/, '').trim();
    bodyLines = bodyLines.slice(1);
    if (content) {
      content = (args['raw-content'] ? bodyLines.join('\n') : toPlainContent(bodyLines.join('\n'))).trim();
    }
  }
  const title = (args.title || h1 || '').trim();
  if (!title) fail('缺少 --title（newspic 标题必填，≤20 字）');
  if ([...title].length > TITLE_MAX) {
    fail(`标题 ${[...title].length} 字超过 newspic 上限 ${TITLE_MAX} 字：${title}`);
  }
  if ([...content].length > BODY_MAX) {
    fail(`正文 ${[...content].length} 字符超过 content 硬上限 ${BODY_MAX}。`);
  }
  const bodyBytes = Buffer.byteLength(content, 'utf8');
  if (bodyBytes > BODY_MAX_BYTES) {
    warn(
      `正文 UTF-8 字节数 ${bodyBytes} 超过参考线 ${BODY_MAX_BYTES} bytes（当前 ${[...content].length} 字符），已知真事故在 2858 字节 —— 已放行，请人工确认。`
    );
  }

  const files = listImages(args.media, args.count ? parseInt(args.count, 10) : 0);
  // 素材复用模式：--material-ids 给出**已经上传过**的永久素材 media_id（逗号或空格分隔），
  // 跳过上传直接建草稿 → 不新增素材、不占额外素材库配额。
  // 用途：坑位⑴ 的修复路径（「素材传上去了、草稿没建成」）。
  const reuseIds = String(args['material-ids'] || args.materialIds || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  console.log(
    reuseIds.length
      ? `待建草稿 ${files.length} 张（复用已上传素材，不重新上传）：`
      : `待上传 ${files.length} 张（首张即封面）：`
  );
  files.forEach((f) => console.log('  ' + path.basename(f)));

  if (args['dry-run']) {
    console.log('');
    console.log('════════════════════════════════════════');
    console.log('DRY-RUN：没有上传任何素材，没有创建草稿。');
    console.log(`  标题    : ${title}（${[...title].length} 字 / 上限 ${TITLE_MAX}）`);
    console.log(`  正文    : ${[...content].length} 字符 / ${bodyBytes} UTF-8 bytes（硬上限 ${BODY_MAX} 字 / 字节参考线 ${BODY_MAX_BYTES} bytes）`);
    console.log(`  图片    : ${files.length} 张（上限 ${maxImages()}）`);
    console.log(`  内容模式: ${args['raw-content'] ? 'raw（原样透传）' : 'plain（已去 markdown 标题井号）'}`);
    console.log(
      `  素材模式: ${reuseIds.length ? `♻️ 复用 ${reuseIds.length} 个已上传的永久素材（不重新上传、不占额外配额）` : '⬆️ 重新上传（会占素材库配额）'}`
    );
    if (content) {
      console.log('');
      console.log('--- 将推送的 content 预览（前 400 字符）---');
      console.log(content.slice(0, 400));
      console.log('--- 预览结束 ---');
    }
    console.log('════════════════════════════════════════');
    process.exit(0);
  }

  const mediaIds = [];
  if (job?.receipt_file && !args['dry-run']) {
    writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: args.slot || 'wechat',
      endpoint: 'draft',
    });
  }
  if (reuseIds.length) {
    if (reuseIds.length !== files.length) {
      fail(
        `--material-ids 给了 ${reuseIds.length} 个 media_id，但这一期要传 ${files.length} 张图，对不上。` +
          `\n  素材复用必须一张不多一张不少（顺序 = 投递单归一化后的 img-01…img-NN）。`
      );
    }
    mediaIds.push(...reuseIds);
    slotState.sideEffect = 'none'; // 复用素材：本次没往平台写东西
    console.log(`  ♻️ 复用已上传的永久素材（不重新上传，不占额外配额）：${mediaIds.length} 张`);
    mediaIds.forEach((id, i) => console.log(`     …${id.slice(-6)}  ← ${path.basename(files[i])}`));
  } else {
    const uploaded = await mapWithConcurrency(files, 3, async (f) => {
      const mediaId = await uploadImage(token, f);
      console.log(`  已传永久素材：${path.basename(f)} → …${mediaId.slice(-6)}`);
      return mediaId;
    });
    mediaIds.push(...uploaded);
    // 永久素材已经进了素材库（占配额）：之后建草稿失败也不能当「什么都没发生」重跑
    slotState.sideEffect = 'material';
  }
  // 机器可读：完整 media_id 列表（流水线据此**复用素材重建草稿**，不必重新上传）
  console.log(`MATERIAL_IDS: ${mediaIds.join(',')}`);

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
  const hasReward =
    args.rewardEnabled !== undefined ||
    args['reward-enabled'] !== undefined ||
    job?.fields?.reward_enabled !== undefined;
  const rewardEnabled =
    args.rewardEnabled === true ||
    args.rewardEnabled === 'true' ||
    args['reward-enabled'] === true ||
    args['reward-enabled'] === 'true' ||
    job?.fields?.reward_enabled === true;
  const collection = String(args.collection || job?.fields?.collection || '').trim();
  const claimSource =
    args.claimSource !== undefined
      ? String(args.claimSource).trim()
      : job?.fields?.claim_source !== undefined && job?.fields?.claim_source !== null
        ? String(job.fields.claim_source).trim()
        : args.aiGenerated === true || job?.fields?.ai_generated === true
          ? '1'
          : '';
  const wantAi = args.aiGenerated === true || job?.fields?.ai_generated === true || claimSource === '1';

  const draft = await pushDraft(token, { title, content, mediaIds, openComment, onlyFansComment });
  if (!draft.media_id) {
    if (draft.errcode === 48001) {
      fail('48001：账号无 draft/add 权限（接口权限被回收？）。到后台「设置与开发-接口权限」核对。');
    }
    if (draft.errcode === 45166) {
      fail(
        `推草稿失败（45166 invalid content，正文 ${[...content].length} 字符 / ${bodyBytes} UTF-8 bytes）：${JSON.stringify(draft)}`
      );
    }
    fail(`推草稿失败：${JSON.stringify(draft)}`);
  }
  // 草稿已入草稿箱（与 wechat-article.mjs 一致：从 material 升格为 draft，满足 ready/draft 契约）
  slotState.sideEffect = 'draft';
  ok(`贴图草稿已入草稿箱（newspic，${mediaIds.length} 图），media_id 尾号 …${draft.media_id.slice(-6)}`);
  // 机器可读：完整草稿 media_id（流水线据此核验「草稿到底存不存在」）
  console.log(`DRAFT_MEDIA_ID: ${draft.media_id}`);

  if (args.verify) {
    const verifyToken = await _holder.get();
    const g = await getDraft(verifyToken, draft.media_id);
    if (g.errcode) {
      console.error(`草稿核验失败：${JSON.stringify(g)}`);
      console.error(`DRAFT_VERIFY: not_found media_id=…${draft.media_id.slice(-6)} errcode=${g.errcode}`);
      fail(`推草稿后进程内核验失败（草稿可能未落库）：${JSON.stringify(g)}`);
    }
    const f = g.news_item?.[0] || {};
    const imgs = f.image_info?.image_list?.length || 0;
    const verifyMeta = {
      ok: true,
      mediaId: draft.media_id,
      title: f.title || title,
      articleType: f.article_type || 'newspic',
      imgs,
      updateTime: g.update_time || null,
    };
    console.log(
      `草稿在：标题「${verifyMeta.title}」 ${verifyMeta.articleType} ${imgs} 图  update_time=${verifyMeta.updateTime}`
    );
    console.log(`DRAFT_VERIFY: ok media_id=…${draft.media_id.slice(-6)} imgs=${imgs}`);
    console.log(`DRAFT_VERIFY_JSON: ${JSON.stringify(verifyMeta)}`);

    // 若请求了浏览器侧草稿箱后置设置（开启留言界面核验 / 合集 / 创作来源），调用 ego-lite 补填并停在发布前交人
    let browserSettings = null;
    const needBrowserSettings =
      !args['no-browser-settings'] &&
      process.env.CI !== '1' &&
      Boolean(collection || claimSource || openComment || hasReward);
    if (needBrowserSettings && fs.existsSync(DRAFT_SETTINGS_SCRIPT)) {
      console.log('· 进入 EgoLite 公众号草稿箱补填设置（留言/合集/创作来源/赞赏，绝不点发布）…');
      const settingsResultFile = job?.receipt_file
        ? job.receipt_file.replace(/\.receipt\.json$/, '.draft-settings.json')
        : '';
      if (settingsResultFile && fs.existsSync(settingsResultFile)) {
        try { fs.rmSync(settingsResultFile, { force: true }); } catch {}
      }
      const egoRes = await runDraftSettings(args, {
        title: verifyMeta.title || title,
        contentKey: args.contentKey || args['content-key'] || args.delivery || title,
        delivery: args.delivery || '',
        openComment,
        collection,
        claimSource,
        aiGenerated: wantAi,
        ...(hasReward ? { rewardEnabled } : {}),
        ...(settingsResultFile ? { resultFile: settingsResultFile } : {}),
      }).catch((e) => ({ code: 1, out: String(e?.message || e) }));
      // 优先读落盘结果文件（避免 ego 在切换 -r2 空间时截断 stdout 导致误判）
      if (settingsResultFile && fs.existsSync(settingsResultFile)) {
        try {
          browserSettings = JSON.parse(fs.readFileSync(settingsResultFile, 'utf8'));
        } catch {
          browserSettings = null;
        }
      }
      if (!browserSettings) {
        const m = String(egoRes.out || '').match(/WECHAT_DRAFT_SETTINGS_JSON:\s*(\{[^\r\n]+\})/);
        if (m) {
          try {
            browserSettings = JSON.parse(m[1]);
          } catch {
            browserSettings = null;
          }
        }
      }
      if (!browserSettings) {
        const tail = String(egoRes.out || '').trim().split(/\r?\n/).slice(-8).join(' | ');
        warn(`草稿箱后置补填未完成（exit=${egoRes.code}），API 草稿本身已入箱，请人工在草稿箱补填设置${tail ? ` [ego: ${tail}]` : ''}`);
      } else {
        ok(`草稿箱后置补填完成（spaceId=${browserSettings.spaceId}，已停在发布前交人）`);
      }
    }

    if (job?.receipt_file) {
      fieldsReport.applied('title', job.field_sources?.title || 'job', title, verifyMeta.title);
      fieldsReport.applied('body_file', job.field_sources?.body_file || 'job', [...content].length, [...content].length);
      fieldsReport.applied('images', 'job', files.length, imgs);
      if (openComment) {
        fieldsReport.applied(
          'open_comment',
          job.field_sources?.open_comment || 'job',
          true,
          browserSettings?.settings?.open_comment?.applied ? 'api+ui' : 'api'
        );
      } else {
        fieldsReport.skippedUnset('open_comment', 'unset');
      }
      if (hasOnlyFans) {
        fieldsReport.applied('only_fans_comment', job.field_sources?.only_fans_comment || 'args', onlyFansComment, onlyFansComment ? 1 : 0, 'draft_api_per_draft');
      } else {
        fieldsReport.skippedUnset('only_fans_comment', 'unset');
      }
      if (hasReward) {
        if (browserSettings?.settings?.reward_enabled?.applied) {
          fieldsReport.applied('reward_enabled', job.field_sources?.reward_enabled || 'args', rewardEnabled, rewardEnabled, browserSettings.settings.reward_enabled.detail || '');
        } else {
          fieldsReport.unverified('reward_enabled', job.field_sources?.reward_enabled || 'args', rewardEnabled, browserSettings?.settings?.reward_enabled?.detail || 'browser_settings_not_applied');
        }
      } else {
        fieldsReport.skippedUnset('reward_enabled', 'unset');
      }
      if (collection) {
        if (browserSettings?.settings?.collection?.applied) {
          fieldsReport.applied('collection', job.field_sources?.collection || 'job', collection, collection);
        } else {
          fieldsReport.unverified('collection', job.field_sources?.collection || 'job', collection, browserSettings?.settings?.collection?.detail || 'browser_settings_not_applied');
        }
      } else {
        fieldsReport.skippedUnset('collection', 'unset');
      }
      if (wantAi || claimSource) {
        if (browserSettings?.settings?.claim_source?.applied) {
          fieldsReport.applied('ai_generated', job.field_sources?.ai_generated || job.field_sources?.claim_source || 'job', true, browserSettings.settings.claim_source.detail || '内容由AI生成');
        } else {
          fieldsReport.unverified('ai_generated', job.field_sources?.ai_generated || job.field_sources?.claim_source || 'job', true, browserSettings?.settings?.claim_source?.detail || 'browser_settings_not_applied');
        }
      } else {
        fieldsReport.skippedUnset('ai_generated', 'unset');
      }
      // ── claim_source 独立上报（R9 D-12a）──────────────────────────────
      //   此前 claim_source 的结果只并进 ai_generated 名下 → 显式给了 claim_source 的
      //   bundle 在清单里**找不到这个字段**（R9 case 12 实测：页面「创作来源=含AI生成内容」
      //   已生效，但 EXPECT 因字段缺席而 FAIL）。现在显式给值就以自己的名字如实上报，
      //   与 ai_generated（声明 AI）在清单上可辨：claim_source='1' 是「创作来源=含AI生成内容」。
      if (claimSource) {
        const csrc = job.field_sources?.claim_source || (args.claimSource !== undefined ? 'args' : 'derived(ai_generated)');
        if (browserSettings?.settings?.claim_source?.applied) {
          fieldsReport.applied('claim_source', csrc, claimSource, browserSettings.settings.claim_source.detail || claimSource, '草稿设置面板「创作来源」已设');
        } else {
          fieldsReport.unverified('claim_source', csrc, claimSource, browserSettings?.settings?.claim_source?.detail || 'browser_settings_not_applied');
        }
      } else {
        fieldsReport.skippedUnset('claim_source', 'unset');
      }
      // 统一结果：结果文件 + 回执同一份内容（身份 / 状态 / 核验清单 / 副作用等级）
      // ⚠️ R8 D9 修补：上面辛辛苦苦记的逐字段回读必须真的传进去 —— 之前漏传，buildSlotResult 拿空
      //    fieldsReport 现算 → 清单永远空壳 clean=true，人工/上游从清单上看不到「草稿已建并验证」。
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
        fieldsReport: fieldsReport.finalize(['title', 'body_file', 'images', 'open_comment', 'only_fans_comment', 'reward_enabled', 'collection', 'ai_generated', 'claim_source']),
        spaceId: browserSettings?.spaceId || '',
        spaceName: browserSettings?.spaceName || '',
        extra: {
          draftId: draft.media_id.slice(-6),
          draftMediaId: draft.media_id,
          draftVerified: true,
          materialIds: mediaIds,
          imgCount: imgs,
          noteExtra: `贴图草稿已入草稿箱（newspic，${mediaIds.length} 图），media_id 尾号 …${draft.media_id.slice(-6)}`,
          draft_media_id: draft.media_id,
          material_ids: mediaIds,
          verified: verifyMeta,
          ...(browserSettings ? { browser_settings: browserSettings.settings } : {}),
        },
      });
    }
  }
  console.log('');
  console.log('下一步（契约，人工）：');
  console.log('  1. mp.weixin.qq.com「内容管理-草稿」核对贴图样式，点「发布」；');
  console.log('  2. 发布成功后把链接告诉 agent 回填台账（status: published + url）；');
  console.log(`  3. 注意：material/add_material 传的是**永久素材**，会留在素材库并占配额，` +
    `${files.length} 张如需清理请到后台素材管理手动删除。`);
  process.exit(0);
}

if (!globalThis.__OP_NO_AUTORUN) main().catch((e) => fail(e.stack || e.message));
