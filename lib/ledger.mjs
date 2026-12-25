// lib/ledger.mjs — 发布台账读写 + **防重复发布闸门**
//
// 为什么需要它：
//   重复发布不只是「多发一遍」的问题。公众号走 `material/add_material` 传的是
//   **永久素材**，重复上传会**占素材库配额**且清理要手动去后台删；
//   微博/抖音重复填单则会把真实发布页搞脏。所以**在上传之前**就要挡住。
//
// 防的是两种重复：
//   1) **同一条内容、同一个平台**发过 —— 靠内容指纹（fingerprint）识别
//   2) **同一个投递单的同一个平台**已经填过 —— 靠 (delivery, platform) 识别
//
// 指纹算法（确定性，改了会让历史记录失效，慎改）：
//   sha256(`${source}|${content_key}|${platform}`) 取前 12 位十六进制
//   source      = sources.yaml 里的源 id（如 'aesthetic'）
//   content_key = 上游内容的唯一标识（如项目目录名 '2026-10-20_bento-grids'）
//   platform    = 平台 key（如 'weibo'）
//
// ⚠️ 这个文件同时被**普通 node**（wechat.mjs）和 **ego lite 运行时**（weibo.mjs）import。
//    两条路都验证过 `import YAML from 'yaml'` 能正常解析（node_modules 按模块自身路径向上查找）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import {
  ledgerPathFor,
  linksDirFor,
  ensureLedgerFile,
  readLedgerFile,
  allLedgerFiles,
  findDeliverySource,
} from './ledger-paths.mjs';
import { batchUpdateLedger } from '../core/lib/ledger-core.mjs';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKSPACE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * ⚠️ 2026-10-27 起**台账按发布源分文件**（每条线一本账）：
 *     ledger/publish/<source>/publish.yaml
 *   旧的全局总账（ledger/publish.yaml）迁移后转只读归档。
 *   → 路径一律用 ledgerPathFor(source) 拿，别再直接用这个常量。
 */
export const LEDGER_PATH = path.join(WORKSPACE_DIR, 'ledger', 'publish.yaml');
export const SOURCES_PATH = path.join(WORKSPACE_DIR, 'ledger', 'sources.yaml');

// ── 读 ──────────────────────────────────────────────────────────────────

/**
 * 读台账。
 * @param {string} [sourceId] 给了源 → 读**那一条线**的账；
 *   不给 → 合并读所有账（**只读**用途：总览 / 查重 / 列空间）。
 *   写操作必须带 sourceId —— 写错账比读不到更糟。
 */
export function loadLedger(sourceId) {
  const id = String(sourceId || '').trim();
  if (id) return readLedgerFile(ledgerPathFor(id));
  const merged = { schema: 1, updated: '', deliveries: [] };
  for (const { file } of allLedgerFiles()) {
    const doc = readLedgerFile(file);
    merged.deliveries.push(...(doc.deliveries || []));
    if (!merged.updated || String(doc.updated || '') > String(merged.updated)) {
      merged.updated = doc.updated || merged.updated;
    }
  }
  return merged;
}

export function loadSources() {
  if (!fs.existsSync(SOURCES_PATH)) return { sources: [] };
  return YAML.parse(fs.readFileSync(SOURCES_PATH, 'utf8')) || { sources: [] };
}

// ── 指纹 ────────────────────────────────────────────────────────────────

