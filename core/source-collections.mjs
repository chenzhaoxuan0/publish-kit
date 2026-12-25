// source-collections.mjs — 各发布线的**栏目身份**（合集名）登记表
//
// ── 为什么需要这个文件（2026-10-27）─────────────────────────────────────
//   operation 下面挂着**多条发布线**（news 每日新闻 / aesthetic 审美积累 / 未来的更多）。
//   它们**共用同一批平台账号**（同一个抖音号、同一个公众号）—— 账号层面没法隔离。
//   在抖音/视频号这种**有「合集」字段**的平台上，「合集」就是一条线的**栏目身份**：
//     · news 的内容属于合集「每日新闻」
//     · aesthetic 的内容属于合集「审美积累」
//   两者一旦串了，内容就进了别人的栏目 —— 而平台**不会**报错，发布后才发现。
//
//   2026-10-27 实测事故：新闻线的抖音图文，脚本日志打「合集已选: 每日新闻 ✓」，
//   但表单上真正的选中值是**「审美积累」**（判定用了 `body.innerText.includes`
//   这个假阳性判据，从没读过控件真值）→ 内容差点进错栏目。
//
// ── 这个文件是「哪条线该出现在哪个栏目」的唯一事实源 ──────────────────────
//   事实源 = ledger/sources.yaml 的 sources[].collections
//     aesthetic: { douyin: 审美积累 }
//     news:      { douyin: 每日新闻, shipinhao: 每日新闻 }
//   · 各源自己的 platforms[].album / .music 逐期传进投递单（不写死在全局 config.yaml）
//   · foreignAlbumsOf() 把**别的线**的合集名交给平台脚本 → 读到别人的合集就立刻点名
//
// ⚠️ 纪律：这些值**不许**写进全局 config.yaml —— 那是所有线共用的兜底，
//    写进去就等于「所有线都往这个栏目发」（2026-10-27 之前配乐就是这么串的）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(HERE, '..');
export const SOURCES_PATH = path.join(WORKSPACE, 'ledger', 'sources.yaml');

/** 读 sources.yaml（只读；读不到就当没有 —— 不猜） */
export function readSources(sourcesPath = SOURCES_PATH) {
  try {
    return YAML.parse(fs.readFileSync(sourcesPath, 'utf8')) || {};
  } catch (_) {
    return {};
  }
}

/** 某条线的栏目身份：{ 平台key: 合集名 } */
export function collectionsOfSource(sourceId, sourcesPath = SOURCES_PATH) {
  const doc = readSources(sourcesPath);
  const s = (doc.sources || []).find((x) => x && x.id === sourceId);
  return { ...(s?.collections || {}) };
}

/**
 * **别的发布线**的合集名（用于跨线点名）。
 * @param {string} sourceId 本期所属的源
 * @returns {string[]}
 */
export function foreignAlbumsOf(sourceId, sourcesPath = SOURCES_PATH) {
  const doc = readSources(sourcesPath);
  const out = new Set();
  for (const s of doc.sources || []) {
    if (!s || s.id === sourceId) continue;
    for (const v of Object.values(s.collections || {})) {
      for (const one of String(v || '').split(/[,;、]/)) {
        if (one.trim()) out.add(one.trim());
      }
    }
  }
  return [...out];
}

/**
 * 本期的合集名该是什么 —— 按「平台 → 线」两级查源自己的声明。
 * 找不到 → ''（留空 = 跳过 + 告警，绝不猜）。
 */
export function expectedAlbum(sourceId, platformKey, { line = 'image' } = {}, sourcesPath = SOURCES_PATH) {
  const doc = readSources(sourcesPath);
  const s = (doc.sources || []).find((x) => x && x.id === sourceId);
  if (!s) return '';
  // ① 平台条目上显式写的 album（本线自己的声明）
  const entries = (s.platforms || []).filter((p) => p.key === platformKey);
  const hit = entries.find((p) => (p.line || 'image') === line) || entries[0];
  if (hit && hit.album) return String(hit.album).trim();
  // ② 栏目身份登记表
  const c = (s.collections || {})[platformKey];
  return c ? String(c).trim() : '';
}
