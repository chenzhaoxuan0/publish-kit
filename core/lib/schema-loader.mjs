// 06_tools/lib/schema-loader.mjs — Single loader for publish.v1, assets.v1 & target capabilities

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(LIB_DIR, '..', '..');
export const DEFAULT_SCHEMAS_DIR = path.join(WORKSPACE, 'schemas');
export const DEFAULT_SOURCES_PATH = path.join(WORKSPACE, 'ledger', 'sources.yaml');
export const PRODUCER_ASSET_DIR = 'operation-bundle';

export function loadBundleSchemas(schemasDir = DEFAULT_SCHEMAS_DIR) {
  const pubPath = path.join(schemasDir, 'publish.v1.schema.json');
  const pubV2Path = path.join(schemasDir, 'publish.v2.schema.json');
  const assetsPath = path.join(schemasDir, 'assets.v1.schema.json');
  return {
    publishSchema: fs.existsSync(pubPath) ? JSON.parse(fs.readFileSync(pubPath, 'utf8')) : null,
    publishV2Schema: fs.existsSync(pubV2Path) ? JSON.parse(fs.readFileSync(pubV2Path, 'utf8')) : null,
    assetsSchema: fs.existsSync(assetsPath) ? JSON.parse(fs.readFileSync(assetsPath, 'utf8')) : null,
  };
}

export function loadTargetSpecs({ schemasDir = DEFAULT_SCHEMAS_DIR } = {}) {
  const dir = path.join(schemasDir, 'targets');
  const map = new Map();
  if (!fs.existsSync(dir)) return map;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const abs = path.join(dir, f);
    const spec = JSON.parse(fs.readFileSync(abs, 'utf8'));
    if (spec && spec.target) {
      map.set(spec.target, spec);
    }
  }
  return map;
}

export function listTargets(opts = {}) {
  const specs = loadTargetSpecs(opts);
  return [...specs.values()].map((s) => ({
    target: s.target,
    platform: s.platform,
    format: s.format,
    line: s.line,
    legacy_slot: s.legacy_slot,
    label: s.label,
    automation: s.automation,
    transports: s.transports,
    endpoints: s.endpoints,
    enabled: s.enabled !== false,
  }));
}

export function getTargetSpec(targetId, opts = {}) {
  const specs = loadTargetSpecs(opts);
  return specs.get(String(targetId || '').trim()) || null;
}

export function targetToLegacySlot(targetId, opts = {}) {
  const spec = getTargetSpec(targetId, opts);
  if (spec?.legacy_slot) return spec.legacy_slot;
  const fallback = {
    'wechat.newspic': 'wechat',
    'douyin.image': 'douyin',
    'weibo.post': 'weibo',
    'zhihu.pin': 'zhihu',
    'xiaohongshu.note': 'xiaohongshu',
    'douyin.video': 'douyin-video',
    'zhihu.video': 'zhihu-video',
    'weibo.video': 'weibo-video',
    'toutiao.video': 'toutiao-video',
    'toutiao.post': 'toutiao-post',
    'bilibili.video': 'bilibili',
    'shipinhao.video': 'shipinhao',
    'xiaohongshu.video': 'xiaohongshu-video',
    'wechat.article': 'wechat-article',
    'zhihu.article': 'zhihu-article',
    'weibo.article': 'weibo-article',
    'toutiao.article': 'toutiao-article',
    'bilibili.article': 'bilibili-opus',
    'douyin.article': 'douyin-article',
    'xiaohongshu.card_pack': 'xiaohongshu-card',
    'youtube.video': 'youtube-video',
    'x.post': 'x-post',
  };
  return fallback[String(targetId || '').trim()] || '';
}

