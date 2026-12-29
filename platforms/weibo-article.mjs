// platforms/weibo-article.mjs — 微博**长文**（头条文章）通道（ego lite 填单）
//
// ── 它和 platforms/weibo.mjs（微博九宫格）/ weibo-video.mjs 的不同 ────────
//   weibo.mjs         微博**九宫格图文**（9 张图 + 话题）—— 独立表单
//   weibo-video.mjs   微博**视频投稿** —— 又一张表单
//   weibo-article.mjs 微博**头条文章**（长正文 + 封面 + 关联短微博）—— 第三张表单
//   → 三者**不共用脚本、不共用空间**：串了会把长稿填进九宫格（发不出去）。
//
// ── 平台形态（2026-12-08 真机实测）─────────────────────────────────────
//   入口   https://card.weibo.com/article/v5/editor#/draft
//          ⚠ 不是 card.weibo.com/article?id=0（那是 page not found）；
//            正确入口是 /article/v5/editor#/draft（从 weibo.com 首页 composer
//            的「头条文章」按钮进去，会新开一个标签页）。
//   标题   textarea.n-input__textarea-el，placeholder「请输入标题」，计数器 0/32
//   导语   textarea.n-input__textarea-el，placeholder「导语（选填）」，计数器 0/44
//   正文   div.tiptap.ProseMirror.wb_container_v5.wb-editor.WB_editor_iframe_new
//   封面   label「设置封面」→ 弹「设置文章封面」（20MB 以内 JPG/GIF/PNG，建议 16:9）
//   发布   底部是「保存草稿」「预览」「**下一步**」→ 下一步才是真正的发布入口
//   业务字段 「加入专栏」「设置推荐文章」→ **不猜**，报告给人
//   链接   https://weibo.com/ttarticle/p/show?id={id}
//
// ── 为什么只有浏览器通道（没有 API）─────────────────────────────────────
//   微博头条文章**有**开放接口（POST api.weibo.com/proxy/article/publish.json，
//   title ≤32 / content ≤90000 / cover 必填 / text 必填（关联短微博）），
//   但 open.weibo.com 原文写明：「开通头条文章接口，第三方需要是**政务、媒体、机构**
//   等实体，**个人暂时无法接入**」→ 个人账号只能走浏览器。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「下一步」（那是发布入口）—— 停在按钮前，把浏览器交还给用户。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 「加入专栏」「设置推荐文章」**绝不替用户选**（业务字段，猜错静默发错）。
//
// 用法（走 ego-run.ps1 注入参数）：
//   pwsh -File 06_tools/ego-run.ps1 -Script .agents/skills/ego-publish/platforms/weibo-article.mjs \
//         -ScriptArgs '{"source":"tutorial-action","contentKey":"…","bodyFile":"…","title":"…","cover":"…"}'

import fs from 'node:fs';
import path from 'node:path';
import { runLongformBrowser } from '../lib/longform-browser.mjs';
import { pasteLongformBody, findLeafByText, findSmallestByText, setAiDeclarationByText, detectBusinessField } from '../lib/longform-images.mjs';
import { findInput, fillTitle } from '../lib/paste-html.mjs';
import { log, warn, humanDelay, abs, pickFileWithRetry, slash, waitFor } from '../lib/runtime.mjs';
import { clickVerified } from '../lib/click.mjs';
import * as cfg from '../lib/config.mjs';

const PLATFORM = 'weibo-article';

/** 编辑器 URL（**带 #/draft**，少了就是 page not found） */
const EDITOR_URL = 'https://card.weibo.com/article/v5/editor#/draft';

/** 正文编辑器（TipTap；四个选择器指向同一个元素，hashed class 变了也不怕） */
const EDITOR_SEL = [
  'div.WB_editor_iframe_new',
  'div.wb_container_v5',
  'div.tiptap.ProseMirror',
  '[contenteditable="true"]',
];

/** 标题框（按 placeholder 精确找，不猜位置） */
const TITLE_PH = ['请输入标题'];

/** 导语框（选填；上限 44 字） */
const LEAD_PH = ['导语'];

/** 发布入口文案（**只找，不点**） */
const PUBLISH_TEXTS = ['下一步'];

/** 封面弹层里的上传入口候选文案 */
const COVER_LOCAL_TEXTS = ['本地上传', '上传图片', '选择图片', '自定义上传', '从本地上传'];

/** 微博头条文章正文上限（API 口径 content ≤90000 中英文字符；浏览器编辑器同量级） */
const BODY_MAX = 90000;

/** 导语上限（实测计数器 0/44） */
const LEAD_MAX = 44;

/** 进编辑器：直达头条文章编辑器 */
async function openEditor({ page, STEP }) {
  await page.goto(EDITOR_URL, { timeout: 60000 });
  const url = await page.url();
  if (/passport\.weibo|signin|login/i.test(url)) {
    throw new Error(
      '微博未登录（跳到 ' + url + '）\n' +
        '请在 ego lite 窗口里手动扫码登录后重跑 —— 本脚本**不会**自动登录，也不会过验证码/2FA。'
    );
  }
}

