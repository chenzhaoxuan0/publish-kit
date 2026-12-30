// 06_tools/lib/registry.mjs — Single canonical platform & variant registry

import { deriveRegistryOverlay } from './schema-loader.mjs';
//
// Consolidates platform metadata, transport routing, limits, measured timings,
// and business-line classification from:
//   - .agents/skills/ego-publish/lib/platforms.mjs
//   - 06_tools/delivery-plan.mjs (PLATFORM_LIMITS, VIDEO_LIMITS)
//   - 06_tools/longform-channel.mjs (LONGFORM_API_KEYS, LONGFORM_BROWSER_FALLBACK)
//   - 06_tools/publish-all.mjs (script maps)
//   - .agents/skills/ego-publish/lib/plan.mjs (labels)
//
// 正文网址政策（2026-12-09 用户定，先例 3bba009 抖音长文）：全平台 forbid_url=false，
// 体检只提醒不拦（多平台实证带网址可发）。spec 级 limits（sources.yaml / 上游 manifest）里的
// 「禁…网址/链接」文案同样只提醒 —— forbid_url 仅作按平台的显式开关，没有平台打开它。
// 联系方式禁令（forbid_contact / spec 级显式禁令）保留为硬错误，人工槽位也不降级。

export const REGISTRY = {
  // ── Image-Text ──────────────────────────────────────────────────────────
  wechat: {
    key: 'wechat',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: '公众号',
    aliases: ['公众号', '微信', 'weixin', 'wechat', 'gzh'],
    transport: 'api',
    script: 'platforms/wechat.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 20,
      body_max: 1265,
      // 字节线**只作参考、不再拦发布**（2026-12-10 用户裁定 + 实测证据）：
      //   微信 newspic 的真硬上限是**字符数** 1265（preflight 按 code point 判，发布脚本里硬拦）。
      //   2200 这条字节线是「字符 vs 字节」口径混淆的产物，已把 2603 / 2662 / 2678 字节的正常稿全拦在门外。
      //   字节侧只有一次真事故（2858 字节 / 1250 字符），已知成功到 2678 字节；
      //   2026-12-10 补推 TOPYS（2741 字节 / 981 字）与字体天下（2762 字节 / 970 字）也都实测通过。
      body_max_bytes: 2678,
      images_max: 20,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 21,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://mp.weixin.qq.com',
  },

  douyin: {
    key: 'douyin',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: '抖音',
    aliases: ['抖音', 'douyin', 'dy'],
    transport: 'ego-lite',
    script: 'platforms/douyin.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 20,
      body_max: 900,
      forbid_url: false,
      forbid_contact: true,
    },
    exclusive: true,
    measured: 78,
    measuredVideo: 90,
    spaceSuffix: '',
    url: 'https://creator.douyin.com/creator-micro/content/upload',
  },

  zhihu: {
    key: 'zhihu',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: '知乎',
    aliases: ['知乎', 'zhihu'],
    transport: 'ego-lite',
    script: 'platforms/zhihu.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 26,
    measuredVideo: 104,
    spaceSuffix: '',
    url: 'https://www.zhihu.com/creator',
  },

  weibo: {
    key: 'weibo',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: '微博',
    aliases: ['微博', 'weibo', 'sina'],
    transport: 'ego-lite',
    script: 'platforms/weibo.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 28,
    measuredVideo: 82,
    spaceSuffix: '',
    url: 'https://weibo.com/upload/channel',
  },

  xiaohongshu: {
    key: 'xiaohongshu',
    contentType: 'image-text',
    kind: 'image',
    automation: 'manual',
    enabled: true,
    label: '小红书',
    aliases: ['小红书', 'xiaohongshu', 'xhs', 'rednote'],
    transport: 'none',
    script: null,
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 20,
      body_max: 1000,
      images_max: 18,
      tags_max: 10,
      forbid_url: false,
      forbid_contact: true,
    },
    measured: null,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://creator.xiaohongshu.com/publish/publish?target=image',
  },

  // ── Video ───────────────────────────────────────────────────────────────
  'douyin-video': {
    key: 'douyin-video',
    baseKey: 'douyin',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: '抖音',
    aliases: ['douyin-video', '抖音视频', '抖音·视频'],
    transport: 'ego-lite',
    script: 'platforms/douyin-video.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      // R10 实测：视频线「作品描述 0/30」（旧 20 是图文线口径；schema overlay 同口径）
      title_max: 30,
      body_max: 1000,
      body_warn: 900,
      forbid_url: false,
      forbid_contact: true,
    },
    measured: 90,
    measuredVideo: 90,
    spaceSuffix: '-video',
    url: 'https://creator.douyin.com/creator-micro/content/upload',
  },

  'zhihu-video': {
    key: 'zhihu-video',
    baseKey: 'zhihu',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: '知乎',
    aliases: ['zhihu-video', '知乎视频', '知乎·视频'],
    transport: 'ego-lite',
    script: 'platforms/zhihu-video.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    // 驱动契约事实（非 schema 事实）：zhihu-video.mjs:227 对缺封面 requireArg 硬抛。
    requiresCover: true,
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 104,
    measuredVideo: 104,
    spaceSuffix: '-video',
    url: 'https://www.zhihu.com/creator',
  },

  'weibo-video': {
    key: 'weibo-video',
    baseKey: 'weibo',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: '微博',
    aliases: ['weibo-video', '微博视频', '微博·视频'],
    transport: 'ego-lite',
    script: 'platforms/weibo-video.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    // 驱动契约事实：weibo-video.mjs:222 对缺封面 requireArg 硬抛。
    requiresCover: true,
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 82,
    measuredVideo: 82,
    spaceSuffix: '-video',
    url: 'https://weibo.com/upload/channel',
  },

  'toutiao-video': {
    key: 'toutiao-video',
    // 头条在平台表里的基准 key 是 toutiao-article（没有裸 toutiao 条目）
    baseKey: 'toutiao-article',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: '头条视频',
    aliases: ['toutiao-video', '头条视频', '头条·视频', '西瓜视频'],
    transport: 'ego-lite',
    script: 'platforms/toutiao-video.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    // R12 探针（media-gated-probe §1）起的新整线；R14-B 起封面 fields.cover（optional，本地上传线
    // 四点击 + blob 回读，见 schema note）由驱动可选补齐 —— 驱动对缺封面**不硬抛**（无资产维持
    // 现状交人工），故不挂 requiresCover（该标记语义 = 驱动 requireArg 硬抛，前置 block 用）。
    // 话题/合集/扩展链接仍未纳入（见 schema unsupported note）。limits 随 schema overlay 落。
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: null,
    measuredVideo: null,
    spaceSuffix: '-video',
    url: 'https://mp.toutiao.com/profile_v4/xigua/upload-video',
  },

  bilibili: {
    key: 'bilibili',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: 'B站',
    aliases: ['B站', 'b站', 'bilibili', 'bili', '哔哩哔哩'],
    transport: 'ego-lite',
    script: 'platforms/bilibili.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    // 驱动契约事实：bilibili.mjs:232 对缺封面 requireArg 硬抛（schema 里 cover* 仍 optional，
    // 这是驱动侧的硬约束 —— R10 code-audit A-1「晚失败」主案例，缺封面早 block，不烧转码）。
    requiresCover: true,
    limits: {
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 118,
    measuredVideo: 118,
    spaceSuffix: '-video',
    url: 'https://member.bilibili.com/platform/upload/video/frame',
  },

  shipinhao: {
    key: 'shipinhao',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: '视频号',
    aliases: ['视频号', 'shipinhao', 'sph', 'wxchannels'],
    transport: 'ego-lite',
    script: 'platforms/shipinhao.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    // 驱动契约事实：shipinhao.mjs:440 对缺封面 requireArg 硬抛。
    requiresCover: true,
    limits: {
      title_max: 16,
      title_bad_chars: /[-#，,]/g,
      forbid_url: false,
      forbid_contact: true,
    },
    measured: 48,
    measuredVideo: 48,
    spaceSuffix: '-video',
    url: 'https://channels.weixin.qq.com/platform/home',
  },

  'xiaohongshu-video': {
    key: 'xiaohongshu-video',
    baseKey: 'xiaohongshu',
    contentType: 'video',
    kind: 'video',
    automation: 'manual',
    enabled: true,
    label: '小红书',
    aliases: ['xiaohongshu-video', '小红书视频', '小红书·视频'],
    transport: 'none',
    script: null,
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 20,
      body_max: 1000,
      tags_max: 10,
      forbid_url: false,
      forbid_contact: true,
    },
    measured: null,
    measuredVideo: null,
    spaceSuffix: '-video',
    url: 'https://creator.xiaohongshu.com/publish/publish?target=video',
  },

  // ── Longform & Card-Pack ────────────────────────────────────────────────
  'wechat-article': {
    key: 'wechat-article',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '公众号长文',
    ledgerLabel: '公众号',
    aliases: ['公众号长文', '公众号文章', 'wechat-article', 'gzh-article'],
    transport: 'auto-degrade',
    script: 'platforms/wechat-article.mjs',
    fallbackScript: 'platforms/wechat-article-browser.mjs',
    degradeCharLimit: 20000,
    limits: {
      title_max: 64,
      body_max: 20000,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 40,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://mp.weixin.qq.com',
  },

  'wechat-article-browser': {
    key: 'wechat-article-browser',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '公众号文章·网页通道',
    aliases: ['公众号网页通道', '公众号文章网页', 'wechat-article-browser'],
    transport: 'ego-lite',
    script: 'platforms/wechat-article-browser.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 64,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 65,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://mp.weixin.qq.com/',
  },

  'zhihu-article': {
    key: 'zhihu-article',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '知乎专栏文章',
    ledgerLabel: '知乎',
    aliases: ['知乎专栏文章', '知乎专栏', 'zhihu-article', 'zhuanlan'],
    transport: 'ego-lite',
    script: 'platforms/zhihu-article.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 100,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 90,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://www.zhihu.com/creator',
  },

  'weibo-article': {
    key: 'weibo-article',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '微博长文',
    aliases: ['微博长文', '微博头条文章', '微博文章', 'weibo-article', 'ttarticle'],
    transport: 'ego-lite',
    script: 'platforms/weibo-article.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 32,
      body_max: 90000,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 90,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://card.weibo.com/article/v5/editor#/draft',
  },

  'douyin-article': {
    key: 'douyin-article',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '抖音长文',
    aliases: ['抖音长文', '抖音文章', 'douyin-article'],
    transport: 'ego-lite',
    script: 'platforms/douyin-article.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 30,
      body_max: 20000,
      body_min_bytes: 500,
      // 2026-12-09 用户定：抖音长文正文允许网址 —— 首篇（后AlphaGo，douyin.com/article/7716852946134191395）
      // 带网址实证可发。体检降为提醒（不拦）。联系方式禁令保留。
      forbid_url: false,
      forbid_contact: true,
    },
    measured: 100,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new',
  },

  'toutiao-article': {
    key: 'toutiao-article',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: '今日头条长文',
    aliases: ['今日头条长文', '头条长文', '头条号图文', 'toutiao-article', 'toutiao'],
    transport: 'ego-lite',
    script: 'platforms/toutiao-article.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 30,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 90,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://mp.toutiao.com/profile_v4/graphic/publish',
  },

  'toutiao-post': {
    key: 'toutiao-post',
    baseKey: 'toutiao-article',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: '头条微头条',
    aliases: ['toutiao-post', '微头条', '头条微头条', 'weitoutiao'],
    transport: 'ego-lite',
    script: 'platforms/toutiao-post.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      images_max: 9,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 35,
    measuredVideo: null,
    spaceSuffix: '-post',
    url: 'https://mp.toutiao.com/profile_v4/weitoutiao/publish',
  },

  'bilibili-opus': {
    key: 'bilibili-opus',
    contentType: 'longform',
    kind: 'longform',
    automation: 'auto',
    enabled: true,
    label: 'B站专栏文章',
    ledgerLabel: 'B站',
    aliases: ['B站专栏', 'B站专栏文章', 'bilibili-column', 'B站投稿', 'bilibili-opus'],
    transport: 'ego-lite',
    script: 'platforms/bilibili-opus.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 50,
      body_max: 100000,
      body_min_bytes: 500,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 125,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://member.bilibili.com/platform/upload/text/new-article',
  },

  'xiaohongshu-card': {
    key: 'xiaohongshu-card',
    contentType: 'card-pack',
    kind: 'longform',
    automation: 'manual',
    enabled: true,
    label: '小红书卡片',
    aliases: ['小红书卡片', '小红书长文', '小红书贴图', 'xiaohongshu-card', 'xhs-card'],
    transport: 'none',
    script: null,
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 20,
      body_max: 1000,
      body_min: 100,
      body_min_bytes: 100,
      images_max: 18,
      tags_max: 10,
      forbid_url: false,
      forbid_contact: true,
    },
    measured: null,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://creator.xiaohongshu.com',
  },

  // ── Official API International Targets (Wave 6A, 100% API coverage) ─────
  'youtube-video': {
    key: 'youtube-video',
    contentType: 'video',
    kind: 'video',
    automation: 'auto',
    enabled: true,
    label: 'YouTube',
    aliases: ['youtube', 'youtube-video', 'yt', '油管'],
    transport: 'api',
    script: 'platforms/youtube-video.mjs',
    fallbackScript: null,
    degradeCharLimit: null,
    limits: {
      title_max: 100,
      body_max: 5000,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 12,
    measuredVideo: 12,
    spaceSuffix: '-video',
    url: 'https://studio.youtube.com',
  },

  'x-post': {
    key: 'x-post',
    contentType: 'image-text',
    kind: 'image',
    automation: 'auto',
    enabled: true,
    label: 'X',
    aliases: ['x', 'x-post', 'twitter'],
    transport: 'ego-lite',
    script: 'platforms/x-post-browser.mjs',
    fallbackScript: 'platforms/x-post.mjs',
    degradeCharLimit: null,
    limits: {
      body_max: 280,
      images_max: 4,
      forbid_url: false,
      forbid_contact: false,
    },
    measured: 25,
    measuredVideo: null,
    spaceSuffix: '',
    url: 'https://x.com/compose/post',
  },
};

