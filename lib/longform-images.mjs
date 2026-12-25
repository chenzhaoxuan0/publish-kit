// lib/longform-images.mjs — 长文线浏览器通道的**共用件**（TipTap / ProseMirror 系编辑器）
//
// ── 覆盖哪些平台 ──────────────────────────────────────────────────────
//   weibo-article（微博长文 · 头条文章）
//   douyin-article（抖音长文 · 文章）
//   toutiao-article（今日头条长文 · 图文）
//
//   这三个的编辑器都是富文本编辑器（TipTap / ProseMirror），行为高度同构，
//   所以下面这四件事**抄三份必然漂移** → 抽在这里：
//     ① 正文图**本地路径 → data URI** 内联（编辑器不认本机相对路径 → 图必挂）
//     ② 图进不去时**不整篇失败**（文字完整 → 退化成只贴文字 + 告警指路人工补图）
//     ③ **AI 声明**勾选（各平台文案不同，但勾选动作同构；纪律 5：AI 内容主动标识，默认开）
//     ④ **业务字段探测**（专栏 / 合集 / 频道 → 找到就报告，**绝不替用户猜**）
//
// ⚠ **zhihu-article（知乎专栏文章）不在这里，也不许改用这里的 ①②**（2026-12-21 实测定案）：
//   知乎编辑器是 Draft.js，把非 http(s) 的 <img>（含 data URI）当场换成「图片导入失败」占位图，
//   而缺图的双语长文不能交出去。知乎的正文图走 platforms/zhihu-article.mjs
//   （预传取址 → 撤销清空 → 带地址整篇粘贴；图不合格 = 整单失败），坑位见 references/platforms/zhihu-article.md。
//
// ── 红线 ──────────────────────────────────────────────────────────────
//   · 绝不点「发布 / 发送 / 发表 / 预览并发布 / 下一步」。
//   · 业务字段（专栏 / 合集 / 领域 / 频道）只探测不选择。

import fs from 'node:fs';
import path from 'node:path';
import { pasteHtml, readEditorState } from './paste-html.mjs';
import { log, warn } from './runtime.mjs';

/**
 * 把正文里的**本地图片**（相对路径，如 media-longform/img-01.jpg）内联成 data URI。
 *
 * 为什么必须内联：编辑器的页面域名跟本机文件系统没有任何关系，
 *   相对路径 media-longform/img-01.jpg 会被解析成站点上的相对地址 → 图必挂。
 *   外链图（http/https）编辑器会自己接管，但**本机相对路径它不收**。
 *
 * ⚠ 尺寸/压缩一概不动（红线：只改路径，不缩不裁不压）。
 *
 * @param {string} html
 * @param {string|string[]} baseDirs 相对路径的候选基准目录（按顺序试）
 * @returns {{html:string, images:Array}}
 */
export function inlineLocalImages(html, baseDirs) {
  const images = [];
  const dirs = (Array.isArray(baseDirs) ? baseDirs : [baseDirs]).filter(Boolean);
  const out = String(html || '').replace(
    /(<img\b[^>]*?\bsrc=")([^"]+)(")/g,
    (m, a, src, b) => {
      const s = String(src || '').trim();
      if (!s || /^(https?:|data:|blob:)/i.test(s)) return m; // 外链 / 已内联 → 不动
      // ⚠ **相对路径的基准不止一个**：正文 HTML 放在 <投递单>/body/<slot>.html，
      //   但它里面的图是 media-longform/img-NN.jpg —— 相对**投递单根目录**写的。
      //   只按 body/ 找 → 「文件不在」→ 图没内联 → 编辑器加载不出来。
      let file = '';
      for (const d of dirs) {
        const cand = path.resolve(d, s);
        if (fs.existsSync(cand)) {
          file = cand;
          break;
        }
        // 兼容 md→html 统一写 .jpg 但投递单 media-longform/ 实为 .png/.jpeg/.webp 的场景
        const parsed = path.parse(cand);
        for (const altExt of ['.png', '.jpg', '.jpeg', '.webp', '.gif']) {
          if (altExt === parsed.ext.toLowerCase()) continue;
          const alt = path.join(parsed.dir, parsed.name + altExt);
          if (fs.existsSync(alt)) {
            file = alt;
            break;
          }
        }
        if (file) break;
      }
      if (!file) {
        images.push({ src: s, ok: false, why: '本地件不在（试过：' + dirs.join(' / ') + '）' });
        return m;
      }
      const ext = path.extname(file).toLowerCase();
      const mime =
        ext === '.png' ? 'image/png' :
        ext === '.gif' ? 'image/gif' :
        ext === '.webp' ? 'image/webp' :
        'image/jpeg';
      const b64 = fs.readFileSync(file).toString('base64');
      images.push({ src: s, ok: true, bytes: b64.length, file });
      return a + 'data:' + mime + ';base64,' + b64 + b;
    }
  );
  return { html: out, images };
}

/**
 * 长文正文的**标准填充流程**：内联本地图 → 粘 → 回读 → 图没进去就退化成只贴文字。
 *
 * @returns {{ok:boolean, state:object, images:Array, degraded:boolean}}
 */
