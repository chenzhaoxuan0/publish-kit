// 06_tools/lib/prep-planner.mjs — Pure-offline upstream prep planner, target spec view & text counter
//
// Zero browser, zero network, zero host-specific source IDs.
// Derives everything strictly from SSOT schemas/targets/*.json.

import fs from 'node:fs';
import path from 'node:path';
import {
  loadTargetSpecs,
  getTargetSpec,
  getCoverSpec,
  isAssetSlotKey,
  DEFAULT_SCHEMAS_DIR,
} from './schema-loader.mjs';
import { measureText, findForbiddenChars, unitLabel } from './text-counter.mjs';

const VALID_MODES = new Set(['min', 'recommended', 'full']);
const ASPECT_FILE_MAP = {
  '16:9': 'covers/cover-16x9.png',
  '4:3': 'covers/cover-4x3.png',
  '3:4': 'covers/cover-3x4.png',
  '9:16': 'covers/cover-9x16.png',
  '1:1': 'covers/cover-1x1.png',
  '2.35:1': 'covers/cover-235x1.png',
  '3.35:1': 'covers/stitch-335x1.png',
};

const ASPECT_PRIORITY = ['16:9', '3:4', '4:3', '3.35:1', '9:16', '2.35:1', '1:1'];

const RATIO_TO_DEFAULT_PX = {
  '16:9': '1920x1080',
  '4:3': '1440x1080',
  '3:4': '1080x1440',
  '9:16': '1080x1920',
  '1:1': '1080x1080',
  '2.35:1': '2538x1080',
  '3.35:1': '3618x1080',
};

const LOWER_IS_STRICTER_LIMITS = [
  'title_max',
  'body_max',
  'body_max_bytes_advisory',
  'digest_max',
  'author_max',
  'images_max',
  'tags_max',
];

const HIGHER_IS_STRICTER_LIMITS = [
  'title_min',
  'body_min',
  'images_min',
];

function effectiveSlotTier(slot, spec) {
  const tr = spec?.default_transport || spec?.transports?.[0] || '';
  if (
    tr &&
    slot?.required_tier_by_transport &&
    Object.hasOwn(slot.required_tier_by_transport, tr)
  ) {
    return slot.required_tier_by_transport[tr];
  }
  return slot?.required_tier || 'optional';
}

function collectPendingItems(spec) {
  const items = [];
  const cs = getCoverSpec(spec);
  for (const sl of cs?.slots || []) {
    if (sl?.verified_status === 'pending_live_verify') {
      items.push({
        target: spec.target,
        scope: `cover_spec.${sl.slot_id || sl.key}`,
        key: sl.key,
        detail: sl.note || `${sl.label || sl.key} 待实机核验`,
      });
    }
  }
  for (const [fk, fv] of Object.entries(spec.fields || {})) {
    if (fv?.verified_status === 'pending_live_verify') {
      items.push({
        target: spec.target,
        scope: `fields.${fk}`,
        key: fk,
        detail: fv.note || `fields.${fk} 待实机核验`,
      });
    }
  }
  for (const [mk, mv] of Object.entries(spec.media_behaviors || {})) {
    if (mv?.verified_status === 'pending_live_verify') {
      items.push({
        target: spec.target,
        scope: `media_behaviors.${mk}`,
        key: mk,
        detail: mv.note || `media_behaviors.${mk} 待实机核验`,
      });
    }
  }
  return items;
}

function bucketFields(spec) {
  const buckets = {
    required_schema: [],
    required_runtime: [],
    required_page_form: [],
    conditional: [],
    recommended_explicit: [],
    optional: [],
    forbidden_write: [],
    unsupported: [],
  };

  for (const [fk, fv] of Object.entries(spec.fields || {})) {
    if (!fv || typeof fv !== 'object') continue;
    if (fv.status === 'forbidden_write') {
      buckets.forbidden_write.push({ field: fk, reason: fv.reason || '' });
      continue;
    }
    if (fv.status === 'unsupported') {
      buckets.unsupported.push({ field: fk, reason: fv.reason || '' });
      continue;
    }
    const entry = {
      field: fk,
      type: fv.type || 'string',
      ...(fv.max_len !== undefined ? { max_len: fv.max_len } : {}),
      ...(fv.min_len !== undefined ? { min_len: fv.min_len } : {}),
      ...(fv.unit ? { unit: fv.unit } : {}),
      ...(fv.overflow_behavior ? { overflow_behavior: fv.overflow_behavior } : {}),
      ...(fv.pattern_forbidden ? { pattern_forbidden: fv.pattern_forbidden } : {}),
      ...(fv.required_when ? { required_when: fv.required_when } : {}),
      ...(fv.tags_format ? { tags_format: fv.tags_format } : {}),
      ...(fv.advisory_max_bytes ? { advisory_max_bytes: fv.advisory_max_bytes } : {}),
      ...(fv.enum ? { enum: fv.enum } : {}),
      ...(fv.verified_status ? { verified_status: fv.verified_status } : {}),
      ...(fv.note ? { note: fv.note } : {}),
    };
    const tier = fv.required_tier || (fv.status === 'required' ? 'schema' : 'optional');
    if (tier === 'schema') buckets.required_schema.push(entry);
    else if (tier === 'runtime') buckets.required_runtime.push(entry);
    else if (tier === 'page_form') buckets.required_page_form.push(entry);
    else if (tier === 'conditional') buckets.conditional.push(entry);
    else if (tier === 'recommended_explicit') buckets.recommended_explicit.push(entry);
    else buckets.optional.push(entry);
  }

  for (const [ak, av] of Object.entries(spec.assets || {})) {
    if (!isAssetSlotKey(ak) || !av || typeof av !== 'object') continue;
    const entry = {
      asset: ak,
      type: av.type || 'string',
      ...(av.formats ? { formats: av.formats } : {}),
      ...(av.min !== undefined ? { min: av.min } : {}),
      ...(av.max !== undefined ? { max: av.max } : {}),
      ...(av.aspect ? { aspect: av.aspect } : {}),
      ...(av.min_bytes ? { min_bytes: av.min_bytes } : {}),
      ...(av.max_bytes ? { max_bytes: av.max_bytes } : {}),
      ...(av.required_when ? { required_when: av.required_when } : {}),
      ...(av.alias_warning ? { alias_warning: av.alias_warning } : {}),
    };
    if (av.status === 'required') buckets.required_schema.push(entry);
    else if (av.required_tier === 'conditional' || av.required_when) buckets.conditional.push(entry);
  }

  return buckets;
}

