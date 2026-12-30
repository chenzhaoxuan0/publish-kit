// platforms/toutiao-article.mjs — 今日头条长文（头条号图文）通道（ego lite 填单）
//
// ── 平台形态（2026-12-08 真机实测，已登录态）─────────────────────────────
//   入口   https://mp.toutiao.com/profile_v4/graphic/publish（主页 → 创作 → 图文）
//   标题   textarea，placeholder「请输入文章标题（2～30个字）」
//          ⚠ **没有 maxlength 属性**，靠 JS 计数（「还需输入 2 个字」）→ 上限 30
//   正文   div.ProseMirror（父 .syl-editor），占位符是 span.syl-placeholder.ProseMirror-widget
//   计数   footer-tip「共 0 字」
//   封面   byte-radio-group 三选一：value=2 单图 / value=3 三图 / value=1 无封面
//          「展示封面」区块，JPEG、PNG，建议 1080×608
//   作品声明 一组 checkbox（父 .byte-checkbox.checkbot-item）：
//          取材网络 / 引用站内 / 个人观点，仅供参考 / **引用AI** / 虚构演绎，故事经历 /
//          投资观点，仅供参考 / 健康医疗分享，仅供参考
//          → 头条的 AI 声明文案是「**引用AI**」（不是「内容由 AI 生成」）
//   声明首发 checkbox「头条首发」
//   同时发布微头条 checkbox「发布得更多收益」（**默认已勾选** → 会多发一条微头条）
//   合集   「添加至合集」（业务字段，不猜）
//   投放广告 radio「投放广告赚收益」/「不投放广告」
//   按钮   「预览」「定时发布」「**预览并发布**」（byte-btn-primary）→ 预览并发布才是发布入口
//   限流   文章 **5 篇/天**（超额仅粉丝可见）· 微头条 10 条 · 全品类 ≤50 条/天 ·
//          新手期（非转正）每天仅 1 条
//
// ── 为什么只有浏览器通道（没有 API）─────────────────────────────────────
//   头条号两条官方路径：① 网页端手动发文；②「内容源同步」把别处文章自动同步过来 ——
//   但②**只对新闻媒体、国家机构类账号开放**，普通创作者申请不到。
//   第三方「今日头条 API」服务（okdataapi / EveryInfra / JustOneAPI 等）**全是只读**
//   （文章详情、视频详情、评论、热榜、账号资料），**没有发布接口**；官方也不建议逆向。
//   → 只能走 ego lite 浏览器通道。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「预览并发布」（那是发布入口）—— 停在按钮前，把浏览器交还给用户。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 合集 / 头条首发 / 投放广告 → **绝不替用户猜**。
//   · 「发布得更多收益」是**平台默认勾选**，脚本**不去改它**（改默认 = 替用户决定分发），
//     但会显式提醒：这一勾会同时发一条微头条。
//
// 用法（走 ego-run.ps1 注入参数）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/toutiao-article.mjs \
//         -ScriptArgs '{"source":"tutorial-action","contentKey":"…","bodyFile":"…","title":"…","cover":"…"}'

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser } from '../lib/longform-browser.mjs';
import { pasteLongformBody, findLeafByText, findSmallestByText, setAiDeclarationByText, detectBusinessField } from '../lib/longform-images.mjs';
import { log, warn, humanDelay, abs, pickFileWithRetry, slash } from '../lib/runtime.mjs';
import { clickVerified } from '../lib/click.mjs';
import { classifyScheduleSpec, fillToutiaoSchedule, SCHEDULE_MODE } from '../lib/toutiao-schedule.mjs';
import {
  setToutiaoLocation,
  clearToutiaoLocation,
  verifyToutiaoSchedule,
  deleteToutiaoDraftsByPrefix,
  setToutiaoDeclarations,
} from '../lib/form-controls.mjs';
import * as cfg from '../lib/config.mjs';

const PLATFORM = 'toutiao-article';

const EDITOR_URL = 'https://mp.toutiao.com/profile_v4/graphic/publish';

const EDITOR_SEL = [
  '.syl-editor .ProseMirror',
  '.syl-editor div[contenteditable="true"]',
  'div.ProseMirror',
  '[contenteditable="true"]',
];

const TITLE_PH = ['请输入文章标题'];

/** 发布入口文案（**只找，不点**） */
const PUBLISH_TEXTS = ['预览并发布'];

/** 封面：单图 / 三图 / 无封面（byte-radio-group） */
const COVER_SINGLE = ['单图'];
const COVER_LOCAL_TEXTS = ['上传图片', '点击上传', '本地上传', '选择图片'];

/** 标题上限（实测：没有 maxlength，靠 JS 计数「2～30个字」） */
const TITLE_MAX = 30;

/** 进编辑器：直达头条号图文发布页 */
async function openEditor({ page, STEP }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/login|signin|passport/i.test(url)) {
    throw new Error(
      '头条号未登录（跳到 ' + url + '）\n' +
        '请在 ego lite 窗口里手动登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }
}

/** 正文填充 */
async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP }) {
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
  });
  return { ok: true, state: r.state };
}

/** D1（R15 探针 2026-12-25 实锤，loop-r15 §1）：封面素材抽屉（.mp-ic-img-drawer）默认开
 *  「正文图片」tab，「本地上传」按钮（.upload-btn）与 2 个 input[type=file]
 *  （.btn-upload-handle / .upload-handler-drag）**懒挂载**在「上传图片」tab 激活之后。
 *  三步：① 等抽屉开（实测 <1s）→ ② DOM click 切「上传图片」tab（探针：坐标 mouse.click 点
 *  tab 标题中心**不切换**（D1b），DOM el.click() 一次成功（D1c）—— 必须 DOM click + 点后
 *  复核 active 类，复核不过再退坐标点 tab item）→ ③ 等 .upload-btn / input[type=file] 挂载。
 *  任何一步不成 → 如实返回 ok:false，由调用方走旧链路兜底（旧版页面点槽位直弹 chooser）。 */
