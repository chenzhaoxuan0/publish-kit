#!/usr/bin/env node
// 06_tools/md-to-zhihu-html.mjs — Markdown → **知乎专栏语义化 HTML**
//
// ── 为什么要有这个（而不是复用 md-to-wechat-html）──────────────────────────
//   公众号那套 HTML 是**微信专属排版**：根节点一个 <section>、每个段落一个
//   带 inline style 的 <p>、标题也是 <p>（靠字号/加粗/左边框伪装的标题）。
//   → 粘进知乎专栏编辑器，编辑器会把 style 全剥掉 → **标题层级全部塌成普通段落**，
//     「周报 / level1 / level2 / level3」这种结构在长文章里就没了。
//   → 知乎编辑器吃的是**语义标签**：<h2> <h3> <p> <pre><code> <ul> <blockquote>
//     <table> <img> → 粘进去就是标题、代码块、列表、引用块、表格。
//
// ── 与公众号转换器的关系 ──────────────────────────────────────────────────
//   **解析层复用**（parseMarkdown / parseInline / verifyCompleteness 全部来自
//   md-to-wechat-html.mjs）→ 只有「渲染层」分家。公众号那条链路一行没动，
//   已进草稿箱的稿子不受影响。
//
// ── 差异一览 ─────────────────────────────────────────────────────────────
//   公众号版                      知乎版
//   ────────────────────────      ──────────────────────────────────
//   <section style="...">        无外壳（编辑器自带排版）
//   <p style="...">              <p>（无 style）
//   <p style="字号/加粗">         <h2> / <h3>（真标题）
//   <section 深色底 + <br>       <pre><code>（编辑器自带代码块）
//   <span data-layout-text>•     <ul><li>（真列表）
//   <section 引用卡片>            <blockquote>（真引用）
//   <table> + <td style>        <table> + <th>/<td>（无 style）
//
// ── 红线 ────────────────────────────────────────────────────────────────
//   · 只做**格式转换**，一个字都不改（逐字校验用 verifyCompleteness 兜着）。
//   · 正文图只改**路径**（相对 media-longform/img-NN.jpg），不缩不裁不压。
//
// 用法：
//   node 06_tools/md-to-zhihu-html.mjs --in <md> --out <html> --title "标题"

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMarkdown, parseInline, verifyCompleteness } from './md-to-wechat-html.mjs';

/** 知乎专栏编辑器承载上限（编辑器侧 ~10 万字符） */
export const ZHIHU_CONTENT_MAX = 100000;

const charLen = (s) => [...String(s ?? '')].length;

