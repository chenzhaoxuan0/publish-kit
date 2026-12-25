// lib/dup-probe.mjs —— 闸门②「同内容已存在」的指纹生成
//
// ── 为什么要单开一个模块（2026-11-16 知乎·想法图文事故）──────────────────
//   闸门②的旧口径：拿「正文最长行的前 12 字」当指纹，页面上出现这 12 字 → 判「人已发布」。
//   2026-11-16 翻车实录：
//     ① 同一批内容的**图文正文与视频正文共用整句事实文字**
//        （「腾讯混元发布 Hy4 flash。总参数 224B，激活参数仅 12B，支持多模态与 1M 上下文。」）
//     ② 视频槽位 20:41 先发布 → 创作中心页面上带着那条已发布内容
//     ③ 图文槽位 20:42 开始填 → 12 字指纹撞车 → 闸门②判「人已发布」→ **一个按钮都没点**
//     ④ 台账却写成 published → **以为发了，其实没发**
//        （与 2026-11-15 抖音「预览图文」镜像事故同型：判据听着合理，但认错了对象）
//
// ── 修法：指纹必须是**本槽位独有的** ─────────────────────────────────────
//   同批次其它槽位的正文 = 「共享事实句」的集合。
//     出现在其它槽位里的片段 → 那是共享事实句 → **不作数**
//     只有「别的槽位没有、只有本槽位有」的片段 → 才算「人已发布」的证据
//   · 真·已发布（人把**本槽位**的稿子发出去了）→ 那段文字只有本槽位有 → 依然命中 → 照旧跳过
//   · 共享事实句撞车（本次事故）→ 出局 → 照常提交
//   ⚠ **只收紧，不放宽**：拿不到同批次上下文时，行为与修复前**一字未改**（走旧口径）。
//
// ── ⚠ 为什么是「滑动窗口」而不是「按段落取头」（2026-11-16 实测踩坑）──────
//   本期 5 条稿子给 11 个平台写，**整句事实文字被多个平台共用**（阿里/混元/DeepSeek/
//   英伟达/苹果 五段在各平台正文里几乎逐字相同）→ 按段落取头的话，
//   **每一段的窗口都出现在别的槽位里** → 指纹被剔光 → 退回旧口径 → 事故照旧。
//   真正只属于本槽位的是那些**评论句**（「值得看的是最后一组数字：……」「免费白嫖的阶段
//   正在收尾：……」）→ 只有滑到这些句子，才能拿到专属指纹。
//   → 口径：**逐字滑动窗口**，凡是在其它槽位里找不到的连续片段 = 本槽位专属。
//
// ── 同批次上下文从哪来 ───────────────────────────────────────────────────
//   编排层 publish-all.mjs 知道投递单里**所有**槽位的正文（<投递单>/body/*.md）
//   → 它把那个目录 + 本槽位自己的正文路径交给闸门
//   （参数通道：ego-run.ps1 注入的 globalThis.__OP_ARGS__）。

import fs from 'node:fs';
import path from 'node:path';

/** 去空白：页面渲染会把空白切得七零八落（换行/节点边界/全角空格），
 *  比对时**一律去掉所有空白**，否则「同一段话」会因为断行位置不同而认不出来。 */
export function stripWs(s) {
  return String(s || '').replace(/\s+/g, '');
}

/** 旧口径：空白折叠成单个空格（保留给需要保留断行语义的场合）。 */
export function normalizeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

