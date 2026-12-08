#!/usr/bin/env node
// platforms/wechat-article.cjs — 公众号长文（news 类型）官方 API 草稿通道
//
// 契约（红线）：
//   · 只推草稿箱（draft/add + getDraft 核验），绝不调用任何 freepublish / 群发接口。
//   · 长文平台不分期：整篇一条草稿，不切片、不截断；超过 20,000 字符直接报错指路网页通道。
//   · 防重复闸门在上传任何永久素材之前执行。

const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config.cjs');
const ledger = require('../lib/ledger.cjs');
const {
  loadCredential,
  ipPreflight,
  tokenHolder,
  uploadPermanentImage,
  uploadContentImage,
  addDraft,
  getDraft,
  countDrafts,
  mapWithConcurrency,
} = require('../lib/wechat-api.cjs');
const {
  WECHAT_CONTENT_MAX,
  fetchImage,
  charLen,
  extractImgSrcs,
  normalizeImgSrc,
  replaceImgSrcs,
  readPngSize,
} = require('../lib/longform.cjs');
const { readArgs, abs, allowRepeatFlag, materialGuard } = require('../lib/longform-browser.cjs');

const TITLE_MAX = 64;

function finish(code) {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 12000).unref();
}

function fail(msg) {
  console.error('❌ ' + msg);
  if (globalThis.__KIT_ARGS__) {
    finish(1);
    throw new Error(msg);
  }
  process.exit(1);
}

const ok = (msg) => console.log('✅ ' + msg);
const warn = (msg) => console.warn('⚠ ' + msg);
const log = (msg) => console.log('· ' + msg);

