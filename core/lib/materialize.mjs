// 06_tools/lib/materialize.mjs — 纯 Node 去重物料落地器
//
// 替代原 stage-delivery.ps1 与 build-delivery.mjs 里的逐平台串行落地逻辑：
//   1. Inode 安全硬链接：先比对 src 与 dst 的 (ino, size, mtimeMs)，不匹配/过期就先 unlink 再重建，
//      彻底消除上游重渲后的孤儿 inode 脏缓存。
//   2. 单投递单级去重与并发：
//      - Markdown 转换按 (mdPath, converterId, title, accent) 记忆化，同篇不重复转换；
//      - 外链正文图按 URL 列表去重，单投递单只并发下载一次（默认 concurrency=5）；
//      - 全量图片转码（to-jpeg）与降采样（resize）收集为单一任务清单，每单只起一次 batch-images.ps1。
//   3. 输出向后兼容的规范化 delivery.yaml。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { extractImgSrcs, normalizeImgSrc, fetchImage } from '../../lib/longform.mjs';
import { convertMarkdown, DEFAULT_ACCENT, WECHAT_CONTENT_MAX } from '../md-to-wechat-html.mjs';
import { convertZhihu, ZHIHU_CONTENT_MAX } from '../md-to-zhihu-html.mjs';
import { listCardFiles, resolveDynamicCaptions } from './adapters.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const TOOLS_DIR = path.resolve(LIB_DIR, '..');
export const WORKSPACE = path.resolve(TOOLS_DIR, '..');
export const BATCH_IMAGES_PS1 = path.join(TOOLS_DIR, 'batch-images.ps1');
export const LONGFORM_MEDIA_REL = 'media-longform';
/** 微信正文图转码安全目标线（900KB），低于 API 硬上限 1MB（1048576 B，见 lib/wechat-api.mjs CONTENT_IMAGE_MAX_BYTES） */
export const WECHAT_CONTENT_IMAGE_MAX = 900000;

export const BODY_CONVERTERS = {
  'wechat-html': { max: WECHAT_CONTENT_MAX, convert: convertMarkdown },
  'zhihu-html': { max: ZHIHU_CONTENT_MAX, convert: convertZhihu },
  'semantic-html': {
    max: ZHIHU_CONTENT_MAX,
    convert: convertZhihu,
    limitLabel: '通用语义 HTML 长文',
  },
};

const LONGFORM_TARGET_CONVERTER = {
  'wechat.article': 'wechat-html',
  'zhihu.article': 'zhihu-html',
  'weibo.article': 'semantic-html',
  'toutiao.article': 'semantic-html',
  'bilibili.article': 'semantic-html',
  'douyin.article': 'semantic-html',
};

/**
 * Convert a Markdown longform body_file into platform-compatible HTML.
 * Non-Markdown files or non-longform targets are returned as `{ converted: false }`.
 * Length-only errors from `convertMarkdown` still return `html` so channel routing can
 * degrade `wechat.article` (>20k chars) to `wechat-article-browser.mjs`.
 */
export function convertLongformMarkdownBody({ srcAbs, targetId, title = '', accent = DEFAULT_ACCENT } = {}) {
  const converterKey = LONGFORM_TARGET_CONVERTER[targetId];
  if (!converterKey || !srcAbs || !/\.(md|markdown)$/i.test(srcAbs) || !fs.existsSync(srcAbs)) {
    return { converted: false, html: '', chars: 0, warnings: [], errors: [] };
  }
  const conv = BODY_CONVERTERS[converterKey];
  const md = fs.readFileSync(srcAbs, 'utf8');
  const res = conv.convert({
    md,
    title: String(title || '').trim(),
    accent: String(accent || DEFAULT_ACCENT),
    imgPrefix: LONGFORM_MEDIA_REL,
    maxChars: conv.max,
    limitLabel: conv.limitLabel,
  });
  const lenErrors = (res.errors || []).filter((x) => /超过.*上限|渲染后.*字符/.test(String(x)));
  const otherErrors = (res.errors || []).filter((x) => !/超过.*上限|渲染后.*字符/.test(String(x)));
  if (!res.ok && otherErrors.length) {
    throw new Error(`md→HTML 转换失败（${targetId}）：${otherErrors.join('；')}`);
  }
  const html = String(res.html || '');
  return {
    converted: true,
    converterKey,
    html,
    chars: [...html].length,
    warnings: [...(res.warnings || []), ...lenErrors],
    errors: otherErrors,
    droppedTitleHeadings: res.droppedTitleHeadings || [],
    images: res.images || [],
  };
}

/**
 * Inode 安全硬链接：
 * 若目标已存在但与源文件的 (ino, size, mtimeMs) 不一致，先删除旧目标再重建硬链接，
 * 防止上游 temp+rename 替换文件后投递单里残留过期 inode。
 */
export function linkFileSafe(src, dst, { replace = true } = {}) {
  if (!fs.existsSync(src)) throw new Error(`源文件不存在：${src}`);
  const srcStat = fs.statSync(src, { bigint: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });

  const dstLstat = fs.lstatSync(dst, { bigint: true, throwIfNoEntry: false });

  let relinked = false;
  if (dstLstat) {
    if (!replace) throw new Error(`素材路径重复：${dst}`);
    if (
      !dstLstat.isSymbolicLink() &&
      srcStat.dev === dstLstat.dev &&
      srcStat.ino !== 0n &&
      srcStat.ino === dstLstat.ino &&
      srcStat.size === dstLstat.size &&
      srcStat.mtimeMs === dstLstat.mtimeMs
    ) {
      return 'exists';
    }
    fs.unlinkSync(dst);
    relinked = true;
  }

  try {
    fs.linkSync(src, dst);
    return relinked ? 'relinked' : 'linked';
  } catch {
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    return relinked ? 'recopied' : 'copied';
  }
}