async function openCoverUploadTab(page, step) {
  // 1) 等抽屉开（上限 5s）
  let drawerOpen = false;
  for (let t0 = Date.now(); Date.now() - t0 < 5000; ) {
    drawerOpen = await page
      .evaluate(() => {
        const d = document.querySelector('.mp-ic-img-drawer') || document.querySelector('[class*="mp-ic-img-drawer"]');
        return Boolean(d && d.getBoundingClientRect().width > 300);
      })
      .catch(() => false);
    if (drawerOpen) break;
    await humanDelay(250, 400, step);
  }
  if (!drawerOpen) return { ok: false, why: 'cover_drawer_not_opened（点槽位后素材抽屉未出现）' };
  // 2) DOM click 切「上传图片」tab（已在 active 则跳过）
  // ⚠ page.evaluate 函数必须自包含（ego lite new Function 重建，拿不到闭包）——activeOf 判据三处内联
  const tab0 = await page
    .evaluate(() => {
      const titles = [...document.querySelectorAll('.byte-tabs-header-title')];
      const want = titles.find((t) => (t.textContent || '').trim() === '上传图片');
      if (!want) return { found: false };
      const item = want.closest('.byte-tabs-header-tab') || want.parentElement || want;
      const cls = String(want.className || '') + ' ' + String((item && item.className) || '');
      const r = item.getBoundingClientRect();
      return { found: true, active: /(^|\s)active(\s|$)/.test(cls), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })
    .catch(() => ({ found: false }));
  if (!tab0.found) return { ok: false, why: 'upload_tab_not_found（抽屉里没有「上传图片」tab）' };
  let via = 'already-active';
  if (!tab0.active) {
    await page
      .evaluate(() => {
        const titles = [...document.querySelectorAll('.byte-tabs-header-title')];
        const want = titles.find((t) => (t.textContent || '').trim() === '上传图片');
        if (want) want.click(); // DOM click（byte-ui 事件代理接冒泡；坐标点 tab 标题实测不切换）
      })
      .catch(() => {});
    await humanDelay(500, 800, step);
    const nowActive = await page
      .evaluate(() => {
        const titles = [...document.querySelectorAll('.byte-tabs-header-title')];
        const want = titles.find((t) => (t.textContent || '').trim() === '上传图片');
        if (!want) return { found: false };
        const item = want.closest('.byte-tabs-header-tab') || want.parentElement || want;
        const cls = String(want.className || '') + ' ' + String((item && item.className) || '');
        return { found: true, active: /(^|\s)active(\s|$)/.test(cls) };
      })
      .catch(() => ({ found: false }));
    if (!nowActive.found || !nowActive.active) {
      // 复核不过 → 退坐标点 tab item（DOM click 是主路径，坐标兜底；新点击一律走 clickVerified 带遮挡校验）
      const tabClicked = await clickVerified(page, {
        locate: async () => {
          const fresh = await page
            .evaluate(() => {
              const titles = [...document.querySelectorAll('.byte-tabs-header-title')];
              const want = titles.find((t) => (t.textContent || '').trim() === '上传图片');
              if (!want) return null;
              const item = want.closest('.byte-tabs-header-tab') || want.parentElement || want;
              item.scrollIntoView({ block: 'center' });
              const r = item.getBoundingClientRect();
              return { x: r.x, y: r.y, w: r.width, h: r.height };
            })
            .catch(() => null);
          return fresh;
        },
        want: { cls: 'byte-tabs-header-tab' },
        center: false,
        settleMs: 300,
        label: '切换封面抽屉「上传图片」tab（坐标兜底）',
        log: (_tag, msg) => log(step, msg),
      });
      if (!tabClicked.ok) warn(step, `「上传图片」tab 坐标兜底点击未生效（${tabClicked.why || ''}）`);
      await humanDelay(500, 800, step);
    }
    via = 'dom-click';
  }
  // 3) 等本地上传 UI 挂载（实测 <2s；上限 6s）
  for (let t0 = Date.now(); Date.now() - t0 < 6000; ) {
    const ui = await page
      .evaluate(() => {
        const btn = [...document.querySelectorAll('.upload-btn, button')].find(
          (b) => (b.textContent || '').trim() === '本地上传' && b.getBoundingClientRect().width > 30
        );
        const inp =
          document.querySelector('.btn-upload-handle input[type="file"]') ||
          document.querySelector('.upload-handler-drag input[type="file"]') ||
          document.querySelector('input[type="file"]');
        return Boolean(btn) || Boolean(inp);
      })
      .catch(() => false);
    if (ui) return { ok: true, via };
    await humanDelay(250, 400, step);
  }
  return { ok: false, why: 'upload_ui_not_mounted（切「上传图片」tab 后本地上传 UI 未挂载）' };
}

/** 封面：选「单图」→ 上传（头条封面是 radio 三选一；兼容「+」图标框与弹窗「本地上传」） */
async function uploadCover(page, file, o = {}) {
  const STEP = o.step || 'cover';
  if (!file || !fs.existsSync(file)) return { ok: false, why: '封面文件不存在：' + file };

  const single = await findSmallestByText(page, COVER_SINGLE);
  if (!single) return { ok: false, why: '找不到封面类型「单图」' };
  await humanDelay(250, 450, STEP);
  const singleFresh = (await findSmallestByText(page, COVER_SINGLE)) || single;
  await page.mouse.click(singleFresh.x, singleFresh.y, { label: '选择单图封面' });
  await humanDelay(1000, 1800, STEP);

  // 找单图封面框（头条单图槽常为无文字的「+」上传框，点击后可能直接弹 chooser 或弹「本地上传」抽屉）
  const findCoverSlot = async () =>
    (await findLeafByText(page, COVER_LOCAL_TEXTS)) ||
    (await findSmallestByText(page, COVER_LOCAL_TEXTS)) ||
    (await page
      .evaluate(() => {
        const sels = [
          '.article-cover-add',
          '.article-cover-images [class*="add"]',
          '.article-cover-images [class*="upload"]',
          '[class*="article-cover"] [class*="add"]',
          '[class*="article-cover"] [class*="upload"]',
          '[class*="cover-wrapper"] [class*="add"]',
          '[class*="cover-item"]',
        ];
        for (const sel of sels) {
          const el = [...document.querySelectorAll(sel)].find((x) => {
            const r = x.getBoundingClientRect();
            return r.width >= 40 && r.height >= 40 && r.width <= 400;
          });
          if (el) {
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: sel };
          }
        }
        // 兜底：从「展示封面」标签附近找空上传框，或当正文含插图时头条会自动预填首图并显示「编辑 | 替换」→ 直接点「替换」！
        const lab = [...document.querySelectorAll('div, span, label')].find(
          (e) => /展示封面/.test((e.textContent || '').trim()) && (e.textContent || '').trim().length <= 8 && e.getBoundingClientRect().width > 10
        );
        const host = lab?.closest('[class*="form-item"], [class*="setting"], [class*="cover"]')?.parentElement || lab?.parentElement?.parentElement;
        if (host) {
          const replaceBtn = [...host.querySelectorAll('span, a, button, div')].find((e) => {
            const t = (e.textContent || '').trim();
            const r = e.getBoundingClientRect();
            return (t === '替换' || t === '更换封面' || t === '替换封面') && e.children.length <= 1 && r.width >= 16 && r.height >= 12;
          });
          if (replaceBtn) {
            replaceBtn.scrollIntoView({ block: 'center', inline: 'center' });
            const r = replaceBtn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: '展示封面-替换' };
          }
          const box = [...host.querySelectorAll('div, button')].find((e) => {
            const r = e.getBoundingClientRect();
            const hasSvg = Boolean(e.querySelector('svg, [class*="icon"], [class*="plus"]'));
            return r.width >= 60 && r.height >= 45 && r.width <= 320 && r.height <= 240 && (hasSvg || (e.textContent || '').trim() === '+');
          });
          if (box) {
            box.scrollIntoView({ block: 'center', inline: 'center' });
            const r = box.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: '展示封面-加号框' };
          }
        }
        return null;
      })
      .catch(() => null));

  const slot = await findCoverSlot();
  if (!slot) {
    return { ok: false, why: '选「单图」后未找到封面上传框' };
  }
  await humanDelay(250, 450, STEP);
  const directP = page.waitForFileChooser({ timeout: 3500 }).catch(() => null);
  await page.mouse.click(slot.x, slot.y, { label: '打开头条封面上传' });
  let chooser = await directP;
  let via = '单图 → ' + (slot.text || '直连');
  if (!chooser) {
    await humanDelay(900, 1500, STEP);
    // ⚠ D1（R15 探针 2026-12-25 实测）：封面素材抽屉默认开「正文图片」tab —— 「本地上传」
    //   按钮与 file input 懒挂载在「上传图片」tab 激活之后 → 先切 tab 再走下面的既有链路
    //   （旧版页面点槽位直弹 chooser，不会进这里）。历史坑（2026-12-18）：把「上传图片」排进
    //   文案首位会点到已激活的顶部 tab —— 文案匹配仍只认「本地上传」。
    const tab = await openCoverUploadTab(page, STEP);
    if (tab.ok) {
      log(STEP, `封面抽屉已切「上传图片」tab（${tab.via}，本地上传 UI 已挂载）`);
    } else {
      warn(STEP, `封面抽屉切「上传图片」tab 没成（${tab.why}）→ 按旧链路兜底重试`);
    }
    const modalLocate = async () =>
      (await page
        .evaluate(() => {
          const btn =
            [...document.querySelectorAll('button.upload-btn, .upload-btn, button')].find((b) => {
              const t = (b.textContent || '').trim();
              const r = b.getBoundingClientRect();
              return (t === '本地上传' || t === '上传本地图片') && r.width > 30 && r.height > 15;
            }) || null;
          if (!btn) return null;
          btn.scrollIntoView({ block: 'center', inline: 'center' });
          const r = btn.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: '本地上传' };
        })
        .catch(() => null)) ||
      (await findSmallestByText(page, ['本地上传', '上传本地图片', '从本地选择']));
    try {
      chooser = await pickFileWithRetry(page, modalLocate, { attempts: 2, timeout: 8000, step: STEP });
      via = '单图 → 抽屉本地上传';
    } catch {
      chooser = null;
    }
  }
  if (chooser) {
    await chooser.setFiles([slash(file)]);
  } else {
    // 兜底：精准定位抽屉按钮内的唯一 file input（避免多 input strict-mode 报错）
    const exactSel = await page
      .evaluate(() => {
        if (document.querySelector('.btn-upload-handle input[type="file"]')) return '.btn-upload-handle input[type="file"]';
        if (document.querySelector('.upload-handler-drag input[type="file"]')) return '.upload-handler-drag input[type="file"]';
        const all = [...document.querySelectorAll('input[type="file"]')];
        if (!all.length) return '';
        all[0].setAttribute('data-op-cover-input', '1');
        return 'input[data-op-cover-input="1"]';
      })
      .catch(() => '');
    if (!exactSel) return { ok: false, why: '唤不起文件选择器且无图片 file input' };
    await page.setInputFiles(exactSel, [slash(file)]);
    via = '单图 → ' + exactSel;
  }
  await humanDelay(2000, 3200, STEP);
  // 若弹出封面裁剪/确定弹窗（含「确定/完成」按钮，可能需等裁剪图加载），自动点确定并等抽屉关闭
  for (let i = 0; i < 6; i++) {
    const cropOk = await page
      .evaluate(() => {
        const mods = [...document.querySelectorAll('[class*="modal"], [class*="dialog"], [class*="drawer"], .byte-modal, .arco-modal, [role="dialog"]')].filter(
          (m) => m.getBoundingClientRect().width > 220 && m.getBoundingClientRect().height > 140 && /确定|裁剪|封面|本地上传/.test(m.textContent || '')
        );
        for (const m of mods.reverse()) {
          const b = [...m.querySelectorAll('button')].find(
            (x) => /^(确定|确认|完成)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 20
          );
          if (b) {
            b.scrollIntoView({ block: 'center', inline: 'center' });
            const r = b.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          }
        }
        return null;
      })
      .catch(() => null);
    if (cropOk) {
      await page.mouse.click(cropOk.x, cropOk.y, { label: '确认头条封面裁剪' });
      await humanDelay(1200, 2000, STEP);
      break;
    }
    await humanDelay(600, 900, STEP);
  }
  return { ok: true, via };
}

