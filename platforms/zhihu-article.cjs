#!/usr/bin/env node
// platforms/zhihu-article.cjs — 知乎专栏文章通道（playwright | ego 双通道）
//
// 契约红线：
//   · 绝不点「发布」—— 停在按钮前，交由人工点击。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 绝不替用户猜业务字段（专栏 / 领域）→ 检测到仅告警跳过。

const fs = require('fs');
const path = require('path');
const cfg = require('../lib/config.cjs');
const { runLongformBrowser, findEditor, findClickable, abs, slash } = require('../lib/longform-browser.cjs');
const { pasteHtml } = require('../lib/paste-html.cjs');
const { inlineLocalImages } = require('../lib/longform-images.cjs');
const { humanDelay, pickFileWithRetry } = require('../lib/wait.cjs');

const PLATFORM = 'zhihu-article';

const EDITOR_SEL = [
  '.public-DraftEditor-content',
  '.editor-holder [contenteditable="true"]',
  '.ztext-editor [contenteditable="true"]',
  '.WriteIndex-editor [contenteditable="true"]',
  '[contenteditable="true"]',
];

const TITLE_PH = ['标题', '请输入标题', '输入标题'];
const PUBLISH_TEXTS = ['发布', '发布文章', '确认发布'];

/** 自定义正文填充：默认先试 execCommand，再退回 clipboard；图进不去退化成只贴文字 */
async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, log, warn }) {
  const bodyFile = abs(String(args.bodyFile || ''));
  const bodyDir = path.dirname(bodyFile);
  const baseDirs = [bodyDir, path.dirname(bodyDir)];
  const inlined = inlineLocalImages(html, baseDirs);

  for (const im of inlined.images) {
    if (im.ok) log('正文图内联成 data URI：' + im.src + '（' + Math.round(im.bytes / 1024) + ' KB）');
    else warn('正文图找不到本地文件：' + im.src + '（' + im.why + '）→ 图可能挂');
  }

  const DEFAULT_STRATEGIES = ['execCommand', 'clipboard'];
  const paste = async (h) => {
    const tried = [];
    let lastState = null;
    for (const strat of DEFAULT_STRATEGIES) {
      const res = await pasteHtml(page, editorSel, h, {
        expectChars,
        expectImgs: 0,
        strategies: [strat],
        log,
        warn,
      });
      if (res.ok) return res;
      if (res.tried && res.tried.length) tried.push(...res.tried);
      if (res.state) lastState = res.state;
    }
    return { ok: false, state: lastState, tried };
  };

  const r = await paste(inlined.html);
  if (!r.ok) {
    throw new Error(
      '正文没粘进去（知乎编辑器不收这个 HTML）：\n' +
        (r.tried || []).map((x) => '  · ' + x).join('\n')
    );
  }
  const st = r.state;
  if (!expectImgs || (st.imgs >= expectImgs && st.imgsLoaded >= expectImgs)) {
    log('正文已粘入：' + st.chars + ' 字，图 ' + st.imgs + ' 张（已加载 ' + st.imgsLoaded + '）');
    return { ok: true, state: st };
  }

  warn(
    '知乎编辑器没收下正文图（图节点 ' + st.imgs + ' / 期望 ' + expectImgs + '，已加载 ' +
      st.imgsLoaded + '）→ 退回只贴文字；请人工补图'
  );
  const noImg = inlined.html.replace(/<img\b[^>]*>/gi, '');
  const r2 = await paste(noImg);
  if (!r2.ok) {
    throw new Error('退回纯文字粘贴失败：\n' + (r2.tried || []).map((x) => '  · ' + x).join('\n'));
  }
  return { ok: true, state: r2.state };
}

/** 进编辑器：直达专栏编辑器；不行就创作中心点「写文章」 */
async function openEditor({ page, STEP, log }) {
  await page.goto('https://zhuanlan.zhihu.com/write', { timeout: 60000 });
  const url1 = await page.url();
  if (/signin|login/i.test(url1)) {
    throw new Error(
      '知乎未登录（跳到 ' + url1 + '）\n' +
        '请在浏览器窗口里手动扫码登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
    );
  }
  try {
    await findEditor(page, EDITOR_SEL, { timeout: 8000, step: STEP });
    return;
  } catch (_) {
    /* 直达没找到编辑器 → 换创作中心 */
  }
  log('直达专栏编辑器没找到编辑器 → 改走创作中心「写文章」');
  await page.goto('https://www.zhihu.com/creator', { timeout: 60000 });
  const pos = await findClickable(page, ['写文章', '文章', '创作中心']);
  if (!pos) {
    throw new Error('创作中心里找不到「写文章」入口（页面可能改版）');
  }
  await page.mouse.click(pos.x, pos.y);
}

