// 06_tools/lib/preflight-engine.mjs — Unified composable preflight for all 4 content types
//
// Supports: image-text | video | longform | card-pack
// Governed by 06_tools/lib/registry.mjs and reuses pure helpers from
// .agents/skills/ego-publish/lib/preflight.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { getPlatformSpec, lineOfSlot, slotKeyOf, labelOf } from './registry.mjs';
import { ALREADY_TOUCHED } from './ledger-core.mjs';
import { smartTrimTitle } from './adapters.mjs';
import { parseXhsCopy } from '../delivery-plan.mjs';
import {
  scanForbidden,
  charLen,
  specChars,
  checkMediaSequence,
  effectiveImages,
} from '../../lib/preflight.mjs';
import { isRetired } from '../../lib/platforms.mjs';

function scanMediaFiles(mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  // R11-D11：weibo.post 收 gif（R10 实测写作框收 .gif 且保动画，schema formats 已增补）——
  // 图集扫描同步认 gif，否则「schema 放开、体检仍拦」半途失败。
  return fs
    .readdirSync(mediaDir)
    .filter((f) => /^img-\d+\.(png|jpe?g|webp|gif)$/i.test(f))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
}

function resolveUnifiedTitle(deliveryDir, platformEntry, spec) {
  const rel = platformEntry?.titleFile;
  if (rel) {
    const p = path.join(deliveryDir, rel);
    if (fs.existsSync(p)) {
      const t = String(fs.readFileSync(p, 'utf8')).trim();
      if (t) return { title: t, source: 'titleFile' };
    }
  }
  const pubTitle = String(platformEntry?.publish_title || '').trim();
  if (pubTitle) return { title: pubTitle, source: 'publish_title' };
  const platTitle = String(platformEntry?.title || '').trim();
  if (platTitle) return { title: platTitle, source: 'platform.title' };
  const topTitle = String(spec?.title || '').trim();
  if (topTitle) return { title: topTitle, source: 'spec.title' };
  return { title: '', source: 'none' };
}

