#!/usr/bin/env node
// 06_tools/md-to-wechat-html.mjs — Markdown → 公众号长文 HTML（**operation 内建转换器**）
//
// 为什么要有它（2026-12-04 用户决定 ①）：教程线的公众号长文上游只出 Markdown
//   （manuscript/gzh-article.md），而公众号 API 通道（wechat-article.mjs）只吃 HTML。
//   转换归属定在 operation（不要求上游改）→ 这个文件就是那份唯一实现。
//
// 它做什么：把 md 逐块转成**全内联样式**的 HTML，遵守 wechat-typesetting-cy 的
//   微信兼容硬约束（该技能的 references/wechat-compat.md）：
//     · 样式全写在 style="" 里，不出 <style> 块、不靠 class / id
//     · 标题不用 <h1>-<h6>（p + 内联样式）；列表不用 ul/ol/li（p + 序号 span）；
//       代码不用裸 <pre>/<code>（section + white-space:pre-wrap + 等宽字体）
//     · 不用 flex / grid / position / float / transform / 渐变 / 负 margin / calc / var
//     · 背景只用 background-color 实色（不写 #ffffff、不带 alpha）
//     · 图片 width:100%;height:auto;display:block，alt 作图注
//     · 外链不可点 → 正文上标 [n] + 文末「参考资料」纯文本（公众号自家链接保留可点）
//
// 内容纪律：**一字不改**。只转结构记号（md 语法），不润色、不删句、不调序；
//   版式自身带的可见文字（列表序号、参考资料标题、上标编号）一律放进独立元素并标
//   data-layout-text="true"。转换后自带逐字校验（见 verifyCompleteness），对不上就失败。
//
//   唯一的例外是**开头与标题重复的 H1**：给了 --title 时，正文最前面与标题同文
//   （忽略空白）的 H1 不进正文 —— 公众号标题栏已经显示它一遍，再排一遍就是重复三遍。
//   --keep-title-h1 可关掉；被去掉的行写进结果的 droppedTitleHeadings（不静默）。
//
// 两个体积闸门（公众号 draft/add 正文硬上限 2 万字符）：
//   · 样式刻意压短：根 <section> 统一字号/行距/字色，子元素只写自己多出来的那几条
//   · 渲染后字符数 > --max-chars → 失败（不截断、不分期 —— 长文平台不分期，红线 8）
//
// 用法：
//   node 06_tools/md-to-wechat-html.mjs --in <md> --out <html> [--title <标题>] [--accent <hex>]
//        [--base <期次根目录>] [--media-out <dir>] [--media-prefix media-longform]
//        [--max-chars 20000] [--keep-title-h1] [--no-verify]
//   末行打印 MD2GZH: {…}（机器可读）。退出码：0 = 成功 / 1 = 失败。
//
// 正文里的图片：![](相对路径) 按**出现顺序**归一成 <media-prefix>/img-01.jpg 起；
//   相对路径依次从 md 所在目录、--base（期次根目录）找；
//   给了 --media-out 就把本地图转成真正的 JPEG 写过去（convert-to-jpeg.ps1 ——
//   微信 media/uploadimg 的上传实现把 MIME 硬编码成 image/jpeg，PNG 直传有风险）。
//   https 外链原样保留（下游 wechat-article.mjs 会下载并转存微信图床）。
//
// ⚠️ 只读输入文件、只写 --out 与 --media-out；不联网、不碰台账、不碰上游。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));

/** 位图 → JPEG 的转码脚本（System.Drawing，Windows 自带，不引第三方依赖） */
export const CONVERT_PS1 = path.join(TOOLS, 'convert-to-jpeg.ps1');

/** 微信 draft/add 正文硬上限（官方口径 2 万字符；与 lib/longform.mjs 同值） */
export const WECHAT_CONTENT_MAX = 20000;

/** 微信正文图转码安全目标线（900KB），低于 API 硬上限 1MB（1048576 B，见 lib/wechat-api.mjs CONTENT_IMAGE_MAX_BYTES），预留约 148KB 余量 */
export const WECHAT_CONTENT_IMAGE_MAX = 900000;

/** 强调色默认值：默认品牌识别色 */
export const DEFAULT_ACCENT = '#B71C1C';

const charLen = (s) => [...String(s ?? '')].length;
const stripWs = (s) => String(s ?? '').replace(/\s+/g, '');
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
/** 标题比对口径：去掉所有空白（「把AI放进冰箱」与「把 AI 放进冰箱」算同一句） */
const normTitle = (s) => String(s ?? '').replace(/[\s\u200B\uFEFF]+/g, '');
const isWs = (c) => c === '' || /\s/.test(c);
const isPunct = (c) =>
  c !== '' && /^[!-/:-@[-`{-~\u2000-\u206F\u3000-\u303F\uFF00-\uFFEF]$/.test(c);

// ── 行级识别 ──────────────────────────────────────────────────────────────
const RE = {
  blank: /^[ \t]*$/,
  fence: /^ {0,3}(`{3,}|~{3,})(.*)$/,
  atx: /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/,
  hr: /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/,
  quote: /^ {0,3}>/,
  blankQuote: /^ {0,3}>[ \t]*$/,
  listItem: /^( {0,3})([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/,
  setext: /^ {0,3}(=+|-+)[ \t]*$/,
  imageLine: /^ {0,3}!\[([^\]]*)\]\(([^)\s]+)(?:[ \t]+"([^"]*)")?\)[ \t]*$/,
  brOnly: /^ {0,3}(?:<br\s*\/?>[ \t]*)+$/i,
};