/** 在右侧「发布设置」面板里找封面上传入口 */
async function findCoverEntry(page) {
  return page.evaluate(() => {
    const PRIO = { '添加文章封面': 0, '更换': 1, '添加封面': 2 };
    const cands = [];
    for (const el of document.querySelectorAll('div, span, button, label')) {
      const t = (el.textContent || '').trim();
      if (!(t in PRIO)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 8 || r.height < 8) continue;
      cands.push({ el, prio: PRIO[t], w: r.width * r.height });
    }
    if (!cands.length) return null;
    cands.sort((a, b) => (a.prio - b.prio) || (a.w - b.w));
    const hit = cands[0];
    try { hit.el.scrollIntoView({ block: 'center' }); } catch (_) { /* ignore */ }
    const r = hit.el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (hit.el.textContent || '').trim() };
  });
}

/** 封面：走右侧「发布设置 → 添加文章封面」filechooser */
async function uploadCoverViaPanel(page, file, o = {}) {
  const STEP = o.step || 'cover';
  const locate = async () => {
    const p = await findCoverEntry(page);
    return p ? { x: p.x, y: p.y } : null;
  };
  const first = await locate();
  if (!first) {
    const set = await page
      .evaluate(() => {
        for (const el of document.querySelectorAll('div, span, button')) {
          if ((el.textContent || '').trim() !== '发布设置') continue;
          const r = el.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        return null;
      })
      .catch(() => null);
    if (set) {
      await page.mouse.click(set.x, set.y);
      await humanDelay(900, 1600, STEP);
    }
  }
  const entry = await locate();
  if (!entry) return { ok: false, why: '发布设置里找不到「添加文章封面 / 更换」入口' };

  let chooser = null;
  try {
    chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 15000, step: STEP });
  } catch (e) {
    return { ok: false, why: '唤不起文件选择器：' + (e && e.message ? e.message : e) };
  }
  await chooser.setFiles([slash(file)]);
  await humanDelay(2500, 4000, STEP);
  return { ok: true, via: '发布设置 → 添加文章封面' };
}

/** 创作声明：选「包含 AI 辅助创作 作者对内容负责」 */
async function setAiDeclaration(page, o = {}) {
  const STEP = o.step || 'declare';
  const cur = await page
    .evaluate(() => {
      for (const el of document.querySelectorAll('div, span')) {
        if ((el.textContent || '').trim() !== '无声明') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }
      return null;
    })
    .catch(() => null);
  if (!cur) return { ok: true, picked: '(已经是 AI 声明 / 没找到「无声明」下拉)', skipped: true };
  await page.mouse.click(cur.x, cur.y);
  await humanDelay(900, 1600, STEP);
  const opts = await page
    .evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('[role=option]')) {
        const t = (el.textContent || '').trim();
        if (!t) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 10 || r.height < 10) continue;
        out.push({ t, x: r.x + r.width / 2, y: r.y + r.height / 2 });
      }
      return out;
    })
    .catch(() => []);
  const ai = opts.find((o2) => /AI/.test(o2.t));
  if (!ai) {
    await page.keyboard.press('Escape').catch(() => {});
    return { ok: false, why: '下拉里没有 AI 选项（候选：' + opts.map((o2) => o2.t).join(' / ') + '）' };
  }
  await page.mouse.click(ai.x, ai.y);
  await humanDelay(900, 1600, STEP);
  return { ok: true, picked: ai.t };
}

async function afterBody({ page, args, STEP, log, warn }) {
  const col = await findClickable(page, ['专栏', '所属专栏', '选择专栏']);
  if (col) {
    warn('检测到「专栏」选择入口，不替你选（业务字段，猜错会发错地方）→ 请在浏览器窗口里人工选好');
  } else {
    warn('没找到「专栏」选择入口 —— 若发布时必填，请在页面里人工补');
  }

  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn('没给封面（--cover）—— 知乎专栏文章封面可不传，按空处理');
  } else if (!fs.existsSync(cover)) {
    warn('封面文件不存在：' + cover + ' —— 可人工补');
  } else {
    const r = await uploadCoverViaPanel(page, cover, { step: STEP });
    if (r.ok) log('封面上传完成（入口：' + r.via + '）');
    else warn('封面上传没成功：' + r.why + ' —— 可人工补');
  }

  if (cfg.declareAi()) {
    const d = await setAiDeclaration(page, { step: STEP });
    if (d.ok) log('创作声明：' + d.picked);
    else warn('创作声明没设上：' + d.why + ' —— AI 声明要人工补');
  }
}

const config = {
  platform: PLATFORM,
  url: 'https://zhuanlan.zhihu.com/write',
  stalePattern: 'zhuanlan\\.zhihu\\.com|zhihu\\.com/creator',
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
  findCoverEntry,
  uploadCoverViaPanel,
  setAiDeclaration,
  afterBody,
};
