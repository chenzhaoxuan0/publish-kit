#!/usr/bin/env node
// platforms/douyin-article.cjs — 抖音长文（文章）通道（playwright | ego 双通道）
//
// 契约红线：
//   · 绝不点「发布」（那是发布入口）—— 停在按钮前，交由人工点击。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 谁可以看 / 发布时间 / 话题 / 配乐 → 绝不替用户猜（检测到仅告警）。

const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config.cjs');
const { runLongformBrowser, abs, slash } = require('../lib/longform-browser.cjs');
const {
  pasteLongformBody,
  findLeafByText,
  setAiDeclarationByText,
  detectBusinessField,
} = require('../lib/longform-images.cjs');
const { findInput, fillTitle } = require('../lib/paste-html.cjs');
const { humanDelay, pickFileWithRetry } = require('../lib/wait.cjs');

const PLATFORM = 'douyin-article';
const UPLOAD_URL = 'https://creator.douyin.com/creator-micro/content/upload';
const ARTICLE_URL =
  'https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new';

const EDITOR_SEL = [
  '.editor-DoqDrA .tiptap.ProseMirror',
  'div.tiptap.ProseMirror',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入文章标题'];
const SUMMARY_PH = ['添加内容摘要', '文章摘要'];
const PUBLISH_TEXTS = ['发布'];
const COVER_LOCAL_TEXTS = ['本地上传', '上传图片', '选择图片', '自定义上传', '上传封面'];

const BODY_MAX = 20000;
const TITLE_MAX = 30;
const SUMMARY_MAX = 30;

async function openEditor({ page, STEP, log }) {
  await page.goto(UPLOAD_URL, { timeout: 60000 });
  const url = await page.url();
  if (/login|passport/i.test(url)) {
    throw new Error(
      '抖音未登录（跳到 ' + url + '）\n' +
        '请在浏览器窗口里手动登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }

  const tab = await findLeafByText(page, ['发布文章']);
  if (tab) {
    log('点「发布文章」tab');
    await page.mouse.click(tab.x, tab.y);
    await humanDelay(1200, 2500, STEP);
    const go = await findLeafByText(page, ['我要发文']);
    if (go) {
      await page.mouse.click(go.x, go.y);
      await humanDelay(1500, 3000, STEP);
    } else {
      log('落地页没找到「我要发文」→ 直接开文章编辑器 URL');
      await page.goto(ARTICLE_URL, { timeout: 60000 });
    }
  } else {
    log('没找到「发布文章」tab → 直接开文章编辑器 URL');
    await page.goto(ARTICLE_URL, { timeout: 60000 });
  }

  const u2 = await page.url();
  if (/login|passport/i.test(u2)) {
    throw new Error(
      '抖音未登录（跳到 ' + u2 + '）\n' +
        '请在浏览器窗口里手动登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }
}

async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP, log, warn }) {
  if (expectChars > BODY_MAX) {
    throw new Error(
      '正文 ' + expectChars + ' 字超抖音文章上限 ' + BODY_MAX + ' 字。\n' +
        '  长文平台不分期 → 不切片、不截断。'
    );
  }
  const title = String(args.title || '').trim();
  if ([...title].length > TITLE_MAX) {
    warn('标题 ' + [...title].length + ' 字超抖音建议上限 ' + TITLE_MAX + ' 字，请在发布前核对');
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

  const trig = await findLeafByText(page, ['点击上传封面图', '上传封面图', '上传封面']);
  if (!trig) return { ok: false, why: '找不到「点击上传封面图」入口' };
  // 抖音封面入口可能直接唤起原生文件选择器（不走弹层）：点击前先挂监听，避免选择器被自动取消
  const chooserP = page.waitForEvent('filechooser', { timeout: 4000 }).catch(() => null);
  await page.mouse.click(trig.x, trig.y);
  let chooser = await chooserP;
  let via = '点击上传封面图 → 原生文件选择器（直连）';
  if (!chooser) {
    await humanDelay(1200, 2500, STEP);
    const locate = async () => findLeafByText(page, COVER_LOCAL_TEXTS);
    try {
      chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
      via = '点击上传封面图 → 弹层 → ' + COVER_LOCAL_TEXTS[0];
    } catch (e) {
      return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
    }
  }
  await chooser.setFiles([slash(file)]);
  await humanDelay(2000, 3500, STEP);
  warn('封面已选图；若页面弹出裁剪框，请在浏览器窗口里人工确认裁剪（脚本不点确定）');
  return { ok: true, via };
}

async function afterBody({ page, args, STEP, log, warn }) {
  const sum = String(args.digest || args.summary || '').trim();
  if (!sum) {
    warn('没给摘要（--digest）—— 保持空白');
  } else if ([...sum].length > SUMMARY_MAX) {
    warn('摘要 ' + [...sum].length + ' 字超上限 ' + SUMMARY_MAX + ' 字 → 不填也不截断，请人工补写');
  } else {
    const hit = await findInput(page, SUMMARY_PH);
    if (!hit) {
      warn('找不到摘要输入框 → 保持空白');
    } else {
      const t = await fillTitle(page, hit.selector, sum);
      if (t.ok) log('摘要已填并回读一致 ✓（' + [...sum].length + '/' + SUMMARY_MAX + '）');
      else warn('摘要回读不一致 → 保持空白，请人工补');
    }
  }

  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn('没给封面（--cover）—— 抖音文章封面必填，请人工上传');
  } else if (!fs.existsSync(cover)) {
    warn('封面文件不存在：' + cover + ' → 抖音封面必填，请人工上传');
  } else {
    const r = await uploadCover(page, cover, { step: STEP, warn });
    if (r.ok) log('封面上传完成（入口：' + r.via + '）');
    else warn('封面上传没成功：' + r.why + ' → 抖音封面必填，请人工上传');
  }

  const talk = await detectBusinessField(page, ['点击添加话题', '添加话题']);
  if (talk.found) warn('检测到「' + talk.text + '」入口 → 不替你选（话题）');
  const who = await detectBusinessField(page, ['谁可以看', '公开', '仅自己可见']);
  if (who.found) warn('检测到「谁可以看 / 发布时间」设置 → 不替你选（分发范围）');
  const music = await detectBusinessField(page, ['点击添加合适作品风格音乐', '添加配乐']);
  if (music.found) warn('检测到「选择配乐」入口 → 不替你选');

  if (cfg.declareAi()) {
    const d = await setAiDeclarationByText(page, { step: STEP, texts: [], log, warn });
    if (d.ok) log('AI 声明：' + d.picked);
    else warn('AI 声明没设上：' + (d.why || '') + ' —— 请人工在页面里勾');
  }
}

const config = {
  platform: PLATFORM,
  url: ARTICLE_URL,
  stalePattern: 'creator\\.douyin\\.com',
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