export function applySchemaOverlay(schemasDir) {
  const overlay = deriveRegistryOverlay(schemasDir ? { schemasDir } : undefined);
  for (const [slotKey, ov] of Object.entries(overlay)) {
    const existing = REGISTRY[slotKey] || {};
    const merged = {
      ...existing,
      ...ov,
      limits: { ...(existing.limits || {}), ...(ov.limits || {}) },
      aliases: existing.aliases || [ov.label, slotKey],
      spaceSuffix: existing.spaceSuffix ?? (ov.kind === 'video' ? '-video' : ''),
      ledgerLabel: existing.ledgerLabel || ov.label,
    };
    // SSOT convergence: requiresCover is derived solely from target cover_spec
    if (!ov.requiresCover) delete merged.requiresCover;
    REGISTRY[slotKey] = merged;
  }
  return REGISTRY;
}
applySchemaOverlay();

export const LONGFORM_KEYS = Object.freeze(
  Object.keys(REGISTRY).filter(
    (k) => REGISTRY[k].kind === 'longform' && k !== 'wechat-article-browser'
  )
);

export const MANUAL_KEYS = Object.freeze(
  Object.keys(REGISTRY).filter(
    (k) => REGISTRY[k].enabled !== false && REGISTRY[k].automation === 'manual'
  )
);