const isOrderedMarker = (marker) => /^\d/.test(marker);

/** 这一行能不能打断段落（CommonMark 段落打断规则，取够用的子集） */
function canInterruptParagraph(line) {
  if (RE.fence.test(line) || RE.atx.test(line) || RE.hr.test(line) || RE.quote.test(line)) return true;
  if (RE.imageLine.test(line)) return true;
  const li = RE.listItem.exec(line);
  if (!li) return false;
  // 有序列表只有从 1 起号才能打断段落（否则「3. 不是列表」会被当成列表）
  return !isOrderedMarker(li[2]) || /^1[.)]$/.test(li[2]);
}

// ── 块级解析 ──────────────────────────────────────────────────────────────
/**
 * Markdown → 块列表（无副作用）。
 * 认这些块：围栏代码 / ATX 与 Setext 标题 / 分隔线 / 引用 / 列表 / 独占一行的图片 /
 * GFM 表格 / 段落。别的写法（行内 HTML 标签、脚注、引用式链接）按**纯文本**落进段落 ——
 * 内容不丢，只是不成组件。
 */
export function parseMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n');
  const all = text.split('\n');
  // 文件末尾的换行只是「最后一行的结束」，不是多出一个空行（没闭合的代码围栏会把它吃成一行）
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
  // front matter（--- … ---）：元数据，不是正文
  if (all.length && all[0].trim() === '---') {
    const end = all.findIndex((l, k) => k > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
    if (end > 0) all.splice(0, end + 1);
  }
  return parseBlocks(all);
}

function parseBlocks(lines) {
  const blocks = [];
  const n = lines.length;
  let i = 0;

  while (i < n) {
    const line = lines[i];

    // 空行 / 只有一个 <br> 的行：段落分隔，不是内容
    if (RE.blank.test(line) || RE.brOnly.test(line)) {
      i++;
      continue;
    }

    // ── 围栏代码 ──
    const fence = RE.fence.exec(line);
    if (fence) {
      const mark = fence[1][0];
      const len = fence[1].length;
      const indent = line.match(/^ */)[0].length;
      const close = new RegExp(
        '^ {0,' + indent + '}' + (mark === '`' ? '`{' + len + ',}' : '~{' + len + ',}') + '[ \\t]*$'
      );
      const dedent = new RegExp('^ {0,' + indent + '}');
      const buf = [];
      let j = i + 1;
      let closed = false;
      for (; j < n; j++) {
        if (close.test(lines[j])) {
          closed = true;
          break;
        }
        buf.push(lines[j].replace(dedent, ''));
      }
      blocks.push({ type: 'code', text: buf.join('\n'), lang: fence[2].trim(), closed, line: i + 1 });
      i = closed ? j + 1 : n;
      continue;
    }

    // ── ATX 标题 ──
    const atx = RE.atx.exec(line);
    if (atx) {
      blocks.push({
        type: 'heading',
        depth: atx[1].length,
        text: atx[2].replace(/[ \t]+#+[ \t]*$/, '').trim(),
        line: i + 1,
      });
      i++;
      continue;
    }

    // ── 分隔线 ──
    if (RE.hr.test(line)) {
      blocks.push({ type: 'hr', line: i + 1 });
      i++;
      continue;
    }

    // ── 引用 ──
    if (RE.quote.test(line)) {
      const buf = [];
      let j = i;
      for (; j < n; j++) {
        const l = lines[j];
        if (RE.blank.test(l)) break;
        if (RE.quote.test(l)) {
          buf.push(l.replace(/^ {0,3}>/, '').replace(/^ /, ''));
        } else {
          // 懒延续：上一行是引用里的正文、本行不开新块 → 并入引用
          if (RE.blankQuote.test(lines[j - 1]) || canInterruptParagraph(l)) break;
          buf.push(l);
        }
      }
      blocks.push({ type: 'quote', children: parseBlocks(buf), line: i + 1 });
      i = j;
      continue;
    }

    // ── 列表 ──
    const li = RE.listItem.exec(line);
    if (li) {
      const ordered = isOrderedMarker(li[2]);
      const items = [];
      let nested = 0;
      let j = i;
      for (;;) {
        const m = RE.listItem.exec(lines[j]);
        if (!m || isOrderedMarker(m[2]) !== ordered) break;
        if (m[1].length > 0) nested++;
        items.push({ marker: m[2], text: m[4], line: j + 1 });
        j++;
        // 紧跟的缩进行 / 懒延行属于这一项
        while (j < n) {
          const c = lines[j];
          if (RE.blank.test(c) || RE.listItem.test(c) || canInterruptParagraph(c)) break;
          items[items.length - 1].text += '\n' + c.trim();
          j++;
        }
        // 空行后面还是同类列表项 → 松散列表，接着收；否则列表到此为止
        let k = j;
        while (k < n && RE.blank.test(lines[k])) k++;
        const nm = k < n ? RE.listItem.exec(lines[k]) : null;
        if (nm && isOrderedMarker(nm[2]) === ordered) {
          j = k;
          continue;
        }
        break;
      }
      blocks.push({ type: 'list', ordered, items, nested, line: i + 1 });
      i = j;
      continue;
    }

    // ── 独占一行的图片（图 + 图注）──
    const img = RE.imageLine.exec(line);
    if (img) {
      blocks.push({ type: 'figure', alt: img[1], src: img[2], title: img[3] || '', line: i + 1 });
      i++;
      continue;
    }

    // ── GFM 表格：表头行 + 分隔行（|---|:--:|）──
    if (isTableRow(line) && i + 1 < n && isTableDelimiter(lines[i + 1])) {
      const rows = [];
      let j = i;
      for (; j < n && isTableRow(lines[j]); j++) {
        if (j !== i + 1) rows.push(splitTableRow(lines[j]));
      }
      blocks.push({ type: 'table', rows, line: i + 1 });
      i = j;
      continue;
    }

    // ── 段落 ──
    const buf = [line];
    let j = i + 1;
    let setext = null;
    for (; j < n; j++) {
      const l = lines[j];
      // Setext 标题：紧跟段落的 === / --- 下划线（这里的一串 `-` 是下划线，不是分隔线）
      const sx = RE.setext.exec(l);
      if (sx) {
        setext = sx;
        j++;
        break;
      }
      if (RE.blank.test(l) || RE.brOnly.test(l) || canInterruptParagraph(l)) break;
      buf.push(l);
    }
    if (setext) {
      blocks.push({
        type: 'heading',
        depth: setext[1][0] === '=' ? 1 : 2,
        text: buf.join('\n').trim(),
        line: i + 1,
      });
    } else {
      blocks.push({ type: 'para', text: buf.join('\n'), line: i + 1 });
    }
    i = j;
  }
  return blocks;
}

function isTableRow(line) {
  return /^ {0,3}\|.*\|[ \t]*$/.test(line);
}
function isTableDelimiter(line) {
  if (!isTableRow(line)) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((c) => /^:?-{1,}:?$/.test(c.trim()));
}
function splitTableRow(line) {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '\\' && s[k + 1] === '|') {
      cur += '|';
      k++;
    } else if (s[k] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += s[k];
    }
  }
  cells.push(cur.trim());
  return cells;
}

