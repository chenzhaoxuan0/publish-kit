// lib/md-to-wechat-html.cjs — Markdown → 公众号长文内联样式 HTML 转换器
//
// 职责：
//   · 将 Markdown 逐块转成全内联样式（inline style）的公众号兼容 HTML
//   · 标题使用 p + 内联样式、列表使用 p + 序号 span、代码块使用 section + white-space:pre-wrap
//   · 非微信自家外链转为正文上标 [n] + 文末「参考资料」纯文本
//   · 内置逐字完整性校验（verifyCompleteness），不篡改原文文字
//   · 开头与 --title 同文的 H1 自动去重（可用 --keep-title-h1 关闭）

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/** 微信 draft/add 正文硬上限（官方口径 2 万字符） */
const WECHAT_CONTENT_MAX = 20000;

/** 微信正文图（media/uploadimg）1MB 硬线，留余量 */
const WECHAT_CONTENT_IMAGE_MAX = 900000;

/** 强调色默认值 */
const DEFAULT_ACCENT = '#B71C1C';

const charLen = (s) => [...String(s ?? '')].length;
const stripWs = (s) => String(s ?? '').replace(/\s+/g, '');
const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
const normTitle = (s) => String(s ?? '').replace(/[\s\u200B\uFEFF]+/g, '');
const isWs = (c) => c === '' || /\s/.test(c);
const isPunct = (c) =>
  c !== '' && /^[!-/:-@[-`{-~\u2000-\u206F\u3000-\u303F\uFF00-\uFFEF]$/.test(c);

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

function canInterruptParagraph(line) {
  if (RE.fence.test(line) || RE.atx.test(line) || RE.hr.test(line) || RE.quote.test(line)) return true;
  if (RE.imageLine.test(line)) return true;
  const li = RE.listItem.exec(line);
  if (!li) return false;
  return !isOrderedMarker(li[2]) || /^1[.)]$/.test(li[2]);
}

/** Markdown → 块列表（无副作用） */
function parseMarkdown(src) {
  const text = String(src ?? '').replace(/\r\n?/g, '\n');
  const all = text.split('\n');
  if (all.length > 1 && all[all.length - 1] === '') all.pop();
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

    if (RE.blank.test(line) || RE.brOnly.test(line)) {
      i++;
      continue;
    }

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

    if (RE.hr.test(line)) {
      blocks.push({ type: 'hr', line: i + 1 });
      i++;
      continue;
    }

    if (RE.quote.test(line)) {
      const buf = [];
      let j = i;
      for (; j < n; j++) {
        const l = lines[j];
        if (RE.blank.test(l)) break;
        if (RE.quote.test(l)) {
          buf.push(l.replace(/^ {0,3}>/, '').replace(/^ /, ''));
        } else {
          if (RE.blankQuote.test(lines[j - 1]) || canInterruptParagraph(l)) break;
          buf.push(l);
        }
      }
      blocks.push({ type: 'quote', children: parseBlocks(buf), line: i + 1 });
      i = j;
      continue;
    }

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
        while (j < n) {
          const c = lines[j];
          if (RE.blank.test(c) || RE.listItem.test(c) || canInterruptParagraph(c)) break;
          items[items.length - 1].text += '\n' + c.trim();
          j++;
        }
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

    const img = RE.imageLine.exec(line);
    if (img) {
      blocks.push({ type: 'figure', alt: img[1], src: img[2], title: img[3] || '', line: i + 1 });
      i++;
      continue;
    }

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

    const buf = [line];
    let j = i + 1;
    let setext = null;
    for (; j < n; j++) {
      const l = lines[j];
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

const inlineText = (tokens) =>
  tokens
    .map((tk) => {
      if (tk.t === 'text') return tk.raw;
      if (tk.t === 'code') return tk.text;
      if (tk.t === 'strong' || tk.t === 'em' || tk.t === 'link') return inlineText(tk.children);
      return '';
    })
    .join('');

/** 行内 → token 列表：text / code / strong / em / link / image / br */
function parseInline(src, ctx = newInlineCtx()) {
  const tokens = [];
  const re = /(`+)([\s\S]*?)\1(?!`)/g;
  let last = 0;
  let m;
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

/** 强调（* / ** / _ / __）→ token */
function parseEmphasis(text) {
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
  for (let s = stack.length - 1; s >= 0; s--) {
    const d = stack[s];
    if (d.n > 0) out.splice(Math.min(d.pos, out.length), 0, { t: 'text', raw: d.ch.repeat(d.n) });
  }
  return out;
}

function newInlineCtx() {
  return { images: [], footnotes: [], imgPrefix: 'media-longform' };
}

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
    codeBox: 'margin:0 0 20px;padding:14px 16px;background-color:#1F2329;border-radius:8px;',
    code:
      'margin:0;font-family:Menlo,Consolas,monospace;font-size:14px;line-height:1.7;color:#E6E6E6;white-space:pre-wrap;word-wrap:break-word;',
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

const noTop = (style, first) => (first ? style.replace(/^margin:\d+px 0 /, 'margin:0 0 ') : style);

const TREE_CHARS = /[│┃┆┇┊┋┌┐└┘├┤┬┴┼]/;
const RE_TREE_LINE = /^(\S.*?)( {3,})(\S.*)$/;
function renderCodeText(text) {
  const span = '<span style="display:inline-block;max-width:100%;">';
  const lines = String(text ?? '').split('\n');
  const isTree = lines.some((ln) => TREE_CHARS.test(ln));
  return lines
    .map((ln) => {
      if (!isTree) return esc(ln);
      const m = RE_TREE_LINE.exec(ln);
      if (!m) return esc(ln);
      return span + esc(m[1]) + '</span>' + m[2] + span + esc(m[3]) + '</span>';
    })
    .join('<br>');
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

/** HTML → 可见文本（去掉版式文字与参考资料区、解实体） */
function htmlToText(html) {
  return String(html ?? '')
    .replace(/<span data-layout-text="true"[^>]*>[\s\S]*?<\/span>/g, '')
    .replace(/<section data-role="references"[^>]*>[\s\S]*?<\/section>/, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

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

/** 逐字校验：渲染结果可见文本 == 源文可见文本 */
function verifyCompleteness({ blocks, html, rawText }) {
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

/**
 * Markdown → 公众号 HTML。
 */
function convertMarkdown({
  md,
  title = '',
  accent = DEFAULT_ACCENT,
  imgPrefix = 'media-longform',
  keepTitleH1 = false,
  maxChars = WECHAT_CONTENT_MAX,
  allowOverflow = false,
  verify = true,
}) {
  if (!/^#[0-9a-fA-F]{6}$/.test(String(accent))) {
    throw new Error('--accent 必须是六位 hex（如 #B71C1C），收到：' + accent);
  }
  const warnings = [];
  const errors = [];
  const blocks = parseMarkdown(md);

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
  const overflow = chars > maxChars;
  if (overflow) {
    const msg =
      '渲染后 ' + chars + ' 字符，超过公众号 API 正文上限 ' + maxChars +
        '（若走网页编辑器粘贴请传 allowOverflow，由浏览器通道承接，不分期不切片）';
    if (allowOverflow) warnings.push(msg);
    else errors.push(msg);
  }
  if (blocks.some((b) => b.type === 'code' && !b.closed)) {
    warnings.push('有代码围栏没有闭合（到文末都没等到收尾的 ```）—— 按代码块排到文末，请核对原文');
  }
  if (blocks.some((b) => b.type === 'list' && b.nested)) {
    warnings.push('有嵌套列表：按一级列表排（层级压平，文字不丢）');
  }
  const guard = html.match(/undefined|NaN|\[object Object\]/);
  if (guard) {
    warnings.push(
      '正文含「' + guard[0] + '」—— 下游物料守卫会拦截，请人工核对是否为正常正文内容'
    );
  }
  const completeness = verify ? verifyCompleteness({ blocks, html }) : { ok: true, skipped: true };
  if (!completeness.ok) errors.push('逐字校验没过：' + completeness.why);

  return {
    ok: errors.length === 0,
    html,
    chars,
    overflow,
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
 * 把正文里的本地图片准备到 <mediaOut>/img-NN.jpg。
 * 若提供了可选的 Windows 转码脚本且 pwsh 可用，则转成 JPEG；否则优雅跳过转码并原样复制。
 */
function materializeImages({
  images,
  mdDir,
  baseDir = '',
  mediaOut,
  dryRun = false,
  maxBytes = WECHAT_CONTENT_IMAGE_MAX,
  maxWidth = 0,
  convertScript = '',
}) {
  const written = [];
  const bases = [...new Set([mdDir, baseDir].filter(Boolean))];
  const ps1 = convertScript && fs.existsSync(convertScript) ? convertScript : '';

  for (const im of images) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(im.src)) continue;
    let rel = im.src;
    try {
      rel = decodeURIComponent(rel);
    } catch (_) {
      /* ignore */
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

    if (ps1 && process.platform === 'win32') {
      const r = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-File',
          ps1,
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
      if (r.status === 0 && fs.existsSync(dst)) {
        im.size = fs.statSync(dst).size;
        written.push(im.name);
        continue;
      }
      if (fs.existsSync(dst)) fs.unlinkSync(dst);
      // pwsh 不可用或脚本执行失败时，按「优雅降级」原样复制并记录提醒
      im.convertSkipped = true;
      im.convertNote = String(r.stderr || r.stdout || 'pwsh convert skipped').trim().split('\n')[0];
    } else {
      im.convertSkipped = true;
    }

    fs.copyFileSync(abs, dst);
    im.size = fs.statSync(dst).size;
    written.push(im.name);
  }
  return written;
}

module.exports = {
  WECHAT_CONTENT_MAX,
  WECHAT_CONTENT_IMAGE_MAX,
  DEFAULT_ACCENT,
  parseMarkdown,
  parseInline,
  parseEmphasis,
  htmlToText,
  verifyCompleteness,
  convertMarkdown,
  materializeImages,
};