/**
 * Compact upstream prep view for a single target (strips verbose page_controls DOM details).
 */
export function buildTargetSpec(targetId, { schemasDir = DEFAULT_SCHEMAS_DIR } = {}) {
  const spec = getTargetSpec(targetId, { schemasDir });
  if (!spec) {
    return {
      ok: false,
      code: 'UNKNOWN_TARGET',
      error: `未知目标：${targetId}`,
    };
  }
  const tagsField = spec.fields?.tags || spec.fields?.topics || null;
  return {
    ok: true,
    code: 'SPEC_OK',
    target: spec.target,
    platform: spec.platform,
    format: spec.format,
    line: spec.line,
    label: spec.label,
    automation: spec.automation,
    default_transport: spec.default_transport || spec.transports?.[0] || 'none',
    transports: spec.transports || [],
    limits: spec.limits || {},
    cover_spec: getCoverSpec(spec) || { mode: 'none', slots: [] },
    media_behaviors: spec.media_behaviors || {},
    tags_format: tagsField?.tags_format || null,
    fields_by_tier: bucketFields(spec),
    pending_live_verify: collectPendingItems(spec),
  };
}

/**
 * Apply narrowing-only business override to a cloned target spec.
 * Throws OVERRIDE_RELAX_FORBIDDEN if override attempts to relax any hard platform limit.
 */
export function applyOverrideGuard(spec, targetOverride) {
  if (!targetOverride || typeof targetOverride !== 'object') return spec;
  const out = structuredClone(spec);
  out.limits = out.limits || {};

  if (targetOverride.limits && typeof targetOverride.limits === 'object') {
    for (const [k, v] of Object.entries(targetOverride.limits)) {
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const base = out.limits[k];
      if (LOWER_IS_STRICTER_LIMITS.includes(k)) {
        if (typeof base === 'number' && v > base) {
          const err = new Error(
            `OVERRIDE_RELAX_FORBIDDEN: ${out.target}.limits.${k} 不能放宽（覆盖值 ${v} > 平台硬上限 ${base}）`
          );
          err.code = 'OVERRIDE_RELAX_FORBIDDEN';
          throw err;
        }
        out.limits[k] = v;
        if (k === 'title_max' && out.fields?.title) out.fields.title.max_len = v;
        if (k === 'body_max' && out.fields?.body_file) out.fields.body_file.max_len = v;
        if (k === 'body_max' && out.fields?.body) out.fields.body.max_len = v;
        if (k === 'images_max' && out.assets?.images) out.assets.images.max = v;
        if (k === 'tags_max' && out.fields?.tags) out.fields.tags.max_items = v;
      } else if (HIGHER_IS_STRICTER_LIMITS.includes(k)) {
        if (typeof base === 'number' && v < base) {
          const err = new Error(
            `OVERRIDE_RELAX_FORBIDDEN: ${out.target}.limits.${k} 不能放宽（覆盖值 ${v} < 平台下限 ${base}）`
          );
          err.code = 'OVERRIDE_RELAX_FORBIDDEN';
          throw err;
        }
        out.limits[k] = v;
        if (k === 'title_min' && out.fields?.title) out.fields.title.min_len = v;
        if (k === 'images_min' && out.assets?.images) out.assets.images.min = v;
      } else {
        out.limits[k] = v;
      }
    }
  }

  if (Array.isArray(targetOverride.recommended_explicit)) {
    for (const fk of targetOverride.recommended_explicit) {
      if (out.fields?.[fk] && out.fields[fk].status === 'optional' && out.fields[fk].required_tier === 'optional') {
        out.fields[fk].required_tier = 'recommended_explicit';
      }
    }
  }

  if (targetOverride.collection && out.fields?.collection && out.fields.collection.status !== 'unsupported') {
    out.fields.collection.default_hint = String(targetOverride.collection);
  }
  if (targetOverride.note) {
    out._override_note = String(targetOverride.note);
  }
  if (targetOverride.preferred_cover_aspect) {
    out._preferred_cover_aspect = String(targetOverride.preferred_cover_aspect);
  }
  return out;
}

/**
 * Count text length & validate character rules against target SSOT spec.
 */
