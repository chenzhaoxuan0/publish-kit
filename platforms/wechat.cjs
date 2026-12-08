#!/usr/bin/env node
/**
 * wechat.cjs —— 公众号贴图（图片消息 newspic）API 草稿通道
 *
 * 用途：走微信官方 API 把一组图片 + 配文推进公众号草稿箱。
 *   本包浏览器以外唯一走官方 API 的脚本，不经浏览器，只有凭证与出口 IP 两件事要照看。
 *
 * 契约：只推草稿箱，绝不调用任何正式发布或群发类 API。
 *   「发布」必须由用户在 mp.weixin.qq.com 后台人工点击。
 *   个人主体账号的正式发布/群发 API 权限不可用，也无认证通道，
 *   所以本脚本不去碰那些接口：宁可停在草稿箱，也不留一条能误触群发的代码路径。
 *
 * 本工具不对特定平台做自动化；是否接入某平台由使用者自行判断并承担后果。
 *
 * 用法：
 *   node platforms/wechat.cjs ip                    # 查当前公网出口 IP，与上次记录比对；变化即提示去后台改白名单
 *   node platforms/wechat.cjs check                 # 连通性检查（先比对出口 IP，再取 token，无写入）
 *   node platforms/wechat.cjs list                  # 只读列最近草稿（核对草稿箱内容）
 *   node platforms/wechat.cjs verify --media-id <草稿 media_id>
 *                    # 只读核查：这条草稿到底在不在草稿箱里（只调 draft/get / draft/batchget，不碰任何写入接口）
 *   node platforms/wechat.cjs push --media <图片目录> [--title "<标题 ≤20 字>"]
 *                    [--body-file <正文>] [--count N] [--app-id <appId>]
 *                    [--material-ids "<id1,id2,...>"] [--content-key <key>] [--variant <v>]
 *                    [--allow-repeat] [--dry-run] [--raw-content] [--verify]
 *
 * verify 的机器可读输出（编排层按这一行 + 退出码判断，别改格式）：
 *   DRAFT_VERIFY: ok media_id=<id> title=<标题>      退出码 0  → 草稿在
 *   DRAFT_VERIFY: not_found media_id=<id>             退出码 1  → 草稿不在
 *   DRAFT_VERIFY: error media_id=<id> reason=<原因>   退出码 2  → 核查本身出错（凭证/接口）
 *
 * push 的机器可读输出（编排层按这两行取素材与草稿 id，别改格式）：
 *   MATERIAL_IDS: <逗号分隔的 media_id>   ← 上传完成立刻打印
 *   DRAFT_MEDIA_ID: <草稿 media_id>       ← 草稿真的进箱之后才打印
 */
'use strict';
const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config.cjs');
const ledger = require('../lib/ledger.cjs');
const {
  loadCredential,
  ipPreflight,
  tokenHolder,
  uploadPermanentImage,
  addDraft,
  getDraft,
  countDrafts,
  listDrafts,
  mapWithConcurrency,
} = require('../lib/wechat-api.cjs');

const TITLE_MAX = 20; // newspic 标题上限
const BODY_WARN = 1100; // 贴图配文建议上限（超过仅告警，不阻断）
const BODY_MAX = 1265; // newspic content 实测硬上限（超限报 errcode 45166）
const BODY_MAX_BYTES = 2200; // UTF-8 字节安全线，避免中英/emoji 混排触发 errcode 45166

function maxImages() {
  return parseInt(cfg.hint('wechat', 'max_images'), 10) || 20;
}

// verify 子命令的错误出口上下文：置上之后 fail() 改走机器可读行 + 退出码 2。
let _verifyCtx = null;

function oneLine(s) {
  return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
}

const fail = (msg) => {
  if (_verifyCtx) {
    console.log(`DRAFT_VERIFY: error media_id=${_verifyCtx.mediaId} reason=${oneLine(msg)}`);
    process.exit(2);
  }
  console.error('❌ ' + msg);
  process.exit(1);
};

const ok = (msg) => console.log('✅ ' + msg);
const warn = (msg) => console.warn('⚠ ' + msg);

function finish(code) {
  process.exitCode = code;
  if (!globalThis.__KIT_ARGS__) {
    setTimeout(() => process.exit(code), 12000).unref();
  }
}

