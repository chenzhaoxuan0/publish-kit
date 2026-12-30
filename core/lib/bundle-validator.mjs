// 06_tools/lib/bundle-validator.mjs — Strict offline validator for publish.json v1 & assets.json
//
// Zero network, zero browser, zero ledger writes, zero code execution.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadTargetSpecs, legacySlotToTarget, DEFAULT_SCHEMAS_DIR, isAssetSlotKey } from './schema-loader.mjs';
import { measureText, findForbiddenChars, unitLabel } from './text-counter.mjs';
import { scanForbidden } from '../../lib/preflight.mjs';
import { isRetired } from '../../lib/platforms.mjs';
import { isNoHttp } from './url-guard.mjs';
import { isNativeUploadImageTarget, judgeNativeUploadImages } from './native-upload-images.mjs';
import { judgeCoverAspect } from './cover-aspect.mjs';
import { matchCatalogOption } from './catalog.mjs';
import { isXhsProductionNote } from '../delivery-plan.mjs';
import { probeMediaFile } from './media-probe.mjs';
import { evaluateScheduleField, SCHEDULE_CODES } from './schedule-window.mjs';
import { sha256File } from './file-hash.mjs';
export { sha256File };

export const TIER_COPY_MAX_BYTES = 64 * 1024 * 1024; // 64MB threshold (§3.5)

// 公众号正文插图单张 API 硬上限（lib/wechat-api.mjs CONTENT_IMAGE_MAX_BYTES = 1MB；
// 转换脚本 md-to-wechat-html.mjs / materialize.mjs 的 900KB 为安全目标线）。
// 优先读 schema.media_behaviors.inline_images.{max_bytes,max_width}，常量仅作兜底。
export const WECHAT_CONTENT_IMAGE_MAX_BYTES = 1024 * 1024;
export const WECHAT_CONTENT_IMAGE_TRANSCODE_TARGET_BYTES = 900000;

// 知乎正文图宽度上限兜底（优先读 schema.media_behaviors.inline_images.max_width = 1440）。
const ZHIHU_INLINE_WIDTH_MAX = 1440;
// 公众号正文图宽度上限兜底（优先读 schema.media_behaviors.inline_images.max_width = 2560）。
const WECHAT_INLINE_WIDTH_MAX = 2560;

const TOP_LEVEL_KEYS = new Set([
  'schema_version',
  'content_id',
  'revision',
  'project',
  'manifest',
  'common',
  'targets',
]);

const TARGET_ENTRY_KEYS = new Set(['enabled', 'exclude_reason', 'assets', 'fields']);
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Delivery IDs become directory names (including during replacement of an old snapshot).
export function isSafeDeliveryName(name) {
  return typeof name === 'string' && name.length > 0 &&
    !/[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name) && !WINDOWS_RESERVED_RE.test(name);
}
const IMAGE_FORMATS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif']);

function charLen(s) {
  return [...String(s || '')].length;
}

function visibleTextCharLen(html) {
  const entities = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
  };
  const text = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|head|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|nbsp|amp|lt|gt|quot|apos);/gi, (entity, code) => {
      if (code[0] !== '#') return entities[code.toLowerCase()] ?? ' ';
      const numeric = code[1].toLowerCase() === 'x'
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10);
      try {
        return Number.isFinite(numeric) ? String.fromCodePoint(numeric) : ' ';
      } catch {
        return ' ';
      }
    });
  return charLen(text.replace(/\s+/g, ' ').trim());
}

/**
 * Lightweight strict JSON parser that detects duplicate object keys at any nesting depth.
 */
export function parseJsonDetectDuplicates(raw) {
  const s = String(raw || '');
  let i = 0;
  const n = s.length;

  function skipWs() {
    while (i < n && /\s/.test(s[i])) i++;
  }
  function parseString() {
    if (s[i] !== '"') throw new Error(`Expected string at pos ${i}`);
    const start = i++;
    while (i < n) {
      const ch = s[i++];
      if (ch === '\\') {
        if (i >= n) throw new Error('Unterminated escape');
        i++;
      } else if (ch === '"') {
        return JSON.parse(s.slice(start, i));
      }
    }
    throw new Error('Unterminated string');
  }
  function parseValue() {
    skipWs();
    if (i >= n) throw new Error('Unexpected end of JSON');
    const ch = s[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    if (ch === 't' && s.slice(i, i + 4) === 'true') { i += 4; return true; }
    if (ch === 'f' && s.slice(i, i + 5) === 'false') { i += 5; return false; }
    if (ch === 'n' && s.slice(i, i + 4) === 'null') { i += 4; return null; }
    const numMatch = s.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      i += numMatch[0].length;
      return Number(numMatch[0]);
    }
    throw new Error(`Unexpected token '${ch}' at pos ${i}`);
  }
  function parseArray() {
    i++; // [
    const arr = [];
    skipWs();
    if (s[i] === ']') { i++; return arr; }
    while (i < n) {
      arr.push(parseValue());
      skipWs();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; return arr; }
      throw new Error(`Expected ',' or ']' at pos ${i}`);
    }
    throw new Error('Unterminated array');
  }
  function parseObject() {
    i++; // {
    const obj = {};
    const seen = new Set();
    skipWs();
    if (s[i] === '}') { i++; return obj; }
    while (i < n) {
      skipWs();
      const key = parseString();
      if (seen.has(key)) {
        const err = new Error(`JSON 中存在重复键 "${key}"`);
        err.code = 'DUPLICATE_KEY';
        err.key = key;
        throw err;
      }
      seen.add(key);
      skipWs();
      if (s[i] !== ':') throw new Error(`Expected ':' after key "${key}" at pos ${i}`);
      i++;
      obj[key] = parseValue();
      skipWs();
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; return obj; }
      throw new Error(`Expected ',' or '}' at pos ${i}`);
    }
    throw new Error('Unterminated object');
  }

  const val = parseValue();
  skipWs();
  if (i !== n) throw new Error(`Trailing characters at pos ${i}`);
  return val;
}

export function normalizePathCase(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Safely resolve a bundle-relative file path inside bundleRootReal, rejecting absolute,
 * UNC, traversal (`..`), reserved names, or symlink/junction escapes.
 */
export function resolveSafeBundleFile(bundleRootReal, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { ok: false, rule: 'invalid_path', reason: '文件路径不能为空' };
  }
  const raw = relPath.trim();
  if (/^\\\\|^\/\//.test(raw) || /^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
    return { ok: false, rule: 'path_not_relative', reason: `禁止绝对路径或网络路径：${raw}` };
  }
  if (raw.includes('\0')) {
    return { ok: false, rule: 'invalid_path', reason: '路径含非法空字符' };
  }
  const parts = raw.replace(/\\/g, '/').split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, rule: 'path_traversal', reason: `禁止越界或空段路径：${raw}` };
    }
    if (WINDOWS_RESERVED_RE.test(seg)) {
      return { ok: false, rule: 'reserved_filename', reason: `禁止系统保留文件名：${raw}` };
    }
  }

  const joined = path.resolve(bundleRootReal, ...parts);
  let realTarget;
  try {
    realTarget = fs.realpathSync(joined);
  } catch {
    return { ok: false, rule: 'file_missing', reason: `文件不存在：${raw}` };
  }

  const rootNorm = normalizePathCase(bundleRootReal);
  const targetNorm = normalizePathCase(realTarget);
  const sep = path.sep;
  if (targetNorm !== rootNorm && !targetNorm.startsWith(rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep)) {
    return { ok: false, rule: 'symlink_escape', reason: `路径越界（联接/符号链接跳出包目录）：${raw}` };
  }

  const st = fs.statSync(realTarget);
  if (!st.isFile()) {
    return { ok: false, rule: 'not_regular_file', reason: `路径不是普通文件：${raw}` };
  }

  return { ok: true, rel: parts.join('/'), abs: realTarget, stat: st };
}

export function embeddedImageSources(text) {
  const refs = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))|!\[[^\]]*\]\(\s*<?([^\s)>]+)/gi;
  return [...text.matchAll(refs)].map((m) => (m[1] || m[2] || m[3] || m[4]).trim());
}