export function countTextForTarget({
  targetId,
  field = 'body',
  text = '',
  schemasDir = DEFAULT_SCHEMAS_DIR,
} = {}) {
  const spec = getTargetSpec(targetId, { schemasDir });
  if (!spec) {
    return { ok: false, code: 'UNKNOWN_TARGET', error: `未知目标：${targetId}` };
  }
  const fName = String(field || 'body').trim();
  let fSpec = spec.fields?.[fName];
  if (!fSpec && fName === 'body') fSpec = spec.fields?.body_file;
  if (!fSpec && fName === 'title' && spec.fields?.short_title) fSpec = spec.fields.short_title;
  if (!fSpec && fName === 'digest' && spec.fields?.lead) fSpec = spec.fields.lead;

  const limitFallbackMap = {
    title: { max: spec.limits?.title_max, min: spec.limits?.title_min, unit: spec.limits?.title_unit },
    short_title: { max: spec.limits?.title_max, min: spec.limits?.title_min, unit: spec.limits?.title_unit },
    body: { max: spec.limits?.body_max, min: spec.limits?.body_min, unit: spec.limits?.body_unit },
    body_file: { max: spec.limits?.body_max, min: spec.limits?.body_min, unit: spec.limits?.body_unit },
    digest: { max: spec.limits?.digest_max, unit: spec.limits?.digest_unit },
  };
  const fb = limitFallbackMap[fName] || {};

  const unit = fSpec?.unit || fb.unit || 'code_points';
  const max = fSpec?.max_len ?? fb.max ?? null;
  const min = fSpec?.min_len ?? fb.min ?? null;
  const advisoryMaxBytes = fSpec?.advisory_max_bytes ?? (fName === 'body' || fName === 'body_file' ? spec.limits?.body_max_bytes_advisory ?? null : null);
  const patternForbidden = fSpec?.pattern_forbidden ?? null;
  const overflowBehavior = fSpec?.overflow_behavior || (max ? 'reject' : 'none');

  const raw = String(text ?? '');
  const current = measureText(raw, unit);
  const currentBytes = measureText(raw, 'utf8_bytes');
  const forbiddenCharsFound = patternForbidden ? findForbiddenChars(raw, patternForbidden) : [];
  const advisoryBytesExceeded = advisoryMaxBytes !== null ? currentBytes > advisoryMaxBytes : false;

  const overMax = max !== null && current > max;
  const underMin = min !== null && current < min;
  const hasForbidden = forbiddenCharsFound.length > 0;
  const ok = !(overMax && overflowBehavior !== 'warn_only') && !underMin && !hasForbidden;

  return {
    ok,
    code: ok ? 'COUNT_OK' : 'COUNT_EXCEEDED',
    target: spec.target,
    field: fName,
    unit,
    unit_label: unitLabel(unit),
    current,
    min,
    max,
    remaining: max !== null ? max - current : null,
    current_bytes: currentBytes,
    advisory_max_bytes: advisoryMaxBytes,
    advisory_bytes_exceeded: advisoryBytesExceeded,
    forbidden_chars_found: forbiddenCharsFound,
    overflow_behavior: overflowBehavior,
    ...(fSpec?.verified_status ? { verified_status: fSpec.verified_status } : {}),
  };
}

function parsePx(pxStr) {
  const m = String(pxStr || '').match(/^(\d+)x(\d+)$/i);
  return m ? { w: Number(m[1]), h: Number(m[2]), area: Number(m[1]) * Number(m[2]) } : null;
}

function intersectFormats(slotItems) {
  let acc = null;
  for (const it of slotItems) {
    const fmts = Array.isArray(it.slot.formats) ? it.slot.formats : null;
    if (!fmts || !fmts.length) continue;
    acc = acc ? acc.filter((f) => fmts.includes(f)) : [...fmts];
  }
  return acc || ['png', 'jpg', 'jpeg'];
}

function minMaxBytes(slotItems) {
  let minB = null;
  for (const it of slotItems) {
    if (Number.isFinite(it.slot.max_bytes) && it.slot.max_bytes > 0) {
      minB = minB === null ? it.slot.max_bytes : Math.min(minB, it.slot.max_bytes);
    }
  }
  return minB;
}

function pickRecommendedPx(ratio, slotItems) {
  let best = null;
  for (const it of slotItems) {
    if (it.slot.recommended_aspect !== ratio) continue;
    const p = parsePx(it.slot.recommended_px);
    if (p && (!best || p.area > best.area)) best = { str: it.slot.recommended_px, area: p.area };
  }
  return best?.str || RATIO_TO_DEFAULT_PX[ratio] || null;
}

/**
 * Compute minimal cover file set (greedy Set Cover) for requested targets & mode.
 */