function writeResultFile(args, fields) {
  const rf = args && (args['result-file'] || args.resultFile);
  if (!rf) return;
  try {
    const absPath = path.resolve(String(rf));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(
      absPath,
      JSON.stringify({ at: new Date().toISOString(), ...fields }, null, 2),
      'utf8'
    );
  } catch (_) {
    /* 落盘失败不影响主流程 */
  }
}

const BOOL_FLAGS = new Set(['allow-repeat', 'dry-run', 'raw-content', 'verify']);

function readArgs() {
  if (globalThis.__KIT_ARGS__ && typeof globalThis.__KIT_ARGS__ === 'object') {
    const out = { _: [] };
    for (const [k, v] of Object.entries(globalThis.__KIT_ARGS__)) {
      if (v === undefined || v === null) continue;
      out[k] = v;
    }
    if (!Array.isArray(out._)) out._ = [];
    if (out.cmd && !out._.length) out._.push(out.cmd);
    return out;
  }
  const argv = process.argv.slice(2);
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 2) {
      args[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (BOOL_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

/** 轻量纯文本转换：去掉 markdown 标题井号，保留文字与段落结构 */
function toPlainContent(md) {
  return String(md)
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^\s*#{1,6}\s+(.*)$/);
      return m ? m[1].trim() : line;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 图片清单：连续 img-01.* 命名按数字序优先；否则 cover 先 / end 后自然排序 */
function listImages(mediaDir, count) {
  if (!mediaDir || !fs.existsSync(mediaDir)) fail(`--media 目录不存在：${mediaDir}`);
  let files = fs
    .readdirSync(mediaDir)
    .filter((f) => /\.(png|jpe?g)$/i.test(f) && !/_blank/i.test(f));

  const contiguous = files.length > 0 && files.every((f) => /^img-\d+\.(png|jpe?g)$/i.test(f));
  if (contiguous) {
    files.sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  } else {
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

let _holder = null;

async function uploadImage(token, file, retry = true) {
  try {
    return await uploadPermanentImage(file, { token });
  } catch (e) {
    if (retry && e.errcode === 40001 && _holder) {
      return uploadImage(await _holder.refresh(), file, false);
    }
    fail('上传永久素材失败 ' + path.basename(file) + '：' + e.message);
  }
}

async function pushDraft(token, { title, content, mediaIds }) {
  return addDraft(token, {
    article_type: 'newspic',
    title,
    content,
    need_open_comment: 0,
    only_fans_can_comment: 0,
    image_info: { image_list: mediaIds.map((image_media_id) => ({ image_media_id })) },
  });
}

// ── 草稿核查（只读）────────────────────────────────────────────────────
const DRAFT_PAGE = 20;
const DRAFT_SCAN_PAGES = 10;

function draftTitle(j) {
  if (!j || typeof j !== 'object') return '';
  const items = Array.isArray(j.news_item)
    ? j.news_item
    : (j.content && Array.isArray(j.content.news_item) ? j.content.news_item : null);
  if (items && items.length) return oneLine(items[0].title || '');
  if (typeof j.title === 'string' && j.title) return oneLine(j.title);
  return '';
}

function draftImgCount(j) {
  if (!j || typeof j !== 'object') return 0;
  const items = Array.isArray(j.news_item)
    ? j.news_item
    : (j.content && Array.isArray(j.content.news_item) ? j.content.news_item : null);
  const f = items && items[0];
  return (f && f.image_info && Array.isArray(f.image_info.image_list)) ? f.image_info.image_list.length : 0;
}

async function scanDrafts(token, mediaId) {
  let offset = 0;
  for (let page = 0; page < DRAFT_SCAN_PAGES; page++) {
    const j = await listDrafts(token, { offset, count: DRAFT_PAGE });
    if (j.errcode) return { error: `draft/batchget 失败：${JSON.stringify(j)}` };
    const items = Array.isArray(j.item) ? j.item : [];
    const hit = items.find((it) => it && (it.media_id === mediaId || it.item_id === mediaId));
    if (hit) return { found: true, title: draftTitle(hit), imgs: draftImgCount(hit), updateTime: hit.update_time || null };
    const total = typeof j.total_count === 'number' ? j.total_count : 0;
    offset += items.length;
    if (!items.length || (total && offset >= total)) return { found: false };
  }
  return { found: false, truncated: true };
}

async function findDraft(token, mediaId) {
  const j = await getDraft(token, mediaId);
  const hasContent =
    (Array.isArray(j && j.news_item) && j.news_item.length > 0) ||
    (j && j.content && Array.isArray(j.content.news_item) && j.content.news_item.length > 0) ||
    (j && typeof j.title === 'string' && j.title.length > 0);
  if (hasContent) {
    return { found: true, title: draftTitle(j), imgs: draftImgCount(j), updateTime: j.update_time || null };
  }
  const scan = await scanDrafts(token, mediaId);
  if (scan.error) return { error: scan.error };
  if (scan.truncated) {
    return { error: `草稿箱超过 ${DRAFT_SCAN_PAGES * DRAFT_PAGE} 条，未扫全，无法确认这条草稿是否存在` };
  }
  return { found: false };
}

function parseMaterialIds(raw) {
  return String(raw || '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function main() {
  const args = readArgs();
  const cmd = args._[0];

  if (cmd === 'ip') {
    const r = await ipPreflight();
    if (!r) { finish(1); return; }
    finish(r.changed ? 2 : 0);
    return;
  }

  if (!cmd || !['check', 'list', 'push', 'verify'].includes(cmd)) {
    console.log(
      '用法：\n' +
        '  node platforms/wechat.cjs ip\n' +
        '  node platforms/wechat.cjs check\n' +
        '  node platforms/wechat.cjs list\n' +
        '  node platforms/wechat.cjs verify --media-id <草稿 media_id>   # 只读核查草稿在不在\n' +
        '  node platforms/wechat.cjs push --media <图片目录> [--title "<标题 ≤20 字>"] [--body-file <纯文本>] [--count N] [--app-id <appId>]\n' +
        '                    [--material-ids "<id1,id2,...>"] [--content-key <key>] [--variant <v>] [--allow-repeat] [--dry-run] [--raw-content] [--verify]'
    );
    finish(cmd ? 1 : 0);
    return;
  }

  if (cmd === 'verify') {
    const mediaId = oneLine(args['media-id'] || args.mediaId);
    _verifyCtx = { mediaId };
    if (!mediaId) fail('缺少 --media-id <草稿 media_id>（例：node platforms/wechat.cjs verify --media-id <id>）');

    await ipPreflight();
    const cred = loadCredential(args['app-id'] || args.appId);
    _holder = tokenHolder(cred);
    const token = await _holder.get();

    const r = await findDraft(token, mediaId);
    if (r.error) fail(r.error);
    if (r.found) {
      console.log(`DRAFT_VERIFY: ok media_id=${mediaId} title=${r.title || '-'}`);
      finish(0);
      return;
    }
    console.log(`DRAFT_VERIFY: not_found media_id=${mediaId}`);
    finish(1);
    return;
  }

  await ipPreflight();
  const cred = loadCredential(args['app-id'] || args.appId);
  console.log(`凭证来源：${cred.source}（appId=${cred.appId}）`);
  _holder = tokenHolder(cred);
  const token = await _holder.get();

  if (cmd === 'check') {
    ok('token 获取成功，API 通道可用。');
    finish(0);
    return;
  }

  if (cmd === 'list') {
    const cnt = await countDrafts(token);
    if (cnt.errcode) fail(`查草稿数量失败：${JSON.stringify(cnt)}`);
    console.log(`草稿箱草稿总数：${cnt.total_count}`);
    const j = await listDrafts(token);
    if (j.errcode) fail(`取草稿列表失败：${JSON.stringify(j)}`);
    for (const it of j.item || []) {
      const news = (it.content && it.content.news_item) || [];
      const first = news[0] || {};
      const imgLen = (first.image_info && Array.isArray(first.image_info.image_list))
        ? first.image_info.image_list.length
        : 0;
      console.log(
        `  media_id …${String(it.media_id).slice(-8)}  ${it.update_time}  ` +
          `「${first.title || '(无标题)'}」 ${first.article_type || ''} ${imgLen} 图`
      );
    }
    finish(0);
    return;
  }

  // ── push ──────────────────────────────────────────────────────────────
  const rawMode = Boolean(args['raw-content'] || args.rawContent);
  const dryRun = Boolean(args['dry-run'] || args.dryRun);
  const wantVerify = Boolean(args.verify);

  let content = '';
  let rawContent = '';
  const bodyFile = args['body-file'] || args.bodyFile;
  if (bodyFile) {
    if (!fs.existsSync(bodyFile)) fail(`--body-file 不存在：${bodyFile}`);
    rawContent = fs.readFileSync(bodyFile, 'utf8').trim();
    content = rawMode ? rawContent : toPlainContent(rawContent);
    if (/undefined|NaN|\[object Object\]/.test(content)) {
      fail('[物料守卫] body-file 含 undefined/NaN，疑似上游生成 bug：先修文件再推送');
    }
  }

  // 上游稿件首行通常是 `# 标题`：没给 --title 就从首行提取，并从正文去掉这一行避免重复
  let bodyLines = rawContent ? rawContent.split(/\r?\n/) : [];
  let h1 = '';
  if (bodyLines.length && /^#\s+/.test(bodyLines[0])) {
    h1 = bodyLines[0].replace(/^#\s+/, '').trim();
    bodyLines = bodyLines.slice(1);
    if (content) {
      content = (rawMode ? bodyLines.join('\n') : toPlainContent(bodyLines.join('\n'))).trim();
    }
  }
  const title = String(args.title || h1 || '').trim();
  if (!title) fail('缺少 --title（newspic 标题必填，≤20 字）');
  if ([...title].length > TITLE_MAX) fail(`标题 ${[...title].length} 字超过 newspic 上限 ${TITLE_MAX} 字：${title}`);

  if (content) {
    if ([...content].length > BODY_MAX) fail(`正文 ${[...content].length} 字符超过 content 硬上限 ${BODY_MAX}。`);
    if ([...content].length > BODY_WARN) warn(`正文 ${[...content].length} 字符超过建议值 ${BODY_WARN}，贴图配文宜短。`);
  }
  const bodyBytes = Buffer.byteLength(content, 'utf8');
  if (bodyBytes > BODY_MAX_BYTES) {
    warn(`正文 UTF-8 字节数 ${bodyBytes} 超过安全上限 ${BODY_MAX_BYTES} bytes（当前 ${[...content].length} 字符），存在触发 errcode 45166 的风险。`);
  }

  // 防重复闸门（在上传任何永久素材之前）
  const contentKey = oneLine(args['content-key'] || args.contentKey);
  if (contentKey) {
    const variants = [
      ...new Set(
        [args.variant, 'image', 'default', '']
          .filter((v) => v !== undefined && v !== null)
          .map((v) => String(v).trim())
      ),
    ];
    let blocked = null;
    for (const variant of variants) {
      try {
        ledger.assertNotRepeated(cfg, {
          contentKey,
          platform: 'wechat',
          variant,
          allowRepeat: Boolean(args['allow-repeat'] || args.allowRepeat),
        });
      } catch (e) {
        blocked = e;
        break;
      }
    }
    if (blocked) fail(blocked.message);
  }

  const reuseIds = parseMaterialIds(args['material-ids'] || args.materialIds);
  const reuse = reuseIds.length > 0;
  if ((args['material-ids'] || args.materialIds) && !reuse) {
    fail('--material-ids 传了但没解析出任何 id（逗号分隔的 media_id 列表）');
  }

  let files = [];
  let expectedCount = 0;
  if (args.media) {
    files = listImages(args.media, args.count ? parseInt(args.count, 10) : 0);
    expectedCount = files.length;
  } else if (args.count) {
    expectedCount = parseInt(args.count, 10) || 0;
  }

  if (reuse) {
    if (!expectedCount) expectedCount = reuseIds.length;
    if (reuseIds.length !== expectedCount) {
      fail(
        `--material-ids 给了 ${reuseIds.length} 个素材，本次要贴 ${expectedCount} 张图，数量不一致 → 拒绝推送。\n` +
          `  对齐办法：--material-ids 的 id 个数 = 图集张数（--media 目录里的可用图，或 --count N）。`
      );
    }
    const dup = reuseIds.filter((id, i) => reuseIds.indexOf(id) !== i);
    if (dup.length) warn(`--material-ids 里有重复 id：${[...new Set(dup)].join(',')}（同一张图会被贴两次）`);
    console.log(`复用已上传素材 ${reuseIds.length} 张（不重新上传，不占新的素材库配额）：`);
    reuseIds.forEach((id, i) => console.log(`  ${i + 1}. …${id.slice(-6)}`));
  } else {
    if (!args.media) fail('缺少 --media <图片目录>（或用 --material-ids 复用已上传的素材）');
    console.log(`待上传 ${files.length} 张（首张即封面）：`);
    files.forEach((f) => console.log('  ' + path.basename(f)));
  }

  require('../lib/preflight.cjs').preflight({
    platform: 'wechat',
    bodyText: content,
    title,
    limits: { titleMax: TITLE_MAX, bodyMax: BODY_MAX, bodyMin: 1 },
  });

  if (dryRun) {
    console.log('');
    console.log('════════════════════════════════════════');
    console.log('DRY-RUN：没有上传任何素材，没有创建草稿。');
    console.log(`  标题    : ${title}（${[...title].length} 字 / 上限 ${TITLE_MAX}）`);
    console.log(`  正文    : ${[...content].length} 字符 / ${bodyBytes} UTF-8 bytes（硬上限 ${BODY_MAX} 字 / 安全线 ${BODY_MAX_BYTES} bytes）`);
    console.log(`  图片    : ${expectedCount} 张（上限 ${maxImages()}）`);
    console.log(`  内容模式: ${rawMode ? 'raw（原样透传）' : 'plain（已去 markdown 标题井号）'}`);
    console.log(
      `  素材模式: ${reuse ? `复用 ${reuseIds.length} 个已上传永久素材` : '重新上传（会占素材库配额）'}`
    );
    if (content) {
      console.log('');
      console.log('--- 将推送的 content 预览（前 400 字符）---');
      console.log(content.slice(0, 400));
      console.log('--- 预览结束 ---');
    }
    console.log('════════════════════════════════════════');
    finish(0);
    return;
  }

  const { create } = require('../lib/log.cjs');
  const log = create({ platform: 'wechat', kind: 'image' });
  log.step('素材清单', `${reuse ? reuseIds.length : files.length} 张${reuse ? '（复用已上传）' : ''}`);
  log.step('标题', `${[...title].length} 字`);

  const mediaIds = [];
  if (reuse) {
    mediaIds.push(...reuseIds);
    log.step('永久素材', `${mediaIds.length} 张（复用，未新增上传）`);
  } else {
    const uploaded = await mapWithConcurrency(files, 3, async (f) => {
      const mediaId = await uploadImage(token, f);
      console.log(`  已传永久素材：${path.basename(f)} → …${mediaId.slice(-6)}`);
      return mediaId;
    });
    mediaIds.push(...uploaded);
    log.step('永久素材上传', `${mediaIds.length} 张`);
  }

  console.log(`MATERIAL_IDS: ${mediaIds.join(',')}`);

  const draft = await pushDraft(token, { title, content, mediaIds });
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

  console.log(`DRAFT_MEDIA_ID: ${draft.media_id}`);
  ok(`贴图草稿已入草稿箱（newspic，${mediaIds.length} 图），media_id 尾号 …${draft.media_id.slice(-6)}`);
  log.step('草稿已入箱', `media_id 尾号 …${draft.media_id.slice(-6)}`);

  if (wantVerify) {
    const verifyToken = await _holder.get();
    const g = await getDraft(verifyToken, draft.media_id);
    if (g.errcode) {
      console.error(`草稿核验失败：${JSON.stringify(g)}`);
      console.error(`DRAFT_VERIFY: not_found media_id=…${draft.media_id.slice(-6)} errcode=${g.errcode}`);
      fail(`推草稿后进程内核验失败（草稿可能未落库）：${JSON.stringify(g)}`);
    }
    const f = (g.news_item && g.news_item[0]) || {};
    const imgs = (f.image_info && Array.isArray(f.image_info.image_list)) ? f.image_info.image_list.length : 0;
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
  }

  writeResultFile(args, {
    platform: 'wechat',
    status: 'ready',
    mediaIds,
    draftMediaId: draft.media_id,
  });
  log.finish('ok');
  console.log('\n下一步（契约，人工）：');
  console.log('  1. mp.weixin.qq.com「内容管理-草稿」核对贴图样式，点「发布」；');
  console.log('  2. 发布成功后回填你自己的发布记录（状态 + 文章链接）；');
  console.log('  3. 注意：material/add_material 传的是永久素材，会留在素材库并占配额，如需清理请到后台手动删除。');
  finish(0);
}

main().catch((e) => fail(e.stack || e.message));
