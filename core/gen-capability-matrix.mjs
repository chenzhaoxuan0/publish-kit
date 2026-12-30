#!/usr/bin/env node
// 06_tools/gen-capability-matrix.mjs — Read-only SSOT capability matrix generator & CI drift gate
//
// Reads:
//   - schemas/targets/*.json (19 active targets with embedded `page_controls`)
//   - schemas/planned-targets.json (probed planned targets + candidate platforms)
// Writes:
//   - docs/capability-matrix.md (100% desensitized human-readable SSOT matrix)
//
// Modes:
//   node core/gen-capability-matrix.mjs          # regenerate docs/capability-matrix.md
//   node core/gen-capability-matrix.mjs --check  # exit non-zero on drift, contract contradiction, or sensitive leak

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDesensitization } from './lib/secret-scanner.mjs';

const isAssetSlotKey = (k) => Boolean(k) && k !== 'cover_spec';
const getCoverSpec = (s) =>
  s?.assets?.cover_spec && typeof s.assets.cover_spec === 'object' ? s.assets.cover_spec : null;

export { checkDesensitization };

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE = path.resolve(TOOLS_DIR, '..');
export const DEFAULT_TARGETS_DIR = path.join(WORKSPACE, 'schemas', 'targets');
export const DEFAULT_PLANNED_PATH = path.join(WORKSPACE, 'schemas', 'planned-targets.json');
export const DEFAULT_OUTPUT_PATH = path.join(WORKSPACE, 'docs', 'capability-matrix.md');

export const VALID_STATUSES = new Set([
  'supported',
  'unsupported',
  'partial',
  'forbidden_write',
  'unprobed',
]);

export const STATUS_ICON = {
  supported: '✅',
  unsupported: '❌',
  partial: '⚠️',
  forbidden_write: '🚫',
  unprobed: '❓',
};

const REQUIRED_CONTROL_KEYS = ['id', 'label', 'type', 'location', 'field', 'status', 'skip_unset', 'verified_round', 'notes'];

/**
 * Parse a `field` reference in `page_controls` (e.g. "fields.title", "assets.video",
 * "fields.cover_3x4 / assets.cover", "assets.cover_3x4 / cover_4x3 / cover")
 * into concrete schema field/asset lookups.
 */
function parseFieldRefs(fieldStr) {
  const raw = String(fieldStr || '').trim();
  if (!raw) return [];
  // Strip parenthetical notes like "(unsupported)" or "（仅备料）"
  const cleaned = raw.replace(/\([^)]*\)/g, '').replace(/（[^）]*）/g, '').trim();
  if (!cleaned) return [];
  const parts = cleaned.split(/\s*[\/|、]\s*/).map((s) => s.trim()).filter(Boolean);
  let lastNs = '';
  const refs = [];
  for (const part of parts) {
    if (part.startsWith('fields.')) {
      lastNs = 'fields';
      refs.push({ ns: 'fields', name: part.slice('fields.'.length).trim() });
    } else if (part.startsWith('assets.')) {
      lastNs = 'assets';
      refs.push({ ns: 'assets', name: part.slice('assets.'.length).trim() });
    } else if (/^[a-z][a-z0-9_]*$/i.test(part)) {
      refs.push({ ns: lastNs || 'any', name: part });
    }
  }
  return refs;
}

/**
 * Validate `page_controls` schema completeness and contract consistency against target `fields`/`assets`.
 * Rule: Every control with `status: "supported"` and a non-empty `field` MUST exist in target schema
 * and NOT be marked `unsupported` or `forbidden_write`.
 */
export function validateTargetControls(spec) {
  const errors = [];
  const tid = spec?.target || '<unknown>';
  if (!Array.isArray(spec?.page_controls)) {
    errors.push(`${tid}: missing page_controls array`);
    return errors;
  }
  const seenIds = new Set();
  for (let i = 0; i < spec.page_controls.length; i++) {
    const c = spec.page_controls[i];
    const prefix = `${tid}.page_controls[${i}](${c?.id || '?'})`;
    if (!c || typeof c !== 'object') {
      errors.push(`${prefix}: control must be an object`);
      continue;
    }
    for (const k of REQUIRED_CONTROL_KEYS) {
      if (!(k in c)) errors.push(`${prefix}: missing required key "${k}"`);
    }
    if (typeof c.id !== 'string' || !c.id.trim()) {
      errors.push(`${prefix}: id must be non-empty string`);
    } else if (seenIds.has(c.id)) {
      errors.push(`${prefix}: duplicate control id "${c.id}"`);
    } else {
      seenIds.add(c.id);
    }
    if (!VALID_STATUSES.has(c.status)) {
      errors.push(`${prefix}: invalid status "${c.status}"`);
      continue;
    }
    if (c.status === 'supported' && String(c.field || '').trim()) {
      const refs = parseFieldRefs(c.field);
      const specFields = spec.fields || {};
      const specAssets = Object.fromEntries(
        Object.entries(spec.assets || {}).filter(([k]) => isAssetSlotKey(k))
      );
      if (!refs.length) continue;
      let anyValid = false;
      const problems = [];
      for (const ref of refs) {
        if (ref.ns === 'fields') {
          const entry = specFields[ref.name];
          if (!entry) problems.push(`fields.${ref.name} missing`);
          else if (entry.status === 'unsupported' || entry.status === 'forbidden_write') {
            problems.push(`fields.${ref.name} has status=${entry.status}`);
          } else {
            anyValid = true;
          }
        } else if (ref.ns === 'assets') {
          const entry = specAssets[ref.name];
          if (!entry) problems.push(`assets.${ref.name} missing`);
          else if (entry.status === 'unsupported' || entry.status === 'forbidden_write') {
            problems.push(`assets.${ref.name} has status=${entry.status}`);
          } else {
            anyValid = true;
          }
        } else {
          const entry = specFields[ref.name] || specAssets[ref.name];
          if (!entry) problems.push(`${ref.name} missing`);
          else if (entry.status === 'unsupported' || entry.status === 'forbidden_write') {
            problems.push(`${ref.name} has status=${entry.status}`);
          } else {
            anyValid = true;
          }
        }
      }
      if (!anyValid && problems.length) {
        errors.push(`${prefix}: supported control contradicts schema (${problems.join('; ')})`);
      }
    }
  }
  return errors;
}