// ── 参考文献节去裸网址（2026-12-08）────────────────────────────────────────
//   口径与上游文章工具库的 stripRefUrls 保持一致（只读对齐，不抄上游代码）：
//   · 只动文末「## 参考文献」这一节 —— 从该二级标题起，到下一个同级或更高级标题止
//   · **条目照列，网址不印**；正文里的网址一概不碰（那是别的门禁管的事）
//   · [文字](链接) 不碰（那种写法本来就只印文字）
//
//   为什么长文线要这个：上游母本的参考文献节每条末尾带网址（如
//   「[30] 新浪体育. …  https://sports.sina.cn/…」）→ 转成正文后是**一长串裸 URL**，
//   铺在知乎 / 微博 / B站正文末尾，观感差。小红书长图那边上游已有 --no-ref-urls，
//   这里让长文正文用同一口径。
//   ⚠ 公众号**不走这里**（wechat-html 自带一套：外链转上标 [n] + 文末「参考资料」区，
//   微信自家链接仍可点）—— 公众号那套更合规，不动。
const REF_URL = /[ \t]*(?<!\()https?:\/\/(?:[^\s\u3000-\u303f\uff01-\uff60]*[^\s\u3000-\u303f\uff01-\uff60.,;:!?])?/g;

export function stripRefUrls(md) {
  const text = String(md ?? '');
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const removed = [];
  let inRefs = false;
  let changed = false;
  const out = lines.map((line) => {
    const t = line.trim();
    if (/^##\s+参考文献\s*#*\s*$/.test(t)) { inRefs = true; return line; }
    if (inRefs && /^#{1,2}\s/.test(t)) inRefs = false;
    if (!inRefs || !line.includes('http')) return line;
    const n = (/^\s*(?:[-*+•]\s+)?\[(\d+)\]/.exec(line) || [])[1] || '';
    const stripped = line.replace(REF_URL, (m) => {
      removed.push({ n, url: m.trim() });
      changed = true;
      return '';
    });
    return stripped.trimEnd();
  });
  return { md: changed ? out.join('\n') : text, removed };
}
const stripWs = (s) => String(s ?? '').replace(/\s+/g, '');
const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
const normTitle = (s) => String(s ?? '').replace(/[\s\u200B\uFEFF]+/g, '');

/** 行内 token → HTML（语义标签，无 style） */
function inlineHtml(tokens, ctx) {
  return tokens
    .map((tk) => {
      switch (tk.t) {
        case 'text':
          return esc(tk.raw);
        case 'code':
          return '<code>' + esc(tk.text) + '</code>';
        case 'strong':
          return '<strong>' + inlineHtml(tk.children, ctx) + '</strong>';
        case 'em':
          return '<em>' + inlineHtml(tk.children, ctx) + '</em>';
        case 'link':
          // ⚠ 公众号那套把非 mp 链接改成「上标 [n] + 文末参考资料」（微信内链限制）。
          //   知乎允许正文外链 → 这里**照常渲染成 a 标签**。
          return '<a href="' + escAttr(tk.url) + '">' + inlineHtml(tk.children, ctx) + '</a>';
        case 'image':
          return imageHtml(tk, ctx);
        case 'br':
          return '<br>';
        default:
          return '';
      }
    })
    .join('');
}

/** 图片按出现顺序编号 → <imgPrefix>/img-NN.jpg（与公众号转换器同名，下游取件口径一致） */
function imageHtml(tk, ctx) {
  const index = ctx.images.length + 1;
  const name = 'img-' + String(index).padStart(2, '0') + '.jpg';
  ctx.images.push({ index, name, src: tk.src, alt: tk.alt, rel: ctx.imgPrefix + '/' + name });
  return '<img src="' + escAttr(ctx.imgPrefix + '/' + name) + '" alt="' + escAttr(tk.alt) + '">';
}

/** 块列表 → 语义 HTML */
function renderBlocks(blocks, ctx) {
  const out = [];
  for (const b of blocks) {
    switch (b.type) {
      case 'heading': {
        const d = Math.min(Math.max(Number(b.depth) || 1, 1), 4);
        out.push('<h' + d + '>' + inlineHtml(parseInline(b.text, ctx), ctx) + '</h' + d + '>');
        break;
      }
      case 'para':
        out.push('<p>' + inlineHtml(parseInline(b.text, ctx), ctx) + '</p>');
        break;
      case 'code':
        // ⚠ 代码块用 <pre><code>：编辑器会认成代码块（可折叠、可横向滚动）。
        //   文本原样保留（转义后换行仍在）。
        out.push('<pre><code>' + esc(b.text) + '</code></pre>');
        break;
      case 'list': {
        const tag = b.ordered ? 'ol' : 'ul';
        const items = b.items
          .map((it) => '<li>' + inlineHtml(parseInline(it.text, ctx), ctx) + '</li>')
          .join('');
        out.push('<' + tag + '>' + items + '</' + tag + '>');
        break;
      }
      case 'figure': {
        const img = imageHtml({ src: b.src, alt: b.alt }, ctx);
        out.push(
          '<figure>' + img + (b.alt ? '<figcaption>' + esc(b.alt) + '</figcaption>' : '') + '</figure>'
        );
        break;
      }
      case 'quote':
        out.push('<blockquote>' + renderBlocks(b.children, ctx) + '</blockquote>');
        break;
      case 'hr':
        out.push('<hr>');
        break;
      case 'table': {
        const trs = b.rows
          .map((cells, ri) => {
            const tag = ri === 0 ? 'th' : 'td';
            return (
              '<tr>' +
              cells.map((c) => '<' + tag + '>' + inlineHtml(parseInline(c, ctx), ctx) + '</' + tag + '>').join('') +
              '</tr>'
            );
          })
          .join('');
        out.push('<table>' + trs + '</table>');
        break;
      }
      default:
        break;
    }
  }
  return out.join('\n');
}

/**
 * 块列表的**原始文字**（用于逐字校验）。
 * ⚠ 行内图片（段落里的图片语法）在渲染后是 <img>，**alt 不进可见文字**
 *   → 这里把整段图片语法删掉；独占一行的图片是 figure 块 → 它的 alt 是图注文字，保留。
 */
function rawTextOf(blocks) {
  const dropInlineImg = (s) => String(s ?? '').replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'code':
          return b.text;
        case 'heading':
        case 'para':
          return dropInlineImg(b.text);
        case 'figure':
          return b.alt;
        case 'list':
          return b.items.map((it) => dropInlineImg(it.text)).join('\n');
        case 'quote':
          return rawTextOf(b.children);
        case 'table':
          return b.rows.map((r) => dropInlineImg(r.join(''))).join('\n');
        default:
          return '';
      }
    })
    .join('\n');
}