export function solveCoverSet(specs, { mode = 'recommended' } = {}) {
  const candidates = [];

  for (const spec of specs) {
    const cs = getCoverSpec(spec);
    if (!cs || cs.mode === 'none') continue;
    for (const sl of cs.slots || []) {
      const tier = effectiveSlotTier(sl, spec);
      const isFollowAsset = cs.mode === 'follow_images' && ['images', 'cards', 'cover'].includes(sl.key);
      // In min mode only include hard-required cover slots (schema / runtime / page_form)
      if (mode === 'min') {
        if (!['schema', 'runtime', 'page_form'].includes(tier)) continue;
        if (isFollowAsset) continue;
      } else if (mode === 'recommended') {
        if (sl.slot_id === 'triple_covers' || sl.slot_id === 'header_image') continue;
        if (isFollowAsset && spec.platform !== 'xiaohongshu' && sl.key !== 'cover') continue;
        if (cs.mode === 'follow_images' && spec.target === 'douyin.image') continue;
      }
      const supported = (sl.supported_aspects || []).filter((a) => typeof a === 'string' && a.includes(':'));
      if (!supported.length) continue;
      const preferred =
        spec._preferred_cover_aspect && supported.includes(spec._preferred_cover_aspect)
          ? spec._preferred_cover_aspect
          : sl.recommended_aspect && supported.includes(sl.recommended_aspect)
            ? sl.recommended_aspect
            : supported[0];
      candidates.push({
        target: spec.target,
        spec,
        slot: sl,
        tier,
        supported,
        preferred,
        assignedKey: sl.key,
      });
    }
  }

  if (!candidates.length) {
    return { mode, count: 0, files: [], slot_assignments: {} };
  }

  // Full mode: one dedicated cover entry per distinct slot
  if (mode === 'full') {
    const files = candidates.map((c) => {
      const ratio = c.preferred;
      const safeTarget = c.target.replace(/\./g, '-');
      const file = `covers/${safeTarget}-${c.slot.slot_id}-${ratio.replace(':', 'x').replace('.', '')}.png`;
      return {
        file,
        aspect: ratio,
        recommended_px: pickRecommendedPx(ratio, [c]),
        formats: c.slot.formats || ['png', 'jpg', 'jpeg'],
        max_bytes: c.slot.max_bytes ?? null,
        covers: [{ target: c.target, slot_id: c.slot.slot_id, key: c.slot.key, label: c.slot.label, required_tier: c.tier }],
        ...(c.slot.crop_zones ? { crop_zones: c.slot.crop_zones } : {}),
        ...(c.slot.same_source_warning ? { same_source_warning: c.slot.same_source_warning } : {}),
        ...(c.slot.alias_warning ? { alias_warning: c.slot.alias_warning } : {}),
        ...(c.slot.verified_status === 'pending_live_verify' ? { verified_status: 'pending_live_verify' } : {}),
        ...(c.slot.note ? { note: c.slot.note } : {}),
      };
    });
    const slot_assignments = {};
    for (const f of files) {
      const cv = f.covers[0];
      slot_assignments[`${cv.target}:${cv.key}`] = f.file;
    }
    return { mode, count: files.length, files, slot_assignments };
  }

  // Greedy Set Cover for min / recommended modes
  const uncovered = new Set(candidates.map((_, i) => i));
  const chosen = [];

  while (uncovered.size > 0) {
    const ratioScores = new Map();
    for (const idx of uncovered) {
      const c = candidates[idx];
      for (const ratio of c.supported) {
        const list = ratioScores.get(ratio) || [];
        list.push(idx);
        ratioScores.set(ratio, list);
      }
    }

    let bestRatio = null;
    let bestCovered = [];
    let bestPrefCount = -1;
    let bestPrio = 999;

    for (const [ratio, idxs] of ratioScores.entries()) {
      const prefCount = idxs.filter((i) => candidates[i].preferred === ratio).length;
      const prio = ASPECT_PRIORITY.indexOf(ratio);
      const prioRank = prio === -1 ? 99 : prio;
      if (
        idxs.length > bestCovered.length ||
        (idxs.length === bestCovered.length && prefCount > bestPrefCount) ||
        (idxs.length === bestCovered.length && prefCount === bestPrefCount && prioRank < bestPrio)
      ) {
        bestRatio = ratio;
        bestCovered = idxs;
        bestPrefCount = prefCount;
        bestPrio = prioRank;
      }
    }

    const coveredItems = bestCovered.map((i) => candidates[i]);
    for (const i of bestCovered) uncovered.delete(i);

    const file = ASPECT_FILE_MAP[bestRatio] || `covers/cover-${bestRatio.replace(':', 'x').replace('.', '')}.png`;
    const cropZones = coveredItems.find((x) => x.slot.crop_zones)?.slot.crop_zones || null;
    const sameSourceWarnings = [...new Set(coveredItems.map((x) => x.slot.same_source_warning).filter(Boolean))];
    const aliasWarnings = [...new Set(coveredItems.map((x) => x.slot.alias_warning).filter(Boolean))];
    const pendingVerify = coveredItems.some((x) => x.slot.verified_status === 'pending_live_verify');
    const safeZoneNote =
      bestRatio === '9:16' ? '9:16 建议将关键视觉与标题置于居中 3:4 安全区（上下各留 12.5%）。' : null;

    const recMaxBytes = coveredItems.reduce(
      (acc, it) =>
        Number.isFinite(it.slot.recommended_max_bytes) && it.slot.recommended_max_bytes > 0
          ? (acc === null ? it.slot.recommended_max_bytes : Math.min(acc, it.slot.recommended_max_bytes))
          : acc,
      null
    );
    chosen.push({
      file,
      aspect: bestRatio,
      recommended_px: pickRecommendedPx(bestRatio, coveredItems),
      formats: intersectFormats(coveredItems),
      max_bytes: minMaxBytes(coveredItems),
      ...(recMaxBytes !== null ? { recommended_max_bytes: recMaxBytes } : {}),
      covers: coveredItems.map((it) => ({
        target: it.target,
        slot_id: it.slot.slot_id,
        key: it.slot.key,
        label: it.slot.label,
        required_tier: it.tier,
      })),
      ...(cropZones ? { crop_zones: cropZones } : {}),
      ...(sameSourceWarnings.length ? { same_source_warning: sameSourceWarnings.join('；') } : {}),
      ...(aliasWarnings.length ? { alias_warning: aliasWarnings.join('；') } : {}),
      ...(safeZoneNote ? { safe_zone_note: safeZoneNote } : {}),
      ...(pendingVerify ? { verified_status: 'pending_live_verify' } : {}),
    });
  }

  const slot_assignments = {};
  for (const f of chosen) {
    for (const cv of f.covers) {
      slot_assignments[`${cv.target}:${cv.key}`] = f.file;
    }
  }

  return { mode, count: chosen.length, files: chosen, slot_assignments };
}

