// lib/platforms.cjs — **平台注册表**（唯一事实源）
//
// 收拢每个平台的：
//   label       中文名
//   url         创作页地址（登录探针用）
//   api         是否默认走官方 API（不经浏览器）
//   automation  auto | manual —— **manual = 零自动化**（工具只拦不破例）
//   kinds       支持哪些形态（image / video / longform）
//   script      形态 → 平台脚本文件名
//   measured    实测填单耗时（秒），编排时**最慢的先发**
//   limits      平台硬限制（**有实测依据的才写这里**）
//   alias       中文名/别名 → 平台 key
//   detect      异步登录态探针（兼容 Playwright 同步与 ego 异步 page.url()）

/** 平台注册表 */
const PLATFORMS = {
  douyin: {
    label: '抖音',
    url: 'https://creator.douyin.com/creator-micro/content/upload',
    api: false,
    automation: 'auto',
    kinds: ['image', 'video', 'longform'],
    script: {
      image: 'douyin.cjs',
      video: 'douyin.cjs',
      longform: 'douyin-article.cjs',
    },
    measured: { image: 78, video: 116, longform: 100 },
    limits: {
      image: { titleMax: 30, bodyMax: 900, maxImages: 35 },
      video: { titleMax: 30, bodyMax: 900 },
      longform: { titleMax: 30, bodyMax: 20000, allowUrls: true },
    },
    alias: ['抖音', 'douyin', 'dy'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/login|passport/i.test(u)) return false;
      return page
        .evaluate(() => {
          const t = (document.body && document.body.innerText) || '';
          return (
            !!document.querySelector('input[type=file]') ||
            t.includes('抖音号') ||
            t.includes('作品管理') ||
            t.includes('发布作品') ||
            t.includes('发布文章') ||
            t.length > 2000
          );
        })
        .catch(() => false);
    },
  },

  bilibili: {
    label: 'B站',
    url: 'https://member.bilibili.com/platform/upload/video/frame',
    api: false,
    automation: 'auto',
    kinds: ['video', 'longform'], // ⚠️ B站没有图文线
    script: {
      video: 'bilibili.cjs',
      longform: 'bilibili-opus.cjs',
    },
    measured: { video: 69, longform: 125 },
    limits: {
      video: { titleMax: 80 },
      longform: { titleMax: 50, bodyMax: 100000, allowUrls: true },
    },
    alias: ['B站', 'b站', 'bilibili', 'bili', '哔哩哔哩'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/passport\.bilibili\.com/i.test(u)) return false;
      return page
        .evaluate(
          () =>
            ((document.body && document.body.innerText) || '').includes('投稿') ||
            !!document.querySelector('input[type=file]')
        )
        .catch(() => false);
    },
  },

  zhihu: {
    label: '知乎',
    url: 'https://www.zhihu.com/creator',
    api: false,
    automation: 'auto',
    kinds: ['image', 'video', 'longform'],
    script: {
      image: 'zhihu-pin.cjs',
      video: 'zhihu.cjs',
      longform: 'zhihu-article.cjs',
    },
    measured: { image: 27, video: 76, longform: 90 },
    limits: {
      image: {},
      video: { titleMax: 100 },
      longform: { titleMax: 100, allowUrls: true },
    },
    alias: ['知乎', 'zhihu'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/signin|login/i.test(u)) return false;
      return page
        .evaluate(() => ((document.body && document.body.innerText) || '').includes('分享此刻的想法'))
        .catch(() => false);
    },
  },

  weibo: {
    label: '微博',
    url: 'https://weibo.com/upload/channel',
    api: false,
    automation: 'auto',
    kinds: ['image', 'video', 'longform'],
    script: {
      image: 'weibo-image.cjs',
      video: 'weibo.cjs',
      longform: 'weibo-article.cjs',
    },
    measured: { image: 14, video: 40, longform: 90 },
    limits: {
      image: { bodySoftMax: 900 },
      video: {},
      longform: { titleMax: 32, bodyMax: 90000, allowUrls: true },
    },
    alias: ['微博', 'weibo', 'sina'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/passport\.weibo|signin|newlogin/i.test(u)) return false;
      return page
        .evaluate(
          () =>
            !!document.querySelector('input[type=file]') ||
            ((document.body && document.body.innerText) || '').includes('发布')
        )
        .catch(() => false);
    },
  },

  shipinhao: {
    label: '视频号',
    url: 'https://channels.weixin.qq.com/platform/home',
    api: false,
    automation: 'auto',
    kinds: ['video'],
    script: { video: 'shipinhao.cjs' },
    measured: { video: 42 },
    // 视频号短标题 ≤16 字 —— 全链路**唯一会 throw** 的标题上限
    limits: { video: { titleMax: 16 } },
    alias: ['视频号', 'sph', 'shipinhao', 'wxchannels'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/login/i.test(u)) return false;
      const probe = () =>
        page
          .evaluate(() => {
            const body = (document.body && document.body.innerText) || '';
            const RE_ID = /视频号\s*ID/i;
            const RE_FOLLOWER = /关注者/;
            const RE_ASSISTANT = /视频号\s*[·・]?\s*助手/;
            const RE_PUBLISH = /发表视频/;
            const hit = (re) => re.test(body);
            let ok = hit(RE_ID) || hit(RE_FOLLOWER) || hit(RE_ASSISTANT) || hit(RE_PUBLISH);
            if (!ok) {
              const parts = [];
              const walk = (root) => {
                for (const el of root.querySelectorAll('*')) {
                  if (el.shadowRoot) walk(el.shadowRoot);
                }
                const t = root.textContent || '';
                if (t) parts.push(t);
              };
              walk(document);
              const deep = parts.join('\n');
              ok = RE_ID.test(deep) || RE_FOLLOWER.test(deep) || RE_PUBLISH.test(deep);
            }
            return { ok };
          })
          .catch(() => null);

      const deadline = Date.now() + 12000;
      for (;;) {
        const p = await probe();
        if (p && p.ok) return true;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, 1200));
      }
    },
  },

  wechat: {
    label: '公众号',
    url: 'https://mp.weixin.qq.com',
    api: true, // 默认走官方 API，不经浏览器（长文 >20000 字时路由到网页通道）
    automation: 'auto',
    kinds: ['image', 'longform'],
    script: {
      image: 'wechat.cjs',
      longform: 'wechat-article.cjs',
      longformBrowser: 'wechat-article-browser.cjs',
    },
    measured: { image: 5, longform: 40 },
    limits: {
      image: { titleMax: 20, bodyMax: 1265, bodyMaxBytes: 2200 },
      longform: { titleMax: 64, bodyMax: 20000, allowUrls: true },
    },
    alias: ['公众号', '微信', 'weixin', 'wechat', 'gzh'],
    hasCredentials(cfg) {
      return !!(cfg.hint('wechat', 'app_id') && cfg.hint('wechat', 'app_secret'));
    },
  },

  toutiao: {
    label: '今日头条',
    url: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    api: false,
    automation: 'auto',
    kinds: ['longform'],
    script: { longform: 'toutiao-article.cjs' },
    measured: { longform: 90 },
    limits: {
      longform: { titleMax: 30, allowUrls: true },
    },
    alias: ['今日头条', '头条', '头条号', 'toutiao'],
    async detect(page) {
      const u = String((await Promise.resolve(page.url())) || '');
      if (/login|signin|passport/i.test(u)) return false;
      return page
        .evaluate(() => {
          const t = (document.body && document.body.innerText) || '';
          return t.includes('请输入文章标题') || t.includes('创作中心') || t.includes('作品声明');
        })
        .catch(() => false);
    },
  },

  xiaohongshu: {
    label: '小红书',
    url: 'https://creator.xiaohongshu.com/publish/publish?target=image',
    api: false,
    automation: 'manual',
    kinds: [],
    script: {},
    measured: {},
    limits: {},
    alias: ['小红书', 'xiaohongshu', 'xhs', 'rednote'],
  },
};