/** 读「展示封面」radio 三选一状态（单图/三图/无封面）。
 *  D5（R15 探针 2026-12-25 实锤，loop-r15 §4）：真实选中信号 = `DIV.byte-radio-inner` 的
 *  **checked 类**（随视觉选中精确翻转）；`input[type=radio].checked` 是 React 受控失同步的
 *  不可靠信号 —— 初始根本不挂载、多次翻转后 3 枚 input 的 checked 反而全 true。
 *  → 主判据：文案叶子 → 所在 label.byte-radio / .byte-radio 内 `.byte-radio-inner.checked` 类；
 *    input.checked 降级为次要兼容信号（仅当类信号完全缺席时用，带 via:'input' 留证）。 */
async function readCoverModeRadio(page, label) {
  return page
    .evaluate((want) => {
      const visible = (el) => el && el.offsetParent !== null;
      const hasToken = (el, tok) => new RegExp('(^|\\s)' + tok + '(\\s|$)').test(String((el && el.className) || ''));
      const leaf = [...document.querySelectorAll('*')].find(
        (el) => el.childElementCount === 0 && (el.textContent || '').trim() === want && visible(el)
      );
      if (!leaf) return { found: false };
      // 主判据：从叶子向上（≤6 层，不跨 byte-radio-group 行）找它所在的 byte-radio，
      // 读其中 .byte-radio-inner 的 checked 类；顺带认「inner 是前兄弟」的扁平结构。
      for (let n = leaf, d = 0; n && d < 6 && n !== document.body; d++, n = n.parentElement) {
        if (hasToken(n, 'byte-radio')) {
          const inner = n.querySelector('.byte-radio-inner');
          if (inner) return { found: true, checked: hasToken(inner, 'checked') };
        }
        const sib = n.previousElementSibling;
        if (sib && /byte-radio-inner/.test(String(sib.className || ''))) {
          return { found: true, checked: hasToken(sib, 'checked') };
        }
      }
      // 兼容兜底：旧结构 input[type=radio]（失同步风险，只在类信号完全缺席时用）
      let row = leaf.parentElement;
      for (let d = 0; d < 8 && row && row !== document.body; d++) {
        const radios = [...row.querySelectorAll('input[type="radio"]')];
        if (radios.length) {
          if (radios.length === 1) return { found: true, checked: Boolean(radios[0].checked), via: 'input' };
          // 多枚：按与叶子的 Y 距离挑最近的
          const lr = leaf.getBoundingClientRect();
          const withRect = radios.map((r) => ({ r, rect: r.getBoundingClientRect() }));
          withRect.sort(
            (a, b) =>
              Math.abs(a.rect.y - lr.y) - Math.abs(b.rect.y - lr.y)
          );
          return { found: true, checked: Boolean(withRect[0].r.checked), via: 'input' };
        }
        row = row.parentElement;
      }
      return { found: false };
    }, label)
    .catch(() => ({ found: false }));
}

