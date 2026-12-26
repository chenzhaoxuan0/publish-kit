// 06_tools/lib/bundle-compiler.mjs — Compiles validated bundle + source policy into one canonical Plan

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { getTargetSpec, DEFAULT_SCHEMAS_DIR, DEFAULT_SOURCES_PATH } from './schema-loader.mjs';
import { labelOf, getPlatformSpec } from './registry.mjs';
import { isRetired } from '../../lib/platforms.mjs';
import { matchCatalogOption } from './catalog.mjs';
import { readAllActiveLedgers } from './ledger-core.mjs';
import { convertLongformMarkdownBody } from './materialize.mjs';
import { resolveXTransport } from '../../platforms/x-post.mjs';

const VALID_MODES = new Set(['review', 'draft', 'auto']);

/**
 * Resolve managed source configuration ONLY by trusted sourceId or verified upstream root path.
 * Never grants managed authority from bundle `project` string.
 */
export function resolveTrustedSource({
  sourceId = '',
  bundleRoot = '',
  sourcesPath = DEFAULT_SOURCES_PATH,
} = {}) {
  const doc = fs.existsSync(sourcesPath)
    ? YAML.parse(fs.readFileSync(sourcesPath, 'utf8')) || { sources: [] }
    : { sources: [] };
  const sources = doc.sources || [];

  if (sourceId) {
    const hit = sources.find((s) => s && s.id === sourceId);
    if (!hit) return { managed: false, sourceCfg: null, reason: `sources.yaml 中未找到源 "${sourceId}"` };
    return { managed: true, sourceCfg: hit, sourceId: hit.id };
  }

  if (bundleRoot) {
    const normRoot = path.resolve(bundleRoot).replace(/\\/g, '/').toLowerCase();
    for (const s of sources) {
      if (!s || !s.path || s.status === 'excluded') continue;
      const sRoot = path.resolve(s.path).replace(/\\/g, '/').toLowerCase();
      if (normRoot === sRoot || normRoot.startsWith(sRoot.endsWith('/') ? sRoot : sRoot + '/')) {
        return { managed: true, sourceCfg: s, sourceId: s.id };
      }
    }
  }

  return { managed: false, sourceCfg: null, sourceId: 'external' };
}

/**
 * Compute collision-safe delivery ID (retains content_id if uncollided, else prefixes source_id).
 */
