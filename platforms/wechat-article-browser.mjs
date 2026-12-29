#!/usr/bin/env node
// platforms/wechat-article-browser.mjs — 公众号**长文**网页通道（ego lite 填单）
//
// ── 它和 platforms/wechat-article.mjs 有什么不同 ────────────────────────
//   wechat-article.mjs      官方 API（draft/add）——正文硬上限 2 万字符，
//                           双语长稿 5~7 万字符推不进去（002/003 两期实测）
//   wechat-article-browser.mjs（本脚本）：ego lite 填 mp.weixin.qq.com 编辑器
//                           → **右上角「导入」直接导 .md 文件** → 保存为草稿 → 停在「发表」前
//
// ── 正文通道（2026-11-26 定版：只用 html-paste）────────────────────────
//   ① **HTML 粘贴 ✅（唯一通路）**：喂**上游 wenyan 渲染的 HTML**（final-公众号.html），
//      正文图先经 media/uploadimg 全量转存 mmbiz 再改写 src。
//      ⚠️ 粘贴**必须走剪贴板原生 paste**：execCommand(insertHTML) 会让 mp 把正文存两遍
//         （2026-11-26 实测：归一化模型 + 原始源两份都进草稿 → 286614 字符 / 体例×2）。
//   ② 导入 MD 文件 ❌ **已停用**（2026-11-26 用户裁定：公众号正文必须用 wenyan 处理过的 HTML，
//      不能用 md 引用格式）：① mp 的 md 导入器把「草稿标题」写成 md 文件名（实测 5/5）；
//      ② md 的引用块撞公众号 300 字引用组件上限（本期 99 个 blockquote）。
//      代码保留但**默认禁用**（要显式传 allowMdImport=true 才能跑）。
//
// ── 红线（同 zhihu-article.mjs）───────────────────────────────────────
//   · 绝不点「发表 / 群发」—— 保存为草稿是安全动作（非发布）；「发表」只找不点，
//     handOff 把浏览器交还给用户，最后一击由人。
//   · 绝不自动登录 —— mp 未登录时首页是扫码页，按内容判定并停下让人扫码。
//   · 绝不替用户猜业务字段（封面裁剪 / 留言开关 / 原创声明 / 专栏归属）→ 留给人工。
//
// 用法（ego-run.ps1 注入参数）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/wechat-article-browser.mjs \
//         -ScriptArgs '{"source":"translation","contentKey":"…","delivery":"…","slot":"wechat-article",
//                       "mode":"md-import|html-paste（默认 md-import）",
//                       "bodyFile":"<md-import: final-知乎-import.md / html-paste: final-公众号.html>",
//                       "imgDir":"<html-paste: 动图末帧目录 doc-9x16/img>",
//                       "title":"…","author":"…",
//                       "doSettings":"true",
//                       "digest":"<译旨，120 字内>","collection":"<合集名，如 新文章翻译>",
//                       "cover":"<3.35:1 封面，html-paste 模式走「从正文选择」时可不传>"}'
// 发表前人工两件：原文链接（贴原文 URL）+ 创作来源（内容由AI生成）——自动化不弹面板（2026-11-15 POC）
//                 html-paste 模式还要删掉文末的 stitch 封面源图（封面已从它转存）

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser, findClickable } from '../lib/longform-browser.mjs';
import { clickVerified } from '../lib/click.mjs';
import { pasteHtml, findInput, fillTitle } from '../lib/paste-html.mjs';
import { log, warn, slash } from '../lib/runtime.mjs';
import { extractImgSrcs, fetchImage } from '../lib/longform.mjs';
import { loadCredential, ipPreflight, tokenHolder, uploadContentImage, uploadPermanentImage } from '../lib/wechat-api.mjs';
import crypto from 'node:crypto';

const PLATFORM = 'wechat-article-browser';

// mp 编辑器：**标题和正文都是 ProseMirror**（POC 实测）——
//   第一个 .ProseMirror 是标题（#js_title_main），正文在 #ueditor_0.mock-iframe 里。
//   选择器必须正文优先，否则标题填充后回读/激活全落在标题上。
const EDITOR_SEL = [
  '#ueditor_0 .ProseMirror',
  '.mock-iframe-body .ProseMirror',
  '.ProseMirror[contenteditable="true"]',
];

const TITLE_PH = ['请输入标题', '标题'];
const PUBLISH_TEXTS = ['发表', '群发', '定时发表'];
const IMPORT_TEXTS = ['导入', '导入文档', '导入 Markdown', '导入MD'];

// 「恢复上次未保存的草稿」弹窗上的放弃键
const DISCARD_TEXTS = ['不恢复', '放弃修改', '不使用', '放弃草稿'];

/** 放弃键的矩形坐标（只认 button / div[role=button] / a）—— 给 clickVerified 量坐标、校验落点用 */
const findDiscardBtn = (page) =>
  page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('div[role=button]'),
        ...document.querySelectorAll('a'),
      ];
      for (const t of list) {
        const hit = els.find((e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 10);
        if (!hit) continue;
        const r = hit.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      return null;
    }, DISCARD_TEXTS)
    .catch(() => null);

/**
 * 外链图 → mmbiz 转存（html-paste 模式用）：**R11 起动图 gif 保留本体上传**（R10 实测：
 * 编辑器原样保动画，URL wx_fmt=gif —— 旧「读 --img-dir 末帧 jpg」的静默转静态兜底废除，
 * 末帧 jpg 只作为 gif 物料缺失时的显式降级并大声告警）；其余 fetch+upload；
 * mmbiz 已转的跳过；缓存写 bodyFile 同目录；任一失败硬失败。
 */
