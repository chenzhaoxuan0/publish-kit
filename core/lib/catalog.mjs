// 06_tools/lib/catalog.mjs — Partitioned account option catalog (WP4.2 / §3.1)
//
// Partition key: `${account_id}|${platform}|${format}|${transport}`
// Xiaohongshu is permanently forbidden from catalog collection.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { atomicWriteFile } from './ledger-lock.mjs';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(LIB_DIR, '..', '..');
export const DEFAULT_CATALOG_PATH = path.join(WORKSPACE, '05_ops', '.cache', 'catalog.json');
export const DEFAULT_ACCOUNTS_PATH = path.join(WORKSPACE, 'ledger', 'accounts.yaml');

const SECRET_KEYS_RE = /(secret|token|cookie|password|app_secret)/i;

function sanitizeSecrets(obj) {
  if (Array.isArray(obj)) return obj.map(sanitizeSecrets);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS_RE.test(k)) continue;
      out[k] = sanitizeSecrets(v);
    }
    return out;
  }
  return obj;
}

export function partitionKey({ accountId = '', platform = '', format = '', transport = '' } = {}) {
  return `${accountId}|${platform}|${format}|${transport}`;
}

export function readCatalog({ catalogPath = DEFAULT_CATALOG_PATH } = {}) {
  if (!catalogPath || !fs.existsSync(catalogPath)) {
    return { schema_version: '1.0', updated_at: '', partitions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return { schema_version: '1.0', updated_at: '', partitions: {} };
    }
    return {
      schema_version: parsed.schema_version || '1.0',
      updated_at: parsed.updated_at || '',
      partitions: sanitizeSecrets(parsed.partitions || {}),
    };
  } catch {
    return { schema_version: '1.0', updated_at: '', partitions: {} };
  }
}

export function showCatalog({ platforms = [], catalogPath = DEFAULT_CATALOG_PATH } = {}) {
  const cat = readCatalog({ catalogPath });
  const filter = Array.isArray(platforms) && platforms.length
    ? new Set(platforms.map((p) => String(p || '').trim().toLowerCase()))
    : null;

  const entries = [];
  for (const [k, v] of Object.entries(cat.partitions || {})) {
    if (!v) continue;
    if (filter && !filter.has(String(v.platform || '').toLowerCase())) continue;
    const expired = isPartitionExpired(v);
    entries.push({
      partition_key: k,
      ...sanitizeSecrets(v),
      expired,
    });
  }
  return {
    ok: true,
    code: 'CATALOG_OK',
    catalog_path: catalogPath,
    updated_at: cat.updated_at,
    count: entries.length,
    partitions: entries,
  };
}

export function isPartitionExpired(entry, nowMs = Date.now()) {
  if (!entry || !entry.collected_at) return true;
  const t = Date.parse(entry.collected_at);
  if (Number.isNaN(t)) return true;
  const ttlHours = Number(entry.ttl_hours) || 24;
  return nowMs - t > ttlHours * 3600 * 1000;
}

function loadAccountMap(accountsPath = DEFAULT_ACCOUNTS_PATH) {
  const map = new Map();
  if (!accountsPath || !fs.existsSync(accountsPath)) return map;
  try {
    const doc = YAML.parse(fs.readFileSync(accountsPath, 'utf8')) || {};
    for (const acc of doc.accounts || []) {
      if (!acc || !acc.key) continue;
      map.set(acc.key, {
        account_id: String(acc.id || acc.handle || acc.key),
        handle: String(acc.handle || ''),
        key: acc.key,
      });
    }
  } catch {
    /* ignore */
  }
  return map;
}

/**
 * Sync account option catalog for requested platforms using registered collectors.
 * Xiaohongshu is strictly forbidden (zero collectors, zero HTTP/browser calls).
 * Collector failure preserves any existing successful snapshot and marks it `stale`.
 */