function buildTitleSummary(specs) {
  const perTarget = [];
  let commonMax = null;
  let commonUnit = 'code_points';
  const limitingTargets = [];
  const forbiddenSet = new Set();

  for (const spec of specs) {
    const titleField = spec.fields?.short_title?.status !== 'unsupported' && spec.fields?.short_title
      ? spec.fields.short_title
      : spec.fields?.title?.status !== 'unsupported' && spec.fields?.title
        ? spec.fields.title
        : null;
    if (!titleField) {
      perTarget.push({ target: spec.target, has_title: false, max_len: null, min_len: null, unit: null, pattern_forbidden: null });
      continue;
    }
    const maxLen = titleField.max_len ?? spec.limits?.title_max ?? null;
    const minLen = titleField.min_len ?? spec.limits?.title_min ?? null;
    const unit = titleField.unit || spec.limits?.title_unit || 'code_points';
    const pat = titleField.pattern_forbidden || null;
    if (pat) {
      const chars = pat.replace(/^\[|\]$/g, '');
      for (const ch of chars) forbiddenSet.add(ch);
    }
    perTarget.push({
      target: spec.target,
      has_title: true,
      field: spec.fields?.short_title ? 'short_title' : 'title',
      required_tier: titleField.required_tier || 'optional',
      max_len: maxLen,
      min_len: minLen,
      unit,
      overflow_behavior: titleField.overflow_behavior || 'reject',
      pattern_forbidden: pat,
      ...(titleField.verified_status === 'pending_live_verify' ? { verified_status: 'pending_live_verify' } : {}),
    });
    if (typeof maxLen === 'number') {
      if (commonMax === null || maxLen < commonMax) {
        commonMax = maxLen;
        commonUnit = unit;
        limitingTargets.length = 0;
        limitingTargets.push(spec.target);
      } else if (maxLen === commonMax) {
        limitingTargets.push(spec.target);
      }
    }
  }

  return {
    common_max_len: commonMax,
    common_unit: commonUnit,
    limiting_targets: limitingTargets,
    common_forbidden_chars: [...forbiddenSet],
    per_target: perTarget,
  };
}

function buildBodySummary(specs) {
  const perTarget = [];
  let commonMax = null;
  let commonUnit = 'code_points';
  const limitingTargets = [];

  for (const spec of specs) {
    const bodyField = spec.fields?.body_file || spec.fields?.body || null;
    const maxLen = bodyField?.max_len ?? spec.limits?.body_max ?? null;
    const minLen = bodyField?.min_len ?? spec.limits?.body_min ?? null;
    const unit = bodyField?.unit || spec.limits?.body_unit || 'code_points';
    const advBytes = bodyField?.advisory_max_bytes ?? spec.limits?.body_max_bytes_advisory ?? null;
    perTarget.push({
      target: spec.target,
      max_len: maxLen,
      min_len: minLen,
      unit,
      advisory_max_bytes: advBytes,
      overflow_behavior: bodyField?.overflow_behavior || (maxLen ? 'reject' : 'none'),
    });
    if (typeof maxLen === 'number') {
      // Conservative comparable budget: x_weighted 280 ≈ 140 CJK code points
      const comparable = unit === 'x_weighted' ? Math.floor(maxLen / 2) : maxLen;
      const curBest = commonMax === null ? Infinity : (commonUnit === 'x_weighted' ? Math.floor(commonMax / 2) : commonMax);
      if (comparable < curBest) {
        commonMax = maxLen;
        commonUnit = unit;
        limitingTargets.length = 0;
        limitingTargets.push(spec.target);
      } else if (comparable === curBest) {
        limitingTargets.push(spec.target);
      }
    }
  }

  return {
    common_max_len: commonMax,
    common_unit: commonUnit,
    limiting_targets: limitingTargets,
    per_target: perTarget,
  };
}