// ── 行内解析 ──────────────────────────────────────────────────────────────
const inlineText = (tokens) =>
  tokens
    .map((tk) => {
      if (tk.t === 'text') return tk.raw;
      if (tk.t === 'code') return tk.text;
      if (tk.t === 'strong' || tk.t === 'em' || tk.t === 'link') return inlineText(tk.children);
      return ''; // 图片：alt 只落在属性里
    })
    .join('');

/**
 * 行内 → token 列表：text / code / strong / em / link / image。
 * 顺序：先切代码 span（内容原样保留）→ 再切图片与链接 → 最后处理强调。
 * ⚠️ 这里每次调用都新建正则（链接文本会递归解析，共享带 g 标志的正则会串位）。
 */
export function parseInline(src, ctx = newInlineCtx()) {
  const tokens = [];
  const re = /(`+)([\s\S]*?)\1(?!`)/g;
  let last = 0;
  let m;
  // 行内的 <br>（中文 md 常用它手动断行）→ 真换行，不当文字转义
  const push = (seg) => {
    if (!seg) return;
    const parts = seg.split(/<br\s*\/?>/i);
    parts.forEach((part, k) => {
      if (k > 0) tokens.push({ t: 'br' });
      if (part) tokens.push(...parseLinks(part, ctx));
    });
  };
  while ((m = re.exec(src))) {
    push(src.slice(last, m.index));
    let code = m[2];
    // 两头各一个空格且里面不全空白 → 去掉（CommonMark：` a ` → a）
    if (code.length >= 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim()) {
      code = code.slice(1, -1);
    }
    tokens.push({ t: 'code', text: code.replace(/\n/g, ' ') });
    last = re.lastIndex;
  }
  push(src.slice(last));
  return tokens;
}

const RE_LINK_SRC = String.raw`(!?)\[([^\]]*)\]\(\s*(<[^>\s]*>|[^)\s]+)(?:[ \t]+(?:"([^"]*)"|'([^']*)'))?[ \t]*\)`;