/** 正文填充（长文线标准流程：内联本地图 → 粘 → 回读 → 图没进去退化成只贴文字） */
async function pasteBody({ page, args, html, expectChars, expectImgs, editorSel, STEP }) {
  // 长文平台**不分期**（红线 8）：超限就明确失败并指路，绝不切片、不截断。
  if (expectChars > BODY_MAX) {
    throw new Error(
      '正文 ' + expectChars + ' 字超微博头条文章上限 ' + BODY_MAX + ' 字。\n' +
      '  长文平台不分期 → 不切片、不截断。请缩短稿件，或换正文容量更大的平台。'
    );
  }
  const bodyFile = abs(String(args.bodyFile || ''));
  const bodyDir = path.dirname(bodyFile);
  // 相对路径基准：body/ 与 投递单根目录/（图是相对投递单根写的）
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

/** 封面上传：点「设置封面」→ 直连 filechooser 或弹层内上传入口 / file input */
async function uploadCover(page, file, o = {}) {
  const STEP = o.step || 'cover';
  if (!file || !fs.existsSync(file)) return { ok: false, why: '封面文件不存在：' + file };

  // ⚠ 2026-12-19 实测：左侧「设置封面」只是静态表单标签；空封面时右侧是「+ 设置文章封面」，
  //   而正文含插图或草稿恢复已有封面时，右侧是封面缩略图卡片（悬停才显示「替换封面图」），直接点卡片中心即可弹出封面选择框！
  const locateCoverTrig = async () =>
    (await findSmallestByText(page, ['设置文章封面', '替换封面图', '更换封面', '修改封面'])) ||
    (await page
      .evaluate(() => {
        const lab = [...document.querySelectorAll('label, div, span')].find(
          (e) => (e.textContent || '').trim() === '设置封面' && e.children.length === 0 && e.getBoundingClientRect().width > 20
        );
        if (!lab) return null;
        const row = lab.closest('[class*="item"], [class*="row"], [class*="cover"], div')?.parentElement || lab.parentElement;
        if (!row) return null;
        const lr = lab.getBoundingClientRect();
        // 找标签右侧的封面图卡片（宽 120~500、高 70~320 且位于标签右侧）
        const box = [...row.querySelectorAll('img, [class*="cover"], div')].find((el) => {
          const r = el.getBoundingClientRect();
          return r.x >= lr.right - 10 && r.width >= 120 && r.width <= 520 && r.height >= 70 && r.height <= 320 && Math.abs(r.y - lr.y) < 160;
        });
        if (!box) return null;
        box.scrollIntoView({ block: 'center', inline: 'center' });
        const r = box.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: '设置封面-缩略图卡片' };
      })
      .catch(() => null)) ||
    (await findSmallestByText(page, ['设置封面']));
  const trig = await locateCoverTrig();
  if (!trig) return { ok: false, why: '找不到「设置文章封面」入口' };
  await humanDelay(350, 550, STEP);
  const directP = page.waitForFileChooser({ timeout: 3000 }).catch(() => null);
  await page.mouse.click(trig.x, trig.y, { label: '打开封面设置' });
  let chooser = await directP;
  let via = '设置封面 → 直连文件选择器';
  if (!chooser) {
    await humanDelay(900, 1500, STEP);
    const hasCoverDialog = () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('.n-dialog.n-modal, .n-dialog, [role="dialog"]')].some(
            (d) => d.getBoundingClientRect().width > 260 && /图片库|正文图片|设置文章封面|上传/.test(d.textContent || '')
          )
        )
        .catch(() => false);
    if (!(await hasCoverDialog())) {
      // 填完导语后首次点击可能因滚动未落稳而被吞，重新取坐标补点一次
      const trig2 = await locateCoverTrig();
      if (trig2) {
        const directP2 = page.waitForFileChooser({ timeout: 2500 }).catch(() => null);
        await page.mouse.click(trig2.x, trig2.y, { label: '重试打开封面设置' });
        chooser = await directP2;
        if (!chooser) await humanDelay(900, 1500, STEP);
      }
    }
  }
  if (!chooser) {
    // ⚠ 2026-12-18 实测：点「+ 设置文章封面」弹出的弹窗默认在「正文图片」Tab（纯文本文章显示「正文中暂无图片」且无上传按钮），
    //   必须先切到「图片库」Tab 才会出现本地上传入口 / file input！
    const libTab = await page
      .evaluate(() => {
        const tabs = [...document.querySelectorAll('div, span, a, li, button')].filter((el) => {
          const t = (el.textContent || '').trim();
          const r = el.getBoundingClientRect();
          return (t === '图片库' || t === '本地上传' || t === '上传图片') && el.children.length <= 1 && r.width > 30 && r.height > 14;
        });
        const hit = tabs.find((el) => (el.textContent || '').trim() === '图片库');
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })
      .catch(() => null);
    if (libTab) {
      await page.mouse.click(libTab.x, libTab.y, { label: '切到微博封面图片库 Tab' });
      await humanDelay(1000, 1600, STEP);
    }
    const allTexts = [...COVER_LOCAL_TEXTS, '上传封面', '本地图片', '点击上传', '从本地选择', '上传本地图片'];
    const locate = async () =>
      (await findLeafByText(page, allTexts)) ||
      (await findSmallestByText(page, allTexts)) ||
      (await page
        .evaluate(() => {
          const area = [
            ...document.querySelectorAll('[class*="cover"] [class*="upload"], [class*="modal"] [class*="upload"], [class*="dialog"] [class*="upload"], [class*="cover-upload"], .n-upload-dragger, .n-upload-trigger'),
          ].find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 30 && r.height > 30;
          });
          if (!area) return null;
          area.scrollIntoView({ block: 'center', inline: 'center' });
          const r = area.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: 'cover-upload-box' };
        })
        .catch(() => null));
    const firstHit = await locate();
    if (firstHit) {
      try {
        chooser = await pickFileWithRetry(page, locate, { attempts: 3, timeout: 10000, step: STEP });
        via = '设置封面 → ' + (libTab ? '图片库 → ' : '') + (firstHit.text || COVER_LOCAL_TEXTS[0]);
      } catch (e) {
        chooser = null;
      }
    }
  }
  if (chooser) {
    await chooser.setFiles([slash(file)]);
  } else {
    // 兜底：若弹层内挂载了图片 file input，直接投文件
    const inputFound = await page
      .evaluate(() => Boolean(document.querySelector('input[type="file"][accept*="image"], input[type="file"]')))
      .catch(() => false);
    if (!inputFound) {
      return { ok: false, why: '封面弹层里找不到上传入口（候选：' + COVER_LOCAL_TEXTS.join(' / ') + '）' };
    }
    const sel = (await page.evaluate(() => Boolean(document.querySelector('input[type="file"][accept*="image"]'))).catch(() => false))
      ? 'input[type="file"][accept*="image"]'
      : 'input[type="file"]';
    await page.setInputFiles(sel, [slash(file)]);
    via = '设置封面 → file-input';
  }
  await humanDelay(2000, 3200, STEP);
  // ⚠ 2026-12-19 实测：微博封面弹层是 NaiveUI `.n-dialog.n-modal`（宽约 580px），按钮是 `button.n-button--primary-type`（内有 3 个子元素）
  //   必须严格限定在弹窗内（且 y < window.innerHeight - 100），绝不触碰页面底部发布栏的「下一步」。
  const findWeiboCoverModal = () =>
    page
      .evaluate(() => {
        const dialogs = [...document.querySelectorAll('.n-dialog.n-modal, .n-dialog, [role="dialog"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          const txt = el.textContent || '';
          return r.width >= 320 && r.width <= 1100 && r.height >= 200 && r.height <= 900 && /(取消|上一步)/.test(txt) && /(下一步|确定|确认|完成|保存)/.test(txt);
        });
        let scope = dialogs[dialogs.length - 1] || null;
        if (!scope) {
          const anchor = [...document.querySelectorAll('div, span, a, li')].find((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return (t === '图片库' || t === '正文图片' || /图片裁剪|裁剪封面|封面裁剪|设置封面/.test(t)) && el.children.length <= 1 && r.width > 20 && r.height > 12;
          });
          let p = anchor ? anchor.parentElement : null;
          while (p && p !== document.body) {
            const r = p.getBoundingClientRect();
            const txt = p.textContent || '';
            if (r.width >= 320 && r.width <= 1100 && r.height >= 200 && r.height <= 900 && /(取消|上一步)/.test(txt) && /(下一步|确定|确认|完成|保存)/.test(txt)) {
              scope = p;
              break;
            }
            p = p.parentElement;
          }
        }
        if (!scope) return null;
        const sr = scope.getBoundingClientRect();
        // 找网格里第 1 张缩略图（刚刚上传的新图排第一）
        const imgs = [...scope.querySelectorAll('img')].filter((img) => {
          const r = img.getBoundingClientRect();
          return r.width >= 50 && r.height >= 40 && r.y > sr.y + 40;
        });
        const firstImg = imgs[0]
          ? (() => {
              const r = imgs[0].getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            })()
          : null;
        // 优先匹配弹窗内真实 BUTTON（NaiveUI button 含 3 个子元素，绝不用 children.length <= 1 过滤）
        const btnCands = [...scope.querySelectorAll('button')].filter((x) => {
          const t = (x.textContent || '').trim();
          const r = x.getBoundingClientRect();
          return (
            /^(确定|确认|完成|保存|下一步)$/.test(t) &&
            !x.disabled &&
            !/disabled/.test(String(x.className || '')) &&
            r.width >= 36 &&
            r.height >= 20 &&
            r.y + r.height < window.innerHeight - 80
          );
        });
        const pickedBtn = btnCands[btnCands.length - 1] || null;
        const btn = pickedBtn
          ? (() => {
              const r = pickedBtn.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (pickedBtn.textContent || '').trim() };
            })()
          : null;
        return { open: true, firstImg, btn };
      })
      .catch(() => null);

  const modal0 = await findWeiboCoverModal();
  if (modal0?.firstImg) {
    await page.mouse.click(modal0.firstImg.x, modal0.firstImg.y, { label: '选中刚上传的微博封面图' });
    await humanDelay(800, 1200, STEP);
  }
  for (let stepIdx = 0; stepIdx < 3; stepIdx++) {
    const m = await findWeiboCoverModal();
    if (!m?.open) break;
    if (!m.btn) {
      await humanDelay(600, 900, STEP);
      continue;
    }
    await page.mouse.click(m.btn.x, m.btn.y, { label: `确认微博封面(${m.btn.text})` });
    await humanDelay(1200, 2000, STEP);
    // 若点击后按钮文本没变且弹窗仍在，补一次 DOM button.click()
    const after = await findWeiboCoverModal();
    if (after?.open && after.btn && after.btn.text === m.btn.text) {
      await page
        .evaluate((wantText) => {
          const dialogs = [...document.querySelectorAll('.n-dialog.n-modal, .n-dialog, [role="dialog"]')].filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width >= 320 && r.width <= 1100 && r.height >= 200 && /(取消|上一步)/.test(el.textContent || '');
          });
          const sc = dialogs[dialogs.length - 1];
          if (!sc) return;
          const b = [...sc.querySelectorAll('button')].find(
            (x) => (x.textContent || '').trim() === wantText && !x.disabled && x.getBoundingClientRect().y + x.getBoundingClientRect().height < window.innerHeight - 80
          );
          if (b) b.click();
        }, m.btn.text)
        .catch(() => {});
      await humanDelay(1200, 1800, STEP);
    }
  }
  const stillOpen = await findWeiboCoverModal();
  if (stillOpen?.open) {
    warn(STEP, '⚠ 微博封面弹窗仍未完全关闭，请人工确认');
  } else {
    log(STEP, '微博封面弹窗已确认关闭 ✓');
  }
  return { ok: !stillOpen?.open, via, why: stillOpen?.open ? 'cover_modal_still_open' : '' };
}