export async function pasteLongformBody(page, o = {}) {
  const STEP = o.step || 'body';
  const html = String(o.html || '');
  const baseDirs = o.baseDirs || [];
  const inlined = inlineLocalImages(html, baseDirs);
  for (const im of inlined.images) {
    if (im.ok) {
      log(STEP, '正文图内联成 data URI：' + im.src + '（' + Math.round(im.bytes / 1024) + ' KB）');
    } else {
      warn(STEP, '正文图找不到本地件：' + im.src + '（' + im.why + '）→ 图会挂');
    }
  }

  const paste = async (h) =>
    pasteHtml(page, o.editorSel, h, {
      expectChars: o.expectChars,
      // 图的判定交给下面自己判（要区分「节点在」与「图加载出来了」）
      expectImgs: 0,
      log: (m) => log(STEP, m),
      warn: (m) => warn(STEP, m),
    });

  let r = await paste(inlined.html);
  if (!r.ok) {
    throw new Error(
      '正文没粘进去（三条策略全试过）：\n' +
        (r.tried || []).map((x) => '  · ' + x).join('\n') +
        '\n  当前状态：' + JSON.stringify(r.state) +
        '\n  → 请人工在 ego lite 窗口里看一眼编辑器，判断是选择器变了还是平台不收 HTML 粘贴'
    );
  }

  const expectImgs = Number(o.expectImgs || 0);
  let st = r.state;
  if (expectImgs && (st.imgs < expectImgs || st.imgsLoaded < expectImgs)) {
    // R11（R10 gif-format-report §3.6）：data URI 粘入后，平台（头条实测 ~10s）会把
    // <img> 换成平台 CDN 地址 —— 换轨瞬间 naturalWidth 归零重载，旧口径会在这个窗口
    // 误判「图没进去」退化成只贴文字（图全丢）。轮询给转存/重载留窗口，再判退化。
    for (let i = 0; i < 8 && (st.imgs < expectImgs || st.imgsLoaded < expectImgs); i++) {
      await new Promise((res) => setTimeout(res, 1500));
      st = (await readEditorState(page, Array.isArray(o.editorSel) ? o.editorSel[0] : o.editorSel)) || st;
    }
    log(STEP, `图加载轮询后：图 ${st.imgs} 张（已加载 ${st.imgsLoaded}，期望 ${expectImgs}）`);
  }
  if (!expectImgs || (st.imgs >= expectImgs && st.imgsLoaded >= expectImgs)) {
    log(STEP, '正文已粘入：' + st.chars + ' 字，图 ' + st.imgs + ' 张（已加载 ' + st.imgsLoaded + '）');
    return { ok: true, state: st, images: inlined.images, degraded: false };
  }

  // 图没进去 → 退化成只贴文字（**文字是完整的**，文章仍能发）
  const local = inlined.images.filter((i) => i.ok).map((i) => i.file);
  warn(
    STEP,
    '编辑器没收下正文图（图节点 ' + st.imgs + ' / 期望 ' + expectImgs +
      '，已加载 ' + st.imgsLoaded + '）→ 改成只贴文字；**图请人工插**，本地件：' +
      (local.join('、') || (inlined.images.length ? inlined.images.map((i) => i.src).join('、') : '（正文里没有图）'))
  );
  const noImg = inlined.html.replace(/<img\b[^>]*>/g, '');
  const r2 = await paste(noImg);
  if (!r2.ok) {
    throw new Error(
      '正文没粘进去（三条策略全试过）：\n' +
        (r2.tried || []).map((x) => '  · ' + x).join('\n') +
        '\n  → 请人工在 ego lite 窗口里看一眼编辑器'
    );
  }
  return { ok: true, state: r2.state, images: inlined.images, degraded: true };
}

/**
 * 找一个**可点的叶子元素**（文案精确匹配）→ 返回坐标。
 *
 * ⚠ 精确匹配时**必须限定叶子元素**：外层容器常常也含同样的文字，
 *    不限定就会命中容器（点它什么也不发生）。
 */
export function findLeafByText(page, texts, o = {}) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('div[role=button]'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
        ...document.querySelectorAll('li'),
        ...document.querySelectorAll('label'),
        ...document.querySelectorAll('div'),
      ];
      for (const t of list) {
        const hits = els.filter((e) => {
          if (e.children.length > 0) return false; // 只认叶子
          if ((e.textContent || '').trim() !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 10 && r.height > 5;
        });
        if (!hits.length) continue;
        // 同文案有多个 → 取**面积最小**的（外围容器更大）
        hits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        hits[0].scrollIntoView({ block: 'center', inline: 'center' });
        const r = hits[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
      }
      return null;
    }, texts)
    .catch(() => null);
}

/**
 * 找一个**文案完全匹配**的元素（**允许有子元素**）→ 面积最小者。
 *
 * 为什么另有一个：封面入口（「设置封面」）这类标签里包着图标 + 文字，
 *   它不是叶子元素 → findLeafByText 找不到它。
 *   同文案有多个时取**面积最小**的（外围容器更大，点它没用）。
 */