export function legacySlotToTarget(slotKey, line = '', opts = {}) {
  const k = String(slotKey || '').trim();
  const l = String(line || '').trim().toLowerCase();
  const specs = loadTargetSpecs(opts);
  for (const s of specs.values()) {
    if (s.legacy_slot === k && (!l || s.line === l)) return s.target;
  }
  if (l === 'video' && !k.endsWith('-video') && !['bilibili', 'shipinhao'].includes(k)) {
    const vidKey = `${k}-video`;
    for (const s of specs.values()) {
      if (s.legacy_slot === vidKey) return s.target;
    }
  }
  const map = {
    wechat: 'wechat.newspic',
    douyin: l === 'video' ? 'douyin.video' : 'douyin.image',
    weibo: l === 'video' ? 'weibo.video' : 'weibo.post',
    zhihu: l === 'video' ? 'zhihu.video' : 'zhihu.pin',
    xiaohongshu: l === 'video' ? 'xiaohongshu.video' : 'xiaohongshu.note',
    'douyin-video': 'douyin.video',
    'zhihu-video': 'zhihu.video',
    'weibo-video': 'weibo.video',
    'toutiao-video': 'toutiao.video',
    'toutiao-post': 'toutiao.post',
    bilibili: 'bilibili.video',
    shipinhao: 'shipinhao.video',
    'xiaohongshu-video': 'xiaohongshu.video',
    'wechat-article': 'wechat.article',
    'zhihu-article': 'zhihu.article',
    'weibo-article': 'weibo.article',
    'toutiao-article': 'toutiao.article',
    'bilibili-opus': 'bilibili.article',
    'douyin-article': 'douyin.article',
    'xiaohongshu-card': 'xiaohongshu.card_pack',
    'youtube-video': 'youtube.video',
    'x-post': 'x.post',
  };
  return map[k] || '';
}

export function isAssetSlotKey(key) {
  return Boolean(key) && key !== 'cover_spec';
}

export function getCoverSpec(spec) {
  return spec?.assets?.cover_spec && typeof spec.assets.cover_spec === 'object'
    ? spec.assets.cover_spec
    : null;
}

export function deriveRegistryOverlay(opts = {}) {
  const specs = loadTargetSpecs(opts);
  const overlay = {};
  for (const s of specs.values()) {
    if (!s.legacy_slot) continue;
    const limits = {};
    if (s.limits && typeof s.limits === 'object') {
      for (const [k, v] of Object.entries(s.limits)) {
        if (k === 'body_max_bytes_advisory') limits.body_max_bytes = v;
        else if (!k.endsWith('_unit')) limits[k] = v;
      }
    }
    const coverSpec = getCoverSpec(s);
    const runtimeCoverSlot = (coverSpec?.slots || []).find(
      (sl) => sl && sl.required_tier === 'runtime'
    );
    const entry = {
      key: s.legacy_slot,
      target: s.target,
      contentType: s.content_type || (s.line === 'longform' ? 'longform' : s.line === 'video' ? 'video' : 'image-text'),
      kind: s.line,
      automation: s.automation,
      enabled: s.enabled !== false,
      label: s.label,
      transport: s.default_transport || s.transports?.[0] || 'ego-lite',
      script: s.script ?? null,
      fallbackScript: s.fallback_script ?? null,
      degradeCharLimit: s.degrade_char_limit ?? null,
      limits,
      measured: s.measured ?? null,
      measuredVideo: s.line === 'video' ? (s.measured ?? null) : null,
      url: s.url || '',
    };
    if (coverSpec) {
      entry.coverSpec = coverSpec;
    }
    // v2.7.0：定时发布窗口与能力声明透传给 registry 消费者（getPlatformSpec）
    const scheduleField = s.fields?.schedule_at || s.fields?.publish_at || null;
    if (scheduleField?.schedule_window) {
      entry.scheduleWindow = scheduleField.schedule_window;
    }
    if (s.schedule_support) {
      entry.scheduleSupport = s.schedule_support;
    }
    if (runtimeCoverSlot) {
      entry.requiresCover = true;
    }
    overlay[s.legacy_slot] = entry;
  }
  return overlay;
}