async function rehostImages(token, html, { mediaDir, dryRun, referer }) {
  const notes = [];
  const srcs = extractImgSrcs(html);
  if (!srcs.length) return { html, uploaded: 0, reused: 0, notes };

  const localFiles = [];
  if (mediaDir) {
    for (let i = 1; i <= srcs.length; i++) {
      const cands = [
        'img-' + String(i).padStart(2, '0') + '.jpg',
        'img-' + String(i).padStart(2, '0') + '.png',
      ];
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
      let ref = referer || '';
      if (!ref) {
        try { ref = new URL(norm.url).origin + '/'; } catch (_) { ref = ''; }
      }
      try {
        buf = await fetchImage(norm.url, { referer: ref });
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

async function main() {
  const args = readArgs();
  const cmd = args._[0];

  if (!cmd || !['check', 'plan', 'push', 'verify', 'list'].includes(cmd)) {
    console.log(
      '用法：\n' +
        '  node platforms/wechat-article.cjs check\n' +
        '  node platforms/wechat-article.cjs list\n' +
        '  node platforms/wechat-article.cjs plan --body-file <html> --title "<标题>"\n' +
        '  node platforms/wechat-article.cjs push --body-file <html> --cover <png> --title "<标题>" \\\n' +
        '       [--content-key <key>] [--media-dir <目录>] [--dry-run]\n' +
        '  node platforms/wechat-article.cjs verify --media-id <草稿media_id>'
    );
    finish(cmd ? 1 : 0);
    return;
  }

  // plan 模式不联网、不读凭证
  if (cmd === 'plan') {
    const bodyFile = abs(args.bodyFile);
    if (!bodyFile || !fs.existsSync(bodyFile)) fail('缺少或找不到 --body-file（长文正文 HTML）');
    const html = fs.readFileSync(bodyFile, 'utf8');
    const title = String(args.title || '').trim();
    if (!title) fail('缺少 --title（公众号图文标题必填）');
    const maxChars = parseInt(args['max-chars'] || String(WECHAT_CONTENT_MAX), 10) || WECHAT_CONTENT_MAX;
    const cap = Math.min(maxChars, WECHAT_CONTENT_MAX);
    if (charLen(html) > cap) {
      fail(
        '正文 ' + charLen(html) + ' 字符超微信 draft/add 硬上限 ' + cap + '。\n' +
          '  长文平台不分期：整篇一条草稿，不切片、不截断。\n' +
          '  → 请改走网页通道（platforms/wechat-article-browser.cjs）。'
      );
    }
    materialGuard(title + html, { step: 'wechat-article' });
    const imgSrcs = extractImgSrcs(html);
    console.log('');
    console.log('════════════════════════════════════════');
    console.log('  公众号长文（news 类型）· 只推草稿箱 · 整篇一稿（不分期）');
    console.log('  正文    : ' + bodyFile + '（' + charLen(html) + ' 字符 / API 上限 ' + cap + '）');
    console.log('  标题    : ' + title + '（' + charLen(title) + ' 字 / 上限 ' + TITLE_MAX + '）');
    console.log('  正文图  : ' + imgSrcs.length + ' 张');
    console.log('  将建草稿: 1 条（plan 不联网、不上传、不建草稿）');
    console.log('════════════════════════════════════════');
    finish(0);
    return;
  }

  await ipPreflight();
  const cred = loadCredential(args.appId || args['app-id']);
  const holder = tokenHolder(cred);
  const token = await holder.get();
  console.log('凭证来源：' + cred.source + '（appId=' + cred.appId + '）');

  if (cmd === 'check') {
    ok('token 获取成功，公众号长文 API 通道可用。');
    finish(0);
    return;
  }

  if (cmd === 'list') {
    const cnt = await countDrafts(token);
    if (cnt.errcode) fail('查草稿数量失败：' + JSON.stringify(cnt));
    console.log('草稿箱草稿总数：' + cnt.total_count);
    finish(0);
    return;
  }

  if (cmd === 'verify') {
    const mediaId = String(args['media-id'] || args.mediaId || '').trim();
    if (!mediaId) fail('缺少 --media-id（要核验的草稿 media_id）');
    const j = await getDraft(token, mediaId);
    if (j.errcode) {
      console.error('草稿核验失败：' + JSON.stringify(j));
      console.error('DRAFT_VERIFY: not_found media_id=…' + mediaId.slice(-6) + ' errcode=' + j.errcode);
      finish(1);
      return;
    }
    const f = (j.news_item && j.news_item[0]) || {};
    console.log('草稿在：标题「' + (f.title || '(无标题)') + '」 ' + (f.article_type || '') + ' 正文 ' + charLen(f.content || '') + ' 字符');
    console.log('DRAFT_VERIFY: ok media_id=…' + mediaId.slice(-6) + ' title=' + (f.title || ''));
    finish(0);
    return;
  }

  // push
  const bodyFile = abs(args.bodyFile);
  if (!bodyFile || !fs.existsSync(bodyFile)) fail('缺少或找不到 --body-file（长文正文 HTML）');
  const html = fs.readFileSync(bodyFile, 'utf8');
  const title = String(args.title || '').trim();
  if (!title) fail('缺少 --title（公众号图文标题必填）');

  const maxChars = parseInt(args['max-chars'] || String(WECHAT_CONTENT_MAX), 10) || WECHAT_CONTENT_MAX;
  if (maxChars > WECHAT_CONTENT_MAX) {
    warn('--max-chars ' + maxChars + ' 超过微信硬上限 ' + WECHAT_CONTENT_MAX + '，按硬上限执行');
  }
  const cap = Math.min(maxChars, WECHAT_CONTENT_MAX);

  if (charLen(html) > cap) {
    fail(
      '正文 ' + charLen(html) + ' 字符超微信 draft/add 硬上限 ' + cap + '。\n' +
        '  长文平台不分期：整篇一条草稿，不切片、不截断。\n' +
        '  → 请改走网页通道（platforms/wechat-article-browser.cjs）。'
    );
  }
  materialGuard(title + html, { step: 'wechat-article' });

  const contentKey = String(args.contentKey || '').trim();
  if (contentKey) {
    ledger.assertNotRepeated(cfg, {
      contentKey,
      platform: args.slot || 'wechat-article',
      variant: args.variant || 'longform',
      allowRepeat: allowRepeatFlag(args),
    });
    console.log('防重复检查通过（content_key=' + contentKey + '）');
  }

  const cover = abs(args.cover);
  if (!cover) fail('缺少 --cover（公众号长文必须有封面：thumb_media_id 必填）');
  if (!fs.existsSync(cover)) fail('封面不存在：' + cover);
  const cdim = readPngSize(cover);
  const csize = fs.statSync(cover).size;
  console.log('  封面    : ' + path.basename(cover) + '（' + (cdim ? cdim.w + 'x' + cdim.h : '非 PNG') + '，' + (csize / 1024 / 1024).toFixed(1) + 'MB）');

  const mediaDir = abs(args.mediaDir || args['media-dir']);
  const dryRun = Boolean(args['dry-run'] || args.dryRun);
  if (dryRun) {
    const r = await rehostImages(token, html, { mediaDir, dryRun: true, referer: args.referer });
    console.log('');
    console.log('  正文图  : ' + (r.reused + r.uploaded) + ' 张（' + r.reused + ' 张用本地物料，' + r.uploaded + ' 张需下载）');
    r.notes.forEach((n) => console.log('  ⚠ ' + n));
    console.log('');
    console.log('DRY-RUN：没有上传任何素材，没有创建草稿。');
    finish(0);
    return;
  }

  console.log('\n  ── 正文图转存（media/uploadimg）──');
  const rehost = await rehostImages(token, html, { mediaDir, dryRun: false, referer: args.referer });
  rehost.notes.forEach((n) => console.log('  ⚠ ' + n));
  console.log('  正文图  : ' + rehost.uploaded + ' 张已转存（' + rehost.reused + ' 张来自本地物料）');

  const finalContent = rehost.html;
  if (charLen(finalContent) > cap) {
    fail(
      '转存后正文 ' + charLen(finalContent) + ' 字符超微信 draft/add 硬上限 ' + cap + '（图床 URL 替换拉长了字符数）。\n' +
        '  长文平台不分期 → 不切片，请改走网页通道（platforms/wechat-article-browser.cjs）。'
    );
  }

  console.log('\n  ── 封面上传永久素材（material/add_material）──');
  const thumbId = await uploadPermanentImage(token, cover);
  console.log('  封面 media_id：…' + thumbId.slice(-8));

  if (charLen(title) > TITLE_MAX) {
    fail('标题 ' + charLen(title) + ' 字超公众号上限 ' + TITLE_MAX + '：' + title);
  }

  console.log('\n  ── 建草稿（draft/add，article_type=news）──');
  const article = {
    article_type: 'news',
    title,
    author: String(args.author || '').trim(),
    digest: String(args.digest || '').trim(),
    content: finalContent,
    content_source_url: String(args['source-url'] || args.sourceUrl || '').trim(),
    thumb_media_id: thumbId,
    need_open_comment: 0,
    only_fans_can_comment: 0,
  };
  const res = await addDraft(token, article);
  if (!res.media_id) {
    if (res.errcode === 48001) {
      fail('48001：账号无 draft/add 权限。到后台「设置与开发-接口权限」核对。');
    }
    if (res.errcode === 45166 || /content|字|长度/i.test(res.errmsg || '')) {
      fail(
        '推草稿失败（正文长度相关 errcode=' + res.errcode + '）:' + JSON.stringify(res) +
          '\n  长文平台不分期 → 不切片。请改走网页通道（platforms/wechat-article-browser.cjs）。'
      );
    }
    fail('推草稿失败：' + JSON.stringify(res));
  }
  const drafts = [{ mediaId: res.media_id, title, chars: charLen(finalContent) }];
  console.log('  ✓ 整篇已入草稿箱（1 条，' + charLen(finalContent) + ' 字符） media_id=…' + res.media_id.slice(-8));

  console.log('\n  ── 独立核验草稿是否落库 ──');
  const g = await getDraft(token, res.media_id);
  if (g.errcode) {
    fail(
      '核验失败 …' + res.media_id.slice(-6) + '：' + JSON.stringify(g) +
        '\n  ⚠ 封面已占永久素材配额，请到后台人工确认草稿与素材库。'
    );
  }
  console.log('  ✓ …' + res.media_id.slice(-6) + ' 在箱里（正文 ' + charLen(((g.news_item || [{}])[0] || {}).content || '') + ' 字符）');

  console.log('');
  console.log('DRAFT_MEDIA_IDS: ' + drafts.map((d) => d.mediaId).join(','));
  console.log('DRAFT_MEDIA_ID: ' + drafts[0].mediaId);
  console.log('DRAFT_COUNT: ' + drafts.length);
  console.log('');
  console.log('下一步（契约，人工）：');
  console.log('  1. mp.weixin.qq.com「内容管理-草稿」核对并人工点击「发布」；');
  console.log('  2. 封面为永久素材会保留在素材库并占配额；正文图不占永久素材配额。');
  finish(0);
}

if ((require.main === module || Boolean(globalThis.__KIT_ARGS__)) && !globalThis.__KIT_NO_AUTORUN) {
  main().catch((e) => {
    console.error('❌ ' + (e && e.message ? e.message : e));
    finish(1);
  });
}

module.exports = { rehostImages, main };
