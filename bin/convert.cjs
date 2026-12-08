#!/usr/bin/env node
// bin/convert.cjs — Markdown → 公众号 / 知乎 HTML 转换 CLI
//
// 用法：
//   node bin/convert.cjs wechat --in <md> --out <html> [--title "..."] [--accent "#B71C1C"] [--no-verify] [--json]
//   node bin/convert.cjs zhihu  --in <md> --out <html> [--title "..."] [--no-verify] [--json]

const fs = require('fs');
const path = require('path');
const {
  convertMarkdown,
  materializeImages,
  WECHAT_CONTENT_MAX,
  DEFAULT_ACCENT,
} = require('../lib/md-to-wechat-html.cjs');
const { convertZhihu, ZHIHU_CONTENT_MAX } = require('../lib/md-to-zhihu-html.cjs');

const BOOL_FLAGS = new Set(['no-verify', 'keep-title-h1', 'allow-overflow', 'json', 'help', 'h']);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { out.help = true; continue; }
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 2) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (BOOL_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

function usage() {
  console.log(
    '用法：\n' +
      '  node bin/convert.cjs wechat|zhihu --in <md> --out <html>\n' +
      '    [--title "..."] [--accent "#B71C1C"] [--base <dir>]\n' +
      '    [--media-out <dir>] [--media-prefix media-longform]\n' +
      '    [--max-chars N] [--keep-title-h1] [--allow-overflow] [--no-verify] [--json]'
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = String(args._[0] || '').trim().toLowerCase();
  if (args.help || !target) {
    usage();
    process.exit(target ? 1 : 0);
  }
  if (!['wechat', 'zhihu'].includes(target)) {
    console.error('未知目标格式：' + target + '（可选 wechat | zhihu）');
    usage();
    process.exit(1);
  }

  const inPath = String(args.in || '').trim();
  const outPath = String(args.out || '').trim();
  if (!inPath || !outPath) {
    usage();
    process.exit(1);
  }
  if (!fs.existsSync(inPath)) {
    console.error('✗ 输入文件不存在：' + inPath);
    process.exit(1);
  }

  const md = fs.readFileSync(inPath, 'utf8');
  const title = String(args.title || '').trim();
  const imgPrefix = String(args['media-prefix'] || 'media-longform').trim();
  const keepTitleH1 = Boolean(args['keep-title-h1']);
  const verify = !args['no-verify'];
  const asJson = Boolean(args.json);
  const mediaOut = String(args['media-out'] || '').trim();

  let maxChars;
  let result;
  try {
    if (target === 'wechat') {
      maxChars = parseInt(args['max-chars'], 10) || WECHAT_CONTENT_MAX;
      result = convertMarkdown({
        md,
        title,
        accent: String(args.accent || DEFAULT_ACCENT).trim(),
        imgPrefix,
        keepTitleH1,
        maxChars,
        allowOverflow: Boolean(args['allow-overflow']),
        verify,
      });
      if (result.ok && mediaOut && result.images.length) {
        result.materialized = materializeImages({
          images: result.images,
          mdDir: path.dirname(path.resolve(inPath)),
          baseDir: String(args.base || '').trim(),
          mediaOut: path.resolve(mediaOut),
        });
      }
    } else {
      maxChars = parseInt(args['max-chars'], 10) || ZHIHU_CONTENT_MAX;
      result = convertZhihu({
        md,
        title,
        imgPrefix,
        maxChars,
        verify,
        keepTitleH1,
        limitLabel: String(args['limit-label'] || '知乎专栏编辑器'),
      });
    }
  } catch (e) {
    if (asJson) {
      console.log(JSON.stringify({ ok: false, target, errors: [e.message] }));
    } else {
      console.error('❌ ' + e.message);
    }
    process.exit(1);
  }

  const absOut = path.resolve(outPath);
  if (result.ok) {
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, result.html, 'utf8');
  }

  const summary = {
    ok: result.ok,
    target,
    out: result.ok ? absOut : '',
    chars: result.chars,
    maxChars,
    textChars: result.textChars,
    images: result.images.map((im) => ({ index: im.index, src: im.src, rel: im.rel, size: im.size || 0 })),
    footnotes: result.footnotes ? result.footnotes.length : 0,
    droppedTitleHeadings: result.droppedTitleHeadings,
    warnings: result.warnings,
    errors: result.errors,
    completeness: result.completeness,
  };

  if (asJson) {
    console.log(JSON.stringify(summary));
  } else {
    for (const w of result.warnings) console.log('⚠ ' + w);
    for (const d of result.droppedTitleHeadings) console.log('· 开头与标题重复的 H1 未进正文：「' + d + '」');
    for (const e of result.errors) console.error('✗ ' + e);
    if (result.ok) {
      console.log('✅ ' + absOut + '（' + result.chars + ' 字符 / 上限 ' + maxChars + '，可见 ' + result.textChars + ' 字）');
    }
  }

  process.exit(result.ok ? 0 : 1);
}

main();
