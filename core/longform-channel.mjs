#!/usr/bin/env node
// 06_tools/longform-channel.mjs — 长文线的**通道路由**（纯函数，无副作用，可单测）
//
// ── 它解决什么 ─────────────────────────────────────────────────────────
//   公众号长文有两条通道，承载能力差一个数量级：
//     · API 通道（wechat-article.mjs，draft/add）    —— 正文硬上限 **2 万字符**
//     · 网页通道（wechat-article-browser.mjs，ego lite 填 mp 编辑器）—— 承载约 3 万字
//   双语精译长文动辄 5~7 万字符 → API 通道**必撞墙**（002/003/004 期实测）。
//
//   以前撞墙 = 一条「明确失败并指路」的报错，人再手工改走网页通道。
//   现在：**按正文字符数自动选通道**（2026-11-26 用户决定：
//   「下期撞墙就用浏览器的方法贴进去」）→ 编排层不需要人盯着分流。
//
// ── 为什么是「按长度预判」而不是「先试 API 再降级」 ──────────────────────
//   API 通道在**上传封面之前**就查长度并退出（wechat-article.mjs 的 charLen(html) > cap
//   检查在 material/add_material 之前）→ 预判式路由**不占素材库配额**，也不产生垃圾草稿。
//   ⚠ 但 API 通道在「图床 URL 回填之后」还有**第二道**长度检查（回填会拉长字符数）
//     —— 那道预判不了 → 编排层仍保留**运行期降级**兜底（见 publish-all.mjs）。
//
// ── 槽位 key 不变 ───────────────────────────────────────────────────────
//   走哪条通道**不改槽位 key**（仍是 wechat-article）→ 台账、内容指纹、防重复闸门
//   全部照旧。换通道只是「用哪个脚本填单」变了。

import { charLen, WECHAT_CONTENT_MAX } from '../lib/longform.mjs';

/** 长文线里走**官方 API** 的通道（普通 node 跑，不开 TaskSpace、不碰浏览器） */
export const LONGFORM_API_KEYS = ['wechat-article'];

/**
 * 长文线的**浏览器兜底通道**。
 *
 * key = 平台 key（槽位 key 仍然是它本身，不变）。
 *   script        —— 填单脚本（ego lite 通道）
 *   mode          —— 正文通道：**只允许 html-paste**（wenyan HTML）
 *   spacePlatform —— 空间名里的平台段（要跟 API 通道的空间分开：
 *                    两条通道的表单形态不同，共用空间名会撞交割护栏）
 *   apiKey        —— 平台注册表里的 key（决定 automation 闸门与 limits）
 */
