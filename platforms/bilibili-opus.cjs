#!/usr/bin/env node
// platforms/bilibili-opus.cjs — B站专栏文章通道（playwright | ego 双通道，TipTap 编辑器）
//
// 关键实测方案：
//   1) 入口：member.bilibili.com/york/read-editor（直达失败则走 read-draft 点「新的创作」）
//   2) 清场：TipTap 不听 execCommand 清场 → 真键盘 Ctrl+A + Backspace
//   3) 正文图两段式：
//        阶段① 正文 <img> 替换为占位符 @@KITIMGnn@@，纯文本富文本一次粘入
//        阶段② 可选经 PicGo 图床取 https URL（不可用时退回 data URL）+ 剪贴板带 File 本体逐张定点替换占位符，再清理占位段
//   4) 封面：发布设置 → 自定义封面开关（scrollIntoView）→ .select-cover .upload-button → 本地上传
//
// 契约红线：
//   · 绝不点「发布 / 投稿 / 提交发布」—— 停在按钮前，交由人工点击。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 绝不替用户猜业务字段（话题 / 文集 / 分区）→ 检测到仅告警。

const fs = require('fs');
const path = require('path');
const {
  runLongformBrowser,
  findEditor,
  findClickable,
  abs,
  slash,
} = require('../lib/longform-browser.cjs');
const { readEditorState } = require('../lib/paste-html.cjs');
const { uploadMany } = require('../lib/picgo-upload.cjs');
const { waitFor, humanDelay, pickFileWithRetry } = require('../lib/wait.cjs');

const PLATFORM = 'bilibili-opus';
const EDITOR_URL = 'https://member.bilibili.com/york/read-editor';
const DRAFT_LIST_URL = 'https://member.bilibili.com/york/read-draft?';