function checkImageHeader(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, buf, 0, 64, 0);
    if (bytesRead >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
      const w = buf.readUInt32BE(16);
      const h = buf.readUInt32BE(20);
      return w > 0 && h > 0 ? { format: 'png', w, h } : null;
    }
    if (bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return { format: 'jpeg', w: null, h: null };
    }
    // R11：补 WebP 头识别（RIFF....WEBP）—— schema 已允许 webp 封面的 target（如 bilibili.article），
    // 旧版只认 PNG/JPEG 会把合法 webp 封面误拦成「封面不是合法 PNG/JPEG」（code-audit P0 项）。
    if (bytesRead >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      return { format: 'webp', w: null, h: null };
    }
    // GIF 单独识别：封面槽位各平台均不收 GIF（schema 白名单也全禁），给**指名道姓**的错误，
    // 不再落到笼统的「不是合法 PNG/JPEG」。
    if (bytesRead >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) {
      return { format: 'gif', w: bytesRead >= 10 ? buf.readUInt16LE(6) : null, h: bytesRead >= 10 ? buf.readUInt16LE(8) : null };
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function stripHtmlForForbiddenScan(bodyText, bodyRel) {
  const s = String(bodyText || '');
  if (/\.html?$/i.test(String(bodyRel || '')) || /<(p|div|html|body|img|article|h[1-6])\b/i.test(s)) {
    return s
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ');
  }
  return s;
}

function checkForbiddenContent({ text, specLimits, regLimits, label, errors, warnings }) {
  const scan = scanForbidden(text);
  const textLimits = Array.isArray(specLimits) ? specLimits.join(' ') : '';
  const explicitForbids = /禁|不许|不得|违规|算违规/.test(textLimits);

  if (scan.urls.length) {
    // 网址只提醒、不硬拦（2026-12-09 用户定：带网址也能成功发出）。
    // spec 级 limits 里的「禁…网址/链接」文案不再升级为错误：那份文案有 manifest 时来自上游，
    // 且判定靠关键词拼凑（整张列表里任一条带「禁/不得」就算数），照它拦多半是误伤。
    // 注册表 forbid_url 仅作按平台的显式开关（当前全平台 false）。
    const msg = `正文含网址：${scan.urls.slice(0, 3).join('、')}`;
    if (regLimits?.forbid_url === true) {
      errors.push(`${msg}（${label}禁止含网址）`);
    } else {
      warnings.push(msg);
    }
  }

  if (scan.contacts.length) {
    const contactForbidden =
      regLimits?.forbid_contact === true ||
      (/联系方式|微信|QQ|二维码|电话/.test(textLimits) && explicitForbids);
    const msg = `正文含联系方式：${scan.contacts.slice(0, 3).join('、')}`;
    if (contactForbidden) {
      errors.push(`${msg}（${label}禁止含联系方式）`);
    } else {
      warnings.push(msg);
    }
  }
}

function validateTitle({ title, key, contentType, lim, label, errors, warnings }) {
  if (!title) {
    if (contentType === 'longform') {
      errors.push(`「${label}」解析不到标题（titleFile / publish_title / title 均为空）`);
    } else if (contentType === 'video') {
      warnings.push(`「${label}」解析不到标题（既没有 titleFile 也没有投递单 title）`);
    }
    return { trimmedTitle: '' };
  }

  const hasSeparateTitle = !(contentType === 'image-text' && key === 'weibo');
  let trimmedTitle = '';
  if (hasSeparateTitle && lim.title_max) {
    const n = charLen(title);
    if (n > lim.title_max) {
      // 发布时按平台上限自动缩短（2026-12-09 用户定）：**不限制创作标题** —— 上游想写多长写多长，
      // 超限在这里降级为提醒，缩短结果经 trimmedFillTitle 传给填单（与填单共用 smartTrimTitle 口径，
      // 避免 preflight 判过、fill 又用原标题的两张皮）。
      const res = smartTrimTitle(title, lim.title_max);
      trimmedTitle = res.title;
      warnings.push(
        `标题 ${n} 字超平台上限 ${lim.title_max} 字（${label}）→ 发布时自动缩短为「${res.title}」`
      );
    } else if (n >= lim.title_max - 1) {
      warnings.push(`标题 ${n} 字已顶到「${label}」上限 ${lim.title_max} 字`);
    }
  }

  if (lim.title_bad_chars) {
    const re = new RegExp(lim.title_bad_chars.source, lim.title_bad_chars.flags);
    const bad = [...new Set(title.match(re) || [])];
    if (bad.length) {
      errors.push(`「${label}」标题含不支持的符号 ${bad.join('、')}`);
    }
  }
  return { trimmedTitle };
}

function resolveVideoPath(deliveryDir, videoRel) {
  if (!videoRel) return '';
  const abs = path.join(deliveryDir, videoRel);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  if (!fs.existsSync(abs)) return '';
  const files = fs
    .readdirSync(abs)
    .filter((f) => /\.mp4$/i.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(abs, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return files.length ? path.join(abs, files[0].f) : '';
}

function findUnresolvedLocalPaths(bodyText) {
  const s = String(bodyText || '');
  const winPath = s.match(/(?<![A-Za-z])[A-Za-z]:[\\/](?!\/)[^\s)"'<>]+/i);
  if (winPath) return winPath[0];
  const fileProto = s.match(/file:\/\/[^\s)"'<>]+/i);
  if (fileProto) return fileProto[0];
  const localImg = s.match(/<img\b[^>]*\bsrc=["'](?!https?:\/\/|data:)([^"']+)["']/i);
  if (localImg) return localImg[1];
  return '';
}

/**
 * Run unified preflight checks across all 4 content types:
 *   image-text | video | longform | card-pack
 */
export function runPreflight({ deliveryDir, spec = {}, ledgerEntry = null, manifest = null, platforms, projectedInputs } = {}) {
  const errors = [];
  const warnings = [];
  const bySlot = {};

  if (!projectedInputs && !ledgerEntry) {
    errors.push('台账里没有这条投递单 —— 先受理（publish-review 环节一）再填单，否则防重复闸门对它失效');
  }
  if (!projectedInputs && (spec?.reviewed_by_human !== true || ledgerEntry?.reviewed_by_human !== true)) {
    warnings.push('这期还没标记 reviewed_by_human —— 填单后请逐个平台核对再点发布（不拦你填单）');
  }

  const allSpecPlatforms = Array.isArray(spec?.platforms) ? spec.platforms : [];
  const filterSet = Array.isArray(platforms) && platforms.length ? new Set(platforms) : null;

  for (const p of allSpecPlatforms) {
    const key = String(p?.key || '').trim();
    if (!key) continue;
    const line = lineOfSlot(key, p);
    const slotKey = p.slot || slotKeyOf(key, line, allSpecPlatforms);
    const projected = projectedInputs?.get(slotKey);
    if (filterSet && !filterSet.has(key) && !filterSet.has(slotKey)) continue;

    const regSpec = getPlatformSpec(slotKey, line) || getPlatformSpec(key, line);
    const contentType = regSpec?.contentType || (line === 'video' ? 'video' : line === 'longform' ? 'longform' : 'image-text');
    const label = labelOf(slotKey, line, p);
    // manual 的判定与 publish-all 对齐（它看投递单的 automation，注册表的 assertAutoAllowed 看注册表）：
    // 两边任一说是 manual，这个槽位就不会被自动填单，体检结论只给人看、不参与整体判定。
    const isManualSlot = p.automation === 'manual' || regSpec?.automation === 'manual';
    const lim = { ...(regSpec?.limits || {}) };
    if (p.body_max !== undefined) lim.body_max = Number(p.body_max);
    if (p.body_warn !== undefined) lim.body_warn = Number(p.body_warn);
    if (p.body_max_bytes !== undefined) lim.body_max_bytes = Number(p.body_max_bytes);

    const e = [];
    const w = [];

    // Already-touched awareness (4 states)
    const ledgerSlot = (ledgerEntry?.platforms || []).find((x) => x?.key === slotKey || x?.key === key) || null;
    const ledgerStatus = ledgerSlot?.status || 'pending';
    const alreadyTouched = ALREADY_TOUCHED.has(ledgerStatus);
    if (alreadyTouched) {
      w.push(`台账状态为 ${ledgerStatus}（已动过手），注意防重复`);
    }

    // 已下线平台：不体检、不填单（publish-all 的计划循环会直接跳过它）——
    // 老投递单里残留的下线平台，物料缺口不该拖垮 --check-only（2026-12-09 评审复核）
    if (isRetired(key)) {
      w.push(`平台「${label}」已下线，不体检、不填单`);
      bySlot[slotKey] = {
        key,
        slot: slotKey,
        line,
        contentType,
        label,
        ok: true,
        manual: isManualSlot,
        retired: true,
        errors: e,
        warnings: w,
        chars: 0,
        bytes: 0,
        effectiveTitle: '',
        alreadyTouched,
        ledgerStatus,
      };
      continue;
    }

    // Unified title resolution
    const { title: effectiveTitle } = resolveUnifiedTitle(deliveryDir, p, spec);
    if (p.titleFile && !fs.existsSync(path.join(deliveryDir, p.titleFile))) {
      e.push(`标题变体文件不存在：${p.titleFile}`);
    }
    const { trimmedTitle: titleTrim } = validateTitle({
      title: effectiveTitle,
      key,
      contentType,
      lim,
      label,
      errors: e,
      warnings: w,
    });

    let chars = 0;
    let bytes = 0;

    if (contentType === 'image-text') {
      const mediaDir = path.join(deliveryDir, p.media || 'media');
      const files = projected?.images ?? scanMediaFiles(mediaDir);
      const { list, source } = effectiveImages(spec, p);
      const declared = list ? list.length : 0;
      const imagesOptional = key === 'x-post' || key === 'toutiao-post';
      const targetId = regSpec?.target || (key === 'x-post' ? 'x.post' : key);

      if (!declared) {
        if (!imagesOptional) {
          e.push(
            `投递单没有声明图集（请在 publish.json 填写 targets["${targetId}"].assets.images 或顶层 assets.images）`
          );
        }
      } else if (declared !== files.length) {
        e.push(
          `图集张数对不上：投递单声明 ${declared} 张（${source}），media/ 里实际 ${files.length} 张`
        );
      }
      if (lim.images_max && files.length > lim.images_max) {
        e.push(`图集 ${files.length} 张超平台上限 ${lim.images_max} 张（${label}）`);
      }

      if (files.length > 0) {
        const seq = checkMediaSequence(files);
        if (!seq.contiguous) {
          for (const msg of seq.errors) e.push(msg);
        }
      }

      const bodyRel = p.body || `body/${slotKey}.md`;
      const bodyPath = path.join(deliveryDir, bodyRel);
      let bodyText = '';
      if (key === 'x-post' && !p.body && (p.video || declared || p.thread?.length)) {
        // A media-only X post has no generated body file.
      } else if (projected ? !projected.body : !fs.existsSync(bodyPath)) {
        e.push(`正文文件不存在：${bodyRel}`);
      } else {
        bodyText = projected?.body?.text ?? fs.readFileSync(bodyPath, 'utf8');
        const trimmed = bodyText.trim();
        bytes = Buffer.byteLength(trimmed, 'utf8');
        const specCount = specChars(bodyText);
        const cpCount = charLen(trimmed);
        const head = key === 'weibo' && p.title ? charLen(p.title) + 1 : 0;
        chars = cpCount + head;

        if (p.chars?.max && specCount > p.chars.max) {
          w.push(`正文 ${specCount} 字超规格上限 ${p.chars.max} 字（chars.max）`);
        }
        if (p.chars?.min && specCount < p.chars.min) {
          w.push(`正文 ${specCount} 字低于规格下限 ${p.chars.min} 字（chars.min）`);
        }
        if (lim.body_max && chars > lim.body_max) {
          e.push(`正文 ${chars} 字（code point）超平台硬上限 ${lim.body_max} 字`);
        }
        if (lim.body_max_bytes && bytes > lim.body_max_bytes) {
          // 字节线只提醒、不拦（2026-12-10 用户裁定）：2200 那条线把字符数和字节数混了口径，
          // 已把 2603 / 2662 / 2678 字节的正常稿全误拦。微信 newspic 的真硬上限是字符数（body_max 1265），
          // 字节侧只有一次真事故（2858 字节 / 1250 字符）作参考，够不上拦截资格 —— 放行给服务端裁决。
          w.push(
            `正文 UTF-8 字节数 ${bytes} 超「${label}」参考线 ${lim.body_max_bytes} 字节（已知真事故 2858 字节）—— 仅提醒，不拦截`
          );
        }
        checkForbiddenContent({
          text: bodyText,
          specLimits: p.limits,
          regLimits: lim,
          label,
          errors: e,
          warnings: w,
        });
      }
    } else if (contentType === 'video') {
      const bodyRel = p.body || '';
      const bodyPath = bodyRel ? path.join(deliveryDir, bodyRel) : '';
      let bodyText = '';
      if (!bodyRel) {
        if (key !== 'youtube-video' && key !== 'toutiao-video') e.push('投递单没写 body（视频线正文路径）');
      } else if (!projected?.body && !fs.existsSync(bodyPath)) {
        e.push(`正文文件不存在：${bodyRel}`);
      } else {
        bodyText = projected?.body?.text ?? fs.readFileSync(bodyPath, 'utf8');
        const trimmed = bodyText.trim();
        chars = charLen(trimmed);
        bytes = Buffer.byteLength(trimmed, 'utf8');
        if (!trimmed) e.push(`视频正文为空：${bodyRel}`);
        if (lim.body_max && chars > lim.body_max) {
          e.push(`正文 ${chars} 字超平台硬上限 ${lim.body_max} 字（${label}）`);
        } else if (lim.body_warn && chars > lim.body_warn) {
          w.push(`正文 ${chars} 字超过「${label}」建议上限 ${lim.body_warn} 字`);
        }
        if (p.chars?.max && chars > Number(p.chars.max)) {
          w.push(`正文 ${chars} 字超规格上限 ${p.chars.max} 字（chars.max）`);
        }
        if (p.chars?.min && chars < Number(p.chars.min)) {
          w.push(`正文 ${chars} 字低于规格下限 ${p.chars.min} 字（chars.min）`);
        }
        checkForbiddenContent({
          text: bodyText,
          specLimits: p.limits,
          regLimits: lim,
          label,
          errors: e,
          warnings: w,
        });
      }

      const videoRel = p.video || '';
      if (!videoRel) {
        e.push('投递单没写 video（视频文件）');
      } else {
        const videoAbs = resolveVideoPath(deliveryDir, videoRel);
        if (!videoAbs) {
          e.push(`视频文件不存在：${videoRel}`);
        } else if (fs.statSync(videoAbs).size <= 0) {
          e.push(`视频文件为空（0 字节）：${videoRel}`);
        }
      }

      const covers = Array.isArray(p.covers) ? p.covers : [];
      if (!covers.length) {
        if (regSpec?.requiresCover === true) {
          e.push(`投递单没写 covers（${label}驱动要求封面必填）`);
        } else if (key !== 'youtube-video') {
          w.push('投递单没写 covers（视频线封面）');
        }
      }
      for (const c of covers) {
        if (!c || !fs.existsSync(path.join(deliveryDir, c))) {
          // 投递单列了封面、文件却不在 → 硬错误（2026-12-09 评审复核，未随其他物料项降级）：
          // 五个视频脚本对「传了路径但文件不存在」一律 throw（douyin-video:189-194 / zhihu-video:217 /
          // weibo-video:206 / bilibili:217-224 / shipinhao:318-324），降成提醒只会把问题从体检挪到填单阶段。
          // 「不带封面」本身是合法的 —— 那是上面「投递单没写 covers」那条，仍是提醒。
          e.push(`封面不存在：${c}`);
        }
      }

      if (typeof p.tags === 'string' && p.tags && !fs.existsSync(path.join(deliveryDir, p.tags))) {
        // 同上：标签文件列了却不在 → 硬错误（B 站脚本拿不到标签文件直接 throw）
        e.push(`话题标签文件不存在：${p.tags}`);
      }
      if (Array.isArray(p.tags) && (!p.tags.length || p.tags.some((t) => typeof t !== 'string' || !t.trim()))) {
        e.push('主题标签列表含空项或非字符串');
      }
    } else if (contentType === 'longform') {
      const bodyRel = p.body || '';
      if (!bodyRel) {
        e.push('投递单没写 body（长文正文路径）');
      } else {
        const bodyPath = path.join(deliveryDir, bodyRel);
        if (!projected?.body && !fs.existsSync(bodyPath)) {
          e.push(`正文文件不存在：${bodyRel}`);
        } else {
          const bodyText = projected?.body?.text ?? fs.readFileSync(bodyPath, 'utf8');
          const trimmed = bodyText.trim();
          chars = charLen(trimmed);
          bytes = Buffer.byteLength(bodyText, 'utf8');
          const minBytes = lim.body_min_bytes || 500;
          if (bytes < minBytes) {
            // 正文过小只提醒不拦（2026-12-09）：短稿合法存在，硬拦会误伤
            w.push(`正文过小（${bodyRel} ${bytes} 字节 < ${minBytes}）——请确认上游发布稿已生成`);
          }
          if (lim.body_max) {
            if (regSpec?.transport === 'auto-degrade' && chars > (regSpec.degradeCharLimit || lim.body_max)) {
              w.push(`正文 ${chars} 字符超 API 上限 ${lim.body_max} → 自动降级走网页通道`);
            } else if (chars > lim.body_max) {
              if (regSpec?.automation === 'manual') {
                e.push(`正文 ${chars} 字符超平台上限 ${lim.body_max} 字符（${label}）`);
              } else {
                w.push(`正文 ${chars} 字符超平台上限 ${lim.body_max} 字符（${label}）`);
              }
            }
          }
          if (lim.body_max_bytes && bytes > lim.body_max_bytes) {
            // 同上：字节只提醒不拦（2026-12-10 用户裁定），硬上限看字符数（body_max）
            w.push(
              `正文 UTF-8 字节数 ${bytes} 超参考线 ${lim.body_max_bytes} 字节（已知真事故 2858 字节）—— 仅提醒，不拦截`
            );
          }

          const badLocal = findUnresolvedLocalPaths(bodyText);
          if (badLocal) {
            // 本地路径残留只提醒（2026-12-09）：影响的是图片显示，发布后可编辑补救
            w.push(`正文残留本地路径：${badLocal} —— 平台不认本机路径，图片会挂`);
          }

          checkForbiddenContent({
            text: stripHtmlForForbiddenScan(bodyText, bodyRel),
            specLimits: p.limits,
            regLimits: lim,
            label,
            errors: e,
            warnings: w,
          });
        }
      }

      const coverRel = p.cover || (Array.isArray(p.covers) ? p.covers[0] : '');
      if (!coverRel) {
        // 封面是可选物料（2026-12-09）：很多平台无封面也能发 → 缺失降为提醒，人工在后台补。
        // 例外（R11 P1-C）：注册表标了 requiresCover 的平台（bilibili / weibo-video / shipinhao / zhihu-video），
        // 驱动对缺封面 requireArg 硬抛 —— 早在这里拦成 error，别烧完 ego boot + 视频上传才失败。
        if (regSpec?.requiresCover === true) {
          e.push(`投递单没写 covers（${label}驱动要求封面必填）`);
        } else {
          w.push('没写 cover（长文线封面）→ 无封面发布，人工在后台补');
        }
      } else {
        const coverPath = path.join(deliveryDir, coverRel);
        if (!fs.existsSync(coverPath)) {
          w.push(`封面文件不在：${coverRel} → 无封面发布，人工在后台补`);
        } else {
          const img = checkImageHeader(coverPath);
          if (!img) {
            e.push(`封面不是可识别的图片格式（PNG/JPEG/WebP）：${coverRel}`);
          } else if (img.format === 'gif') {
            e.push(`封面是 GIF（${coverRel}）—— 各平台封面槽位均不收 GIF，请换 PNG/JPG`);
          } else if (
            p.cover_size &&
            img.w &&
            img.h &&
            (img.w !== p.cover_size.w || img.h !== p.cover_size.h)
          ) {
            w.push(`封面尺寸 ${img.w}x${img.h} 与期望 ${p.cover_size.w}x${p.cover_size.h} 不一致`);
          }
        }
      }
    } else if (contentType === 'card-pack') {
      const cardsRel = p.cards || '';
      const cardsAbs = cardsRel ? path.join(deliveryDir, cardsRel) : '';
      if (!cardsRel) {
        e.push('投递单没写 cards（贴图卡片目录）');
      } else if (!fs.existsSync(cardsAbs)) {
        e.push(`卡片目录不存在：${cardsRel}`);
      }

      let man = null;
      let manRel = p.cardsManifest || '';
      if (!manRel && cardsRel) {
        for (const cand of ['xhs-posts.json', 'cards-xhs.json']) {
          if (fs.existsSync(path.join(cardsAbs, cand))) {
            manRel = path.posix.join(cardsRel.replace(/\\/g, '/'), cand);
            break;
          }
        }
      }
      if (!manRel && manifest && typeof manifest === 'object') {
        man = manifest;
      } else if (!manRel) {
        e.push('投递单没写 cardsManifest（贴图分组清单 xhs-posts.json / cards-xhs.json）');
      } else {
        const manAbs = path.join(deliveryDir, manRel);
        if (!fs.existsSync(manAbs)) {
          e.push(`分组清单不存在：${manRel}`);
        } else {
          try {
            man = JSON.parse(fs.readFileSync(manAbs, 'utf8'));
          } catch (err) {
            e.push(`分组清单 JSON 语法错误：${manRel}（${err.message}）`);
          }
        }
      }

      const posts = Array.isArray(man?.posts) ? man.posts : [];
      const multiPost = posts.some((po) => po && po.caption);
      if (man && !posts.length) {
        e.push(`分组清单里没有 posts：${manRel || '(manifest)'}`);
      }

      const maxPer = Number(man?.maxPerPost || lim.images_max || 18);
      posts.forEach((po, idx) => {
        const files = Array.isArray(po?.files) ? po.files : [];
        if (!files.length) e.push(`分组清单第 ${idx + 1} 条没有卡片文件`);
        if (files.length > maxPer) {
          e.push(`分组清单第 ${idx + 1} 条有 ${files.length} 张卡片，超单篇上限 ${maxPer} 张`);
        }
        if (po?.title && lim.title_max && charLen(po.title) > lim.title_max) {
          e.push(`分组清单第 ${idx + 1} 条标题 ${charLen(po.title)} 字超上限 ${lim.title_max} 字`);
        }
        if (cardsAbs && fs.existsSync(cardsAbs)) {
          const missing = files.filter((f) => !fs.existsSync(path.join(cardsAbs, f)));
          if (missing.length) {
            e.push(`分组清单第 ${idx + 1} 条缺少卡片：${missing.slice(0, 3).join(', ')}`);
          }
        }
        if (po?.caption) {
          const capAbs = path.join(deliveryDir, String(po.caption));
          if (!fs.existsSync(capAbs)) {
            e.push(`分组清单第 ${idx + 1} 条文案稿不存在：${po.caption}`);
          } else {
            const rawCap = fs.readFileSync(capAbs, 'utf8');
            const c = parseXhsCopy(rawCap);
            chars += c.bodyChars;
            bytes += Buffer.byteLength(rawCap, 'utf8');
            if (!c.body) {
              e.push(`第 ${idx + 1} 篇文案稿没有正文`);
            }
            if (lim.body_max && c.bodyChars > lim.body_max) {
              e.push(`第 ${idx + 1} 篇文案正文 ${c.bodyChars} 字符超上限 ${lim.body_max} 字符`);
            }
            if (lim.tags_max && c.tags.length > lim.tags_max) {
              e.push(`第 ${idx + 1} 篇文案话题标签 ${c.tags.length} 个超上限 ${lim.tags_max} 个`);
            }
            checkForbiddenContent({
              text: rawCap,
              specLimits: p.limits,
              regLimits: lim,
              label,
              errors: e,
              warnings: w,
            });
          }
        }
      });

      if (p.body) {
        const bodyPath = path.join(deliveryDir, p.body);
        if (!fs.existsSync(bodyPath)) {
          e.push(`正文文件不存在：${p.body}`);
        } else {
          const bodyText = fs.readFileSync(bodyPath, 'utf8');
          const c = parseXhsCopy(bodyText);
          if (!multiPost) {
            chars = charLen(bodyText.trim());
            bytes = Buffer.byteLength(bodyText, 'utf8');
            if (lim.body_max && c.bodyChars > lim.body_max) {
              e.push(`正文 ${c.bodyChars} 字符超平台上限 ${lim.body_max} 字符（${label}）`);
            }
            if (lim.tags_max && c.tags.length > lim.tags_max) {
              e.push(`话题标签 ${c.tags.length} 个超上限 ${lim.tags_max} 个`);
            }
            if (!c.body) e.push('小红书文案稿没有正文');
          }
          checkForbiddenContent({
            text: bodyText,
            specLimits: p.limits,
            regLimits: lim,
            label,
            errors: e,
            warnings: w,
          });
        }
      } else if (!multiPost) {
        e.push('投递单没写 body（文案稿路径）');
      }
    }

    // 人工槽位（automation: manual，小红书全家桶）不自动发布：errors 原样留着给人看
    // （联系方式硬错误照常是 error，不改写成「备料提醒」），但不参与整体判定 —— 见下方 allSlotsOk。
    bySlot[slotKey] = {
      key,
      slot: slotKey,
      line,
      contentType,
      label,
      ok: e.length === 0,
      manual: isManualSlot,
      retired: false,
      errors: e,
      warnings: w,
      chars,
      bytes,
      effectiveTitle,
      trimmedFillTitle: titleTrim || '',
      alreadyTouched,
      ledgerStatus,
    };
  }

  // 整体判定只看会被自动填单的槽位：manual（人工发布）的备料缺口、retired（已下线）的物料缺口
  // 都不该把 check-only 判成 PREFLIGHT_FAILED（2026-12-09）。错误本身仍在 bySlot[...].errors 里。
  const allSlotsOk = Object.values(bySlot).every((s) => s.ok || s.manual || s.retired);
  return {
    ok: errors.length === 0 && allSlotsOk,
    errors,
    warnings,
    bySlot,
  };
}
