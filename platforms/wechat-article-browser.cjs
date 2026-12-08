#!/usr/bin/env node
// platforms/wechat-article-browser.cjs — 公众号长文网页通道（playwright | ego 双通道）
//
// 适用场景：正文超过 API draft/add 2 万字符上限时，通过 mp.weixin.qq.com 网页编辑器粘贴。
// 正文通道：仅允许 clipboard-only html-paste（execCommand 会导致 mp 存双份正文）。
// 图片处理：经 lib/wechat-api.cjs uploadContentImage 转存到微信图床 mmbiz.qpic.cn 后再粘贴。
// 契约红线：只保存草稿（保存为草稿），绝不点击「发表 / 群发」。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  runLongformBrowser,
  findClickable,
  grantClipboardPermissions,
  abs,
} = require('../lib/longform-browser.cjs');
const { pasteHtml, findInput, fillTitle } = require('../lib/paste-html.cjs');
const { extractImgSrcs, fetchImage } = require('../lib/longform.cjs');
const { waitForOrNull } = require('../lib/wait.cjs');
const {
  loadCredential,
  ipPreflight,
  tokenHolder,
  uploadContentImage,
  uploadPermanentImage,
} = require('../lib/wechat-api.cjs');

const PLATFORM = 'wechat-article-browser';

const EDITOR_SEL = [
  '#ueditor_0 .ProseMirror',
  '.mock-iframe-body .ProseMirror',
  '.ProseMirror[contenteditable="true"]',
];

const TITLE_PH = ['请输入标题', '标题'];
const PUBLISH_TEXTS = ['发表', '群发', '定时发表'];

/** 外链图 → mmbiz 转存（支持本地 imgDir 兜底与缓存） */
async function transferImages({ args, html, log, warn }) {
  const srcs = extractImgSrcs(html);
  if (!srcs.length) return html;
  const imgDir = abs(args.imgDir || '');
  const bodyFile = abs(args.bodyFile);
  const cachePath = path.join(path.dirname(bodyFile), '.mp-transfer-cache.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (_) { /* ignore */ }

  const cred = loadCredential(args.appId || '');
  await ipPreflight({ log, warn });
  const holder = tokenHolder(cred);
  const token = await holder.get();

  const map = new Map();
  const failures = [];
  for (let i = 0; i < srcs.length; i++) {
    const src = srcs[i];
    if (/mmbiz\.qpic\.cn/.test(src)) { map.set(src, src); continue; }
    const cacheKey = src.length + ':' + src.slice(-48);
    if (cache[cacheKey]) {
      map.set(src, cache[cacheKey]);
      log('图 ' + (i + 1) + ' 命中转存缓存');
      continue;
    }
    let buf;
    let filename = 'img-' + (i + 1) + '.jpg';
    try {
      if (/\.gif($|[?#])/i.test(src)) {
        const local = imgDir ? path.join(imgDir, 'img-' + String(i + 1).padStart(2, '0') + '.jpg') : '';
        if (!imgDir || !fs.existsSync(local)) throw new Error('动图需 --img-dir 末帧文件 ' + filename + '，未找到');
        buf = fs.readFileSync(local);
        log('图 ' + (i + 1) + '：动图 → 本地末帧 ' + path.basename(local));
      } else {
        buf = await fetchImage(src);
        const png = buf.length > 1 && buf[0] === 0x89 && buf[1] === 0x50;
        filename = 'img-' + (i + 1) + '.' + (png ? 'png' : 'jpg');
        log('图 ' + (i + 1) + '：已下载 ' + (buf.length / 1024).toFixed(0) + 'KB');
      }
      const url = await uploadContentImage(token, buf, filename);
      cache[cacheKey] = url;
      map.set(src, url);
      log('图 ' + (i + 1) + ' 转存 ✓ mmbiz');
    } catch (err) {
      failures.push('图 ' + (i + 1) + '（' + src.slice(0, 70) + '…）：' + (err && err.message ? err.message : err));
    }
  }
  try { fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2)); } catch (_) { /* ignore */ }
  if (failures.length) {
    throw new Error(
      '外链图转存失败 ' + failures.length + '/' + srcs.length + ' 张：\n  · ' +
        failures.join('\n  · ') +
        '\n  → 常见原因：出口 IP 不在公众号白名单或源图 >1MB'
    );
  }
  let out = html;
  for (const [from, to] of map) out = out.split(from).join(to);
  return out;
}

/** 进编辑器：mp 首页取 token → 同页直达新版图文编辑器 */
async function openEditor({ page, session, log }) {
  await grantClipboardPermissions(session, page, 'https://mp.weixin.qq.com/');
  await page.goto('https://mp.weixin.qq.com/', { timeout: 60000 });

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
        '请在浏览器窗口里手动扫码登录后重跑 —— 本脚本不会自动登录。'
    );
  }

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
    throw new Error('拿不到 mp token（页面可能改版或尚未完成登录）');
  }

  const editorUrl =
    'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&action=edit&type=77&lang=zh_CN&token=' +
    encodeURIComponent(token);
  await page.goto(editorUrl, { timeout: 60000 });

  await new Promise((r) => setTimeout(r, 1800));
  const disc = await findClickable(page, ['不恢复', '放弃修改', '不使用', '放弃草稿']);
  if (disc) {
    await page.mouse.click(disc.x, disc.y);
    log('已放弃自动恢复的旧草稿');
  }
}