export const LONGFORM_BROWSER_FALLBACK = {
  'wechat-article': {
    script: 'platforms/wechat-article-browser.mjs',
    mode: 'html-paste',
    spacePlatform: 'wechat-article-browser',
    apiKey: 'wechat-article-browser',
    why: 'API draft/add 正文硬上限 2 万字符；双语精译长文 5~7 万字符必撞墙',
  },
  // 知乎长文**本来就是**浏览器通道（没有 API 通道）—— 登记进来是为了让
  // decideLongformChannel 对全部长文槽位都能给出确定答案（不留 'none' 的模糊地带）。
  'zhihu-article': {
    script: 'platforms/zhihu-article.mjs',
    mode: 'html-paste',
    spacePlatform: 'zhihu-article',
    apiKey: 'zhihu-article',
    why: '知乎专栏只有浏览器通道（编辑器 ≤10 万字符）',
  },
  // ── 2026-12-08 新增三家长文：全部**只有**浏览器通道 ──────────────────────
  //   三家都没有个人可用的发布 API（微博头条文章接口只对政务/媒体/机构开放；
  //   抖音文章无 OpenAPI；头条号「内容源同步」只对新闻媒体/国家机构开放）→
  //   登记进来是为了让 decideLongformChannel 对全部长文槽位都能给出确定答案。
  'weibo-article': {
    script: 'platforms/weibo-article.mjs',
    mode: 'html-paste',
    spacePlatform: 'weibo-article',
    apiKey: 'weibo-article',
    why: '微博长文（头条文章）无个人可用 API → 只有浏览器通道',
  },
  'douyin-article': {
    script: 'platforms/douyin-article.mjs',
    mode: 'html-paste',
    spacePlatform: 'douyin-article',
    apiKey: 'douyin-article',
    why: '抖音长文（文章）无 OpenAPI → 只有浏览器通道（正文 ≤2 万字符）',
  },
  'toutiao-article': {
    script: 'platforms/toutiao-article.mjs',
    mode: 'html-paste',
    spacePlatform: 'toutiao-article',
    apiKey: 'toutiao-article',
    why: '今日头条长文（头条号图文）无个人可用 API → 只有浏览器通道',
  },
  // ── B站专栏文章（2026-12-08 恢复上线）───────────────────────────────
  //   之前没有个人可用的发布 API（专栏投稿只能走创作中心网页）→ 只有浏览器通道。
  //   ⚠️ 图片走**两段式**（正文纯文本先粘 + 逐张把图片文件本体塞进剪贴板定点替换），
  //      不是普通 html-paste —— 脚本内部自己实现，见 platforms/bilibili-opus.mjs。
  'bilibili-opus': {
    script: 'platforms/bilibili-opus.mjs',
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
 * @param {string} o.bodyText  正文原文（HTML 全文，**与 API 通道用同一口径**）
 * @param {number} [o.apiMax]  API 通道硬上限（默认微信的 2 万字符）
 * @returns {{channel:'api'|'browser'|'none', reason:string, chars:number, max:number}}
 *   channel='none' → 这个 key 没有可用的通道（调用方应报错停下，不要瞎猜）
 */
export function decideLongformChannel({ key, bodyText, apiMax = WECHAT_CONTENT_MAX, fields = {}, needsBrowserControls = false }) {
  const k = String(key || '').trim();
  const chars = charLen(bodyText || '');
  const max = Number(apiMax) || WECHAT_CONTENT_MAX;

  if (!LONGFORM_API_KEYS.includes(k)) {
    // 非 API 长文线 → 走浏览器通道（本来就是）
    const fb = LONGFORM_BROWSER_FALLBACK[k];
    return fb
      ? { channel: 'browser', reason: '该长文线没有 API 通道 → 直接走浏览器通道', chars, max }
      : { channel: 'none', reason: '长文槽位「' + k + '」既没有 API 通道也没有浏览器兜底通道', chars, max };
  }

  // Wave 6A-fix (D3): API draft/add does not expose recommend_enabled / topics -> route to browser channel!
  const controls = ['collection', 'claim_source', 'original', 'ai_generated', 'recommend_enabled', 'topics']
    .filter((name) => {
      const value = fields[name];
      return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null && value !== '';
    });
  if ((needsBrowserControls || controls.length) && LONGFORM_BROWSER_FALLBACK[k]) {
    return {
      channel: 'browser',
      reason: '请求了浏览器专属控件（' + (controls.join(' / ') || 'recommend_enabled / topics') + '）→ 自动切公众号网页通道',
      chars,
      max,
    };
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
        '正文 ' + chars + ' 字符超 API 上限 ' + max + '，但这个长文槽位**没有浏览器兜底通道**' +
        '（长文平台不分期 → 不能切片绕）→ 停下让人工处理',
      chars,
      max,
    };
  }
  return {
    channel: 'browser',
    reason:
      '正文 ' + chars + ' 字符超 API 硬上限 ' + max + ' → 自动改走**浏览器通道**（' +
      fb.mode + ' + wenyan HTML；槽位 key 不变，台账/指纹照旧）',
    chars,
    max,
  };
}

/**
 * 运行期降级判据：API 通道**跑完之后**失败，且失败原因明确是「正文长度超限」
 * → 该改走浏览器通道。
 *
 * ⚠ 只认「长度类」失败：别的失败（登录态、IP 白名单、素材配额）降级也没用，
 *   而且降级会多占一次素材库配额 → 不能瞎降级。
 *
 * @param {string} out API 通道的完整输出
 * @returns {{degrade:boolean, why:string}}
 */
export function isLengthFailure(out) {
  const s = String(out || '');
  // ① 脚本自己的失败文案（最准）：「正文 N 字符超微信 draft/add 硬上限 20000」
  if (/字符超微信\s*draft\/add\s*硬上限/.test(s)) {
    return { degrade: true, why: 'API 通道报「正文超 draft/add 硬上限」' };
  }
  // ② 转存后第二道检查：「转存后正文 N 字符超微信 draft/add 硬上限」
  if (/转存后正文.*字符超/.test(s)) {
    return { degrade: true, why: 'API 通道报「转存后正文超上限」（图床 URL 回填把正文拉长了）' };
  }
  // ③ 微信侧长度类 errcode（45166 = 内容长度超限）
  if (/errcode["'=:\s]*45166/.test(s)) {
    return { degrade: true, why: '微信回 errcode 45166（正文长度超限）' };
  }
  return { degrade: false, why: '' };
}
