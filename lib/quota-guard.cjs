// lib/quota-guard.cjs — 可选单账号日配额守卫
//
// 配置驱动：
//   - 未配置 publish.quota 与 platforms.<k>.daily_quota 时，零行为变化（不读写状态文件）。
//   - 配置后，统计 Asia/Shanghai 当日已占用 + 本次计划槽位数，超限时拦截。
//   - 状态文件默认 ./.cache/quota.json（可通过 publish.quota_file 覆盖）。

const fs = require('fs');
const path = require('path');

const SHANGHAI_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function todayShanghai(now = new Date()) {
  return SHANGHAI_FMT.format(now);
}

function toShanghaiDate(raw) {
  if (!raw) return '';
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '' : todayShanghai(raw);
  }
  const s = String(raw).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(s)) {
    const dt = new Date(s);
    if (!Number.isNaN(dt.getTime())) return todayShanghai(dt);
  }
  const m = s.match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function safeLoadConfig(cfg) {
  try {
    return cfg && typeof cfg.load === 'function' ? cfg.load() : null;
  } catch {
    return null;
  }
}

function quotaFilePath(cfg, overrideFile = '') {
  if (overrideFile) return path.resolve(overrideFile);
  const loaded = safeLoadConfig(cfg);
  const root = (cfg && cfg.ROOT) || process.cwd();
  const rel =
    (loaded && loaded.publish && loaded.publish.quota_file) ||
    (loaded && loaded.publish && loaded.publish.quota && loaded.publish.quota.file) ||
    './.cache/quota.json';
  return path.isAbsolute(rel) ? rel : path.join(root, rel);
}

/**
 * 从 config.yaml 读取日配额配置；完全未配置时返回空对象。
 * 支持两种写法：
 *   1) publish.quota: { douyin: 2, toutiao: 5 } 或 publish.quota.limits: { douyin: { daily_max: 2 } }
 *   2) platforms.<k>.daily_quota: 2
 */
function loadQuotas(cfg) {
  const loaded = safeLoadConfig(cfg);
  if (!loaded) return {};

  const quotas = {};
  const qCfg = loaded.publish && loaded.publish.quota;
  if (qCfg && typeof qCfg === 'object' && qCfg.enabled !== false) {
    const limitsMap = qCfg.limits && typeof qCfg.limits === 'object' ? qCfg.limits : qCfg;
    for (const [k, v] of Object.entries(limitsMap)) {
      if (['enabled', 'file'].includes(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        quotas[k] = { daily_max: v, keys: [k] };
      } else if (v && typeof v === 'object' && Number.isFinite(Number(v.daily_max)) && Number(v.daily_max) > 0) {
        quotas[k] = {
          daily_max: Number(v.daily_max),
          keys: Array.isArray(v.keys) && v.keys.length ? [...v.keys] : [k],
        };
      }
    }
  }

  for (const [k, p] of Object.entries(loaded.platforms || {})) {
    if (!p || typeof p !== 'object') continue;
    const dq = Number(p.daily_quota);
    if (Number.isFinite(dq) && dq > 0) {
      quotas[k] = { daily_max: dq, keys: [k] };
    }
  }
  return quotas;
}

function readQuotaState(file) {
  if (!file || !fs.existsSync(file)) return { version: 1, dates: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        version: parsed.version || 1,
        dates: parsed.dates && typeof parsed.dates === 'object' ? parsed.dates : {},
      };
    }
  } catch {
    /* ignore corrupt cache */
  }
  return { version: 1, dates: {} };
}

function writeQuotaState(file, state) {
  if (!file) return;
  const dir = path.dirname(file);
  const base = path.basename(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${base}.tmp.${process.pid}.${Date.now()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * 检查日配额。未配置任何配额限制时，立即返回 enabled=false 且 ok=true（零行为变化）。
 */
function checkDailyQuota(cfg, { targetDate, plannedSlots = [], overrideQuota = false, quotaFile = '' } = {}) {
  const date = toShanghaiDate(targetDate) || todayShanghai();
  const quotas = loadQuotas(cfg);
  const families = Object.keys(quotas);
  if (!families.length) {
    return {
      ok: true,
      enabled: false,
      targetDate: date,
      usage: {},
      planned: {},
      remaining: {},
      violations: [],
      overrideQuota: Boolean(overrideQuota),
    };
  }

  const file = quotaFilePath(cfg, quotaFile);
  const state = readQuotaState(file);
  const dayUsage = state.dates[date] || {};

  const keyToFamily = new Map();
  const usage = {};
  const planned = {};
  const remaining = {};

  for (const [family, q] of Object.entries(quotas)) {
    usage[family] = 0;
    planned[family] = 0;
    for (const k of q.keys || [family]) {
      keyToFamily.set(k, family);
      usage[family] += Number(dayUsage[k]) || 0;
    }
  }

  for (const item of plannedSlots || []) {
    const plat = typeof item === 'string' ? item.trim() : String((item && (item.platform || item.key)) || '').trim();
    const fam = keyToFamily.get(plat);
    if (fam) planned[fam] += 1;
  }

  const violations = [];
  for (const [family, q] of Object.entries(quotas)) {
    const max = Number(q.daily_max);
    const used = usage[family] || 0;
    const add = planned[family] || 0;
    const total = used + add;
    remaining[family] = Math.max(0, max - used);
    if (total > max) {
      violations.push({
        family,
        daily_max: max,
        used,
        planned: add,
        total,
        message: `配额超限 [${family}]（${date}）：已占用 ${used} + 本次计划 ${add} = ${total} > 日上限 ${max}；如需放行请传 --override-quota`,
      });
    }
  }

  return {
    ok: overrideQuota ? true : violations.length === 0,
    enabled: true,
    targetDate: date,
    file,
    usage,
    planned,
    remaining,
    violations,
    overrideQuota: Boolean(overrideQuota),
  };
}

/**
 * 记录本次已触达槽位的日配额占用（仅当配额守卫已启用时写入）。
 */
function recordQuotaUsage(cfg, { slots = [], targetDate, quotaFile = '' } = {}) {
  const quotas = loadQuotas(cfg);
  if (!Object.keys(quotas).length || !slots.length) return false;

  const date = toShanghaiDate(targetDate) || todayShanghai();
  const file = quotaFilePath(cfg, quotaFile);
  const state = readQuotaState(file);
  if (!state.dates[date]) state.dates[date] = {};

  const tracked = new Set();
  for (const q of Object.values(quotas)) {
    for (const k of q.keys || []) tracked.add(k);
  }

  let changed = false;
  for (const item of slots) {
    const plat = typeof item === 'string' ? item.trim() : String((item && (item.platform || item.key)) || '').trim();
    if (!plat || !tracked.has(plat)) continue;
    state.dates[date][plat] = (Number(state.dates[date][plat]) || 0) + 1;
    changed = true;
  }
  if (changed) writeQuotaState(file, state);
  return changed;
}

module.exports = {
  todayShanghai,
  toShanghaiDate,
  quotaFilePath,
  loadQuotas,
  checkDailyQuota,
  recordQuotaUsage,
};