async function transferImages({ args, html, STEP }) {
  const srcs = extractImgSrcs(html);
  if (!srcs.length) return html;
  const imgDir = String(args.imgDir || '').trim();
  const cachePath = path.join(path.dirname(args.bodyFile), '.mp-transfer-cache.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (_) { /* 首次无缓存 */ }

  const cred = loadCredential(args.appId || '');
  await ipPreflight({ log: (m) => log(STEP, m), warn: (m) => warn(STEP, m) });
  const holder = tokenHolder(cred);
  const token = await holder.get();

  const bodyDir = path.dirname(args.bodyFile);
  const deliveryRoot = path.dirname(bodyDir);
  const localMlDir = args.mediaDir || path.join(deliveryRoot, 'media-longform');
  const localPool = fs.existsSync(localMlDir)
    ? fs
        .readdirSync(localMlDir)
        .filter((f) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
        .map((f) => path.join(localMlDir, f))
    : [];

  const map = new Map();
  const failures = [];
  for (let i = 0; i < srcs.length; i++) {
    const src = srcs[i];
    if (/mmbiz\.qpic\.cn/.test(src)) { map.set(src, src); continue; }
    const cacheKey = src.length + ':' + src.slice(-48);
    if (cache[cacheKey]) { map.set(src, cache[cacheKey]); log(STEP, '图 ' + (i + 1) + ' 命中转存缓存'); continue; }
    let buf;
    let filename = 'img-' + (i + 1) + '.jpg';
    try {
      if (/\.gif($|[?#])/i.test(src)) {
        // R11：动图优先用投递单登记的 **gif 本体**（保动画上传；媒体上传接口收 gif）。
        const nn = String(i + 1).padStart(2, '0');
        const candidates = [
          imgDir ? path.join(imgDir, 'img-' + nn + '.gif') : '',
          localPool[i] && /\.gif$/i.test(localPool[i]) ? localPool[i] : '',
          localPool.find((f) => /\.gif$/i.test(f)) || '',
        ].filter(Boolean);
        const gifLocal = candidates.find((f) => fs.existsSync(f));
        if (gifLocal) {
          buf = fs.readFileSync(gifLocal);
          filename = 'img-' + (i + 1) + '.gif';
          log(STEP, `图 ${i + 1}/${srcs.length}：动图本体 ${path.basename(gifLocal)}（保动画上传）`);
        } else {
          // gif 本体缺失 → 显式降级末帧 jpg（旧行为），但**大声告警**，不再静默转静态
          const local = imgDir ? path.join(imgDir, 'img-' + nn + '.jpg') : '';
          if (!imgDir || !fs.existsSync(local)) {
            throw new Error('动图 ' + filename + ' 缺 gif 本体（media-longform/ 或 --img-dir 找 img-' + nn + '.gif），也不存在末帧 img-' + nn + '.jpg');
          }
          buf = fs.readFileSync(local);
          filename = 'img-' + (i + 1) + '.jpg';
          warn(STEP, `图 ${i + 1}：gif 本体缺失 → **降级用末帧静态图** ${path.basename(local)}（正文该图将不动，请人工知情）`);
        }
      } else if (localPool[i] && fs.existsSync(localPool[i])) {
        // 优先使用投递单自带的本地 media-longform/ 副本（零网络拉取风险、秒级完成）
        buf = fs.readFileSync(localPool[i]);
        const ext = path.extname(localPool[i]).toLowerCase() || '.png';
        filename = 'img-' + (i + 1) + ext;
        log(STEP, `图 ${i + 1}/${srcs.length}：读取本地副本 ${path.basename(localPool[i])}（${(buf.length / 1024).toFixed(0)}KB）`);
      } else {
        log(STEP, `图 ${i + 1}/${srcs.length}：开始拉取外链 ${src.slice(0, 60)}…`);
        buf = await fetchImage(src);
        const png = buf.length > 1 && buf[0] === 0x89 && buf[1] === 0x50;
        const gif = buf.length > 5 && buf.toString('ascii', 0, 3) === 'GIF';
        filename = 'img-' + (i + 1) + '.' + (gif ? 'gif' : png ? 'png' : 'jpg');
        log(STEP, `图 ${i + 1}/${srcs.length}：已下载 ${(buf.length / 1024).toFixed(0)}KB`);
      }
      const url = await uploadContentImage(token, buf, filename);
      cache[cacheKey] = url;
      map.set(src, url);
      log(STEP, `图 ${i + 1}/${srcs.length} 转存 ✓ mmbiz`);
    } catch (err) {
      const msg = '图 ' + (i + 1) + '（' + src.slice(0, 70) + '…）：' + (err && err.message ? err.message : err);
      warn(STEP, '外链图转存失败：' + msg);
      failures.push(msg);
    }
  }
  try { fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2)); } catch (_) { /* 缓存写不进不阻断 */ }
  if (failures.length) {
    throw new Error(
      '外链图转存失败 ' + failures.length + '/' + srcs.length + ' 张（绝不粘缺图稿）：\n  · ' +
        failures.join('\n  · ') +
        '\n  → 常见原因：出口 IP 不在公众号白名单（按 ipPreflight 提示去后台加）、或源图 >1MB'
    );
  }
  let out = html;
  for (const [from, to] of map) out = out.split(from).join(to);
  return out;
}

/** 进编辑器：mp 首页取 token → 同页直达「新的图文」编辑器（不开新标签页） */
async function openEditor({ page, STEP }) {
  await page.goto('https://mp.weixin.qq.com/', { timeout: 60000 });

  // 登录墙：mp 未登录时 URL 不变，首页就是扫码页 → **按内容判定**（红线 2：不自动登录）
  const st = await page
    .evaluate(() => {
      const t = (document.body && document.body.textContent) || '';
      const qr = !!document.querySelector(
        '.login__container, .login_type, [class*="login__type"], .qrcode, [class*="scanqq"], [class*="scan"]'
      );
      return { scan: qr || t.includes('扫码登录') || t.includes('使用微信扫一扫'), ok: /图文消息|草稿箱|新的图文|发表内容/.test(t) };
    })
    .catch(() => ({ scan: true, ok: false }));
  if (st.scan && !st.ok) {
    throw new Error(
      '公众号未登录（mp.weixin.qq.com 显示扫码页）\n' +
        '请在 ego lite 窗口里手动扫码登录后重跑 —— 本脚本**不会**自动登录。'
    );
  }

  // token：首页全局变量里有；拿不到就报错指路（不猜 URL）
  const token = await page
    .evaluate(() => {
      try {
        return (
          (window.wx && window.wx.commonData && window.wx.commonData.data && window.wx.commonData.data.token) ||
          (window.data && window.data.token) ||
          (window.cgiData && window.cgiData.token) ||
          new URLSearchParams(location.search).get('token') ||
          ''
        );
      } catch (_) {
        return '';
      }
    })
    .catch(() => '');
  if (!token) {
    throw new Error(
      '拿不到 mp token（页面改版？）\n' +
        '  → 人工在 ego lite 窗口里确认已登录，再改这里的 token 提取逻辑'
    );
  }

  // 同页直达编辑器（type=77 = 新版图文编辑器）——不开新标签页，
  // 引擎后续的标题/导入/停机线都作用在这一个 page 上。
  const editorUrl =
    'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&action=edit&type=77&lang=zh_CN&token=' +
    encodeURIComponent(token);
  await page.goto(editorUrl, { timeout: 60000 });

  // 「恢复上次未保存的草稿」弹窗：出现就**放弃**——旧内容混进新填单是内容事故
  //   （上一轮失败的残留按台账口径属于「失败残留」，重填即可）
  //   ⚠️ 2026-12-23：点之前校验坐标上确实是「不恢复」这类键 —— 它旁边就是「恢复」，
  //   点歪一下旧草稿就恢复了；点完以「弹窗消失」为准。
  await new Promise((r) => setTimeout(r, 1800));
  const disc = await findClickable(page, DISCARD_TEXTS);
  if (disc) {
    const gone = async () => !(await findClickable(page, DISCARD_TEXTS));
    const r = await clickVerified(page, {
      locate: () => findDiscardBtn(page),
      want: { texts: DISCARD_TEXTS },
      until: gone,
      untilMs: 3000,
      label: '放弃自动保存的旧草稿',
      log: (_tag, msg) => log(STEP, msg),
    });
    let dismissed = r.ok;
    if (!dismissed && r.found) {
      // until 只是「没等到」：再确认一次弹窗还在不在
      await new Promise((res) => setTimeout(res, 1500));
      dismissed = await gone();
    }
    if (!dismissed && r.found) {
      throw new Error(`「恢复上次未保存的草稿」弹窗没关掉（${r.why}）—— 请在 ego lite 窗口里点「不恢复」后重跑`);
    }
    if (r.found) log(STEP, '已放弃自动恢复的旧草稿');
    else {
      // 放弃键不是 button / a（findClickable 连 span 也认）→ 量不到矩形 → 退回原来的按文案坐标点
      await page.mouse.click(disc.x, disc.y, { label: '放弃自动保存的旧草稿' });
      log(STEP, '已放弃自动恢复的旧草稿（放弃键不是按钮元素，按文案坐标点，落点未校验）');
    }
  }
}

/**
 * 文章设置三件自动 + 两件人工（2026-11-16 定版，003 期实测口径）：
 *   ① 摘要（120 字）：args.digest（译旨，covers/copy.json epigraph 去 <br>）
 *      —— 展开「文章设置」面板 → 点 textarea.js_desc → Ctrl+A → CDP insertText
 *      （合成 value/input 事件 mp 不认；CDP insertText = 真实键盘注入，计数器会动）
 *   ② 创作来源＝内容由AI生成：**payload 拦截 patch**（保存请求 sub=update 发出前改写）
 *      —— claim_source_type0 = 1（1=内容由AI生成；2=素材来源官方媒体/网络新闻；
 *      3=内容剧情演绎仅供娱乐；其余值未探明）+ req.idx_infos[0].claim_source.type
 *      —— XHR 与 fetch 双钩都要挂（mp 保存走哪条不定）
 *   ③ 合集：args.collection（如「新文章翻译」）—— 点合集行 → 「请选择合集」下拉 → 选 → 确认
 *   ④ 人工两件（POC 反复尝试不弹面板，各一次点击）：原文链接（贴原文 URL）+
 *      创作来源面板的「未添加」复核。封面：从图片库选择（封面先经 API add_material
 *      入素材库，占 1 条永久配额）——**不要**用「从正文选择」（会把封面图留在正文里）。
 */
async function fillArticleSettings({ page, args, STEP, job, fieldsReport }) {
  const openComment =
    args.openComment === true ||
    args.openComment === 'true' ||
    job?.fields?.open_comment === true;
  const wantOriginal =
    args.original === true ||
    args.original === 'true' ||
    job?.fields?.original === true;
  const hasAnySetting = Boolean(
    String(args.doSettings || '') === 'true' ||
      args.digest ||
      args.collection ||
      args.sourceUrl ||
      args.claimSource ||
      args.aiGenerated !== undefined ||
      openComment ||
      wantOriginal
  );
  if (!hasAnySetting) return;

  // ② 创作来源 / 原文链接 / 开启留言：payload 拦截 + 页面设置项双路协同
  const explicitClaimSource =
    args.claimSource !== undefined
      ? String(args.claimSource).trim()
      : job?.fields?.claim_source !== undefined && job?.fields?.claim_source !== null
        ? String(job.fields.claim_source).trim()
        : args.aiGenerated === true || job?.fields?.ai_generated === true
          ? '1'
          : args.claim !== undefined
            ? String(args.claim).trim()
            : '';
  const claim = explicitClaimSource;
  if (claim || args.sourceUrl || openComment) {
    await page.evaluate(({ url, claim, openComment }) => {
      window.__patched = null;
      const patchBody = (body) => {
        try {
          const p = new URLSearchParams(body);
          if (url) {
            // 现网（2026-12-21 实测）保存请求的真实字段名是 sourceurl0；旧名仅兼容保留
            p.set('sourceurl0', url);
            p.set('source_url0', url);
            p.set('content_source_url0', url);
          }
          if (claim) p.set('claim_source_type0', claim);
          if (openComment) {
            p.set('need_open_comment0', '1');
            p.set('only_fans_can_comment0', '0');
          }
          const reqRaw = p.get('req');
          if (reqRaw) {
            const req = JSON.parse(reqRaw);
            if (req.idx_infos && req.idx_infos[0]) {
              if (claim) req.idx_infos[0].claim_source = { type: Number(claim) };
              if (url) req.idx_infos[0].source_url = url;
              if (openComment) {
                req.idx_infos[0].need_open_comment = 1;
                req.idx_infos[0].only_fans_can_comment = 0;
              }
            }
            p.set('req', JSON.stringify(req));
          }
          window.__patched = { claim, url, openComment };
          return p.toString();
        } catch (e) { window.__patched = { err: String(e).slice(0, 100) }; return body; }
      };
      const origFetch = window.fetch;
      window.fetch = function (...args2) {
        const u = typeof args2[0] === 'string' ? args2[0] : (args2[0] && args2[0].url) || '';
        if (/sub=update/.test(u) && args2[1] && typeof args2[1].body === 'string') {
          args2[1] = Object.assign({}, args2[1], { body: patchBody(args2[1].body) });
        }
        return origFetch.apply(this, args2);
      };
      const XHR = window.XMLHttpRequest.prototype.open;
      window.XMLHttpRequest.prototype.open = function (method, url2, ...rest) {
        this.__opUrl = String(url2);
        const origSend = this.send;
        this.send = function (body) {
          if (/sub=update/.test(this.__opUrl || '') && typeof body === 'string') body = patchBody(body);
          return origSend.call(this, body);
        };
        return XHR.apply(this, arguments);
      };
    }, { url: String(args.sourceUrl || ''), claim, openComment }).then(() => log(STEP, `文章设置拦截器就绪 (claim=${claim || 'unset'}, url=${args.sourceUrl ? 'set' : 'unset'}, openComment=${openComment})`));
  }

  // 展开「文章设置」面板（确保下方摘要 / 原创 / 留言 / 合集 / 创作来源行可见）
  const fold = await page.evaluate(() => {
    const alt = [...document.querySelectorAll('div, span, a')].filter((e) => (e.textContent || '').trim() === '文章设置' && e.getBoundingClientRect().width > 5);
    const hit = alt[0];
    if (!hit) return null;
    hit.scrollIntoView({ block: 'center', inline: 'center' });
    const r = hit.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }).catch(() => null);
  if (fold) {
    await page.mouse.click(fold.x, fold.y, { label: '展开文章设置' });
    await new Promise((r) => setTimeout(r, 1000));
  }

  // ②a 界面强制核验「留言」= 开启 + 「谁可以留言」= 「所有人」（绝不允许停在「已关注7天及以上的人」）
  let commentUiApplied = false;
  let commentDetail = 'payload';
  if (openComment) {
    const cmtTrigger = await page
      .evaluate(() => {
        const cell = document.querySelector('.js_interaction_cell');
        if (cell) {
          cell.scrollIntoView({ block: 'center', inline: 'center' });
          const sw = cell.querySelector('.js_interaction') || cell;
          const r = sw.getBoundingClientRect();
          return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        const row = [...document.querySelectorAll('[class*=setting-group], .setting-group__item, .frm_control_group, div')].find((e) => {
          const r = e.getBoundingClientRect();
          const t = (e.textContent || '').trim();
          return r.width > 100 && r.height > 20 && r.height < 140 && /^留言/.test(t);
        });
        if (!row) return { ok: false };
        row.scrollIntoView({ block: 'center', inline: 'center' });
        const r = row.getBoundingClientRect();
        return { ok: true, x: r.x + r.width - 60, y: r.y + r.height / 2 };
      })
      .catch(() => ({ ok: false }));
    if (cmtTrigger?.ok && cmtTrigger.x) {
      await page.mouse.click(cmtTrigger.x, cmtTrigger.y, { label: '打开留言设置弹窗' });
      let everyoneOk = false;
      let modalClosed = false;
      for (let attempt = 0; attempt < 4; attempt++) {
        await new Promise((r) => setTimeout(r, 700));
        // 先确保「留言开关」ON 且「所有人」单选已选
        const prepStep = await page
          .evaluate(() => {
            const all = [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog')].filter((d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              const t = d.textContent || '';
              return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 260 && r.height > 180 && t.includes('留言开关') && t.includes('确定');
            });
            all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const dlg = all[0];
            if (!dlg) return { open: false };
            const sw = dlg.querySelector('label.weui-desktop-switch input[type="checkbox"], input[type="checkbox"]');
            if (sw && !sw.checked) sw.click();
            const allPeople = [...dlg.querySelectorAll('label.weui-desktop-form__check-label, label')].find(
              (l) => (l.textContent || '').replace(/\s+/g, '') === '所有人'
            );
            let everyoneChecked = false;
            if (allPeople) {
              const rad = allPeople.querySelector('input[type="radio"]');
              if (!rad || !rad.checked) allPeople.click();
              everyoneChecked = Boolean(allPeople.querySelector('input[type="radio"]')?.checked ?? true);
            }
            return { open: true, everyoneChecked };
          })
          .catch(() => ({ open: false }));
        if (!prepStep?.open) {
          modalClosed = true;
          break;
        }
        if (prepStep.everyoneChecked) everyoneOk = true;
        // 等待 Vue 更新「确定」按钮的 weui-desktop-btn_disabled 状态
        await new Promise((r) => setTimeout(r, 350));
        // 直接在弹窗内 DOM click 可用的「确定」；若「确定」带 weui-desktop-btn_disabled（原本已是开启+所有人）→ 点「取消」或关闭按钮！
        const closeRes = await page
          .evaluate(() => {
            const all = [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog')].filter((d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              const t = d.textContent || '';
              return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 260 && r.height > 180 && t.includes('留言开关') && t.includes('确定');
            });
            all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
            const dlg = all[0];
            if (!dlg) return { open: false };
            const btns = [...dlg.querySelectorAll('button, a.weui-desktop-btn')].filter((b) => b.getBoundingClientRect().width > 10);
            const okBtn = btns.find((b) => /^(确定|确认|开启留言|保存)$/.test((b.textContent || '').trim()));
            const cancelBtn = btns.find((b) => /^取消$/.test((b.textContent || '').trim()));
            const closeBtn = dlg.querySelector('button.weui-desktop-dialog__close-btn');
            const okDisabled = !okBtn || Boolean(okBtn.disabled) || /disabled/i.test(String(okBtn.className || ''));
            const target = !okDisabled ? okBtn : cancelBtn || closeBtn;
            if (!target) return { open: true, clicked: null };
            target.click();
            return { open: true, clicked: (target.textContent || '').trim() || 'close-btn' };
          })
          .catch(() => ({ open: false }));
        if (!closeRes?.open) {
          modalClosed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
        const stillOpen = await page
          .evaluate(() =>
            [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog')].some((d) => {
              const r = d.getBoundingClientRect();
              const st = getComputedStyle(d);
              const t = d.textContent || '';
              return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 260 && r.height > 180 && t.includes('留言开关') && t.includes('确定');
            })
          )
          .catch(() => false);
        if (!stillOpen) {
          modalClosed = true;
          break;
        }
      }
      commentUiApplied = true;
      commentDetail = everyoneOk ? '所有人可留言' : 'ui+payload';
      log(STEP, `留言已设为「${commentDetail}」（弹窗已关=${modalClosed}）✓`);
    }
  }

  // ②b 界面勾选「创作来源」（含AI生成内容，采用已实测验证的 .claim_source_label_wrapper 精确路径）
  let claimUiApplied = false;
  if (claim === '1') {
    const claimRow = await page
      .evaluate(() => {
        const lbl = document.querySelector('label.claim_source_label_wrapper');
        if (lbl) {
          lbl.scrollIntoView({ block: 'center', inline: 'center' });
          const sel = lbl.querySelector('.js_claim_source_selected');
          const selText = (sel?.textContent || '').trim();
          const selVis = sel && getComputedStyle(sel).display !== 'none' && selText.length > 0;
          if (selVis && /AI/.test(selText)) return { already: true, text: selText };
          const trig = lbl.querySelector('.js_claim_source_desc') || lbl;
          const r = trig.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        const row = [...document.querySelectorAll('[class*=setting-group], .setting-group__item, div')].find((e) => {
          const r = e.getBoundingClientRect();
          const t = (e.textContent || '').trim();
          return r.width > 100 && r.height > 20 && r.height < 120 && /^创作来源/.test(t);
        });
        if (!row) return null;
        row.scrollIntoView({ block: 'center', inline: 'center' });
        if (/内容由AI生成|含AI/.test(row.textContent || '')) return { already: true };
        const r = row.getBoundingClientRect();
        return { x: r.x + Math.min(r.width - 40, 220), y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (claimRow?.already) {
      claimUiApplied = true;
      log(STEP, `创作来源已显示「${claimRow.text || '含AI生成内容'}」✓`);
    } else if (claimRow) {
      await page.mouse.click(claimRow.x, claimRow.y, { label: '打开创作来源' });
      await new Promise((r) => setTimeout(r, 1100));
      const aiOpt = await page
        .evaluate(() => {
          const opts = [...document.querySelectorAll('label.weui-desktop-form__check-label, label, li, span')].filter((e) => {
            const t = (e.textContent || '').replace(/\s+/g, '');
            const r = e.getBoundingClientRect();
            return r.width > 30 && r.height > 14 && /含AI生成内容|内容由AI生成/.test(t) && t.length <= 16;
          });
          opts.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
          const opt = opts[0];
          if (!opt) return null;
          const r = opt.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null);
      if (aiOpt) {
        await page.mouse.click(aiOpt.x, aiOpt.y, { label: '选含AI生成内容' });
        await new Promise((r) => setTimeout(r, 700));
        // ⚠ 2026-12-21 实测：创作来源弹窗高 844 > 窗口视口 612，「确认」在视口外 →
        //   page.mouse.click 坐标点不中 → 弹窗一直挡着，摘要/保存全被遮罩吃掉。
        //   改成滚入视口 + DOM click，并回查弹窗是否真关闭。
        let claimDialogClosed = false;
        for (let attempt = 0; attempt < 3 && !claimDialogClosed; attempt++) {
          const confirm = await page
            .evaluate(() => {
              const vis = (d) => {
                const r = d.getBoundingClientRect();
                const st = getComputedStyle(d);
                return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 300 && r.height > 120;
              };
              const dlg = [...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog, [role="dialog"]')].filter(
                (d) => vis(d) && /声明类型|含AI生成内容/.test(d.textContent || '')
              )[0];
              if (!dlg) return { open: false, clicked: false };
              const b = [...dlg.querySelectorAll('button, .weui-desktop-btn')].find(
                (x) => /^(确定|确认|保存)$/.test((x.textContent || '').trim())
              );
              if (!b) return { open: true, clicked: false };
              b.scrollIntoView({ block: 'center' });
              b.click();
              return { open: true, clicked: true };
            })
            .catch(() => ({ open: false, clicked: false }));
          await new Promise((r) => setTimeout(r, 900));
          if (!confirm.open) {
            claimDialogClosed = true;
            break;
          }
          claimDialogClosed = await page
            .evaluate(() => {
              const vis = (d) => {
                const r = d.getBoundingClientRect();
                const st = getComputedStyle(d);
                return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 300 && r.height > 120;
              };
              return ![...document.querySelectorAll('.weui-desktop-dialog__wrp, .weui-desktop-dialog')].some(
                (d) => vis(d) && /声明类型/.test(d.textContent || '')
              );
            })
            .catch(() => false);
        }
        if (!claimDialogClosed) warn(STEP, '创作来源弹窗没关掉（确认按钮没点到）—— 后面的设置可能被遮挡，请人工核对');
        const claimSelNow = await page
          .evaluate(() => (document.querySelector('label.claim_source_label_wrapper .js_claim_source_selected')?.textContent || '').trim())
          .catch(() => '');
        claimUiApplied = Boolean(claimSelNow && /AI/.test(claimSelNow)) || claimDialogClosed;
        log(STEP, `创作来源已选「${claimSelNow || '含AI生成内容'}」（弹窗已关=${claimDialogClosed}）✓`);
      }
    }
  }

  // ②c 界面勾选「原创声明」（仅当显式 original: true）
  let originalApplied = false;
  if (wantOriginal) {
    originalApplied = await page
      .evaluate(() => {
        const row = [...document.querySelectorAll('[class*=setting-group], .setting-group__item, div')].find((e) => {
          const r = e.getBoundingClientRect();
          const t = (e.textContent || '').trim();
          return r.width > 100 && r.height > 20 && r.height < 120 && /^原创/.test(t);
        });
        if (!row) return false;
        row.scrollIntoView({ block: 'center', inline: 'center' });
        if (/已声明原创/.test(row.textContent || '')) return true;
        const btn = row.querySelector('a, button, [class*="switch"], [role="button"]') || row;
        btn.click();
        return true;
      })
      .catch(() => false);
    if (originalApplied) log(STEP, '已触发原创声明入口（请人工核对作者与声明协议）');
  }

  // 原文链接（后面 ②d 界面填入使用；先声明，避免 fieldsReport 提前引用）
  const wantUrl = String(args.sourceUrl || '').trim();
  let sourceUrlUiApplied = false;

  if (fieldsReport) {
    if (claim) fieldsReport.applied('ai_generated', job?.field_sources?.claim_source || job?.field_sources?.ai_generated || 'args', claim, claimUiApplied ? '内容由AI生成' : claim);
    else if (args.aiGenerated === false || job?.fields?.ai_generated === false) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
    else fieldsReport.skippedUnset('ai_generated', 'unset');
    if (args.sourceUrl) fieldsReport.applied('source_url', job?.field_sources?.source_url || 'args', args.sourceUrl, sourceUrlUiApplied ? 'ui+payload' : 'payload');
    else fieldsReport.skippedUnset('source_url', 'unset');
    if (openComment) fieldsReport.applied('open_comment', job?.field_sources?.open_comment || 'args', true, commentUiApplied ? commentDetail : 'payload');
    else fieldsReport.skippedUnset('open_comment', 'unset');
    if (wantOriginal) {
      if (originalApplied) fieldsReport.applied('original', job?.field_sources?.original || 'args', true, 'triggered');
      else fieldsReport.unverified('original', job?.field_sources?.original || 'args', true, 'original_row_not_found');
    } else {
      fieldsReport.skippedUnset('original', 'unset');
    }
  }

  // ① 摘要：点入 → Ctrl+A → CDP insertText
  if (args.digest) {
    const ta = await page.evaluate(() => {
      const el = document.querySelector('textarea.js_desc');
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 5 };
    });
    if (!ta || !ta.visible) { warn(STEP, '摘要框不可见（面板没展开）—— 摘要人工补'); }
    else {
      await page.mouse.click(ta.x, ta.y, { label: '聚焦摘要框' });
      await page.keyboard.press('Control+a');
      await new Promise((r) => setTimeout(r, 400));
      await page.keyboard.insertText(String(args.digest).split('<br>').join(' '));
      await new Promise((r) => setTimeout(r, 900));
      const digNow = await page
        .evaluate(() => {
          const el = document.querySelector('textarea.js_desc');
          return el ? String(el.value || '') : '';
        })
        .catch(() => '');
      if (digNow.trim()) log(STEP, '摘要已 insertText（回读 ' + digNow.length + ' 字）✓');
      else warn(STEP, '摘要 insertText 后回读为空 —— 请人工补摘要');
    }
  }

  // ②d 原文链接（界面弹层填入；2026-12-21 实测：旧拦截器写的 source_url0 不是现网字段，
  //   真实保存键是 sourceurl0，界面填还能让页面状态同步，重载保存不会再被清空）
  if (wantUrl) {
    const openedUrl = await page
      .evaluate(() => {
        const lbl = [...document.querySelectorAll('label.frm_checkbox_label')].find(
          (l) => (l.querySelector('.lbl_content')?.textContent || '').trim() === '原文链接'
        );
        const item = lbl?.closest('.setting-group__checkbox-item') || lbl;
        if (!item) return false;
        item.scrollIntoView({ block: 'center', inline: 'center' });
        const trig = item.querySelector('.allow_click_opr') || item;
        trig.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      })
      .catch(() => false);
    if (!openedUrl) {
      warn(STEP, '没找到原文链接行（由保存拦截器 sourceurl0 兜底）');
    } else {
      await new Promise((r) => setTimeout(r, 1000));
      const inpPos = await page
        .evaluate(() => {
          const inp = document.querySelector('input.js_url[name="source_url"], input[placeholder="输入或粘贴原文链接"]');
          if (!inp) return null;
          const r = inp.getBoundingClientRect();
          if (r.width < 5 || r.height < 5) return null;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null);
      if (!inpPos) {
        warn(STEP, '原文链接弹层输入框没出现（由保存拦截器 sourceurl0 兜底）');
      } else {
        await page.mouse.click(inpPos.x, inpPos.y, { label: '聚焦原文链接输入框' });
        await page.keyboard.press('Control+a');
        await page.keyboard.insertText(wantUrl);
        await new Promise((r) => setTimeout(r, 500));
        const okClicked = await page
          .evaluate(() => {
            const bar = [...document.querySelectorAll('.popover_bar, .popover_inner')].find(
              (x) => x.getBoundingClientRect().width > 0 && /确定/.test(x.textContent || '')
            );
            const b = bar && [...bar.querySelectorAll('a, button')].find((x) => (x.textContent || '').trim() === '确定');
            if (!b) return false;
            b.click();
            return true;
          })
          .catch(() => false);
        await new Promise((r) => setTimeout(r, 1000));
        const rowText = await page
          .evaluate(() => {
            const lbl = [...document.querySelectorAll('label.frm_checkbox_label')].find(
              (l) => (l.querySelector('.lbl_content')?.textContent || '').trim() === '原文链接'
            );
            return (lbl?.closest('.setting-group__checkbox-item')?.textContent || '').replace(/\s+/g, ' ').trim();
          })
          .catch(() => '');
        sourceUrlUiApplied = Boolean(okClicked) && rowText.includes(wantUrl);
        if (sourceUrlUiApplied) log(STEP, '原文链接已填入（界面回读一致）✓');
        else warn(STEP, '原文链接界面填入未确认（' + (rowText || 'row_not_found') + '）→ 保存拦截器 sourceurl0 仍会兜底');
      }
    }
  }

  // ③ 合集（精确匹配，找不到不猜；2026-12-21 实测：旧选择器命中的是整个设置容器，点在了行间空隙 → 弹窗根本不开）
  let collectionApplied = false;
  if (args.collection) {
    const wantCol = String(args.collection);
    const openedCol = await page
      .evaluate(() => {
        const lbl = [...document.querySelectorAll('label.frm_checkbox_label')].find(
          (l) => (l.querySelector('.lbl_content')?.textContent || '').trim() === '合集'
        );
        const item = lbl?.closest('.setting-group__checkbox-item') || lbl;
        if (!item) return false;
        item.scrollIntoView({ block: 'center', inline: 'center' });
        const trig = item.querySelector('.allow_click_opr') || item;
        trig.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        return true;
      })
      .catch(() => false);
    if (!openedCol) {
      warn(STEP, '没找到合集行（人工补）');
    } else {
      await new Promise((r) => setTimeout(r, 1600));
      const inpPos = await page
        .evaluate(() => {
          const vis = (d) => {
            const r = d.getBoundingClientRect();
            const st = getComputedStyle(d);
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 200 && r.height > 150;
          };
          const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].filter(
            (d) => vis(d) && d.querySelector('input[placeholder="请选择合集"]')
          )[0];
          if (!dlg) return null;
          const inp = dlg.querySelector('input[placeholder="请选择合集"]');
          inp.scrollIntoView({ block: 'center' });
          const r = inp.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null);
      if (!inpPos) {
        warn(STEP, '合集弹窗没打开（请人工核对）');
      } else {
        await page.mouse.click(inpPos.x, inpPos.y, { label: '展开合集下拉' });
        await new Promise((r) => setTimeout(r, 1200));
        const opt = await page
          .evaluate((name) => {
            const li = [...document.querySelectorAll('.select-opt-li')].find((x) => (x.textContent || '').trim() === name);
            if (!li) return null;
            li.scrollIntoView({ block: 'center' });
            const r = li.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          }, wantCol)
          .catch(() => null);
        if (!opt) {
          warn(STEP, '合集下拉里没有「' + wantCol + '」—— 人工创建后再选');
          await page
            .evaluate(() => {
              const vis = (d) => {
                const r = d.getBoundingClientRect();
                const st = getComputedStyle(d);
                return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 200 && r.height > 150;
              };
              const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].filter(
                (d) => vis(d) && d.querySelector('input[placeholder="请选择合集"]')
              )[0];
              const b = dlg && [...dlg.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消');
              if (b) b.click();
            })
            .catch(() => {});
        } else {
          await page.mouse.click(opt.x, opt.y, { label: '选合集' });
          await new Promise((r) => setTimeout(r, 1000));
          const inpVal = await page
            .evaluate(() => {
              const inp = [...document.querySelectorAll('.weui-desktop-dialog input[placeholder="请选择合集"]')].find(
                (e) => e.getBoundingClientRect().width > 0
              );
              return inp ? String(inp.value || '').trim() : '';
            })
            .catch(() => '');
          if (inpVal !== wantCol) {
            warn(STEP, '合集点选后回读不一致（期望「' + wantCol + '」，得到「' + inpVal + '」）—— 请人工核对');
          } else {
            const okClicked = await page
              .evaluate(() => {
                const vis = (d) => {
                  const r = d.getBoundingClientRect();
                  const st = getComputedStyle(d);
                  return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 200 && r.height > 150;
                };
                const dlg = [...document.querySelectorAll('.weui-desktop-dialog')].filter(
                  (d) => vis(d) && d.querySelector('input[placeholder="请选择合集"]')
                )[0];
                if (!dlg) return false;
                const b = [...dlg.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '确认');
                if (!b) return false;
                b.scrollIntoView({ block: 'center' });
                b.click();
                return true;
              })
              .catch(() => false);
            await new Promise((r) => setTimeout(r, 1400));
            const rowText = await page
              .evaluate(() => {
                const lbl = [...document.querySelectorAll('label.frm_checkbox_label')].find(
                  (l) => (l.querySelector('.lbl_content')?.textContent || '').trim() === '合集'
                );
                return (lbl?.closest('.setting-group__checkbox-item')?.textContent || '').replace(/\s+/g, ' ').trim();
              })
              .catch(() => '');
            collectionApplied = Boolean(okClicked) && rowText.includes(wantCol);
            if (collectionApplied) log(STEP, '合集已选：' + wantCol + '（回读一致）✓');
            else warn(STEP, '合集确认后回读未见「' + wantCol + '」（' + (rowText || 'row_not_found') + '）—— 请人工核对');
          }
        }
      }
    }
  }

  if (fieldsReport) {
    if (args.collection) {
      if (collectionApplied) fieldsReport.applied('collection', job?.field_sources?.collection || 'args', String(args.collection), String(args.collection));
      else fieldsReport.failed('collection', job?.field_sources?.collection || 'args', String(args.collection), '', 'collection_not_applied');
    } else fieldsReport.skippedUnset('collection', 'unset');
  }

  // ④ 人工复核
  warn(
    STEP,
    (wantUrl || claim
      ? '人工复核：创作来源应显示「内容由AI生成」' + (wantUrl ? '，原文链接已填入（界面+拦截器双写）' : '') +
        '；若缺失请手动补'
      : '人工两件：原文链接（贴原文 URL）+ 创作来源「内容由AI生成」') +
      '；封面走「从图片库选择」（已自动入素材库），不要留在正文里'
  );
}

/**
 * 封面 → **永久素材库**（API），但**不自动选**。
 *
 * 为什么自动上传、不自动选：
 *   · 上传：省掉人工去后台上传这一步；素材走 material/add_material，
 *     与 API 通道同一套配额（人自己在编辑器上传也一样占）→ 不多占。
 *   · 不选：mp 编辑器里选封面还要**裁剪**（2.35:1 是视觉判断）——
 *     自动点容易**静默选错图**（内容事故），而且裁剪框会挡住「保存为草稿」。
 *     → 上传到素材库后，交给人在编辑器里从图片库选 + 裁剪。
 *
 * 幂等：按**封面文件内容的 sha256** 把 media_id 记到投递单旁的缓存
 *   （与 .mp-transfer-cache.json 同一套做法）→ 重跑不重复占配额；
 *   不同期次内容不同 → sha 不同 → 各占各的（本来就该各占一条）。
 */
async function ensureCoverMaterial({ args, STEP }) {
  const cover = String(args.cover || '').trim();
  if (!cover) return { ok: false, why: '没给封面文件（args.cover）' };
  if (!fs.existsSync(cover)) return { ok: false, why: '封面文件不存在：' + cover };
  const buf = fs.readFileSync(cover);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const cachePath = path.join(path.dirname(args.bodyFile), '.mp-cover-cache.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch { /* 首次无缓存 */ }
  if (cache[sha]) {
    log(STEP, '封面已在素材库（缓存命中，media_id 尾 …' + String(cache[sha]).slice(-8) + '）→ 不重复上传');
    return { ok: true, mediaId: cache[sha], reused: true };
  }
  const cred = loadCredential(args.appId || '');
  await ipPreflight({ log: (m) => log(STEP, m), warn: (m) => warn(STEP, m) });
  const holder = tokenHolder(cred);
  const token = await holder.get();
  const mediaId = await uploadPermanentImage(token, cover);
  try {
    fs.writeFileSync(cachePath, JSON.stringify({ ...cache, [sha]: mediaId }, null, 2), 'utf8');
  } catch { /* 缓存写不进不阻断 */ }
  log(STEP, '封面已入素材库（media_id 尾 …' + String(mediaId).slice(-8) + '）');
  return { ok: true, mediaId, reused: false };
}

/**
 * 浏览器直传并裁剪 3.35:1 封面（无需任何 API 凭证，直接落入公众号编辑器封面位）：
 *   约定（2026-12-19 用户定案）：
 *     3.35:1 拼图封面左端 1:1（转发卡片），右端 2.35:1（消息列表/看一看/账号主页）。
 *     ① 点「从图片库选择」弹框 → 点「上传文件」通过原生 filechooser 传本地封面
 *     ② 选中最新上传的封面（列表第 1 项）→ 点「下一步」进「编辑封面」Jcrop 裁剪器
 *     ③ 在 2.35:1 预览下把 .jcrop-tracker（cursor:move）平顺拖到 .jcrop-holder 最右端
 *     ④ 切到「1:1 (转发卡片)」预览卡片，把 .jcrop-tracker 平顺拖到 .jcrop-holder 最左端
 *     ⑤ 点绿色「确认」关闭弹窗并核验封面已落到编辑器
 */
async function uploadAndCropCoverInBrowser({ page, coverFile, STEP }) {
  if (!coverFile || !fs.existsSync(coverFile)) {
    return { ok: false, why: '封面文件不存在：' + String(coverFile || '') };
  }
  const coverName = path.basename(coverFile);

  // 读取 PNG 宽高判断是否为 3.35:1 双联拼图（w/h >= 2.8）
  let isStitched335 = false;
  try {
    const b = fs.readFileSync(coverFile);
    if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) {
      const w = b.readUInt32BE(16);
      const h = b.readUInt32BE(20);
      if (w > 0 && h > 0 && w / h >= 2.8) isStitched335 = true;
    }
  } catch { /* ignore */ }

  // ① 打开「选择图片」对话框
  const opened = await page
    .evaluate(() => {
      const coverArea = document.querySelector('#js_cover_area, .appmsg_cover_area');
      if (coverArea) coverArea.scrollIntoView({ block: 'center', inline: 'center' });
      const a = document.querySelector('.pop-opr__group-select-cover a.js_imagedialog') || document.querySelector('a.js_imagedialog');
      if (!a) return false;
      a.click();
      return true;
    })
    .catch(() => false);
  if (!opened) return { ok: false, why: '未找到「从图片库选择」入口（a.js_imagedialog）' };

  // 等「选择图片」弹窗出现
  let pickerReady = false;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 500));
    pickerReady = await page
      .evaluate(() =>
        [...document.querySelectorAll('.weui-desktop-dialog__wrp')].some(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
        )
      )
      .catch(() => false);
    if (pickerReady) break;
  }
  if (!pickerReady) return { ok: false, why: '「选择图片」对话框未弹出' };

  // ② 切到「我的图片」tab（微信默认停在「最近使用」，而「上传文件」入库后出现在「我的图片」第 1 项并自动 selected）
  await page
    .evaluate(() => {
      const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
        (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
      );
      const dlg = dlgs[dlgs.length - 1];
      const tab = dlg && [...dlg.querySelectorAll('li, a, div, span')].find((x) => /^我的图片/.test((x.textContent || '').trim()) && x.children.length <= 2 && x.getBoundingClientRect().width > 20);
      if (tab) tab.click();
    })
    .catch(() => {});
  await new Promise((r) => setTimeout(r, 900));

  // 记下上传前第 1 张卡片的背景图 URL 与「我的图片」计数，随后点击「上传文件」直传本地封面（不走 API）
  const beforeSnap = await page
    .evaluate(() => {
      const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
        (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
      );
      const dlg = dlgs[dlgs.length - 1];
      const thumb = dlg?.querySelector('.weui-desktop-img-picker__img-thumb');
      const m = (dlg?.textContent || '').match(/我的图片\s*\((\d+)\)/);
      return {
        bg: thumb ? String(thumb.style.backgroundImage || '') : '',
        count: m ? Number(m[1]) : 0,
      };
    })
    .catch(() => ({ bg: '', count: 0 }));

  const upPos = await page
    .evaluate(() => {
      const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
        (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
      );
      const dlg = dlgs[dlgs.length - 1];
      const btn =
        dlg?.querySelector('a.single_upload_btn_, label.single_upload_btn_, [class*="upload_btn"]') ||
        [...(dlg?.querySelectorAll('a, button, label') || [])].find((x) => (x.textContent || '').trim() === '上传文件');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center', inline: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!upPos) return { ok: false, why: '图片库弹窗内未找到「上传文件」按钮' };

  const chooserP = page.waitForFileChooser({ timeout: 10000 }).catch(() => null);
  await page.mouse.click(upPos.x, upPos.y, { label: '公众号封面本地上传' });
  const chooser = await chooserP;
  if (chooser) {
    await chooser.setFiles([slash(coverFile)]);
  } else {
    // 兜底：若弹框内有 file input 直接塞入
    const okInp = await page
      .evaluate(() => Boolean(document.querySelector('.weui-desktop-dialog__wrp input[type="file"]')))
      .catch(() => false);
    if (!okInp) return { ok: false, why: '点「上传文件」未唤起文件选择器' };
    await page.setInputFiles('.weui-desktop-dialog__wrp input[type="file"]', [slash(coverFile)]);
  }
  log(STEP, `封面文件已提交浏览器上传（${coverName}，等待入库并选中）…`);

  // 等新上传的图片出现在列表第 1 项（最长 25s；检测自动 selected 或计数增长或背景 URL 变更，避免同图去重空等 25s）
  const upDeadline = Date.now() + 25000;
  let uploadedReady = false;
  await new Promise((r) => setTimeout(r, 1500));
  while (Date.now() < upDeadline) {
    const st = await page
      .evaluate(({ prevBg, prevCount }) => {
        const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
        );
        const dlg = dlgs[dlgs.length - 1];
        if (!dlg) return { ready: false };
        const first = dlg.querySelector('.weui-desktop-img-picker__item');
        const thumb = first?.querySelector('.weui-desktop-img-picker__img-thumb');
        const bg = thumb ? String(thumb.style.backgroundImage || '') : '';
        const selected = first?.classList.contains('selected') || false;
        const uploading = /上传中|%/.test((first?.textContent || '').trim());
        const m = (dlg.textContent || '').match(/我的图片\s*\((\d+)\)/);
        const count = m ? Number(m[1]) : 0;
        const changed = (bg && bg !== prevBg) || (prevCount > 0 && count > prevCount) || selected;
        return { ready: Boolean(changed && !uploading), selected };
      }, { prevBg: beforeSnap.bg, prevCount: beforeSnap.count })
      .catch(() => ({ ready: false }));
    if (st.ready) {
      uploadedReady = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 900));
  }
  if (!uploadedReady) {
    log(STEP, '封面上传列表首项状态未变，仍选中第 1 项继续裁剪');
  }

  // ③ 选中第 1 项并点「下一步」（滚入视口 + mouse.click + DOM 兜底，失败时务必关掉弹窗不留遮罩）
  const closeAnyCoverModal = async () => {
    for (let k = 0; k < 3; k++) {
      const closed = await page
        .evaluate(() => {
          const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
            (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|编辑封面|上传文件/.test(d.textContent || '')
          );
          const dlg = dlgs[dlgs.length - 1];
          if (!dlg) return true;
          const b =
            dlg.querySelector('.weui-desktop-dialog__close-btn, [class*="close"]') ||
            [...dlg.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消');
          if (b) b.click();
          return false;
        })
        .catch(() => true);
      if (closed) break;
      await page.keyboard.press('Escape').catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
    }
  };

  await page.evaluate(() => {
    const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
      (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
    );
    const dlg = dlgs[dlgs.length - 1];
    const first = dlg?.querySelector('.weui-desktop-img-picker__item');
    if (first && !first.classList.contains('selected')) first.click();
  });
  await new Promise((r) => setTimeout(r, 700));
  // 最多尝试 2 次点击「下一步」（先 DOM click，若仍在选择图片页再补一次 mouse.click）
  let enteredCrop = false;
  for (let nTry = 0; nTry < 2 && !enteredCrop; nTry++) {
    const nextBtnInfo = await page
      .evaluate((doDomClick) => {
        const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /选择图片|上传文件/.test(d.textContent || '')
        );
        const dlg = dlgs[dlgs.length - 1];
        if (!dlg) return { alreadyMoved: true };
        const first = dlg.querySelector('.weui-desktop-img-picker__item');
        if (first && !first.classList.contains('selected')) first.click();
        const b = [...dlg.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '下一步' && !x.disabled && !/disabled/i.test(String(x.className || '')));
        if (!b) return { found: false };
        b.scrollIntoView({ block: 'center', inline: 'center' });
        if (doDomClick) b.click();
        const r = b.getBoundingClientRect();
        return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, nTry === 0)
      .catch(() => ({ found: false }));
    if (nextBtnInfo?.alreadyMoved) { enteredCrop = true; break; }
    if (nTry === 1 && nextBtnInfo?.found && nextBtnInfo.x) {
      await page.mouse.click(nextBtnInfo.x, nextBtnInfo.y, { label: '图片库点下一步进裁剪' });
    }
    await new Promise((r) => setTimeout(r, 1200));
    enteredCrop = await page
      .evaluate(() =>
        [...document.querySelectorAll('.weui-desktop-dialog__wrp')].some(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
        )
      )
      .catch(() => false);
  }
  if (!enteredCrop) {
    await closeAnyCoverModal();
    return { ok: false, why: '图片库弹窗点「下一步」未能进入「编辑封面」（已关闭弹窗防遮挡）' };
  }

  // ④ 等「编辑封面」裁剪器（.jcrop-holder + 「确认」按钮）加载完成（最长 25s）
  let cropLoaded = false;
  const loadDeadline = Date.now() + 25000;
  while (Date.now() < loadDeadline) {
    await new Promise((r) => setTimeout(r, 900));
    cropLoaded = await page
      .evaluate(() => {
        const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
        );
        const dlg = dlgs[dlgs.length - 1];
        if (!dlg) return false;
        const holder = dlg.querySelector('.jcrop-holder');
        const hasOk = [...dlg.querySelectorAll('button')].some((b) => /^(确认|完成)$/.test((b.textContent || '').trim()) && !b.disabled);
        return Boolean(holder && holder.getBoundingClientRect().width > 100 && hasOk);
      })
      .catch(() => false);
    if (cropLoaded) break;
  }
  if (!cropLoaded) {
    await closeAnyCoverModal();
    return { ok: false, why: '「编辑封面」裁剪器 25s 内未加载就绪（已关闭弹窗防遮挡）' };
  }
  await new Promise((r) => setTimeout(r, 500));

  // 平顺拖拽 Jcrop 框工具函数（side: 'right' | 'left'）
  const dragJcropToEdge = async (side) => {
    const geom = await page.evaluate(() => {
      const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
        (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
      );
      const dlg = dlgs[dlgs.length - 1];
      if (!dlg) return null;
      const holder = dlg.querySelector('.jcrop-holder');
      const tracker = [...dlg.querySelectorAll('.jcrop-tracker')].find((t) => getComputedStyle(t).cursor === 'move');
      if (!holder || !tracker) return null;
      const hr = holder.getBoundingClientRect();
      const tr = tracker.getBoundingClientRect();
      return {
        hx: hr.x, hw: hr.width,
        tx: tr.x, ty: tr.y, tw: tr.width, th: tr.height,
      };
    });
    if (!geom) return false;
    const startX = geom.tx + geom.tw / 2;
    const startY = geom.ty + geom.th / 2;
    const endX = side === 'right' ? geom.hx + geom.hw - geom.tw / 2 + 28 : geom.hx + geom.tw / 2 - 28;
    const steps = 8;
    await page.mouse.move(startX, startY);
    await new Promise((r) => setTimeout(r, 120));
    await page.mouse.down();
    for (let s = 1; s <= steps; s++) {
      const nx = startX + ((endX - startX) * s) / steps;
      await page.mouse.move(nx, startY);
      await new Promise((r) => setTimeout(r, 40));
    }
    await page.mouse.up();
    await new Promise((r) => setTimeout(r, 450));
    return true;
  };

  let cropNote = 'default';
  if (isStitched335) {
    // 2.35:1（消息列表/看一看/主页）→ 最右侧
    await dragJcropToEdge('right');
    // 切换到「1:1 (转发卡片)」预览卡片
    const card1x1 = await page
      .evaluate(() => {
        const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
        );
        const dlg = dlgs[dlgs.length - 1];
        const card = [...(dlg?.querySelectorAll('.cover-preview-card') || [])].find((c) => /1:1/.test(c.textContent || ''));
        if (!card) return null;
        const r = card.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (card1x1) {
      await page.mouse.click(card1x1.x, card1x1.y, { label: '切到1:1转发卡片裁剪' });
      await new Promise((r) => setTimeout(r, 600));
      // 1:1（转发卡片）→ 最左侧
      await dragJcropToEdge('left');
    }
    const previewStyles = await page
      .evaluate(() => {
        const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
        );
        const dlg = dlgs[dlgs.length - 1];
        return [...(dlg?.querySelectorAll('.cover-preview-card img.card-cover-img') || [])].map((img) => img.getAttribute('style') || '');
      })
      .catch(() => []);
    cropNote = `3.35:1(2.35:1右+1:1左; ${previewStyles.join(' | ')})`;
    log(STEP, `封面 3.35:1 双区裁剪已对齐（2.35:1 右 / 1:1 左）✓ [${previewStyles.join(' ; ')}]`);
  }

  // ⑤ 点绿色「确认」关闭弹窗（优先 DOM click 避开视口底部偏移，再核验弹窗关闭）
  const confirmClicked = await page
    .evaluate(() => {
      const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
        (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
      );
      const dlg = dlgs[dlgs.length - 1];
      const b = dlg && [...dlg.querySelectorAll('button')].find((x) => /^(确认|完成)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 20);
      if (!b) return null;
      b.click();
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!confirmClicked) {
    await closeAnyCoverModal();
    return { ok: false, why: '「编辑封面」弹窗内未找到「确认」按钮' };
  }
  const cropModalOpen = () =>
    page
      .evaluate(() =>
        [...document.querySelectorAll('.weui-desktop-dialog__wrp')].some(
          (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
        )
      )
      .catch(() => false);
  await new Promise((r) => setTimeout(r, 1200));
  if (await cropModalOpen()) {
    // DOM click 没关掉 → **重新量**「确认」、校验坐标上确实是它再点（上面的坐标是 DOM click 之前量的，
    // 弹窗重排后可能已经过期），点完以「弹窗关闭」为准。
    const again = await clickVerified(page, {
      locate: () =>
        page
          .evaluate(() => {
            const dlgs = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(
              (d) => getComputedStyle(d).display !== 'none' && d.getBoundingClientRect().width > 300 && /编辑封面/.test(d.textContent || '')
            );
            const dlg = dlgs[dlgs.length - 1];
            const b =
              dlg &&
              [...dlg.querySelectorAll('button')].find(
                (x) => /^(确认|完成)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 20
              );
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          })
          .catch(() => null),
      want: { texts: ['确认', '完成'] },
      until: async () => !(await cropModalOpen()),
      untilMs: 3000,
      label: '确认公众号封面裁剪',
      log: (_tag, msg) => log(STEP, msg),
    });
    if (!again.ok) {
      await closeAnyCoverModal();
      return { ok: false, why: `「编辑封面」弹窗的「确认」没点成（${again.why}）` };
    }
  }
  await new Promise((r) => setTimeout(r, 2000));
  return { ok: true, via: 'browser-crop:' + cropNote };
}

/**
 * R11 只读观察（R10 #13 / R11-02）：更多设置区的「授权平台自动行为 / 商业类」开关只读不改。
 * 依据 R10 实测 DOM id（wechat-editor-settings-open.json）：#import_finder_1/0（发表后转为视频号视频）、
 * #video_dot_checkbox（视频贴片）、#js_ad_back（视频后贴广告过渡）、#js_open_underline（展示热门划线）、
 * #love_icon_0/1（「推荐」图标样式）、#not_recomment_1/0（平台推荐）。
 * 契约：这些字段 validator 层 forbidden_write / unsupported，驱动这里只**读**：发现危险态
 * （如「发表后转为视频号视频」被打开）大声告警并进核验清单，绝不点击写值。
 */
async function observeReadonlySettings(page, STEP) {
  const st = await page
    .evaluate(() => {
      const readRadio = (onId, offId) => {
        const on = document.querySelector(`#${onId}`);
        const off = document.querySelector(`#${offId}`);
        if (!on && !off) return null;
        return { on: Boolean(on && on.checked), off: Boolean(off && off.checked) };
      };
      const readCheck = (id) => {
        const el = document.querySelector(`#${id}`);
        return el ? Boolean(el.checked) : null;
      };
      // R11-D7（R11-02 实测 + R10 DOM 快照）：「展示热门划线」实际是
      // div#js_open_underline_area > label.frm_checkbox_label > input.frm_checkbox.js_open_underline
      //（class，不是 id）→ 旧 readCheck('#js_open_underline') 恒读 null。
      const readCheckAny = (sels) => {
        for (const s of sels) {
          const el = document.querySelector(s);
          if (el) return Boolean(el.checked);
        }
        return null;
      };
      const txt = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return '';
        const cell = el.closest('label, div, section') || el;
        return ((cell.textContent || '')).replace(/\s+/g, ' ').trim().slice(0, 60);
      };
      return {
        finder: readRadio('import_finder_1', 'import_finder_0'),
        finderText: txt('#import_finder_1') || txt('#js_import_to_finder_switch'),
        videoDot: readCheck('video_dot_checkbox'),
        adBack: readCheck('js_ad_back'),
        underline: readCheckAny(['input.js_open_underline', '#js_open_underline', '#js_open_underline_area input[type="checkbox"]']),
        loveIcon: readRadio('love_icon_0', 'love_icon_1'),
        recommend: readRadio('not_recomment_1', 'not_recomment_0'),
      };
    })
    .catch(() => null);
  if (!st) {
    log(STEP, '更多设置只读观察：设置区元素未在 DOM（面板未展开）→ 跳过（不点开、不改）');
    return [];
  }
  const findings = [];
  if (st.finder && st.finder.on) {
    findings.push({
      level: 'blocker',
      code: 'wechat_forward_finder_on',
      field: 'forward_shipinhao',
      note: '「发表后转为视频号视频」当前是**开启**态（契约只读禁止写入，也不应默认开启）——授权平台自动发视频号视频，发布前必须人工关掉',
    });
    warn(STEP, '⚠ 「发表后转为视频号视频」为开启态 —— 只读禁止写入字段，发布前请人工确认关闭');
  } else {
    log(STEP, `只读观察：发表后转为视频号视频=${st.finder ? (st.finder.on ? '开' : '不开启（默认 ✓）') : '未读到'}`);
  }
  log(
    STEP,
    `只读观察：视频贴片=${st.videoDot === null ? '未读到' : st.videoDot ? '已开启' : '未勾'}；` +
      `视频后贴广告=${st.adBack === null ? '未读到' : st.adBack ? '已设置' : '未设置'}；` +
      `展示热门划线=${st.underline === null ? '未读到' : st.underline ? '开启' : '不开启（默认）'}；` +
      `推荐图标样式=${st.loveIcon ? (st.loveIcon.on || st.loveIcon.off ? '已选' : '未选（默认）') : '未读到'}；` +
      // R11-D7：#not_recomment_1/0 两枚 radio 都读不到选中（R10 快照里均 checked:false,
      // visible:false）时**不是**可靠的「不开启」读数 —— 面板可能根本没渲染，如实说
      `平台推荐=${st.recommend ? (st.recommend.on ? '已开启（默认）' : st.recommend.off ? '不开启' : '未读到/未选中（radio 可能未渲染）') : '未读到'}`
  );
  return findings;
}

// ══ Wave 5A-2 · 公众号长文浏览器控件（全部走 clickVerified，严格 skip-unset）══════════

const wxClickAt = (page, pt, label, step = 'wechat-article', want = {}) =>
  clickVerified(page, {
    locate: async () => (pt ? { x: pt.x, y: pt.y, w: Math.max(pt.w || 24, 16), h: Math.max(pt.h || 24, 16) } : null),
    want,
    center: true,
    settleMs: 120,
    label,
    log: (_t, m) => log(step, m),
  }).catch(() => ({ ok: false, why: 'click_error' }));

/**
 * 公众号文章「平台推荐」开关（Wave 4P-3 §2.2）：
 *   ⚠️ **ID 后缀与语义相反陷阱**：
 *     - `#not_recomment_1` (`value="0"`) = **开启** (`recommend_enabled: true`)
 *     - `#not_recomment_0` (`value="1"`) = **不开启** (`recommend_enabled: false`)
 *   按 `value` + label 文案匹配，绝不盲信 ID 后缀；点完 popover 自动关闭。
 */
export async function setWechatRecommendEnabled(page, wantEnabled, { step = 'wechat-article', timeoutMs = 3000 } = {}) {
  if (typeof wantEnabled !== 'boolean') {
    return { ok: false, status: 'failed', reason: 'invalid_type_boolean_expected' };
  }
  const readCurrent = () =>
    page
      .evaluate(() => {
        const fold = document.querySelector('a.tool_bar__fold-btn.fold');
        const inp = document.querySelector('input.js_not_recommend');
        const desc = document.querySelector('#js_not_recommend_area .js_not_recommend_desc');
        const tips = String(document.querySelector('#js_not_recommend_area .js_not_recommend_tips')?.textContent || '').trim();
        const defTips = String(document.querySelector('#js_not_recommend_area .lbl_content_desc_default')?.textContent || '').trim();
        let descPt = null;
        if (desc) {
          desc.scrollIntoView && desc.scrollIntoView({ block: 'center' });
          const r = desc.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) descPt = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 30), h: Math.max(r.height, 18) };
        }
        let foldPt = null;
        if (fold && /文章设置/.test(String(fold.textContent || ''))) {
          const r = fold.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) foldPt = { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 30), h: Math.max(r.height, 18) };
        }
        return {
          found: Boolean(inp && desc),
          notRecommendChecked: inp ? Boolean(inp.checked) : null,
          tips,
          defTips,
          descPt,
          foldPt,
        };
      })
      .catch(() => null);

  let cur = await readCurrent();
  if (cur?.foldPt && !cur.descPt) {
    await wxClickAt(page, cur.foldPt, '展开公众号文章设置', step);
    await new Promise((r) => setTimeout(r, 300));
    cur = await readCurrent();
  }
  if (!cur?.found || cur.notRecommendChecked === null) {
    return { ok: false, status: 'unverified', reason: 'recommend_control_not_found' };
  }
  // input.js_not_recommend.checked === true 表示「不开启」；false 表示「开启」
  const curEnabled = !cur.notRecommendChecked;
  if (curEnabled === wantEnabled) {
    return { ok: true, status: 'already_matched', actual: wantEnabled, tips: cur.tips || cur.defTips };
  }
  if (!cur.descPt) return { ok: false, status: 'unverified', reason: 'recommend_desc_trigger_not_visible' };

  await wxClickAt(page, cur.descPt, '打开公众号平台推荐设置浮层', step);
  const wantValue = wantEnabled ? '0' : '1';
  const wantLabelPrefix = wantEnabled ? '开启' : '不开启';
  const deadline = Date.now() + timeoutMs;
  let optPt = null;
  while (Date.now() < deadline) {
    optPt = await page
      .evaluate(
        ({ val, prefix }) => {
          const pop = document.querySelector('.js_not_recommend_popover, .not_recommend_setting_switch');
          if (!pop) return null;
          const labels = [...pop.querySelectorAll('label')];
          const target = labels.find((lab) => {
            const inp = lab.querySelector('input[type="radio"]');
            const txt = String(lab.textContent || '').replace(/\s+/g, ' ').trim();
            // 严格按 value + 文案双重确认，避开 #not_recomment_1/_0 反转 ID 陷阱！
            const valOk = inp && String(inp.getAttribute?.('value') ?? inp.value ?? '') === val;
            const txtOk = prefix === '不开启' ? txt.startsWith('不开启') : txt.startsWith('开启') && !txt.startsWith('不开启');
            return valOk && txtOk;
          });
          if (!target) return null;
          const span = target.querySelector('.weui-desktop-form__check-content span, .weui-desktop-form__check-content') || target;
          span.scrollIntoView && span.scrollIntoView({ block: 'center' });
          const r = span.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 24), h: Math.max(r.height, 16) };
        },
        { val: wantValue, prefix: wantLabelPrefix }
      )
      .catch(() => null);
    if (optPt) break;
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!optPt) return { ok: false, status: 'unverified', reason: 'recommend_popover_option_not_found' };

  await wxClickAt(page, optPt, `公众号平台推荐=${wantLabelPrefix}`, step);
  const vDeadline = Date.now() + timeoutMs;
  while (Date.now() < vDeadline) {
    await new Promise((r) => setTimeout(r, 150));
    const after = await readCurrent();
    if (after && after.notRecommendChecked === !wantEnabled) {
      return { ok: true, status: 'applied', actual: wantEnabled, tips: after.tips || after.defTips };
    }
  }
  return { ok: false, status: 'unverified', reason: 'recommend_readback_mismatch' };
}