function buildMediaIntersection(specs) {
  const warnings = [];
  const hasImageTargets = specs.some((s) => s.line === 'image' && s.assets?.images);
  const hasInlineTargets = specs.some((s) => s.assets?.inline_images);
  const hasVideoTargets = specs.some((s) => s.line === 'video' && s.assets?.video);

  let commonAlbumFormats = null;
  let commonAlbumMax = null;
  let albumGifAllowed = true;
  if (hasImageTargets) {
    for (const s of specs) {
      if (s.line !== 'image' || !s.assets?.images) continue;
      const fmts = s.assets.images.formats || [];
      if (fmts.length) {
        commonAlbumFormats = commonAlbumFormats ? commonAlbumFormats.filter((f) => fmts.includes(f)) : [...fmts];
      }
      if (Number.isFinite(s.assets.images.max)) {
        commonAlbumMax = commonAlbumMax === null ? s.assets.images.max : Math.min(commonAlbumMax, s.assets.images.max);
      }
      if (s.media_behaviors?.images?.gif_behavior === 'rejected') {
        albumGifAllowed = false;
      }
    }
    if (!albumGifAllowed && specs.some((s) => s.media_behaviors?.images?.gif_behavior === 'animated')) {
      warnings.push('所选图文平台同时包含禁 GIF 目标与支持 GIF 目标：通用母图集建议禁用 GIF（或仅对支持平台单独派生）。');
    }
  }

  let commonInlineMaxWidth = null;
  let commonInlineMaxBytes = null;
  let inlineTranscodeTargetBytes = null;
  let inlineStaticWebpRejected = false;
  let inlineMixedPngGifRejected = false;
  let inlineNativeUploadRequired = false;
  if (hasInlineTargets) {
    for (const s of specs) {
      const ib = s.media_behaviors?.inline_images;
      if (!ib) continue;
      if (Number.isFinite(ib.max_width)) {
        commonInlineMaxWidth = commonInlineMaxWidth === null ? ib.max_width : Math.min(commonInlineMaxWidth, ib.max_width);
      }
      if (Number.isFinite(ib.max_bytes)) {
        commonInlineMaxBytes = commonInlineMaxBytes === null ? ib.max_bytes : Math.min(commonInlineMaxBytes, ib.max_bytes);
      }
      if (Number.isFinite(ib.transcode_target_bytes)) {
        inlineTranscodeTargetBytes = inlineTranscodeTargetBytes === null ? ib.transcode_target_bytes : Math.min(inlineTranscodeTargetBytes, ib.transcode_target_bytes);
      }
      if (ib.static_webp_behavior === 'rejected') inlineStaticWebpRejected = true;
      if (ib.mixed_png_gif_behavior === 'rejected') inlineMixedPngGifRejected = true;
      if (ib.delivery === 'native_upload') inlineNativeUploadRequired = true;
    }
    if (inlineStaticWebpRejected || inlineNativeUploadRequired || commonInlineMaxBytes) {
      const parts = ['PNG/JPG'];
      if (commonInlineMaxBytes) parts.push(`API硬限≤${Math.round(commonInlineMaxBytes / 1024)}KB（建议目标≤${Math.round((inlineTranscodeTargetBytes || commonInlineMaxBytes) / 1000)}KB）`);
      if (commonInlineMaxWidth) parts.push(`宽≤${commonInlineMaxWidth}px`);
      if (inlineNativeUploadRequired) parts.push('须附同序本地副本');
      warnings.push(`通用长文插图最严建议：${parts.join('、')}。`);
    }
    if (inlineMixedPngGifRejected) {
      warnings.push('含微博长文：编辑器实测拒收 PNG+GIF 混排，建议统一转为 PNG。');
    }
  }

  let commonVideoFormats = null;
  let videoMinBytes = null;
  if (hasVideoTargets) {
    for (const s of specs) {
      if (s.line !== 'video' || !s.assets?.video) continue;
      const fmts = s.assets.video.formats || [];
      if (fmts.length) {
        commonVideoFormats = commonVideoFormats ? commonVideoFormats.filter((f) => fmts.includes(f)) : [...fmts];
      }
      if (Number.isFinite(s.assets.video.min_bytes)) {
        videoMinBytes = videoMinBytes === null ? s.assets.video.min_bytes : Math.max(videoMinBytes, s.assets.video.min_bytes);
      }
    }
  }

  if (specs.some((s) => s.target === 'x.post')) {
    warnings.push('x.post 图片（≤4）与视频（≤1）互斥；正文按 CJK×2 加权 ≤280 计量。');
  }
  if (specs.some((s) => s.automation === 'manual')) {
    warnings.push('包含小红书人工目标：零自动化、零 HTTP，仅做本地备料清单。');
  }

  return {
    album: hasImageTargets
      ? { formats: commonAlbumFormats, max_count: commonAlbumMax, gif_allowed: albumGifAllowed }
      : null,
    inline_images: hasInlineTargets
      ? {
          max_width: commonInlineMaxWidth,
          max_bytes: commonInlineMaxBytes,
          transcode_target_bytes: inlineTranscodeTargetBytes,
          static_webp_rejected: inlineStaticWebpRejected,
          mixed_png_gif_rejected: inlineMixedPngGifRejected,
          native_upload_required: inlineNativeUploadRequired,
        }
      : null,
    video: hasVideoTargets
      ? { formats: commonVideoFormats, min_bytes: videoMinBytes }
      : null,
    warnings,
  };
}

function aggregateFieldsByTier(specs) {
  const keys = [
    'required_schema',
    'required_runtime',
    'required_page_form',
    'conditional',
    'recommended_explicit',
    'forbidden_write',
  ];
  const out = Object.fromEntries(keys.map((k) => [k, []]));
  for (const spec of specs) {
    const b = bucketFields(spec);
    for (const k of keys) {
      for (const item of b[k]) {
        out[k].push({ target: spec.target, ...item });
      }
    }
  }
  return out;
}

/**
 * Dynamically emit a v2 publish.json skeleton driven strictly by SSOT & solved cover set.
 */