export function buildTemplateForTargets(targetSpecs) {
  const targets = {};
  for (const spec of targetSpecs) {
    const assets = {};
    for (const [ak, av] of Object.entries(spec.assets || {})) {
      if (!isAssetSlotKey(ak) || av.status === 'unsupported') continue;
      const dir = ak.startsWith('cover') ? 'covers' : 'media';
      const ext = av.formats?.[0] || (ak === 'cards_manifest' ? 'json' : 'png');
      const file = `${PRODUCER_ASSET_DIR}/${dir}/${ak}${av.type === 'string[]' ? '-01' : ''}.${ext}`;
      assets[ak] = av.type === 'string[]' ? [file] : file;
    }
    const fields = {};
    for (const [fk, fv] of Object.entries(spec.fields || {})) {
      if (fv.status === 'unsupported') continue;
      if (fv.status === 'required' || fk === 'title' || fk === 'body_file') {
        if (fv.type === 'path') fields[fk] = `${PRODUCER_ASSET_DIR}/copy/${spec.target}.txt`;
        else if (fv.type === 'boolean') fields[fk] = false;
        else if (fv.type === 'string[]') fields[fk] = [];
        else fields[fk] = `<${fk}>`;
      }
    }
    targets[spec.target] = {
      enabled: true,
      assets,
      fields,
    };
  }
  return {
    schema_version: '1.0',
    content_id: 'YYYY-MM-DD_sample-slug',
    revision: 1,
    manifest: `${PRODUCER_ASSET_DIR}/assets.json`,
    common: {},
    targets,
  };
}

export function getSchemaBundle({
  targets = [],
  sourceId = '',
  line = '',
  sourcesPath = DEFAULT_SOURCES_PATH,
  schemasDir = DEFAULT_SCHEMAS_DIR,
  withCatalog = false,
  catalog = null,
  includeTemplate = false,
} = {}) {
  const specs = loadTargetSpecs({ schemasDir });
  let wantedTargets = Array.isArray(targets) ? targets.filter(Boolean) : [];
  let sourceInfo = null;

  if (sourceId) {
    const srcDoc = fs.existsSync(sourcesPath)
      ? YAML.parse(fs.readFileSync(sourcesPath, 'utf8')) || {}
      : { sources: [] };
    const src = (srcDoc.sources || []).find((x) => x && x.id === sourceId);
    if (!src) {
      return { ok: false, code: 'SOURCE_NOT_FOUND', error: `sources.yaml 里没有源 "${sourceId}"` };
    }
    sourceInfo = { id: src.id, name: src.name || src.id, collections: src.collections || {} };
    const wantLine = String(line || '').trim().toLowerCase();
    const mapped = [];
    for (const p of src.platforms || []) {
      const pLine = String(p.line || (p.key === 'bilibili' || p.key === 'shipinhao' ? 'video' : p.key.includes('article') || p.key.includes('opus') || p.key.includes('card') ? 'longform' : 'image')).toLowerCase();
      if (wantLine && pLine !== wantLine) continue;
      const tId = legacySlotToTarget(p.slot || p.key, pLine, { schemasDir });
      if (tId) mapped.push(tId);
    }
    if (!wantedTargets.length) wantedTargets = [...new Set(mapped)];
  }

  if (!wantedTargets.length) {
    wantedTargets = [...specs.keys()];
  }

  const resolved = [];
  const unknown = [];
  for (const tid of wantedTargets) {
    const spec = specs.get(tid);
    if (!spec) unknown.push(tid);
    else resolved.push(spec);
  }

  if (unknown.length) {
    return {
      ok: false,
      code: 'UNKNOWN_TARGET',
      error: `未知目标：${unknown.join(', ')}`,
      unknown_targets: unknown,
      available_targets: [...specs.keys()],
    };
  }

  const out = {
    ok: true,
    code: 'SCHEMA_OK',
    schema_version: '1.0',
    source: sourceInfo,
    targets: Object.fromEntries(
      resolved.map((s) => {
        const entry = { ...s };
        if (withCatalog && catalog) {
          entry.catalog = Object.values(catalog.partitions || {}).filter(
            (p) => p && p.platform === s.platform && (!p.format || p.format === s.format)
          );
        }
        return [s.target, entry];
      })
    ),
  };

  if (includeTemplate) {
    out.template = buildTemplateForTargets(resolved);
    out.validate_command = 'publish-kit validate <path/to/publish.json> --json';
  }
  return out;
}