/** 点「展示封面」radio 某一档并复核 checked（R11-06 cover_mode）。
 *  R11-D4（R11-06/13 实测）：封面三态 radio 随正文粘贴**延迟渲染**——粘完 0.1s 内点必
 *  「找不到要点的元素（没有可用的坐标）」，~10s 后三态就绪。修复：点击前轮询等选项出现
 *  （首轮上限 12s，重试轮 5s），整段点击+复核失败再重试一轮；仍不成才如实返回失败。 */
async function setCoverModeRadio(page, label, o = {}) {
  const STEP = o.step || 'cover-mode';
  const waitOption = async (timeoutMs) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const hit = await findSmallestByText(page, [label]);
      if (hit) return hit;
      await humanDelay(800, 1200, STEP);
    }
    return null;
  };
  let lastWhy = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const appeared = await waitOption(attempt === 0 ? Number(o.waitMs) > 0 ? Number(o.waitMs) : 12000 : Number(o.retryWaitMs) > 0 ? Number(o.retryWaitMs) : 5000);
    if (!appeared) {
      lastWhy = `「${label}」选项未渲染（封面区未就绪或页面改版，等待后仍未出现）`;
      continue;
    }
    const radioClicked = await clickVerified(page, {
      // ⚠ R11-D4 第二根因（R11-06 日志「没有可用的坐标」）：findSmallestByText 返回的是
      //   **中心点** {x,y,text}（无 w/h）→ clickVerified.measure() 算不出矩形恒判 null →
      //   永远「找不到要点的元素」。补名义尺寸（中心点口径，center:true）才点得动。
      locate: async () => {
        const hit = await findSmallestByText(page, [label]);
        return hit ? { x: hit.x, y: hit.y, w: 80, h: 24 } : null;
      },
      want: { texts: [label] },
      center: true,
      settleMs: 300,
      label: `展示封面=${label}`,
      log: (_tag, msg) => log(STEP, msg),
    });
    if (radioClicked.ok) {
      await humanDelay(700, 1200, STEP);
      const st = await readCoverModeRadio(page, label);
      if (st.found && st.checked) return { ok: true, via: label };
    } else {
      lastWhy = `「${label}」radio 点击未生效（${radioClicked.why || 'clickVerified 未点成'}）`;
    }
    // 坐标点击未生效 → DOM click 兜底（byte-ui 事件代理接冒泡）
    const clicked = await page
      .evaluate((want) => {
        const visible = (el) => el && el.offsetParent !== null;
        const leaf = [...document.querySelectorAll('*')].find(
          (el) => el.childElementCount === 0 && (el.textContent || '').trim() === want && visible(el)
        );
        if (!leaf) return false;
        let row = leaf.parentElement;
        for (let d = 0; d < 8 && row && row !== document.body; d++) {
          const radios = [...row.querySelectorAll('input[type="radio"]')];
          if (radios.length) {
            row.click();
            radios[0].click();
            return true;
          }
          row = row.parentElement;
        }
        // D5 兜底（R15：input[type=radio] 初始不挂载）→ DOM click 所在 label.byte-radio
        const radio = leaf.closest('.byte-radio');
        if (radio) {
          radio.click();
          return true;
        }
        return false;
      }, label)
      .catch(() => false);
    if (clicked) {
      await humanDelay(700, 1200, STEP);
      const st2 = await readCoverModeRadio(page, label);
      if (st2.found && st2.checked) return { ok: true, via: label + '(dom-click)' };
      lastWhy = `「${label}」复核未读到 checked`;
    } else if (!lastWhy) {
      lastWhy = `「${label}」radio 点击未生效（DOM 兜底也没找到选项）`;
    }
  }
  return { ok: false, why: lastWhy || `「${label}」radio 点击未生效` };
}

