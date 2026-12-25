// 06_tools/lib/native-upload-images.mjs — 「正文图靠平台编辑器原生上传登记的本地图」的目标，离线校验时的插图对账
//
// 哪些目标算这一类：schemas/targets/<目标>.json 里 assets.inline_images 带 "delivery": "native_upload"
// （现仅 zhihu.article 知乎专栏文章）。
//
// 这类目标填单时**不使用正文里的图址**：驱动按正文出现顺序，把登记的每张本地图经平台编辑器原生上传，
// 再把正文里的 <img> 换成上传得到的地址后整篇粘贴（做法与原因见
// platforms/zhihu-article.mjs；坑位手册见 references/platforms/zhihu-article.md）。
// 所以「正文图数」与「登记的本地图数」必须对得上，而且顺序就是对应关系：
//   · 正文图多于本地图 → 填单必然缺图 → **error**：在占槽位、开浏览器之前就拦下；
//   · 本地图多于正文图 → 填单只按顺序取前 N 张 → warning：核对登记顺序。
//
// 零网络、零浏览器：不读图片内容，不访问正文里的任何地址。

import { loadTargetSpecs } from './schema-loader.mjs';

/** 正文里的图：HTML 的 <img src> 与 Markdown 的 ![..](..)。口径与 bundle-validator 的 embeddedImageSources 相同 */
const IMAGE_REFS = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))|!\[[^\]]*\]\(\s*<?([^\s)>]+)/gi;

/** @param {string} text 正文（HTML 或 Markdown） @returns {string[]} 图址，按出现顺序 */
export function embeddedImageSources(text) {
  return [...String(text || '').matchAll(IMAGE_REFS)].map((m) => (m[1] || m[2] || m[3] || m[4]).trim());
}

/** 这个目标的正文图是否走「原生上传登记的本地图」 */
export function isNativeUploadImageTarget(spec) {
  return spec?.assets?.inline_images?.delivery === 'native_upload';
}

/**
 * 这个平台槽位的正文图是否走「原生上传登记的本地图」（publish-all 按槽位 key 问，如 zhihu-article）。
 * 槽位 → 目标 schema 走 schema 自己登记的 legacy_slot，不在任何地方写死平台名。
 * ⚠ 只认「槽位名 + 线」都对得上的 schema：传平台基础名（zhihu）不算，查不到就是 false。
 * 用处：槽位超时预算给这类槽位留「上传超时 → 点重试」的余量（06_tools/lib/slot-timeout.mjs）。
 */
export function isNativeUploadSlot(slotKey, line = '') {
  const k = String(slotKey || '').trim();
  const l = String(line || '').trim().toLowerCase();
  for (const s of loadTargetSpecs().values()) {
    if (s.legacy_slot !== k || (l && s.line !== l)) continue;
    return isNativeUploadImageTarget(s);
  }
  return false;
}

/**
 * 插图对账（纯函数）。对账规则见文件头。
 * @param {{targetId:string, body:string, local:unknown[]}} o local = 已解析成功的登记本地图（按登记顺序）
 * @returns {Array<object>} 校验问题（severity: error / warning）；空数组 = 对得上
 */
export function judgeNativeUploadImages({ targetId, body, local }) {
  const bodyImages = embeddedImageSources(body).length;
  const localImages = Array.isArray(local) ? local.length : 0;
  const field_path = `targets.${targetId}.assets.inline_images`;
  if (bodyImages > localImages) {
    return [
      {
        target: targetId,
        field_path,
        rule: 'native_upload_images_short',
        actual: { body_images: bodyImages, local_images: localImages },
        expected: 'one registered local image per body image, in order of appearance',
        fix_hint:
          `正文有 ${bodyImages} 张图，assets.inline_images 只登记了 ${localImages} 张。这个目标的正文图不用正文里的图址：` +
          '填单时按正文出现顺序，把登记的每张本地图经平台编辑器原生上传后再替换图址 —— 缺一张就必然缺图，整单会失败。' +
          '按正文出现顺序补齐本地图（放 operation-bundle/media-longform/ 并按顺序登记到 assets.inline_images）后再交接；校验器不访问正文里的图址。',
        severity: 'error',
      },
    ];
  }
  if (localImages > bodyImages) {
    return [
      {
        target: targetId,
        field_path,
        rule: 'native_upload_images_extra',
        actual: { body_images: bodyImages, local_images: localImages },
        expected: 'registered local images match body images in order of appearance',
        fix_hint:
          bodyImages === 0
            ? `正文里没有图，assets.inline_images 却登记了 ${localImages} 张本地图 → 一张都用不上，请移除。`
            : `正文只有 ${bodyImages} 张图，assets.inline_images 却登记了 ${localImages} 张 → 填单只按登记顺序取前 ${bodyImages} 张，多出的不会用上。` +
              '请核对登记顺序与正文图一致，并移除多余项。',
        severity: 'warning',
      },
    ];
  }
  return [];
}
