#!/usr/bin/env node
// platforms/weibo-article.cjs — 微博长文（头条文章）通道（playwright | ego 双通道）
//
// 契约红线：
//   · 绝不点「下一步」（那是发布入口）—— 停在按钮前，交由人工处理。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 「加入专栏」「设置推荐文章」绝不替用户选（检测到仅告警）。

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
const { findInput, fillTitle } = require('../lib/paste-html.cjs');
const { humanDelay, pickFileWithRetry } = require('../lib/wait.cjs');

const PLATFORM = 'weibo-article';
const EDITOR_URL = 'https://card.weibo.com/article/v5/editor#/draft';

const EDITOR_SEL = [
  'div.WB_editor_iframe_new',
  'div.wb_container_v5',
  'div.tiptap.ProseMirror',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入标题'];
const LEAD_PH = ['导语'];
const PUBLISH_TEXTS = ['下一步'];
const COVER_LOCAL_TEXTS = ['本地上传', '上传图片', '选择图片', '自定义上传', '从本地上传'];

const BODY_MAX = 90000;
const LEAD_MAX = 44;

async function openEditor({ page }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/passport\.weibo|signin|login/i.test(url)) {
    throw new Error(
      '微博未登录（跳到 ' + url + '）\n' +
        '请在浏览器窗口里手动扫码登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }
}

async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP, log, warn }) {
  if (expectChars > BODY_MAX) {
    throw new Error(
      '正文 ' + expectChars + ' 字超微博头条文章上限 ' + BODY_MAX + ' 字。\n' +
        '  长文平台不分期 → 不切片、不截断。'
    );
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
  if (!file || !fs.existsSync(file)) return { ok: false, why: '封面文件不存在：' + file };

  const trig = await findSmallestByText(page, ['设置封面', '设置文章封面']);
  if (!trig) return { ok: false, why: '找不到「设置封面」入口' };
  await page.mouse.click(trig.x, trig.y);
  await humanDelay(1200, 2500, STEP);

  const locate = async () => findLeafByText(page, COVER_LOCAL_TEXTS);
  const firstHit = await locate();
  if (!firstHit) {
    return { ok: false, why: '封面弹层里找不到上传入口（候选：' + COVER_LOCAL_TEXTS.join(' / ') + '）' };
  }
  let chooser = null;
  try {
    chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
  } catch (e) {
    return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
  }
  await chooser.setFiles([slash(file)]);
  await humanDelay(2000, 3500, STEP);
  return { ok: true, via: '设置封面 → ' + COVER_LOCAL_TEXTS[0] };
}

async function afterBody({ page, args, STEP, log, warn }) {
  const lead = String(args.digest || args.lead || '').trim();
  if (!lead) {
    warn('没给导语（--digest）—— 微博导语是选填，保持空白');
  } else if ([...lead].length > LEAD_MAX) {
    warn('导语 ' + [...lead].length + ' 字超上限 ' + LEAD_MAX + ' 字 → 不填也不截断，请人工填写');
  } else {
    const hit = await findInput(page, LEAD_PH);
    if (!hit) {
      warn('找不到导语输入框 → 保持空白');
    } else {
      const t = await fillTitle(page, hit.selector, lead);
      if (t.ok) log('导语已填并回读一致 ✓（' + [...lead].length + '/' + LEAD_MAX + '）');
      else warn('导语回读不一致 → 保持空白，请人工补');
    }
  }

  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn('没给封面（--cover）—— 微博头条文章需要封面，请在页面里人工上传');
  } else if (!fs.existsSync(cover)) {
    warn('封面文件不存在：' + cover + ' → 请人工上传');
  } else {
    const r = await uploadCover(page, cover, { step: STEP });
    if (r.ok) log('封面上传完成（入口：' + r.via + '）');
    else warn('封面上传没成功：' + r.why + ' → 请人工上传');
  }

  for (const names of [['加入专栏', '专栏'], ['设置推荐文章', '推荐文章']]) {
    const f = await detectBusinessField(page, names);
    if (f.found) {
      warn('检测到「' + f.text + '」入口，不替你选（业务字段）→ 请在页面里人工处理');
    }
  }

  if (cfg.declareAi()) {
    const d = await setAiDeclarationByText(page, { step: STEP, texts: [], log, warn });
    if (d.ok) log('AI 声明：' + d.picked);
    else warn('AI 声明没设上：' + (d.why || '') + ' —— 请人工在页面里勾');
  }
}

const config = {
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'card\\.weibo\\.com',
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