export function buildBundleFromPrep(plan, specs, { outPath = 'publish.json' } = {}) {
  const targets = {};
  const assignments = plan.covers?.slot_assignments || {};

  for (const spec of specs) {
    const tid = spec.target;
    const fSpec = spec.fields || {};
    const aSpec = spec.assets || {};
    const fields = {};
    const assets = {};

    // Title / short_title driven by SSOT required_tier & line
    const needsTitle =
      fSpec.title?.required_tier === 'schema' ||
      fSpec.title?.required_tier === 'runtime' ||
      (spec.line === 'longform' && fSpec.title && fSpec.title.status !== 'unsupported');
    if (needsTitle) {
      const maxLen = fSpec.title?.max_len || 30;
      fields.title = 'Sample Title'.slice(0, maxLen);
    }
    if (fSpec.short_title?.required_tier === 'runtime' || fSpec.short_title?.required_tier === 'schema') {
      const maxLen = fSpec.short_title?.max_len || 16;
      fields.short_title = 'Sample Title'.slice(0, maxLen);
    }

    // Runtime-required tags
    if (fSpec.tags?.required_tier === 'runtime' || fSpec.tags?.required_tier === 'schema') {
      fields.tags = ['Sample'];
    }

    // Body
    if (fSpec.body || fSpec.body_file) {
      fields.body =
        spec.line === 'longform'
          ? 'Sample draft content for stateless preview. '.repeat(20).trim()
          : 'Sample post text for stateless review.';
    }

    // Safe privacy default for YouTube API review channel
    if (fSpec.privacy_status?.enum?.includes('private')) {
      fields.privacy_status = 'private';
    }

    // Required assets
    for (const [ak, av] of Object.entries(aSpec)) {
      if (!isAssetSlotKey(ak) || av?.status !== 'required') continue;
      if (ak === 'images') assets.images = ['media/img-01.png'];
      else if (ak === 'video') assets.video = 'media/clip.mp4';
      else assets[ak] = av.type === 'string[]' ? [`media/${ak}-01.${av.formats?.[0] || 'png'}`] : `media/${ak}.${av.formats?.[0] || 'png'}`;
    }

    // Wire solved cover slots from cover_spec (shared filenames!)
    const cs = getCoverSpec(spec);
    for (const sl of cs?.slots || []) {
      const assigned = assignments[`${tid}:${sl.key}`];
      if (!assigned) continue;
      if (!isAssetSlotKey(sl.key) || !aSpec[sl.key]) continue;
      if (aSpec[sl.key].status === 'required') continue; // images/cards already wired
      assets[sl.key] = assigned;
    }

    const entry = { enabled: true, fields };
    if (Object.keys(assets).length > 0) entry.assets = assets;
    targets[tid] = entry;
  }

  const doc = {
    schema_version: '2.0',
    common: {},
    targets,
  };

  const absOut = path.resolve(String(outPath || 'publish.json'));
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, JSON.stringify(doc, null, 2) + '\n', 'utf8');

  const requiredFiles = Object.entries(doc.targets).flatMap(([target, entry]) =>
    Object.entries(entry.assets || {}).flatMap(([key, files]) =>
      [files].flat().map((file) => ({
        target,
        field_path: `targets.${target}.assets.${key}`,
        file,
        present: fs.existsSync(path.resolve(path.dirname(absOut), file)),
      }))
    )
  );

  return { outPath: absOut, targets: Object.keys(doc.targets), required_files: requiredFiles, doc };
}

/**
 * Main offline prep planner: computes title/body/cover/media/fields across multiple targets.
 */
export function planPrep({
  targets,
  mode = 'recommended',
  override = null,
  emitBundle = null,
  schemasDir = DEFAULT_SCHEMAS_DIR,
} = {}) {
  const normMode = String(mode || 'recommended').trim().toLowerCase();
  if (!VALID_MODES.has(normMode)) {
    throw new Error(`Invalid --mode "${mode}" (expected: min | recommended | full)`);
  }

  const allSpecs = loadTargetSpecs({ schemasDir });
  const ids = (Array.isArray(targets) ? targets : String(targets || '').split(','))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) {
    throw new Error('At least one target id is required (--targets <csv>)');
  }

  const unknown = uniqueIds.filter((id) => !allSpecs.has(id));
  if (unknown.length) {
    const err = new Error(`未知目标：${unknown.join(', ')}`);
    err.code = 'UNKNOWN_TARGET';
    err.unknown_targets = unknown;
    throw err;
  }

  const overrideTargets = override?.targets || {};
  const specs = uniqueIds.map((id) => {
    const raw = allSpecs.get(id);
    return overrideTargets[id] ? applyOverrideGuard(raw, overrideTargets[id]) : raw;
  });

  const covers = solveCoverSet(specs, { mode: normMode });
  const titleRule = buildTitleSummary(specs);
  const bodyRule = buildBodySummary(specs);
  const mediaIntersection = buildMediaIntersection(specs);
  const fieldsByTier = aggregateFieldsByTier(specs);

  const tagsFormats = specs
    .map((s) => {
      const f = s.fields?.tags || s.fields?.topics;
      if (!f || f.status === 'unsupported') return null;
      return {
        target: s.target,
        field: s.fields?.tags ? 'tags' : 'topics',
        style: f.tags_format?.style || 'hash',
        example: f.tags_format?.example || '#话题',
        no_spaces: Boolean(f.tags_format?.no_spaces),
        max_items: f.max_items ?? s.limits?.tags_max ?? null,
        ...(f.total_max_chars || f.total_chars_max ? { total_max_chars: f.total_max_chars || f.total_chars_max } : {}),
        ...(f.verified_status === 'pending_live_verify' ? { verified_status: 'pending_live_verify' } : {}),
      };
    })
    .filter(Boolean);

  const pendingLiveVerify = specs.flatMap((s) => collectPendingItems(s));

  const plan = {
    ok: true,
    code: 'PREP_OK',
    mode: normMode,
    targets: uniqueIds,
    ...(override?.label ? { profile_label: String(override.label) } : {}),
    skipped_targets: Array.isArray(override?.skipped_targets) ? override.skipped_targets : [],
    title_rule: titleRule,
    body_rule: bodyRule,
    covers,
    media_intersection: mediaIntersection,
    fields_by_tier: fieldsByTier,
    tags_formats: tagsFormats,
    pending_live_verify: pendingLiveVerify,
  };

  if (emitBundle) {
    plan.emit_bundle = buildBundleFromPrep(plan, specs, { outPath: emitBundle });
  }

  return plan;
}

