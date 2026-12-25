// 06_tools/lib/adapters.mjs — 声明式只读数据源适配器（manifest / material-plan / longform）
//
// 替代原来 daily-publish / build-delivery 里按 EXTENDED = hasMaterialPlan(source) 硬分叉的双轨路径：
//   1. manifest-adapter       （aesthetic / picture：manifest.json 驱动图集顺序与各平台规格）
//   2. material-plan-adapter  （news / news-flash / tutorial-*：sources.yaml 物料计划 + platform-copies.json）
//   3. longform-adapter       （translation / articlehand / tutorial-* --line longform：单篇长文 + 封面 + 贴图）
//
// 铁律：本模块**严格只读**，绝不向任何上游目录、投递单目录或台账写文件。

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { PLATFORMS, LONGFORM_KEYS } from '../../lib/platforms.mjs';
import {
  lineOf,
  slotKeyOf,
  labelOf,
  hasMaterialPlan,
  isLongformEntry,
  resolveSpecs,
  charLen,
  VIDEO_SUFFIX,
} from '../delivery-plan.mjs';

const SLOT_TITLE_FALLBACK = {
  'douyin-video': 'douyin',
  'weibo-video': 'weibo',
  'zhihu-video': 'zhihu',
  'xiaohongshu-video': 'xiaohongshu',
};

const VALID_LINES = new Set(['image', 'video', 'longform']);

/** 归一化 adapter 名称：支持 'manifest' / 'manifest-adapter' 等写法 */
export function resolveAdapterName(sourceCfg, opts = {}) {
  const explicit = String(sourceCfg?.adapter || '')
    .trim()
    .toLowerCase()
    .replace(/-adapter$/, '');
  if (explicit === 'manifest' || explicit === 'material-plan' || explicit === 'longform') {
    return explicit;
  }
  const platforms = sourceCfg?.platforms || [];
  const wantLine = String(opts.line || '').trim().toLowerCase();
  if (wantLine === 'longform' && platforms.some((p) => isLongformEntry(p))) {
    return 'longform';
  }
  if (
    String(sourceCfg?.content_form || '').trim().toLowerCase() === 'longform' ||
    (platforms.length > 0 && platforms.every((p) => isLongformEntry(p)))
  ) {
    return 'longform';
  }
  if (hasMaterialPlan(sourceCfg)) return 'material-plan';
  return 'manifest';
}

const VALID_BUNDLE_MODES = new Set(['adapter', 'native', 'auto']);

/**
 * 解析源的 Phase 1 → Phase 2 交付模式（adapter | native | auto）。
 * - adapter: 沿用只读适配器翻译上游目录（默认）
 * - native:  强制读取项目目录下 publish.json（缺失时报错阻断，不做私有目录推断）
 * - auto:    项目目录存在 publish.json 时走原生契约包，否则回落 adapter
 */
export function resolveBundleMode(sourceCfg, projectDir) {
  const raw = String(sourceCfg?.bundle_mode || 'adapter').trim().toLowerCase();
  const mode = VALID_BUNDLE_MODES.has(raw) ? raw : 'adapter';
  const pubPath = projectDir ? path.join(projectDir, 'publish.json') : '';
  const hasNative = Boolean(pubPath && fs.existsSync(pubPath));

  if (mode === 'native') {
    if (!hasNative) {
      return {
        mode: 'native',
        useNative: false,
        publishJsonPath: '',
        error: `bundle_mode=native 要求项目目录提供 publish.json（已停用私有目录推断）: ${projectDir}`,
      };
    }
    return { mode: 'native', useNative: true, publishJsonPath: pubPath, error: '' };
  }
  if (mode === 'auto' && hasNative) {
    return { mode: 'auto', useNative: true, publishJsonPath: pubPath, error: '' };
  }
  return { mode, useNative: false, publishJsonPath: '', error: '' };
}

/** 从 discovery.scan 推出项目目录与 meta 文件名 */
export function resolveScan(scan) {
  const s = String(scan || '').replace(/\\/g, '/');
  const parts = s.split('/').filter(Boolean);
  const dirParts = [];
  for (const p of parts) {
    if (/[*?[\]{}]/.test(p)) break;
    dirParts.push(p);
  }
  const last = parts[parts.length - 1] || '';
  const metaFile =
    parts.length && !/[*?[\]{}]/.test(last) && /\.[A-Za-z0-9]+$/.test(last) ? last : 'meta.yaml';
  return { dir: dirParts.join('/'), metaFile };
}