function validateProseContent({
  bodyText,
  sourceLabel,
  fieldPath,
  targetId,
  spec,
  fSpec,
  sourcePlatform,
  resolvedAssets,
  bodyHashTargets,
  tIssues,
}) {
  const normalizedBody = bodyText.replace(/\r\n?/g, '\n').trim();
  if (normalizedBody) {
    const bodyHash = crypto.createHash('sha256').update(normalizedBody, 'utf8').digest('hex');
    const entries = bodyHashTargets.get(bodyHash) || [];
    entries.push({ target: targetId, field_path: fieldPath });
    bodyHashTargets.set(bodyHash, entries);
  }
  const bodyUnit = fSpec?.unit || 'code_points';
  const bodyMeasured = measureText(bodyText.trim(), bodyUnit);
  const visibleChars = visibleTextCharLen(bodyText);
  if (targetId === 'xiaohongshu.note' && bodyText.split(/\r?\n/).some(isXhsProductionNote)) {
    tIssues.push({
      target: targetId, field_path: fieldPath,
      rule: 'production_note_in_copy', actual: 'titles.xiaohongshu',
      expected: 'final copy', fix_hint: '请从交接正文移除生成器的发布标题批注，保留正式引文。',
      severity: 'error',
    });
  }
  if (fSpec?.max_len && bodyMeasured > fSpec.max_len) {
    const isWarn = fSpec.overflow_behavior === 'warn_only';
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: isWarn ? 'max_length_advisory' : 'max_length',
      actual: bodyMeasured,
      expected: `<= ${fSpec.max_len} ${bodyUnit}`,
      fix_hint: `Shorten ${sourceLabel} to <= ${fSpec.max_len} ${unitLabel(bodyUnit)}.`,
      severity: isWarn ? 'warning' : 'error',
    });
  }
  const sourceCharMin = Number(sourcePlatform?.chars?.min);
  const sourceCharLimit = Number(sourcePlatform?.chars?.max);
  const browserCharEstimate = Number(sourcePlatform?.fallback_chars_estimate);
  if (sourceCharMin > 0 && visibleChars < sourceCharMin) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'source_char_limit_below_min',
      actual: { visible_chars: visibleChars, source_min: sourceCharMin },
      expected: `>= ${sourceCharMin} visible characters per source specification`,
      fix_hint: '正文低于 sources.yaml 中该平台的字符规格下限，请由内容制作侧核对；平台 schema 与来源规格分开评估。',
      severity: 'warning',
    });
  }
  if (sourceCharLimit > 0 && !browserCharEstimate && visibleChars > sourceCharLimit &&
      !(fSpec?.max_len && fSpec.max_len <= sourceCharLimit)) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'source_char_limit_exceeded',
      actual: { visible_chars: visibleChars, source_max: sourceCharLimit },
      expected: `<= ${sourceCharLimit} visible characters per source specification`,
      fix_hint: '正文超过 sources.yaml 中该平台的字符规格，请由内容制作侧核对；平台 schema 与来源规格分开评估。',
      severity: 'warning',
    });
  }
  const apiCharLimit = Number(sourcePlatform?.chars?.max);
  if (apiCharLimit > 0 && browserCharEstimate > 0 &&
      visibleChars > apiCharLimit && visibleChars > browserCharEstimate) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'channel_capacity_estimate_exceeded',
      actual: { visible_chars: visibleChars, api_limit: apiCharLimit, fallback_estimate: browserCharEstimate },
      expected: `<= ${browserCharEstimate} visible characters for the estimated fallback channel`,
      fix_hint: '正文已超过已登记的 API 上限和备用通道估算容量；长文不会自动切片，请由制作侧复核可用人工路径。',
      severity: 'warning',
    });
  }
  if (/undefined|NaN|\[object Object\]/.test(bodyText)) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'corrupt_content',
      actual: 'contains undefined/NaN/[object Object]',
      expected: 'clean prose',
      fix_hint: `Fix template interpolation bug in ${sourceLabel}.`,
      severity: 'error',
    });
  }
  const forbiddenScan = scanForbidden(bodyText);
  if (spec.limits?.forbid_contact && forbiddenScan.contacts.length) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'forbid_contact',
      actual: forbiddenScan.contacts.join(', '),
      expected: 'no contact handles/QR/phone/WeChat IDs',
      fix_hint: `Remove contact info from ${sourceLabel}.`,
      severity: 'error',
    });
  }
  if (forbiddenScan.urls.length) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'url_advisory',
      actual: forbiddenScan.urls,
      expected: 'all body URLs listed for advisory review',
      fix_hint: 'Review every listed URL; this advisory does not access or verify remote resources.',
      severity: 'warning',
    });
  }
  const nativeUpload = isNativeUploadImageTarget(spec);
  if (nativeUpload) {
    tIssues.push(...judgeNativeUploadImages({ targetId, body: bodyText, local: resolvedAssets.inline_images }));
  }
  const imgRefs = embeddedImageSources(bodyText);
  if (targetId === 'weibo.article' && (imgRefs.length || resolvedAssets.inline_images?.length)) {
    tIssues.push({
      target: targetId, field_path: fieldPath, rule: 'weibo_mixed_layout_review', severity: 'warning',
      actual: imgRefs.length, expected: 'review inline images and layout',
      fix_hint: '微博头条文章粘贴图文混排时可能丢图或改变顺序和排版，请在交接页逐张核对，必要时手动补图。',
    });
  }
  const remote = imgRefs.filter((url) => /^https?:\/\//i.test(url));
  const local = resolvedAssets.inline_images?.length || 0;
  if (spec.assets?.inline_images && remote.length && !nativeUpload) {
    tIssues.push({
      target: targetId,
      field_path: fieldPath,
      rule: 'remote_inline_images',
      actual: { urls: remote, local, auto_rewritten: false },
      expected: 'remote images are reviewed; registered local images are manual fallback material and do not replace body URLs',
      fix_hint: '长文正文会按原文粘贴。确认远程图能在编辑器内正常加载；若不能，请用投递单 media-longform 中已登记的本地图人工替换或补入。',
      severity: 'warning',
    });
  }
  if (spec.assets?.inline_images && !nativeUpload && remote.length > local) {
    tIssues.push({
      target: targetId, field_path: `targets.${targetId}.assets.inline_images`,
      rule: 'missing_inline_fallback', actual: { remote: remote.length, local },
      expected: 'local copies in article order',
      fix_hint: '正文含远程插图，请按正文顺序登记已确认的本地插图副本。校验器不访问外链。',
      severity: 'warning',
    });
  } else if (spec.assets?.inline_images && !nativeUpload && remote.length) {
    tIssues.push({
      target: targetId, field_path: `targets.${targetId}.assets.inline_images`,
      rule: 'inline_fallback_unverified', actual: { remote: remote.length, local },
      expected: 'explicit per-image fallback mapping; matching item counts do not prove correspondence',
      fix_hint: '本地图数量不少于远程图数量，但没有可校验的一一对应关系；人工逐张核对顺序与内容，或在正文中改用已确认的本地图。',
      severity: 'warning',
    });
  }
  for (const u of imgRefs) {
    if (/^https?:\/\//i.test(u) && isNoHttp(u, '')) {
      tIssues.push({
        target: targetId,
        field_path: fieldPath,
        rule: 'xhs_url_forbidden',
        actual: u,
        expected: 'no Xiaohongshu URLs in embedded image resources',
        fix_hint: 'Remove Xiaohongshu image URL.',
        severity: 'error',
      });
    }
  }
}

function normalizeLegacyAliases(fieldsObj, issues, targetId) {
  if (!fieldsObj || typeof fieldsObj !== 'object') return {};
  const out = { ...fieldsObj };
  if ('album' in out && 'collection' in out) {
    issues.push({
      target: targetId,
      field_path: `targets.${targetId}.fields`,
      rule: 'conflicting_alias',
      actual: { album: out.album, collection: out.collection },
      expected: 'only collection (or album)',
      fix_hint: 'Remove legacy `album` and keep `collection`.',
      severity: 'error',
    });
  } else if ('album' in out) {
    out.collection = out.album;
    delete out.album;
  }
  return out;
}

/**
 * R11 格式行为契约（证据：results/loop-r10/{gif-format-report,page-options-r10}.md）。
 * 平台会「拒收 / 静默降级 / 缩放」的素材，在 op validate 就说清楚 —— 不掩盖、不硬来：
 *   · error   = 平台拒收，传上去必失败（静态 webp 进公众号编辑器、>1MB 进公众号 API 转存）；
 *   · warning = 平台会降级/改尺寸，交接前必须知情（动图 webp 静帧、B站专栏 GIF 待复验等）。
 * 只对 inline/images 类资产生效；封面槽位的格式已由 formats 白名单拦（知乎封面 webp 即
 * unsupported_format error，R11-N3）。
 */