function parseLinks(seg, ctx) {
  const out = [];
  const re = new RegExp(RE_LINK_SRC, 'g');
  let last = 0;
  let m;
  while ((m = re.exec(seg))) {
    out.push(...parseEmphasis(seg.slice(last, m.index)));
    const url = m[3].replace(/^<|>$/g, '');
    const title = m[4] ?? m[5] ?? '';
    if (m[1] === '!') {
      out.push({ t: 'image', alt: m[2], src: url, title });
    } else {
      const children = parseInline(m[2], ctx);
      // 公众号自家链接可点；其余外链在文内点不动 → 上标 [n] + 文末「参考资料」
      const clickable = /^https?:\/\/mp\.weixin\.qq\.com\//i.test(url);
      const tk = { t: 'link', url, title, children, clickable, ref: 0 };
      if (!clickable) {
        const hit = ctx.footnotes.findIndex((f) => f.url === url);
        if (hit >= 0) tk.ref = hit + 1;
        else tk.ref = ctx.footnotes.push({ url, text: inlineText(children) });
      }
      out.push(tk);
    }
    last = re.lastIndex;
  }
  out.push(...parseEmphasis(seg.slice(last)));
  return out;
}

/**
 * 强调（*斜体* / **加粗** / _斜体_ / __加粗__）→ token。
 * 按 CommonMark 的定界符栈匹配：下划线不吃单词内部（snake_case 不成斜体），
 * 两侧贴空白的星号是字面量（「a * b」不成斜体），没配上对的定界符原样当文字吐回。
 */
export function parseEmphasis(text) {
  const out = [];
  let buf = '';
  const stack = [];
  const flush = () => {
    if (buf) {
      out.push({ t: 'text', raw: buf });
      buf = '';
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!>~|]/.test(text[i + 1])) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch !== '*' && ch !== '_') {
      buf += ch;
      i++;
      continue;
    }
    let j = i;
    while (j < text.length && text[j] === ch) j++;
    let count = j - i;
    const before = i > 0 ? text[i - 1] : '';
    const after = j < text.length ? text[j] : '';
    const left = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
    const right = !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
    let canOpen = left;
    let canClose = right;
    if (ch === '_') {
      canOpen = left && (!right || isPunct(before));
      canClose = right && (!left || isPunct(after));
    }
    if (count > 3 || !(canOpen || canClose)) {
      buf += ch.repeat(count);
      i = j;
      continue;
    }
    flush();
    while (canClose && count > 0) {
      let k = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].ch === ch && stack[s].n > 0 && stack[s].canOpen) {
          k = s;
          break;
        }
      }
      if (k < 0) break;
      const d = stack[k];
      const use = d.n >= 2 && count >= 2 ? 2 : 1;
      const children = out.splice(d.pos);
      out.push({ t: use === 2 ? 'strong' : 'em', children });
      d.n -= use;
      count -= use;
      // 被跨过的定界符不再当开头（嵌套错位时按 CommonMark 的作废规则处理）
      for (let s = k + 1; s < stack.length; s++) stack[s].canOpen = false;
      if (d.n === 0) stack.splice(k, 1);
    }
    if (count > 0) {
      if (canOpen) {
        stack.push({ ch, n: count, canOpen: true, pos: out.length });
      } else {
        buf += ch.repeat(count);
      }
    }
    i = j;
  }
  flush();
  // 没配上对的定界符：原样当文字放回原位（一个字符都不许丢）
  for (let s = stack.length - 1; s >= 0; s--) {
    const d = stack[s];
    if (d.n > 0) out.splice(Math.min(d.pos, out.length), 0, { t: 'text', raw: d.ch.repeat(d.n) });
  }
  return out;
}

function newInlineCtx() {
  return { images: [], footnotes: [], imgPrefix: 'media-longform' };
}