function countControls(controls) {
  const counts = {
    total: 0,
    supported: 0,
    unsupported: 0,
    partial: 0,
    forbidden_write: 0,
    unprobed: 0,
  };
  for (const c of controls || []) {
    counts.total += 1;
    if (c.status in counts) counts[c.status] += 1;
  }
  return counts;
}

function addCounts(a, b) {
  return {
    total: a.total + b.total,
    supported: a.supported + b.supported,
    unsupported: a.unsupported + b.unsupported,
    partial: a.partial + b.partial,
    forbidden_write: a.forbidden_write + b.forbidden_write,
    unprobed: a.unprobed + b.unprobed,
  };
}

function fmtCoverage(counts) {
  const denom = counts.total - counts.forbidden_write;
  const raw = `${counts.supported}/${counts.total}`;
  if (denom <= 0) return `**N/A**（策略全禁）｜${raw}`;
  const pct = ((counts.supported / denom) * 100).toFixed(1);
  return `**${pct}%** (${counts.supported}/${denom})｜${raw}`;
}

function mdCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

// For an adaptive API-first route the concrete channel depends on the bundle.
function defaultChannel(spec) {
  if (spec.automation === 'manual') return 'none';
  return spec.default_transport === 'auto-degrade'
    ? spec.transports[0] : spec.default_transport || spec.transports?.[0];
}

function channelLabel(spec) {
  if (spec.automation === 'manual') return '人工备料（零自动化/零 HTTP）';
  if (spec.target === 'wechat.newspic') return '官方 API（可选 EgoLite 补项）';
  if (spec.default_transport === 'auto-degrade') return '默认官方 API，按稿件选择网页';
  if (defaultChannel(spec) === 'api') return '官方 API';
  if (spec.target === 'x.post') return '默认 EgoLite，可选 X API';
  return '默认 EgoLite';
}

