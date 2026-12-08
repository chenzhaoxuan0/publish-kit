// lib/md-to-zhihu-html.cjs — Markdown → 语义化 HTML 转换器（知乎 / 微博 / 抖音 / 头条长文通用）
//
// 复用 lib/md-to-wechat-html.cjs 的 parseMarkdown / parseInline / verifyCompleteness，
// 渲染成标准语义标签（<h2> <h3> <p> <pre><code> <ul> <ol> <blockquote> <table> <img>），
// 并在「## 参考文献」节去掉末尾裸 URL（保留条目文字）。

const { parseMarkdown, parseInline, verifyCompleteness } = require('./md-to-wechat-html.cjs');

/** 知乎专栏编辑器承载上限（~10 万字符） */
const ZHIHU_CONTENT_MAX = 100000;

const charLen = (s) => [...String(s ?? '')].length;
const stripWs = (s) => String(s ?? '').replace(/\s+/g, '');
const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
const escAttr = (s) => esc(s).replace(/"/g, '&quot;');
const normTitle = (s) => String(s ?? '').replace(/[\s\u200B\uFEFF]+/g, '');

const REF_URL = /[ \t]*(?<!\()https?:\/\/(?:[^\s\u3000-\u303f\uff01-\uff60]*[^\s\u3000-\u303f\uff01-\uff60.,;:!?])?/g;

/** 去掉文末「## 参考文献」节每条末尾的裸 URL，条目文字照列 */
function stripRefUrls(md) {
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

function imageHtml(tk, ctx) {
  const index = ctx.images.length + 1;
  const name = 'img-' + String(index).padStart(2, '0') + '.jpg';
  ctx.images.push({ index, name, src: tk.src, alt: tk.alt, rel: ctx.imgPrefix + '/' + name });
  return '<img src="' + escAttr(ctx.imgPrefix + '/' + name) + '" alt="' + escAttr(tk.alt) + '">';
}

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
 * Markdown → 语义 HTML（知乎/微博/抖音/头条长文通用）。
 */
function convertZhihu({
  md,
  title = '',
  imgPrefix = 'media-longform',
  maxChars = ZHIHU_CONTENT_MAX,
  verify = true,
  limitLabel = '知乎专栏编辑器',
  keepTitleH1 = false,
}) {
  const warnings = [];
  const errors = [];
  const stripped = stripRefUrls(md);
  if (stripped.removed.length) {
    warnings.push(
      '文末「参考文献」节的 ' + stripped.removed.length +
        ' 条网址已隐去（条目照列）'
    );
  }
  const blocks = parseMarkdown(stripped.md);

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
    warnings.push('正文含「' + guard[0] + '」—— 请人工确认是否为正常正文内容');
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

module.exports = {
  ZHIHU_CONTENT_MAX,
  stripRefUrls,
  convertZhihu,
  parseMarkdown,
  parseInline,
  verifyCompleteness,
};