// ── 样式（刻意压短：根节点统一基础排版，子元素只写增量）────────────────────
function styleTokens(accent) {
  return {
    root: 'font-size:16px;line-height:1.75;color:#333333;letter-spacing:0.5px;',
    p: 'margin:0 0 18px;',
    h: {
      1: 'margin:28px 0 14px;font-size:21px;font-weight:700;color:#1a1a1a;line-height:1.45;',
      2:
        'margin:32px 0 14px;padding-left:12px;border-left:4px solid ' +
        accent +
        ';font-size:19px;font-weight:700;color:#1a1a1a;line-height:1.5;',
      3: 'margin:26px 0 12px;font-size:17px;font-weight:700;color:#1a1a1a;line-height:1.5;',
    },
    li: 'margin:0 0 10px;',
    liLast: 'margin:0 0 18px;',
    marker: 'color:' + accent + ';font-weight:700;margin-right:6px;',
    // 代码块：**深色底 + 浅色等宽字**（GitHub dark 那一挂）。
    //   配色与排版技能 components.md §11 的代码块组件一致
    //   （background-color:#1F2329 / color:#E6E6E6 / radius 8px）——
    //   公众号里浅灰底代码块在信息流里几乎看不出是代码，深色才像代码块。
    //   ⚠ 背景只能用 background-color 实色（微信会剥掉渐变），字号保持 14px（12px 在手机上偏小）。
    codeBox: 'margin:0 0 20px;padding:14px 16px;background-color:#1F2329;border-radius:8px;',
    code:
      "margin:0;font-family:Menlo,Consolas,monospace;font-size:14px;line-height:1.7;color:#E6E6E6;white-space:pre-wrap;word-wrap:break-word;",
    codeSpan:
      'font-family:Menlo,Consolas,monospace;font-size:14px;background-color:#f0f1f3;padding:2px 6px;border-radius:3px;',
    figure: 'margin:0 0 20px;',
    img: 'width:100%;height:auto;display:block;border-radius:6px;',
    caption: 'margin:10px 0 0;font-size:13px;line-height:1.6;color:#888888;text-align:center;',
    quoteBox: 'margin:0 0 20px;padding:12px 16px;border-left:3px solid ' + accent + ';background-color:#f7f7f7;',
    quoteP: 'margin:0 0 8px;font-size:15px;color:#555555;',
    quotePLast: 'margin:0;font-size:15px;color:#555555;',
    hr: 'margin:28px 0;border-top:1px solid #e5e5e5;',
    table: 'margin:0 0 20px;',
    td: 'padding:10px 12px;border:1px solid #e5e5e5;font-size:14px;line-height:1.6;',
    th: 'padding:10px 12px;border:1px solid #e5e5e5;background-color:#f5f6f7;font-size:14px;font-weight:700;color:#1a1a1a;line-height:1.6;',
    refsBox: 'margin:28px 0 0;border-top:1px solid #e5e5e5;padding-top:14px;',
    refsTitle: 'margin:0 0 8px;font-size:13px;font-weight:700;color:#888888;',
    ref: 'margin:0 0 6px;font-size:13px;line-height:1.7;color:#888888;word-wrap:break-word;',
    sup: 'font-size:11px;color:' + accent + ';',
  };
}

// ── 渲染 ──────────────────────────────────────────────────────────────────
function inlineHtml(tokens, o, ctx) {
  return tokens
    .map((tk) => {
      switch (tk.t) {
        case 'text':
          return esc(tk.raw);
        case 'code':
          return '<span style="' + o.codeSpan + '">' + esc(tk.text) + '</span>';
        case 'strong':
          return '<strong>' + inlineHtml(tk.children, o, ctx) + '</strong>';
        case 'em':
          return '<em>' + inlineHtml(tk.children, o, ctx) + '</em>';
        case 'link':
          if (tk.clickable) {
            return '<a href="' + escAttr(tk.url) + '">' + inlineHtml(tk.children, o, ctx) + '</a>';
          }
          return (
            inlineHtml(tk.children, o, ctx) +
            '<span data-layout-text="true" style="' +
            o.sup +
            '">[' +
            tk.ref +
            ']</span>'
          );
        case 'image':
          return imageHtml(tk, o, ctx);
        case 'br':
          return '<br>';
        default:
          return '';
      }
    })
    .join('');
}

/** 图片编号按**出现顺序**分配 → <imgPrefix>/img-NN.jpg（下游按序号取本地件转存图床） */
function imageHtml(tk, o, ctx) {
  const index = ctx.images.length + 1;
  const name = 'img-' + String(index).padStart(2, '0') + '.jpg';
  ctx.images.push({ index, name, src: tk.src, alt: tk.alt, rel: ctx.imgPrefix + '/' + name });
  return (
    '<img src="' +
    escAttr(ctx.imgPrefix + '/' + name) +
    '" alt="' +
    escAttr(tk.alt) +
    '" style="' +
    o.img +
    '">'
  );
}

/** 文档的第一块不吃上边距（正文开头多一截空白不好看） */
const noTop = (style, first) => (first ? style.replace(/^margin:\d+px 0 /, 'margin:0 0 ') : style);

// 目录树（含制表符 ├ └ │ ─）里「条目 + 一串空格 + 注释」的行：
//   源文是按桌面宽度排的两列，手机上一整行放不下，浏览器会从注释句子中间截断、末字孤行。
//   → 把条目与注释各包成一个 inline-block（微信安全手法，见该技能 components.md 的序号色块）：
//     放得下时仍在一行、注释列照旧对齐；放不下时注释**整体**换到下一行。
//   **一个字符都不改**，只换包裹方式。
const TREE_CHARS = /[│┃┆┇┊┋┌┐└┘├┤┬┴┼]/;
const RE_TREE_LINE = /^(\S.*?)( {3,})(\S.*)$/;
function renderCodeText(text) {
  const span = '<span style="display:inline-block;max-width:100%;">';
  const lines = String(text ?? '').split('\n');
  const isTree = lines.some((ln) => TREE_CHARS.test(ln));
  const body = lines
    .map((ln) => {
      if (!isTree) return esc(ln);
      const m = RE_TREE_LINE.exec(ln);
      if (!m) return esc(ln);
      return span + esc(m[1]) + '</span>' + m[2] + span + esc(m[3]) + '</span>';
    })
    // ⚠ 行间必须用 **<br>**，不能用裸换行符：
    //   微信 **API 通道**（draft/add / draft/update）会把文本节点里的换行**折叠成空格** ——
    //   实测（2026-12-04，EP006）：代码块三行路径进草稿箱后变成一行
    //   「…project1 …project2 …project3」，代码块看着就不是代码块了。
    //   <br> 会被保留（微信编辑器自己的换行也是 <br>），粘贴通道同样没问题。
    //   white-space:pre-wrap 仍然留着 —— 它负责保留行内的缩进空格。
    .join('<br>');
  return body;
}