/** 把 date 归一成 YYYY-MM-DD */
export function normalizeDate(v) {
  const s = String(v ?? '').trim();
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

/** 读 meta.yaml（YAML 解析 + 正则兜底） */
export function readMeta(projectDir, metaFile = 'meta.yaml') {
  const p = path.join(projectDir, metaFile);
  if (!fs.existsSync(p)) return null;
  const raw = fs.readFileSync(p, 'utf8');
  const out = { __raw: raw };
  try {
    const parsed = YAML.parse(raw);
    if (parsed && typeof parsed === 'object') Object.assign(out, parsed);
  } catch {
    /* 容忍非严格 YAML（如多行注释续行），用正则兜底关键字段 */
  }
  const pick = (key) => {
    const m = raw.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'));
    if (!m) return '';
    return m[1]
      .replace(/\s+#.*$/, '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim();
  };
  if (!out.status) out.status = pick('status');
  if (!out.title) out.title = pick('title');
  out.__dateRaw = pick('date');
  out.__line = out.line ? String(out.line).trim() : pick('line');
  return out;
}

/** 上游 meta.yaml 是否声明了视频线（仅明确 forms.video: false 才跳过） */
export function projectDeclaresVideoLine(meta) {
  if (meta?.forms && typeof meta.forms === 'object' && meta.forms.video === false) {
    return false;
  }
  const raw = String(meta?.__raw || '');
  const m = raw.match(/^[ \t]+video:[ \t]*(\S+)/m);
  if (!m) return true;
  const v = String(m[1]).replace(/^["']|["']$/g, '').toLowerCase();
  return v !== 'false';
}

function platformAliases(entry) {
  const names = [
    entry?.src?.label,
    entry?.label,
    entry?.key,
    entry?.src?.key,
  ].filter(Boolean);
  const key = String(entry?.key || entry?.src?.key || '').toLowerCase();
  const keyFamilies = [
    [/^wechat/, '公众号'],
    [/^douyin/, '抖音'],
    [/^weibo/, '微博'],
    [/^zhihu/, '知乎'],
    [/^xiaohongshu/, '小红书'],
    [/^bilibili/, 'B站'],
    [/^toutiao/, '今日头条'],
    [/^shipinhao/, '视频号'],
  ];
  for (const [pattern, alias] of keyFamilies) {
    if (pattern.test(key)) names.push(alias);
  }

  const aliases = new Set();
  for (const name of names) {
    let value = String(name).trim().replace(/[\s_\-·]+/g, '').toLowerCase();
    if (!value) continue;
    aliases.add(value);
    let previous = '';
    while (value && value !== previous) {
      previous = value;
      value = value.replace(/(?:长文|文章|视频|图文|卡片|贴图|专栏|投稿|内容)$/u, '');
      if (value) aliases.add(value);
    }
  }
  return aliases;
}

function projectAllowsEntry(entry, platforms) {
  if (!Array.isArray(platforms) || platforms.length === 0) return true;
  const declared = new Set();
  for (const raw of platforms) {
    let value = String(raw || '').trim().replace(/[\s_\-·]+/g, '').toLowerCase();
    if (!value) continue;
    declared.add(value);
    let previous = '';
    while (value && value !== previous) {
      previous = value;
      value = value.replace(/(?:长文|文章|视频|图文|卡片|贴图|专栏|投稿|内容)$/u, '');
      if (value) declared.add(value);
    }
  }
  const aliases = platformAliases(entry);
  return [...aliases].some((alias) => declared.has(alias));
}

/**
 * 解析指定 line 接受的 meta.status 列表。
 *
 * 关键解耦：
 *   --line <image|video|longform> 只过滤槽位；ready_statuses_by_line 控制哪些非 ready 状态被放行。
 *   因此 `translation` / `articlehand` 没有 `article_ready_when` 时，--line longform 仍只认 `ready`；
 *   `tutorial-action` 声明了 `article_ready_when: "article_ready"`，所以仅在 `--line longform` 时放行 `article_ready`。
 */
export function readyStatusesForLine(sourceCfg, line = '') {
  const disc = sourceCfg?.discovery || {};
  const splitList = (v) =>
    Array.isArray(v)
      ? v.map((x) => String(x || '').trim()).filter(Boolean)
      : String(v || '')
          .split(/[,;、\s]+/)
          .map((x) => x.trim())
          .filter(Boolean);

  const base = splitList(disc.ready_statuses);
  const statuses = new Set(base.length ? base : ['ready']);

  const l = String(line || '').trim().toLowerCase();
  if (l && disc.ready_statuses_by_line && typeof disc.ready_statuses_by_line === 'object') {
    for (const s of splitList(disc.ready_statuses_by_line[l])) statuses.add(s);
  }
  if (l === 'longform' && disc.article_ready_when) {
    for (const s of splitList(disc.article_ready_when)) statuses.add(s);
  }
  return [...statuses];
}

/**
 * 标题智能裁剪（不截成半个单词/半截标点）。
 * 优先按主副标题分隔符（： / : / —— / — / | / ｜ / -）拆段，其次按从句标点，最后干净收口。
 */
export function smartTrimTitle(rawTitle, maxLen = 20) {
  const original = String(rawTitle || '').trim();
  const limit = Number(maxLen) || 20;
  if (!original || charLen(original) <= limit) {
    return { title: original, trimmed: false, original };
  }

  const cleanEdge = (s) =>
    String(s || '')
      .trim()
      .replace(/[：:，,、；;。！!？?\-—|｜（([【《\s]+$/g, '')
      .trim();

  // 1) 主副标题分隔符（「 · 」要求两侧有空格 —— 只拆「英文名 · 中文名」式主副标题，
  //    不碰「玛丽·雪莱」这类无空格人名，2026-12-09）
  const sepMatches = [...original.matchAll(/(\s*[：:｜|]\s*|\s·\s|\s+[-—]{1,2}\s+|——|—)/g)];
  for (const m of sepMatches) {
    const idx = m.index ?? -1;
    if (idx <= 0) continue;
    const head = cleanEdge(original.slice(0, idx));
    const sep = m[0].trim();
    const tail = original.slice(idx + m[0].length).trim();
    if (charLen(head) >= 2 && charLen(head) <= limit) {
      if (tail) {
        const firstClause = cleanEdge(tail.split(/[，,、；;。！？!?（(]/)[0]);
        if (firstClause) {
          const joiner = /^[：:]$/.test(sep) ? sep : sep === '——' || sep === '—' ? '：' : ' ';
          const combined = `${head}${joiner}${firstClause}`;
          if (charLen(combined) <= limit) {
            return { title: combined, trimmed: true, original };
          }
        }
      }
      return { title: head, trimmed: true, original };
    }
  }

  // 2) 次级标点断句（取不超过 limit 的最长前段）
  const clauseRe = /[，,；;。、！？!?（(]/g;
  let best = '';
  let cm;
  while ((cm = clauseRe.exec(original))) {
    const cand = cleanEdge(original.slice(0, cm.index));
    if (charLen(cand) >= 4 && charLen(cand) <= limit) best = cand;
  }
  if (best) return { title: best, trimmed: true, original };

  // 3) 字符收口：避免截断在 ASCII 单词中间
  const chars = [...original];
  let cut = chars.slice(0, limit).join('');
  if (
    limit > 4 &&
    chars.length > limit &&
    /[A-Za-z0-9]/.test(chars[limit - 1]) &&
    /[A-Za-z0-9]/.test(chars[limit])
  ) {
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace >= Math.floor(limit / 2)) {
      cut = cut.slice(0, lastSpace);
    }
  }
  let finalTitle = cleanEdge(cut);
  if (!finalTitle) finalTitle = chars.slice(0, limit).join('').trim();
  return { title: finalTitle, trimmed: true, original };
}

/** 解析并应用声明式 title_policy（或 aesthetic 公众号 20 字智能裁剪默认策略） */
export function applyTitlePolicy(title, { sourceCfg, srcPlatform, key, adapter, notes = [] }) {
  const raw = String(title || '').trim();
  if (!raw) return '';
  let policy = srcPlatform?.title_policy || sourceCfg?.title_policy?.[key] || null;
  if (!policy && key === 'wechat' && (sourceCfg?.id === 'aesthetic' || adapter === 'manifest')) {
    policy = { title_max: 20, strategy: 'smart-trim' };
  }
  if (!policy) return raw;

  const max = Number(policy.title_max || policy.max || 0);
  const strategy = String(policy.strategy || 'smart-trim').toLowerCase();
  if (max > 0 && charLen(raw) > max && strategy === 'smart-trim') {
    const res = smartTrimTitle(raw, max);
    if (res.trimmed && res.title !== raw) {
      notes.push(`标题策略（${key} ≤${max} 字）：「${raw}」→「${res.title}」`);
    }
    return res.title;
  }
  return raw;
}

/** 从上游文件取嵌套字段（如 covers/copy.json#epigraph / meta.yaml#source） */
export function resolveUpstreamField(projectDir, spec) {
  const s = String(spec || '').trim();
  if (!s) return '';
  const hash = s.indexOf('#');
  if (hash < 0) return '';
  const rel = s.slice(0, hash).trim();
  const keyPath = s.slice(hash + 1).trim();
  if (!rel || !keyPath) return '';
  const abs = path.join(projectDir, rel);
  if (!fs.existsSync(abs)) return '';
  let doc;
  try {
    const raw = fs.readFileSync(abs, 'utf8');
    doc = /\.ya?ml$/i.test(rel) ? YAML.parse(raw) || {} : JSON.parse(raw) || {};
  } catch {
    return '';
  }
  let v = doc;
  for (const k of keyPath.split('.')) {
    if (v == null || typeof v !== 'object') return '';
    v = v[k];
  }
  if (v == null) return '';
  return typeof v === 'string' ? v : String(v);
}

/** 去 HTML 标签与实体、折叠空白 */
export function plainText(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 图集目录里的图（img-NN 优先，按编号排；没有就按文件名排） */
export function listImages(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const all = fs
    .readdirSync(dir)
    .filter((f) => /\.(png|jpe?g)$/i.test(f) && !/_blank/i.test(f));
  const numbered = all.filter((f) => /^img-\d+\./i.test(f));
  const list = numbered.length ? numbered : all;
  return list.sort((a, b) => {
    const na = a.match(/(\d+)/)?.[1];
    const nb = b.match(/(\d+)/)?.[1];
    if (na && nb) return parseInt(na, 10) - parseInt(nb, 10);
    return a < b ? -1 : 1;
  });
}

/** 贴图卡片序列（doc-NN.png/.jpg 按数字排，doc-end.png 垫底） */
export function listCardFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /^doc-\d+\.(png|jpe?g)$/i.test(f) || /^doc-end\.png$/i.test(f))
    .sort((a, b) => {
      const na = a.match(/^doc-(\d+)\./i);
      const nb = b.match(/^doc-(\d+)\./i);
      if (na && nb) return Number(na[1]) - Number(nb[1]);
      if (na) return -1;
      if (nb) return 1;
      return a.localeCompare(b);
    });
}

/** 视频目录里最新的 mp4（或直接给的文件） */
export function pickVideo(projectDir, videoRel) {
  if (!videoRel) return '';
  const abs = path.join(projectDir, videoRel);
  if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
  if (!fs.existsSync(abs)) return '';
  const files = fs
    .readdirSync(abs)
    .filter((f) => /\.mp4$/i.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(abs, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return files.length ? path.join(abs, files[0].f) : '';
}

/**
 * 动态解析小红书贴图每篇的文案路径（支持 1 / 2 / N 篇，不依赖 sources.yaml 硬编码条数）。
 * 优先级：po.caption -> man.captions[i] -> src.captions[i] -> 编号模板推断（如 xiaohongshu-image-3.md）
 */
export function resolveDynamicCaptions({ projectDir, src = {}, man = null }) {
  const posts = Array.isArray(man?.posts) ? man.posts : [];
  const manCaps = Array.isArray(man?.captions) ? man.captions : [];
  const srcCaps = Array.isArray(src?.captions) ? src.captions : [];

  const patternBase = (() => {
    for (const c of srcCaps) {
      const m = String(c || '').match(/^(.+?[-_])(\d+)(\.[^.]+)$/);
      if (m) return { prefix: m[1], ext: m[3] };
    }
    return null;
  })();

  if (posts.length > 0) {
    return posts.map((po, i) => {
      if (po?.caption) return String(po.caption).trim();
      if (manCaps[i]) return String(manCaps[i]).trim();
      if (srcCaps[i]) {
        const candidate = String(srcCaps[i]).trim();
        // 当上游只有 1 篇而 sources.yaml 硬编码了 2 份时，若该文件不存在且 man 没声明则不误报
        if (fs.existsSync(path.join(projectDir, candidate)) || i < Math.max(manCaps.length, 1)) {
          return candidate;
        }
      }
      if (patternBase) {
        const guessed = `${patternBase.prefix}${i + 1}${patternBase.ext}`;
        if (fs.existsSync(path.join(projectDir, guessed))) return guessed;
      }
      return srcCaps[i] ? String(srcCaps[i]).trim() : '';
    });
  }

  // 没有 posts[] 时，保留现有存在的文案文件
  const rawList = manCaps.length ? manCaps : srcCaps;
  return rawList.map((c) => String(c || '').trim()).filter(Boolean);
}

/** 读稿件首行 `# 标题` */
export function titleFromManuscript(absPath) {
  if (!absPath || !fs.existsSync(absPath)) return '';
  const first = fs
    .readFileSync(absPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l);
  const m = first ? first.match(/^#{1,6}\s+(.+)$/) : null;
  return m ? m[1].trim() : '';
}

/** 顶层标题（platform-copies.json -> publish.yaml title_hint -> meta.yaml title -> entries） */
export function resolveTopTitle(projectDir, entries = [], manifest = null) {
  const pc = path.join(projectDir, 'manuscript', 'platform-copies.json');
  if (fs.existsSync(pc)) {
    try {
      const j = JSON.parse(fs.readFileSync(pc, 'utf8'));
      const t = String(j.title || '').trim();
      if (t) return t;
    } catch (e) {
      throw new Error(`platform-copies.json 解析失败（${pc}）：${e.message}`);
    }
  }
  if (entries.some((e) => lineOf(e) === 'longform' || isLongformEntry(e))) {
    const up = path.join(projectDir, 'publish.yaml');
    if (fs.existsSync(up)) {
      try {
        const raw = fs.readFileSync(up, 'utf8');
        const m = raw.match(/^\s+title_hint:\s*(.+)$/m);
        if (m) {
          const t = m[1]
            .replace(/\s+#.*$/, '')
            .trim()
            .replace(/^[\u0022\u0027]|[\u0022\u0027]$/g, '')
            .replace(VIDEO_SUFFIX, '')
            .trim();
          if (t) return t;
        }
      } catch {
        /* 读不出则继续回退 */
      }
    }
    const meta = path.join(projectDir, 'meta.yaml');
    if (fs.existsSync(meta)) {
      try {
        const doc = YAML.parse(fs.readFileSync(meta, 'utf8')) || {};
        const t = String(doc.title || '').trim();
        if (t) return t;
      } catch {
        /* 继续回退 */
      }
    }
  }
  if (manifest?.manuscripts) {
    const mt = (
      manifest.manuscripts.wechat?.title ||
      manifest.manuscripts.douyin?.title ||
      ''
    ).trim();
    if (mt) return mt;
  }
  for (const e of entries) {
    const t = String(e.title || '').trim();
    if (t) return t;
  }
  const metaPath = path.join(projectDir, 'meta.yaml');
  if (fs.existsSync(metaPath)) {
    const m = readMeta(projectDir, 'meta.yaml');
    if (m?.title) return String(m.title).trim();
  }
  return '';
}

/** 分平台标题（platform-copies.json 的 titles 节点） */
export function resolveTitles(projectDir) {
  const pc = path.join(projectDir, 'manuscript', 'platform-copies.json');
  if (!fs.existsSync(pc)) return {};
  try {
    const j = JSON.parse(fs.readFileSync(pc, 'utf8'));
    return j.titles && typeof j.titles === 'object' ? j.titles : {};
  } catch {
    return {};
  }
}

/** 上游声明的平台实际标题（meta.yaml 的 publish_title / publish_titles） */
export function resolvePublishTitles(projectDir) {
  const meta = path.join(projectDir, 'meta.yaml');
  if (!fs.existsSync(meta)) return {};
  try {
    const doc = YAML.parse(fs.readFileSync(meta, 'utf8')) || {};
    const out = {};
    const one = String(doc.publish_title || '').trim();
    if (one) out.__default = one;
    if (doc.publish_titles && typeof doc.publish_titles === 'object') {
      for (const [k, v] of Object.entries(doc.publish_titles)) {
        const t = String(v || '').trim();
        if (t) out[k] = t;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function findFileRecursiveByName(rootDir, leafName) {
  if (!rootDir || !fs.existsSync(rootDir)) return '';
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.shift();
    let items = [];
    try {
      items = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of items) {
      const full = path.join(cur, d.name);
      if (d.isFile() && d.name === leafName) return full;
      if (d.isDirectory() && !d.name.startsWith('.')) stack.push(full);
    }
  }
  return '';
}

/** 在上游项目目录中解析相对文件（支持 manifest.images.dir 与 output/ 兜底） */
export function resolveManifestAssetFile(projectDir, rel, extraDir = '') {
  const r = String(rel || '').trim();
  if (!r) return '';
  if (path.isAbsolute(r)) return fs.existsSync(r) ? path.resolve(r) : '';
  const cands = [];
  if (extraDir) {
    cands.push(path.join(projectDir, extraDir, r));
    cands.push(path.join(projectDir, extraDir, 'output', r));
  }
  cands.push(path.join(projectDir, r));
  cands.push(path.join(projectDir, 'output', r));
  for (const c of cands) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
  }
  return findFileRecursiveByName(projectDir, path.basename(r));
}

/**
 * 扫描并发现某一源的候选期次（纯只读）。
 *
 * @param {object} sourceCfg  sources.yaml 中的源配置
 * @param {object} [opts]
 * @param {string} [opts.line]             'image' | 'video' | 'longform' | ''
 * @param {string} [opts.projectId]        只筛选指定期次目录名
 * @param {string} [opts.date]             只筛选指定日期 YYYY-MM-DD
 * @param {boolean} [opts.includeAllLines] 扫描器模式：不传 --line 时也认出 article_ready 期（标 onlyLine='longform'）
 * @param {boolean} [opts.includeNonReady] 返回全部期次（调试/点名报错用）
 */
export function discoverCandidates(sourceCfg, opts = {}) {
  if (!sourceCfg || !sourceCfg.path) return [];
  const srcPath = String(sourceCfg.path).replace(/\/+$/, '');
  const scanSpec = resolveScan(sourceCfg.discovery?.scan);
  const projectsDir = scanSpec.dir
    ? path.join(srcPath, scanSpec.dir)
    : path.join(srcPath, '01_projects');
  if (!fs.existsSync(projectsDir)) return [];

  const wantPublishLine = String(opts.line || '').trim().toLowerCase();
  if (wantPublishLine && !VALID_LINES.has(wantPublishLine)) {
    throw new Error(`--line 只接受 image / video / longform（收到 "${opts.line}"）`);
  }

  const wantDiscoveryLine = String(sourceCfg.discovery?.line || '').trim();
  const claimUnmarked = Boolean(sourceCfg.discovery?.default_line);
  const baseAccepted = new Set(readyStatusesForLine(sourceCfg, wantPublishLine));
  const hasLongformSlots = (sourceCfg.platforms || []).some((p) => isLongformEntry(p));
  const longformExtraStatuses =
    !wantPublishLine && opts.includeAllLines && hasLongformSlots
      ? readyStatusesForLine(sourceCfg, 'longform').filter((s) => !baseAccepted.has(s))
      : [];

  const adapter = resolveAdapterName(sourceCfg, { line: wantPublishLine });
  const out = [];

  for (const name of fs.readdirSync(projectsDir)) {
    if (name.startsWith('_') || name.startsWith('.')) continue;
    const dir = path.join(projectsDir, name);
    let st;
    try {
      st = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if (opts.projectId && name !== opts.projectId) continue;

    const meta = readMeta(dir, scanSpec.metaFile);
    if (!meta) continue;

    const projectLine = String(meta.__line || '').trim();
    if (wantDiscoveryLine) {
      const lineMatch = (projectLine && projectLine === wantDiscoveryLine) || (!projectLine && claimUnmarked);
      if (!lineMatch) continue;
    }

    const status = String(meta.status || '').trim();
    const date = normalizeDate(meta.__dateRaw || meta.date) || name.slice(0, 10);
    if (opts.date && date !== opts.date && !name.startsWith(opts.date)) continue;

    let onlyLine = '';
    const isBaseOk = baseAccepted.has(status);
    const isLongformOnlyOk = !isBaseOk && longformExtraStatuses.includes(status);
    if (!opts.includeNonReady && !isBaseOk && !isLongformOnlyOk) continue;
    if (isLongformOnlyOk) onlyLine = 'longform';

    out.push({
      id: name,
      dir,
      sourceId: sourceCfg.id,
      adapter,
      status,
      projectLine,
      onlyLine,
      date,
      title: String(meta.title || '').trim(),
      hasVideoLine: projectDeclaresVideoLine(meta),
      meta,
      mtime: st.mtimeMs,
    });
  }

  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 从候选期次提取**规范化投递计划**（纯只读，不写文件、不调外部进程）。
 *
 * @param {object} sourceCfg
 * @param {object} candidate  discoverCandidates() 项或 { id, dir, date?, meta? }
 * @param {object} [opts]
 * @param {string} [opts.line]         'image' | 'video' | 'longform' | ''
 * @param {string} [opts.scheduleAt]   显式 --schedule-at 覆盖
 * @param {string} [opts.targetDate]   覆盖 planned scheduled 日期
 * @param {Array}  [opts.entries]      可选：上层已解析的 resolveSpecs() 条目
 * @param {string} [opts.manifestPath] 可选：manifest.json 绝对路径
 * @param {string} [opts.specSource]   可选：'manifest' | 'sources'
 */
export function extractCanonicalPlan(sourceCfg, candidate, opts = {}) {
  if (!sourceCfg) throw new Error('extractCanonicalPlan 缺少 sourceCfg');
  if (!candidate || !candidate.dir) throw new Error('extractCanonicalPlan 缺少 candidate.dir');

  const projectDir = path.resolve(candidate.dir);
  const deliveryId = candidate.id || path.basename(projectDir);
  const meta = candidate.meta || readMeta(projectDir, resolveScan(sourceCfg.discovery?.scan).metaFile) || {};
  const wantLine = String(opts.line || candidate.onlyLine || '').trim().toLowerCase();
  if (wantLine && !VALID_LINES.has(wantLine)) {
    throw new Error(`--line 只接受 image / video / longform（收到 "${opts.line}"）`);
  }

  const adapter = resolveAdapterName(sourceCfg, { line: wantLine });
  const notes = [];
  const targetDate =
    String(opts.targetDate || candidate.date || normalizeDate(meta.__dateRaw || meta.date) || deliveryId.slice(0, 10));

  // ── 1. 加载 manifest（若声明或存在） ──────────────────────────────────
  const srcPath = String(sourceCfg.path || path.resolve(projectDir, '..', '..')).replace(/\/+$/, '');
  const manifestRel = String(sourceCfg.discovery?.manifest || '01_projects/<期>/manifest.json').replace(
    '<期>',
    deliveryId
  );
  const manifestPath =
    opts.manifestPath ||
    (path.isAbsolute(manifestRel)
      ? manifestRel
      : fs.existsSync(path.join(projectDir, 'manifest.json'))
        ? path.join(projectDir, 'manifest.json')
        : path.join(srcPath, manifestRel));
  const manifestExists = Boolean(manifestPath && fs.existsSync(manifestPath));
  let manifest = null;
  if (manifestExists) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
      throw new Error(`manifest.json 解析失败（${manifestPath}）：${e.message}`);
    }
  } else if (adapter === 'manifest') {
    throw new Error(`缺 manifest.json（${manifestPath}）—— 上游物料不全`);
  }

  // ── 2. 过滤平台槽位（forms.video 闸门 + 解耦后的 --line 过滤）────────
  let entries = opts.entries;
  let specSource = opts.specSource || '';
  if (!entries) {
    let filteredPlatforms = [...(sourceCfg.platforms || [])];
    const declaredPlatforms = Array.isArray(meta.platforms)
      ? meta.platforms
      : typeof meta.platforms === 'string'
        ? meta.platforms.split(/[,，;；、\s]+/).filter(Boolean)
        : [];
    if (declaredPlatforms.length) {
      filteredPlatforms = filteredPlatforms.filter((p) => projectAllowsEntry(p, declaredPlatforms));
    }
    if (!projectDeclaresVideoLine(meta)) {
      filteredPlatforms = filteredPlatforms.filter((p) => lineOf(p) !== 'video');
    }
    if (wantLine) {
      filteredPlatforms = filteredPlatforms.filter((p) => {
        if (wantLine === 'longform') return lineOf(p) === 'longform' || isLongformEntry(p);
        return lineOf(p) === wantLine && !isLongformEntry(p);
      });
      if (!filteredPlatforms.length) {
        throw new Error(`源「${sourceCfg.id}」在 --line ${wantLine} 下没有可用平台槽位`);
      }
    }
    const resolved = resolveSpecs({
      source: { ...sourceCfg, platforms: filteredPlatforms },
      manifest: manifest || {},
      manifestAvailable: manifestExists && adapter === 'manifest' ? true : manifestExists && !hasMaterialPlan(sourceCfg),
    });
    entries = resolved.entries;
    specSource = resolved.specSource;
    for (const s of resolved.skipped) {
      notes.push(`⚠ manifest 里没有 ${s.key} 的正文规格 → 该平台跳过（不猜规格）`);
    }
  } else if (wantLine) {
    entries = entries.filter((e) =>
      wantLine === 'longform' ? lineOf(e) === 'longform' || isLongformEntry(e) : lineOf(e) === wantLine
    );
  }

  const allSourcePlatforms = sourceCfg.platforms || [];
  const topTitle = resolveTopTitle(projectDir, entries, manifest);
  if (!topTitle) notes.push('⚠ 解析不到顶层标题（platform-copies.json / meta.yaml 无 title 字段）');
  const titlesMap = resolveTitles(projectDir);
  const publishTitles = resolvePublishTitles(projectDir);

  // ── 3. 解析共享图文图集（image 线）─────────────────────────────────────
  const sharedImages = [];
  let sharedMediaSrcRel = '';
  const imageEntries = entries.filter((e) => lineOf(e) === 'image' && !isLongformEntry(e));

  if (adapter === 'manifest' && imageEntries.length) {
    const imgDir = String(manifest?.images?.dir || '');
    let order = Array.isArray(manifest?.images?.order) ? manifest.images.order : [];
    if (!order.length) {
      const scanDir = imgDir ? path.join(projectDir, imgDir) : projectDir;
      order = listImages(scanDir).map((f) => (imgDir ? path.join(imgDir, f) : f));
    }
    if (!order.length) throw new Error(`manifest 图集顺序为空：${projectDir}`);
    order.forEach((rel, i) => {
      const abs = resolveManifestAssetFile(projectDir, rel, imgDir);
      if (!abs) throw new Error(`图集源文件不存在：${rel}（项目：${projectDir}）`);
      const ext = path.extname(abs) || '.png';
      sharedImages.push({
        index: i + 1,
        srcAbs: abs,
        dstRel: `media/img-${String(i + 1).padStart(2, '0')}${ext}`,
      });
    });
  } else {
    const srcMediaRels = [...new Set(imageEntries.map((e) => e.src?.media).filter(Boolean))];
    if (srcMediaRels.length) {
      if (srcMediaRels.length > 1) {
        notes.push(`⚠ 图文线各平台的图集目录不一致（${srcMediaRels.join('、')}）→ 统一用 ${srcMediaRels[0]}`);
      }
      sharedMediaSrcRel = srcMediaRels[0];
      const srcDir = path.join(projectDir, sharedMediaSrcRel);
      const files = listImages(srcDir);
      if (!files.length) throw new Error(`图集目录里没有图：${srcDir}`);
      files.forEach((f, i) => {
        const ext = path.extname(f) || '.png';
        sharedImages.push({
          index: i + 1,
          srcAbs: path.join(srcDir, f),
          dstRel: `media/img-${String(i + 1).padStart(2, '0')}${ext}`,
        });
      });
    }
  }

  // ── 4. 提取规范化槽位计划 ──────────────────────────────────────────────
  const schedOverride = String(opts.scheduleAt || '').trim();
  const slots = [];
  const DIGEST_MAX = 120;

  for (const e of entries) {
    const src = e.src || {};
    const key = e.key;
    const isLongform = lineOf(e) === 'longform' || isLongformEntry(e);
    const line = isLongform ? 'longform' : lineOf(e);
    const contentType = line === 'video' ? 'video' : isLongform ? 'longform' : 'image-text';
    const slot = e.slot || slotKeyOf(src, allSourcePlatforms);
    const auto = src.mode === 'auto';
    const label = labelOf(src, PLATFORMS);

    const slotPlan = {
      key,
      slot,
      label,
      line,
      contentType,
      automation: auto ? 'auto' : 'manual',
      status: auto ? 'pending' : 'manual-handoff',
      chars: e.chars || {},
      limits: e.limits || [],
      title: '',
      publish_title: '',
      bodyRel: '',
      srcBodyRel: e.body || '',
      srcBodyAbs: e.body ? path.join(projectDir, e.body) : '',
      bodyConvert: src.body_convert || '',
      accent: src.accent || '',
      mediaRel: line === 'image' && sharedImages.length ? 'media' : '',
      videoSrcAbs: '',
      videoRel: '',
      coverSrcAbs: '',
      coverRel: '',
      coversSrcAbs: [],
      coversRel: [],
      tagsSrcAbs: '',
      tagsRel: '',
      titleFileSrcAbs: '',
      titleFileRel: '',
      cardsSrc: src.cards || '',
      cardsManifestSrc: src.cardsManifest || '',
      captionsSrc: [],
      note: src.note || '',
      exclusive: key === 'douyin' && line === 'image',
      businessFields: {},
    };

    if (key === 'xiaohongshu' && !slotPlan.note) {
      slotPlan.note = '🚫 不做自动化（AGENTS.md §3.1）。物料已备好，人工在 App/网页发布。链接不核验。';
    }

    for (const f of ['album', 'music', 'category', 'sub', 'field', 'category_hint', 'schedule_at', 'auto_publish']) {
      if (src[f] !== undefined) slotPlan.businessFields[f] = src[f];
    }

    // 抖音栏目一致性检查（manifest.show vs sources.yaml album）
    if (key === 'douyin' && line === 'image') {
      const declared = String(src.album || '').trim();
      const fromShow = String(manifest?.show || '').trim();
      if (declared && fromShow && declared !== fromShow) {
        throw new Error(
          `[栏目不一致] sources.yaml 声明本线「${key}」合集是「${declared}」，` +
            `上游 manifest.show 是「${fromShow}」—— 两条发布线的栏目混了，先查清楚再发`
        );
      }
      if (declared || fromShow) slotPlan.businessFields.album = declared || fromShow;
    }

    // digest_from / source_url_from
    if (src.digest_from) {
      const d = plainText(resolveUpstreamField(projectDir, src.digest_from));
      if (d) {
        slotPlan.digest = d.slice(0, DIGEST_MAX);
        if (d.length > DIGEST_MAX) {
          notes.push(`⚠ 平台「${key}」的摘要超 ${DIGEST_MAX} 字（${d.length}）→ 已截断到 ${DIGEST_MAX} 字`);
        }
      } else {
        notes.push(`⚠ 平台「${key}」的摘要读不到（digest_from=${src.digest_from}）→ 公众号文章设置里的摘要需人工补`);
      }
    }
    if (src.source_url_from) {
      const u = resolveUpstreamField(projectDir, src.source_url_from).trim();
      if (u) slotPlan.source_url = u;
      else {
        notes.push(`⚠ 平台「${key}」的原文链接读不到（source_url_from=${src.source_url_from}）→ 公众号「创作来源」需人工补`);
      }
    }

    // 正文目标相对路径
    if (isLongform && slotPlan.bodyConvert) {
      slotPlan.bodyRel = `body/${slot}.html`;
    } else if (e.body) {
      const ext = isLongform ? path.extname(e.body) || '.html' : '.md';
      slotPlan.bodyRel = `body/${slot}${ext}`;
    } else if (line === 'video') {
      notes.push(`⚠ 平台「${key}」的视频线没有写 body 路径`);
    }

    // 物料路径解析（视频 / 长文 / 卡片）
    if (line === 'video') {
      const videoAbs = pickVideo(projectDir, src.video);
      if (!videoAbs) throw new Error(`找不到视频文件：${path.join(projectDir, src.video || '')}`);
      slotPlan.videoSrcAbs = videoAbs;
      slotPlan.videoRel = `video/${path.basename(videoAbs)}`;
      for (const c of src.covers || []) {
        const cAbs = path.join(projectDir, c);
        slotPlan.coversSrcAbs.push(cAbs);
        slotPlan.coversRel.push(`covers/${path.basename(c)}`);
      }
      if (src.tags) {
        slotPlan.tagsSrcAbs = path.join(projectDir, src.tags);
        slotPlan.tagsRel = `tags/${path.basename(src.tags)}`;
      }
      if (src.titleFile) {
        slotPlan.titleFileSrcAbs = path.join(projectDir, src.titleFile);
        slotPlan.titleFileRel = `title/${path.basename(src.titleFile)}`;
      }
    } else if (isLongform) {
      // 部分物料也能发（2026-12-09）：源条目可声明 body_fallback（相对项目目录）——
      // 分稿（如 manuscript/final-公众号.md）缺失时用母本顶上，增量由人工在后台补。
      if (src.body_fallback) slotPlan.bodyFallbackAbs = path.join(projectDir, src.body_fallback);
      if (src.cover) {
        slotPlan.coverSrcAbs = path.join(projectDir, src.cover);
        slotPlan.coverRel = `covers/${slot}-${path.basename(src.cover)}`;
      } else {
        notes.push(`⚠ 平台「${key}」没有写 cover（长文线封面）`);
      }
      if (src.titleFile) {
        slotPlan.titleFileSrcAbs = path.join(projectDir, src.titleFile);
        slotPlan.titleFileRel = `title/${path.basename(src.titleFile)}`;
      }
      if (src.cards || src.cardsManifest) {
        let man = null;
        if (src.cardsManifest) {
          const mAbs = path.join(projectDir, src.cardsManifest);
          if (fs.existsSync(mAbs)) {
            try {
              man = JSON.parse(fs.readFileSync(mAbs, 'utf8'));
            } catch {
              /* 语法错误留给 materializeCards 抛 */
            }
          }
        }
        slotPlan.captionsSrc = resolveDynamicCaptions({ projectDir, src, man });
      }
    }

    // ── 标题解析 ──
    const publishTitle = publishTitles[label] || publishTitles.__default || '';
    if (publishTitle) slotPlan.publish_title = publishTitle;

    let title = '';
    let rawTitle = '';
    if (key === 'weibo' && line === 'image') {
      // 微博图文无独立标题框，标题已并入正文首行；绝不注入 title 字段
      title = '';
    } else if (adapter === 'manifest') {
      const rawT =
        String(e.title || '').trim() ||
        titleFromManuscript(slotPlan.srcBodyAbs) ||
        '';
      rawTitle = rawT;
      if (key === 'douyin' || key === 'zhihu' || key === 'wechat') {
        title = applyTitlePolicy(rawT, { sourceCfg, srcPlatform: src, key, adapter, notes });
      }
    } else if (isLongform) {
      if (slotPlan.titleFileSrcAbs && fs.existsSync(slotPlan.titleFileSrcAbs)) {
        try {
          title = fs.readFileSync(slotPlan.titleFileSrcAbs, 'utf8').trim();
        } catch {
          /* 回落 */
        }
      }
      if (!title) {
        title =
          String(titlesMap[slot] || '').trim() ||
          String(titlesMap[SLOT_TITLE_FALLBACK[slot]] || '').trim() ||
          topTitle;
      }
      if (publishTitle) title = publishTitle;
      rawTitle = title;
      title = applyTitlePolicy(title, { sourceCfg, srcPlatform: src, key, adapter, notes });
    } else {
      if (slotPlan.titleFileSrcAbs && fs.existsSync(slotPlan.titleFileSrcAbs)) {
        title = fs.readFileSync(slotPlan.titleFileSrcAbs, 'utf8').trim();
      } else {
        title =
          String(titlesMap[slot] || '').trim() ||
          String(titlesMap[SLOT_TITLE_FALLBACK[slot]] || '').trim() ||
          topTitle;
      }
      rawTitle = title;
      title = applyTitlePolicy(title, { sourceCfg, srcPlatform: src, key, adapter, notes });
    }
    slotPlan.rawTitle = rawTitle;
    slotPlan.title = title;

    slots.push(slotPlan);
  }

  // ── 5. 统一处理 --schedule-at（覆盖全源）───────────────────────────────
  if (schedOverride) {
    let applied = false;
    for (const s of slots) {
      if (s.businessFields.schedule_at !== undefined) {
        s.businessFields.schedule_at = schedOverride;
        applied = true;
      }
    }
    if (!applied) {
      for (const s of slots) {
        if (s.key === 'douyin') s.businessFields.schedule_at = schedOverride;
      }
    }
  }

  return {
    schema: 1,
    adapter,
    source: sourceCfg,
    sourceId: sourceCfg.id,
    deliveryId,
    projectDir,
    targetDate,
    manifestPath: manifestExists ? manifestPath : '',
    manifest,
    specSource,
    topTitle,
    imagePipeline: sourceCfg.image_pipeline || null,
    sharedImages,
    slots,
    notes,
  };
}