function judgeInlineFormatBehavior({ targetId, spec, assetKey, files }) {
  const issues = [];
  if (!files || !files.length) return issues;
  const isImageList = assetKey === 'inline_images' || assetKey === 'images';
  if (!isImageList) return issues;

  const imgBehavior = spec?.media_behaviors?.[assetKey] || {};
  const maxBytesBehavior = Number.isFinite(imgBehavior.max_bytes)
    ? imgBehavior.max_bytes
    : (targetId === 'wechat.article' && assetKey === 'inline_images' ? WECHAT_CONTENT_IMAGE_MAX_BYTES : null);
  const maxWidthBehavior = Number.isFinite(imgBehavior.max_width)
    ? imgBehavior.max_width
    : (targetId === 'zhihu.article' && assetKey === 'inline_images'
        ? ZHIHU_INLINE_WIDTH_MAX
        : targetId === 'wechat.article' && assetKey === 'inline_images'
          ? WECHAT_INLINE_WIDTH_MAX
          : null);

  if (imgBehavior.mixed_png_gif_behavior === 'rejected') {
    const exts = new Set(files.map((f) => path.extname(f.path || '').replace(/^\./, '').toLowerCase()));
    if (exts.has('png') && exts.has('gif')) {
      issues.push({
        target: targetId,
        field_path: `targets.${targetId}.assets.${assetKey}`,
        rule: 'mixed_png_gif_rejected',
        actual: [...exts],
        expected: 'avoid mixing PNG and GIF inline images in the same article',
        fix_hint: '实测该平台编辑器拒收 PNG+GIF 混排，请统一转为 PNG 或拆开核验。',
        severity: 'warning',
      });
    }
  }

  for (const f of files) {
    const ext = path.extname(f.path || '').replace(/^\./, '').toLowerCase();
    // ── 公众号正文图：静态 webp 拒收 / 动图 webp 静帧 / 单张 ≤1MB（R11-N2 + #8 #9 + P1-B）──
    if (targetId === 'wechat.article' && assetKey === 'inline_images') {
      if (maxBytesBehavior && f.bytes > maxBytesBehavior) {
        issues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${assetKey}`,
          rule: 'wechat_content_image_too_large',
          actual: { path: f.path, bytes: f.bytes, max_bytes: maxBytesBehavior },
          expected: `<= ${maxBytesBehavior} bytes per inline image`,
          fix_hint: '公众号正文插图单张 API 硬上限 1MB（1,048,576 B；转码安全目标线 900KB），超限在转存时才炸 —— 请压到 1MB 内或转 PNG/JPG（保留源图，由制作侧另出交付副本）。',
          severity: 'error',
        });
      }
      if (ext === 'webp') {
        const probe = probeMediaFile(f.abs);
        if (probe.animated) {
          issues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${assetKey}`,
            rule: 'animated_webp_downgraded',
            actual: { path: f.path, animated: true },
            expected: 'review: wechat converts animated webp to a static JPEG (wx_fmt=webp&animated=1 but JFIF bytes)',
            fix_hint: '公众号编辑器会把动图 WebP 转成静态 JPEG（R10 实测帧差 0）—— 要保动效请转 GIF（公众号正文最稳动图格式）。',
            severity: 'warning',
          });
        } else {
          issues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${assetKey}`,
            rule: 'static_webp_rejected',
            actual: { path: f.path, animated: false },
            expected: 'png/jpg/jpeg/gif (static webp is rejected by the mp editor)',
            fix_hint: '公众号编辑器拒收静态 webp（页面提示「有1个内容插入失败」）—— 请转 PNG 后重试。',
            severity: 'error',
          });
        }
      }
    }
    // ── B站专栏正文 GIF：驱动两段式通路 R11 已修（localImageFile/mimeOf 认 gif），
    //    但平台转存 CDN 后是否保留动画待 live 复验（R10 合成粘贴只证明编辑器收节点）──
    if (targetId === 'bilibili.article' && assetKey === 'inline_images' && ext === 'gif') {
      issues.push({
        target: targetId,
        field_path: `targets.${targetId}.assets.${assetKey}`,
        rule: 'bili_opus_gif_path_unverified',
        actual: f.path,
        expected: 'manual confirm animation survives bilibili CDN transfer after handoff',
        fix_hint: 'B站专栏 GIF 驱动通路已修（两段式可带 gif 文件粘贴），但平台转存 CDN 后是否保留动画未经 live 复验 —— 交接后人工确认动图存活；要确定性结果请预转首帧 PNG。',
        severity: 'warning',
      });
    }
    // ── 抖音长文正文 GIF：平台一律转静态 JPEG（CDN 扩展名 -image.jpeg，帧差 0）——
    //    平台行为不是缺陷；要动图走视频槽，或预转首帧 PNG 自己定结果 ──
    if (targetId === 'douyin.article' && assetKey === 'inline_images' && ext === 'gif') {
      issues.push({
        target: targetId,
        field_path: `targets.${targetId}.assets.${assetKey}`,
        rule: 'platform_converts_gif_static',
        actual: f.path,
        expected: 'review: douyin longform CDN stores every inline image as static JPEG',
        fix_hint: '抖音长文正文 GIF 会被平台转成静态 JPEG（R10 实测帧差 0，属平台行为非缺陷）—— 需要动效请发视频槽，或预转首帧 PNG 明确结果。',
        severity: 'warning',
      });
    }
    // ── 知乎正文：bmp 被转 jpg；宽 >1440 平台等比缩（高不缩）──
    if (targetId === 'zhihu.article' && assetKey === 'inline_images') {
      if (ext === 'bmp') {
        issues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${assetKey}`,
          rule: 'platform_converts_bmp_jpg',
          actual: f.path,
          expected: 'review: zhihu converts inline bmp to jpg',
          fix_hint: '知乎正文 bmp 会被平台转码成 jpg（R10 实测）—— 需要保格式请预转 PNG。',
          severity: 'warning',
        });
      }
      const probe = probeMediaFile(f.abs);
      if (maxWidthBehavior && probe.width && probe.width > maxWidthBehavior) {
        issues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${assetKey}`,
          rule: 'platform_downscales_width',
          actual: { path: f.path, width: probe.width, max_width: maxWidthBehavior },
          expected: `width <= ${maxWidthBehavior} (platform scales down proportionally; height untouched)`,
          fix_hint: `知乎正文宽度上限 ${maxWidthBehavior}（R10 实测等比缩放）—— 超宽图会被平台缩，需保像素请先自行缩图。`,
          severity: 'warning',
        });
      }
    }
    // ── 公众号正文宽 >2560 平台等比缩（高不缩）──
    if (targetId === 'wechat.article' && assetKey === 'inline_images' && ext !== 'webp') {
      const probe = probeMediaFile(f.abs);
      if (maxWidthBehavior && probe.width && probe.width > maxWidthBehavior) {
        issues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${assetKey}`,
          rule: 'platform_downscales_width',
          actual: { path: f.path, width: probe.width, max_width: maxWidthBehavior },
          expected: `width <= ${maxWidthBehavior} (platform scales down proportionally; height untouched)`,
          fix_hint: `公众号正文宽度上限 ${maxWidthBehavior}（R10 实测等比缩放）—— 超宽图会被平台缩，需保像素请先自行缩图。`,
          severity: 'warning',
        });
      }
    }
  }
  void spec;
  return issues;
}

export function resolvePublishJsonPath(inputPath) {
  const abs = path.resolve(String(inputPath || ''));
  try {
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
      return path.join(abs, 'publish.json');
    }
  } catch {
    /* leave as abs */
  }
  return abs;
}

const MAGIC_CHECK_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mov', 'mkv', 'webm']);

function verifyMediaMagic(absPath, ext, bytes) {
  const e = String(ext || '').replace(/^\./, '').toLowerCase();
  if (!MAGIC_CHECK_EXTS.has(e)) return { ok: true };
  if (bytes <= 0) {
    return { ok: false, expected: `${e} non-empty media bytes`, actual: '0 bytes' };
  }
  const readLen = Math.min(bytes, 16);
  const buf = Buffer.alloc(readLen);
  let bytesRead = 0;
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { ok: false, expected: `readable ${e} media`, actual: err.message };
  }
  const isPng = bytesRead >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a;
  const isJpeg = bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isGif = bytesRead >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a');
  const isWebp = bytesRead >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const isFtyp = bytesRead >= 12 && buf.toString('ascii', 4, 8) === 'ftyp';
  const isEbml = bytesRead >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;

  if (e === 'png' && !isPng) return { ok: false, expected: 'png (89 50 4E 47)', actual: buf.subarray(0, 8).toString('hex') };
  if ((e === 'jpg' || e === 'jpeg') && !isJpeg) return { ok: false, expected: 'jpeg (FF D8 FF)', actual: buf.subarray(0, 4).toString('hex') };
  if (e === 'gif' && !isGif) return { ok: false, expected: 'gif (GIF87a/GIF89a)', actual: buf.subarray(0, 6).toString('hex') };
  if (e === 'webp' && !isWebp) return { ok: false, expected: 'webp (RIFF..WEBP)', actual: buf.subarray(0, 12).toString('hex') };
  if ((e === 'mp4' || e === 'mov') && !isFtyp) return { ok: false, expected: 'mp4/mov (ftyp box)', actual: buf.subarray(0, 12).toString('hex') };
  if ((e === 'mkv' || e === 'webm') && !isEbml) return { ok: false, expected: `${e} (EBML header)`, actual: buf.subarray(0, 4).toString('hex') };
  return { ok: true };
}

function deriveAutoContentId(absPublish, bundleRootReal, rawText) {
  const stat = fs.statSync(absPublish);
  const stamp = new Date(stat.mtimeMs).toISOString().slice(0, 10).replace(/-/g, '');
  const baseName = path.basename(bundleRootReal) || path.basename(absPublish, path.extname(absPublish));
  const safeBase = baseName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'bundle';
  const digest8 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 8);
  return `${stamp}-${safeBase}-${digest8}`;
}

