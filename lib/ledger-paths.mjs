// lib/ledger-paths.mjs — **按发布源定位台账 / 留痕 / 视图**（2026-10-27 起）
//
// ── 为什么要拆 ───────────────────────────────────────────────────────────
//   operation 下面挂着**多条并行发布线**（news 每日新闻 / aesthetic 审美积累 /
//   以后的更多），它们**共用同一批平台账号**（同一个抖音号、同一个公众号）。
//   之前所有线共用**一本全局台账**（ledger/publish.yaml）+ **一个 link-hub**
//   + 一份全局平台配置 → 线一多就必然串：
//     · 一条线回填的链接会被另一条线看到
//     · 平台的栏目（合集）状态会跨线残留
//     · 台账/回填页面把两条线混在一列里，人分不清
//
//   → 改成：**每个发布源 = 一个独立发布项目**，目录一律按 source id 派生：
//
//       ledger/publish/<source>/publish.yaml   ← 该源的台账（唯一事实源）
//       ledger/publish/<source>/links/*.json    ← 该源的 link-hub 留痕
//       ledger/publish/_legacy/publish.yaml     ← 迁移前的总账（只读归档）
//
//   **新增一条发布线 = sources.yaml 加一条 + 建目录 + 起它自己的 link-hub，
//   零代码改动。**
//
// ── 迁移期兼容 ───────────────────────────────────────────────────────────
//   迁移后旧的全局总账留在 `ledger/publish/_legacy/publish.yaml`（只读）。
//   只读的消费者（总览、查重、列空间）可以「合并读全部账」；
//   写的地方（setEntry）**必须带 source**，否则报错 —— 写错账比读不到更糟。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { defaultUserDataDir } from './config.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_DIR = path.resolve(LIB_DIR, '..');

/** 各源发布项目台账的根目录 */
export const LEDGER_ROOT = path.join(defaultUserDataDir(), 'ledger', 'publish');
/** 迁移前的全局总账（迁移后移到 _legacy/ 下，只读） */
export const LEGACY_LEDGER_DIR = path.join(LEDGER_ROOT, '_legacy');
export const LEGACY_LEDGER_FILE = path.join(LEGACY_LEDGER_DIR, 'publish.yaml');
/** 迁移前它所在的位置（还在就说明还没迁移） */
export const OLD_GLOBAL_LEDGER_FILE = path.join(defaultUserDataDir(), 'ledger', 'publish.yaml');
export const SOURCES_PATH = path.join(defaultUserDataDir(), 'ledger', 'sources.yaml');

// ── 源登记 ────────────────────────────────────────────────────────────────

/** 读 sources.yaml（只读；读不到就当没有 —— 不猜） */
export function readSources(sourcesPath = SOURCES_PATH) {
  try {
    if (!fs.existsSync(sourcesPath)) return { sources: [] };
    return YAML.parse(fs.readFileSync(sourcesPath, 'utf8')) || { sources: [] };
  } catch (_) {
    return { sources: [] };
  }
}

/** 全部源 id（排除 excluded —— 那些不由本项目运营） */
export function sourceIds(sourcesPath = SOURCES_PATH) {
  return (readSources(sourcesPath).sources || [])
    .filter((s) => s && s.id && s.status !== 'excluded')
    .map((s) => s.id);
}

// ── 路径 ──────────────────────────────────────────────────────────────────

/** 某个源的发布项目目录 */
export function sourceDir(sourceId, root = LEDGER_ROOT) {
  const id = String(sourceId || '').trim();
  if (!id) return '';
  if (!/^[\w.-]+$/.test(id)) throw new Error(`源 id 非法（含路径分隔符等）：${id}`);
  return path.join(root, id);
}

/** 某个源的台账文件 */
export function ledgerPathFor(sourceId, root = LEDGER_ROOT) {
  const dir = sourceDir(sourceId, root);
  return dir ? path.join(dir, 'publish.yaml') : '';
}

/** 某个源的 link-hub 留痕目录 */
export function linksDirFor(sourceId, root = LEDGER_ROOT) {
  const dir = sourceDir(sourceId, root);
  return dir ? path.join(dir, 'links') : '';
}

