#!/usr/bin/env node
// platforms/toutiao-article.cjs — 今日头条长文（头条号图文）通道（playwright | ego 双通道）
//
// 契约红线：
//   · 绝不点「预览并发布」（那是发布入口）—— 停在按钮前，交由人工点击。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 合集 / 头条首发 / 投放广告 / 发布得更多收益 → 绝不替用户猜或改默认设置。

const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config.cjs');
const { runLongformBrowser, abs, slash } = require('../lib/longform-browser.cjs');
const {
  pasteLongformBody,
  findLeafByText,
  findSmallestByText,
  setAiDeclarationByText,
  detectBusinessField,
} = require('../lib/longform-images.cjs');
const { humanDelay, pickFileWithRetry } = require('../lib/wait.cjs');

const PLATFORM = 'toutiao-article';
const EDITOR_URL = 'https://mp.toutiao.com/profile_v4/graphic/publish';

const EDITOR_SEL = [
  '.syl-editor .ProseMirror',
  '.syl-editor div[contenteditable="true"]',
  'div.ProseMirror',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入文章标题'];
const PUBLISH_TEXTS = ['预览并发布'];
const COVER_SINGLE = ['单图'];
const COVER_LOCAL_TEXTS = ['上传图片', '点击上传', '本地上传', '选择图片'];
const TITLE_MAX = 30;

async function openEditor({ page }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/login|signin|passport/i.test(url)) {
    throw new Error(
      '头条号未登录（跳到 ' + url + '）\n' +
        '请在浏览器窗口里手动登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }
}

async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP, log, warn }) {
  const title = String(args.title || '').trim();
  if ([...title].length > TITLE_MAX) {
    warn('标题 ' + [...title].length + ' 字超头条建议上限 ' + TITLE_MAX + ' 字，请在发布前核对');
  }
  const bodyFile = abs(String(args.bodyFile || ''));
  const bodyDir = path.dirname(bodyFile);
  const baseDirs = [bodyDir, path.dirname(bodyDir)];
  const r = await pasteLongformBody(page, {
    editorSel,
    html,
    baseDirs,
    expectChars,
    expectImgs,
    step: STEP,
    log,
    warn,
  });
  return { ok: true, state: r.state };
}

async function uploadCover(page, file, o = {}) {
  const STEP = o.step || 'cover';
  const warn = typeof o.warn === 'function' ? o.warn : (m) => console.warn('[' + STEP + '] ⚠ ' + m);
  if (!file || !fs.existsSync(file)) return { ok: false, why: '封面文件不存在：' + file };

  const single = await findSmallestByText(page, COVER_SINGLE);
  if (!single) return { ok: false, why: '找不到封面类型「单图」' };
  await page.mouse.click(single.x, single.y);
  await humanDelay(1000, 2200, STEP);

  const locate = async () => findLeafByText(page, COVER_LOCAL_TEXTS);
  let chooser = null;
  try {
    chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
  } catch (e) {
    return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
  }
  await chooser.setFiles([slash(file)]);
  await humanDelay(2000, 3500, STEP);
  warn('封面已选图；若页面弹出裁剪框，请在浏览器窗口里人工确认裁剪（脚本不点确定）');
  return { ok: true, via: '单图 → ' + COVER_LOCAL_TEXTS[0] };
}

async function afterBody({ page, args, STEP, log, warn }) {
  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn('没给封面（--cover）—— 保持平台默认的封面设置');
  } else if (!fs.existsSync(cover)) {
    warn('封面文件不存在：' + cover + ' → 请人工上传');
  } else {
    const r = await uploadCover(page, cover, { step: STEP, warn });
    if (r.ok) log('封面上传完成（入口：' + r.via + '）');
    else warn('封面上传没成功：' + r.why + ' → 请人工上传');
  }

  if (cfg.declareAi()) {
    const d = await setAiDeclarationByText(page, { step: STEP, texts: ['引用AI'], log, warn });
    if (d.ok) log('作品声明已勾「' + d.picked + '」');
    else warn('作品声明没设上：' + (d.why || '') + ' —— 请人工在页面里勾「引用AI」');
  }

  const coll = await detectBusinessField(page, ['添加至合集', '合集']);
  if (coll.found) warn('检测到「' + coll.text + '」入口 → 不替你选（业务字段）');
  const first = await detectBusinessField(page, ['头条首发']);
  if (first.found) warn('检测到「头条首发」声明 → 保持平台默认，请人工确认');
  const extra = await detectBusinessField(page, ['发布得更多收益']);
  if (extra.found) warn('检测到「发布得更多收益」选项 → 保持平台默认，请人工确认');
}

const config = {
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'mp\\.toutiao\\.com',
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

module.exports = { config, openEditor, pasteBody, uploadCover, afterBody };
