// 06_tools/douyin-cli-links.mjs — 抖音官方 CLI（douyin-open-cli）作品列表采集适配层
//
// 用途：把 `douyin-open-cli video list` 的返回映射为 04_skills/lib/link-backfill.mjs
//       可直接消费的标准条目 `{ url, text, kind, time }`，供 collect-links.mjs 优先调用。
//       不涉及任何写操作，不打印或泄露凭据/token。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const DOUYIN_CLI_HOW = 'douyin-open-cli（官方接口）';

/**
 * 保护 ≥16 位的大整数精度（如 19 位 aweme_id: 7715048255670816054）。
 * JS Number.MAX_SAFE_INTEGER 仅 16 位，直接 JSON.parse 会把末尾三位截断成 000。
 * 仅在 JSON 字符串值外部把 ≥16 位纯整数改写为字符串。
 */
export function quoteLargeInts(raw) {
  return String(raw || '').replace(
    /"(?:\\.|[^"\\])*"|([:,\[\s])(\d{16,})(?=\s*(?:[,}\]]|$))/g,
    (m, pre, digits) => (digits ? `${pre}"${digits}"` : m)
  );
}

/** 安全解析含 19 位整数 ID 的 CLI JSON 输出。 */
export function parseSafeJson(raw) {
  return JSON.parse(quoteLargeInts(raw));
}

/**
 * 将 Unix 秒/毫秒时间戳格式化为北京时间 `YYYY-MM-DD HH:mm:ss`（UTC+8，不受本机时区影响）。
 * 返回格式与 04_skills/lib/link-backfill.mjs 的 normDate() 严格对齐。
 */
export function formatBeijingTime(ts) {
  if (ts === null || ts === undefined || ts === '') return '';
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return '';
  const ms = num < 1e12 ? num * 1000 : num;
  const d = new Date(ms + 8 * 3600 * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

/** 从单条 AwemeList 元素提取标准回填条目，无法识别时返回 null。 */
function mapAwemeEntry(entry) {
  const info = entry?.ItemInfo || entry || {};
  const base = info.BaseInfo || {};
  const shareUrl = String(info.ShareInfo?.Url || '').trim();

  let url = '';
  let kind = '';
  const shareMatch = shareUrl.match(/\/(?:share\/)?(video|note|slides)\/(\d{15,})/i);
  if (shareMatch) {
    const t = shareMatch[1].toLowerCase();
    kind = t === 'video' ? 'video' : 'note';
    url = `https://www.douyin.com/${kind}/${shareMatch[2]}`;
  } else {
    const id = String(base.Id || base.GroupId || '').trim();
    if (!/^\d{15,}$/.test(id)) return null;
    const hasImages = Boolean(info.ImageInfo || info.Images);
    const hasVideo = Boolean(info.VideoInfo);
    if (hasImages && !hasVideo) {
      kind = 'note';
      url = `https://www.douyin.com/note/${id}`;
    } else if (hasVideo) {
      kind = 'video';
      url = `https://www.douyin.com/video/${id}`;
    } else {
      kind = '';
      url = `https://www.douyin.com/video/${id}`;
    }
  }

  const parts = [];
  for (const rawPart of [base.ItemTitle, base.Desc, base.Caption]) {
    const s = String(rawPart || '').trim();
    if (!s) continue;
    if (parts.some((p) => p.includes(s))) continue;
    parts.push(s);
  }

  return {
    url,
    text: parts.join('\n'),
    kind,
    time: formatBeijingTime(base.CreateTime),
  };
}

/**
 * 将 `douyin-open-cli video list` 的完整 JSON 响应归一化为标准条目列表。
 * @returns {{ ok: boolean, items: Array, cursor?: number, hasMore?: boolean, reason?: string, logId?: string }}
 */
export function normalizeAwemeList(parsed) {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, items: [], reason: 'CLI 返回为空或非 JSON 对象' };
  }

  const logId = String(parsed.data?.log_id || parsed.error?.details?.log_id || '');
  if (parsed.ok !== true) {
    const msg =
      parsed.error?.message ||
      parsed.data?.err_msg ||
      parsed.error?.code ||
      'CLI 返回 ok=false';
    return { ok: false, items: [], reason: String(msg), logId };
  }

  if (typeof parsed.data?.err_no === 'number' && parsed.data.err_no !== 0) {
    return {
      ok: false,
      items: [],
      reason: String(parsed.data.err_msg || `err_no=${parsed.data.err_no}`),
      logId,
    };
  }

  const inner = parsed.data?.data || parsed.data || {};
  const list = Array.isArray(inner.AwemeList) ? inner.AwemeList : [];
  const items = [];
  const seen = new Set();
  for (const entry of list) {
    const mapped = mapAwemeEntry(entry);
    if (!mapped || seen.has(mapped.url)) continue;
    seen.add(mapped.url);
    items.push(mapped);
  }

  return {
    ok: true,
    items,
    cursor: Number(inner.Cursor || 0),
    hasMore: Boolean(inner.HasMore),
    logId,
  };
}

/** 解析本机 douyin-open-cli 可执行文件路径。 */
export function resolveDouyinCliBin() {
  const override = String(process.env.DOUYIN_OPEN_CLI_BIN || '').trim();
  if (override) return override;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const candidate = path.join(
      process.env.LOCALAPPDATA,
      'douyin-open-cli',
      'bin',
      'douyin-open-cli.exe'
    );
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'douyin-open-cli';
}

/**
 * 调用 `douyin-open-cli video list` 采集作品列表。
 * 任何故障（二进制缺失、TLS/网络异常、未授权、JSON 解析失败）均返回 `{ ok: false, items: [], reason, how }`，不抛异常。
 */
