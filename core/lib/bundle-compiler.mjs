// 06_tools/lib/bundle-compiler.mjs — Compiles validated bundle + source policy into one canonical Plan

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import YAML from 'yaml';
import { getTargetSpec, DEFAULT_SCHEMAS_DIR, DEFAULT_SOURCES_PATH, WORKSPACE } from './schema-loader.mjs';
import { labelOf, getPlatformSpec, primaryCoverRoles } from './registry.mjs';
import { isRetired } from '../../lib/platforms.mjs';
import { matchCatalogOption } from './catalog.mjs';
import { readAllActiveLedgers } from './ledger-core.mjs';
import { prepareBundleBody, stagedImageName } from './materialize.mjs';
import { runPreflight } from './preflight-engine.mjs';
import { chromeTaskError, inspectChrome } from './chrome-preflight.mjs';
import { decideLongformChannel } from '../longform-channel.mjs';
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
  requestedMode,
  browser = process.env.PUBLISH_KIT_BROWSER ?? 'ego-lite',
  chromeProfile,
  checkChromeInstallation,
  stateless = false,
  ledgersDir,
  schemasDir = DEFAULT_SCHEMAS_DIR,
  catalog = null,
} = {}) {
  // API and EgoLite keep their default. Chrome requires an explicit review choice.
  const explicitMode = String(requestedMode ?? '').trim().toLowerCase();
  const mode = explicitMode || 'review';
  if (!['ego-lite', 'chrome'].includes(browser)) {
    return { ok: false, code: 'INVALID_ARGS', error: '--browser 只支持 ego-lite 或 chrome。' };
  }
  let chromeCheck;
  if (chromeProfile !== undefined && (browser !== 'chrome' || typeof chromeProfile !== 'string' || !path.isAbsolute(chromeProfile))) {
    return { ok: false, code: 'INVALID_ARGS', error: '--chrome-profile 只接受与 --browser chrome 配套的专用绝对路径。' };
  }
  if (!VALID_MODES.has(mode)) {
    return {
      ok: false,
      code: 'INVALID_ARGS',
      error: '--mode 只支持 review | draft | auto。' + (browser === 'chrome' ? 'Chrome 浏览器目标请指定 --mode review。' : ''),
    };
  }

  const managed = Boolean(sourceAuth?.managed && sourceAuth?.sourceCfg);
  const sourceCfg = sourceAuth?.sourceCfg || null;
  const sourceId = managed ? sourceCfg.id : 'external';
  const contentId = validation.content_id;
  const deliveryId = stateless ? contentId : resolveDeliveryId(sourceId, contentId, { ledgersDir });

  const filterSet =
    Array.isArray(requestedTargets) && requestedTargets.length
      ? new Set(requestedTargets.map((s) => String(s).trim()).filter(Boolean))
      : null;

  const planSlots = [];
  const manualSlots = [];
  const blockedSlots = [];
  const excludedTargets = [];
  const issues = [...(validation.issues || [])];
  for (const issue of issues) {
    if (issue.severity !== 'error' || ['_bundle', '_common'].includes(issue.target)) continue;
    if (!Object.hasOwn(validation.targets || {}, issue.target) || validation.targets[issue.target].enabled === false) {
      blockedSlots.push({ target: issue.target, slot: issue.target, reason: issue.field_path + ': ' + issue.fix_hint });
    }
  }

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

    if (mode === 'draft' && !canDraft && !(browser === 'chrome' && spec.default_transport === 'ego-lite')) {
      blockedSlots.push({
        target: targetId,
        slot: legacySlot,
        code: 'UNSUPPORTED_MODE',
        reason: `UNSUPPORTED_MODE: 目标 ${targetId} 不支持 --mode draft 可核验草稿通道，请改用 --mode review 人工交接。`,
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

    const fields = tVal.merged_fields;
    const assets = tVal.assets || {};
    const failures = [];
    const fail = (field, rule, hint) => {
      const field_path = field.startsWith('--') ? field : 'targets.' + targetId + '.' + field;
      issues.push({ target: targetId, field_path, rule, severity: 'error', fix_hint: hint });
      failures.push(field_path + ': ' + hint);
    };
    let preparedBody;
    try {
      preparedBody = prepareBundleBody({ root: validation.bundle_root, target: targetId, slot: legacySlot, line: spec.line, fields, assets });
    } catch (e) {
      fail('fields.body_file', 'body_prepare_failed', String(fields.body_file || '') + ' ' + e.message);
      blockedSlots.push({ target: targetId, slot: legacySlot, reason: failures.join('；') });
      continue;
    }
    // Select transport once, using the body that will actually be staged.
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
        if (mode === 'draft' && browser !== 'chrome') {
          blockedSlots.push({ target: targetId, slot: legacySlot, code: 'UNSUPPORTED_MODE',
            reason: 'X 浏览器通道只能交接，不能用 --mode draft。' });
          continue;
        }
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
      const route = decideLongformChannel({
        key: legacySlot, fields, bodyText: preparedBody?.text, apiMax: spec.degrade_char_limit,
      });
      if (route.channel === 'browser') {
        downgradeReason = route.reason;
        if (mode === 'draft' && browser !== 'chrome') {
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
        if (!assets.cover) issues.push({
          target: targetId, field_path: 'targets.wechat.article.assets.cover', rule: 'browser_cover_handoff',
          severity: 'warning', fix_hint: '公众号网页通道未提供封面，请在交接页手动选择或上传。',
        });
      } else {
        transport = 'api';
        endpoint = 'draft';
      }
    }

    if (!script || !fs.existsSync(path.join(WORKSPACE, script))) {
      blockedSlots.push({ target: targetId, slot: legacySlot, transport, endpoint, code: 'DRIVER_MISSING',
        reason: '缺少目标驱动 ' + (script || targetId) + '，请检查安装目录。' });
      continue;
    }
    if (transport === 'ego-lite' && browser === 'chrome') {
      transport = 'chrome';
      const check = (explicitMode === 'review' && chromeTaskError({ scriptPath: path.join(WORKSPACE, script), target: targetId,
        fields, endpoint, mode })) || (chromeCheck ??= inspectChrome({ chromeProfile, mode: explicitMode, checkInstallation: checkChromeInstallation }));
      if (check.issues) {
        for (const issue of check.issues) fail(issue.field_path, issue.rule, issue.fix_hint);
      } else if (!check.ok) {
        const field = check.code.startsWith('CHROME_PROFILE_') ? '--chrome-profile' : '--browser';
        fail(field, check.code, check.hint);
      }
      sideEffectNote = '专属 Chrome 仅 review 填单并人工交接，可能上传素材或写入草稿，不点击发布。';
    }
    const primary = primaryCoverRoles(legacySlot, transport);
    if (primary.length && !primary.some((role) => assets[role]?.path)) {
      fail('assets.' + primary[0], 'missing_required_cover', targetId === 'wechat.article'
        ? '公众号 API 草稿必须提供 assets.cover，例如 media/cover.png，正文插图不能替代封面。'
        : targetId === 'zhihu.video'
        ? '知乎视频主封面请用 assets.cover，例如 media/cover-16x9.png。旧字段 assets.cover_3x4 同样要求横版 16:9。'
        : '请提供主封面 ' + primary.map((name) => 'assets.' + name).join(' 或 ') + '，例如 media/' + primary[0] + '.png。');
    }
    if (targetId === 'bilibili.video' && !(Array.isArray(fields.tags) && fields.tags.some((tag) => typeof tag === 'string' && tag.trim()))) {
      fail('fields.tags', 'missing_required_field', 'B 站视频驱动需要至少一个非空标签。');
    }
    if (['bilibili.video', 'shipinhao.video'].includes(targetId) && !fields.short_title && !fields.title) {
      fail(targetId === 'shipinhao.video' ? 'fields.short_title' : 'fields.title', 'missing_required_field',
        targetId === 'shipinhao.video' ? '请提供视频号短标题 short_title 或 title。' : '请提供 B 站稿件标题 title。');
    }
    if (targetId === 'x.post' && !preparedBody && !assets.images?.length && !assets.video && !fields.thread?.length) {
      fail('fields.body', 'empty_post', '请提供正文、图片或视频。');
    }
    if (!failures.length) {
      // The source files are already confined to bundle_root by validateBundle.
      // Project only the names which change in staging, without writing a delivery.
      const images = (assets.images || []).map((item, i) => path.basename(stagedImageName('media', item, i)));
      const p = {
        key: legacySlot, slot: legacySlot, line: spec.line, title: fields.short_title || fields.title || '',
        body: preparedBody ? 'body/' + legacySlot + preparedBody.ext : '', images,
        video: assets.video?.path, cover: assets.cover?.path,
        covers: spec.line === 'video'
          ? ['cover_3x4', 'cover_4x3', 'cover', 'cover_16x9'].map((k) => assets[k]?.path).filter(Boolean)
          : assets.covers?.map((item) => item.path),
        tags: Array.isArray(fields.tags) && fields.tags.length ? fields.tags : undefined, thread: fields.thread,
      };
      const pf = runPreflight({
        deliveryDir: validation.bundle_root, spec: { platforms: [p] },
        projectedInputs: new Map([[legacySlot, { images, body: preparedBody }]]),
      }).bySlot[legacySlot];
      for (const message of pf.errors) {
        const field = /封面/.test(message) ? (assets.cover ? 'assets.cover' : 'assets.covers')
          : /标题/.test(message) ? (fields.short_title ? 'fields.short_title' : 'fields.title')
          : /标签/.test(message) ? 'fields.tags' : /图集/.test(message) ? 'assets.images'
          : /视频文件/.test(message) ? 'assets.video' : fields.body_file ? 'fields.body_file' : 'fields.body';
        fail(field, 'delivery_preflight', message);
      }
    }
    if (failures.length) {
      const chromeIssue = issues.find((i) => i.target === targetId && i.rule?.startsWith('CHROME_'));
      blockedSlots.push({ target: targetId, slot: legacySlot, transport, endpoint,
        ...(chromeIssue ? { code: mode === 'draft' ? 'UNSUPPORTED_MODE' : chromeIssue.rule } : {}), reason: failures.join('；') });
      continue;
    }
    const regSpec = getPlatformSpec(legacySlot, spec.line);
    const inputDigest = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          content_id: contentId,
          revision: validation.revision,
          target: targetId,
          transport,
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
      preparedBody,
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
    issues,
    ok: planSlots.length > 0 || manualSlots.length > 0,
    code: !planSlots.length && !manualSlots.length ? 'PLAN_BLOCKED' : blockedSlots.length ? 'PARTIAL_PLAN_BLOCKED' : 'PLAN_OK',
    schema_version: validation.schema_version,
    source_id: sourceId,
    managed,
    content_id: contentId,
    revision: validation.revision,
    delivery_id: deliveryId,
    bundle_root: validation.bundle_root,
    bundle_digest: validation.bundle_digest,
    requested_mode: !explicitMode && blockedSlots.some(s => s.transport === 'chrome') ? null : mode,
    effective_endpoints: effectiveEndpoints,
    plan_slots: planSlots,
    manual_slots: manualSlots,
    blocked_slots: blockedSlots,
    excluded_targets: excludedTargets,
  };
}