// Only for fresh snapshots. Never replace a previously staged slot, even if two
// paths alias on a case-insensitive filesystem. A cross-volume source only has
// to be copied once when the staging filesystem supports hard links.
export function createAssetStager(stageDir) {
  const firstBySource = new Map();
  return (src, rel) => {
    const dst = path.resolve(stageDir, rel);
    const local = path.relative(stageDir, dst);
    if (!local || path.isAbsolute(local) || local === '..' || local.startsWith('..' + path.sep)) {
      throw new Error(`素材路径越界：${rel}`);
    }
    linkFileSafe(firstBySource.get(src) || src, dst, { replace: false });
    if (!firstBySource.has(src)) firstBySource.set(src, dst);
    return rel;
  };
}

export function stagedImageName(dir, item, index) {
  const ext = path.extname(item.path).toLowerCase() || '.png';
  return `${dir}/img-${String(index + 1).padStart(2, '0')}${ext}`;
}

// Render once before routing. The length check must see the same local image
// references and rendered Markdown as the eventual API driver.
export function prepareBundleBody({ root, target, slot, line, fields, assets }) {
  const src = fields.body_file ? path.join(root, fields.body_file) : '';
  if (!src && !fields.body) return null;
  const longform = line === 'longform';
  const converted = longform && src && /\.(md|markdown)$/i.test(src)
    ? convertLongformMarkdownBody({ srcAbs: src, targetId: target, title: fields.title })
    : null;
  let text = converted?.converted ? converted.html : src ? fs.readFileSync(src, 'utf8') : fields.body;
  const ext = converted?.converted ? '.html' : src ? path.extname(src) || '.md'
    : longform && /^<[a-z!]/i.test(text.trimStart()) ? '.html' : '.txt';
  if (longform && /^\.html?$/i.test(ext) && assets.inline_images?.length) {
    text = bindLocalInlineImages(text, assets.inline_images.map((item, i) => stagedImageName('media-longform/' + slot, item, i)));
  }
  return { text, ext };
}

// Keep network/data URLs intact, but count their positions in the article.
export function bindLocalInlineImages(html, rels) {
  if (!rels?.length) return html;
  let index = 0;
  return html.replace(/(<img\b[^>]*?\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, prefix, double, single, bare) => {
      const rel = rels[index++];
      const src = (double ?? single ?? bare).trim();
      if (!rel || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) return match;
      return `${prefix}src="${rel}"`;
    });
}