/** 正文之后：导语 + 封面 + 业务字段 + AI 声明 */
async function afterBody({ page, args, job, fieldsReport, STEP }) {
  // ── 导语（选填，≤44 字）─────────────────────────────────────────────
  const lead = String(args.digest || args.lead || job?.fields?.lead || '').trim();
  if (!lead) {
    warn(STEP, '没给导语（--digest）—— 微博导语是选填，保持空白（人工可补）');
    if (fieldsReport) fieldsReport.skippedUnset('lead', 'unset');
  } else if ([...lead].length > LEAD_MAX) {
    warn(
      STEP,
      '导语 ' + [...lead].length + ' 字超上限 ' + LEAD_MAX + ' 字 → **不填也不截断**（截断会改内容），请人工在页面里写一句短导语'
    );
    if (fieldsReport) fieldsReport.failed('lead', 'args', lead, 'too_long', 'exceeds_max_44');
  } else {
    const hit = await findInput(page, LEAD_PH);
    if (!hit) {
      warn(STEP, '找不到导语输入框 → 保持空白（选填，不影响发布）');
      if (fieldsReport) fieldsReport.unverified('lead', 'args', lead, 'input_not_found');
    } else {
      const t = await fillTitle(page, hit.selector, lead);
      if (t.ok) {
        log(STEP, '导语已填并回读一致 ✓（' + [...lead].length + '/' + LEAD_MAX + '）');
        if (fieldsReport) fieldsReport.applied('lead', 'args', lead, lead);
      } else {
        warn(STEP, '导语回读不一致 → 保持空白，请人工补');
        if (fieldsReport) fieldsReport.unverified('lead', 'args', lead, 'readback_mismatch');
      }
    }
  }

  // ── 封面（微博头条文章要封面，API 口径里 cover 是必填）───────────────
  const cover = abs(String(args.cover || '').trim());
  if (!cover) {
    warn(STEP, '没给封面（--cover）—— 微博头条文章要封面，请在页面里人工上传（物料在投递单 covers/）');
    if (fieldsReport) fieldsReport.skippedUnset('cover', 'unset');
  } else if (!fs.existsSync(cover)) {
    warn(STEP, '封面文件不存在：' + cover + ' → 请人工上传');
    if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'missing', 'cover_file_missing');
  } else {
    const r = await uploadCover(page, cover, { step: STEP });
    if (r.ok) {
      log(STEP, '封面上传完成（入口：' + r.via + '）');
      if (fieldsReport) fieldsReport.applied('cover', 'job', cover, r.via);
    } else {
      warn(STEP, '封面上传没成功：' + r.why + ' → 请人工上传（文件：' + cover + '）');
      if (fieldsReport) fieldsReport.failed('cover', 'job', cover, 'failed', r.why);
    }
  }

  // ── 业务字段：加入专栏 / 设置推荐文章 → **不猜**────────────────────
  for (const names of [['加入专栏', '专栏'], ['设置推荐文章', '推荐文章']]) {
    const f = await detectBusinessField(page, names);
    if (f.found) {
      warn(STEP, '检测到「' + f.text + '」入口，但**不替你选**（业务字段，猜错会静默发错地方）→ 请在页面里人工处理');
    }
  }

  // ── AI 声明（R17-B O-1：编辑器与发布设置区已无声明入口）──────────────
  // 严格 skip-unset：未显式传入 ai_generated=true 时不再走 cfg.declareAi() 兜底探测或产生误导性告警；
  // 若显式要求 ai_generated=true，仍保留探测尝试并诚实汇报平台已无入口（unverified）。
  const explicitAi = args.aiGenerated !== undefined ? Boolean(args.aiGenerated) : undefined;
  if (explicitAi === true) {
    let d = await setAiDeclarationByText(page, { step: STEP, texts: ['内容由AI生成', '含AI生成内容', 'AI辅助创作', 'AI生成'] });
    if (!d.ok) {
      const popTrig = await findSmallestByText(page, ['内容声明', '创作声明', '添加声明', '自主声明']);
      if (popTrig) {
        await page.mouse.click(popTrig.x, popTrig.y, { label: '打开微博内容声明' });
        await humanDelay(900, 1500, STEP);
        const opt = await findSmallestByText(page, ['内容由AI生成', '含AI生成内容', 'AI辅助创作']);
        if (opt) {
          await page.mouse.click(opt.x, opt.y, { label: '选择AI内容声明' });
          await humanDelay(700, 1200, STEP);
          d = { ok: true, picked: opt.text };
        }
      }
    }
    if (d.ok) {
      log(STEP, 'AI 声明：' + d.picked);
      if (fieldsReport) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true, d.picked);
    } else {
      warn(STEP, '微博头条文章编辑器与发布设置区已无 AI 声明入口（R17-B O-1），如实跳过：' + (d.why || 'platform_unavailable'));
      if (fieldsReport) fieldsReport.unverified('ai_generated', job?.field_sources?.ai_generated || 'args', true, 'platform_unavailable_o1');
    }
  } else if (fieldsReport) {
    if (explicitAi === false) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
    else fieldsReport.skippedUnset('ai_generated', 'platform_unavailable_o1');
  }

  // ── Wave 4A: 专栏 / 仅粉丝阅读全文 / 设置推荐文章（R17-B：严格 skip-unset）───
  const wantColumn = args.column !== undefined ? args.column : job?.fields?.column;
  if (wantColumn === undefined || wantColumn === null || (Array.isArray(wantColumn) ? wantColumn.length === 0 : String(wantColumn).trim() === '')) {
    if (fieldsReport) fieldsReport.skippedUnset('column', 'unset');
  } else {
    const cr = await setWeiboArticleColumns(page, wantColumn, { step: STEP });
    if (cr.ok) {
      if (fieldsReport) fieldsReport.applied('column', job?.field_sources?.column || 'args', wantColumn, cr.selected);
    } else {
      warn(STEP, `微博长文加入专栏未确认（${cr.reason}）`);
      if (fieldsReport) fieldsReport.unverified('column', job?.field_sources?.column || 'args', wantColumn, cr.reason);
    }
  }

  const wantFansOnly = args.fansOnlyRead !== undefined ? args.fansOnlyRead : job?.fields?.fans_only_read;
  if (wantFansOnly === undefined || wantFansOnly === null) {
    // 只读探测页面残留态（如旧草稿恢复导致「仅粉丝阅读全文」已勾，避免交接后人不知情）
    try {
      const pageChecked = await page.evaluate(() => {
        const hit = [...document.querySelectorAll('div.n-checkbox[role="checkbox"]')].find((cb) =>
          /仅粉丝阅读全文/.test(String((cb.parentElement || cb).textContent || ''))
        );
        return hit ? hit.getAttribute('aria-checked') === 'true' : false;
      });
      if (pageChecked) {
        warn(STEP, '微博长文「仅粉丝阅读全文」页面当前为已勾选态（疑似草稿恢复/默认），但投递单未设 fans_only_read（已保持 skipped_unset）—— 发布前请人工核对');
      }
    } catch {
      /* read-only probe best-effort */
    }
    if (fieldsReport) fieldsReport.skippedUnset('fans_only_read', 'unset');
  } else {
    const fr = await setWeiboArticleFansOnlyRead(page, Boolean(wantFansOnly), { step: STEP });
    if (fr.ok) {
      if (fieldsReport) fieldsReport.applied('fans_only_read', job?.field_sources?.fans_only_read || 'args', Boolean(wantFansOnly), fr.checked, fr.status);
    } else {
      warn(STEP, `微博长文仅粉丝阅读全文未确认（${fr.reason}）`);
      if (fieldsReport) fieldsReport.unverified('fans_only_read', job?.field_sources?.fans_only_read || 'args', Boolean(wantFansOnly), fr.reason);
    }
  }

  const wantRec = args.recommendArticle !== undefined ? args.recommendArticle : job?.fields?.recommend_article;
  if (wantRec === undefined || wantRec === null) {
    if (fieldsReport) fieldsReport.skippedUnset('recommend_article', 'unset');
  } else {
    const rr = await setWeiboArticleRecommend(page, Boolean(wantRec), { step: STEP });
    if (rr.ok) {
      if (fieldsReport) fieldsReport.applied('recommend_article', job?.field_sources?.recommend_article || 'args', Boolean(wantRec), rr.enabled, rr.status);
    } else {
      warn(STEP, `微博长文推荐文章未确认（${rr.reason}）`);
      if (fieldsReport) fieldsReport.unverified('recommend_article', job?.field_sources?.recommend_article || 'args', Boolean(wantRec), rr.reason);
    }
  }
}