export function fingerprint({ source, contentKey, platform }) {
  const raw = `${source}|${contentKey}|${platform}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

// ── 查 ──────────────────────────────────────────────────────────────────

/** 台账里所有平台条目（展平），带上 delivery 级字段 */
export function allEntries(ledger = loadLedger()) {
  const out = [];
  for (const d of ledger.deliveries || []) {
    for (const p of d.platforms || []) {
      out.push({
        delivery: d.delivery || '',
        deliveryTitle: d.title || '',
        source: d.source_id || p.source || '',
        contentKey: d.content_key || p.content_key || '',
        platformKey: p.key || '',
        platformLabel: p.label || p.key || '',
        status: p.status || 'pending',
        url: p.url || '',
        published_at: p.published_at || '',
        note: p.note || '',
        space: p.space || '',
        space_id: p.space_id || '',
        fingerprint:
          p.fingerprint ||
          (d.source_id || p.source
            ? fingerprint({
                source: d.source_id || p.source,
                contentKey: d.content_key || p.content_key || '',
                platform: p.key || '',
              })
            : ''),
      });
    }
  }
  return out;
}

/** 按指纹找（识别「换了名字的同一条内容」） */
export function findByFingerprint(fp, sourceId) {
  if (!fp) return [];
  return allEntries(loadLedger(sourceId)).filter((e) => e.fingerprint === fp);
}

/**
 * 按 (delivery, platform) 找。
 * @param {string} [sourceId] 给了源 → 只查那条线的账；不给 → 先反查投递单属于哪条线，再查那条线。
 */
export function findEntry(delivery, platform, sourceId) {
  const src = String(sourceId || '').trim() || findDeliverySource(delivery);
  return allEntries(loadLedger(src)).filter(
    (e) => e.delivery === delivery && e.platformKey === platform
  );
}

// ── 闸门 ────────────────────────────────────────────────────────────────

/**
 * 读「允许重复」标志。
 * ⚠️ **两种写法都认**：`allowRepeat`（ego 的 JSON 注参、AGENTS.md 里的写法）
 *    和 `allow-repeat`（命令行连字符惯例，wechat.mjs 是普通 node 跑的，
 *    只能走命令行）。
 *    2026-10-20 实测踩过：只认驼峰时，`--allow-repeat` 被当成没传 →
 *    防重复闸门照拦不误放（倒是不危险），但用户会以为「明明传了怎么还被拦」。
 *    真正危险的是反过来：认了没传的当传了。所以两种都显式认。
 */
export function allowRepeatFlag(args = {}) {
  return Boolean(args.allowRepeat || args['allow-repeat']);
}

// 这些状态说明「已经动过手了」，再来一次就是重复
export const ALREADY_TOUCHED = new Set([
  'filled',
  'published',
  'scheduled',
  'sent_unconfirmed',
]);

/**
 * 防重复闸门。**在上传任何东西之前必须调**。
 *
 * @param {object} p
 * @param {string} p.source       源 id
 * @param {string} p.contentKey  上游内容标识
 * @param {string} p.platform    平台 key
 * @param {string} [p.delivery]  投递单 id（能查到就一并查）
 * @param {boolean} [p.allowRepeat] 明确允许重复（用户拍板时才传 true）
 * @param {string} [p.stage]     'ingest' | 'fill'，只影响报错措辞
 * @returns {object|null} 命中的重复记录（没有则 null）
 */
export function assertNotRepeated({
  source,
  contentKey,
  platform,
  delivery,
  allowRepeat = false,
  stage = 'fill',
}) {
  const fp = fingerprint({ source, contentKey, platform });
  // 台账按源分家 → 只查**本线**那本账（跨线不会有重复内容，指纹里本来就带 source）
  const ledger = loadLedger(source);

  // 1) 指纹命中 —— 同一条内容同一个平台，不管投递单叫什么
  let hits = allEntries(ledger).filter((e) => e.fingerprint === fp);

  // 2) (delivery, platform) 命中 —— 同一个投递单的同一个平台
  if (delivery) {
    const byDelivery = allEntries(ledger).filter(
      (e) => e.delivery === delivery && e.platformKey === platform
    );
    for (const h of byDelivery) {
      if (!hits.some((x) => x.delivery === h.delivery && x.platformKey === h.platformKey)) {
        hits.push(h);
      }
    }
  }

  if (!hits.length) return null;

  // 只挑「真动过手」的记录来挡
  const blockers = hits.filter((h) => ALREADY_TOUCHED.has(h.status));
  if (!blockers.length) {
    // 只有 pending / failed / skipped —— 可以继续
    const failed = hits.filter((h) => h.status === 'failed');
    if (failed.length) {
      console.log(
        `⚠ [ledger] 这条曾失败过（${failed.map((f) => f.note || '无原因').join('；')}），允许重试。` +
          `注意：失败前可能已上传了部分素材，占用素材库配额。`
      );
    }
    return null;
  }

  if (allowRepeat) {
    console.log(
      `⚠ [ledger] 已跳过防重复检查（allowRepeat=true）。命中记录：` +
        blockers.map((b) => `${b.delivery}/${b.platformLabel}(${b.status})`).join('、')
    );
    return blockers[0];
  }

  const b = blockers[0];
  const what =
    stage === 'ingest'
      ? '重复摄取这条内容会导致重复上传、浪费素材库配额'
      : '重复填单/上传会导致素材库配额被占用、真实发布页被搞脏';
  throw new Error(
    `🚫 [防重复] ${what}。\n` +
      `  内容指纹 : ${fp}  （source=${source} | content_key=${contentKey} | platform=${platform}）\n` +
      `  命中记录 : ${blockers
        .map((x) => `${x.delivery} / ${x.platformLabel} / status=${x.status}`)
        .join('；')}\n` +
      (b.url ? `  已发布链接: ${b.url}\n` : '') +
      `  确实要重发，请显式传 allowRepeat=true（并说明理由），否则跳过这条。`
  );
}

/**
 * 这个 (delivery, platform) 有没有**待人点击的交割稿**？
 *
 * 用途：区分「页面上残留的文字」是哪种情况 ——
 *   · 台账 status = filled/published → **人正要点的交割稿**，绝不能碰 → 硬拦
 *   · 台账 status = pending/failed   → **上次失败留下的残留**，重新加载即可 → 警告后放行
 *
 * 为什么要这样：**台账才是「已交割」的事实源**，DOM 只是二手信号。
 * 只看 DOM 会把「上一轮脚本崩了留下的脏表单」也当成交割稿，白白卡住流程。
 */
export function handoffPending(delivery, platform, sourceId) {
  if (!delivery) return null;
  const hit = findEntry(delivery, platform, sourceId).find((e) =>
    ALREADY_TOUCHED.has(e.status)
  );
  return hit || null;
}

/** 便捷：把台账条目渲染成一行状态文本（给日志用） */
export function describeEntry(e) {
  return `${e.delivery}/${e.platformLabel}[${e.status}]${e.url ? ' ' + e.url : ''}`;
}

/** 投递单 id（operation 的「项目」= 投递单 id，台账是一本全局账） */
export function projectName(project) {
  return String(project || '').trim();
}

/**
 * 投递单目录。operation 里内容收进 `deliveries/<id>/`，
 * 不再有 `01_projects/<期>/`。找不到返回 ''（调用方自己兜底）。
 */
export function projectDir(project) {
  const p = projectName(project);
  if (!p) return '';
  const d = path.join(WORKSPACE_DIR, 'deliveries', p);
  return fs.existsSync(d) ? d : '';
}

/**
 * 投递单里 (平台, 业务线) → 台账槽位 key。
 * 槽位由投递单自己的平台条目决定（图文线 = 平台 key；视频线 = 平台 key + '-video'；
 * 只有视频线的平台如 B站/视频号 = 平台 key）。读 delivery.yaml 拿，避免两处各写一套规则。
 */
function slotOf(deliveryId, line, platform) {
  const dir = path.join(WORKSPACE_DIR, 'deliveries', deliveryId);
  const f = path.join(dir, 'delivery.yaml');
  if (fs.existsSync(f)) {
    try {
      const spec = YAML.parse(fs.readFileSync(f, 'utf8')) || {};
      const hit = (spec.platforms || []).find(
        (p) => p.key === platform && (p.line || 'image') === line
      );
      if (hit) return hit.slot || hit.key || '';
    } catch {
      /* 投递单读不出来就退回按约定拼 */
    }
  }
  return line === 'video' ? `${platform}-video` : platform;
}

/**
 * 写台账条目（**按发布源分账**）。
 *
 * ⚠️ 2026-10-27 起台账按源分文件：`ledger/publish/<sourceId>/publish.yaml`
 *    → **sourceId 必填**（写错账比读不到更糟）。
 *    ⚠️ 参数里的 `source` 是**来源标记**（publish / manual / reconcile），
 *       不是源 id —— 源 id 用 `sourceId`。
 *
 * @param {object} o
 * @param {string} o.project      投递单 id
 * @param {string} o.sourceId     源 id（哪条线的账）
 * @param {string} [o.line]       'image' | 'video'
 * @param {string} o.platform     平台 key（如 'douyin'）
 * @param {string} [o.status]     状态
 * @param {string} [o.url]        链接
 * @param {string} [o.published_at]
 * @param {string} [o.note]
 * @param {string} [o.source]     来源标记（publish / manual / reconcile）
 * @returns {{ok:boolean, reason?:string}}
 */
export function setEntry({
  project,
  sourceId,
  line = 'image',
  platform,
  status,
  url,
  published_at,
  note,
  source,
}) {
  const delivery = projectName(project);
  const key = String(platform || '').trim();
  const src = String(sourceId || '').trim();
  if (!src) {
    return {
      ok: false,
      reason:
        'setEntry 缺少 sourceId（这条内容属于哪条发布线）—— 台账按源分文件，写错账比读不到更糟',
    };
  }
  const file = ensureLedgerFile(src);
  let out = { ok: false, reason: `台账里没有投递单「${delivery}」` };
  batchUpdateLedger(
    src,
    (doc) => {
      const d = (doc.deliveries || []).find((x) => x.delivery === delivery);
      if (!d) {
        out = { ok: false, reason: `台账里没有投递单「${delivery}」` };
        return { skipWrite: true, ok: false };
      }
      const slot = slotOf(delivery, line, key);
      let p = (d.platforms || []).find((x) => x.key === slot);
      if (!p) p = (d.platforms || []).find((x) => x.key === key);
      if (!p) {
        out = { ok: false, reason: `投递单「${delivery}」里没有平台「${key}」这条` };
        return { skipWrite: true, ok: false };
      }
      if (status) p.status = status;
      if (url !== undefined) p.url = url;
      if (published_at) p.published_at = published_at;
      if (note) p.note = note;
      if (source) p.source = source;
      out = { ok: true };
      return out;
    },
    { ledgerFile: file }
  );
  return out;
}