function renderBlocks(blocks, o, ctx, opt = {}) {
  const out = [];
  blocks.forEach((b, bi) => {
    const first = Boolean(opt.first) && bi === 0;
    const p = (style, inner) => '<p style="' + noTop(style, first) + '">' + inner + '</p>';
    switch (b.type) {
      case 'heading':
        out.push(p(o.h[Math.min(b.depth, 3)], inlineHtml(parseInline(b.text, ctx), o, ctx)));
        break;
      case 'para':
        out.push(p(o.p, inlineHtml(parseInline(b.text, ctx), o, ctx)));
        break;
      case 'code':
        out.push(
          '<section style="' + noTop(o.codeBox, first) + '"><p style="' + o.code + '">' + renderCodeText(b.text) + '</p></section>'
        );
        break;
      case 'list':
        b.items.forEach((it, k) => {
          const last = k === b.items.length - 1;
          const marker = b.ordered ? it.marker : '•';
          out.push(
            p(
              last ? o.liLast : o.li,
              '<span data-layout-text="true" style="' + o.marker + '">' + esc(marker) + '</span>' +
                inlineHtml(parseInline(it.text, ctx), o, ctx)
            )
          );
        });
        break;
      case 'figure': {
        const img = imageHtml({ src: b.src, alt: b.alt }, o, ctx);
        out.push(
          '<section style="' +
            noTop(o.figure, first) +
            '">' +
            img +
            (b.alt ? '<p style="' + o.caption + '">' + esc(b.alt) + '</p>' : '') +
            '</section>'
        );
        break;
      }
      case 'quote': {
        const kids = b.children;
        const inner = kids
          .map((kb, ki) => {
            if (kb.type === 'para') {
              return p(
                ki === kids.length - 1 ? o.quotePLast : o.quoteP,
                inlineHtml(parseInline(kb.text, ctx), o, ctx)
              );
            }
            // 引用里出现标题 / 代码 / 列表等：按正文样式排进同一张卡（内容不丢）
            return renderBlocks([kb], o, ctx, {});
          })
          .join('');
        out.push('<section style="' + noTop(o.quoteBox, first) + '">' + inner + '</section>');
        break;
      }
      case 'hr':
        out.push(
          '<section style="' +
            (first ? o.hr.replace(/^margin:\d+px 0;/, 'margin:0 0 28px;') : o.hr) +
            '"></section>'
        );
        break;
      case 'table': {
        const trs = b.rows.map((cells, ri) =>
          '<tr>' +
          cells.map((c) => '<td style="' + (ri === 0 ? o.th : o.td) + '">' + inlineHtml(parseInline(c, ctx), o, ctx) + '</td>').join('') +
          '</tr>'
        );
        out.push(
          '<section style="' + noTop(o.table, first) +
            '"><table width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;table-layout:fixed;border:none;">' +
            trs.join('') +
            '</table></section>'
        );
        break;
      }
      default:
        break;
    }
  });
  return out.join('\n');
}

function referencesHtml(footnotes, o) {
  const items = footnotes
    .map(
      (f, k) =>
        '<p data-layout-text="true" style="' + o.ref + '">[' + (k + 1) + '] ' + esc(f.text) +
        (f.text && f.url ? ' — ' : '') + esc(f.url) + '</p>'
    )
    .join('');
  return (
    '<section data-role="references" data-layout-text="true" style="' + o.refsBox +
    '"><p data-layout-text="true" style="' + o.refsTitle + '">参考资料</p>' + items + '</section>'
  );
}

// ── 逐字校验 ──────────────────────────────────────────────────────────────
/**
 * HTML → 可见文本：去掉版式文字（列表序号 / 上标）与参考资料区、解实体。
 * ⚠️ 这里**不**去掉标签里的内容以外的东西 —— 图片的 alt 在属性里，本就不进可见文本。
 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<span data-layout-text="true"[^>]*>[\s\S]*?<\/span>/g, '')
    .replace(/<section data-role="references"[^>]*>[\s\S]*?<\/section>/, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/** 块列表的**原始**文本（不做行内解析，只把图片/链接语法换成它们的可见文字） */
function blocksRawText(blocks) {
  return blocks
    .map((b) => {
      switch (b.type) {
        case 'code':
          return b.text;
        case 'heading':
        case 'para':
          return b.text;
        case 'figure':
          return b.alt;
        case 'list':
          return b.items.map((it) => it.text).join('\n');
        case 'quote':
          return blocksRawText(b.children);
        case 'table':
          return b.rows.map((r) => r.join('')).join('\n');
        default:
          return '';
      }
    })
    .join('\n');
}