export async function setWeiboArticleColumns(page, columnInput, { step = PLATFORM, timeoutMs = 3000 } = {}) {
  const wantedList = (Array.isArray(columnInput) ? columnInput : [columnInput])
    .map((x) => String(x || '').trim())
    .filter(Boolean);
  if (!wantedList.length) return { ok: false, status: 'unverified', reason: 'column_empty', selected: [] };

  const locateAdd = () =>
    page
      .evaluate(() => {
        const el = [...document.querySelectorAll('div.column-add')].find((x) => {
          const r = x.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (!el) return null;
        el.scrollIntoView && el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);

  const openCk = await clickVerified(page, {
    locate: locateAdd,
    want: { texts: ['加入专栏'], contains: true },
    center: true,
    settleMs: 120,
    label: '打开微博加入专栏弹窗',
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const el = document.querySelector('div.column-add');
          if (el) el.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
  if (!openCk.ok) return { ok: false, status: 'unverified', reason: `column_trigger_not_found:${openCk.why || 'unknown'}`, selected: [] };

  const dialogOpen = await waitFor(
    async () =>
      page
        .evaluate(() =>
          [...document.querySelectorAll('div.n-dialog')].some((d) => {
            const r = d.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && /加入专栏/.test(d.textContent || '');
          })
        )
        .catch(() => false),
    { timeout: timeoutMs, interval: 150, step }
  ).catch(() => false);
  if (!dialogOpen) return { ok: false, status: 'unverified', reason: 'column_dialog_not_opened', selected: [] };

  const closeDialogBtn = async (btnText) =>
    clickVerified(page, {
      locate: () =>
        page
          .evaluate((txt) => {
            const dlg = [...document.querySelectorAll('div.n-dialog')].find(
              (d) => d.getBoundingClientRect().width > 0 && /加入专栏/.test(d.textContent || '')
            );
            if (!dlg) return null;
            const btn = [...dlg.querySelectorAll('button')].find(
              (b) => b.getBoundingClientRect().width > 0 && String(b.textContent || '').replace(/\s+/g, '') === txt
            );
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          }, btnText)
          .catch(() => null),
      want: { texts: [btnText], contains: true },
      center: true,
      settleMs: 100,
      label: `加入专栏弹窗-${btnText}`,
      fallback: {
        dom: () =>
          page.evaluate((txt) => {
            const dlg = [...document.querySelectorAll('div.n-dialog')].find((d) => /加入专栏/.test(d.textContent || ''));
            const btn = dlg && [...dlg.querySelectorAll('button')].find((b) => String(b.textContent || '').replace(/\s+/g, '') === txt);
            if (btn) btn.click();
          }, btnText),
      },
      log: (_t, m) => log(step, m),
    });

  const compact = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  const missing = [];
  const toggled = [];

  for (const name of wantedList) {
    const info = await page
      .evaluate((target) => {
        const dlg = [...document.querySelectorAll('div.n-dialog')].find(
          (d) => d.getBoundingClientRect().width > 0 && /加入专栏/.test(d.textContent || '')
        );
        if (!dlg) return null;
        const boxes = [...dlg.querySelectorAll('div.n-checkbox[role="checkbox"]')];
        const hit = boxes.find((cb) => {
          const row = cb.parentElement || cb;
          const lbl = String(row.textContent || '').replace(/\s+/g, '').toLowerCase();
          return lbl === target || lbl.includes(target);
        });
        if (!hit) return null;
        const r = hit.getBoundingClientRect();
        return {
          checked: hit.getAttribute('aria-checked') === 'true',
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 14),
          h: Math.max(r.height, 14),
        };
      }, compact(name))
      .catch(() => null);

    if (!info) {
      missing.push(name);
      continue;
    }
    if (!info.checked) {
      const ck = await clickVerified(page, {
        locate: async () => info,
        want: { attr: { role: 'checkbox' } },
        center: true,
        settleMs: 100,
        label: `勾选专栏:${name}`,
        fallback: {
          dom: () =>
            page.evaluate((target) => {
              const dlg = [...document.querySelectorAll('div.n-dialog')].find((d) => /加入专栏/.test(d.textContent || ''));
              if (!dlg) return;
              const hit = [...dlg.querySelectorAll('div.n-checkbox[role="checkbox"]')].find((cb) => {
                const lbl = String((cb.parentElement || cb).textContent || '').replace(/\s+/g, '').toLowerCase();
                return lbl === target || lbl.includes(target);
              });
              if (hit) hit.click();
            }, compact(name)),
        },
        log: (_t, m) => log(step, m),
      });
      if (!ck.ok) {
        missing.push(name);
        continue;
      }
      toggled.push(name);
    }
  }

  if (missing.length) {
    await closeDialogBtn('取消').catch(() => {});
    return { ok: false, status: 'unverified', reason: `column_not_found:${missing.join(',')}`, missing, selected: [] };
  }

  await closeDialogBtn('确认');
  const readList = await waitFor(
    async () => {
      const state = await page
        .evaluate(() => {
          const dlgStill = [...document.querySelectorAll('div.n-dialog')].some(
            (d) => d.getBoundingClientRect().width > 0 && /加入专栏/.test(d.textContent || '')
          );
          const items = [...document.querySelectorAll('ul.column-list li')]
            .map((li) => String(li.textContent || '').trim())
            .filter(Boolean);
          return !dlgStill ? { closed: true, items } : null;
        })
        .catch(() => null);
      return state;
    },
    { timeout: timeoutMs, interval: 150, step }
  ).catch(() => null);

  if (!readList?.closed) {
    return { ok: false, status: 'unverified', reason: 'column_dialog_still_open', selected: [] };
  }
  const allPresent = wantedList.every((w) => readList.items.some((li) => compact(li).includes(compact(w))));
  if (!allPresent) {
    return { ok: false, status: 'unverified', reason: 'column_readback_mismatch', selected: readList.items };
  }
  log(step, `加入专栏已确认 ✓：${readList.items.join(' / ')}`);
  return { ok: true, status: toggled.length ? 'applied' : 'already_matched', selected: readList.items };
}

export async function setWeiboArticleFansOnlyRead(page, desired, { step = PLATFORM } = {}) {
  const want = Boolean(desired);
  const readState = () =>
    page
      .evaluate(() => {
        const boxes = [...document.querySelectorAll('div.n-checkbox[role="checkbox"]')];
        const hit = boxes.find((cb) => {
          const row = cb.parentElement || cb;
          return /仅粉丝阅读全文/.test(String(row.textContent || ''));
        });
        if (!hit) return { found: false, checked: false };
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return {
          found: true,
          checked: hit.getAttribute('aria-checked') === 'true',
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.max(r.width, 14),
          h: Math.max(r.height, 14),
        };
      })
      .catch(() => ({ found: false, checked: false }));

  const before = await readState();
  if (!before.found) return { ok: false, status: 'unverified', reason: 'fans_only_read_not_found' };
  if (before.checked === want) {
    return { ok: true, status: 'already_matched', checked: before.checked };
  }

  const ck = await clickVerified(page, {
    locate: async () => before,
    want: { attr: { role: 'checkbox' } },
    center: true,
    settleMs: 120,
    label: `切换仅粉丝阅读全文=${want}`,
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const hit = [...document.querySelectorAll('div.n-checkbox[role="checkbox"]')].find((cb) =>
            /仅粉丝阅读全文/.test(String((cb.parentElement || cb).textContent || ''))
          );
          if (hit) hit.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
  if (!ck.ok) return { ok: false, status: 'unverified', reason: `fans_only_read_click_failed:${ck.why || 'unknown'}` };

  const after = await readState();
  if (after.found && after.checked === want) {
    log(step, `仅粉丝阅读全文=${after.checked} ✓`);
    return { ok: true, status: 'toggled', checked: after.checked };
  }
  return { ok: false, status: 'unverified', reason: 'fans_only_read_readback_mismatch', checked: after.checked };
}

export async function setWeiboArticleRecommend(page, desired, { step = PLATFORM, timeoutMs = 3000 } = {}) {
  const want = Boolean(desired);
  const locateTrig = () =>
    page
      .evaluate(() => {
        const hit = [...document.querySelectorAll('div.flex.items-center.gap-6px.cursor-pointer.mb-5, div, button')]
          .find((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && String(el.textContent || '').trim() === '设置推荐文章';
          });
        if (!hit) return null;
        hit.scrollIntoView && hit.scrollIntoView({ block: 'center' });
        const r = hit.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);

  const openCk = await clickVerified(page, {
    locate: locateTrig,
    want: { texts: ['设置推荐文章'], contains: true },
    center: true,
    settleMs: 120,
    label: '打开设置推荐文章弹窗',
    fallback: {
      dom: () =>
        page.evaluate(() => {
          const hit = [...document.querySelectorAll('div.flex.items-center.gap-6px.cursor-pointer.mb-5, div, button')].find(
            (el) => String(el.textContent || '').trim() === '设置推荐文章'
          );
          if (hit) hit.click();
        }),
    },
    log: (_t, m) => log(step, m),
  });
  if (!openCk.ok) return { ok: false, status: 'unverified', reason: `recommend_trigger_not_found:${openCk.why || 'unknown'}` };

  const readDlg = () =>
    page
      .evaluate(() => {
        const dlg = [...document.querySelectorAll('div.n-dialog')].find(
          (d) => d.getBoundingClientRect().width > 0 && /设置推荐文章/.test(d.textContent || '')
        );
        if (!dlg) return { open: false, btnText: '', btnRect: null };
        const toggleBtn = [...dlg.querySelectorAll('button.n-button--small-type, button')].find((b) => {
          const t = String(b.textContent || '').replace(/\s+/g, '');
          return (t === '开启' || t === '关闭') && b.getBoundingClientRect().width > 0;
        });
        if (!toggleBtn) return { open: true, btnText: '', btnRect: null };
        const r = toggleBtn.getBoundingClientRect();
        return { open: true, btnText: String(toggleBtn.textContent || '').replace(/\s+/g, ''), btnRect: { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } };
      })
      .catch(() => ({ open: false, btnText: '', btnRect: null }));

  const dlgState = await waitFor(
    async () => {
      const s = await readDlg();
      return s.open ? s : null;
    },
    { timeout: timeoutMs, interval: 150, step }
  ).catch(() => null);
  if (!dlgState) return { ok: false, status: 'unverified', reason: 'recommend_dialog_not_opened' };

  const closeWith = (txt) =>
    clickVerified(page, {
      locate: () =>
        page
          .evaluate((t) => {
            const dlg = [...document.querySelectorAll('div.n-dialog')].find(
              (d) => d.getBoundingClientRect().width > 0 && /设置推荐文章/.test(d.textContent || '')
            );
            const btn = dlg && [...dlg.querySelectorAll('button')].find((b) => b.getBoundingClientRect().width > 0 && String(b.textContent || '').replace(/\s+/g, '') === t);
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
          }, txt)
          .catch(() => null),
      want: { texts: [txt], contains: true },
      center: true,
      settleMs: 100,
      label: `设置推荐文章-${txt}`,
      fallback: {
        dom: () =>
          page.evaluate((t) => {
            const dlg = [...document.querySelectorAll('div.n-dialog')].find((d) => /设置推荐文章/.test(d.textContent || ''));
            const btn = dlg && [...dlg.querySelectorAll('button')].find((b) => String(b.textContent || '').replace(/\s+/g, '') === t);
            if (btn) btn.click();
          }, txt),
      },
      log: (_t, m) => log(step, m),
    });

  if (!dlgState.btnRect || !dlgState.btnText) {
    await closeWith('取消').catch(() => {});
    return { ok: false, status: 'unverified', reason: 'recommend_toggle_button_not_found' };
  }

  // button shows action: 「开启」 means currently disabled, 「关闭」 means currently enabled
  const currentlyEnabled = dlgState.btnText === '关闭';
  if (currentlyEnabled === want) {
    await closeWith('取消').catch(() => {});
    return { ok: true, status: 'already_matched', enabled: currentlyEnabled };
  }

  const toggleCk = await clickVerified(page, {
    locate: async () => dlgState.btnRect,
    want: { texts: [dlgState.btnText], contains: true },
    center: true,
    settleMs: 120,
    label: `切换推荐文章=${want}`,
    fallback: {
      dom: () =>
        page.evaluate((t) => {
          const dlg = [...document.querySelectorAll('div.n-dialog')].find((d) => /设置推荐文章/.test(d.textContent || ''));
          const btn = dlg && [...dlg.querySelectorAll('button')].find((b) => String(b.textContent || '').replace(/\s+/g, '') === t);
          if (btn) btn.click();
        }, dlgState.btnText),
    },
    log: (_t, m) => log(step, m),
  });
  if (!toggleCk.ok) {
    await closeWith('取消').catch(() => {});
    return { ok: false, status: 'unverified', reason: `recommend_toggle_click_failed:${toggleCk.why || 'unknown'}` };
  }

  const after = await readDlg();
  const afterEnabled = after.btnText === '关闭';
  await closeWith(afterEnabled === want ? '确认' : '取消').catch(() => {});
  if (afterEnabled === want) {
    log(step, `设置推荐文章=${afterEnabled} ✓`);
    return { ok: true, status: 'toggled', enabled: afterEnabled };
  }
  return { ok: false, status: 'unverified', reason: 'recommend_readback_mismatch', enabled: afterEnabled };
}

// ⚠ 导入即跑是平台脚本的惯例；验证脚本先置 globalThis.__OP_NO_AUTORUN = true → 这里只导函数、不跑填单
(globalThis.__OP_NO_AUTORUN ? null : runLongformBrowser({
  platform: PLATFORM,
  url: EDITOR_URL,
  stalePattern: 'card\\.weibo\\.com',
  editorSel: EDITOR_SEL,
  titlePh: TITLE_PH,
  publishTexts: PUBLISH_TEXTS,
  openEditor,
  pasteBody,
  onAfterBody: afterBody,
}).catch((e) => {
  console.error('❌ ' + (e && e.message ? e.message : e));
  if (e && e.stack && process.env.EGO_DEBUG) console.error(e.stack);
  process.exitCode = 1;
}));