export const AUTO_KEYS = Object.freeze(
  Object.keys(REGISTRY).filter(
    (k) => REGISTRY[k].enabled !== false && REGISTRY[k].automation === 'auto'
  )
);

/** Normalize a slot key like `douyin-video` to its base platform key (`douyin`). */
export function baseKey(k) {
  return String(k || '').trim().replace(/-video$/i, '');
}

/** Return the canonical registry spec for a platform or slot key (optionally scoped by line). */
export function getPlatformSpec(key, line) {
  const k = String(key || '').trim();
  if (!k) return null;
  const l = String(line || '').trim().toLowerCase();
  if (l === 'video' && !k.endsWith('-video')) {
    if (REGISTRY[`${k}-video`]) return REGISTRY[`${k}-video`];
    if (REGISTRY[k]?.kind === 'video') return REGISTRY[k];
  }
  if (REGISTRY[k]) return REGISTRY[k];
  const base = baseKey(k);
  return REGISTRY[base] || null;
}

/** Return true when this slot uses an API transport (including auto-degrade within char limit). */
export function isApiTransport(key, line, bodyLen) {
  const spec = getPlatformSpec(key, line);
  if (!spec || spec.enabled === false) return false;
  if (spec.transport === 'api') return true;
  if (spec.transport === 'auto-degrade') {
    if (bodyLen === undefined || bodyLen === null) return true;
    const len = Number(bodyLen);
    if (Number.isNaN(len)) return true;
    const limit = spec.degradeCharLimit ?? Infinity;
    return len <= limit;
  }
  return false;
}