export async function syncCatalog({
  platforms = [],
  accountsPath = DEFAULT_ACCOUNTS_PATH,
  catalogPath = DEFAULT_CATALOG_PATH,
  _collectors = {},
} = {}) {
  const list = Array.isArray(platforms)
    ? platforms.map((p) => String(p || '').trim()).filter(Boolean)
    : String(platforms || '')
        .split(/[,;、\s]+/)
        .map((p) => p.trim())
        .filter(Boolean);

  for (const p of list) {
    if (/^xiaohongshu|xhs|rednote/i.test(p)) {
      return {
        ok: false,
        code: 'XHS_FORBIDDEN',
        exit_code: 2,
        error: `小红书（${p}）永久禁用任何自动化与目录采集（红线 5）`,
      };
    }
  }

  const cat = readCatalog({ catalogPath });
  const accountMap = loadAccountMap(accountsPath);
  const targetPlatforms = list.length ? list : Object.keys(_collectors);
  const results = [];

  for (const plat of targetPlatforms) {
    if (/^xiaohongshu|xhs|rednote/i.test(plat)) continue;
    const collector = _collectors[plat];
    const basePlat = plat.split('.')[0].replace(/-video$|-article$|-opus$/, '');
    const acc = accountMap.get(plat) || accountMap.get(basePlat) || { account_id: 'default', handle: '' };
    const format = plat.includes('.') ? plat.split('.')[1] : 'default';
    const transport = basePlat === 'wechat' ? 'api' : 'ego-lite';
    const pKey = partitionKey({
      accountId: acc.account_id,
      platform: basePlat,
      format,
      transport,
    });
    const prev = cat.partitions[pKey] || null;

    if (typeof collector !== 'function') {
      if (prev) {
        cat.partitions[pKey] = {
          ...prev,
          status: 'stale',
          error: 'no collector registered for this platform in offline mode',
        };
      }
      results.push({
        partition_key: pKey,
        platform: plat,
        status: prev ? 'stale' : 'skipped',
        reason: 'no collector configured',
      });
      continue;
    }

    try {
      const collected = await collector({ account: acc, platform: plat, format, transport });
      cat.partitions[pKey] = {
        account_id: collected.account_id || acc.account_id,
        platform: basePlat,
        format: collected.format || format,
        transport: collected.transport || transport,
        collected_at: new Date().toISOString(),
        ttl_hours: Number(collected.ttl_hours) || 24,
        status: 'ok',
        error: '',
        options: sanitizeSecrets(collected.options || {}),
      };
      results.push({ partition_key: pKey, platform: plat, status: 'ok' });
    } catch (e) {
      if (prev) {
        cat.partitions[pKey] = {
          ...prev,
          status: 'stale',
          error: e.message || String(e),
        };
      } else {
        cat.partitions[pKey] = {
          account_id: acc.account_id,
          platform: basePlat,
          format,
          transport,
          collected_at: '',
          ttl_hours: 24,
          status: 'error',
          error: e.message || String(e),
          options: {},
        };
      }
      results.push({
        partition_key: pKey,
        platform: plat,
        status: prev ? 'stale' : 'error',
        error: e.message || String(e),
      });
    }
  }

  cat.updated_at = new Date().toISOString();
  atomicWriteFile(catalogPath, JSON.stringify(cat, null, 2) + '\n');

  const hasHardError = results.some((r) => r.status === 'error');
  return {
    ok: !hasHardError,
    code: hasHardError ? 'CATALOG_SYNC_PARTIAL' : 'CATALOG_SYNC_OK',
    exit_code: hasHardError ? 20 : 0,
    catalog_path: catalogPath,
    results,
  };
}

/**
 * Exact-match a catalog option (no fuzzy / first-item guessing).
 * Rejects duplicate names, missing options, or account mismatches.
 */
export function matchCatalogOption({
  catalog,
  accountId = '',
  platform = '',
  format = '',
  transport = '',
  field = 'collection',
  value = '',
} = {}) {
  if (!catalog || !catalog.partitions || !value) {
    return { ok: true, status: 'no_catalog' };
  }

  const all = Object.values(catalog.partitions || {}).filter((p) => p && p.platform === platform);
  if (!all.length) return { ok: true, status: 'no_catalog' };

  let part = null;
  if (accountId) {
    const sameAcc = all.filter(
      (p) =>
        p.account_id === accountId &&
        (!format || p.format === format || p.format === 'default') &&
        (!transport || p.transport === transport)
    );
    if (!sameAcc.length) {
      return {
        ok: false,
        status: 'account_mismatch',
        error: `账号目录不匹配：平台 ${platform} 快照账号与期望账号 "${accountId}" 不符`,
      };
    }
    part = sameAcc[0];
  } else {
    part =
      all.find((p) => (!format || p.format === format || p.format === 'default')) || all[0];
  }

  const bucketName =
    field === 'collection' ? 'collections' : field === 'category' ? 'categories' : field;
  const list = part.options?.[bucketName];
  if (!Array.isArray(list) || !list.length) {
    return { ok: true, status: 'no_catalog' };
  }

  const targetVal = String(value).trim();
  const exact = list.filter((opt) => opt && (opt.name === targetVal || String(opt.id) === targetVal));

  if (exact.length > 1) {
    return {
      ok: false,
      status: 'ambiguous_duplicate',
      error: `目录中存在重名选项 "${targetVal}"（${exact.length} 项），禁止猜测选择`,
    };
  }
  if (exact.length === 0) {
    return {
      ok: false,
      status: 'not_found',
      error: `目录中未找到 ${field}="${targetVal}"（选项可能已失效或改名）`,
    };
  }

  const expired = part.status === 'stale' || isPartitionExpired(part);
  if (expired) {
    return {
      ok: true,
      status: 'stale_matched',
      option: exact[0],
      warning: `目录快照已过期（${part.collected_at || 'unknown'}），执行前请实时核对 "${targetVal}"`,
    };
  }
  return {
    ok: true,
    status: 'matched',
    option: exact[0],
  };
}