/** 旧口径指纹：正文最长行的前 12 字（**回退**路径，行为一字未改）。 */
export function pickFragment(bodyText) {
  const lines = String(bodyText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const longest = lines.slice(1).sort((a, b) => b.length - a.length)[0] || lines[0];
  return longest.replace(/\s+/g, ' ').slice(0, 12);
}

/** 唯一性判定窗口长度（字）—— 短于此的片段没有区分度。 */
const WINDOW = 16;
/** 指纹取样长度（字）—— 从唯一段里取前这么多字当指纹。 */
const PROBE_LEN = 24;

/**
 * 算出本槽位的**专属指纹**。
 * @param {string} bodyText        本槽位正文（= 真正敲进编辑器的那段）
 * @param {string[]} siblingTexts  同批次其它槽位的正文
 * @returns {{probes: string[], dropped: string[], fallback: string, spans: number}}
 */
export function buildDupProbes(bodyText, siblingTexts = []) {
  const fallback = pickFragment(bodyText);
  const siblings = (siblingTexts || []).map(stripWs).filter(Boolean);
  if (!siblings.length) {
    return { probes: [], dropped: [], fallback, spans: 0 };
  }

  // 兄弟正文的 WINDOW-gram 集合（去空白口径）→ 命中 = 这段是共享事实句
  const grams = new Set();
  for (const s of siblings) {
    for (let i = 0; i + WINDOW <= s.length; i++) grams.add(s.slice(i, i + WINDOW));
  }

  const probes = [];
  const dropped = [];
  const seen = new Set();
  const droppedSeen = new Set();
  let spanCount = 0;

  // 逐行扫（**不跨行**：指纹必须落在同一段里，页面上段落之间可能有换行/节点边界）
  for (const raw of String(bodyText || '').split(/\r?\n/)) {
    const line = stripWs(raw);
    if (line.length < WINDOW) continue;
    let cur = null;
    let inShared = false;
    for (let i = 0; i + WINDOW <= line.length; i++) {
      const w = line.slice(i, i + WINDOW);
      if (grams.has(w)) {
        // 这段是共享事实句 → 不作数（**按连续段**记一笔，便于事后复核剔了什么）
        if (!inShared) {
          inShared = true;
          droppedSeen.add(w);
          dropped.push(w);
        }
        cur = null;
        continue;
      }
      inShared = false;
      // 连续判定：上一个窗口的右端 == 当前窗口的左端 → 接成同一段
      //   （上窗口是 [i-1, i-1+WINDOW)，所以 cur.end 应等于 i+WINDOW-1）
      if (cur && cur.end === i + WINDOW - 1) cur.end = i + WINDOW;
      else {
        cur = { start: i, end: i + WINDOW };
      }
      // 连续的唯一窗口收成一段 → 取前 PROBE_LEN 字当指纹
      if (cur.end - cur.start >= PROBE_LEN || i + WINDOW >= line.length) {
        const probe = line.slice(cur.start, Math.min(cur.end, cur.start + PROBE_LEN));
        if (probe && !seen.has(probe)) {
          seen.add(probe);
          probes.push(probe);
          spanCount++;
        }
        cur = null; // 这一段已取样，继续往下找下一段
      }
    }
  }

  return { probes, dropped, fallback, spans: spanCount };
}

/** 读同批次其它槽位的正文（编排层给的目录里，除本槽位自己那份）。 */
export function loadSiblingBodies(dir, selfBodyFile) {
  const out = [];
  if (!dir) return out;
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.(md|txt)$/i.test(f));
  } catch {
    return out;
  }
  const self = selfBodyFile ? path.resolve(selfBodyFile).toLowerCase() : '';
  for (const f of files) {
    const full = path.join(dir, f);
    if (self && path.resolve(full).toLowerCase() === self) continue;
    try {
      out.push(fs.readFileSync(full, 'utf8'));
    } catch {
      /* 读不到就当没有这个槽位 */
    }
  }
  return out;
}

/**
 * 闸门②入口：算出本次该用的指纹集合。
 * · 有同批次上下文 → 用**专属指纹**（共享事实句已剔除）
 * · 没有同批次上下文 → 回退旧口径（与修复前完全一致）
 */
export function resolveDupProbes(bodyText, opts = {}) {
  const opArgs = (globalThis && globalThis.__OP_ARGS__) || {};
  const dir = opts.siblingsDir || opArgs.dupSiblingsDir || '';
  const selfFile = opts.selfBodyFile || opArgs.dupSelfBody || '';
  // 碰撞集来源优先级：编排层显式给的正文数组 → 参数通道 → 同批次正文目录
  const explicit = opts.siblings || opArgs.dupSiblings;
  const siblings = Array.isArray(explicit)
    ? explicit.filter(Boolean)
    : loadSiblingBodies(dir, selfFile);
  const built = buildDupProbes(bodyText, siblings);
  if (!siblings.length) {
    return { probes: [], dropped: [], fallback: built.fallback, siblings: 0, mode: 'legacy' };
  }
  return {
    probes: built.probes,
    dropped: built.dropped,
    fallback: built.fallback,
    siblings: siblings.length,
    mode: built.probes.length ? 'slot-unique' : 'legacy',
  };
}
