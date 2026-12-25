// 06_tools/lib/slot-timeout.mjs — 浏览器槽位的超时预算（publish-all 用）
//
// 为什么按正文图数加时（2026-12-22）：长文槽位原先一律 180s。知乎专栏文章的正文图要逐张经编辑器原生
// 上传，实测约 3s/张（2026-12-21：2 万字 + 13 张图约 60s）——图一多就会撞上 180s 被杀掉，
// 留下一份半截草稿和一条待核占用。固定预算改成「基础预算 + 超出部分的正文图 × 单张加时」，
// 图多的稿子不必再靠人工放宽常量。
//
// 纯计算 + 只读一次正文文件；零网络、零浏览器。

import fs from 'node:fs';

/** 图文 / 长文槽位的基础预算（按「2 万字 + 40 张以内正文图」定） */
export const BASE_IMAGE_LONGFORM_MS = 180_000;
/** 视频槽位的预算（上传大文件，固定） */
export const BASE_VIDEO_MS = 420_000;
/** 基础预算已经覆盖多少张正文图：固定开销约 25s + 40 × 3s ≈ 145s，留有余量 */
export const IMAGES_IN_BASE_BUDGET = 40;
/** 超出基础预算的正文图，每张加多少时间（实测约 3s/张，留 1s 余量） */
export const MS_PER_EXTRA_IMAGE = 4_000;
/**
 * 正文图走编辑器原生上传的槽位（现仅知乎专栏文章），给「上传超时 → 点重试」留的余量。
 * 为什么（2026-12-22 实测）：编辑器上传一张图只等约 30s，知乎图片服务偶发处理慢过 30s，
 * 图块亮「重试」，驱动点它接着等 —— 每次重试要先白等这 30s。
 * 驱动整篇最多点 ego-publish/platforms/zhihu-article.mjs 的 UPLOAD_RETRY_TOTAL_MAX 次（现 6 次）× 每次 35s。
 * ⚠ 那边的次数改了，这里要跟着改（测试会核对两边）。
 */
export const NATIVE_UPLOAD_RETRY_MS = 6 * 35_000;

/** 正文 HTML 里的 <img src> 个数（与 ego-publish 运行器的 expectImgs 同一口径）；读不到返回 0 */
export function countBodyImages(bodyFile) {
  let html = '';
  try {
    html = fs.readFileSync(bodyFile, 'utf8');
  } catch {
    return 0;
  }
  return (html.match(/<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi) || []).length;
}

/**
 * 槽位超时（毫秒）。
 * @param {{line:string, bodyFile?:string, nativeUpload?:boolean}} o
 *   line = image | longform | video；bodyFile = 投递单里的正文 HTML；
 *   nativeUpload = 这个槽位的正文图走编辑器原生上传（isNativeUploadSlot）—— 正文有图时再加一份重试余量
 */
export function slotTimeoutMs({ line, bodyFile, nativeUpload = false } = {}) {
  if (line === 'video') return BASE_VIDEO_MS;
  let extra = 0;
  if (line === 'longform') {
    const images = countBodyImages(bodyFile);
    extra = Math.max(0, images - IMAGES_IN_BASE_BUDGET) * MS_PER_EXTRA_IMAGE;
    if (nativeUpload && images > 0) extra += NATIVE_UPLOAD_RETRY_MS;
  }
  return BASE_IMAGE_LONGFORM_MS + extra;
}