/**
 * Markdown → 知乎专栏 HTML。
 * @returns {{ok:boolean, html:string, chars:number, textChars:number, images:Array,
 *            droppedTitleHeadings:string[], warnings:string[], errors:string[], completeness:object}}
 */
export function convertZhihu({
  md,
  title = '',
  imgPrefix = 'media-longform',
  maxChars = ZHIHU_CONTENT_MAX,
  verify = true,
  // ⚠ 2026-12-08：这个渲染函数现在**不止**服务知乎（微博/抖音/头条长文共用同一份
  //   语义 HTML）→ 超限报错时要说清是哪个平台的上限，别一律写「知乎」。
  limitLabel = '知乎专栏编辑器',
}) {
  const warnings = [];
  const errors = [];
  // ── 参考文献节去裸网址（2026-12-08）──────────────────────────────────────
  //   逐字校验（verifyCompleteness）比的是**去掉网址之后**的正文 ——
  //   所以这里先去网址、再解析，校验口径跟着一起走，不会误报「掉字」。
  const stripped = stripRefUrls(md);
  if (stripped.removed.length) {
    warnings.push(
      '文末「参考文献」节的 ' + stripped.removed.length +
        ' 条网址已隐去（条目照列）—— 裸 URL 铺在正文末尾观感差，公众号那边另有可点的「参考资料」区'
    );
  }
  let blocks = parseMarkdown(stripped.md);

  // 开头与标题重复的 H1 不进正文（标题栏已经显示它）
  const dropped = [];
  if (title) {
    while (
      blocks.length &&
      blocks[0].type === 'heading' &&
      blocks[0].depth === 1 &&
      normTitle(blocks[0].text) === normTitle(title)
    ) {
      dropped.push(blocks[0].text);
      blocks.shift();
    }
  }

  const ctx = { images: [], footnotes: [], imgPrefix };
  const html = renderBlocks(blocks, ctx);

  const chars = charLen(html);
  if (chars > maxChars) {
    errors.push(
      '渲染后 ' + chars + ' 字符，超过' + limitLabel + '上限 ' + maxChars +
        '（长文平台不分期：不截断、不切片 → 停下处理）'
    );
  }
  if (blocks.some((b) => b.type === 'code' && !b.closed)) {
    warnings.push('有代码围栏没有闭合（到文末都没等到收尾的三反引号）—— 按代码块排到文末，请核对原文');
  }
  if (blocks.some((b) => b.type === 'list' && b.nested)) {
    warnings.push('有嵌套列表：按一级列表排（层级压平，文字不丢）');
  }
  const guard = html.match(/undefined|NaN|\[object Object\]/);
  if (guard) {
    warnings.push('正文含「' + guard[0] + '」—— 教程正文里出现它属正常内容，需要人工判断怎么处理');
  }

  const completeness = verify
    ? verifyCompleteness({ blocks, html, rawText: rawTextOf(blocks) })
    : { ok: true, skipped: true };
  if (!completeness.ok) errors.push('逐字校验没过：' + completeness.why);

  return {
    ok: errors.length === 0,
    html,
    chars,
    textChars: stripWs(rawTextOf(blocks)).length,
    images: ctx.images,
    droppedTitleHeadings: dropped,
    warnings,
    errors,
    completeness,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--in') out.in = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--title') out.title = argv[++i];
  }
  return out;
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.in || !a.out) {
    console.error('用法：node 06_tools/md-to-zhihu-html.mjs --in <md> --out <html> [--title "标题"]');
    process.exitCode = 1;
    return;
  }
  const md = fs.readFileSync(a.in, 'utf8');
  const r = convertZhihu({ md, title: a.title || '' });
  if (!r.ok) {
    console.error('转换没过：' + r.errors.join('；'));
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(path.dirname(a.out), { recursive: true });
  fs.writeFileSync(a.out, r.html, 'utf8');
  console.log('写出 ' + a.out + '（' + r.chars + ' 字符 / 可见 ' + r.textChars + ' 字）');
  for (const w of r.warnings) console.log('⚠ ' + w);
  for (const d of r.droppedTitleHeadings) console.log('· 开头与标题重复的 H1 未进正文：「' + d + '」');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