/**
 * 逐字校验：渲染结果的可见文本 == 源文可见文本。
 * 两边走的是**不同的路**（源文这边用正则剥 md 记号，输出这边剥标签），
 * 所以分词器要是吞了字、渲染器要是漏了块，这里能看出来。
 * 强调记号（* _）与代码反引号两边都整类抹掉 —— 它们是不是被识别成强调不影响「字没丢」。
 */
export function verifyCompleteness({ blocks, html, rawText }) {
  const dropMarkers = (s) => String(s ?? '').replace(/[*_`]/g, '');
  const expect = stripWs(
    dropMarkers(
      String(rawText ?? blocksRawText(blocks))
        .replace(/<br\s*\/?>/gi, '')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\\([\\`*_{}[\]()#+\-.!>~|])/g, '$1')
    )
  );
  const actual = stripWs(dropMarkers(htmlToText(html)));
  if (expect === actual) return { ok: true, chars: expect.length };
  let at = 0;
  while (at < expect.length && expect[at] === actual[at]) at++;
  const around = (s) => s.slice(Math.max(0, at - 12), at + 12);
  return {
    ok: false,
    chars: expect.length,
    why:
      '可见文本与源文对不上（第 ' + at + ' 个字符起）：源文「…' + around(expect) + '…」≠ 输出「…' +
      around(actual) + '…」',
  };
}

// ── 对外：一次转换 ────────────────────────────────────────────────────────
/**
 * Markdown → 公众号 HTML。
 * @returns {{ok:boolean, html:string, chars:number, textChars:number, images:Array,
 *            footnotes:Array, droppedTitleHeadings:string[], warnings:string[],
 *            errors:string[], completeness:object}}
 */
export function convertMarkdown({
  md,
  title = '',
  accent = DEFAULT_ACCENT,
  imgPrefix = 'media-longform',
  keepTitleH1 = false,
  maxChars = WECHAT_CONTENT_MAX,
  verify = true,
}) {
  if (!/^#[0-9a-fA-F]{6}$/.test(String(accent))) {
    throw new Error('--accent 必须是六位 hex（如 #B71C1C），收到：' + accent);
  }
  const warnings = [];
  const errors = [];
  let blocks = parseMarkdown(md);

  // 开头与标题重复的 H1 不进正文（公众号标题栏已显示）
  const dropped = [];
  if (title && !keepTitleH1) {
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

  const o = styleTokens(accent);
  const ctx = newInlineCtx();
  ctx.imgPrefix = imgPrefix;
  const body = renderBlocks(blocks, o, ctx, { first: true });
  const refs = ctx.footnotes.length ? '\n' + referencesHtml(ctx.footnotes, o) : '';
  const html = '<section style="' + o.root + '">\n' + body + refs + '\n</section>';

  const chars = charLen(html);
  if (chars > maxChars) {
    errors.push(
      '渲染后 ' + chars + ' 字符，超过公众号正文上限 ' + maxChars +
        '（长文平台不分期：不截断、不切片 → 停下处理）'
    );
  }
  if (blocks.some((b) => b.type === 'code' && !b.closed)) {
    warnings.push('有代码围栏没有闭合（到文末都没等到收尾的 ```）—— 按代码块排到文末，请核对原文');
  }
  if (blocks.some((b) => b.type === 'list' && b.nested)) {
    warnings.push('有嵌套列表：按一级列表排（层级压平，文字不丢）');
  }
  // 与 wechat-article.mjs 的物料守卫同一条正则：正文里出现这些字面量，下游会拒绝推送
  const guard = html.match(/undefined|NaN|\[object Object\]/);
  if (guard) {
    warnings.push(
      '正文含「' + guard[0] + '」—— 下游 wechat-article.mjs 的物料守卫按这条正则拒稿；' +
        '教程正文里出现它属正常内容，需要人工决定怎么处理'
    );
  }
  const completeness = verify ? verifyCompleteness({ blocks, html }) : { ok: true, skipped: true };
  if (!completeness.ok) errors.push('逐字校验没过：' + completeness.why);

  return {
    ok: errors.length === 0,
    html,
    chars,
    textChars: stripWs(blocksRawText(blocks)).length,
    images: ctx.images,
    footnotes: ctx.footnotes,
    droppedTitleHeadings: dropped,
    warnings,
    errors,
    completeness,
  };
}

/**
 * 把正文里的**本地**图片转成真正的 JPEG，落到 <mediaOut>/img-NN.jpg。
 * 外链图不落地（下游 wechat-article.mjs 负责下载并转存）。
 *
 * 相对路径从哪算起（教程线实测踩到）：gzh-article.md 在 manuscript/ 下，
 *   但它的图片路径 `assets/xxx.png` 是相对**期次根目录**写的（母本 article.md 在根上）。
 *   → 依次试 mdDir → baseDir，取第一个存在的；都没有就报错并把两个基准都列出来。
 *
 * dryRun = 只核对源文件在不在，不转码、不写盘。
 * @returns {string[]} 写出的文件名
 */
export function materializeImages({
  images,
  mdDir,
  baseDir = '',
  mediaOut,
  dryRun = false,
  maxBytes = WECHAT_CONTENT_IMAGE_MAX,
  maxWidth = 0,
}) {
  const written = [];
  const bases = [...new Set([mdDir, baseDir].filter(Boolean))];
  for (const im of images) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(im.src)) continue; // 外链
    let rel = im.src;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      /* 不是合法编码 → 按原样解析路径 */
    }
    const abs =
      path.isAbsolute(rel)
        ? path.resolve(rel)
        : bases.map((b) => path.resolve(b, rel)).find((p) => fs.existsSync(p)) || '';
    if (!abs) {
      throw new Error(
        '正文第 ' + im.index + ' 张图不存在：' + im.src + '（依次找过 ' + bases.join('、') + '）'
      );
    }
    im.abs = abs;
    if (dryRun) continue;
    fs.mkdirSync(mediaOut, { recursive: true });
    const dst = path.join(mediaOut, im.name);
    const r = spawnSync(
      'pwsh',
      [
        '-NoProfile',
        '-File',
        CONVERT_PS1,
        '-In',
        abs,
        '-Out',
        dst,
        '-MaxBytes',
        String(maxBytes),
        '-MaxWidth',
        String(maxWidth),
      ],
      { encoding: 'utf8' }
    );
    if (r.status !== 0 || !fs.existsSync(dst)) {
      if (fs.existsSync(dst)) fs.unlinkSync(dst);
      throw new Error(
        '正文第 ' + im.index + ' 张图转 JPEG 失败（' + im.src + '）：' +
          String(r.stderr || r.stdout || '').trim().split('\n')[0]
      );
    }
    im.size = fs.statSync(dst).size;
    written.push(im.name);
  }
  return written;
}