// The first role is the primary driver input. A secondary cover cannot replace it.
// Derived from SSOT assets.cover_spec (required_tier / required_tier_by_transport).
export function primaryCoverRoles(slot, transport) {
  const spec = REGISTRY[slot];
  const slots = spec?.coverSpec?.slots || [];
  if (!slots.length) return [];
  const effectiveTier = (sl) => {
    if (transport && sl.required_tier_by_transport && Object.hasOwn(sl.required_tier_by_transport, transport)) {
      return sl.required_tier_by_transport[transport];
    }
    return sl.required_tier;
  };
  const required = slots.find((sl) => effectiveTier(sl) === 'runtime' || effectiveTier(sl) === 'schema');
  if (!required) return [];
  return [
    required.key,
    ...(required.aliases || []),
    ...(required.legacy_aliases || []),
  ].filter(Boolean);
}

/** Return true if key belongs to a longform / card-pack channel. */
export function isLongformKey(key) {
  const k = String(key || '').trim();
  return Boolean(REGISTRY[k]?.kind === 'longform');
}

/** Determine the canonical business line (`image` | `video` | `longform`) for a slot or ledger entry. */
export function lineOfSlot(slotKey, entry = {}) {
  const k = String(slotKey || '').trim();
  if (isLongformKey(k)) return 'longform';
  const explicit = String(entry?.line || '').trim().toLowerCase();
  if (explicit === 'video') return 'video';
  if (explicit === 'longform') return 'longform';
  if (explicit === 'image' || explicit === '图文') return 'image';
  const spec = REGISTRY[k];
  if (spec?.kind === 'video') return 'video';
  if (spec?.kind === 'longform') return 'longform';
  if (k.endsWith('-video')) return 'video';
  return 'image';
}