/** 旧名保留：doctor / login 消费的是这张表 */
const PLATFORM_LOGIN = PLATFORMS;

function keys() {
  return Object.keys(PLATFORMS);
}

function get(k) {
  return PLATFORMS[k];
}

/** 把用户输入的中文/别名解析成平台 key */
function resolve(input) {
  if (!input) return '';
  const s = String(input).trim().toLowerCase();
  if (PLATFORMS[s]) return s;
  for (const [k, p] of Object.entries(PLATFORMS)) {
    if ((p.alias || []).some((a) => a.toLowerCase() === s)) return k;
  }
  return '';
}

/**
 * 自动化闸门：零自动化平台工具只拦不破例。
 * @throws {Error} 该平台不允许自动化
 */
function assertAutoAllowed(k) {
  const p = PLATFORMS[k];
  if (!p) return;
  if (p.automation === 'manual') {
    throw new Error(
      `平台 ${p.label || k} 被标记为**零自动化**（automation: manual）。\n` +
        `  这是账号级决策，工具不会替你破例。\n` +
        `  清单里请用 via: manual（只备料，不执行任何自动化）。`
    );
  }
}

/** 该平台支持哪些形态 */
function kindsOf(k) {
  return PLATFORMS[k]?.kinds || [];
}

/** 该平台该形态的脚本文件（没有这一形态 → null） */
function scriptOf(k, kind) {
  return PLATFORMS[k]?.script?.[kind] || null;
}

/** 该平台该形态的实测耗时（秒）；没有数据 → undefined */
function measuredOf(k, kind) {
  return PLATFORMS[k]?.measured?.[kind];
}

/** 该平台该形态的标题上限；没有实测依据的 → undefined */
function titleLimitOf(k, kind) {
  return PLATFORMS[k]?.limits?.[kind]?.titleMax;
}

module.exports = {
  PLATFORMS,
  PLATFORM_LOGIN,
  keys,
  get,
  resolve,
  assertAutoAllowed,
  kindsOf,
  scriptOf,
  measuredOf,
  titleLimitOf,
};
