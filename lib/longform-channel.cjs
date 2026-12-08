// lib/longform-channel.cjs — 长文线通道路由（纯函数，无副作用）
//
// 公众号长文两条通道：
//   · API 通道（platforms/wechat-article.cjs）           —— draft/add 硬上限 2 万字符
//   · 浏览器通道（platforms/wechat-article-browser.cjs） —— 网页编辑器可承载长文本
// 其余长文平台（知乎/微博/抖音/头条/B站专栏）无个人可用发布 API，统一走浏览器通道。

const { charLen, WECHAT_CONTENT_MAX } = require('./longform.cjs');

/** 长文线里走官方 API 的通道 */
const LONGFORM_API_KEYS = ['wechat-article'];

/** 长文线浏览器通道映射表 */
const LONGFORM_BROWSER_FALLBACK = {
  'wechat-article': {
    script: 'platforms/wechat-article-browser.cjs',
    mode: 'html-paste',
    spacePlatform: 'wechat-article-browser',
    apiKey: 'wechat-article-browser',
    why: 'API draft/add 正文硬上限 2 万字符，超限自动改走网页编辑器粘贴',
  },
  'zhihu-article': {
    script: 'platforms/zhihu-article.cjs',
    mode: 'html-paste',
    spacePlatform: 'zhihu-article',
    apiKey: 'zhihu-article',
    why: '知乎专栏只有浏览器通道（编辑器 ≤10 万字符）',
  },
  'weibo-article': {
    script: 'platforms/weibo-article.cjs',
    mode: 'html-paste',
    spacePlatform: 'weibo-article',
    apiKey: 'weibo-article',
    why: '微博长文（头条文章）无个人可用 API → 只有浏览器通道',
  },
  'douyin-article': {
    script: 'platforms/douyin-article.cjs',
    mode: 'html-paste',
    spacePlatform: 'douyin-article',
    apiKey: 'douyin-article',
    why: '抖音长文（文章）无 OpenAPI → 只有浏览器通道（正文 ≤2 万字符）',
  },
  'toutiao-article': {
    script: 'platforms/toutiao-article.cjs',
    mode: 'html-paste',
    spacePlatform: 'toutiao-article',
    apiKey: 'toutiao-article',
    why: '今日头条长文（头条号图文）无个人可用 API → 只有浏览器通道',
  },
  'bilibili-opus': {
    script: 'platforms/bilibili-opus.cjs',
    mode: 'html-paste',
    spacePlatform: 'bilibili-opus',
    apiKey: 'bilibili-opus',
    why: 'B站专栏文章无发布 API（只能创作中心网页）→ 只有浏览器通道',
  },
};

/**
 * 决定长文槽位走哪条通道。
 *
 * @param {object} o
 * @param {string} o.key       平台 key（如 wechat-article）
 * @param {string} o.bodyText  正文原文（HTML 全文）
 * @param {number} [o.apiMax]  API 通道硬上限（默认微信 2 万字符）
 * @returns {{channel:'api'|'browser'|'none', reason:string, chars:number, max:number}}
 */
function decideLongformChannel({ key, bodyText, apiMax = WECHAT_CONTENT_MAX }) {
  const k = String(key || '').trim();
  const chars = charLen(bodyText || '');
  const max = Number(apiMax) || WECHAT_CONTENT_MAX;

  if (!LONGFORM_API_KEYS.includes(k)) {
    const fb = LONGFORM_BROWSER_FALLBACK[k];
    return fb
      ? { channel: 'browser', reason: '该长文线没有 API 通道 → 直接走浏览器通道', chars, max }
      : { channel: 'none', reason: '长文槽位「' + k + '」既没有 API 通道也没有浏览器兜底通道', chars, max };
  }

  if (chars <= max) {
    return {
      channel: 'api',
      reason: '正文 ' + chars + ' 字符 ≤ API 上限 ' + max + ' → 走 API 通道（不碰浏览器）',
      chars,
      max,
    };
  }

  const fb = LONGFORM_BROWSER_FALLBACK[k];
  if (!fb) {
    return {
      channel: 'none',
      reason:
        '正文 ' + chars + ' 字符超 API 上限 ' + max + '，但这个长文槽位没有浏览器兜底通道' +
        '（长文平台不分期 → 不能切片绕）→ 停下让人工处理',
      chars,
      max,
    };
  }
  return {
    channel: 'browser',
    reason:
      '正文 ' + chars + ' 字符超 API 硬上限 ' + max + ' → 自动改走浏览器通道（' +
      fb.mode + '；槽位 key 不变）',
    chars,
    max,
  };
}

/**
 * 运行期降级判据：API 通道失败且明确因「正文长度超限」失败 → 建议改走浏览器通道。
 *
 * @param {string} out API 通道完整输出
 * @returns {{degrade:boolean, why:string}}
 */
function isLengthFailure(out) {
  const s = String(out || '');
  if (/字符超微信\s*draft\/add\s*硬上限/.test(s)) {
    return { degrade: true, why: 'API 通道报「正文超 draft/add 硬上限」' };
  }
  if (/转存后正文.*字符超/.test(s)) {
    return { degrade: true, why: 'API 通道报「转存后正文超上限」（图床 URL 回填把正文拉长了）' };
  }
  if (/errcode["'=:\s]*45166/.test(s)) {
    return { degrade: true, why: '微信回 errcode 45166（正文长度超限）' };
  }
  return { degrade: false, why: '' };
}

module.exports = {
  LONGFORM_API_KEYS,
  LONGFORM_BROWSER_FALLBACK,
  decideLongformChannel,
  isLengthFailure,
};