/** 纯 Node 读 PNG / JPEG 图像宽度（避免为了看像素宽度冷起 pwsh） */
export function readImageWidth(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, head, 0, head.length, 0);
    if (bytesRead >= 24 && head.readUInt32BE(0) === 0x89504e47) {
      return head.readUInt32BE(16);
    }
    if (bytesRead >= 4 && head[0] === 0xff && head[1] === 0xd8) {
      let i = 2;
      while (i + 8 < bytesRead) {
        if (head[i] !== 0xff) {
          i++;
          continue;
        }
        while (i < bytesRead && head[i] === 0xff) i++;
        if (i >= bytesRead) break;
        const marker = head[i++];
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        if (i + 2 > bytesRead) break;
        const segLen = head.readUInt16BE(i);
        if (segLen < 2 || i + segLen > bytesRead) break;
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          if (i + 7 <= bytesRead) return head.readUInt16BE(i + 5);
          break;
        }
        i += segLen;
      }
    }
    return 0;
  } catch {
    return 0;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** 单次调用 batch-images.ps1 执行全部图像转码/降采样任务（支持内容摘要缓存） */
export function runBatchImages(jobs, opts = {}) {
  if (!Array.isArray(jobs) || !jobs.length) return { ok: true, processed: [], hits: 0, misses: 0 };
  const psScript = opts.batchScript || BATCH_IMAGES_PS1;
  if (process.platform !== 'win32' || !fs.existsSync(psScript)) {
    return { ok: true, skipped: true, reason: 'batch_images_ps1_unavailable', processed: [], hits: 0, misses: 0 };
  }
  const invokeRaw = (subJobs) => {
    const tmpPath = path.join(
      os.tmpdir(),
      `batch-images-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`
    );
    fs.writeFileSync(tmpPath, JSON.stringify(subJobs, null, 2), 'utf8');
    try {
      const r = spawnSync(
        'pwsh',
        ['-NoProfile', '-File', psScript, '-ManifestPath', tmpPath],
        { cwd: opts.cwd || WORKSPACE, encoding: 'utf8' }
      );
      const lines = String(r.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const jsonLine = [...lines].reverse().find((l) => l.startsWith('{'));
      if (!jsonLine) {
        throw new Error(
          `batch-images.ps1 未返回 JSON（exit=${r.status}）：${String(r.stderr || r.stdout || '').trim()}`
        );
      }
      const parsed = JSON.parse(jsonLine);
      if (r.status !== 0 && parsed.ok !== false) parsed.ok = false;
      return parsed;
    } finally {
      if (fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      }
    }
  };
  return processBatchImagesWithCache(jobs, { ...opts, batchRunner: opts.batchRunner || invokeRaw });
}

/**
 * WP3 §3.7 提速项：按文件内容摘要 + 目标参数缓存图片转码/降采样产物。
 * 可通过 OP_SPEEDUP_IMAGE_CACHE=0 独立关闭；测试可通过 opts.cacheDir 隔离到 os.tmpdir()。
 */
export function processBatchImagesWithCache(jobs, opts = {}) {
  if (!Array.isArray(jobs) || !jobs.length) {
    return { ok: true, processed: [], hits: 0, misses: 0, cacheEnabled: false };
  }
  const isolatedNoCacheDir =
    process.env.OP_TEST_ISOLATED === '1' && !opts.cacheDir && !process.env.OP_IMAGE_CACHE_DIR;
  const cacheEnabled =
    !isolatedNoCacheDir &&
    opts.useCache !== false &&
    process.env.OP_SPEEDUP_IMAGE_CACHE !== '0';
  const cacheRoot =
    opts.cacheDir ||
    process.env.OP_IMAGE_CACHE_DIR ||
    path.join(WORKSPACE, '05_ops', '.cache');
  const indexPath = path.join(cacheRoot, 'image-transform-cache.json');
  const imagesCacheDir = path.join(cacheRoot, 'images');

  let index = {};
  if (cacheEnabled && fs.existsSync(indexPath)) {
    try {
      index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) || {};
    } catch {
      index = {};
    }
  }

  const processed = new Array(jobs.length);
  const misses = [];
  let hits = 0;

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    let key = '';
    if (cacheEnabled && job?.src && fs.existsSync(job.src)) {
      const srcSha = crypto.createHash('sha256').update(fs.readFileSync(job.src)).digest('hex');
      const params = {
        op: job.op || '',
        maxWidth: job.maxWidth || 0,
        maxLongSide: job.maxLongSide || 0,
        quality: job.quality || 0,
        format: job.format || path.extname(job.dst || job.src).toLowerCase(),
        pipelineVersion: 'v1',
      };
      key = `${srcSha}:${crypto.createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16)}`;
      const entry = index[key];
      if (entry?.cachedRel) {
        const cachedAbs = path.join(cacheRoot, entry.cachedRel);
        if (fs.existsSync(cachedAbs)) {
          fs.mkdirSync(path.dirname(job.dst), { recursive: true });
          fs.copyFileSync(cachedAbs, job.dst);
          const dstBytes = fs.statSync(job.dst).size;
          processed[i] = { ok: true, cached: true, dst: job.dst, dstBytes };
          hits++;
          continue;
        }
      }
    }
    misses.push({ idx: i, job, key });
  }

  let ok = true;
  if (misses.length) {
    const runner = opts.batchRunner;
    const batchRes = runner(misses.map((m) => m.job), { cwd: opts.cwd || WORKSPACE });
    if (batchRes?.ok === false) ok = false;
    const missProc = Array.isArray(batchRes?.processed) ? batchRes.processed : [];
    let cacheDirty = false;
    for (let mIdx = 0; mIdx < misses.length; mIdx++) {
      const { idx, job, key } = misses[mIdx];
      const rec = missProc[mIdx] || { ok: fs.existsSync(job.dst), dst: job.dst };
      processed[idx] = rec;
      if (rec?.ok !== false && cacheEnabled && key && job.dst && fs.existsSync(job.dst)) {
        const ext = path.extname(job.dst) || '.jpg';
        const rel = path.join('images', `${key.replace(/[^a-f0-9]/gi, '_').slice(0, 48)}${ext}`).replace(/\\/g, '/');
        const dstCacheAbs = path.join(cacheRoot, rel);
        fs.mkdirSync(imagesCacheDir, { recursive: true });
        fs.copyFileSync(job.dst, dstCacheAbs);
        index[key] = {
          cachedRel: rel,
          bytes: fs.statSync(dstCacheAbs).size,
          cachedAt: new Date().toISOString(),
        };
        cacheDirty = true;
      } else if (rec?.ok === false) {
        ok = false;
      }
    }
    if (cacheDirty) {
      fs.mkdirSync(cacheRoot, { recursive: true });
      const tmpIdx = `${indexPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpIdx, JSON.stringify(index, null, 2) + '\n', 'utf8');
      fs.renameSync(tmpIdx, indexPath);
    }
  }

  return { ok, processed, hits, misses: misses.length, cacheEnabled };
}

function resolveProjectFile(projectDir, rel, extraDirs = []) {
  const s = String(rel || '').trim();
  if (!s) return '';
  if (path.isAbsolute(s)) return fs.existsSync(s) ? s : '';
  const cands = [path.join(projectDir, s), ...extraDirs.filter(Boolean).map((d) => path.join(d, s))];
  for (const c of cands) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return '';
}

function resolveMdImageAbs(imSrc, mdDir, baseDir) {
  let rel = String(imSrc || '').trim();
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* keep raw */
  }
  const bases = [...new Set([mdDir, baseDir].filter(Boolean))];
  if (path.isAbsolute(rel)) {
    const p = path.resolve(rel);
    return fs.existsSync(p) ? p : '';
  }
  return bases.map((b) => path.resolve(b, rel)).find((p) => fs.existsSync(p)) || '';
}

/** 并发池（保持结果下标顺序） */
async function mapPool(items, concurrency, worker) {
  const limit = Math.max(1, Number(concurrency) || 5);
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await worker(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}

/**
 * 小红书贴图物料落地（支持裸文件名与项目相对路径，动态支持 1..N 篇文案）。
 */
export function materializeCards({ projectDir, deliveryDir, src, dryRun = false, notes = [], linkFn = linkFileSafe }) {
  const cardsRel = 'cards';
  const manRel = 'cards-xhs.json';
  const out = { cards: cardsRel, manifest: '', captions: [], total: 0 };

  let man = null;
  if (src.cardsManifest) {
    const mAbs = path.join(projectDir, src.cardsManifest);
    if (!fs.existsSync(mAbs)) throw new Error('贴图分组清单不存在：' + src.cardsManifest);
    try {
      man = JSON.parse(fs.readFileSync(mAbs, 'utf8'));
    } catch (e) {
      throw new Error('贴图分组清单 JSON 语法错误：' + src.cardsManifest + '（' + e.message + '）');
    }
  }

  let cardAbs = '';
  let dirFiles = [];
  if (src.cards) {
    cardAbs = path.join(projectDir, src.cards);
    if (!fs.existsSync(cardAbs)) throw new Error('贴图卡片目录不存在：' + src.cards);
    dirFiles = listCardFiles(cardAbs);
    if (!dirFiles.length) throw new Error('贴图卡片目录里没有卡片：' + src.cards);
  }

  const posts = Array.isArray(man?.posts) ? man.posts : [];
  const captionSrcs = resolveDynamicCaptions({ projectDir, src, man });
  const needsRewrite =
    posts.some((po) =>
      (Array.isArray(po?.files) ? po.files : []).some((f) => String(f).includes('/'))
    ) || captionSrcs.length > 0;

  if (!needsRewrite) {
    if (!dryRun) {
      for (const f of dirFiles) {
        linkFn(path.join(cardAbs, f), path.join(deliveryDir, cardsRel, f));
      }
      if (man) linkFn(path.join(projectDir, src.cardsManifest), path.join(deliveryDir, manRel));
    }
    out.manifest = man ? manRel : '';
    out.total = dirFiles.length;
    return out;
  }

  if (!posts.length) {
    throw new Error('贴图分组清单里没有 posts：' + (src.cardsManifest || '(没声明清单)'));
  }
  const used = new Set();
  const cardMap = new Map();
  const newPosts = [];
  posts.forEach((po, i) => {
    const files = Array.isArray(po?.files) ? po.files : [];
    if (!files.length) throw new Error(`贴图分组清单第 ${i + 1} 条没有卡片文件`);
    const flat = files.map((f) => {
      const abs = resolveProjectFile(projectDir, f, [cardAbs]);
      if (!abs) throw new Error(`贴图分组清单第 ${i + 1} 条引用的卡片不存在：${f}`);
      let base = path.basename(abs);
      if (used.has(base)) base = `p${i + 1}-${base}`;
      used.add(base);
      cardMap.set(String(f), base);
      if (!dryRun) linkFn(abs, path.join(deliveryDir, cardsRel, base));
      return base;
    });
    const post = { ...po, files: flat };
    const cap = po?.caption || captionSrcs[i] || '';
    if (cap) {
      const capAbs = path.isAbsolute(String(cap)) ? String(cap) : path.join(projectDir, String(cap));
      if (!fs.existsSync(capAbs)) throw new Error(`贴图第 ${i + 1} 篇的文案稿不存在：${cap}`);
      const capRel = `captions/${path.basename(capAbs)}`;
      if (!dryRun) linkFn(capAbs, path.join(deliveryDir, capRel));
      post.caption = capRel;
      out.captions.push(capRel);
    }
    newPosts.push(post);
    out.total += flat.length;
  });

  const newMan = { ...man, posts: newPosts };
  if (Array.isArray(newMan.captions) && out.captions.length) {
    newMan.captions = out.captions.slice();
  }
  if (typeof newMan.cover === 'string' && newMan.cover.trim()) {
    const base = cardMap.get(newMan.cover.trim()) || path.basename(newMan.cover.trim());
    newMan.cover = `${cardsRel}/${base}`;
  }
  if (!dryRun) {
    fs.mkdirSync(path.join(deliveryDir, cardsRel), { recursive: true });
    fs.writeFileSync(path.join(deliveryDir, manRel), JSON.stringify(newMan, null, 2), 'utf8');
  }
  out.manifest = manRel;
  notes.push(
    `小红书贴图清单已改写成投递单内路径：${posts.length} 篇 / ${out.total} 张卡片` +
      (out.captions.length
        ? `，每篇文案 ${out.captions.length} 份（${out.captions.join('、')}）`
        : '')
  );
  return out;
}

/**
 * 纯 Node 去重落地规范化投递计划。
 *
 * @param {object} plan   extractCanonicalPlan() 返回对象
 * @param {object} [opts]
 * @param {string} [opts.deliveriesRoot]  默认 `<WORKSPACE>/deliveries`
 * @param {boolean} [opts.dryRun]
 * @param {number} [opts.imageConcurrency] 外链图片并发下载数（默认 5）
 * @param {object} [opts.hooks]           测试/注入钩子：{ converters, fetchImage, runBatchImages }
 */
export async function materializeDelivery(plan, opts = {}) {
  const deliveriesRoot = opts.deliveriesRoot || path.join(WORKSPACE, 'deliveries');
  const dryRun = Boolean(opts.dryRun);
  const imageConcurrency = Number(opts.imageConcurrency) || 5;
  const hooks = opts.hooks || {};
  const converters = hooks.converters || BODY_CONVERTERS;
  const fetchFn = hooks.fetchImage || fetchImage;
  const batchRunner = hooks.runBatchImages || runBatchImages;

  const deliveryId = plan.deliveryId;
  const deliveryDir = path.join(deliveriesRoot, deliveryId);
  const projectDir = plan.projectDir;
  const written = [];
  const notes = [...(plan.notes || [])];

  // 可选物料的宽容落地（2026-12-09）：封面 / 标题文件 / 话题标签缺失不拦槽位，
  // 记一条提醒，人工在后台补（终点停在「发布」按钮前，有人兜底）。
  const linkOptional = (src, dst, what, key) => {
    if (!fs.existsSync(src)) {
      notes.push(`⚠ 平台「${key}」${what}不在（${src}）→ 本次不带，人工在后台补`);
      return false;
    }
    if (!dryRun) linkFileSafe(src, dst);
    return true;
  };

  const imageJobs = [];
  const queuedDsts = new Map(); // normalized dst -> job meta
  const enqueueImageJob = (job, meta = {}) => {
    const normDst = path.resolve(job.dst).toLowerCase();
    if (queuedDsts.has(normDst)) return;
    queuedDsts.set(normDst, { job, meta });
    imageJobs.push({ job, meta });
  };

  // ── 1. 图文线共享图集（支持 image_pipeline 批量降采样 + Inode 安全硬链接） ──
  const images = [];
  const imgPipe = plan.imagePipeline || null;
  const pipeMaxBytes = Number(imgPipe?.max_bytes || 0);
  const pipeMaxWidth = Number(imgPipe?.max_width || 0);

  for (const im of plan.sharedImages || []) {
    const dst = path.join(deliveryDir, im.dstRel);
    const srcStat = fs.statSync(im.srcAbs);
    const overBytes = pipeMaxBytes > 0 && srcStat.size > pipeMaxBytes;
    const overWidth = pipeMaxWidth > 0 && readImageWidth(im.srcAbs) > pipeMaxWidth;
    if (overBytes || overWidth) {
      if (!dryRun) {
        enqueueImageJob(
          {
            op: 'resize',
            src: im.srcAbs,
            dst,
            maxBytes: pipeMaxBytes || 0,
            maxWidth: pipeMaxWidth || 0,
            quality: 88,
          },
          { kind: 'pipeline', label: im.dstRel }
        );
      }
    } else if (!dryRun) {
      linkFileSafe(im.srcAbs, dst);
    }
    written.push(im.dstRel);
    images.push(im.dstRel);
  }

  // ── 2. 单投递单级记忆化缓存（Markdown 转换 & 远程图片下载）────────────
  const mdCache = new Map();
  const remoteImgCache = new Map();
  let mdConversions = 0;
  let remoteDownloads = 0;

  // 部分物料也能发（2026-12-09）：备料失败的槽位记在这里，不拖垮整单 ——
  // 发布终点停在「发布」按钮前，有人兜底，缺失的物料人工在后台补。
  const failures = [];

  // ── 1b. 槽位筛选（2026-12-12）：--platforms 圈定的平台才备料 ──────────────
  // 为什么：只发一个平台时（本期 005 只发知乎），未选中的槽位（公众号 / 小红书）
  //   上游**本来就没备料** → 备料阶段撞上「正文文件不存在」就抛错，整单挂掉，
  //   连选中的那个平台也发不出去。--platforms 的语义应该是「这次只处理这些」。
  // ⚠ 不改的后果：上游为了绕开它，得给不发的平台也造一份物料（半成品也算物料）。
  const onlyPlatforms = Array.isArray(opts.platforms) && opts.platforms.length
    ? opts.platforms.map((x) => String(x).trim()).filter(Boolean)
    : null;
  const slotsToMaterialize = onlyPlatforms
    ? (plan.slots || []).filter(
        (s) => onlyPlatforms.includes(s.key) || onlyPlatforms.includes(s.slot || s.key)
      )
    : plan.slots || [];
  if (onlyPlatforms) {
    notes.push(
      `槽位筛选：--platforms ${onlyPlatforms.join('、')} → 本次只备料 ${slotsToMaterialize.length} 个槽位` +
        `（未选中的平台不进投递单，避免缺物料的槽位把整单拖挂）`
    );
  }

  const platformsOut = [];
  slotLoop:
  for (const s of slotsToMaterialize) {
    const item = {
      key: s.key,
      slot: s.slot,
      label: s.label,
      line: s.line,
      contentType: s.contentType,
      body: s.bodyRel || '',
      title: s.title || '',
      publish_title: s.publish_title || '',
      chars: s.chars || {},
      automation: s.automation,
      limits: s.limits || [],
      status: s.status,
    };

    for (const [k, v] of Object.entries(s.businessFields || {})) {
      if (v !== undefined) item[k] = v;
    }
    if (s.digest !== undefined) item.digest = s.digest;
    if (s.source_url !== undefined) item.source_url = s.source_url;

    // 2a. 正文落地 / 记忆化 Markdown 转换
    if (s.contentType === 'longform' && s.bodyConvert && converters[s.bodyConvert]) {
      const conv = converters[s.bodyConvert];
      let mdAbs = s.srcBodyAbs;
      if (!mdAbs || !fs.existsSync(mdAbs)) {
        // 分稿缺失 → 源条目 body_fallback（母本）顶上，只传部分内容（有人兜底：
        // 分稿里的增量如 AI 参与说明由人工在后台补）。
        const fb = s.bodyFallbackAbs;
        if (fb && fs.existsSync(fb)) {
          mdAbs = fb;
          notes.push(
            `⚠ 平台「${s.key}」的分稿不在（${s.srcBodyRel || '（未写 body）'}）→ 用母本顶上（${path.basename(fb)}，无分稿增量如 AI 参与说明），发布前请人工过目`
          );
        } else {
          failures.push({
            key: s.key, slot: s.slot || s.key, label: s.label,
            error: `长文正文不存在：${s.srcBodyRel || s.srcBodyAbs || '（未写 body）'}${fb ? `，fallback 也不在：${fb}` : ''}`,
          });
          notes.push(`✗ 平台「${s.key}」备料失败：长文正文不存在 → 跳过该槽位，其余照发`);
          continue slotLoop;
        }
      }
      const accent = String(s.accent || DEFAULT_ACCENT);
      const cacheKey = `${path.resolve(mdAbs)}|${s.bodyConvert}|${item.title}|${accent}`;

      let result = mdCache.get(cacheKey);
      if (!result) {
        const md = fs.readFileSync(mdAbs, 'utf8');
        result = conv.convert({
          md,
          title: item.title,
          accent,
          imgPrefix: LONGFORM_MEDIA_REL,
          maxChars: conv.max,
          limitLabel: conv.limitLabel,
        });
        mdConversions++;
        for (const w of result.warnings || []) notes.push(`⚠ 平台「${s.key}」正文转换：${w}`);
        for (const d of result.droppedTitleHeadings || []) {
          notes.push(`· 平台「${s.key}」开头与标题重复的 H1 未进正文：「${d}」`);
        }
        if (!result.ok) {
          // 超上限类失败不再拦整单（2026-12-09）：转换器照常返回 html，先落地；
          // 发布编排（publish-all 的 decideLongformChannel）按投递单里的 HTML 实长
          // 自动选浏览器通道 —— 网页通道有人兜底。其余转换错误仍然失败该槽位。
          const lenErrors = (result.errors || []).filter((x) => /超过.*上限|渲染后.*字符/.test(String(x)));
          const otherErrors = (result.errors || []).filter((x) => !/超过.*上限|渲染后.*字符/.test(String(x)));
          if (result.html && lenErrors.length && !otherErrors.length) {
            for (const x of lenErrors) {
              notes.push(`⚠ 平台「${s.key}」正文转换：${x} → 发布编排按 HTML 实长自动选浏览器通道（有人兜底）`);
            }
          } else {
            failures.push({
              key: s.key, slot: s.slot || s.key, label: s.label,
              error: `md→HTML 转换没过：${(result.errors || []).join('；')}`,
            });
            notes.push(`✗ 平台「${s.key}」备料失败：md→HTML 转换没过（${(result.errors || []).join('；')}）→ 跳过该槽位，其余照发`);
            continue slotLoop;
          }
        }
        mdCache.set(cacheKey, result);
      }

      // 校验所有本地正文图存在，并收集入单次批处理清单（去重）
      const mdDir = path.dirname(mdAbs);
      const mediaOut = path.join(deliveryDir, LONGFORM_MEDIA_REL);
      for (const im of result.images || []) {
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(im.src)) continue;
        const abs = resolveMdImageAbs(im.src, mdDir, projectDir);
        if (!abs) {
          // 单张正文图缺失不拦槽位（2026-12-09）：正文引用保留，该图发布时可能加载
          // 不出来 —— 有人兜底，人工在后台补图或删图。
          const bases = [...new Set([mdDir, projectDir].filter(Boolean))];
          notes.push(
            `⚠ 平台「${s.key}」正文第 ${im.index} 张图不存在：${im.src}（依次找过 ${bases.join('、')}）→ 该图跳过转码，人工后台补`
          );
          continue;
        }
        if (!dryRun) {
          enqueueImageJob(
            {
              op: 'to-jpeg',
              src: abs,
              dst: path.join(mediaOut, im.name),
              maxBytes: WECHAT_CONTENT_IMAGE_MAX,
              maxWidth: 0,
              quality: 90,
            },
            { kind: 'to-jpeg', label: `${s.key}:${im.name}` }
          );
        }
      }

      if (!dryRun) {
        const outFile = path.join(deliveryDir, s.bodyRel);
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, result.html, 'utf8');
      }
      written.push(s.bodyRel);
      item.images = (result.images || []).map((im) => `${LONGFORM_MEDIA_REL}/${im.name}`);
      notes.push(
        `平台「${s.key}」正文由 Markdown 转换而来：${result.chars} 字符（可见 ${result.textChars} 字），` +
          `正文图 ${(result.images || []).length} 张转 JPEG 落到 ${LONGFORM_MEDIA_REL}/`
      );
    } else if (s.srcBodyAbs && s.bodyRel) {
      if (!dryRun) linkFileSafe(s.srcBodyAbs, path.join(deliveryDir, s.bodyRel));
      written.push(s.bodyRel);
    }

    // 2b. 长文线外链图并发下载（按 URL 列表去重，单投递单只下载一次）+ 封面 + 卡片
    if (s.contentType === 'longform') {
      if (s.bodyConvert && converters[s.bodyConvert]) {
        item.media = LONGFORM_MEDIA_REL;
      } else if (s.srcBodyAbs && fs.existsSync(s.srcBodyAbs)) {
        const html = fs.readFileSync(s.srcBodyAbs, 'utf8');
        const srcs = extractImgSrcs(html);
        if (srcs.length) {
          const normList = srcs.map((u) => normalizeImgSrc(u));
          const urlListKey = JSON.stringify(normList.map((n) => n.url));
          let imgs = remoteImgCache.get(urlListKey);
          if (!imgs) {
            const normNotes = new Set(normList.map((n) => n.note).filter(Boolean));
            const localDir = path.join(projectDir, 'manuscript', 'doc-9x16', 'output');
            const localJpgs = fs.existsSync(localDir)
              ? fs.readdirSync(localDir).filter((f) => /^doc-\d+\.jpe?g$/i.test(f)).sort()
              : [];

            const downloaded = await mapPool(normList, imageConcurrency, async (norm, i) => {
              const name = `img-${String(i + 1).padStart(2, '0')}.jpg`;
              const dst = path.join(deliveryDir, LONGFORM_MEDIA_REL, name);
              remoteDownloads++;
              try {
                const buf = await fetchFn(norm.url, { referer: 'https://www.anthropic.com/' });
                if (!dryRun) {
                  fs.mkdirSync(path.dirname(dst), { recursive: true });
                  // 若目标曾是硬链接，先删再写以防写穿
                  if (fs.existsSync(dst)) fs.unlinkSync(dst);
                  fs.writeFileSync(dst, buf);
                  if (buf.length > WECHAT_CONTENT_IMAGE_MAX) {
                    enqueueImageJob(
                      {
                        op: 'resize',
                        src: dst,
                        dst,
                        maxBytes: WECHAT_CONTENT_IMAGE_MAX,
                        maxWidth: 2000,
                        quality: 85,
                      },
                      { kind: 'remote-resize', index: i + 1, total: srcs.length, origLen: buf.length }
                    );
                  }
                }
                return `${LONGFORM_MEDIA_REL}/${name}`;
              } catch (e) {
                const lj = localJpgs[i];
                if (lj) {
                  const localSrc = path.join(localDir, lj);
                  if (fs.existsSync(localSrc) && fs.statSync(localSrc).size > 1024) {
                    if (!dryRun) linkFileSafe(localSrc, dst);
                    notes.push(`正文图 ${i + 1}/${srcs.length}：图床下载失败（${e.message}）→ 用上游本地原图 ${lj}`);
                    return `${LONGFORM_MEDIA_REL}/${name}`;
                  }
                }
                notes.push(`正文图 ${i + 1}/${srcs.length} 备料失败（${e.message}）—— 正文里仍是外链，该图发布时可能加载不出来`);
                return '';
              }
            });

            if (normNotes.size) {
              notes.push(`正文图 ${srcs.length} 张：${[...normNotes].join('；')}`);
            }
            imgs = downloaded.filter(Boolean);
            remoteImgCache.set(urlListKey, imgs);
          }

          if (imgs.length) {
            item.media = LONGFORM_MEDIA_REL;
            item.images = imgs;
          }
        }
      }

      if (s.coverRel && s.coverSrcAbs) {
        if (linkOptional(s.coverSrcAbs, path.join(deliveryDir, s.coverRel), '封面文件', s.key)) {
          written.push(s.coverRel);
          item.cover = s.coverRel;
        }
      }

      if (s.cardsSrc || s.cardsManifestSrc) {
        let cards = null;
        try {
          cards = materializeCards({
            projectDir,
            deliveryDir,
            src: {
              cards: s.cardsSrc,
              cardsManifest: s.cardsManifestSrc,
              captions: s.captionsSrc,
            },
            dryRun,
            notes,
            linkFn: linkFileSafe,
          });
        } catch (e) {
          // 贴图物料整组缺失（清单不在 / 语法错 / 卡片目录不在）= 这条槽位发不了
          // → 记失败、跳过，其余槽位照发（有人兜底，人工补物料后单独重跑）。
          failures.push({ key: s.key, slot: s.slot || s.key, label: s.label, error: `贴图备料失败：${e.message}` });
          notes.push(`✗ 平台「${s.key}」备料失败：贴图物料不全（${e.message}）→ 跳过该槽位，其余照发`);
          continue slotLoop;
        }
        if (cards) {
          written.push(cards.cards);
          item.cards = cards.cards;
          item.cardCount = cards.total;
          if (cards.manifest) {
            written.push(cards.manifest);
            item.cardsManifest = cards.manifest;
          }
          if (cards.captions.length) {
            item.captions = cards.captions;
            written.push(...cards.captions);
          }
        }
      }

      if (s.titleFileRel && s.titleFileSrcAbs) {
        if (linkOptional(s.titleFileSrcAbs, path.join(deliveryDir, s.titleFileRel), '标题文件', s.key)) {
          written.push(s.titleFileRel);
          item.titleFile = s.titleFileRel;
        }
      }
    }

    // 2c. 图文线图集目录
    if (s.line === 'image' && s.mediaRel) {
      item.media = s.mediaRel;
    }

    // 2d. 视频线物料
    if (s.line === 'video') {
      if (s.videoRel && s.videoSrcAbs) {
        if (!dryRun) linkFileSafe(s.videoSrcAbs, path.join(deliveryDir, s.videoRel));
        written.push(s.videoRel);
        item.video = s.videoRel;
      }
      if (s.coversRel?.length) {
        const coverRels = [];
        for (let ci = 0; ci < s.coversRel.length; ci++) {
          const cRel = s.coversRel[ci];
          const cAbs = s.coversSrcAbs[ci];
          if (linkOptional(cAbs, path.join(deliveryDir, cRel), `封面 ${ci + 1}`, s.key)) {
            written.push(cRel);
            coverRels.push(cRel);
          }
        }
        if (coverRels.length) item.covers = coverRels;
      }
      if (s.tagsRel && s.tagsSrcAbs) {
        if (linkOptional(s.tagsSrcAbs, path.join(deliveryDir, s.tagsRel), '话题标签文件', s.key)) {
          written.push(s.tagsRel);
          item.tags = s.tagsRel;
        }
      }
      if (s.titleFileRel && s.titleFileSrcAbs) {
        if (linkOptional(s.titleFileSrcAbs, path.join(deliveryDir, s.titleFileRel), '标题文件', s.key)) {
          written.push(s.titleFileRel);
          item.titleFile = s.titleFileRel;
        }
      }
    }

    if (s.note) item.note = s.note;
    if (s.exclusive) item.exclusive = true;

    platformsOut.push(item);
  }

  // ── 3. 单次 batch-images.ps1 批处理全部图像转码/降采样（含内容哈希缓存）──────
  let batchCalls = 0;
  let imageCacheHits = 0;
  let imageCacheMisses = 0;
  if (!dryRun && imageJobs.length > 0) {
    const batchRes = hooks.runBatchImages
      ? processBatchImagesWithCache(
          imageJobs.map((x) => x.job),
          {
            cwd: WORKSPACE,
            cacheDir: opts.imageCacheDir,
            useCache: Boolean(opts.imageCacheDir),
            batchRunner: hooks.runBatchImages,
          }
        )
      : runBatchImages(
          imageJobs.map((x) => x.job),
          { cwd: WORKSPACE, cacheDir: opts.imageCacheDir }
        );
    imageCacheHits = Number(batchRes?.hits || 0);
    imageCacheMisses = Number(batchRes?.misses || 0);
    batchCalls = imageCacheMisses > 0 ? 1 : 0;
    const processed = Array.isArray(batchRes?.processed) ? batchRes.processed : [];
    for (let i = 0; i < imageJobs.length; i++) {
      const { meta } = imageJobs[i];
      const rec = processed[i];
      if (!rec || rec.ok === false) {
        const msg = rec?.error || '未知错误';
        if (meta.kind === 'remote-resize') {
          notes.push(
            `正文图 ${meta.index}/${meta.total}：原图 ${(meta.origLen / 1024).toFixed(0)}KB 超 1MB 且降采样失败（${msg}）—— 微信上传会被拒`
          );
        } else {
          throw new Error(`图像批处理失败（${meta.label || i}）：${msg}`);
        }
      } else if (meta.kind === 'remote-resize') {
        notes.push(
          `正文图 ${meta.index}/${meta.total}：原图 ${(meta.origLen / 1024).toFixed(0)}KB 超微信正文图 1MB 上限 → 已降采样到 ${(rec.dstBytes / 1024).toFixed(0)}KB`
        );
      }
    }
  }

  // ── 4. 组装并写入规范化 delivery.yaml ─────────────────────────────────
  const spec = {
    schema: 1,
    delivery: deliveryId,
    title: plan.topTitle || '',
    source: {
      id: plan.sourceId,
      content_key: deliveryId,
      project: plan.sourceId,
      path: projectDir.replace(/\\/g, '/'),
      manifest: plan.manifestPath ? plan.manifestPath.replace(/\\/g, '/') : '',
    },
    scheduled: plan.targetDate,
    reviewed_by_human: false,
    images,
    platforms: platformsOut,
    failures,
    notes:
      `图集 ${images.length} 张（图文线共用一套）；` +
      `平台 ${platformsOut.length} 个（图文线 ${platformsOut.filter((p) => p.line === 'image').length} · ` +
      `视频线 ${platformsOut.filter((p) => p.line === 'video').length}）；` +
      `规格来源：${plan.specSource === 'manifest' ? '上游 manifest.json' : 'sources.yaml 平台条目（上游暂无 manifest）'}。`,
  };

  const lfPlatforms = platformsOut.filter((p) => p.line === 'longform');
  if (lfPlatforms.length) {
    notes.push(
      `长文线 ${lfPlatforms.length} 个平台（${lfPlatforms.map((p) => p.label || p.key).join('、')}）：` +
        `单篇长正文（HTML）+ 正文图落地 + 单封面`
    );
  }
  if (failures.length) {
    notes.push(
      `备料失败的槽位 ${failures.length} 个（${failures.map((f) => f.label || f.slot || f.key).join('、')}）：` +
        `部分物料也能发（有人兜底），缺失的由人工在后台补`
    );
  }
  if (notes.length) spec.notes += ' ' + notes.join(' ');

  if (!dryRun) {
    fs.mkdirSync(deliveryDir, { recursive: true });
    fs.writeFileSync(
      path.join(deliveryDir, 'delivery.yaml'),
      YAML.stringify(spec, { lineWidth: 120, indent: 2 }),
      'utf8'
    );
  }

  return {
    spec,
    deliveryDir,
    written,
    notes,
    failures,
    stats: {
      mdConversions,
      remoteDownloads,
      batchImageJobs: imageJobs.length,
      batchCalls,
      image_cache_hits: imageCacheHits,
      image_cache_misses: imageCacheMisses,
    },
  };
}