export function collectDouyinViaCli({
  projectDate = '',
  count = 20,
  maxPages = 3,
  bin,
  execFn,
  timeoutMs = 25000,
} = {}) {
  const cliBin = bin || resolveDouyinCliBin();
  const runCmd =
    execFn ||
    ((command, cliArgs) => {
      const isJs = /\.(mjs|cjs|js)$/i.test(command);
      const execBin = isJs ? process.execPath : command;
      const finalArgs = isJs ? [command, ...cliArgs] : cliArgs;
      return spawnSync(execBin, finalArgs, {
        encoding: 'utf8',
        timeout: timeoutMs,
        windowsHide: true,
      });
    });

  const allItems = [];
  const seenUrls = new Set();
  let cursor = 0;
  let prevCursor = null;
  let pages = 0;
  let pageNote = '';

  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    const cliArgs = ['video', 'list', '--count', String(count)];
    if (pageIdx > 0 && cursor > 0) {
      cliArgs.push('--max-time', String(cursor));
    }

    let res;
    try {
      res = runCmd(cliBin, cliArgs);
    } catch (e) {
      const reason = e?.message || String(e);
      if (pageIdx === 0) return { ok: false, items: [], reason, how: DOUYIN_CLI_HOW };
      pageNote = `（分页中断：${reason}）`;
      break;
    }

    if (res?.error) {
      const reason = res.error.message || String(res.error);
      if (pageIdx === 0) return { ok: false, items: [], reason, how: DOUYIN_CLI_HOW };
      pageNote = `（分页中断：${reason}）`;
      break;
    }

    const stdout = String(res?.stdout || '').trim();
    const stderr = String(res?.stderr || '').trim();
    if (!stdout) {
      const reason = stderr || `CLI 退出码 ${res?.status ?? '未知'} 且无输出`;
      if (pageIdx === 0) return { ok: false, items: [], reason, how: DOUYIN_CLI_HOW };
      pageNote = `（分页中断：${reason}）`;
      break;
    }

    let parsed;
    try {
      parsed = parseSafeJson(stdout);
    } catch (e) {
      const reason = `CLI 输出 JSON 解析失败：${e.message}`;
      if (pageIdx === 0) return { ok: false, items: [], reason, how: DOUYIN_CLI_HOW };
      pageNote = `（分页中断：${reason}）`;
      break;
    }

    const norm = normalizeAwemeList(parsed);
    if (!norm.ok) {
      if (pageIdx === 0) return { ok: false, items: [], reason: norm.reason, how: DOUYIN_CLI_HOW };
      pageNote = `（分页中断：${norm.reason}）`;
      break;
    }

    pages = pageIdx + 1;
    for (const item of norm.items) {
      if (seenUrls.has(item.url)) continue;
      seenUrls.add(item.url);
      allItems.push(item);
    }

    // 无目标日期、无下一页、游标无效或未推进、本页无条目 → 停止翻页
    if (!projectDate || !norm.hasMore || !norm.cursor || norm.cursor <= 0) break;
    if (prevCursor !== null && norm.cursor >= prevCursor) break;
    if (!norm.items.length) break;

    const dates = norm.items
      .map((it) => String(it.time || '').slice(0, 10))
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if (!dates.length) break;
    const oldestDate = dates.reduce((min, d) => (d < min ? d : min), dates[0]);
    if (oldestDate < projectDate) break;

    prevCursor = norm.cursor;
    cursor = norm.cursor;
  }

  return {
    ok: true,
    items: allItems,
    pages,
    detail: `douyin-open-cli 读到 ${allItems.length} 条（官方接口）${pageNote}`,
    how: DOUYIN_CLI_HOW,
  };
}

/**
 * 预检 CLI 拿到的抖音条目是否足以命中本次所有待回填抖音槽位（只读，用临时 used 集合）。
 */
export function precheckDouyinSlots(douyinSlots, items, projectDate, matchSlotFn) {
  const slots = Array.isArray(douyinSlots) ? douyinSlots : [];
  if (!slots.length || !Array.isArray(items) || !items.length) {
    return { allHit: false, matchedCount: 0 };
  }
  const used = new Set();
  let matchedCount = 0;
  for (const s of slots) {
    const hit = matchSlotFn({ line: s.line, candidates: s.candidates }, items, used, projectDate);
    if (!hit) continue;
    used.add(hit.item.url);
    matchedCount++;
  }
  return {
    allHit: matchedCount === slots.length,
    matchedCount,
  };
}

/**
 * 合并 CLI 部分命中的抖音结果与 ego lite 采集结果（按 url 去重，CLI 条目优先以保留精确 time/Desc）。
 */
export function mergeDouyinResults(egoResults, cliRes) {
  const results = Array.isArray(egoResults) ? [...egoResults] : [];
  if (!cliRes?.ok || !Array.isArray(cliRes.items) || !cliRes.items.length) {
    return results;
  }
  const idx = results.findIndex((r) => String(r?.platform || '').split('·')[0].trim() === '抖音');
  if (idx < 0) {
    results.push({
      platform: '抖音',
      how: cliRes.how || DOUYIN_CLI_HOW,
      items: cliRes.items,
      detail: cliRes.detail,
    });
    return results;
  }
  const existing = results[idx];
  const merged = [];
  const seen = new Set();
  for (const it of [...cliRes.items, ...(existing.items || [])]) {
    if (!it?.url || seen.has(it.url)) continue;
    seen.add(it.url);
    merged.push(it);
  }
  results[idx] = {
    ...existing,
    how: existing.how ? `${cliRes.how || DOUYIN_CLI_HOW} + ${existing.how}` : cliRes.how || DOUYIN_CLI_HOW,
    items: merged,
    detail: [cliRes.detail, existing.detail].filter(Boolean).join('；'),
  };
  return results;
}