/** Compute the canonical ledger slot key from platform key, business line, and twin presence. */
export function slotKeyOf(key, line, hasTwin = false) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (isLongformKey(k) || line === 'longform') return k;
  if (k.endsWith('-video')) return k;
  if (String(line || '').trim().toLowerCase() === 'video') {
    if (REGISTRY[k]?.kind === 'video') return k;
    const twinExists = Array.isArray(hasTwin)
      ? hasTwin.some(
          (p) => p?.key === k && String(p?.line || 'image').trim().toLowerCase() !== 'video'
        )
      : Boolean(hasTwin);
    return twinExists ? `${k}-video` : k;
  }
  return k;
}

/** Return display label for a platform/slot, preferring sourceEntry.label over registry label. */
export function labelOf(key, line, sourceEntry) {
  if (sourceEntry?.label) return sourceEntry.label;
  return getPlatformSpec(key, line)?.label || String(key || '');
}

/** Resolve a platform label, alias, or slot key to its canonical registry key (or ''). */
export function keyOf(labelOrAlias) {
  const raw = String(labelOrAlias || '').trim();
  if (!raw) return '';
  if (REGISTRY[raw]) return raw;

  // Exact label match (prefer non-`-video` base entries when labels collide)
  const entries = Object.values(REGISTRY);
  const nonVideoLabel = entries.find((e) => !e.key.endsWith('-video') && e.label === raw);
  if (nonVideoLabel) return nonVideoLabel.key;
  const anyLabel = entries.find((e) => e.label === raw);
  if (anyLabel) return anyLabel.key;

  const lower = raw.toLowerCase();
  const compact = lower.replace(/\s+/g, '');
  if (REGISTRY[lower]) return lower;
  for (const e of entries) {
    for (const a of e.aliases || []) {
      const al = String(a).toLowerCase();
      if (al === lower || al.replace(/\s+/g, '') === compact) return e.key;
    }
  }
  return '';
}

/** Hard gate: throw if a platform is unknown, retired, or manual-only (e.g. xiaohongshu). */
export function assertAutoAllowed(key) {
  const k = String(key || '').trim();
  const spec = REGISTRY[k] || getPlatformSpec(k);
  if (!spec) throw new Error(`未知平台：${k}`);
  if (spec.enabled === false) {
    throw new Error(`平台「${spec.label}」已下线（${spec.retiredReason || '渠道已放弃'}）。`);
  }
  if (spec.automation !== 'auto') {
    throw new Error(
      `平台「${spec.label}」（${spec.key}）不做自动化（automation: ${spec.automation}）。` +
        '正确做法：备料 → 人工发布 → 把链接告诉 agent 回填台账。'
    );
  }
  return true;
}