/** Wave 5B — 头条长文「三图」封面上传（byte-radio 三图 → 3 × .article-cover-add）。 */
async function uploadTripleCovers(page, files, { step = 'cover-triple' } = {}) {
  const list = (Array.isArray(files) ? files : []).map((f) => abs(String(f || ''))).filter(Boolean);
  if (list.length !== 3) {
    return { ok: false, why: `triple_requires_3_covers:${list.length}` };
  }
  const missing = list.filter((f) => !fs.existsSync(f));
  if (missing.length) {
    return { ok: false, why: `triple_cover_file_missing:${missing.length}` };
  }
  const radioRes = await setCoverModeRadio(page, '三图', { step });
  if (!radioRes.ok) {
    return { ok: false, why: `triple_radio_failed:${radioRes.why || 'unknown'}` };
  }
  let uploaded = 0;
  for (let i = 0; i < 3; i++) {
    const slotLoc = await page
      .evaluate((idx) => {
        const slots = [...document.querySelectorAll('.article-cover-add')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width >= 40 && r.height >= 40;
        });
        const target = slots[idx] || slots[0];
        if (!target) return null;
        target.scrollIntoView && target.scrollIntoView({ block: 'center', inline: 'center' });
        const r = target.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, count: slots.length };
      }, i)
      .catch(() => null);
    if (!slotLoc) {
      return { ok: false, why: `triple_slot_missing:${i}`, uploaded };
    }
    const directP = page.waitForFileChooser ? page.waitForFileChooser({ timeout: 3000 }).catch(() => null) : Promise.resolve(null);
    await clickVerified(page, {
      locate: async () => slotLoc,
      want: {},
      center: true,
      settleMs: 180,
      label: `打开头条三图封面槽位#${i + 1}`,
      log: (_t, m) => log(step, m),
    });
    let chooser = await directP;
    if (!chooser) {
      const tab = await openCoverUploadTab(page, step);
      if (tab.ok) log(step, `三图槽位#${i + 1} 抽屉已切「上传图片」tab`);
      const modalLocate = async () =>
        page
          .evaluate(() => {
            const btn = [...document.querySelectorAll('button.upload-btn, .upload-btn, button')].find((b) => {
              const t = (b.textContent || '').trim();
              const r = b.getBoundingClientRect();
              return (t === '本地上传' || t === '上传本地图片') && r.width > 30 && r.height > 15;
            });
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          })
          .catch(() => null);
      const localBtn = await modalLocate();
      if (localBtn) {
        const ch2P = page.waitForFileChooser ? page.waitForFileChooser({ timeout: 5000 }).catch(() => null) : Promise.resolve(null);
        await clickVerified(page, {
          locate: async () => localBtn,
          want: {},
          center: true,
          settleMs: 150,
          label: `点击三图槽位#${i + 1}本地上传`,
          log: (_t, m) => log(step, m),
        });
        chooser = await ch2P;
      }
    }
    if (chooser) {
      await chooser.setFiles([slash(list[i])]);
      uploaded++;
    } else {
      const exactSel = await page
        .evaluate(() => {
          if (document.querySelector('.btn-upload-handle input[type="file"]')) return '.btn-upload-handle input[type="file"]';
          if (document.querySelector('.upload-handler-drag input[type="file"]')) return '.upload-handler-drag input[type="file"]';
          const all = [...document.querySelectorAll('input[type="file"]')];
          if (!all.length) return '';
          all[0].setAttribute('data-op-triple-input', '1');
          return 'input[data-op-triple-input="1"]';
        })
        .catch(() => '');
      if (!exactSel) return { ok: false, why: `triple_input_missing:${i}`, uploaded };
      await page.setInputFiles(exactSel, [slash(list[i])]);
      uploaded++;
    }
    await humanDelay(600, 1000, step);
    const cropOk = await page
      .evaluate(() => {
        const mods = [...document.querySelectorAll('.byte-modal, .arco-modal, [role="dialog"], [class*="drawer"]')].filter(
          (m) => m.getBoundingClientRect().width > 200 && /确定|裁剪|封面|本地上传/.test(m.textContent || '')
        );
        for (const m of mods.reverse()) {
          const b = [...m.querySelectorAll('button')].find(
            (x) => /^(确定|确认|完成)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 20
          );
          if (b) {
            const r = b.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          }
        }
        return null;
      })
      .catch(() => null);
    if (cropOk) {
      await clickVerified(page, {
        locate: async () => cropOk,
        want: {},
        center: true,
        settleMs: 250,
        label: `确认三图槽位#${i + 1}裁剪`,
        log: (_t, m) => log(step, m),
      });
    }
  }
  const radioSt = await readCoverModeRadio(page, '三图');
  return uploaded === 3
    ? { ok: true, uploaded, radioChecked: Boolean(radioSt.found && radioSt.checked) }
    : { ok: false, why: `triple_incomplete:${uploaded}/3`, uploaded };
}

/**
 * Wave 5B — 头条长文「添加至合集」：先滚动到底触发懒挂载 .collection-form-item .collection-b，
 * 再点击打开 .byte-modal-wrapper 匹配已有合集；未命中如实返回 collection_not_found 并点取消关窗。
 * 严格 skip-unset，绝不硬编码任何个人合集名。
 */