export function findSmallestByText(page, texts) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('label'),
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
        ...document.querySelectorAll('div'),
        ...document.querySelectorAll('li'),
      ];
      for (const t of list) {
        const hits = els.filter((e) => {
          if ((e.textContent || '').trim() !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 6 && r.height > 6;
        });
        if (!hits.length) continue;
        hits.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        hits[0].scrollIntoView({ block: 'center', inline: 'center' });
        const r = hits[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
      }
      return null;
    }, texts)
    .catch(() => null);
}

/**
 * AI 声明：按**文案**勾选（各平台措辞不同，动作同构）。
 *
 * 已知文案：
 *   知乎 —— 「包含 AI 辅助创作 作者对内容负责」（走下拉，见 zhihu-article.mjs）
 *   头条 —— 「引用AI」
 *   抖音 / 微博 —— 文案待实测 → 传 texts 候选；都找不到就**跳过 + 告警**（不猜）
 *
 * 纪律 5（AGENTS.md §三）：AI 写的文案、AI 生成的图片 → 主动标识，默认开。
 *
 * @param {object} page
 * @param {object} o
 * @param {string[]} [o.texts] 候选文案（精确子串）。不给则用 /AI/i 兜底。
 * @param {boolean} [o.required] 找不到时是否报错（默认 false → 只告警）
 * @returns {{ok:boolean, picked?:string, skipped?:boolean, why?:string}}
 */
export async function setAiDeclarationByText(page, o = {}) {
  const STEP = o.step || 'declare';
  const texts = (o.texts || []).map((t) => String(t));

  const hit = await page
    .evaluate((args) => {
      const { texts, useRe } = args;
      const re = useRe ? /AI/i : null;
      const textOk = (t) => {
        t = String(t || '').trim();
        if (!t) return false;
        return texts.length ? texts.some((x) => t.includes(x)) : re.test(t);
      };
      // ① 原生 checkbox（input[type=checkbox]）—— 文字取 label / 最近祖先容器
      for (const b of document.querySelectorAll('input[type=checkbox]')) {
        let txt = '';
        const lab = b.closest('label');
        if (lab) txt = lab.textContent || '';
        if (!txt && b.id) {
          const l2 = document.querySelector('label[for="' + b.id + '"]');
          if (l2) txt = l2.textContent || '';
        }
        if (!txt) {
          const wrap = b.closest('.byte-checkbox, .checkbot-item, label, div');
          if (wrap) txt = wrap.textContent || '';
        }
        if (!textOk(txt)) continue;
        // 坐标：勾选框本体常被 CSS 隐藏 → 取最近的**可见**祖先并先滚进视口
        let el = b;
        let r = b.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) {
          let p = b.parentElement;
          while (p) {
            const pr = p.getBoundingClientRect();
            if (pr.width > 6 && pr.height > 6) {
              el = p;
              r = pr;
              break;
            }
            p = p.parentElement;
          }
        }
        el.scrollIntoView({ block: 'center', inline: 'center' });
        r = el.getBoundingClientRect();
        const cls = String((el && el.className) || '');
        return {
          checked: !!b.checked || /checked|selected|active/i.test(cls),
          x: r.x + Math.min(r.width / 2, 14),
          y: r.y + r.height / 2,
          text: txt.trim().slice(0, 60),
        };
      }
      // ② 自绘勾选框（没有原生 input）—— 找**叶子**且带 checkbox 语义的元素
      for (const el of document.querySelectorAll('div, span, label, li')) {
        if (el.children.length > 0) continue;
        const t = (el.textContent || '').trim();
        if (!textOk(t)) continue;
        const cls = String(el.className || '') + ' ' + String((el.parentElement && el.parentElement.className) || '');
        if (!/check|switch|radio/i.test(cls)) continue;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        return {
          checked: /checked|selected|active/i.test(cls),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          text: t.slice(0, 60),
        };
      }
      return null;
    }, { texts, useRe: !texts.length })
    .catch(() => null);

  if (!hit) {
    const why = '页面上没找到 AI 声明选项（候选文案：' + (texts.join(' / ') || '含 AI 字样') + '）';
    if (o.required) throw new Error('[AI 声明] ' + why + ' —— 请人工勾选后再发布');
    warn(STEP, why + ' → 跳过（请人工在页面里勾）');
    return { ok: false, skipped: true, why };
  }
  if (hit.checked) {
    log(STEP, 'AI 声明已经是勾上的状态：「' + hit.text + '」');
    return { ok: true, picked: hit.text, alreadyChecked: true };
  }
  await page.mouse.click(hit.x, hit.y, { label: '勾选 AI 声明' });
  log(STEP, 'AI 声明已勾选：「' + hit.text + '」');
  return { ok: true, picked: hit.text };
}

/**
 * **业务字段探测**：找到就报告，**绝不替用户选**。
 *
 * 专栏 / 合集 / 领域 / 频道这类字段猜错会静默发到错的地方 →
 * 用户可能点发布都没发现（红线 3）。
 *
 * @returns {{found:boolean, text?:string}}
 */
export async function detectBusinessField(page, texts) {
  const hit = await findLeafByText(page, texts);
  return hit ? { found: true, text: hit.text } : { found: false };
}