export function validateBundle(
  publishJsonPath,
  {
    targetsFilter = null,
    sourceCfg = null,
    schemasDir = DEFAULT_SCHEMAS_DIR,
    catalog = null,
    hashCache = null,
    stateless = false,
    now = Date.now(),
  } = {}
) {
  const issues = [];
  const bodyHashTargets = new Map();
  const absPublish = resolvePublishJsonPath(publishJsonPath);
  if (!fs.existsSync(absPublish)) {
    return {
      ok: false,
      code: 'BUNDLE_NOT_FOUND',
      issues: [
        {
          target: '_bundle',
          field_path: 'publish.json',
          rule: 'file_missing',
          actual: absPublish,
          expected: 'existing publish.json',
          fix_hint: 'Provide a valid path to publish.json (or a directory containing publish.json).',
          severity: 'error',
        },
      ],
      targets: {},
    };
  }

  const bundleRootReal = fs.realpathSync(path.dirname(absPublish));
  let rawPublishText;
  let bundle;
  try {
    rawPublishText = fs.readFileSync(absPublish, 'utf8');
    bundle = parseJsonDetectDuplicates(rawPublishText);
  } catch (e) {
    return {
      ok: false,
      code: e.code === 'DUPLICATE_KEY' ? 'DUPLICATE_KEY' : 'INVALID_JSON',
      issues: [
        {
          target: '_bundle',
          field_path: e.key || '$',
          rule: e.code === 'DUPLICATE_KEY' ? 'duplicate_key' : 'invalid_json',
          actual: e.message,
          expected: 'valid JSON with unique keys',
          fix_hint: 'Fix JSON syntax or remove duplicate keys.',
          severity: 'error',
        },
      ],
      targets: {},
    };
  }

  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
    return {
      ok: false,
      code: 'INVALID_BUNDLE',
      issues: [
        {
          target: '_bundle',
          field_path: '$',
          rule: 'invalid_type',
          actual: typeof bundle,
          expected: 'object',
          fix_hint: 'Root of publish.json must be a JSON object.',
          severity: 'error',
        },
      ],
      targets: {},
    };
  }

  // Top-level unknown keys & forbidden publish_mode
  for (const k of Object.keys(bundle)) {
    if (k === 'publish_mode') {
      issues.push({
        target: '_bundle',
        field_path: 'publish_mode',
        rule: 'forbidden_key',
        actual: bundle.publish_mode,
        expected: 'absent (use CLI --mode instead)',
        fix_hint: 'Remove publish_mode from publish.json; mode is supplied only via CLI --mode.',
        severity: 'error',
      });
    } else if (!TOP_LEVEL_KEYS.has(k)) {
      issues.push({
        target: '_bundle',
        field_path: k,
        rule: 'unknown_key',
        actual: k,
        expected: [...TOP_LEVEL_KEYS].join(' | '),
        fix_hint: `Remove unknown top-level key "${k}".`,
        severity: 'error',
      });
    }
  }

  // Version check (major.minor; 1.x strictly, 2.x enables single-file relaxed metadata/manifest).
  // In --stateless mode, omitted schema_version defaults to "2.0".
  const hasExplicitVersion = bundle.schema_version !== undefined && bundle.schema_version !== null && bundle.schema_version !== '';
  const ver = hasExplicitVersion ? String(bundle.schema_version) : stateless ? '2.0' : '';
  const vm = ver.match(/^(\d+)\.(\d+)$/);
  const majorVer = vm ? Number(vm[1]) : 0;
  if (!vm || (majorVer !== 1 && majorVer !== 2)) {
    issues.push({
      target: '_bundle',
      field_path: 'schema_version',
      rule: 'unsupported_version',
      actual: bundle.schema_version ?? null,
      expected: '1.x or 2.x (e.g. "1.0" or "2.0")',
      fix_hint: 'Set schema_version to "1.0" (strict) or "2.0" (stateless single-file capable).',
      severity: 'error',
    });
  }

  const isV2 = majorVer === 2;
  const relaxedMode = Boolean(stateless || isV2);

  let resolvedContentId = typeof bundle.content_id === 'string' ? bundle.content_id.trim() : '';
  let contentIdAutoGenerated = false;
  if (!resolvedContentId) {
    if (relaxedMode && (bundle.content_id === undefined || bundle.content_id === null)) {
      resolvedContentId = deriveAutoContentId(absPublish, bundleRootReal, rawPublishText);
      contentIdAutoGenerated = true;
    } else {
      issues.push({
        target: '_bundle',
        field_path: 'content_id',
        rule: 'required',
        actual: bundle.content_id ?? null,
        expected: 'non-empty string',
        fix_hint: 'Provide a stable content_id string (or use schema_version "2.0" / --stateless).',
        severity: 'error',
      });
    }
  }

  if (resolvedContentId && !isSafeDeliveryName(resolvedContentId)) {
    issues.push({
      target: '_bundle', field_path: 'content_id', rule: 'invalid_path',
      actual: resolvedContentId, expected: 'single safe directory name',
      fix_hint: 'content_id 必须是单个有效目录名，不能包含路径分隔符、保留名或末尾的点。',
      severity: 'error',
    });
  }

  let resolvedRevision = bundle.revision;
  if (bundle.revision === undefined || bundle.revision === null) {
    if (relaxedMode) {
      resolvedRevision = 1;
    } else {
      issues.push({
        target: '_bundle',
        field_path: 'revision',
        rule: 'invalid_type',
        actual: bundle.revision ?? null,
        expected: 'integer >= 1',
        fix_hint: 'Set revision to integer >= 1 (or use schema_version "2.0" / --stateless).',
        severity: 'error',
      });
      resolvedRevision = 0;
    }
  } else if (!Number.isInteger(bundle.revision) || bundle.revision < 1) {
    issues.push({
      target: '_bundle',
      field_path: 'revision',
      rule: 'invalid_type',
      actual: bundle.revision ?? null,
      expected: 'integer >= 1',
      fix_hint: 'Set revision to integer >= 1.',
      severity: 'error',
    });
  }

  // Validate assets.json manifest (optional when schema_version=2.x or --stateless)
  const manifestRel = bundle.manifest;
  const manifestOmitted = manifestRel === undefined || manifestRel === null;
  const hasManifest = !(relaxedMode && manifestOmitted);
  const manifestFiles = new Map();
  let manifestDigest = '';
  if (hasManifest) {
    const safeManifest = resolveSafeBundleFile(bundleRootReal, manifestRel);
    if (!safeManifest.ok) {
      issues.push({
        target: '_bundle',
        field_path: 'manifest',
        rule: safeManifest.rule,
        actual: manifestRel ?? null,
        expected: 'relative path to assets.json inside bundle root',
        fix_hint: safeManifest.reason,
        severity: 'error',
      });
    } else {
      try {
        const mRaw = fs.readFileSync(safeManifest.abs, 'utf8');
        manifestDigest = crypto.createHash('sha256').update(mRaw).digest('hex').slice(0, 16);
        const mObj = parseJsonDetectDuplicates(mRaw);
        if (!mObj || !Array.isArray(mObj.files)) {
          issues.push({
            target: '_bundle',
            field_path: 'manifest.files',
            rule: 'invalid_type',
            actual: typeof mObj?.files,
            expected: 'array of { path, bytes, sha256 }',
            fix_hint: 'assets.json must contain a files array.',
            severity: 'error',
          });
        } else {
          for (let idx = 0; idx < mObj.files.length; idx++) {
            const item = mObj.files[idx];
            const fp = `manifest.files[${idx}]`;
            if (!item || typeof item !== 'object') {
              issues.push({
                target: '_bundle',
                field_path: fp,
                rule: 'invalid_type',
                actual: item,
                expected: '{ path, bytes, sha256 }',
                fix_hint: 'Each assets.json entry must be an object.',
                severity: 'error',
              });
              continue;
            }
            const resolved = resolveSafeBundleFile(bundleRootReal, item.path);
            if (!resolved.ok) {
              issues.push({
                target: '_bundle',
                field_path: `${fp}.path`,
                rule: resolved.rule,
                actual: item.path,
                expected: 'existing relative file inside bundle root',
                fix_hint: resolved.reason,
                severity: 'error',
              });
              continue;
            }
            const actualBytes = resolved.stat.size;
            if (Number(item.bytes) !== actualBytes) {
              issues.push({
                target: '_bundle',
                field_path: `${fp}.bytes`,
                rule: 'BUNDLE_CHANGED',
                actual: actualBytes,
                expected: item.bytes,
                fix_hint: `File ${resolved.rel} size changed (${item.bytes} -> ${actualBytes}); re-generate assets.json.`,
                severity: 'error',
              });
              continue;
            }
            const cacheKey = `${resolved.abs}|${actualBytes}|${resolved.stat.mtimeMs}`;
            let actualHash = hashCache?.get(cacheKey);
            if (!actualHash) {
              actualHash = sha256File(resolved.abs);
              if (hashCache) hashCache.set(cacheKey, actualHash);
            }
            if (actualHash !== item.sha256) {
              issues.push({
                target: '_bundle',
                field_path: `${fp}.sha256`,
                rule: 'BUNDLE_CHANGED',
                actual: actualHash,
                expected: item.sha256,
                fix_hint: `File ${resolved.rel} digest changed; re-generate assets.json.`,
                severity: 'error',
              });
              continue;
            }
            manifestFiles.set(resolved.rel, {
              path: resolved.rel,
              abs: resolved.abs,
              bytes: actualBytes,
              sha256: actualHash,
              mtimeMs: resolved.stat.mtimeMs,
            });
          }
        }
      } catch (e) {
        issues.push({
          target: '_bundle',
          field_path: 'manifest',
          rule: e.code === 'DUPLICATE_KEY' ? 'duplicate_key' : 'invalid_json',
          actual: e.message,
          expected: 'valid assets.json',
          fix_hint: 'Ensure assets.json is valid JSON with unique keys.',
          severity: 'error',
        });
      }
    }
  } else {
    manifestDigest = crypto.createHash('sha256').update(rawPublishText, 'utf8').digest('hex').slice(0, 16);
  }

  // Bail early if whole-bundle envelope is structurally broken
  const targetSpecs = loadTargetSpecs({ schemasDir });
  const rawTargets = bundle.targets;
  if (!rawTargets || typeof rawTargets !== 'object' || Array.isArray(rawTargets)) {
    issues.push({
      target: '_bundle',
      field_path: 'targets',
      rule: 'required',
      actual: typeof rawTargets,
      expected: 'non-empty object keyed by <platform>.<format>',
      fix_hint: 'Provide targets object.',
      severity: 'error',
    });
    return {
      ok: false,
      code: 'INVALID_BUNDLE',
      schema_version: ver,
      content_id: resolvedContentId || '',
      revision: resolvedRevision || 0,
      has_manifest: hasManifest,
      stateless: Boolean(relaxedMode),
      issues,
      targets: {},
    };
  }

  const filterSet =
    Array.isArray(targetsFilter) && targetsFilter.length
      ? new Set(targetsFilter.map((s) => String(s).trim()).filter(Boolean))
      : null;

  const commonRaw = normalizeLegacyAliases(bundle.common || {}, issues, '_common');

  // Check managed source planned targets for missing_target
  if (sourceCfg && Array.isArray(sourceCfg.platforms)) {
    for (const sp of sourceCfg.platforms) {
      if (!sp || !sp.key) continue;
      if (sp.enabled === false || sp.mode === 'retired' || sp.mode === 'off' || isRetired(sp.key)) continue;
      const pLine = String(
        sp.line ||
          (sp.key === 'bilibili' || sp.key === 'shipinhao'
            ? 'video'
            : sp.key.includes('article') || sp.key.includes('opus') || sp.key.includes('card')
              ? 'longform'
              : 'image')
      ).toLowerCase();
      const expectedTarget = legacySlotToTarget(sp.slot || sp.key, pLine, { schemasDir });
      if (!expectedTarget) continue;
      if (filterSet && !filterSet.has(expectedTarget)) continue;
      const tEntry = rawTargets[expectedTarget];
      if (!tEntry) {
        issues.push({
          target: expectedTarget,
          field_path: `targets.${expectedTarget}`,
          rule: 'missing_target',
          actual: null,
          expected: 'target entry present (or enabled: false with exclude_reason)',
          fix_hint: `Add "${expectedTarget}" under targets or mark enabled: false with exclude_reason.`,
          severity: 'error',
        });
      } else if (tEntry.enabled === false && !String(tEntry.exclude_reason || '').trim()) {
        issues.push({
          target: expectedTarget,
          field_path: `targets.${expectedTarget}.exclude_reason`,
          rule: 'missing_exclude_reason',
          actual: null,
          expected: 'non-empty exclude_reason when enabled is false',
          fix_hint: 'Explain why this planned target is disabled.',
          severity: 'error',
        });
      }
    }
  }

  const targetResults = {};

  for (const id of filterSet || []) {
    if (!Object.hasOwn(rawTargets, id) && !issues.some((i) => i.target === id && i.rule === 'missing_target')) {
      issues.push({ target: id, field_path: 'targets.' + id, rule: 'missing_target', severity: 'error',
        fix_hint: '指定的目标不在 publish.json 中，请核对 --targets 和 targets。' });
    }
  }

  for (const [targetId, tEntry] of Object.entries(rawTargets)) {
    if (filterSet && !filterSet.has(targetId)) continue;
    const spec = targetSpecs.get(targetId);
    if (!spec) {
      issues.push({
        target: targetId,
        field_path: `targets.${targetId}`,
        rule: 'unknown_target',
        actual: targetId,
        expected: [...targetSpecs.keys()].join(' | '),
        fix_hint: `Use a known target ID instead of "${targetId}".`,
        severity: 'error',
      });
      continue;
    }

    const tIssues = [];
    if (!tEntry || typeof tEntry !== 'object' || Array.isArray(tEntry)) {
      tIssues.push({
        target: targetId,
        field_path: `targets.${targetId}`,
        rule: 'invalid_type',
        actual: typeof tEntry,
        expected: 'object',
        fix_hint: 'Target entry must be an object.',
        severity: 'error',
      });
      targetResults[targetId] = { ok: false, errors: tIssues, warnings: [], merged_fields: {}, field_sources: {} };
      issues.push(...tIssues);
      continue;
    }

    for (const tk of Object.keys(tEntry)) {
      if (!TARGET_ENTRY_KEYS.has(tk)) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.${tk}`,
          rule: 'unknown_key',
          actual: tk,
          expected: [...TARGET_ENTRY_KEYS].join(' | '),
          fix_hint: `Remove unknown key "${tk}" from target entry.`,
          severity: 'error',
        });
      }
    }

    if (typeof tEntry.enabled !== 'boolean') {
      tIssues.push({
        target: targetId,
        field_path: `targets.${targetId}.enabled`,
        rule: 'required',
        actual: tEntry.enabled ?? null,
        expected: 'boolean',
        fix_hint: 'Set enabled: true or false.',
        severity: 'error',
      });
    }

    if (tEntry.enabled === false) {
      targetResults[targetId] = {
        ok: tIssues.every((x) => x.severity !== 'error'),
        enabled: false,
        exclude_reason: tEntry.exclude_reason || '',
        errors: tIssues.filter((x) => x.severity === 'error'),
        warnings: tIssues.filter((x) => x.severity === 'warning'),
        merged_fields: {},
        field_sources: {},
      };
      issues.push(...tIssues);
      continue;
    }

    const sourcePlatform = sourceCfg
      ? (sourceCfg.platforms || []).find(
        (x) => (x.slot || x.key) === spec.legacy_slot || x.key === spec.platform
      )
      : null;

    // Verify assets declared by target are in assets.json and safe
    const declaredAssets = tEntry.assets && typeof tEntry.assets === 'object' ? tEntry.assets : {};
    const resolvedAssets = {};
    if (targetId === 'x.post' && declaredAssets.video !== undefined) {
      if (typeof declaredAssets.video !== 'string') {
        tIssues.push({
          target: targetId, field_path: 'targets.x.post.assets.video', rule: 'invalid_type',
          actual: declaredAssets.video, expected: 'string',
          fix_hint: 'x.post 仅支持一个视频，请将 assets.video 设为单个相对路径。',
          severity: 'error',
        });
      } else if (Array.isArray(declaredAssets.images) && declaredAssets.images.length) {
        tIssues.push({
          target: targetId, field_path: 'targets.x.post.assets.video', rule: 'x_media_conflict',
          actual: { images: declaredAssets.images.length, video: true }, expected: 'images or video',
          fix_hint: 'X_MEDIA_CONFLICT: x.post 不能同时附加 images 和 video，请只保留图片或单个视频。',
          severity: 'error',
        });
      }
    }
    for (const [ak, specAsset] of Object.entries(spec.assets || {})) {
      if (!isAssetSlotKey(ak)) continue;
      const val = declaredAssets[ak];
      // Empty optional albums are omitted for text-only and video-only posts.
      if (specAsset.status === 'optional' && specAsset.type === 'string[]' && Array.isArray(val) && !val.length) continue;
      if (specAsset.type === 'string' && Array.isArray(val)) {
        tIssues.push({ target: targetId, field_path: 'targets.' + targetId + '.assets.' + ak,
          rule: 'invalid_type', actual: 'array', expected: 'string', severity: 'error',
          fix_hint: '此素材槽位只接收一个相对文件路径。' });
        continue;
      }
      if (val === undefined) {
        if (specAsset.status === 'required') {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'missing_required_asset',
            actual: null,
            expected: specAsset.type,
            fix_hint: `Provide asset "${ak}" in targets.${targetId}.assets.`,
            severity: 'error',
          });
        }
        continue;
      }
      const list = Array.isArray(val) ? val : [val];
      if (specAsset.type === 'string[]' && !Array.isArray(val)) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'invalid_type',
          actual: typeof val,
          expected: 'string[]',
          fix_hint: `Asset "${ak}" must be an array of relative paths.`,
          severity: 'error',
        });
        continue;
      }
      if (specAsset.min && list.length < specAsset.min) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'min_items',
          actual: list.length,
          expected: `>= ${specAsset.min}`,
          fix_hint: `Provide at least ${specAsset.min} file(s) for "${ak}".`,
          severity: 'error',
        });
      }
      if (specAsset.max && list.length > specAsset.max) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'max_items',
          actual: list.length,
          expected: `<= ${specAsset.max}`,
          fix_hint: `Keep "${ak}" within ${specAsset.max} item(s).`,
          severity: 'error',
        });
      }
      const sourceAssetLimit = sourcePlatform?.asset_limits?.[ak];
      const sourceMin = Number.isFinite(sourceAssetLimit?.min) ? sourceAssetLimit.min : null;
      const sourceMax = Number.isFinite(sourceAssetLimit?.max) ? sourceAssetLimit.max : null;
      if ((sourceMin !== null && list.length < sourceMin) ||
          (sourceMax !== null && list.length > sourceMax)) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'source_asset_count_limit',
          actual: { count: list.length, min: sourceMin, max: sourceMax },
          expected: `${sourceMin === null ? '' : `>= ${sourceMin}`}${sourceMin !== null && sourceMax !== null ? ' and ' : ''}${sourceMax === null ? '' : `<= ${sourceMax}`} item(s) per source specification`,
          fix_hint: `按 sources.yaml 中 ${spec.platform} 的图集规格调整 "${ak}" 数量；schema 上限只表示平台能力。`,
          severity: 'warning',
        });
      }
      if (val !== undefined && specAsset.alias_warning) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'legacy_asset_alias',
          actual: ak,
          expected: specAsset.legacy_alias_of || 'canonical cover key',
          fix_hint: specAsset.alias_warning,
          severity: 'warning',
        });
      }
      const resolvedList = [];
      for (const rel of list) {
        const sRes = resolveSafeBundleFile(bundleRootReal, rel);
        if (!sRes.ok) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: sRes.rule,
            actual: rel,
            expected: 'safe relative file inside bundle',
            fix_hint: sRes.reason,
            severity: 'error',
          });
          continue;
        }
        let fileRecord;
        const ext = path.extname(sRes.rel).replace(/^\./, '').toLowerCase();
        if (hasManifest) {
          if (!manifestFiles.has(sRes.rel)) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.assets.${ak}`,
              rule: 'unlisted_in_manifest',
              actual: sRes.rel,
              expected: 'listed in assets.json',
              fix_hint: `Add "${sRes.rel}" to assets.json before validating.`,
              severity: 'error',
            });
            continue;
          }
          fileRecord = manifestFiles.get(sRes.rel);
        } else {
          const magic = verifyMediaMagic(sRes.abs, ext, sRes.stat.size);
          if (!magic.ok) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.assets.${ak}`,
              rule: 'invalid_media_magic',
              actual: { path: sRes.rel, detected: magic.actual },
              expected: magic.expected,
              fix_hint: `File "${sRes.rel}" content does not match expected ${magic.expected} format.`,
              severity: 'error',
            });
            continue;
          }
          fileRecord = {
            path: sRes.rel,
            abs: sRes.abs,
            bytes: sRes.stat.size,
            sha256: '',
            mtimeMs: sRes.stat.mtimeMs,
          };
        }
        if (specAsset.formats && specAsset.formats.length) {
          if (!specAsset.formats.includes(ext)) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.assets.${ak}`,
              rule: 'unsupported_format',
              actual: ext,
              expected: specAsset.formats.join(' | '),
              fix_hint: `Convert "${sRes.rel}" to ${specAsset.formats.join('/')}.`,
              severity: 'error',
            });
          }
        }
        if (Number.isFinite(specAsset.min_bytes) && specAsset.min_bytes > 0 && fileRecord.bytes < specAsset.min_bytes) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'min_bytes',
            actual: fileRecord.bytes,
            expected: `>= ${specAsset.min_bytes} bytes`,
            fix_hint: `File "${sRes.rel}" (${fileRecord.bytes} bytes) is below platform minimum of ${specAsset.min_bytes} bytes.`,
            severity: 'error',
          });
        }
        if (Number.isFinite(specAsset.max_bytes) && specAsset.max_bytes > 0 && fileRecord.bytes > specAsset.max_bytes) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'max_bytes',
            actual: fileRecord.bytes,
            expected: `<= ${specAsset.max_bytes} bytes`,
            fix_hint: `File "${sRes.rel}" (${fileRecord.bytes} bytes) exceeds platform maximum of ${specAsset.max_bytes} bytes.`,
            severity: 'error',
          });
        } else if (
          Number.isFinite(specAsset.recommended_max_bytes) &&
          specAsset.recommended_max_bytes > 0 &&
          fileRecord.bytes > specAsset.recommended_max_bytes
        ) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'recommended_max_bytes_exceeded',
            actual: fileRecord.bytes,
            expected: `<= ${specAsset.recommended_max_bytes} bytes (compatibility safe line)`,
            fix_hint: `File "${sRes.rel}" (${fileRecord.bytes} bytes) exceeds compatibility line of ${specAsset.recommended_max_bytes} bytes (e.g. YouTube Movies / mobile App 2 MiB cap; desktop/API allows up to ${specAsset.max_bytes} bytes).`,
            severity: 'warning',
          });
        }
        resolvedList.push(fileRecord);
      }
      const allowsImageFiles = Array.isArray(specAsset.formats) &&
        specAsset.formats.some((format) => IMAGE_FORMATS.has(String(format).toLowerCase()));
      if (allowsImageFiles && Array.isArray(val) && resolvedList.length > 1) {
        const images = resolvedList.map(({ abs, path, bytes }) => {
          const { width, height } = probeMediaFile(abs);
          return { path, bytes, width, height };
        }).filter((x) => x.width && x.height);
        if (new Set(images.map((x) => `${x.width}x${x.height}`)).size > 1) {
          tIssues.push({
            target: targetId, field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'mixed_image_dimensions', actual: images, expected: 'review before manual handoff',
            fix_hint: '多图素材尺寸不一致，请核对画面比例、顺序及体积。保留原图，按需由制作侧另导出交付副本。',
            severity: 'warning',
          });
        }
      }
      if (specAsset.aspect && resolvedList.length === 1 && resolvedList[0]) {
        // 封面画面比例把关：schema 里这一项约定了 aspect 才查（现为知乎专栏文章 cover = 16:9）。
        // 比例不对的封面传上去会被平台硬裁 —— 在交接之前就拦下。
        tIssues.push(...judgeCoverAspect({ targetId, asset: ak, aspect: specAsset.aspect, file: resolvedList[0].abs }));
      }
      if (spec.line === 'image' && ak === 'images') {
        const oversized = resolvedList.filter((image) => image.bytes > 20 * 1024 * 1024);
        if (oversized.length) {
          tIssues.push({
            target: targetId, field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'large_image_review', actual: oversized.map(({ path, bytes }) => ({ path, bytes })),
            expected: 'producer review; 20 MiB is an advisory threshold, not a platform limit',
            fix_hint: '大图仅提示人工复核。按生产方确认的交付规格生成副本，保留源图，不得在校验或发布流程中静默改图。',
            severity: 'warning',
          });
        }
      }
    resolvedAssets[ak] = Array.isArray(val) ? resolvedList : resolvedList[0] || null;
    // ── R11 格式行为契约（R10 live 实验 + 静态审计证据，全部离线可判）────────
    tIssues.push(...judgeInlineFormatBehavior({ targetId, spec, assetKey: ak, files: resolvedList }));
  }

    // Check unknown asset keys
    for (const ak of Object.keys(declaredAssets)) {
      if (!isAssetSlotKey(ak) || !spec.assets || !spec.assets[ak]) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.assets.${ak}`,
          rule: 'unknown_asset_slot',
          actual: ak,
          expected: Object.keys(spec.assets || {}).filter(isAssetSlotKey).join(' | '),
          fix_hint: `Remove unknown asset key "${ak}".`,
          severity: 'error',
        });
      }
    }

    // Merge fields: source defaults -> common -> targets[id].fields
    const rawTargetFields = normalizeLegacyAliases(tEntry.fields || {}, tIssues, targetId);
    const sourceDefaults = {};
    if (sourceCfg) {
      const col = sourceCfg.collections?.[spec.platform];
      if (col && spec.fields?.collection && spec.fields.collection.status !== 'unsupported') {
        sourceDefaults.collection = String(col).trim();
      }
      const sp = sourcePlatform;
      if (sp?.album && spec.fields?.collection && spec.fields.collection.status !== 'unsupported') {
        sourceDefaults.collection = String(sp.album).trim();
      }
      for (const fk of ['category', 'sub', 'field']) {
        if (sp?.[fk] !== undefined && spec.fields?.[fk] && spec.fields[fk].status !== 'unsupported') {
          sourceDefaults[fk] = sp[fk];
        }
      }
    }

    const mergedFields = {};
    const fieldSources = {};
    const specFields = spec.fields || {};

    // Check unknown keys in target fields (allow inline `body` whenever target has `body_file`)
    const supportsInlineBody = Boolean(specFields.body_file);
    for (const fk of Object.keys(rawTargetFields)) {
      if (fk === 'body' && supportsInlineBody) continue;
      if (!specFields[fk]) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'unknown_field',
          actual: fk,
          expected: Object.keys(specFields).join(' | '),
          fix_hint: `Remove unknown field "${fk}" from ${targetId}.`,
          severity: 'error',
        });
      }
    }

    // Inline `body` string resolution (alternative to `body_file`; if both set on target, `body_file` wins + advisory warning)
    const hasTargetBody = supportsInlineBody && Object.prototype.hasOwnProperty.call(rawTargetFields, 'body');
    const hasCommonBody = supportsInlineBody && Object.prototype.hasOwnProperty.call(commonRaw, 'body');
    const hasTargetBodyFile = supportsInlineBody && Object.prototype.hasOwnProperty.call(rawTargetFields, 'body_file');
    const hasCommonBodyFile = supportsInlineBody && Object.prototype.hasOwnProperty.call(commonRaw, 'body_file');
    let inlineBodyUsed = false;
    let inlineBodyValid = false;
    if (hasTargetBody && hasTargetBodyFile) {
      tIssues.push({
        target: targetId,
        field_path: `targets.${targetId}.fields.body`,
        rule: 'body_and_body_file_both_set',
        actual: { body: '<inline>', body_file: rawTargetFields.body_file },
        expected: 'either fields.body OR fields.body_file (body_file takes precedence)',
        fix_hint: '同时提供了 body 与 body_file，已按优先级采用 body_file 并忽略内联 body。建议只保留其一。',
        severity: 'warning',
      });
    } else if (supportsInlineBody && !hasTargetBodyFile && (hasTargetBody || (!hasCommonBodyFile && hasCommonBody))) {
      const bodyOrigin = hasTargetBody ? 'target' : 'common';
      const rawBody = hasTargetBody ? rawTargetFields.body : commonRaw.body;
      const bodyPath = hasTargetBody ? `targets.${targetId}.fields.body` : 'common.body';
      inlineBodyUsed = true;
      if (typeof rawBody !== 'string') {
        tIssues.push({
          target: targetId,
          field_path: bodyPath,
          rule: 'invalid_type',
          actual: typeof rawBody,
          expected: 'non-empty string',
          fix_hint: 'Set "body" to a non-empty UTF-8 string (or provide body_file).',
          severity: 'error',
        });
      } else if (rawBody.trim() === '') {
        tIssues.push({
          target: targetId,
          field_path: bodyPath,
          rule: 'empty_string',
          actual: rawBody,
          expected: 'non-empty string (or omit key)',
          fix_hint: 'Do not pass empty/whitespace string for "body".',
          severity: 'error',
        });
      } else {
        inlineBodyValid = true;
        validateProseContent({
          bodyText: rawBody,
          sourceLabel: 'inline fields.body',
          fieldPath: bodyPath,
          targetId,
          spec,
          fSpec: specFields.body_file,
          sourcePlatform,
          resolvedAssets,
          bodyHashTargets,
          tIssues,
        });
        mergedFields.body = rawBody;
        fieldSources.body = { source: bodyOrigin, value: rawBody };
      }
    }

    // Validate common projection & target overrides
    for (const [fk, fSpec] of Object.entries(specFields)) {
      const hasTarget = Object.prototype.hasOwnProperty.call(rawTargetFields, fk);
      const hasCommon = Object.prototype.hasOwnProperty.call(commonRaw, fk);
      const hasSource = Object.prototype.hasOwnProperty.call(sourceDefaults, fk);

      let chosen;
      let origin = 'unset';
      if (hasTarget) {
        chosen = rawTargetFields[fk];
        origin = 'target';
      } else if (hasCommon) {
        chosen = commonRaw[fk];
        origin = 'common';
      } else if (hasSource) {
        chosen = sourceDefaults[fk];
        origin = 'source_default';
      }

      // ── v2.7.0 定时发布契约（schedule-window.mjs）：格式 / 窗口 / 无定时能力 离线快速失败 ──
      // 兼容 token（true / readonly_verify / verified_readonly）规整成字符串再走下面通用校验。
      if (fk === 'schedule_at' && chosen !== undefined && chosen !== null) {
        const schedWin = fSpec.schedule_window || null;
        const ev = evaluateScheduleField({
          value: chosen,
          scheduleWindow: schedWin,
          scheduleSupport: spec.schedule_support || null,
          now,
        });
        if (!ev.ok) {
          tIssues.push({
            target: targetId,
            field_path: hasTarget ? `targets.${targetId}.fields.schedule_at` : `common.schedule_at`,
            rule: ev.code || SCHEDULE_CODES.FORMAT_INVALID,
            actual: chosen,
            expected: ev.expected || 'ISO-8601 带时区时刻 / true|readonly_verify|verified_readonly / false 省略',
            fix_hint: ev.message || 'schedule_at 不满足该平台定时窗口',
            severity: 'error',
          });
          continue;
        }
        if (ev.kind === 'verify') chosen = 'readonly_verify';
      }

      if (fSpec.status === 'forbidden_write') {
        // R11 只读禁止写入清单（R10 #13）：授权平台自动行为 / 广告 / 商业 / 激励 / 付费类开关，
        // 契约里登记占位但不许写值 —— 给值即 error（R11-N5），缺省 = 保持平台默认，无告警。
        if (hasTarget || (hasCommon && commonRaw[fk] !== undefined && commonRaw[fk] !== null)) {
          if (hasTarget || hasCommon) {
            tIssues.push({
              target: targetId,
              field_path: hasTarget ? `targets.${targetId}.fields.${fk}` : `common.${fk}`,
              rule: 'forbidden_field',
              actual: hasTarget ? rawTargetFields[fk] : commonRaw[fk],
              expected: 'omitted (read-only: writing this toggle would change platform behavior)',
              fix_hint: `字段 "${fk}" 在 ${targetId} 上只读禁止写入${fSpec.reason ? '：' + fSpec.reason : ''}。请删除该字段，保持平台默认态。`,
              severity: 'error',
            });
          }
        }
        continue;
      }

      if (fSpec.status === 'unsupported') {
        if (hasTarget || (hasCommon && commonRaw[fk] !== undefined && commonRaw[fk] !== null)) {
          // Only error if target explicitly specifies it, OR if common specifies a non-matching capability explicitly requested
          if (hasTarget) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'unsupported_field',
              actual: rawTargetFields[fk],
              expected: 'omitted (unsupported in current phase)',
              fix_hint: `Field "${fk}" is unsupported on ${targetId} (${fSpec.reason || 'Appendix B'}); remove it.`,
              severity: 'error',
            });
          }
        }
        continue;
      }

      if (chosen === undefined) {
        if (fk === 'body_file' && inlineBodyUsed) {
          fieldSources[fk] = {
            source: inlineBodyValid ? 'satisfied_by_inline_body' : 'inline_body_invalid',
            value: undefined,
          };
          continue;
        }
        if (fSpec.status === 'required') {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'missing_required_field',
            actual: null,
            expected: fSpec.type,
            fix_hint: `Provide required field "${fk}" for ${targetId}.`,
            severity: 'error',
          });
        } else {
          // R11 page_required（R10 #1 #2）：页面必填但契约保持 optional（兼容既有 bundle）——
          // 缺省出 warning：表单不完整（如微博视频「类型*/内容声明*」不填发布按钮恒 disabled），
          // 交接前人工确认或由驱动按合规默认补。
          if (fSpec.page_required) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'page_required_field_unset',
              actual: null,
              expected: `${fSpec.type} (required by the platform form, optional in this contract for bundle compatibility)`,
              fix_hint: `页面必填项 "${fk}" 未给值${fSpec.note ? ' —— ' + fSpec.note.split('。')[0] : ''}；不填可能卡在发布按钮 disabled，请显式给值或交接后人工确认。`,
              severity: 'warning',
            });
          }
          fieldSources[fk] = { source: 'skipped_unset', value: undefined };
        }
        continue;
      }

      if (chosen === null) {
        if (fSpec.nullable === true) {
          fieldSources[fk] = { source: `${origin}:explicit_null`, value: null };
          continue;
        }
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'null_not_allowed',
          actual: null,
          expected: fSpec.type,
          fix_hint: `Field "${fk}" does not allow null; omit the key to inherit or provide a valid ${fSpec.type}.`,
          severity: 'error',
        });
        continue;
      }

      if (typeof chosen === 'string' && chosen.trim() === '') {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'empty_string',
          actual: chosen,
          expected: 'non-empty string (or omit key)',
          fix_hint: `Do not pass empty/whitespace string for "${fk}".`,
          severity: 'error',
        });
        continue;
      }

      // Type checks (boolean false, 0, [] preserved explicitly!)
      if (fSpec.type === 'boolean' && typeof chosen !== 'boolean') {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'invalid_type',
          actual: typeof chosen,
          expected: 'boolean',
          fix_hint: `Set "${fk}" to true or false.`,
          severity: 'error',
        });
        continue;
      }
      if (fSpec.type === 'string' && typeof chosen !== 'string') {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'invalid_type',
          actual: typeof chosen,
          expected: 'string',
          fix_hint: `Set "${fk}" to a string.`,
          severity: 'error',
        });
        continue;
      }
      if (fSpec.type === 'string[]') {
        if (!Array.isArray(chosen) || chosen.some((x) => typeof x !== 'string')) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'invalid_type',
            actual: chosen,
            expected: 'string[]',
            fix_hint: `Set "${fk}" to an array of strings.`,
            severity: 'error',
          });
          continue;
        }
        if (fSpec.max_items && chosen.length > fSpec.max_items) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'max_items',
            actual: chosen.length,
            expected: `<= ${fSpec.max_items}`,
            fix_hint: `Reduce "${fk}" to at most ${fSpec.max_items} items.`,
            severity: 'error',
          });
        }
        if (fSpec.no_spaces_severity === 'warning' || fSpec.tags_format?.no_spaces) {
          const spaced = chosen.filter((x) => /\s/.test(x));
          if (spaced.length) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'tags_contain_spaces',
              actual: spaced,
              expected: 'tags without whitespace (spaces split chips on Bilibili/Douyin)',
              fix_hint: `标签含空格可能在平台输入框中被拆分成多个 chip 或丢失：${spaced.join(', ')}。建议移除空格。`,
              severity: 'warning',
            });
          }
        }
        const totalMaxChars = Number(fSpec.total_max_chars || fSpec.total_chars_max || 0);
        if (totalMaxChars > 0 && chosen.length > 0) {
          const totalChars =
            chosen.reduce((sum, tag) => sum + charLen(tag) + (/\s/.test(tag) ? 2 : 0), 0) +
            Math.max(0, chosen.length - 1);
          if (totalChars > totalMaxChars) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'tags_total_max_chars',
              actual: totalChars,
              expected: `<= ${totalMaxChars} chars (including commas, plus +2 quotes per tag containing spaces)`,
              fix_hint: `"${fk}" 总字符数 ${totalChars} 超过上限 ${totalMaxChars}（含逗号分隔符，含空格标签额外 +2 双引号字符）。请精简标签列表。`,
              severity: 'error',
            });
          }
        }
        const sourceFieldLimit = sourcePlatform?.field_limits?.[fk];
        const sourceFieldMin = Number.isFinite(sourceFieldLimit?.min_items)
          ? sourceFieldLimit.min_items : null;
        const sourceFieldMax = Number.isFinite(sourceFieldLimit?.max_items)
          ? sourceFieldLimit.max_items : null;
        if ((sourceFieldMin !== null && chosen.length < sourceFieldMin) ||
            (sourceFieldMax !== null && chosen.length > sourceFieldMax)) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'source_field_count_limit',
            actual: { field: fk, count: chosen.length, min: sourceFieldMin, max: sourceFieldMax },
            expected: `${sourceFieldMin === null ? '' : `>= ${sourceFieldMin}`}${sourceFieldMin !== null && sourceFieldMax !== null ? ' and ' : ''}${sourceFieldMax === null ? '' : `<= ${sourceFieldMax}`} item(s) per source specification`,
            fix_hint: `按 sources.yaml 中 ${spec.platform} 的字段规格调整 "${fk}" 数量；schema 上限只表示平台能力。`,
            severity: 'warning',
          });
        }
      }
      if (fSpec.type === 'string[]' && Array.isArray(chosen) && Array.isArray(fSpec.enum)) {
        // string[] 字段的 enum 是「每一项都必须在枚举内」（R9 造数实测：整值比对会把合法
        // ["引用AI"] 误判 invalid_enum —— declarations 因此从未能在数据集里表达过）。
        const bad = chosen.filter((x) => !fSpec.enum.includes(x));
        if (bad.length) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'invalid_enum',
            actual: bad,
            expected: fSpec.enum.join(' | '),
            fix_hint: `Each item must be one of: ${fSpec.enum.join(', ')}.`,
            severity: 'error',
          });
          continue;
        }
      } else if (fSpec.enum && !fSpec.enum.includes(chosen)) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'invalid_enum',
          actual: chosen,
          expected: fSpec.enum.join(' | '),
          fix_hint: `Choose one of: ${fSpec.enum.join(', ')}.`,
          severity: 'error',
        });
        continue;
      }
      // 长度口径按字段 spec 的 unit（code_points / utf16_units / utf8_bytes / x_weighted）
      const fUnit = fSpec.unit || 'code_points';
      const fLen = typeof chosen === 'string' ? measureText(chosen, fUnit) : 0;
      if (typeof chosen === 'string' && Number.isFinite(fSpec.min_len) && fSpec.min_len > 0 && fLen < fSpec.min_len) {
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: 'min_length',
          actual: fLen,
          expected: `>= ${fSpec.min_len} ${fUnit}`,
          fix_hint: `Lengthen "${fk}" to >= ${fSpec.min_len} ${unitLabel(fUnit)}.`,
          severity: 'error',
        });
      }
      if (typeof chosen === 'string' && fSpec.max_len && fLen > fSpec.max_len) {
        const isWarn = fSpec.overflow_behavior === 'warn_only';
        tIssues.push({
          target: targetId,
          field_path: `targets.${targetId}.fields.${fk}`,
          rule: isWarn ? 'max_length_advisory' : 'max_length',
          actual: fLen,
          expected: `<= ${fSpec.max_len} ${fUnit}`,
          fix_hint: `Shorten "${fk}" to <= ${fSpec.max_len} ${unitLabel(fUnit)}.`,
          severity: isWarn ? 'warning' : 'error',
        });
      }
      const badPattern = fSpec.pattern_forbidden || (spec.limits?.title_bad_chars && fk === 'short_title' ? spec.limits.title_bad_chars : null);
      if (typeof chosen === 'string' && badPattern) {
        const badFound = findForbiddenChars(chosen, badPattern);
        if (badFound.length) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'disallowed_characters',
            actual: badFound,
            expected: `no matches of ${badPattern}`,
            fix_hint: `Remove disallowed characters (${badFound.join(', ')}) from ${fk}.`,
            severity: 'error',
          });
        }
      }

      // Path field (e.g. body_file)
      if (fSpec.type === 'path') {
        const sRes = resolveSafeBundleFile(bundleRootReal, chosen);
        if (!sRes.ok) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: sRes.rule,
            actual: chosen,
            expected: 'relative file path inside bundle',
            fix_hint: sRes.reason,
            severity: 'error',
          });
          continue;
        }
        if (hasManifest && !manifestFiles.has(sRes.rel)) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: 'unlisted_in_manifest',
            actual: sRes.rel,
            expected: 'listed in assets.json',
            fix_hint: `Add "${sRes.rel}" to assets.json.`,
            severity: 'error',
          });
          continue;
        }
        const pathExt = path.extname(sRes.rel).replace(/^\./, '').toLowerCase();
        if (!hasManifest) {
          const magic = verifyMediaMagic(sRes.abs, pathExt, sRes.stat.size);
          if (!magic.ok) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'invalid_media_magic',
              actual: { path: sRes.rel, detected: magic.actual },
              expected: magic.expected,
              fix_hint: `File "${sRes.rel}" content does not match expected ${magic.expected} format.`,
              severity: 'error',
            });
            continue;
          }
        }
        // R14-B：fields.path 的 formats 白名单（头条视频封面 = 懒挂载 input accept 串），
        // 与 assets 同口径 error —— 声明了 formats 的 path 字段才查（body_file 等未声明不受影响）。
        if (Array.isArray(fSpec.formats) && fSpec.formats.length) {
          if (!fSpec.formats.includes(pathExt)) {
            tIssues.push({
              target: targetId,
              field_path: `targets.${targetId}.fields.${fk}`,
              rule: 'unsupported_format',
              actual: pathExt,
              expected: fSpec.formats.join(' | '),
              fix_hint: `Convert "${sRes.rel}" to ${fSpec.formats.join('/')}（平台上传 input 只收这些格式）.`,
              severity: 'error',
            });
          }
        }
        // R14-B：fields.path 带 aspect（头条视频封面 16:9 建议口径）→ 比例不符 **warn 不拦**
        // （编辑器 canvas 锁 16:9，非 16:9 适配行为未实测；资产封面的 error 口径仍走上面 assets 分支）。
        if (fSpec.aspect) {
          tIssues.push(
            ...judgeCoverAspect({
              targetId,
              asset: fk,
              aspect: fSpec.aspect,
              file: sRes.abs,
              severity: 'warning',
              pathPrefix: 'fields',
            })
          );
        }
        // R14-B：fields.path 首次接入二进制物料（头条视频封面 png/jpg/webp）——二进制按 utf8 解码
        // 出「NaN」纯属解码伪影（大图里概率不为零），corrupt_content / forbid / url 全是 prose 口径
        // 的正文扫描，对图片一律跳过（图片字段没有 max_len，长度口径天然不适用）。
        const binaryField = IMAGE_FORMATS.has(pathExt);
        if (!binaryField) {
          const bodyText = fs.readFileSync(sRes.abs, 'utf8');
          validateProseContent({
            bodyText,
            sourceLabel: sRes.rel,
            fieldPath: `targets.${targetId}.fields.${fk}`,
            targetId,
            spec,
            fSpec,
            sourcePlatform,
            resolvedAssets,
            bodyHashTargets,
            tIssues,
          });
        }
      }

      // Catalog staleness offline warning (if catalog provided)
      if (catalog && (fk === 'collection' || fk === 'category' || fk === 'field')) {
        const cm = matchCatalogOption({
          catalog,
          accountId: '',
          platform: spec.platform,
          format: spec.format,
          transport: spec.default_transport,
          field: fk,
          value: chosen,
        });
        if (cm.status === 'no_catalog' || cm.status === 'stale_matched') {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.fields.${fk}`,
            rule: cm.status === 'no_catalog' ? 'catalog_unverified' : 'catalog_stale',
            actual: chosen,
            expected: cm.status === 'no_catalog'
              ? 'declared value; verify against the platform at handoff'
              : 'fresh catalog snapshot',
            fix_hint: cm.warning || '本地目录没有该字段的可用快照，交接时核对已声明的值。',
            severity: 'warning',
          });
        }
      }

      mergedFields[fk] = chosen;
      fieldSources[fk] = { source: origin, value: chosen };
    }

    // Warn when common specifies a field unsupported by a target (only if not handled)
    for (const ck of Object.keys(commonRaw)) {
      if (specFields[ck]?.status === 'unsupported' && commonRaw[ck] !== undefined) {
        tIssues.push({
          target: targetId,
          field_path: `common.${ck}`,
          rule: 'common_field_unsupported',
          actual: commonRaw[ck],
          expected: 'omitted or ignored',
          fix_hint: `Target ${targetId} does not support common.${ck}.`,
          severity: 'warning',
        });
      }
    }

    // Conditional asset required_when checks (e.g., toutiao.article cover_mode === "triple" -> covers[3])
    for (const [ak, specAsset] of Object.entries(spec.assets || {})) {
      if (!isAssetSlotKey(ak) || !specAsset?.required_when) continue;
      const cond = specAsset.required_when;
      if (cond.field && mergedFields[cond.field] === cond.equals) {
        const val = resolvedAssets[ak];
        const count = Array.isArray(val) ? val.length : val ? 1 : 0;
        const needMin = Number(specAsset.min || 1);
        const needMax = Number.isFinite(specAsset.max) ? specAsset.max : Infinity;
        if (count < needMin || count > needMax) {
          tIssues.push({
            target: targetId,
            field_path: `targets.${targetId}.assets.${ak}`,
            rule: 'conditional_asset_requirement',
            actual: count,
            expected: needMin === needMax ? `${needMin} item(s) when ${cond.field}=${cond.equals}` : `>= ${needMin} item(s) when ${cond.field}=${cond.equals}`,
            fix_hint: `当 ${cond.field}="${cond.equals}" 时，必须提供 "${ak}"（${needMin === needMax ? `恰好 ${needMin} 项` : `至少 ${needMin} 项`}）。`,
            severity: 'error',
          });
        }
      }
    }

    // R11-D2（R11-01 实测）：weibo.video content_declaration=reprint 时平台额外必填「转载来源」
    //（面板内输入框 ≥2 字，空着点「确定」被 toast 拦住、面板关不掉）。缺 reprint_source →
    // warning（不拦：驱动会如实不代填、收起面板转人工），提示补值。
    if (targetId === 'weibo.video' && String(mergedFields?.content_declaration || '').trim() === 'reprint') {
      const src = String(mergedFields?.reprint_source ?? '').trim();
      if (src.length < 2) {
        const issue = {
          target: targetId,
          field_path: `targets.${targetId}.fields.reprint_source`,
          rule: 'reprint_source_recommended',
          actual: src.length ? src : null,
          expected: '>= 2 chars (weibo requires a reprint source input when content_declaration=reprint)',
          fix_hint: '微博对「内容为转载」声明额外必填「转载来源」（≥2 字）；未提供时驱动不代填、面板会被平台 toast 拦住 —— 请在 publish.json 补 reprint_source。',
          severity: 'warning',
        };
        tIssues.push(issue);
      }
    }

    const errors = tIssues.filter((x) => x.severity === 'error');
    const warnings = tIssues.filter((x) => x.severity === 'warning');
    targetResults[targetId] = {
      ok: errors.length === 0,
      enabled: true,
      target: targetId,
      legacy_slot: spec.legacy_slot,
      line: spec.line,
      assets: resolvedAssets,
      merged_fields: mergedFields,
      field_sources: fieldSources,
      errors,
      warnings,
    };
    issues.push(...tIssues);
  }

  for (const [bodyHash, entries] of bodyHashTargets) {
    if (entries.length < 2) continue;
    const targetIds = [...new Set(entries.map((entry) => entry.target))].sort();
    if (targetIds.length < 2) continue;
    for (const entry of entries) {
      const issue = {
        target: entry.target,
        field_path: entry.field_path,
        rule: 'duplicate_body_across_targets',
        actual: {
          sha256: bodyHash,
          same_as: targetIds.filter((target) => target !== entry.target),
        },
        expected: 'review platform-specific copy; identical bodies may be intentional',
        fix_hint: '多个平台目标使用了相同正文；请确认这是有意复用还是尚未完成平台适配。',
        severity: 'warning',
      };
      targetResults[entry.target].warnings.push(issue);
      issues.push(issue);
    }
  }

  const enabledTargets = Object.values(targetResults).filter((t) => t.enabled !== false);
  const ok = enabledTargets.length > 0 && !issues.some((x) => x.severity === 'error');
  return {
    ok,
    code: ok ? 'VALIDATE_OK' : 'VALIDATE_FAILED',
    schema_version: ver,
    content_id: resolvedContentId || '',
    content_id_auto_generated: contentIdAutoGenerated,
    revision: resolvedRevision || 0,
    has_manifest: hasManifest,
    stateless: Boolean(relaxedMode),
    project: bundle.project || '',
    bundle_root: bundleRootReal,
    manifest_digest: manifestDigest,
    bundle_digest: crypto
      .createHash('sha256')
      .update(`${resolvedContentId}|${resolvedRevision}|${manifestDigest}`)
      .digest('hex')
      .slice(0, 16),
    manifest_files: manifestFiles,
    targets: targetResults,
    issues,
  };
}