/**
 * Render a prep plan as clean, compact Chinese Markdown.
 */
export function formatPrepMarkdown(plan) {
  const lines = [];
  lines.push(`# 上游备料清单${plan.profile_label ? `（${plan.profile_label}）` : ''}`);
  lines.push('');
  lines.push(`- **目标列表**（${plan.targets.length} 个）：${plan.targets.map((t) => `\`${t}\``).join('、')}`);
  lines.push(`- **封面模式**：\`${plan.mode}\`｜**需备封面**：${plan.covers.count} 张`);
  if (plan.skipped_targets?.length) {
    lines.push(
      `- **已跳过/停发**：${plan.skipped_targets.map((s) => `\`${s.target || s.key}\`（${s.reason || 'disabled'}）`).join('、')}`
    );
  }
  lines.push('');

  // Title rules
  lines.push('## 1. 标题规则');
  if (plan.title_rule.common_max_len !== null) {
    const forb = plan.title_rule.common_forbidden_chars.length
      ? `；禁含 \`${plan.title_rule.common_forbidden_chars.join('')}\``
      : '';
    lines.push(
      `- **最严公共上限**：≤ **${plan.title_rule.common_max_len}** ${unitLabel(plan.title_rule.common_unit)}（受限于 ${plan.title_rule.limiting_targets.map((t) => `\`${t}\``).join('、')}${forb}）`
    );
  }
  lines.push('');
  lines.push('| Target | 标题字段 | 上限 | 单位 | 超限行为 | 备注 |');
  lines.push('|---|---|---:|---|---|---|');
  for (const r of plan.title_rule.per_target) {
    if (!r.has_title) {
      lines.push(`| \`${r.target}\` | — | — | — | 无独立标题 | — |`);
      continue;
    }
    const minStr = r.min_len ? `${r.min_len}~` : '';
    const maxStr = r.max_len !== null ? `${minStr}${r.max_len}` : '无上限';
    const noteParts = [];
    if (r.pattern_forbidden) noteParts.push(`禁 \`${r.pattern_forbidden}\``);
    if (r.verified_status === 'pending_live_verify') noteParts.push('待实机核验');
    lines.push(`| \`${r.target}\` | \`${r.field}\` | ${maxStr} | \`${r.unit}\` | \`${r.overflow_behavior}\` | ${noteParts.join('；') || '—'} |`);
  }
  lines.push('');

  // Covers
  lines.push('## 2. 封面最小出图集');
  if (!plan.covers.files.length) {
    lines.push('- 无需独立封面文件。');
  } else {
    lines.push('| 建议文件名 | 比例 | 推荐像素 | 格式 | 大小上限 | 覆盖目标 / 槽位 | 提示 |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const f of plan.covers.files) {
      const cov = f.covers.map((c) => `\`${c.target}\`(${c.label}/${c.required_tier})`).join(' + ');
      const maxStr = f.max_bytes
        ? `≤${Math.round(f.max_bytes / 1024)}KB${f.recommended_max_bytes ? `（兼容≤${Math.round(f.recommended_max_bytes / 1024)}KB）` : ''}`
        : '—';
      const tips = [
        f.crop_zones ? `双区裁切: ${f.crop_zones.map((z) => `${z.position} ${z.ratio}`).join(' + ')}` : '',
        f.same_source_warning || '',
        f.alias_warning || '',
        f.safe_zone_note || '',
        f.verified_status === 'pending_live_verify' ? '待实机核验' : '',
      ].filter(Boolean).join('；');
      lines.push(`| \`${f.file}\` | **${f.aspect}** | ${f.recommended_px || '—'} | ${f.formats.join('/')} | ${maxStr} | ${cov} | ${tips || '—'} |`);
    }
  }
  lines.push('');

  // Media warnings
  if (plan.media_intersection.warnings.length) {
    lines.push('## 3. 媒体与格式红线');
    for (const w of plan.media_intersection.warnings) lines.push(`- ${w}`);
    lines.push('');
  }

  // Tags
  if (plan.tags_formats.length) {
    lines.push('## 4. 话题标签格式');
    for (const t of plan.tags_formats) {
      const extra = [
        t.max_items ? `≤${t.max_items} 个` : '',
        t.no_spaces ? '禁含空格' : '',
        t.total_max_chars ? `总字符≤${t.total_max_chars}（含逗号/空格+2引号）` : '',
        t.verified_status === 'pending_live_verify' ? '待实机核验' : '',
      ].filter(Boolean).join('，');
      lines.push(`- \`${t.target}\`（\`${t.field}\`）：\`${t.example}\`（${extra || t.style}）`);
    }
    lines.push('');
  }

  // Tiered fields
  lines.push('## 5. 分级字段清单');
  const tierLabels = [
    ['required_schema', 'Schema 硬必填'],
    ['required_runtime', '运行时硬拦'],
    ['required_page_form', '页面标星必填'],
    ['conditional', '条件必填'],
    ['recommended_explicit', '建议显式声明（合规/治理）'],
  ];
  for (const [key, label] of tierLabels) {
    const items = plan.fields_by_tier[key] || [];
    if (!items.length) continue;
    lines.push(`- **${label}**：${items.map((x) => `\`${x.target}.${x.field || x.asset}\``).join('、')}`);
  }
  lines.push('');

  // Pending live verify
  if (plan.pending_live_verify.length) {
    lines.push('## 6. 待实机核验提醒');
    for (const p of plan.pending_live_verify) {
      lines.push(`- \`${p.target}\`（\`${p.scope}\`）：${p.detail}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