async function setToutiaoArticleCollection(page, collection, { step = 'collection' } = {}) {
  const want = String(collection || '').trim();
  if (!want) return { ok: true, skipped: true };

  // 滚动到底触发懒挂载（Wave 4P-5 B1 实测）
  await page
    .evaluate(() => {
      window.scrollTo && window.scrollTo(0, document.body?.scrollHeight || 4000);
    })
    .catch(() => {});
  await humanDelay(250, 450, step);

  let trig = null;
  for (let i = 0; i < 6; i++) {
    trig = await page
      .evaluate(() => {
        const el =
          document.querySelector('.collection-form-item .collection-b') ||
          document.querySelector('section.collection-wrapper button.collection-btn') ||
          [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === '添加至合集');
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (trig) break;
    await humanDelay(250, 400, step);
  }
  if (!trig) return { ok: false, why: 'collection_trigger_not_mounted', wanted: want };

  await clickVerified(page, {
    locate: async () => trig,
    want: {},
    center: true,
    settleMs: 250,
    label: '打开头条文章合集弹窗',
    log: (_t, m) => log(step, m),
  });

  const closeModal = async () => {
    const cancelBtn = await page
      .evaluate(() => {
        const modal = document.querySelector('.byte-modal-wrapper');
        if (!modal) return null;
        const b = [...modal.querySelectorAll('button')].find(
          (x) => (x.textContent || '').trim() === '取消' && x.getBoundingClientRect().width > 10
        );
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    if (cancelBtn) {
      await clickVerified(page, {
        locate: async () => cancelBtn,
        want: { texts: ['取消'] },
        center: true,
        settleMs: 120,
        label: '取消关闭头条文章合集弹窗',
        log: (_t, m) => log(step, m),
      }).catch(() => {});
    } else {
      await page.keyboard?.press?.('Escape').catch(() => {});
    }
  };

  let modalReady = false;
  for (let i = 0; i < 6; i++) {
    modalReady = await page
      .evaluate(() => {
        const m = document.querySelector('.byte-modal-wrapper');
        return Boolean(m && m.getBoundingClientRect().width > 100);
      })
      .catch(() => false);
    if (modalReady) break;
    await humanDelay(200, 350, step);
  }
  if (!modalReady) return { ok: false, why: 'collection_modal_not_opened', wanted: want };

  const matchOpt = await page
    .evaluate((name) => {
      const modal = document.querySelector('.byte-modal-wrapper');
      if (!modal) return null;
      const items = [...modal.querySelectorAll('li, label, [class*="item"], div, span')].filter((el) => {
        const t = (el.textContent || '').trim();
        const r = el.getBoundingClientRect();
        return t === name && r.width > 16 && r.height > 12;
      });
      if (!items.length) return null;
      items.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const r = items[0].getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    }, want)
    .catch(() => null);

  if (!matchOpt) {
    await closeModal();
    return { ok: false, why: 'collection_not_found', wanted: want };
  }

  await clickVerified(page, {
    locate: async () => matchOpt,
    want: {},
    center: true,
    settleMs: 150,
    label: `选择头条文章合集:${want}`,
    log: (_t, m) => log(step, m),
  });

  const okBtn = await page
    .evaluate(() => {
      const modal = document.querySelector('.byte-modal-wrapper');
      if (!modal) return null;
      const b = [...modal.querySelectorAll('button')].find(
        (x) => /^(确定|确认)$/.test((x.textContent || '').trim()) && !x.disabled && x.getBoundingClientRect().width > 10
      );
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (okBtn) {
    await clickVerified(page, {
      locate: async () => okBtn,
      want: {},
      center: true,
      settleMs: 200,
      label: '确认头条文章合集',
      log: (_t, m) => log(step, m),
    });
  }
  return { ok: true, actual: want };
}

/** 正文之后：封面 + 作品声明（引用AI）+ crosspost_weitoutiao + 合集 + 业务字段告警 */
async function afterBody({ page, args, job, fieldsReport, STEP }) {
  // ── 封面（头条封面三选一；R11 cover_mode 显式给值时按契约走）────────────
  const coverMode = args.coverMode ? String(args.coverMode).trim() : '';
  const cover = abs(String(args.cover || '').trim());
  if (coverMode === 'none') {
    // 无封面：与 cover 资产互斥；给了 cover 资产则如实告警并跳过上传（不静默丢）
    if (cover) {
      warn(STEP, `cover_mode=none 与 cover 资产同时给出 → 按 none 走（不上传封面）；文件 ${cover} 未使用，请人工确认`);
    }
    const r = await setCoverModeRadio(page, '无封面', { step: STEP });
    if (r.ok) {
      log(STEP, '展示封面=无封面（radio 回读 checked ✓）');
      if (fieldsReport) fieldsReport.applied('cover_mode', job?.field_sources?.cover_mode || 'args', 'none', '无封面', { via: r.via });
    } else {
      warn(STEP, '「无封面」radio 未点成（' + r.why + '）→ 请人工设置');
      if (fieldsReport) fieldsReport.unverified('cover_mode', job?.field_sources?.cover_mode || 'args', 'none', r.why);
    }
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  } else if (coverMode === 'triple') {
    const rawCovers = Array.isArray(args.covers)
      ? args.covers
      : Array.isArray(job?.assets?.covers)
        ? job.assets.covers
        : [];
    const r = await uploadTripleCovers(page, rawCovers, { step: STEP });
    if (r.ok) {
      log(STEP, `展示封面=三图（已上传 ${r.uploaded}/3 张）`);
      if (fieldsReport) fieldsReport.applied('cover_mode', job?.field_sources?.cover_mode || 'args', 'triple', '三图', { uploaded: r.uploaded, radioChecked: r.radioChecked });
      if (fieldsReport) fieldsReport.applied('covers', 'job', rawCovers.length, r.uploaded);
    } else {
      warn(STEP, `cover_mode=triple 未完全完成（${r.why}）→ 请人工核对三图`);
      if (fieldsReport) fieldsReport.unverified('cover_mode', job?.field_sources?.cover_mode || 'args', 'triple', r.why);
    }
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  } else if (coverMode === 'single') {
    if (!cover || !fs.existsSync(cover)) {
      // R1 实测：单图未传图会被平台封面校验拦 → 提前点破，不烧上传
      warn(STEP, 'cover_mode=single 但没给可用 cover 资产（单图必须配图，平台封面校验会拦）→ 请补封面或改 none');
      if (fieldsReport) fieldsReport.failed('cover_mode', job?.field_sources?.cover_mode || 'args', 'single', 'missing_cover_asset', 'single_requires_cover');
      if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
    } else {
      const r = await uploadCover(page, cover, { step: STEP });
      if (r.ok) {
        log(STEP, '封面上传完成（入口：' + r.via + '）');
        if (fieldsReport) fieldsReport.applied('cover', 'job', cover, cover, { via: r.via });
        const st = await readCoverModeRadio(page, '单图');
        if (st.found && st.checked) {
          if (fieldsReport) fieldsReport.applied('cover_mode', job?.field_sources?.cover_mode || 'args', 'single', '单图', 'radio_checked_readback');
        } else {
          if (fieldsReport) fieldsReport.unverified('cover_mode', job?.field_sources?.cover_mode || 'args', 'single', 'single_radio_not_read');
        }
      } else {
        warn(STEP, '封面上传没成功：' + r.why + ' → 请人工上传（文件：' + cover + '）');
        if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
        if (fieldsReport) fieldsReport.unverified('cover_mode', job?.field_sources?.cover_mode || 'args', 'single', 'cover_upload_failed');
      }
    }
  } else if (!cover) {
    warn(STEP, '没给封面（--cover）—— 保持平台默认的封面设置（不替你改「无封面/单图/三图」）');
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
    if (fieldsReport) fieldsReport.skippedUnset('cover_mode', 'unset');
  } else if (!fs.existsSync(cover)) {
    warn(STEP, '封面文件不存在：' + cover + ' → 请人工上传');
    if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'missing', 'cover_file_missing');
  } else {
    const r = await uploadCover(page, cover, { step: STEP });
    if (r.ok) {
      log(STEP, '封面上传完成（入口：' + r.via + '）');
      // R9 D-10b：actual 报**文件路径**；入口描述降为 evidence
      if (fieldsReport) fieldsReport.applied('cover', 'job', cover, cover, { via: r.via });
    } else {
      warn(STEP, '封面上传没成功：' + r.why + ' → 请人工上传（文件：' + cover + '）');
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
    }
  }

  // ── 作品声明（R17-B 7/7 全枚举：精确 input[value] 4/1/5/3/6/7/8 + byte-checkbox-checked）──
  const explicitDecls = Array.isArray(args.declarations)
    ? args.declarations
    : Array.isArray(job?.fields?.declarations)
      ? job.fields.declarations
      : [];
  const wantAiFallback =
    explicitDecls.length === 0 &&
    (args.aiGenerated !== undefined
      ? Boolean(args.aiGenerated)
      : job?.fields?.ai_generated !== undefined
        ? Boolean(job.fields.ai_generated)
        : cfg.declareAi());
  const effectiveDecls = explicitDecls.length
    ? explicitDecls
    : wantAiFallback
      ? ['引用AI']
      : [];

  if (!effectiveDecls.length) {
    if (fieldsReport) {
      if (args.aiGenerated === false || job?.fields?.ai_generated === false) {
        fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
      } else {
        fieldsReport.skippedUnset('ai_generated', 'unset');
      }
      fieldsReport.skippedUnset('declarations', 'unset');
    }
  } else {
    // 封面抽屉刚关时等页面稳定再操作
    await humanDelay(600, 1000, STEP);
    const dr = await setToutiaoDeclarations(page, effectiveDecls, { step: STEP });
    if (dr.applied.includes('引用AI')) {
      if (fieldsReport) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true, '引用AI');
    } else if (wantAiFallback) {
      if (fieldsReport) fieldsReport.failed('ai_generated', job?.field_sources?.ai_generated || 'args', true, false, 'ai_checkbox_unchecked_after_click');
    }
    if (explicitDecls.length) {
      const src = job?.field_sources?.declarations || 'job';
      if (dr.ok) {
        if (fieldsReport) fieldsReport.applied('declarations', src, explicitDecls, dr.applied, 'byte-checkbox-checked + input.checked');
      } else {
        const reasonTag = dr.unsupported.length ? `unsupported_declaration_values: ${dr.unsupported.join(',')}` : 'declaration_apply_failed';
        warn(STEP, `declarations 部分未生效（${reasonTag}）：${JSON.stringify({ applied: dr.applied, unsupported: dr.unsupported, failed: dr.failed })}`);
        if (fieldsReport) fieldsReport.unverified('declarations', src, explicitDecls, `${reasonTag} ${JSON.stringify({ applied: dr.applied, failed: dr.failed })}`);
      }
    } else if (fieldsReport) {
      fieldsReport.skippedUnset('declarations', 'unset');
    }
  }

  // ── 添加位置（T5，2026-12-21 合成轮固化的 byte-select 路径）──────────
  //    location 是业务字段：**只在投递单显式给值时动**，绝不猜（红线#3）。
  const wantLocation = String(args.location || job?.fields?.location || '').trim();
  if (wantLocation) {
    const lr = await setToutiaoLocation(page, wantLocation, { step: STEP });
    if (lr.ok) {
      log(STEP, `添加位置已设为「${wantLocation}」（.position-select 回读 ✓）`);
      if (fieldsReport) fieldsReport.applied('location', job?.field_sources?.location || 'args', wantLocation, lr.text);
    } else if (lr.found) {
      // 位置没设上 → 回滚到 placeholder（半选状态比没选更糟），再告警
      await clearToutiaoLocation(page, { step: STEP }).catch(() => {});
      warn(STEP, `添加位置没设上：${lr.why} —— 已回滚为空，请人工在页面里选`);
      if (fieldsReport) fieldsReport.unverified('location', job?.field_sources?.location || 'args', wantLocation, lr.why || 'location_not_set');
    } else {
      warn(STEP, `没找到「添加位置」控件：${lr.why} —— 请人工在页面里选`);
      if (fieldsReport) fieldsReport.unverified('location', job?.field_sources?.location || 'args', wantLocation, lr.why || 'location_select_not_found');
    }
  } else {
    const posField = await detectBusinessField(page, ['标记城市', '添加位置']);
    if (posField.found && fieldsReport) fieldsReport.skippedUnset('location', 'unset');
  }

  // ── 定时发布：**已挪到本函数最后**（v2.7.0 W1-② 真填写要留下打开的定时弹窗，不能挡着后面的合集/声明点击）──

  // ── 合集（Wave 5B，显式传值才动；未命中如实报 collection_not_found）──
  const wantCollection = String(args.collection ?? job?.fields?.collection ?? '').trim();
  if (wantCollection) {
    const cr = await setToutiaoArticleCollection(page, wantCollection, { step: STEP });
    if (cr.ok) {
      log(STEP, `合集已选「${wantCollection}」✓`);
      if (fieldsReport) fieldsReport.applied('collection', job?.field_sources?.collection || 'args', wantCollection, cr.actual);
    } else {
      warn(STEP, `合集未设成（${cr.why}）→ 已关闭弹窗，请人工核对`);
      if (fieldsReport) fieldsReport.unverified('collection', job?.field_sources?.collection || 'args', wantCollection, cr.why);
    }
  } else {
    const coll = await detectBusinessField(page, ['添加至合集', '合集']);
    if (coll.found) warn(STEP, '检测到「' + coll.text + '」入口 → **不替你选**（合集归属是业务判断）');
    if (fieldsReport) fieldsReport.skippedUnset('collection', 'unset');
  }
  const first = await detectBusinessField(page, ['头条首发']);
  if (first.found) warn(STEP, '检测到「头条首发」声明 → **保持平台默认**，请人工确认（首发声明是业务事实）');

  // ── 头条**填单即自动落草稿**（round1 实测）─────────────────────────
  //    填了标题/正文后页面顶部出现「草稿 [标题] 继续编辑」。人工正常点发布不受影响；
  //    但**失败重跑前要先清理上一轮草稿**（否则草稿箱堆积），入口：
  //    `node 06_tools/op.mjs drafts clean --target toutiao --prefix "<标题前缀>" --confirm-delete`
  try {
    const tip = await page
      .evaluate(() => {
        const el = document.querySelector('.publish-draft-tip-wrapper .draft-tip-span.title');
        return el ? String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
      })
      .catch(() => '');
    if (tip) {
      warn(STEP, `头条已自动保存草稿「${tip}」—— 若这轮不发布或要重跑，请先清理草稿箱里的对应条目（op.mjs drafts clean --target toutiao）`);
      if (fieldsReport) fieldsReport.applied('auto_draft', 'platform', 'auto_saved', tip);
    }
  } catch { /* 草稿提示条不存在 = 平台还没落草稿，正常 */ }

  // ── 测试模式清理（args.testCleanup）：删掉本轮标题前缀匹配的测试草稿 ──
  //    ⚠ 仅合成测试用：会导航到草稿管理页（离开发布页）；生产填单**绝不**带这个参数。
  if (args.testCleanup) {
    const prefix = String(args.testCleanupPrefix || '').trim() || String(args.title || '').trim();
    if (prefix) {
      const c = await deleteToutiaoDraftsByPrefix(page, prefix, { step: STEP, max: 12 });
      log(STEP, `测试草稿清理：删 ${c.deleted.length} 条（清理前 ${c.before} → 清理后 ${c.after}）${c.why ? ' ⚠ ' + c.why : ''}`);
    } else {
      warn(STEP, 'testCleanup 开了但没给 testCleanupPrefix/title → 跳过（绝不盲删草稿箱）');
    }
  }

  // ── crosspost_weitoutiao：默认关闭「发布得更多收益」，防未授权联发微头条 ──
  const wantCrosspost =
    args.crosspostWeitoutiao !== undefined
      ? Boolean(args.crosspostWeitoutiao)
      : job?.fields?.crosspost_weitoutiao === true;
  const xpState = await page
    .evaluate((desired) => {
      const cands = [...document.querySelectorAll('label, div, span')].filter((el) => {
        const t = (el.textContent || '').trim();
        return /发布得更多收益|同时发布微头条/.test(t) && el.getBoundingClientRect().width > 0;
      });
      if (!cands.length) return { found: false };
      for (const el of cands) {
        const row = el.closest('label, .byte-checkbox, div') || el;
        const inp = row.querySelector('input[type="checkbox"]');
        const aria = row.getAttribute('aria-checked') || inp?.getAttribute('aria-checked');
        const checked = inp ? Boolean(inp.checked) : aria === 'true' || /checked/.test(row.className || '');
        if (inp || /checkbox/.test(row.className || '')) {
          if (checked !== desired) {
            if (inp) inp.click();
            else row.click();
          }
          const nowChecked = inp ? Boolean(inp.checked) : row.getAttribute('aria-checked') === 'true' || /checked/.test(row.className || '');
          return { found: true, checked: nowChecked, desired };
        }
      }
      return { found: true, checked: null, desired };
    }, wantCrosspost)
    .catch(() => ({ found: false }));
  if (xpState.found && xpState.checked === wantCrosspost) {
    log(STEP, `crosspost_weitoutiao=${wantCrosspost} 回读验证 ✓`);
    if (fieldsReport) fieldsReport.applied('crosspost_weitoutiao', job?.field_sources?.crosspost_weitoutiao || 'default', wantCrosspost, xpState.checked);
  } else if (xpState.found) {
    warn(STEP, `「发布得更多收益」（微头条同步）回读状态=${xpState.checked}，期望=${wantCrosspost} —— 请人工确认`);
    if (fieldsReport) fieldsReport.failed('crosspost_weitoutiao', job?.field_sources?.crosspost_weitoutiao || 'default', wantCrosspost, xpState.checked, 'crosspost_readback_mismatch');
  } else {
    // R11-D12（R11-06 实测）：当前版页面**没有**「发布得更多收益/同时发布微头条」checkbox ——
    // 广告声明位是 radio「投放广告赚收益 / 不投放广告」（默认不投放，平台默认即合规态）。
    // 旧提示「未检测到复选框」会误导人工去找一个不存在的勾。
    log(STEP, '未检测到「发布得更多收益/同时发布微头条」复选框（当前版页面无此控件；广告位是 radio「投放广告赚收益」，默认「不投放广告」—— 只读观察，不改）');
    if (fieldsReport) fieldsReport.skippedUnset('crosspost_weitoutiao', 'not_present');
  }

  // ── 定时发布（v2.7.0 W1-②：三分支；具体时刻 → 真填写 + 回读，**停在弹窗确认前**）──
  //    · 具体时刻字符串 → 真填写（选日/时/分 → 回读平台自己的时间显示）→ 弹窗留在页面上，交人工点确认
  //    · true / readonly_verify / verified_readonly → 旧版 cancel-only 只读校验（含封面门槛绕行）
  //    · 缺省 / false → skip-unset（零触碰）
  const rawScheduleAt = args.scheduleAt !== undefined ? args.scheduleAt : job?.fields?.schedule_at;
  const toutiaoArticleSchedMode = classifyScheduleSpec(rawScheduleAt).mode;
  if (toutiaoArticleSchedMode === SCHEDULE_MODE.READONLY || args.verifySchedule) {
    const sv = await verifyToutiaoSchedule(page, { step: STEP });
    if (sv.ok) {
      log(
        STEP,
        `定时发布只读校验 ✓${sv.gateBlocked ? '（封面门槛绕行：默认单图被拦 → 切「无封面」→ 弹窗出现）' : ''} 默认时间「${sv.defaultAt.slice(0, 60)}」→ Esc 关闭、封面还原。全程未点「预览并定时发布」`
      );
      if (fieldsReport) fieldsReport.verifiedReadonly('schedule_at', 'verify_only', 'control_opens', 'verified');
    } else {
      warn(STEP, `定时发布只读校验没过：${sv.why} —— 请人工在页面里核对封面/定时状态`);
      if (fieldsReport) fieldsReport.unverified('schedule_at', 'verify_only', 'control_opens', sv.why || 'verify_failed');
    }
  } else if (toutiaoArticleSchedMode === SCHEDULE_MODE.FILL) {
    const fr = await fillToutiaoSchedule(page, String(rawScheduleAt), {
      kind: 'article',
      step: STEP,
      now: new Date(),
      minAheadMin: 120,
      maxAheadMin: 10080,
    });
    if (fr.ok) {
      log(
        STEP,
        `定时发布已选好「${fr.target}」并回读一致（${fr.minutesAhead} 分钟后）→ 弹窗确认按钮（「预览并定时发布」）按红线未点，请人工点确认`
      );
      if (fieldsReport) fieldsReport.applied('schedule_at', job?.field_sources?.schedule_at || 'args', fr.target, fr.value);
    } else {
      warn(STEP, `定时发布时间没设上：${fr.reason} —— 请人工在页面里设置（**不会降级为立即发布**）`);
      if (fieldsReport)
        fieldsReport.failed(
          'schedule_at',
          job?.field_sources?.schedule_at || 'args',
          fr.target || String(rawScheduleAt),
          fr.value || null,
          fr.code || 'schedule_fill_failed'
        );
    }
  } else {
    if (fieldsReport) fieldsReport.skippedUnset('schedule_at', 'unset');
  }
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
export {
  PLATFORM as TOUTIAO_ARTICLE_PLATFORM,
  EDITOR_URL as TOUTIAO_ARTICLE_EDITOR_URL,
  pasteBody as toutiaoArticlePasteBody,
  uploadCover as toutiaoArticleUploadCover,
  afterBody as toutiaoArticleAfterBody,
  readCoverModeRadio as toutiaoReadCoverModeRadio,
  setCoverModeRadio as toutiaoSetCoverModeRadio,
  uploadTripleCovers as toutiaoUploadTripleCovers,
  setToutiaoArticleCollection,
};

(globalThis.__OP_NO_AUTORUN ? null : runLongformBrowser({
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'mp\\.toutiao\\.com',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  openEditor,
  pasteBody,
  onAfterBody: afterBody,
  // R11：cover_mode 转正后进核验清单
  reportFields: ['title', 'body_file', 'cover', 'inline_images', 'cover_mode'],
}).catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
  process.exitCode = 1;
}));