const EDITOR_SEL = [
  '.ProseMirror',
  '.tiptap.ProseMirror',
  '.eva3-editor',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入标题', '标题'];
const PUBLISH_TEXTS = ['发布', '投稿', '提交发布'];

/** 进编辑器：直接打开 read-editor；没出编辑器则走 read-draft 点「新的创作」 */
async function openEditor({ page, STEP, log }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/passport|login/i.test(url)) {
    throw new Error(
      'B站未登录（跳到 ' + url + '）\n' +
        '请在浏览器窗口里手动登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }
  try {
    await findEditor(page, EDITOR_SEL, { timeout: 12000, step: STEP });
    log('已直接打开专栏编辑器（read-editor）');
    return;
  } catch (_) {
    /* 走草稿箱入口 */
  }
  log('read-editor 没直接出编辑器 → 改走 read-draft 点「新的创作」');
  await page.goto(DRAFT_LIST_URL, { timeout: 60000 });
  await humanDelay(4000, 6000, STEP);
  const pos = await page.evaluate(() => {
    const els = [...document.querySelectorAll('button, div[role=button], a, span')];
    const hit = els.find((e) => {
      const s = (e.textContent || '').trim();
      if (!/新的创作|新建专栏|写专栏/.test(s)) return false;
      const r = e.getBoundingClientRect();
      return r.width > 50 && r.height > 20;
    });
    if (!hit) return null;
    const r = hit.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!pos) {
    throw new Error('read-draft 页没找到「新的创作」入口（页面可能改版）');
  }
  await page.mouse.click(pos.x, pos.y);
  await findEditor(page, EDITOR_SEL, { timeout: 20000, step: STEP });
  log('已进专栏编辑器：' + (await page.url()));
}

function localImageFile(mediaDir, i) {
  if (!mediaDir) return null;
  const cands = [
    'img-' + String(i + 1).padStart(2, '0') + '.jpg',
    'img-' + String(i + 1).padStart(2, '0') + '.png',
  ];
  for (const c of cands) {
    const f = path.join(mediaDir, c);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function mimeOf(buf) {
  if (buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  return 'image/jpeg';
}

/** 正文 <img> → @@KITIMGnn@@ 占位段落（两段式第一步） */
function buildMarkerHtml(html) {
  const items = [];
  const push = (tag) => {
    const idx = items.length + 1;
    const marker = '@@KITIMG' + String(idx).padStart(2, '0') + '@@';
    const alt = (/\balt=["']([^"']*)["']/.exec(tag) || [, ''])[1];
    const src = (/\bsrc=["']([^"']*)["']/.exec(tag) || [, ''])[1];
    items.push({ idx, marker, alt, src });
    return '<p>' + marker + '</p>';
  };
  let out = String(html || '').replace(/<p[^>]*>\s*<img[^>]*>\s*<\/p>/gi, (m) => push(m));
  out = out.replace(/<img[^>]*>/gi, (tag) => push(tag));
  return { html: out, items };
}

async function imgStats(page) {
  return page
    .evaluate(() => {
      const ed = document.querySelector('.ProseMirror');
      if (!ed) return { dead: true };
      const imgs = [...ed.querySelectorAll('img')];
      const failed = [...ed.querySelectorAll('[class*=image-box]')].filter((b) =>
        /upload-failed/i.test(String(b.className || ''))
      ).length;
      const txt = ed.textContent || '';
      return {
        imgs: imgs.length,
        failed,
        markers: (txt.match(/@@KITIMG\d+@@/g) || []).length,
        chars: txt.replace(/\s+/g, '').length,
        pics: imgs.map((i) => {
          const blk = i.closest('[class*=image-wrapper]') || i.parentElement;
          return {
            alt: String(i.getAttribute('alt') || '').trim(),
            caption: String((blk && blk.textContent) || '').replace(/\s+/g, ' ').trim().slice(0, 140),
          };
        }),
      };
    })
    .catch(() => ({ dead: true, imgs: 0, failed: 0, markers: 0, chars: 0, pics: [] }));
}

async function pasteTextOnly(page, htmlChunk) {
  return page.evaluate((x) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    ed.focus();
    try {
      const dt = new DataTransfer();
      dt.setData('text/html', x);
      dt.setData('text/plain', x.replace(/<[^>]+>/g, '').slice(0, 20000));
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return { ok: true };
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
  }, htmlChunk);
}

async function pasteImageFile(page, o) {
  return page.evaluate((x) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    try {
      const dt = new DataTransfer();
      dt.setData('text/html', '<img src="' + x.src + '" alt="' + x.alt + '">');
      const bin = atob(x.b64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      dt.items.add(new File([arr], x.name, { type: x.mime }));
      ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return { ok: true, files: dt.files.length };
    } catch (e) {
      return { ok: false, why: String((e && e.message) || e) };
    }
  }, o);
}

/** TipTap 真键盘清场：Ctrl+A + Backspace */
async function realClear(page) {
  const pos = await page.evaluate(() => {
    const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]');
    if (!el) return null;
    el.focus();
    const r = el.getBoundingClientRect();
    return { x: r.x + Math.min(r.width / 2, 200), y: r.y + 30 };
  });
  if (pos) await page.mouse.click(pos.x, pos.y);
  await page.keyboard.press('Control+a');
  await humanDelay(200, 400, PLATFORM);
  await page.keyboard.press('Backspace');
  await humanDelay(500, 900, PLATFORM);
}

async function selectMarkerText(page, marker) {
  const res = await page.evaluate((mk) => {
    const ed = document.querySelector('.ProseMirror');
    if (!ed) return { ok: false, why: '编辑器没了' };
    const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let node = null;
    while (w.nextNode()) {
      if ((w.currentNode.nodeValue || '').indexOf(mk) >= 0) {
        node = w.currentNode;
        break;
      }
    }
    if (!node) return { ok: false, why: '编辑器里找不到占位符 ' + mk };
    const p = node.parentElement;
    if (p && p.scrollIntoView) p.scrollIntoView({ block: 'center' });
    ed.focus();
    const val = node.nodeValue || '';
    const idx = val.indexOf(mk);
    const range = document.createRange();
    range.setStart(node, idx);
    range.setEnd(node, idx + mk.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    const got = String(sel.toString());
    if (got.indexOf(mk) < 0) {
      return { ok: false, why: '没选中占位符（选区=' + JSON.stringify(got.slice(0, 30)) + '）' };
    }
    return { ok: true, sel: got };
  }, marker);
  return res || { ok: false, why: '选区 evaluate 失败' };
}

async function removeMarkerParagraph(page, marker) {
  const sel = await selectMarkerText(page, marker);
  if (!sel.ok) return { ok: true, skipped: true };
  await page.keyboard.press('Backspace');
  await humanDelay(80, 160, PLATFORM);
  const stillHasNode = await page
    .evaluate((mk) => {
      const ed = document.querySelector('.ProseMirror');
      if (!ed) return false;
      const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        if ((w.currentNode.nodeValue || '').indexOf(mk) >= 0) return true;
      }
      return false;
    }, marker)
    .catch(() => false);
  await page.keyboard.press('Backspace');
  await humanDelay(80, 160, PLATFORM);
  if (stillHasNode) {
    /* 已按第二次 Backspace 清理 */
  }
  return { ok: true };
}

async function verifyImages(page, expectCount, expectAlts, log, warn) {
  const s = await imgStats(page);
  const problems = [];
  if (s.dead) problems.push('编辑器没了');
  if (s.imgs !== expectCount) problems.push('编辑器共 ' + s.imgs + ' 张图 ≠ 期望 ' + expectCount + ' 张');
  if (s.failed) problems.push('upload-failed 死图 ' + s.failed + ' 张');
  if (s.markers) problems.push('占位符残留 ' + s.markers + ' 个');
  const want = expectAlts || [];
  const bad = [];
  for (let i = 0; i < want.length; i++) {
    const w = String(want[i] || '').trim();
    if (!w) continue;
    const p = (s.pics || [])[i];
    const hit = p && (p.alt === w || String(p.caption || '').indexOf(w.slice(0, 12)) >= 0);
    if (!hit) bad.push(i + 1);
  }
  if (bad.length) problems.push('图注没对上：第 ' + bad.join('/') + ' 张');
  if (!problems.length) {
    log('图片对账 ✓ ' + s.imgs + '/' + expectCount + ' 张、零死图、零占位符残留');
    return { ok: true, problems: [], state: s };
  }
  warn('图片对账不一致：' + problems.join('；') + ' —— 请人工在页面里逐张核对');
  return { ok: false, problems, state: s };
}

/** 两段式填充正文：① 纯文本 + 占位符 → ② 逐张剪贴板 File+HTML 定点替换 */
async function pasteBody({ page, args, html, expectChars, expectImgs, STEP, log, warn }) {
  const mediaDir = args.mediaDir ? abs(String(args.mediaDir)) : '';
  const bodyDir = args.bodyFile ? path.dirname(abs(String(args.bodyFile))) : '';
  const tried = [];
  const built = buildMarkerHtml(html);
  log('两段式填正文：纯文本 ' + Math.round(built.html.length / 1024) + 'KB，正文图 ' + built.items.length + ' 张');

  const before = await readEditorState(page, '.ProseMirror');
  if (before.found && before.chars > 0) {
    warn('编辑器初始非空（' + before.chars + ' 字，草稿恢复？）→ 真键盘清空后填写');
    await realClear(page);
  }

  const applied = await pasteTextOnly(page, built.html);
  if (!applied.ok) {
    tried.push('纯文本粘贴失败：' + applied.why);
    return { ok: false, tried, state: await readEditorState(page, '.ProseMirror') };
  }
  await humanDelay(1500, 3000, STEP);
  const afterText = await imgStats(page);
  log('纯文本已落位：' + afterText.chars + ' 字，占位符 ' + afterText.markers + ' 个待替换');

  const pics = [];
  for (const it of built.items) {
    let f = localImageFile(mediaDir, it.idx - 1);
    if (!f && it.src && !/^(https?:|data:|blob:)/i.test(it.src)) {
      for (const base of [bodyDir, path.dirname(bodyDir)].filter(Boolean)) {
        const cand = path.resolve(base, it.src);
        if (fs.existsSync(cand)) { f = cand; break; }
      }
    }
    if (!f) {
      tried.push('第 ' + it.idx + ' 张正文图缺本地物料（img-' + String(it.idx).padStart(2, '0') + '.jpg）');
      continue;
    }
    pics.push({ it, file: f });
  }

  let uploaded = [];
  if (pics.length) {
    try {
      uploaded = await uploadMany(pics.map((x) => ({ path: x.file })), {
        prefix: 'pk-bili',
        concurrency: 1,
        log,
      });
    } catch (e) {
      warn('图床上传失败（' + (e && e.message ? e.message : e) + '）→ 改用 data URL 当 src');
      uploaded = [];
    }
  }

  let done = 0;
  for (const x of pics) {
    const buf = fs.readFileSync(x.file);
    const mime = mimeOf(buf);
    const b64 = buf.toString('base64');
    const up = uploaded.find((u) => u.path === path.resolve(x.file));
    const src = up ? up.https : 'data:' + mime + ';base64,' + b64;
    const alt = String(x.it.alt || '').slice(0, 100);

    const beforeStats = await imgStats(page);
    const sel = await selectMarkerText(page, x.it.marker);
    if (!sel.ok) { tried.push('第 ' + x.it.idx + ' 张：' + sel.why); continue; }

    const r = await pasteImageFile(page, {
      b64,
      name: up ? up.name : path.basename(x.file),
      mime,
      src,
      alt,
    });
    if (!r.ok) { tried.push('第 ' + x.it.idx + ' 张粘贴失败：' + r.why); continue; }

    const added = await waitFor(
      async () => {
        const sNow = await imgStats(page);
        return !sNow.dead && sNow.imgs > beforeStats.imgs ? sNow : null;
      },
      { timeout: 8000, interval: 200, step: STEP }
    ).catch(() => null);
    await humanDelay(180, 380, STEP);

    const c1 = added || (await imgStats(page));
    await removeMarkerParagraph(page, x.it.marker);
    const c2 = await imgStats(page);
    if (c2.imgs < c1.imgs) {
      tried.push('第 ' + x.it.idx + ' 张：清理占位段把图片删掉了 → 撤销');
      await page.keyboard.press('Control+z');
      await humanDelay(300, 600, STEP);
      continue;
    }
    done++;
    if (done <= 2 || done === pics.length) log('正文图 ' + done + '/' + pics.length + ' 已落位（第 ' + x.it.idx + ' 张）');
  }

  const v = await verifyImages(
    page,
    built.items.length,
    built.items.map((i) => String(i.alt || '').slice(0, 100)),
    log,
    warn
  );
  if (!v.ok) tried.push(...v.problems);

  const st = await readEditorState(page, '.ProseMirror');
  const charsOk = !expectChars || st.chars >= expectChars * 0.9;
  if (!charsOk) {
    tried.push('粘贴后文字 ' + st.chars + '/' + expectChars);
    return { ok: false, tried, state: st };
  }
  const upper = (expectChars || 0) + (expectImgs || 0) * 100 + 400;
  if (expectChars && st.chars > upper) {
    tried.push('文字 ' + st.chars + ' 远超期望 ' + expectChars + '（疑似草稿恢复/重复粘贴污染）');
    return { ok: false, tried, state: st };
  }
  if (!v.ok) return { ok: false, tried, state: st };
  return { ok: true, state: st };
}

/** 发布设置 → 自定义封面开关（scrollIntoView）→ + 上传按钮 → 本地上传 */
async function uploadCoverViaPanel(page, coverFile, STEP) {
  const panelVisible = await page.evaluate(() => {
    const el = [...document.querySelectorAll('*')].find(
      (e) => !e.children.length && (e.textContent || '').trim() === '可见范围'
    );
    return !!el && el.getBoundingClientRect().height > 0;
  });
  if (!panelVisible) {
    const pos = await page.evaluate(() => {
      const hit = [...document.querySelectorAll('button, div[role=button], a, span, div')].find((e) => {
        const s = (e.textContent || '').trim();
        if (s !== '发布设置') return false;
        const r = e.getBoundingClientRect();
        return r.width > 10 && r.height > 5;
      });
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    if (!pos) return { ok: false, why: '没找到「发布设置」入口' };
    await page.mouse.click(pos.x, pos.y);
    await humanDelay(1500, 2500, STEP);
  }

  const sw = await page.evaluate(() => {
    const s = document.querySelector('[class*=vui_switch--switch]');
    if (!s) return null;
    s.scrollIntoView({ block: 'center' });
    const checked = /is-checked/.test(String(s.className || ''));
    const r = s.getBoundingClientRect();
    return { checked, x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  if (!sw) return { ok: false, why: '没找到「自定义封面」开关（发布设置面板没展开？）' };

  const openedByUs = !sw.checked;
  if (openedByUs) {
    await page.mouse.click(sw.x, sw.y);
    await humanDelay(2500, 4000, STEP);
  }
  const back = async (why) => {
    if (!openedByUs) return { ok: false, why };
    const s2 = await page
      .evaluate(() => {
        const s = document.querySelector('[class*=vui_switch--switch]');
        if (!s) return null;
        s.scrollIntoView({ block: 'center' });
        const r = s.getBoundingClientRect();
        return { checked: /is-checked/.test(String(s.className || '')), x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (s2 && s2.checked) {
      await page.mouse.click(s2.x, s2.y);
      await humanDelay(1500, 2500, STEP);
    }
    return { ok: false, why: why + '（已把「自定义封面」开关关回去）' };
  };

  const dlgVisible = () =>
    page
      .evaluate(() => {
        const hit = [...document.querySelectorAll('button, div[role=button], a, span, label')].find((e) => {
          const s = (e.textContent || '').trim();
          if (s !== '本地上传') return false;
          const r = e.getBoundingClientRect();
          return r.width > 20 && r.height > 10;
        });
        return !!hit;
      })
      .catch(() => false);

  const plusBtn = await page
    .evaluate(() => {
      const b = document.querySelector('.select-cover .upload-button');
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => null);
  if (!plusBtn) return { ok: false, why: '开关打开后没出现封面上传按钮（.select-cover .upload-button）' };
  await page.mouse.click(plusBtn.x, plusBtn.y);
  const dlgOpened = await waitFor(
    async () => ((await dlgVisible()) ? true : null),
    { timeout: 2500, interval: 300, step: STEP }
  ).catch(() => false);
  if (!dlgOpened) {
    return await back('点 + 按钮 2.5s 内未弹出「本地上传」对话框 —— 请人工补封面');
  }

  const chooser = await pickFileWithRetry(
    page,
    async () =>
      page
        .evaluate(() => {
          const hit = [...document.querySelectorAll('button, div[role=button], a, span, label')]
            .filter((e) => {
              const s = (e.textContent || '').trim();
              if (s !== '本地上传') return false;
              const r = e.getBoundingClientRect();
              return r.width > 20 && r.height > 10;
            })
            .pop();
          if (!hit) return null;
          hit.scrollIntoView({ block: 'center' });
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        })
        .catch(() => null),
    { attempts: 3, timeout: 15000, step: STEP }
  );
  await chooser.setFiles([slash(coverFile)]);
  await humanDelay(2500, 4000, STEP);

  let hasImg = false;
  for (let i = 0; i < 8 && !hasImg; i++) {
    await new Promise((r) => setTimeout(r, 1800));
    hasImg = await page
      .evaluate(() => {
        const area = document.querySelector('.select-cover');
        return !!(area && area.querySelector('img'));
      })
      .catch(() => false);
  }
  if (!hasImg) return await back('上传后 15s 封面区没看到图片 —— 请人工在面板里确认');
  return { ok: true };
}

async function afterBody({ page, args, STEP, log, warn }) {
  const cover = abs(String(args.cover || '').trim());
  if (cover) {
    let r;
    try {
      r = await uploadCoverViaPanel(page, cover, STEP);
    } catch (e) {
      r = { ok: false, why: e && e.message ? e.message : String(e) };
    }
    if (r.ok) log('封面上传完成（发布设置 → 自定义封面）');
    else warn('封面上传没成功：' + r.why + ' —— 请人工在「发布设置」里补封面');
  } else {
    warn('没给封面（--cover）—— 不设则 B站自动抓正文开头文字做封面');
  }

  for (const [label, why] of [
    ['添加话题', '话题影响分发'],
    ['选择文集', '文集是栏目身份，选错会串线'],
  ]) {
    const hit = await findClickable(page, [label]);
    if (hit) {
      warn('检测到「' + label + '」入口，不替你选（' + why + '）。请在页面里人工选好');
    }
  }
}

const config = {
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'member\\.bilibili\\.com/(platform/upload|york)',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  openEditor,
  pasteBody,
  onAfterBody: afterBody,
};

if ((require.main === module || Boolean(globalThis.__KIT_ARGS__)) && !globalThis.__KIT_NO_AUTORUN) {
  runLongformBrowser(config).catch((e) => {
    console.error('❌ ' + (e && e.message ? e.message : e));
    if (globalThis.__KIT_ARGS__) process.exitCode = 1;
    else process.exit(1);
  });
}

module.exports = {
  config,
  openEditor,
  pasteBody,
  buildMarkerHtml,
  uploadCoverViaPanel,
  afterBody,
};