// ── CLI ───────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function usage() {
  console.log(
    '用法：\n' +
      '  node 06_tools/md-to-wechat-html.mjs --in <md> --out <html> [--title <标题>] [--accent <hex>]\n' +
      '       [--base <期次根目录>] [--media-out <dir>] [--media-prefix media-longform] [--max-chars 20000]\n' +
      '       [--keep-title-h1] [--no-verify]\n' +
      '  末行打印 MD2GZH: {…}（机器可读）。退出码：0 = 成功 / 1 = 失败'
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const inPath = String(args.in || '').trim();
  const outPath = String(args.out || '').trim();
  if (!inPath || !outPath) {
    usage();
    process.exit(inPath || outPath ? 1 : 0);
  }
  if (!fs.existsSync(inPath)) {
    console.error('✗ 输入文件不存在：' + inPath);
    process.exit(1);
  }
  const md = fs.readFileSync(inPath, 'utf8');
  const mediaOut = String(args['media-out'] || '').trim();
  const maxChars = parseInt(args['max-chars'], 10) || WECHAT_CONTENT_MAX;
  let result;
  try {
    result = convertMarkdown({
      md,
      title: String(args.title || '').trim(),
      accent: String(args.accent || DEFAULT_ACCENT).trim(),
      imgPrefix: String(args['media-prefix'] || 'media-longform').trim(),
      keepTitleH1: Boolean(args['keep-title-h1']),
      maxChars,
      verify: !args['no-verify'],
    });
    if (result.ok && mediaOut && result.images.length) {
      result.materialized = materializeImages({
        images: result.images,
        mdDir: path.dirname(path.resolve(inPath)),
        baseDir: String(args.base || '').trim(),
        mediaOut: path.resolve(mediaOut),
      });
    }
  } catch (e) {
    console.error('❌ ' + e.message);
    process.exit(1);
  }
  for (const w of result.warnings) console.log('⚠ ' + w);
  for (const d of result.droppedTitleHeadings) {
    console.log('· 正文开头与标题重复的 H1 未进正文：「' + d + '」');
  }
  for (const e of result.errors) console.error('✗ ' + e);

  if (result.ok) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(outPath, result.html, 'utf8');
    console.log('✅ ' + outPath + '（' + result.chars + ' 字符 / 上限 ' + maxChars + '）');
  }
  console.log(
    'MD2GZH: ' +
      JSON.stringify({
        ok: result.ok,
        chars: result.chars,
        maxChars,
        textChars: result.textChars,
        images: result.images.map((im) => ({ index: im.index, src: im.src, rel: im.rel, size: im.size || 0 })),
        footnotes: result.footnotes.length,
        droppedTitleHeadings: result.droppedTitleHeadings,
        warnings: result.warnings,
        errors: result.errors,
      })
  );
  process.exit(result.ok ? 0 : 1);
}

// 直接用 node 跑这个文件 → CLI；被 import → 只导出函数
const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
const samePath =
  process.platform === 'win32'
    ? invokedPath.toLowerCase() === selfPath.toLowerCase()
    : invokedPath === selfPath;
if (samePath) main();