/**
 * 公众号长文 # 话题插入（Wave 4P-3 §2.5）：
 *   区分标题 ProseMirror 与更高的正文 ProseMirror；插入 `#<topic>` 并回读 `a.wx_topic_link`。
 */
export async function setWechatArticleTopics(page, topics, { step = 'wechat-article', timeoutMs = 3000 } = {}) {
  if (!Array.isArray(topics)) return { ok: false, status: 'failed', reason: 'topics_array_expected' };
  const list = topics.map((t) => String(t || '').trim().replace(/^#/, '')).filter(Boolean);
  if (!list.length) return { ok: true, status: 'already_matched', links: [] };

  const edPt = await page
    .evaluate(() => {
      const eds = [...document.querySelectorAll('div.ProseMirror')].filter((el) => {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
        return r.width > 50 && r.height > 20;
      });
      if (!eds.length) return null;
      // 取高度最大者 = 正文编辑器（标题 ProseMirror 高度显著更矮）
      eds.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
      const bodyEd = eds[0];
      bodyEd.scrollIntoView && bodyEd.scrollIntoView({ block: 'center' });
      const r = bodyEd.getBoundingClientRect();
      return { x: r.x + Math.min(40, r.width / 2), y: r.y + Math.min(30, r.height / 2), w: Math.max(r.width, 60), h: Math.max(r.height, 40) };
    })
    .catch(() => null);
  if (!edPt) return { ok: false, status: 'unverified', reason: 'body_prosemirror_not_found' };

  await wxClickAt(page, edPt, '聚焦公众号正文 ProseMirror 插入话题', step);
  await page.keyboard?.press?.('End').catch(() => {});
  for (const tag of list) {
    if (page.keyboard?.insertText) await page.keyboard.insertText(`#${tag} `);
    else if (page.keyboard?.type) await page.keyboard.type(`#${tag} `);
    await new Promise((r) => setTimeout(r, 150));
  }
  const deadline = Date.now() + timeoutMs;
  let links = [];
  while (Date.now() < deadline) {
    links = await page
      .evaluate(() => {
        const eds = [...document.querySelectorAll('div.ProseMirror')].filter((el) => {
          const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
          return r.width > 50 && r.height > 20;
        });
        if (!eds.length) return [];
        eds.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
        return [...eds[0].querySelectorAll('a.wx_topic_link')].map((a) => String(a.textContent || '').trim());
      })
      .catch(() => []);
    if (list.every((t) => links.some((l) => l === `#${t}` || l.includes(t)))) {
      return { ok: true, status: 'applied', links };
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return { ok: false, status: 'unverified', reason: 'wx_topic_link_not_verified', links };
}

/** 正文之后：浏览器直传并裁剪封面 → 文章设置（doSettings）→ 作者 → 保存为草稿（安全动作，非发布） */
async function onAfterBody({ page, args, STEP, job, fieldsReport }) {
  // ① 封面：优先在浏览器内直传并按 3.35:1（左 1:1 / 右 2.35:1）自动完成裁剪落地（无需 API）
  const cover = String(args.cover || '').trim();
  if (cover && fs.existsSync(cover)) {
    try {
      const bc = await uploadAndCropCoverInBrowser({ page, coverFile: cover, STEP });
      if (bc.ok) {
        log(STEP, `封面已在浏览器直传并裁剪落地 ✓（${bc.via}）`);
        if (fieldsReport) fieldsReport.applied('cover', 'job', cover, bc.via);
      } else {
        warn(STEP, `浏览器封面直传裁剪未完成（${bc.why}），尝试 API 素材库兜底…`);
        const c = await ensureCoverMaterial({ args, STEP }).catch((e) => ({ ok: false, why: String(e?.message || e) }));
        if (c.ok) {
          if (fieldsReport) fieldsReport.unverified('cover', 'job', cover, 'api_uploaded_manual_crop');
          warn(STEP, '封面已兜底入素材库（media_id 尾 …' + String(c.mediaId).slice(-8) + '）→ 请人工从图片库选择并裁剪');
        } else {
          if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', bc.why);
          warn(STEP, '封面上传失败（' + bc.why + '）→ 请人工上传封面并裁剪');
        }
      }
    } catch (e) {
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'error', String(e?.message || e));
      warn(STEP, '封面浏览器裁剪异常（' + String(e?.message || e) + '）→ 请人工上传封面并裁剪');
    }
  } else {
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
    warn(STEP, '没给封面文件（args.cover）→ 请人工在编辑器里上传封面');
  }
  await fillArticleSettings({ page, args, STEP, job, fieldsReport });
  // Wave 5A-2 安全纪律：浏览器端绝不点账号级「留言」弹窗「确定」修改 only_fans_comment
  const wantOnlyFansBrowser = args.onlyFansComment !== undefined ? args.onlyFansComment : job?.fields?.only_fans_comment;
  if (wantOnlyFansBrowser !== undefined && wantOnlyFansBrowser !== null) {
    warn(STEP, 'only_fans_comment 走官方 Draft API 单草稿通道；浏览器账号级留言弹窗已守卫（绝不点「确定」）');
    if (fieldsReport) fieldsReport.unverified('only_fans_comment', job?.field_sources?.only_fans_comment || 'args', Boolean(wantOnlyFansBrowser), 'account_global_modal_guarded');
  } else if (fieldsReport) {
    fieldsReport.skippedUnset('only_fans_comment', 'unset');
  }
  // Wave 5A-2：平台推荐（反转 ID 陷阱：#not_recomment_1/value=0=开启，#not_recomment_0/value=1=不开启）
  const wantRecommend = args.recommendEnabled !== undefined ? args.recommendEnabled : job?.fields?.recommend_enabled;
  if (wantRecommend === undefined || wantRecommend === null) {
    if (fieldsReport) fieldsReport.skippedUnset('recommend_enabled', 'unset');
  } else {
    const rr = await setWechatRecommendEnabled(page, Boolean(wantRecommend), { step: STEP });
    if (rr.ok) {
      log(STEP, `平台推荐=${Boolean(wantRecommend) ? '开启' : '不开启'} ✓`);
      if (fieldsReport) fieldsReport.applied('recommend_enabled', job?.field_sources?.recommend_enabled || 'args', Boolean(wantRecommend), rr.actual, rr.tips);
    } else if (rr.status === 'failed') {
      if (fieldsReport) fieldsReport.failed('recommend_enabled', job?.field_sources?.recommend_enabled || 'args', Boolean(wantRecommend), 'failed', rr.reason);
    } else {
      warn(STEP, `平台推荐设置未确认（${rr.reason || 'unknown'}）`);
      if (fieldsReport) fieldsReport.unverified('recommend_enabled', job?.field_sources?.recommend_enabled || 'args', Boolean(wantRecommend), rr.reason || 'recommend_unverified');
    }
  }
  // Wave 5A-2：# 话题（ProseMirror 正文编辑器插入并回读 a.wx_topic_link）
  const wantTopicsWx = args.topics !== undefined ? args.topics : job?.fields?.topics;
  if (wantTopicsWx === undefined || wantTopicsWx === null || (Array.isArray(wantTopicsWx) && wantTopicsWx.length === 0)) {
    if (fieldsReport) fieldsReport.skippedUnset('topics', 'unset');
  } else {
    const tr = await setWechatArticleTopics(page, wantTopicsWx, { step: STEP });
    if (tr.ok) {
      log(STEP, `公众号话题已落位：${(tr.links || []).join(',')}`);
      if (fieldsReport) fieldsReport.applied('topics', job?.field_sources?.topics || 'args', wantTopicsWx, tr.links);
    } else {
      warn(STEP, `公众号话题未确认（${tr.reason || 'unknown'}）`);
      if (fieldsReport) fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', wantTopicsWx, tr.reason || 'topics_unverified');
    }
  }
  // R11 只读观察：授权平台自动行为/商业类开关（转视频号视频/贴片/广告过渡/热门划线等）
  // —— 只读不改；发现危险态（转视频号=开）进核验清单，自动发布会被拦下交人。
  const roFindings = await observeReadonlySettings(page, STEP);
  for (const f of roFindings) {
    if (fieldsReport) fieldsReport.unverified(f.field, 'platform_state', 'off（默认态）', f.note);
  }
  // 作者：上游 author 字段（内容元数据，非业务字段）—— R11 转正（schema wechat.article.author
  // optional；job→args 映射在 lib/longform-browser.mjs）。填框 + 回读 + 进清单。
  const authorWanted = String(args.author || '').trim();
  if (authorWanted) {
    try {
      const v = await page.evaluate((author) => {
        const el = document.querySelector('input[placeholder*="作者"], textarea[placeholder*="作者"], #author');
        if (!el) return null;
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        set.call(el, author);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return el.value;
      }, authorWanted);
      if (v === authorWanted) {
        log(STEP, '作者已填并回读一致 ✓：' + v);
        if (fieldsReport) fieldsReport.applied('author', job?.field_sources?.author || 'args', authorWanted, v);
      } else {
        warn(STEP, `作者回读不一致（读回 ${JSON.stringify(v)}，期望 ${JSON.stringify(authorWanted)}）—— 请人工补（非必填）`);
        if (fieldsReport) fieldsReport.unverified('author', job?.field_sources?.author || 'args', authorWanted, `readback=${JSON.stringify(v)}`);
      }
    } catch (e) {
      warn(STEP, `作者框没填上（${String(e?.message || e).slice(0, 60)}；可人工补，非必填）`);
      if (fieldsReport) fieldsReport.unverified('author', job?.field_sources?.author || 'args', authorWanted, 'author_input_error');
    }
  } else {
    if (fieldsReport) fieldsReport.skippedUnset('author', 'unset');
  }
  const hasDigest = Boolean(String(args.digest || job?.fields?.digest || '').trim());
  if (!hasDigest && fieldsReport) {
    fieldsReport.skippedUnset('digest', 'not_provided');
  }

  // 保存为草稿：安全动作（创建草稿，不发表）——编辑器另有自动保存兜底
  const save = await findClickable(page, ['保存为草稿']);
  if (!save) {
    warn(STEP, '找不到「保存为草稿」按钮 —— 编辑器自动保存也在跑，请人工确认内容已留存再发表');
    return;
  }
  await page.mouse.click(save.x, save.y, { label: '保存为草稿' });
  // ⚠ 2026-12-21 实测：mp 的保存提示不一定出现（草稿照样落库）→
  //   判据补一条「URL 里已带 appmsgid=」＝ 草稿已建（实测保存后 URL 立即带上 appmsgid）。
  const saved = await page
    .waitForFunction(
      () => /保存成功|已保存|操作成功/.test(document.body.textContent || '') || /[?&]appmsgid=\d+/.test(location.search),
      undefined,
      { timeout: 20000 }
    )
    .then(() => true)
    .catch(() => false);
  const savedUrl = await page.url().catch(() => '');
  // R11-D7：保存后 URL 偶尔晚一拍才带上 appmsgid（R11-02 打出 appmsgid=undefined）→
  // 捕获不到时等一拍重读一次 URL，再取不到就如实打「未捕获」，绝不拼 undefined。
  let appmsgid = (/appmsgid=(\d+)/.exec(savedUrl) || [])[1] || null;
  if (!appmsgid) {
    await new Promise((r) => setTimeout(r, 1500));
    const url2 = await page.url().catch(() => '');
    appmsgid = (/appmsgid=(\d+)/.exec(url2) || [])[1] || null;
  }
  if (saved) log(STEP, '草稿已保存 ✓（appmsgid=' + (appmsgid || '未捕获') + '；「发表」按钮未点击——最后一击由人）');
  else warn(STEP, '没等到「保存成功」提示 —— 请人工在编辑器里确认草稿已留存');
}

(globalThis.__OP_NO_AUTORUN ? null : runLongformBrowser({
  platform: PLATFORM,
  url: 'https://mp.weixin.qq.com/',
  // 清理遗留页只认**编辑器** URL——绝不动用户自己开着的 mp 首页标签
  stalePattern: 'mp\\.weixin\\.qq\\.com/cgi-bin/appmsg',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  openEditor,
  onAfterBody,
  // R11 + Wave 5A-2：期望字段清单
  reportFields: ['title', 'body_file', 'cover', 'inline_images', 'author', 'digest', 'only_fans_comment', 'recommend_enabled', 'topics'],

  /**
   * 自定义正文填充——双模式（args.mode，默认 md-import）：
   *   md-import  编辑器「文档导入」面板导 .md（上游 final-知乎-import.md）。
   *              ⚠ mp 导入器两个已知怪癖：行内链接两侧空格被吃；相邻行被并段
   *              （上游导入 md 已按行间空行规避后者）。
   *   html-paste wenyan czx-bilingual HTML（文字/链接排版最准）+ 图片先走
   *              media/uploadimg 全量转存 mmbiz 再改写 src（HTML 粘贴不剥图）。
   * 两种模式回读校验相同：内容图全 mmbiz、首尾标记、字数下限。
   */
  async pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP }) {
    const mode = String(args.mode || 'html-paste');
    const BODY_SEL = '#ueditor_0 .ProseMirror';

    // ⚠️ **md-import 已停用**（2026-11-26 用户裁定：公众号正文必须用 wenyan 渲染的 HTML）
    //   ① mp 的 md 导入器把「保存用的标题」写成 **md 文件名**（实测 5/5 全中；
    //      改标题框救不了 —— 草稿标题照样是文件名）；
    //   ② md 的引用块撞公众号 **300 字引用组件**上限（本期正文有 99 个 blockquote）。
    //   → 两条都是内容事故。代码留着（万一要复现旧行为），但默认**拒绝**。
    if (mode === 'md-import' && String(args.allowMdImport || '') !== 'true') {
      throw new Error(
        'md-import 通道已停用（2026-11-26 用户裁定：公众号正文必须用 wenyan 渲染的 HTML）。\n' +
          '  原因：① mp 的 md 导入器把草稿标题写成 md 文件名（实测 5/5）；\n' +
          '        ② md 的引用块撞公众号 300 字引用组件上限（本期 99 个 blockquote）。\n' +
          '  → 用 mode=html-paste + 上游 wenyan HTML（final-公众号.html）。\n' +
          '  （确实要复现旧行为就显式传 allowMdImport=true，但上面两条坑要自己承担。）'
      );
    }

    if (mode === 'html-paste') {
      // 预授权剪贴板，防止 mp.weixin.qq.com 弹出浏览器权限提示导致 ego lite 硬停止
      await page.cdp?.('Browser.grantPermissions', {
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
        origin: 'https://mp.weixin.qq.com',
      }).catch(() => {});
      const rewritten = await transferImages({ args, html, STEP });
      log(STEP, '图片全部就位（mmbiz）→ 三策略 HTML 粘贴');
      const paste = await pasteHtml(page, editorSel, rewritten, {
        expectChars,
        expectImgs,
        // ⚠️ **只许剪贴板**（2026-11-26 实测）：execCommand 会让 mp 把正文存两遍。
        //   已预授权剪贴板，失败时明确报错不退回 execCommand。
        strategies: ['剪贴板'],
        // 正文重复上限：超过期望字数的 1.15 倍 = 存了两遍 → 判失败
        maxChars: expectChars,
        log: (m) => log(STEP, m),
        warn: (m) => warn(STEP, m),
      });
      // R11：GIF 动图存活回读（R10 实测：编辑器原样保动画，URL 含 mmbiz_gif / wx_fmt=gif；
      // 末帧降级的图只会以 jpg 落 mmbiz）。不拦流程，但差异如实进核验清单风险。
      const gifRisks = [];
      if (paste.ok) {
        const expectedGif = extractImgSrcs(rewritten).filter((u) => /wx_fmt=gif|mmbiz_gif/i.test(u)).length;
        if (expectedGif > 0) {
          await new Promise((r) => setTimeout(r, 3000));
          const gotGif = await page
            .evaluate((sel) => {
              const ed = document.querySelector(sel);
              if (!ed) return -1;
              return [...ed.querySelectorAll('img')].filter((el) =>
                /wx_fmt=gif|mmbiz_gif/i.test(el.getAttribute('src') || '')
              ).length;
            }, BODY_SEL)
            .catch(() => -1);
          if (gotGif === expectedGif) {
            log(STEP, `GIF 动图存活回读 ✓（${gotGif}/${expectedGif} 张 wx_fmt=gif）`);
          } else {
            const note = `gif_animation_readback：正文里 wx_fmt=gif 的图 ${gotGif < 0 ? '读不到' : gotGif + ' 张'}，期望 ${expectedGif} 张 —— 动图可能被平台转静态或未落上，交接后人工点开确认`;
            warn(STEP, '⚠ ' + note);
            gifRisks.push({ level: 'warn', code: 'gif_animation_readback', field: 'inline_images', note });
          }
        }
      }
      return { ok: paste.ok, state: paste.state, tried: paste.tried, ...(gifRisks.length ? { risks: gifRisks } : {}) };
    }

    // ── md-import 模式 ──────────────────────────────────────────────
    const mdFile = path.resolve(args.bodyFile);
    if (!fs.existsSync(mdFile)) throw new Error('MD 文件不存在：' + mdFile);
    const md = fs.readFileSync(mdFile, 'utf8');
    const mdExpectImgs = (md.match(/!\[[^\]]*\]\([^)]+\)/g) || []).length;
    log(STEP, 'MD 文件就绪：' + path.basename(mdFile) + '（期望 ' + mdExpectImgs + ' 张图）');

    // ① 点「文档导入」入口（title/aria 含「导入」）
    const entry = await page
      .evaluate(() => {
        const els = [...document.querySelectorAll('[title], [aria-label], button, span, div')];
        const hit = els.find((e) => {
          const a = (e.getAttribute('title') || '') + (e.getAttribute('aria-label') || '');
          return a.includes('导入') && e.getBoundingClientRect().width > 5 && e.getBoundingClientRect().height > 5;
        });
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (!entry) {
      throw new Error(
        '找不到「文档导入」入口（title/aria 含「导入」的元素没有）\n' +
          '  → 人工在 ego lite 窗口里确认导入入口位置，再改这里的探测逻辑'
      );
    }
    await page.mouse.click(entry.x, entry.y, { label: '打开文档导入面板' });
    log(STEP, '已点「文档导入」入口');

    // ② 面板里的 <input type=file>：等出现 → 定位（优先在弹窗内的）→ setInputFiles
    await page.waitForSelector('input[type="file"]', { state: 'attached', timeout: 20000 }).catch(() => null);
    const fileSel = await page
      .evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        return inputs.map((el, i) => {
          const dlg = el.closest('.weui-desktop-dialog, .dialog_wrp, [class*="dialog"], [class*="panel"]');
          return { i, inDialog: !!dlg, accept: el.getAttribute('accept') || '' };
        });
      })
      .then((info) => {
        const cand = info.find((x) => x.inDialog) || info[0];
        return cand ? 'input[type="file"] >> nth=' + cand.i : null;
      })
      .catch(() => null);
    if (!fileSel) {
      throw new Error(
        '导入面板里没找到 <input type=file> —— 页面改版？\n' +
          '  → 人工在 ego lite 窗口里看一眼面板结构，再改这里的定位'
      );
    }
    await page.setInputFiles(fileSel, [mdFile]);
    log(STEP, '已塞入 MD（' + path.basename(mdFile) + '）→ 等 mp 导入并转存外链图');

    // ③ 等导入完成：图到位（mp 转存 7 张外链图可能要几十秒）或文字量上来
    await page
      .waitForFunction(
        (n) => {
          const ed = document.querySelector('.ProseMirror');
          if (!ed) return false;
          const imgs = ed.querySelectorAll('img').length;
          const chars = (ed.textContent || '').replace(/\s+/g, '').length;
          return (n > 0 && imgs >= n) || chars > 5000;
        },
        mdExpectImgs,
        { timeout: 180000 }
      )
      .catch(() => {});

    // ④ 回读校验：读**正文**编辑器（内容图口径 = 非 separator 且有 src）
    const state = await page
      .evaluate((sel) => {
        const ed = document.querySelector(sel);
        if (!ed) return null;
        const all = [...ed.querySelectorAll('img')];
        const content = all.filter(
          (el) => !(el.className || '').includes('ProseMirror-separator') && (el.getAttribute('src') || '')
        );
        const t = (ed.textContent || '').replace(/\s+/g, ' ');
        return {
          chars: (ed.textContent || '').replace(/\s+/g, '').length,
          imgs: content.length,
          nonMmbiz: content.filter((el) => !/mmbiz\.qpic\.cn/.test(el.getAttribute('src') || '')).length,
          head: t.slice(0, 60),
          tail: t.slice(-80),
        };
      }, BODY_SEL)
      .catch(() => null);
    if (!state) {
      return { ok: false, state: null, tried: ['导入后读不到正文编辑器（选择器变了？）'] };
    }
    const okImgs = mdExpectImgs === 0 || (state.imgs >= mdExpectImgs && state.nonMmbiz === 0);
    const okHead = state.head.includes('体例');
    // 尾标记：知乎稿带创作注释【本文配图…】；公众号导入变体没有注释 → 以致谢段收尾
    const okTail = state.tail.includes('【本文配图') || state.tail.includes('做出的贡献');
    const ok = okImgs && okHead && okTail && state.chars > 5000;
    if (!ok) {
      warn(
        STEP,
        '导入回读有出入：图 ' + state.imgs + '/' + mdExpectImgs + '、首标记 ' + okHead +
          '、尾标记 ' + okTail + '、文字 ' + state.chars + ' 字 —— 请人工在 ego lite 窗口核对'
      );
    } else {
      log(STEP, '导入回读 ✓ 图 ' + state.imgs + '/' + mdExpectImgs + '，文字 ' + state.chars + ' 字，首尾标记齐');
    }

    // ⑤ 标题 —— **mp 的 md 导入器把「保存用的标题」写成 md 的文件名**
    //    （实测 2026-11-26：wechat-article-import.md → 草稿标题「wechat-article-import」；
    //      11-15 的 final-知乎-import.md 同理，5 次全中；html-paste 模式不碰标题 → 正常）。
    //    ⚠ **编辑器标题框里的值 ≠ mp 保存用的标题**：2026-11-26 实测，标题框显示目标标题，
    //      草稿标题仍是文件名 → **改标题框救不了草稿标题**。
    //    → 真解只有两条：① **md 文件名 = 目标标题**；② 用 html-paste 模式（不碰标题）。
    //    这里仍然把标题框补成目标值（html-paste 模式靠它），但**不再假装它能决定草稿标题**。
    const wantTitle = String(args.title || '').trim();
    const mdBase = path.basename(String(args.bodyFile || '')).replace(/\.[^.]+$/, '');
    if (wantTitle && mdBase && mdBase !== wantTitle && mode === 'md-import') {
      warn(
        STEP,
        'md 文件名「' + mdBase + '」≠ 目标标题「' + wantTitle + '」→ mp 会把**草稿标题**写成文件名！' +
          '（把 md 改名成目标标题再导，或改用 html-paste 模式）'
      );
    }
    const titleHit = await findInput(page, TITLE_PH);
    const titleNow = titleHit
      ? await page
          .evaluate((s) => {
            const el = document.querySelector(s);
            return el ? String(el.value ?? el.innerText ?? el.textContent ?? '').trim() : '';
          }, titleHit.selector)
          .catch(() => '')
      : '';
    if (!wantTitle) {
      warn(STEP, '没给标题参数（args.title）→ 请人工在编辑器里补标题');
    } else if (!titleHit) {
      warn(STEP, '导入后找不到标题框 → 请人工改标题');
    } else if (titleNow === wantTitle) {
      log(STEP, '标题框值与目标一致 ✓（草稿最终标题看 mp 怎么存 —— 见上面的文件名规则）');
    } else {
      try {
        const r = await fillTitle(page, titleHit.selector, wantTitle);
        if (r && r.ok) {
          log(STEP, '导入后标题已恢复：' + wantTitle + '（导入把它改成了「' + titleNow + '」）');
        } else {
          warn(
            STEP,
            '标题恢复失败（现值「' + ((r && r.value) || titleNow) + '」）→ 请人工改标题'
          );
        }
      } catch (e) {
        warn(STEP, '标题恢复异常：' + (e && e.message ? e.message : e) + ' → 请人工改标题');
      }
    }

    return { ok, state, tried: [] };
  },
}).catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
  process.exitCode = 1;
}));