async function fillArticleSettings({ page, args, log, warn }) {
  if (String(args.doSettings || '') !== 'true') return;

  const claim = String(args.claim || '1');
  await page.evaluate(({ url, claim: c }) => {
    window.__patched = null;
    const patchBody = (body) => {
      try {
        const p = new URLSearchParams(body);
        p.set('source_url0', url);
        p.set('content_source_url0', url);
        p.set('claim_source_type0', c);
        const reqRaw = p.get('req');
        if (reqRaw) {
          const req = JSON.parse(reqRaw);
          if (req.idx_infos && req.idx_infos[0]) {
            req.idx_infos[0].claim_source = { type: Number(c) };
            req.idx_infos[0].source_url = url;
          }
          p.set('req', JSON.stringify(req));
        }
        window.__patched = { claim: c, url };
        return p.toString();
      } catch (e) {
        window.__patched = { err: String(e).slice(0, 100) };
        return body;
      }
    };
    const origFetch = window.fetch;
    window.fetch = function (...fArgs) {
      const u = typeof fArgs[0] === 'string' ? fArgs[0] : (fArgs[0] && fArgs[0].url) || '';
      if (/sub=update/.test(u) && fArgs[1] && typeof fArgs[1].body === 'string') {
        fArgs[1] = Object.assign({}, fArgs[1], { body: patchBody(fArgs[1].body) });
      }
      return origFetch.apply(this, fArgs);
    };
    const xhrOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function (method, url2) {
      this.__kitUrl = String(url2);
      const origSend = this.send;
      this.send = function (body) {
        if (/sub=update/.test(this.__kitUrl || '') && typeof body === 'string') body = patchBody(body);
        return origSend.call(this, body);
      };
      return xhrOpen.apply(this, arguments);
    };
  }, { url: String(args.sourceUrl || ''), claim });
  log('创作来源拦截器就绪（claim=' + claim + '）');

  if (args.digest) {
    const fold = await page.evaluate(() => {
      const alt = [...document.querySelectorAll('div, span, a')].filter(
        (e) => (e.textContent || '').trim() === '文章设置' && e.getBoundingClientRect().width > 5
      );
      const hit = alt[0];
      if (!hit) return null;
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (fold) {
      await page.mouse.click(fold.x, fold.y);
      await new Promise((r) => setTimeout(r, 1200));
    }
    const ta = await page.evaluate(() => {
      const el = document.querySelector('textarea.js_desc');
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, visible: r.width > 5 };
    });
    if (!ta || !ta.visible) {
      warn('摘要框不可见（面板没展开）—— 请人工补填');
    } else {
      await page.mouse.click(ta.x, ta.y);
      await page.keyboard.press('Control+a');
      await new Promise((r) => setTimeout(r, 400));
      await page.keyboard.insertText(String(args.digest).split('<br>').join(' '));
      await new Promise((r) => setTimeout(r, 900));
      log('摘要已 insertText');
    }
  }

  // 合集仅在显式传入 args.collection 时处理，绝不猜默认值
  if (args.collection) {
    const rowPos = await page.evaluate((label) => {
      const row = [...document.querySelectorAll('[class*=setting-group]')].find((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 100 && (e.textContent || '').trim().startsWith(label);
      });
      if (!row) return null;
      const r = row.getBoundingClientRect();
      return { x: r.x + 200, y: r.y + r.height / 2 };
    }, '合集');
    if (rowPos) {
      await page.mouse.click(rowPos.x, rowPos.y);
      await new Promise((r) => setTimeout(r, 2000));
      const opt = await page.evaluate((name) => {
        const all = [...document.querySelectorAll('li, div, span, p')].filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 40 && r.height > 12 && (e.textContent || '').trim() === name;
        });
        all.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
        if (!all[0]) return null;
        const r = all[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, String(args.collection));
      if (!opt) {
        warn('合集下拉里没有「' + args.collection + '」—— 请人工处理');
      } else {
        await page.mouse.click(opt.x, opt.y);
        await new Promise((r) => setTimeout(r, 1200));
        const okBtn = await page.evaluate(() => {
          const wrp = [...document.querySelectorAll('.weui-desktop-dialog__wrp')].find((d) => d.getBoundingClientRect().width > 50);
          const b = [...((wrp && wrp.querySelectorAll('button, .weui-desktop-btn')) || [])].find((x) => (x.textContent || '').trim() === '确认');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        });
        if (okBtn) {
          await page.mouse.click(okBtn.x, okBtn.y);
          log('合集已选：' + args.collection);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    } else {
      warn('没找到合集行（请人工补选）');
    }
  }
}

/** 封面入永久素材库（不自动选图/裁剪） */
async function ensureCoverMaterial({ args, log, warn }) {
  const cover = abs(args.cover || '');
  if (!cover) return { ok: false, why: '没给封面文件（--cover）' };
  if (!fs.existsSync(cover)) return { ok: false, why: '封面文件不存在：' + cover };
  const buf = fs.readFileSync(cover);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const cachePath = path.join(path.dirname(abs(args.bodyFile)), '.mp-cover-cache.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')); } catch (_) { /* ignore */ }
  if (cache[sha]) {
    log('封面已在素材库（缓存命中，media_id 尾 …' + String(cache[sha]).slice(-8) + '）→ 不重复上传');
    return { ok: true, mediaId: cache[sha], reused: true };
  }
  const cred = loadCredential(args.appId || '');
  await ipPreflight({ log, warn });
  const holder = tokenHolder(cred);
  const token = await holder.get();
  const mediaId = await uploadPermanentImage(token, cover);
  try {
    fs.writeFileSync(cachePath, JSON.stringify({ ...cache, [sha]: mediaId }, null, 2), 'utf8');
  } catch (_) { /* ignore */ }
  log('封面已入素材库（media_id 尾 …' + String(mediaId).slice(-8) + '）');
  return { ok: true, mediaId, reused: false };
}

async function onAfterBody({ page, args, STEP, log, warn }) {
  try {
    const c = await ensureCoverMaterial({ args, log, warn });
    if (c.ok) {
      warn(
        '封面已自动入素材库（media_id 尾 …' + String(c.mediaId).slice(-8) + '）→ ' +
          '请在编辑器封面区点「从图片库选择」选中并裁剪'
      );
    } else {
      warn('封面没入素材库（' + c.why + '）→ 请人工在编辑器上传封面并裁剪');
    }
  } catch (e) {
    warn('封面入素材库失败（' + (e && e.message ? e.message : e) + '）→ 请人工上传封面并裁剪');
  }

  await fillArticleSettings({ page, args, log, warn });

  if (args.author) {
    try {
      const v = await page.evaluate((author) => {
        const el = document.querySelector('input[placeholder*="作者"], textarea[placeholder*="作者"], #author');
        if (!el) return null;
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
        set.call(el, author);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return el.value;
      }, String(args.author).trim());
      if (v) log('作者已填：' + v);
      else warn('没找到作者输入框 —— 可人工补（非必填）');
    } catch (_) {
      warn('作者框没填上（可人工补，非必填）');
    }
  }

  // 保存为草稿（安全动作，非发布）
  const save = await findClickable(page, ['保存为草稿']);
  if (!save) {
    warn('找不到「保存为草稿」按钮 —— 请人工确认内容留存后再发表');
    return;
  }
  await page.mouse.click(save.x, save.y);
  const saved = await waitForOrNull(
    () => page.evaluate(() => (document.body.textContent || '').includes('保存成功')),
    { timeout: 20000, interval: 500, step: STEP }
  );
  if (saved) log('草稿已保存 ✓（「发表」按钮未点击）');
  else warn('没等到「保存成功」提示 —— 请人工确认草稿已留存');
}

async function pasteBody({ page, session, args, html, expectChars, expectImgs, editorSel, log, warn }) {
  const mode = String(args.mode || 'html-paste');
  if (mode !== 'html-paste') {
    throw new Error('仅支持 html-paste 模式（收到：' + mode + '）');
  }
  await grantClipboardPermissions(session, page, await page.url());
  const rewritten = await transferImages({ args, html, log, warn });
  log('图片全部就位（mmbiz）→ 剪贴板 HTML 粘贴');
  const paste = await pasteHtml(page, editorSel, rewritten, {
    expectChars,
    expectImgs,
    strategies: ['clipboard'],
    maxChars: expectChars,
    log,
    warn,
  });
  return { ok: paste.ok, state: paste.state, tried: paste.tried };
}

const config = {
  platform: PLATFORM,
  url: 'https://mp.weixin.qq.com/',
  stalePattern: 'mp\\.weixin\\.qq\\.com/cgi-bin/appmsg',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  grantClipboard: true,
  openEditor,
  pasteBody,
  onAfterBody,
};

if ((require.main === module || Boolean(globalThis.__KIT_ARGS__)) && !globalThis.__KIT_NO_AUTORUN) {
  runLongformBrowser(config).catch((e) => {
    console.error('❌ ' + (e && e.message ? e.message : e));
    if (globalThis.__KIT_ARGS__) process.exitCode = 1;
    else process.exit(1);
  });
}

module.exports = { config, transferImages, openEditor, pasteBody, onAfterBody, ensureCoverMaterial };