export function generateMatrix({
  targetsDir = DEFAULT_TARGETS_DIR,
  plannedPath = DEFAULT_PLANNED_PATH,
} = {}) {
  if (!fs.existsSync(targetsDir)) {
    throw new Error(`Targets directory not found: ${targetsDir}`);
  }
  const files = fs.readdirSync(targetsDir).filter((f) => f.endsWith('.json')).sort();
  const targetSpecs = files.map((f) =>
    JSON.parse(fs.readFileSync(path.join(targetsDir, f), 'utf8'))
  );

  const plannedDoc = fs.existsSync(plannedPath)
    ? JSON.parse(fs.readFileSync(plannedPath, 'utf8'))
    : { planned_targets: [], candidate_platforms: [] };
  const plannedTargets = Array.isArray(plannedDoc.planned_targets) ? plannedDoc.planned_targets : [];
  const candidatePlatforms = Array.isArray(plannedDoc.candidate_platforms) ? plannedDoc.candidate_platforms : [];

  const contractErrors = [];
  for (const spec of targetSpecs) {
    contractErrors.push(...validateTargetControls(spec));
  }
  for (const pt of plannedTargets) {
    // Planned targets have no active field schema to cross-check, just validate shape
    if (!Array.isArray(pt.page_controls)) {
      contractErrors.push(`${pt.target}: missing page_controls array`);
    } else {
      for (let i = 0; i < pt.page_controls.length; i++) {
        const c = pt.page_controls[i];
        if (!VALID_STATUSES.has(c?.status)) {
          contractErrors.push(`${pt.target}.page_controls[${i}]: invalid status "${c?.status}"`);
        }
      }
    }
  }

  // Sort active targets: auto targets first (alphabetical by target), manual targets last
  const autoSpecs = targetSpecs
    .filter((s) => s.automation === 'auto')
    .sort((a, b) => a.target.localeCompare(b.target));
  const manualSpecs = targetSpecs
    .filter((s) => s.automation !== 'auto')
    .sort((a, b) => a.target.localeCompare(b.target));

  let autoSum = countControls([]);
  let plannedSum = countControls([]);
  let manualSum = countControls([]);

  const lines = [];
  lines.push('# 全平台上传页能力矩阵（SSOT 自动生成）');
  lines.push('');
  lines.push('> **自动生成文件，请勿手工编辑。**');
  lines.push(`> 单一事实源（SSOT）：\`schemas/targets/*.json\`（${targetSpecs.length} 份活跃 Target）+ \`schemas/planned-targets.json\`（已探待建与候选拓展平台）。`);
  lines.push('> 重新生成：`node core/gen-capability-matrix.mjs`｜漂移与脱敏门禁：`node core/gen-capability-matrix.mjs --check`。');
  lines.push('> 本表统计目标契约中的控件。验收轮次与备注记录历史观察，不能推断当前账号或 Chrome 实站成功率。');
  lines.push('> 三阶段边界：离线预演（`doctor` / `validate` / `submit --dry-run`）≠ 真实回读（实站填单并读回表单状态）≠ 最终人工确认（本人核对并点击发布）；16 个浏览器目标通过离线预演不代表实站支持或通过。');
  lines.push('> 实际分流请查看 `validate` 的 `targets`。默认浏览器为 `ego-lite`。Chrome 是可选的人工交接通道，须显式指定 `--mode review`，不支持 `--mode draft`，不会自动发布。');
  lines.push('');
  lines.push('**状态图例**：');
  lines.push('- `✅` `supported`：已支持（契约与驱动已实现，具体见备注验收轮次）');
  lines.push('- `❌` `unsupported`：未支持（页面存在该控件，当前未实现）');
  lines.push('- `⚠️` `partial`：部分/受限（部分枚举、仅只读、平台改版/回弹或受登录/账号门控）');
  lines.push('- `🚫` `forbidden_write`：策略禁用/红线（发布/提交/群发、广告/付费/激励开关及小红书零自动化）');
  lines.push('- `❓` `unprobed`：未全量探查（如空稿态条件渲染未展开区域，明确暴露缺口）');
  lines.push('');
  lines.push('**覆盖率口径**：`可自动化覆盖率 = ✅ / (总 - 🚫)`；并列原始比 `✅ / 总`。');
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 第 1 部分：平台总览表（Summary Table）');
  lines.push('');
  lines.push('| Target ID | 通道类型 | 总控件 | `✅` 已支持 | `❌` 未支持 | `⚠️` 部分/受限 | `🚫` 策略红线 | `❓` 未全探 | 可自动化覆盖率 (`✅/(总-🚫)`)｜原始比 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');

  for (const s of autoSpecs) {
    const c = countControls(s.page_controls);
    autoSum = addCounts(autoSum, c);
    lines.push(
      `| \`${s.target}\`（${mdCell(s.label)}） | ${mdCell(channelLabel(s))} | ${c.total} | ${c.supported} | ${c.unsupported} | ${c.partial} | ${c.forbidden_write} | ${c.unprobed} | ${fmtCoverage(c)} |`
    );
  }
  lines.push(
    `| **小计 A：${autoSpecs.length} 个自动化 Target** | **\`automation=auto\`** | **${autoSum.total}** | **${autoSum.supported}** | **${autoSum.unsupported}** | **${autoSum.partial}** | **${autoSum.forbidden_write}** | **${autoSum.unprobed}** | ${fmtCoverage(autoSum)} |`
  );

  for (const pt of plannedTargets) {
    const c = countControls(pt.page_controls);
    plannedSum = addCounts(plannedSum, c);
    lines.push(
      `| \`${pt.target}\`（${mdCell(pt.label)}） | ${mdCell(pt.channel_type || '待建驱动')} | ${c.total} | ${c.supported} | ${c.unsupported} | ${c.partial} | ${c.forbidden_write} | ${c.unprobed} | ${fmtCoverage(c)} |`
    );
  }

  for (const s of manualSpecs) {
    const c = countControls(s.page_controls);
    manualSum = addCounts(manualSum, c);
    lines.push(
      `| \`${s.target}\`（${mdCell(s.label)}） | ${mdCell(channelLabel(s))} | ${c.total} | ${c.supported} | ${c.unsupported} | ${c.partial} | ${c.forbidden_write} | ${c.unprobed} | ${fmtCoverage(c)} |`
    );
  }

  const grandSum = addCounts(addCounts(autoSum, plannedSum), manualSum);
  lines.push(
    `| **总计（${autoSpecs.length + plannedTargets.length + manualSpecs.length} 个已纳管/已探查入口）** | **${autoSpecs.length} 自动 + ${plannedTargets.length} 已探 + ${manualSpecs.length} 人工** | **${grandSum.total}** | **${grandSum.supported}** | **${grandSum.unsupported}** | **${grandSum.partial}** | **${grandSum.forbidden_write}** | **${grandSum.unprobed}** | ${fmtCoverage(grandSum)} |`
  );

  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push('## 第 2 部分：分平台 `✅/❌/⚠️/🚫/❓` 全量明细表');
  lines.push('');

  const allEntries = [...autoSpecs, ...plannedTargets, ...manualSpecs];
  for (let idx = 0; idx < allEntries.length; idx++) {
    const s = allEntries[idx];
    const c = countControls(s.page_controls);
    lines.push(`### 2.${idx + 1} \`${s.target}\`（${mdCell(s.label)}）`);
    lines.push('');
    const meta = [];
    if (s.script) meta.push(`驱动：\`${s.script}\``);
    if (s.url) meta.push(`入口：\`${s.url}\``);
    meta.push(`统计：总 ${c.total}｜✅ ${c.supported}｜❌ ${c.unsupported}｜⚠️ ${c.partial}｜🚫 ${c.forbidden_write}｜❓ ${c.unprobed}`);
    lines.push(`> ${meta.join('｜')}`);
    lines.push('');
    lines.push('| ID | 控件名称 | 类型 | 页面位置 | 契约字段 | 状态 | 未填跳过 | 验证轮次 | 备注 |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const ctrl of s.page_controls || []) {
      const icon = STATUS_ICON[ctrl.status] || ctrl.status;
      const fieldDisp = ctrl.field ? `\`${mdCell(ctrl.field)}\`` : '—';
      lines.push(
        `| \`${mdCell(ctrl.id)}\` | ${mdCell(ctrl.label)} | ${mdCell(ctrl.type)} | ${mdCell(ctrl.location)} | ${fieldDisp} | ${icon} | ${mdCell(ctrl.skip_unset)} | ${mdCell(ctrl.verified_round)} | ${mdCell(ctrl.notes)} |`
      );
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('## 第 3 部分：自动汇总 Backlog 与新平台拓展候选');
  lines.push('');
  lines.push('### 3.1 `❌ 未支持` 与 `❓ 未全量探查` 清单（自动汇总）');
  lines.push('');
  lines.push('| Target ID | 控件 ID | 控件名称 | 状态 | 契约字段 | 验证轮次 | 备注 |');
  lines.push('|---|---|---|---|---|---|---|');

  const backlogItems = [];
  for (const s of allEntries) {
    for (const ctrl of s.page_controls || []) {
      if (ctrl.status === 'unsupported' || ctrl.status === 'unprobed') {
        backlogItems.push({ target: s.target, automation: s.automation || 'planned', ...ctrl });
      }
    }
  }
  // Put unprobed gaps first, then active unsupported, then planned targets
  backlogItems.sort((a, b) => {
    const rank = (x) => (x.status === 'unprobed' ? 0 : x.automation === 'auto' ? 1 : 2);
    return rank(a) - rank(b) || a.target.localeCompare(b.target) || a.id.localeCompare(b.id);
  });
  for (const item of backlogItems) {
    const icon = STATUS_ICON[item.status] || item.status;
    const fieldDisp = item.field ? `\`${mdCell(item.field)}\`` : '—';
    lines.push(
      `| \`${item.target}\` | \`${mdCell(item.id)}\` | ${mdCell(item.label)} | ${icon} | ${fieldDisp} | ${mdCell(item.verified_round)} | ${mdCell(item.notes)} |`
    );
  }
  lines.push('');
  lines.push(`> 汇总：\`❌\` 未支持 **${grandSum.unsupported}** 项（活跃 ${autoSpecs.length} 自动 Target **${autoSum.unsupported}** 项 + 已探待建 **${plannedSum.unsupported}** 项），\`❓\` 未全探 **${grandSum.unprobed}** 项。`);
  lines.push('');

  lines.push('### 3.2 新平台拓展候选（不混入现有 Target 分母）');
  lines.push('');
  lines.push('| 候选平台 | 建议 Target ID | 目标内容形态 | 接入难度 | 批次 | 备注 |');
  lines.push('|---|---|---|---|---|---|');
  for (const p of candidatePlatforms) {
    const tids = (p.suggested_targets || []).map((t) => `\`${t}\``).join(' / ');
    lines.push(
      `| **${mdCell(p.platform)}** | ${tids} | ${mdCell(p.content_format)} | ${mdCell(p.difficulty)} | ${mdCell(p.batch)} | ${mdCell(p.notes)} |`
    );
  }
  lines.push('');

  // Section 4: Upstream prep & cover ratio panorama (v2.6 SSOT)
  const pendingItems = [];
  lines.push('---');
  lines.push('');
  lines.push('## 第 4 部分：上游备料与封面比例全景表（SSOT v2.6）');
  lines.push('');
  lines.push('| Target ID | 形态 | 标题上限（单位） | 正文上限（单位） | 封面模式与比例 | 必填分级（Schema / 运行时 / 页面标星） |');
  lines.push('|---|---|---|---|---|---|');
  for (const s of allEntries) {
    if (!s.fields && !s.assets) continue;
    const tf = s.fields?.short_title || s.fields?.title;
    const titleStr = tf && tf.status !== 'unsupported'
      ? (tf.max_len ? `${tf.min_len ? `${tf.min_len}~` : '≤'}${tf.max_len} (\`${tf.unit || 'code_points'}\`)` : '无上限')
      : '无独立标题';
    const bf = s.fields?.body_file || s.fields?.body;
    const bodyStr = bf?.max_len
      ? `≤${bf.max_len} (\`${bf.unit || 'code_points'}\`${bf.advisory_max_bytes ? ` / 参考≤${bf.advisory_max_bytes}B` : ''})`
      : '无上限';
    const cs = getCoverSpec(s);
    const coverParts = [];
    for (const sl of cs?.slots || []) {
      const ratios = (sl.supported_aspects || []).join('/');
      const tierTag = sl.required_tier_by_transport
        ? Object.entries(sl.required_tier_by_transport).map(([k, v]) => `${k}:${v}`).join(',')
        : sl.required_tier;
      const pv = sl.verified_status === 'pending_live_verify' ? ' [待核验]' : '';
      coverParts.push(`\`${sl.key}\`: ${ratios || '—'} (${tierTag})${pv}`);
      if (sl.verified_status === 'pending_live_verify') {
        pendingItems.push({ target: s.target, scope: `cover_spec.${sl.slot_id || sl.key}`, detail: sl.note || `${sl.key} 待实机核验` });
      }
    }
    const coverStr = coverParts.length ? coverParts.join('；') : (cs?.mode === 'follow_images' ? '随图集首图' : '无');
    const reqBy = (tier) => Object.entries(s.fields || {}).filter(([, v]) => v?.required_tier === tier).map(([k]) => `\`${k}\``);
    const assetReq = Object.entries(s.assets || {}).filter(([k, v]) => isAssetSlotKey(k) && v?.status === 'required').map(([k]) => `\`${k}\``);
    const schemaReq = [...reqBy('schema'), ...assetReq].join(',') || '—';
    const runReq = reqBy('runtime').join(',') || '—';
    const pageReq = reqBy('page_form').join(',') || '—';
    lines.push(`| \`${s.target}\` | \`${s.line || '—'}\` | ${titleStr} | ${bodyStr} | ${mdCell(coverStr)} | ${schemaReq} / ${runReq} / ${pageReq} |`);

    for (const [fk, fv] of Object.entries(s.fields || {})) {
      if (fv?.verified_status === 'pending_live_verify') {
        pendingItems.push({ target: s.target, scope: `fields.${fk}`, detail: fv.note || `fields.${fk} 待实机核验` });
      }
    }
    for (const [mk, mv] of Object.entries(s.media_behaviors || {})) {
      if (mv?.verified_status === 'pending_live_verify') {
        pendingItems.push({ target: s.target, scope: `media_behaviors.${mk}`, detail: mv.note || `media_behaviors.${mk} 待实机核验` });
      }
    }
  }
  lines.push('');

  // Section 5: pending_live_verify consolidated table
  lines.push('## 第 5 部分：待实机核验汇总表（`pending_live_verify`）');
  lines.push('');
  if (!pendingItems.length) {
    lines.push('> 当前无待实机核验项。');
  } else {
    lines.push('| Target ID | 核验位置 | 说明 |');
    lines.push('|---|---|---|');
    for (const it of pendingItems) {
      lines.push(`| \`${it.target}\` | \`${it.scope}\` | ${mdCell(it.detail)} |`);
    }
    lines.push('');
    lines.push(`> 汇总：共 **${pendingItems.length}** 项待实机核验（离线阶段绝不猜测掩盖冲突，待集中只读上传页探针回填）。`);
  }
  lines.push('');

  const markdown = lines.join('\n');
  const leakHits = checkDesensitization(markdown);

  return {
    markdown,
    contractErrors,
    leakHits,
    targetSpecs,
    autoSpecs,
    manualSpecs,
    pendingItems,
    stats: {
      activeTargetCount: targetSpecs.length,
      autoTargetCount: autoSpecs.length,
      manualTargetCount: manualSpecs.length,
      plannedTargetCount: plannedTargets.length,
      pendingVerifyCount: pendingItems.length,
      auto: autoSum,
      planned: plannedSum,
      manual: manualSum,
      grand: grandSum,
    },
  };
}

export const README_BEGIN_MARKER = '<!-- BEGIN:CAPABILITY-OVERVIEW -->';
export const README_END_MARKER = '<!-- END:CAPABILITY-OVERVIEW -->';

/**
 * Deterministic README overview of default routes and schema control coverage.
 * Zero sensitive strings allowed — verified by checkDesensitization().
 */
export function renderReadmeOverviewMarkdown(res) {
  const { autoSpecs = [], manualSpecs = [], stats } = res;
  const apiAuto = autoSpecs.filter((s) => defaultChannel(s) === 'api');
  const browserAuto = autoSpecs.filter((s) => defaultChannel(s) !== 'api');
  const apiSum = apiAuto.reduce((acc, s) => addCounts(acc, countControls(s.page_controls)), {
    total: 0, supported: 0, unsupported: 0, partial: 0, forbidden_write: 0, unprobed: 0,
  });
  const browserSum = browserAuto.reduce((acc, s) => addCounts(acc, countControls(s.page_controls)), {
    total: 0, supported: 0, unsupported: 0, partial: 0, forbidden_write: 0, unprobed: 0,
  });
  const pct = (c) => {
    const den = c.total - c.forbidden_write;
    return den > 0 ? `${c.supported}/${den} (${((c.supported / den) * 100).toFixed(1)}%)` : '—';
  };

  const lines = [];
  lines.push(README_BEGIN_MARKER);
  lines.push('## 默认通道与控件覆盖（自动生成）');
  lines.push('');
  lines.push(
    `共 **${stats.activeTargetCount} 个目标**。默认计划中，**${stats.autoTargetCount} 个自动化目标**分为 ` +
    `${browserAuto.length} 个浏览器目标和 ${apiAuto.length} 个官方 API 目标，另有 **${stats.manualTargetCount} 个人工备料目标**。`
  );
  lines.push('');
  lines.push('覆盖率只统计契约中已支持的控件（✅ / 总可操作控件）。离线预演（`doctor` / `validate` / `submit --dry-run`）不会打开网页，不能据此推断实站成功率。真实回读需在实际填单后核对页面状态，最终发布仍须用户人工确认。');
  lines.push('');
  lines.push('| 目标分组 | 控件覆盖率 | 默认行为 |');
  lines.push('|---|---|---|');
  lines.push(`| 自动化目标 | **${pct(stats.auto)}** | 实际通道由稿件和配置决定，请核对 \`targets\` |`);
  lines.push(`| 官方 API 组 | **${pct(apiSum)}** | 公众号写草稿，YouTube Data API v3 在 review 下上传私密视频 |`);
  lines.push(`| 浏览器组 | **${pct(browserSum)}** | 默认 EgoLite 填单，用户核对后决定是否发布 |`);
  lines.push('');
  lines.push('- `wechat.article` 依据正文长度和网页专属字段分流。`wechat.newspic` 的可选网页补项可能需要 EgoLite。');
  lines.push('- `x.post` 默认使用浏览器。显式选择 X API v2 或配置相应凭据时，review 只生成请求预览。可用 `fields.transport="browser"` 锁定网页通道。');
  lines.push('- 默认浏览器为 `ego-lite`。Chrome 是可选的人工交接通道，须显式指定 `--mode review`，不支持 `--mode draft`，不会自动发布。');
  lines.push('- 上游备料前置（v2.6 SSOT）：支持 `spec`（精简目标规格）、`prep`（多目标最小封面集合 Set Cover + `--override` + `--emit-bundle`）、`count`（按 `code_points` / `utf16_units` / `utf8_bytes` / `x_weighted` 精准计量）。');
  lines.push('');
  lines.push('| Target | 默认通道 | 历史耗时参考 | ✅ 支持 | ❌ 未支持 | ⚠️ 受限 | 🚫 红线 | 控件覆盖率 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|');
  for (const s of [...autoSpecs, ...manualSpecs]) {
    const c = countControls(s.page_controls);
    const ch = mdCell(channelLabel(s));
    const ms = s.measured ? `${s.measured}s` : '—';
    lines.push(
      `| \`${s.target}\`（${mdCell(s.label)}） | ${ch} | ${ms} | ${c.supported} | ${c.unsupported} | ${c.partial} | ${c.forbidden_write} | ${pct(c)} |`
    );
  }
  lines.push('');
  lines.push('<details><summary>完整字段与坑位矩阵</summary>');
  lines.push('');
  lines.push('详见 [`docs/capability-matrix.md`](docs/capability-matrix.md)（由 `node core/gen-capability-matrix.mjs` 从 `schemas/targets/*.json` 自动生成，CI 强制零漂移、零脱敏命中）。');
  lines.push('');
  lines.push('</details>');
  lines.push(README_END_MARKER);
  return lines.join('\n');
}

export function applyReadmeOverviewBlock(readmeContent, blockMarkdown) {
  const bIdx = readmeContent.indexOf(README_BEGIN_MARKER);
  const eIdx = readmeContent.indexOf(README_END_MARKER);
  if (bIdx === -1 || eIdx === -1 || eIdx < bIdx) {
    return { ok: false, reason: 'missing_markers', content: readmeContent };
  }
  const next =
    readmeContent.slice(0, bIdx) +
    blockMarkdown +
    readmeContent.slice(eIdx + README_END_MARKER.length);
  return { ok: true, content: next };
}

/**
 * Deterministic generator for skills/publish-kit/references/upstream-prep.md.
 * Zero sensitive strings allowed — verified by checkDesensitization().
 */
export function renderUpstreamPrepMarkdown(res) {
  const { targetSpecs = [], pendingItems = [], stats } = res;
  const sorted = [...targetSpecs].sort((a, b) => a.target.localeCompare(b.target));
  const lines = [];
  lines.push('# 上游备料参考（SSOT 自动生成）');
  lines.push('');
  lines.push('> **自动生成文件，请勿手工编辑。**');
  lines.push(`> 单一事实源：\`schemas/targets/*.json\`（${stats.activeTargetCount} 个活跃目标）。重新生成：\`node core/gen-capability-matrix.mjs --update-prep skills/publish-kit/references/upstream-prep.md\`。`);
  lines.push('');
  lines.push('## 1. 三类内容备料速查卡');
  lines.push('');
  lines.push('### 图文 / 短帖（`image`）');
  lines.push('- 通用母图集建议用 **PNG / JPG**、**禁用 GIF**（抖音图文拒收 GIF，公众号贴图拒 GIF/WebP）；需动效仅对支持平台单独派生。');
  lines.push('- `wechat.newspic`：标题 ≤20 字，纯文本 ≤1265 `code_points`（字节参考线 2678 B）。');
  lines.push('- `x.post`：正文按 **CJK×2 加权 ≤280**（`x_weighted`），图片（≤4）与视频（≤1）互斥。');
  lines.push('- `weibo.post` 话题使用双井号 `#话题#`，其余平台使用单井号 `#话题`。');
  lines.push('');
  lines.push('### 视频（`video`）');
  lines.push('- 先跑 `publish-kit prep --targets <csv> --mode recommended` 求解最小封面集合，避免冗余出图。');
  lines.push('- `shipinhao.video`：短标题 ≤16 字，禁含 `-` / `#` / `，` / `,`；正文 ≤1000 字。');
  lines.push('- `zhihu.video`：**强制横版 16:9**（兼容旧键 `cover_3x4` 仍要求 16:9）；视频 ≥100KB。');
  lines.push('- `bilibili.video` / `douyin.video`：标签避免含空格（防拆 chip / 丢标签）。');
  lines.push('- `youtube.video`：缩略图 16:9，API/桌面上限 **50 MiB（52,428,800 B）**（Movies/移动端兼容建议 **≤2 MiB**），最小宽 640px；`tags` 总字符 ≤500（含逗号，带空格标签 +2 引号）。');
  lines.push('');
  lines.push('### 长文（`longform`）');
  lines.push('- 通用母插图建议：**PNG / JPG**、宽 **≤1440px**、单张 API 硬上限 **≤1MB**（转码安全目标线 **900KB**），并按正文顺序附本地副本。');
  lines.push('- `wechat.article`：API 草稿通道必填封面（3.35:1 拼图 = 左 1:1 + 右 2.35:1）；作者名 ≤8 字；拒静态 WebP。');
  lines.push('- `zhihu.article`：封面强制横版 16:9（仅 PNG/JPG/JPEG）；正文含图须附同序等量本地图。');
  lines.push('- `toutiao.article`：标题 `2~30` 字；封面推荐 `4:3`（`jpg/png`，≤20MB）；`cover_mode="triple"` 时必须提供恰好 3 张封面。');
  lines.push('- `weibo.article`：封面建议 `16:9`（`jpg/png/gif`，≤20MB，无 `webp`）；编辑器实测拒收 PNG+GIF 混排；导语 ≤44 字。');
  lines.push('- `bilibili.article`：封面 `16:9`（`≥600×336`，`jpg/png`，无 `webp`，拒 GIF）。');
  lines.push('');
  lines.push('## 2. 全 22 目标封面比例与最小必填总表');
  lines.push('');
  lines.push('| Target | 线别 | 通道 | 标题上限 | 正文上限 | 封面比例（模式/分级） | 最小必填 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const s of sorted) {
    const tf = s.fields?.short_title || s.fields?.title;
    const tStr = tf && tf.status !== 'unsupported'
      ? (tf.max_len ? `${tf.min_len ? `${tf.min_len}~` : '≤'}${tf.max_len} (${tf.unit || 'code_points'})` : '无上限')
      : '无';
    const bf = s.fields?.body_file || s.fields?.body;
    const bStr = bf?.max_len ? `≤${bf.max_len} (${bf.unit || 'code_points'})` : '无上限';
    const cs = getCoverSpec(s);
    const cStr = (cs?.slots || []).length
      ? cs.slots.map((sl) => `${sl.key}:${(sl.supported_aspects || []).join('/')}(${sl.required_tier})`).join('; ')
      : (cs?.mode === 'follow_images' ? '随图集首图' : '无');
    const reqs = [
      ...Object.entries(s.assets || {}).filter(([k, v]) => isAssetSlotKey(k) && v?.status === 'required').map(([k]) => `\`${k}\``),
      ...Object.entries(s.fields || {}).filter(([, v]) => ['schema', 'runtime'].includes(v?.required_tier)).map(([k]) => `\`${k}\``),
    ];
    lines.push(`| \`${s.target}\` | \`${s.line}\` | \`${s.automation}\` | ${tStr} | ${bStr} | ${mdCell(cStr)} | ${reqs.join(', ') || '—'} |`);
  }
  lines.push('');
  lines.push('## 3. 高频踩坑 Top 6');
  lines.push('');
  lines.push('1. **知乎视频封面强制 16:9**：历史键名 `cover_3x4` 与实际要求相反，竖版 3:4 会卡死弹窗；请改用 `assets.cover` 横版 16:9。');
  lines.push('2. **公众号 API 封面 + ≤1MB + 禁静态 WebP**：`wechat.article` API 草稿必填封面；插图 API 硬限 1MB（安全转码目标 900KB）；拒收静态 WebP，动效请用 GIF。');
  lines.push('3. **X 平台 CJK×2 加权计量**：中文字符按 2 计，141 个中文字符即超 280 上限（用 `publish-kit count --target x.post` 预检）。');
  lines.push('4. **视频号短标题 ≤16 且禁标点**：禁止 `-`、`#`、`，`、`,`，超限或含禁用符号硬拦。');
  lines.push('5. **抖音图文禁 GIF / 标签忌空格**：B站与抖音标签含空格易被拆分或丢失。');
  lines.push('6. **小红书零自动化**：`xiaohongshu.*` 永久禁止浏览器自动化与 HTTP 探活，仅输出本地人工备料。');
  lines.push('');
  lines.push('## 4. 通用内容项目 5 行对接片段');
  lines.push('');
  lines.push('```bash');
  lines.push('# 1. 生成多目标合并备料单与最小封面集合');
  lines.push('publish-kit prep --targets bilibili.video,douyin.video,shipinhao.video --mode recommended --format md');
  lines.push('# 2. 生成已挂载共享封面路径的 v2 publish.json 骨架');
  lines.push('publish-kit prep --targets bilibili.video,douyin.video,shipinhao.video --emit-bundle publish.json --json');
  lines.push('# 3. 精确校验文案长度与禁止字符');
  lines.push('publish-kit count --target x.post --file copy/x.txt --json');
  lines.push('```');
  lines.push('');
  lines.push('## 5. 待实机核验清单（`pending_live_verify`）');
  lines.push('');
  if (!pendingItems.length) {
    lines.push('当前无待实机核验项。');
  } else {
    for (const it of pendingItems) {
      lines.push(`- \`${it.target}\`（\`${it.scope}\`）：${mdCell(it.detail)}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isMain) {
  const args = process.argv.slice(2);
  const checkMode = args.includes('--check');
  const updIdx = args.indexOf('--update-readme');
  const chkIdx = args.indexOf('--check-readme');
  const updPrepIdx = args.indexOf('--update-prep');
  const chkPrepIdx = args.indexOf('--check-prep');
  const res = generateMatrix();

  if (res.contractErrors.length > 0) {
    console.error('✗ [CAPABILITY_CONTRACT_ERROR] schema <-> page_controls 存在矛盾：');
    for (const err of res.contractErrors) console.error('  - ' + err);
    process.exit(1);
  }
  if (res.leakHits.length > 0) {
    console.error('✗ [DESENSITIZE_LEAK] 生成文档命中敏感字样门禁：');
    for (const h of res.leakHits) console.error(`  - ${h.rule}: ${h.sample}`);
    process.exit(1);
  }

  if (updPrepIdx !== -1 || chkPrepIdx !== -1) {
    const rawTarget = args[updPrepIdx !== -1 ? updPrepIdx + 1 : chkPrepIdx + 1] || '';
    const targetPath = path.resolve(rawTarget || path.join(WORKSPACE, 'skills', 'publish-kit', 'references', 'upstream-prep.md'));
    const prepMd = renderUpstreamPrepMarkdown(res);
    const prepLeaks = checkDesensitization(prepMd);
    if (prepLeaks.length > 0) {
      console.error('✗ [PREP_DESENSITIZE_LEAK] upstream-prep.md 命中敏感字样：');
      for (const h of prepLeaks) console.error(`  - ${h.rule}: ${h.sample}`);
      process.exit(1);
    }
    if (chkPrepIdx !== -1) {
      if (!fs.existsSync(targetPath)) {
        console.error(`✗ [PREP_DRIFT] 缺少 ${targetPath}`);
        process.exit(1);
      }
      const cur = fs.readFileSync(targetPath, 'utf8');
      if (cur !== prepMd) {
        console.error(`✗ [PREP_DRIFT] ${targetPath} 与 SSOT 生成结果不一致`);
        process.exit(1);
      }
      console.log(`✓ [PREP_OK] ${targetPath} 校验通过（${res.stats.activeTargetCount} 目标；待核验 ${res.stats.pendingVerifyCount}；脱敏 0 命中）`);
      process.exit(0);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, prepMd, 'utf8');
    console.log(`✓ [PREP_UPDATED] ${targetPath} 已生成（${res.stats.activeTargetCount} 目标；待核验 ${res.stats.pendingVerifyCount}；脱敏 0 命中）`);
    process.exit(0);
  }

  if (updIdx !== -1 || chkIdx !== -1) {
    const targetPath = path.resolve(args[updIdx !== -1 ? updIdx + 1 : chkIdx + 1] || '');
    if (!targetPath || !fs.existsSync(targetPath)) {
      console.error(`✗ [README_MISSING] README not found: ${targetPath}`);
      process.exit(1);
    }
    const block = renderReadmeOverviewMarkdown(res);
    const blockLeaks = checkDesensitization(block);
    if (blockLeaks.length > 0) {
      console.error('✗ [README_DESENSITIZE_LEAK] README 块命中敏感字样：');
      for (const h of blockLeaks) console.error(`  - ${h.rule}: ${h.sample}`);
      process.exit(1);
    }
    const cur = fs.readFileSync(targetPath, 'utf8');
    const applied = applyReadmeOverviewBlock(cur, block);
    if (!applied.ok) {
      console.error(`✗ [README_MARKERS_MISSING] 缺少 ${README_BEGIN_MARKER} / ${README_END_MARKER} 标记：${targetPath}`);
      process.exit(1);
    }
    if (chkIdx !== -1) {
      if (cur !== applied.content) {
        console.error(`✗ [README_DRIFT] ${targetPath} 能力总览块与 SSOT 不一致`);
        process.exit(1);
      }
      console.log(`✓ [README_OK] ${targetPath} 能力总览块校验通过（脱敏 0 命中）`);
      process.exit(0);
    }
    fs.writeFileSync(targetPath, applied.content, 'utf8');
    console.log(`✓ [README_UPDATED] ${targetPath} 能力总览块已更新（脱敏 0 命中）`);
    process.exit(0);
  }

  if (checkMode) {
    if (!fs.existsSync(DEFAULT_OUTPUT_PATH)) {
      console.error(`✗ [MATRIX_DRIFT] 缺少 ${path.relative(WORKSPACE, DEFAULT_OUTPUT_PATH)}，请先运行 node core/gen-capability-matrix.mjs`);
      process.exit(1);
    }
    const existing = fs.readFileSync(DEFAULT_OUTPUT_PATH, 'utf8');
    if (existing !== res.markdown) {
      console.error(`✗ [MATRIX_DRIFT] ${path.relative(WORKSPACE, DEFAULT_OUTPUT_PATH)} 与 schemas/targets/*.json 生成结果不一致，请运行 node core/gen-capability-matrix.mjs 重新生成`);
      process.exit(1);
    }
    console.log(
      `✓ [MATRIX_OK] SSOT 校验通过：${res.stats.activeTargetCount} 活跃 + ${res.stats.plannedTargetCount} 待建；` +
      `auto ${res.stats.auto.supported}/${res.stats.auto.total - res.stats.auto.forbidden_write} ` +
      `(${((res.stats.auto.supported / (res.stats.auto.total - res.stats.auto.forbidden_write)) * 100).toFixed(1)}%)；` +
      `grand ${res.stats.grand.total} 控件；❌=${res.stats.grand.unsupported} ❓=${res.stats.grand.unprobed}；脱敏 0 命中。`
    );
    process.exit(0);
  }

  fs.mkdirSync(path.dirname(DEFAULT_OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(DEFAULT_OUTPUT_PATH, res.markdown, 'utf8');
  console.log(
    `✓ [MATRIX_WRITTEN] ${path.relative(WORKSPACE, DEFAULT_OUTPUT_PATH)} ` +
    `(${res.stats.activeTargetCount} 活跃 + ${res.stats.plannedTargetCount} 待建；` +
    `auto ${res.stats.auto.supported}/${res.stats.auto.total - res.stats.auto.forbidden_write}；` +
    `grand ${res.stats.grand.total}；❌=${res.stats.grand.unsupported} ❓=${res.stats.grand.unprobed}；脱敏 0 命中)`
  );
}