/** 某个源的目录（不存在就建） */
export function ensureSourceDir(sourceId, root = LEDGER_ROOT) {
  const dir = sourceDir(sourceId, root);
  if (!dir) return '';
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 台账文件不存在时，建一个带标准表头的空台账 */
export function ensureLedgerFile(sourceId, root = LEDGER_ROOT) {
  const file = ledgerPathFor(sourceId, root);
  if (!file || fs.existsSync(file)) return file;
  const header = [
    `# 发布台账（${sourceId} 线）—— 本线的唯一事实源`,
    '# deliveries[] 里每条 = 一次投递；platforms[] 里每条 = 一个槽位。',
    '# 槽位 key：图文线 = 平台 key，视频线 = 平台 key + "-video"。',
    '# 由 scripts/ledger-set.mjs 写入（外科式改写），**勿手工整文件重写**。',
    'schema: 1',
    'updated: ""',
    'deliveries:',
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, header, 'utf8');
  return file;
}

// ── 读 ────────────────────────────────────────────────────────────────────

/** 读一个台账文件（不存在 → 空账） */
export function readLedgerFile(file) {
  if (!file || !fs.existsSync(file)) return { schema: 1, updated: '', deliveries: [] };
  let doc = {};
  try {
    doc = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (e) {
    throw new Error(`台账解析失败（${file}）：${e.message}`);
  }
  if (!Array.isArray(doc.deliveries)) doc.deliveries = [];
  return doc;
}

/**
 * 所有已存在的台账文件。
 *
 * ⚠️ **只读各源账，不读归档**（`_legacy/`）——
 *    归档是迁移前的总账快照，内容与各源账**逐条重复**；
 *    合并读时把它也算进去 → 每条投递单在总览里出现两遍，且归档那份是旧值
 *    （改了活账，总览不更新）。要读归档请显式传 includeLegacy。
 *
 * ⚠️ **未迁移时**（各源账还不存在）→ 退回读旧总账 `ledger/publish.yaml`
 *    —— 这样迁移窗口里读侧仍然工作。
 */
export function allLedgerFiles(root = LEDGER_ROOT, { includeLegacy = false } = {}) {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name !== '_legacy')
      .map((d) => d.name);
  } catch (_) {
    names = [];
  }
  for (const id of names) {
    const f = path.join(root, id, 'publish.yaml');
    if (fs.existsSync(f)) out.push({ source: id, file: f });
  }
  if (out.length) {
    if (includeLegacy) {
      if (fs.existsSync(LEGACY_LEDGER_FILE)) out.push({ source: '_legacy', file: LEGACY_LEDGER_FILE });
    }
    return out;
  }
  // 未迁移 → 旧总账
  if (fs.existsSync(OLD_GLOBAL_LEDGER_FILE)) {
    out.push({ source: '_legacy', file: OLD_GLOBAL_LEDGER_FILE });
  }
  if (includeLegacy && fs.existsSync(LEGACY_LEDGER_FILE)) {
    out.push({ source: '_legacy', file: LEGACY_LEDGER_FILE });
  }
  return out;
}

/**
 * 某个投递单属于哪条线（扫所有账）。
 * 用它的地方：只给投递单 id、不给 source 的工具（回填、收尾、查重）。
 * @returns {string} source id；找不到返回 ''（调用方自己决定要不要报错）
 */
export function findDeliverySource(deliveryId, root = LEDGER_ROOT) {
  const id = String(deliveryId || '').trim();
  if (!id) return '';
  for (const { source, file } of allLedgerFiles(root)) {
    const doc = readLedgerFile(file);
    if ((doc.deliveries || []).some((d) => d.delivery === id)) {
      // 迁移前的总账里 source_id 可能缺失 → 回退到投递单自己的字段
      const d = doc.deliveries.find((x) => x.delivery === id);
      return d.source_id || d.source || source || '';
    }
  }
  return '';
}

// ── 栏目身份（每条线在平台上的「合集」）─────────────────────────────────

/** 某条线的栏目身份：{ 平台key: 合集名 } */
export function collectionsOfSource(sourceId, sourcesPath = SOURCES_PATH) {
  const s = (readSources(sourcesPath).sources || []).find((x) => x && x.id === sourceId);
  return { ...(s?.collections || {}) };
}

/**
 * **别的发布线**的合集名（跨线点名用）。
 * 表单上读到别人的合集 → 立刻说是哪条线的，并拒绝交割。
 */
export function foreignAlbumsOf(sourceId, sourcesPath = SOURCES_PATH) {
  const out = new Set();
  for (const s of readSources(sourcesPath).sources || []) {
    if (!s || s.id === sourceId) continue;
    for (const v of Object.values(s.collections || {})) {
      for (const one of String(v || '').split(/[,;、]/)) {
        if (one.trim()) out.add(one.trim());
      }
    }
  }
  return [...out];
}

/** 某条线在某平台的合集名该是什么（找不到 → ''，绝不猜） */
export function expectedAlbum(sourceId, platformKey, { line = 'image' } = {}, sourcesPath = SOURCES_PATH) {
  const s = (readSources(sourcesPath).sources || []).find((x) => x && x.id === sourceId);
  if (!s) return '';
  const entries = (s.platforms || []).filter((p) => p.key === platformKey);
  const hit = entries.find((p) => (p.line || 'image') === line) || entries[0];
  if (hit && hit.album) return String(hit.album).trim();
  const c = (s.collections || {})[platformKey];
  return c ? String(c).trim() : '';
}
