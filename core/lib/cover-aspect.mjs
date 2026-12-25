// 06_tools/lib/cover-aspect.mjs — 封面画面比例把关（按目标 schema 的 assets.<项>.aspect 约定）
//
// 哪些目标有约定：schemas/targets/<目标>.json 里某个资产项带 "aspect": "16:9" 这样的字段
// （现为 zhihu.article 的 cover）。没有这个字段的资产不查。
//
// 为什么要查（2026-12-22）：知乎文章封面曾按旧产品表配成竖版 3:4，传上去被平台按自己的框硬裁。
// 之后统一成横版 16:9（用户裁定；知乎「想法」不在其列，仍是竖版图集）——光改配置不够，
// 有人在包里登记一张竖版封面时，要在交接之前就拦下，而不是等发出来才发现被裁。
//
// 零网络：只读本机文件的文件头取宽高，不改图、不缩不裁。

import { probeMediaFile } from './media-probe.mjs';

/** "16:9" → 16/9；解析不了返回 null（不查） */
export function parseAspect(aspect) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(String(aspect || ''));
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w > 0 && h > 0 ? w / h : null;
}

/** 宽高比是否落在约定比例的容差内（容差按绝对差 0.03：16:9 → 1.75~1.81，足以区分 16:10、4:3、1:1、3:4） */
export const ASPECT_TOLERANCE = 0.03;

/**
 * 判定一张封面的画面比例是否合格（纯逻辑 + 读一次文件头）。
 * @param {{targetId:string, asset?:string, aspect:string, file:string,
 *          severity?:'error'|'warning', pathPrefix?:'assets'|'fields'}} o
 *   file = 封面本机绝对路径；severity/pathPrefix 供 fields.path 封面（如 toutiao.video cover）
 *   用 warning/fields 口径 —— 资产封面（zhihu.article）保持默认 error/assets。
 * @returns {object[]} 校验问题（默认 severity: error）；空数组 = 合格，或无从判断（比例没约定 / 读不出尺寸，交给别的规则去报）
 */
export function judgeCoverAspect({ targetId, asset = 'cover', aspect, file, severity = 'error', pathPrefix = 'assets' }) {
  const want = parseAspect(aspect);
  if (!want) return [];
  let width = 0;
  let height = 0;
  try {
    ({ width, height } = probeMediaFile(file));
  } catch {
    return []; // 文件不存在 / 读不了：missing_*、corrupt_* 一类的规则会报，这里不重复
  }
  if (!(width > 0 && height > 0)) return [];
  const ratio = width / height;
  if (Math.abs(ratio - want) <= ASPECT_TOLERANCE) return [];
  const landscape = want >= 1;
  const shape = ratio < 0.95 ? '竖版' : ratio > 1.05 ? '横版' : '方图';
  return [
    {
      target: targetId,
      field_path: `targets.${targetId}.${pathPrefix}.${asset}`,
      rule: 'cover_aspect_mismatch',
      actual: { width, height, ratio: Number(ratio.toFixed(3)), expected_ratio: String(aspect) },
      expected: `${aspect} ${landscape ? '横版' : '竖版'}`,
      fix_hint:
        `封面是 ${width}×${height}（${shape}，宽高比 ${ratio.toFixed(2)}），这个目标要求 ${aspect} ${landscape ? '横版' : '竖版'} —— ` +
        `比例不对传上去会被平台按自己的框硬裁。换一张 ${aspect} 的封面（如 covers/cover-16x9.png）后再交接；校验器不改图。`,
      severity,
    },
  ];
}