export function resolveDeliveryId(sourceId, contentId, { ledgersDir } = {}) {
  const base = String(contentId || '').trim();
  const src = String(sourceId || 'external').trim();
  try {
    const all = readAllActiveLedgers({ ledgersDir });
    for (const { source, doc } of all) {
      if (source === src) continue;
      if ((doc.deliveries || []).some((d) => d.delivery === base)) {
        return `${src}__${base}`.replace(/[\\/:*?"<>|]/g, '_');
      }
    }
  } catch {
    /* ignore */
  }
  return base;
}

/**
 * Compile validated bundle + CLI flags + trusted source policy into one canonical Plan.
 */
export function compileExecutionPlan({
  validation,
  sourceAuth,
  requestedTargets = null,
  requestedMode = 'review',
  ledgersDir,
  schemasDir = DEFAULT_SCHEMAS_DIR,
  catalog = null,
} = {}) {
  const mode = String(requestedMode || 'review').trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    return {
      ok: false,
      code: 'INVALID_ARGS',
      error: `--mode 只支持 review | draft | auto（收到 "${requestedMode}"）`,
    };
  }

  const managed = Boolean(sourceAuth?.managed && sourceAuth?.sourceCfg);
  const sourceCfg = sourceAuth?.sourceCfg || null;
  const sourceId = managed ? sourceCfg.id : 'external';
  const contentId = validation.content_id;
  const deliveryId = resolveDeliveryId(sourceId, contentId, { ledgersDir });

  const filterSet =
    Array.isArray(requestedTargets) && requestedTargets.length
      ? new Set(requestedTargets.map((s) => String(s).trim()).filter(Boolean))
      : null;

  const planSlots = [];
  const manualSlots = [];
  const blockedSlots = [];
  const excludedTargets = [];

  for (const [targetId, tVal] of Object.entries(validation.targets || {})) {
    if (filterSet && !filterSet.has(targetId)) continue;
    const spec = getTargetSpec(targetId, { schemasDir });
    if (!spec) {
      blockedSlots.push({ target: targetId, slot: targetId, reason: `未知目标 ${targetId}` });
      continue;
    }

    if (tVal.enabled === false) {
      excludedTargets.push({ target: targetId, reason: tVal.exclude_reason || 'disabled in bundle' });
      continue;
    }

    const legacySlot = spec.legacy_slot || targetId;
    if (isRetired(spec.platform) || isRetired(legacySlot)) {
      blockedSlots.push({ target: targetId, slot: legacySlot, reason: `平台已下线 (${spec.platform})` });
      continue;
    }

    if (!tVal.ok) {
      const msg = (tVal.errors || []).map((e) => `${e.field_path}: ${e.fix_hint || e.rule}`).join('；');
      blockedSlots.push({ target: targetId, slot: legacySlot, reason: msg || '校验未通过' });
      continue;
    }

    // Managed source target authorization check
    let srcPlatform = null;
    if (managed) {
      srcPlatform = (sourceCfg.platforms || []).find(
        (p) =>
          (p.slot || p.key) === legacySlot ||
          (p.key === spec.platform && (p.line || 'image') === spec.line)
      );
      if (!srcPlatform) {
        blockedSlots.push({
          target: targetId,
          slot: legacySlot,
          reason: `目标 ${targetId} 不在受管源 "${sourceId}" 的 sources.yaml 计划内（禁止越权开启）`,
        });
        continue;
      }
    }

    // Catalog exact-match pre-execution check (when catalog has entries)
    if (catalog) {
      for (const fk of ['collection', 'category', 'field']) {
        const val = tVal.merged_fields?.[fk];
        if (!val) continue;
        const cm = matchCatalogOption({
          catalog,
          platform: spec.platform,
          format: spec.format,
          transport: spec.default_transport,
          field: fk,
          value: val,
        });
        if (!cm.ok) {
          blockedSlots.push({ target: targetId, slot: legacySlot, reason: cm.error });
          srcPlatform = null; // marker
          break;
        }
      }
      if (blockedSlots.some((b) => b.target === targetId)) continue;
    }

    // Xiaohongshu hard split BEFORE driver selection
    if (spec.automation === 'manual' || spec.platform === 'xiaohongshu') {
      manualSlots.push({
        target: targetId,
        slot: legacySlot,
        key: legacySlot,
        platform: spec.platform,
        line: spec.line,
        label: labelOf(legacySlot, spec.line),
        automation: 'manual',
        transport: 'none',
        requested_mode: mode,
        endpoint: 'manual_handoff',
        assets: tVal.assets,
        fields: tVal.merged_fields,
        field_sources: tVal.field_sources,
      });
      continue;
    }

    // Effective mode & endpoint resolution (always pick more conservative of CLI & source)
    const supportedEndpoints = spec.endpoints || ['handoff'];
    const canDraft = supportedEndpoints.includes('draft');
    const canAutoPublish = supportedEndpoints.includes('auto_publish');
    const sourceAllowsAuto = Boolean(managed && srcPlatform?.auto_publish === true);

    if (mode === 'draft' && !canDraft) {
      blockedSlots.push({
        target: targetId,
        slot: legacySlot,
        code: 'UNSUPPORTED_MODE',
        reason: `UNSUPPORTED_MODE: 目标 ${targetId} 不支持可核验草稿通道（禁止静默切到浏览器填单）`,
      });
      continue;
    }

    let endpoint = canDraft ? 'draft' : 'handoff';
    let downgradeReason = '';
    if (mode === 'auto') {
      if (sourceAllowsAuto && canAutoPublish) {
        endpoint = 'auto_publish';
      } else {
        downgradeReason = !managed
          ? 'external bundle has no auto_publish authority -> review endpoint'
          : !sourceAllowsAuto
            ? `source ${sourceId}/${legacySlot} auto_publish!=true -> review endpoint`
            : `target ${targetId} does not support auto_publish -> ${endpoint}`;
      }
    }

    // Select transport once (wechat.article API vs browser fallback; x.post browser default / optional API v2)
    let transport = spec.default_transport || 'ego-lite';
    let script = spec.script || '';
    let sideEffectNote = '';
    if (targetId === 'x.post') {
      const xMode = resolveXTransport({ fields: tVal.merged_fields, env: process.env });
      if (xMode === 'api') {
        transport = 'api';
        script = spec.fallback_script || 'platforms/x-post.mjs';
        endpoint = mode === 'auto' && sourceAllowsAuto && canAutoPublish ? 'auto_publish' : 'draft';
        sideEffectNote =
          endpoint === 'auto_publish'
            ? '允许自动提交发布'
            : 'API 仅生成请求预览（dry-run，不发帖、零副作用）';
      } else {
        transport = 'ego-lite';
        script = spec.script || 'platforms/x-post-browser.mjs';
        endpoint = 'handoff';
        downgradeReason =
          mode === 'auto'
            ? 'x.post default browser transport stops before Post (zero API cost)'
            : downgradeReason;
        sideEffectNote = '浏览器填单并停在发帖前交人（零 API 成本，绝不自动点击发帖）';
      }
    } else if (targetId === 'wechat.article') {
      const bodyRel = String(tVal.merged_fields?.body_file || '');
      const inlineBody = typeof tVal.merged_fields?.body === 'string' ? tVal.merged_fields.body : '';
      const bodyAbs = bodyRel ? path.join(validation.bundle_root, bodyRel) : '';
      let bodyLen = 0;
      if (bodyAbs && fs.existsSync(bodyAbs)) {
        if (/\.(md|markdown)$/i.test(bodyAbs)) {
          try {
            const conv = convertLongformMarkdownBody({
              srcAbs: bodyAbs,
              targetId,
              title: tVal.merged_fields?.title || '',
            });
            bodyLen = conv.converted ? conv.chars : [...fs.readFileSync(bodyAbs, 'utf8')].length;
          } catch {
            bodyLen = [...fs.readFileSync(bodyAbs, 'utf8')].length;
          }
        } else {
          bodyLen = [...fs.readFileSync(bodyAbs, 'utf8')].length;
        }
      } else if (inlineBody) {
        bodyLen = [...inlineBody].length;
      }
      const needsBrowser =
        bodyLen > (spec.degrade_char_limit || 20000) ||
        Boolean(tVal.merged_fields?.collection) ||
        Boolean(tVal.merged_fields?.claim_source) ||
        Boolean(tVal.merged_fields?.original) ||
        tVal.merged_fields?.ai_generated !== undefined;
      if (needsBrowser) {
        if (mode === 'draft') {
          blockedSlots.push({
            target: targetId,
            slot: legacySlot,
            code: 'UNSUPPORTED_MODE',
            reason: 'UNSUPPORTED_MODE: wechat.article 当前正文或字段需走网页通道，不支持 --mode draft',
          });
          continue;
        }
        transport = 'ego-lite';
        script = spec.fallback_script || 'platforms/wechat-article-browser.mjs';
        endpoint = 'handoff';
      } else {
        transport = 'api';
        endpoint = 'draft';
      }
    }

    const regSpec = getPlatformSpec(legacySlot, spec.line);
    const inputDigest = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          content_id: contentId,
          revision: validation.revision,
          target: targetId,
          endpoint,
          fields: tVal.merged_fields,
          bundle_digest: validation.bundle_digest,
        })
      )
      .digest('hex')
      .slice(0, 16);

    planSlots.push({
      target: targetId,
      slot: legacySlot,
      key: legacySlot,
      platform: spec.platform,
      format: spec.format,
      line: spec.line,
      label: labelOf(legacySlot, spec.line),
      automation: 'auto',
      transport,
      isApi: transport === 'api',
      script,
      requested_mode: mode,
      endpoint,
      auto_publish: endpoint === 'auto_publish',
      downgrade_reason: downgradeReason,
      side_effect_note:
        sideEffectNote ||
        (endpoint === 'auto_publish'
          ? '允许自动提交发布'
          : targetId === 'x.post'
            ? '浏览器填单并停在发帖前交人（零 API 成本，绝不自动点击发帖）'
            : targetId === 'youtube.video'
              ? 'API 上传视频至 YouTube 私密态（YouTube Data API v3，强制 privacyStatus=private，不公开）'
              : endpoint === 'draft'
                ? 'API 真实草稿写入（公众号草稿箱，不群发）'
                : '浏览器填单并交人（不点发布）'),
      measured: spec.measured ?? regSpec?.measured ?? 60,
      exclusive: Boolean(regSpec?.exclusive),
      assets: tVal.assets,
      fields: tVal.merged_fields,
      field_sources: tVal.field_sources,
      input_digest: inputDigest,
    });
  }

  const effectiveEndpoints = {};
  for (const s of [...planSlots, ...manualSlots]) {
    effectiveEndpoints[s.target] = {
      slot: s.slot,
      transport: s.transport,
      endpoint: s.endpoint,
      ...(s.downgrade_reason ? { downgrade_reason: s.downgrade_reason } : {}),
    };
  }

  return {
    ok: blockedSlots.length === 0 || planSlots.length > 0 || manualSlots.length > 0,
    code: blockedSlots.length > 0 && !planSlots.length && !manualSlots.length ? 'PLAN_BLOCKED' : 'PLAN_OK',
    schema_version: validation.schema_version,
    source_id: sourceId,
    managed,
    content_id: contentId,
    revision: validation.revision,
    delivery_id: deliveryId,
    bundle_root: validation.bundle_root,
    bundle_digest: validation.bundle_digest,
    requested_mode: mode,
    effective_endpoints: effectiveEndpoints,
    plan_slots: planSlots,
    manual_slots: manualSlots,
    blocked_slots: blockedSlots,
    excluded_targets: excludedTargets,
  };
}
