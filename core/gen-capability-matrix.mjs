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
      const specAssets = spec.assets || {};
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

function channelLabel(spec) {
  if (spec.automation === 'manual') return '人工备料（零自动化/零HTTP）';
  if (spec.default_transport === 'api') return '官方 API + 网页补项';
  if (spec.default_transport === 'auto-degrade') return '官方 API / 网页降级';
  if (spec.target === 'shipinhao.video') return 'EgoLite（wujie shadowDOM）';
  return 'EgoLite 浏览器';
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
  lines.push('> 实证基线：融合 2026-12-25 全量盘点、R17（知乎视频上传通道与 7 项表单）及 R17-B（知乎想法/专栏、微博长文 O-1/图文、头条文章 7 项声明与合集）。');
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
  lines.push(`> 汇总：\`❌\` 未支持 **${grandSum.unsupported}** 项（活跃 16 自动 Target **${autoSum.unsupported}** 项 + 已探待建 **${plannedSum.unsupported}** 项），\`❓\` 未全探 **${grandSum.unprobed}** 项。`);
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

  const markdown = lines.join('\n');
  const leakHits = checkDesensitization(markdown);

  return {
    markdown,
    contractErrors,
    leakHits,
    stats: {
      activeTargetCount: targetSpecs.length,
      autoTargetCount: autoSpecs.length,
      manualTargetCount: manualSpecs.length,
      plannedTargetCount: plannedTargets.length,
      auto: autoSum,
      planned: plannedSum,
      manual: manualSum,
      grand: grandSum,
    },
  };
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
