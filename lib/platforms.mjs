// lib/platforms.mjs — 平台注册表（**单一事实源**）
//
// 把「平台清单」「登录态判据」「硬限制」「台账平台名」收在一张表里。
// 平台名（label）必须与 03_data/social-accounts.yaml 和各期 publish.yaml
// 里的 `platform:` 字面一致 —— 台账按平台名匹配，名字对不上就是静默漏记。
//
// ⚠️ 标题上限的创作侧镜像约定（分平台标题口径）：
//    scripts/lib/title-guard.cjs 的 TITLE_SPEC（分平台标题，2026-11-07 起）。
//    本表登记 title_max 的平台（wechat 20 / douyin 20 / shipinhao 16）改数字
//    → 创作侧 TITLE_SPEC 要同步；反过来 TITLE_SPEC 里的 weibo 30 / zhihu 30 软 /
//    xiaohongshu 20 / bilibili 80 是创作侧口径，本表未登记（不重复造第二份事实源），别当成漏。
//
// ⚠️ `automation` 字段决定这个平台走哪条路：
//     'auto'   —— 用 ego lite 自动填单，默认停在发布按钮前
//                  （逐源声明 auto_publish 的线：填完直接点发布，见 lib/publish-commit.mjs）
//     'manual' —— **不做自动化**。备料 + 人工发布，链接不核验
//
//   小红书是 'manual'：账号 2026-09-06 曾因「使用自动化技术」被官方限流警告且
//   持续恶化，2026-09-15 起 content 项目对它永久禁用自动化。
//   政策原文见 03_data/social-accounts.yaml（automation: forbidden）。
//
// ⚠️ `enabled: false` = **该平台已下线**（保留不启用，不是删掉）：
//    下线原因写进 `retiredAt` / `retiredReason`。语义三连：
//      · 不再被选中发布（autoKeys / isAuto 都跳过它）
//      · 不再要求链接回填（槽位表里没有它 → 台账里那条只是历史记录）
//      · 随时可恢复（把 enabled 改回 true 即可，脚本文件一律留着）
//    为什么不物理删除：平台 key 写在历史投递单和台账条目里，删掉 → 查不到平台名 → 静默漏记。
//
// ⚠️ ego lite 与 Playwright 的差异：page.url() / page.title() 在 ego lite 里
//    是**异步**的，必须 await。写成同步调用会把 Promise 对象喂给正则，永远不匹配。

export const PLATFORMS = {
  // ── 图文线 ────────────────────────────────────────────────────────────
  wechat: {
    label: '公众号',
    kind: 'image-text',
    automation: 'auto',
    api: true, // 走官方 API 推草稿箱，不经浏览器，无需登录态
    url: 'https://mp.weixin.qq.com',
    alias: ['公众号', '微信', 'weixin', 'wechat', 'gzh'],
    // newspic 实测：标题 ≤20 字（2026-11-14 用户裁定；旧记 32 字是错的）、content 硬上限 1265 字符（超了 errcode 45166）
    limits: { title_max: 20, body_max: 1265 },
    // 实测耗时（秒）—— 长任务优先调度用（见 ../../06_tools/publish-all.mjs）
    measured: 21, // 走 API，不占浏览器
    hasCredentials(cfg) {
      return !!(cfg.hint('wechat', 'app_id') && cfg.hint('wechat', 'app_secret'));
    },
  },

  douyin: {
    label: '抖音',
    kind: 'image-text+video',
    automation: 'auto',
    url: 'https://creator.douyin.com/creator-micro/content/upload',
    alias: ['抖音', 'douyin', 'dy'],
    // 标题框实测上限 20 字符（publish-kit 只告警不拦，这里登记为硬上限供体检拦）
    // 简介 ≤900 字（2026-10-06 由 1000 降档，视频简介实测 1000 顶格截断）
    limits: { title_max: 20, body_max: 900 },
    // 抖音的图文编辑器在并发下会掉图（2026-10-20 实测：单跑 6/6，并发 1/6）
    // → 批量编排时必须**独占**跑，不能和其他平台同时跑。
    exclusive: true,
    // 实测耗时（秒）—— 长任务优先调度用（见 ../../06_tools/publish-all.mjs）
    // ⚠️ 2026-10-30 回填**真实实测值**（原来写 47，实测中位 78s —— 偏小 40%，
    //    导致长任务优先调度把它排太靠后）。
    //    图文线样本(8): 44, 75.3, 76.5, 76.5, 79.4, 89.2, 111.6, 121 → 中位 78
    measured: 78,
    // 视频线实测样本(4): 82.7, 87.3, 92.7, 96.3 → 中位 90
    measuredVideo: 90,
    async detect(page) {
      const url = await page.url();
      if (/login|passport/i.test(url)) return false;
      // 用**登录后页面真实出现的特征**判。正文长度只是一个兜底弱信号
      //（登录墙页面短，但换个页面就可能变长）。
      return page
        .evaluate(() => {
          const t = document.body.innerText || '';
          return (
            !!document.querySelector('input[type=file]') ||
            t.includes('抖音号') ||
            t.includes('作品管理') ||
            t.includes('发布作品') ||
            t.length > 2000
          );
        })
        .catch(() => false);
    },
  },

  zhihu: {
    label: '知乎',
    kind: 'image-text+video',
    automation: 'auto',
    url: 'https://www.zhihu.com/creator',
    alias: ['知乎', 'zhihu'],
    // 想法的标题/正文实测 maxLength=-1（不限）→ 这里不登记数字
    limits: {},
    // 实测耗时（秒）—— 2026-10-30 回填真实值
    //   图文线样本(9): 19.5, 23.6, 24.4, 25.1, 26.3, 62.4, 82.4, 118.7, 119.2 → 中位 26
    measured: 26,
    //   视频线样本(4): 73.2, 96.8, 110.7, 140.8 → 中位 104
    measuredVideo: 104,
    async detect(page) {
      const url = await page.url();
      if (/signin|login/i.test(url)) return false;
      // 「发想法」按钮未登录时不渲染
      return page.evaluate(() => document.body.innerText.includes('分享此刻的想法')).catch(() => false);
    },
  },

  weibo: {
    label: '微博',
    kind: 'image-text+video',
    automation: 'auto',
    url: 'https://weibo.com/upload/channel',
    alias: ['微博', 'weibo', 'sina'],
    // 微博无独立标题框（标题并入正文首行），标题的兜底 maxlength=30
    limits: {},
    // 实测耗时（秒）—— 2026-10-30 回填真实值
    //   图文线样本(9): 9.3, 11.6, 12.2, 12.3, 28.3, 43.3, 45.2, 48.1, 48.3 → 中位 28
    measured: 28,
    //   视频线样本(4): 45.5, 51.7, 113.2, 117.1 → 中位 82
    measuredVideo: 82,
    async detect(page) {
      const url = await page.url();
      if (/passport\.weibo|signin|newlogin/i.test(url)) return false;
      return page
        .evaluate(
          () => !!document.querySelector('input[type=file]') || document.body.innerText.includes('发布')
        )
        .catch(() => false);
    },
  },

  // ── 视频线 ────────────────────────────────────────────────────────────
  bilibili: {
    label: 'B站',
    kind: 'video',
    automation: 'auto',
    url: 'https://member.bilibili.com/platform/upload/video/frame',
    alias: ['B站', 'b站', 'bilibili', 'bili', '哔哩哔哩'],
    // publish-kit 的 bilibili.cjs 未设防 → 不登记数字（宁可漏判也不误拦）
    limits: {},
    // 实测耗时（秒）—— 2026-10-30 回填真实值
    //   样本(4): 107.8, 110.7, 125.9, 134.7 → 中位 118
    //   ⚠️ B站慢在**标签逐个落 chip**（10 个标签 × 2.5~3.5s ≈ 30s），
    //      节奏不能快（2026-10-22 实测：快了就只落 5 个）→ 这是风控约束，不砍。
    measured: 118,
    async detect(page) {
      const url = await page.url();
      if (/passport\.bilibili\.com/i.test(url)) return false;
      return page
        .evaluate(
          () => document.body.innerText.includes('投稿') || !!document.querySelector('input[type=file]')
        )
        .catch(() => false);
    },
  },

  shipinhao: {
    label: '视频号',
    kind: 'video',
    automation: 'auto',
    url: 'https://channels.weixin.qq.com/platform/home',
    alias: ['视频号', 'shipinhao', 'sph', 'wxchannels'],
    // ⚠️ 标题 ≤16 字是**全链路最紧的硬约束**（唯一会 throw 的上限），
    //   且它在 5 平台分发里排最后 → 写标题那一步就要出短变体，别等撞墙。
    limits: { title_max: 16 },
    // 实测耗时（秒）—— 2026-10-30 回填真实值
    //   样本(4): 43.6, 47.5, 49.3, 55.9 → 中位 48
    measured: 48,
    async detect(page) {
      const url = await page.url();
      // wujie 微前端，壳首页恒存在不能作为判据，只认 login 跳转
      if (/login/i.test(url)) return false;
      // ⚠️ **2026-10-27 修：老判据把「已登录」误判成 logged-out**（真实 bug）
      //
      // 老写法：`document.body.innerText` + 字符串「视频号助手」。三个致命伤：
      //   ① 页面实际文案是「视频号 **·** 助手」（中间有分隔符）→ `includes('视频号助手')`
      //      **永远不命中**（2026-10-24 那次「修正」其实一直没生效）。
      //   ② 视频号助手是 wujie 微前端 → `body` 只剩壳的 125 字，微应用内容在
      //      shadowRoot 里 → 只读 body 会漏（坑位①，见 references/platforms/shipinhao.md）。
      //   ③ 页面是**异步渲染**的：探测方 sleep 1~2 秒就判，body 还没内容 →
      //      误报未登录（壳层登录后痕迹如账号 ID / 关注数 / 账号名需等待 3~5 秒才出现）。
      // → 现在：壳层 + 穿透 shadowRoot 都查，**正则容忍分隔符**，并且**轮询等渲染**。
      const probe = () =>
        page
          .evaluate(() => {
            const body = (document.body && document.body.innerText) || '';
            // 登录后首页的真实痕迹：账号 ID / 关注数 / 「视频号 · 助手」 / 发表视频
            const RE_ID = /视频号\s*ID/i;
            const RE_FOLLOWER = /关注者/;
            const RE_ASSISTANT = /视频号\s*[·・]?\s*助手/;
            const RE_PUBLISH = /发表视频/;
            const hit = (re) => re.test(body);
            let ok =
              hit(RE_ID) || hit(RE_FOLLOWER) || hit(RE_ASSISTANT) || hit(RE_PUBLISH);
            if (!ok) {
              // 壳层没命中 → 穿透所有开放 shadowRoot 再找一次（微应用内容在里面）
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

      // 轮询：最多等 12 秒让页面渲染出来（调用方不该自己猜该等多久）
      const deadline = Date.now() + 12000;
      for (;;) {
        const p = await probe();
        if (p && p.ok) return true;
        if (Date.now() > deadline) return false;
        await new Promise((r) => setTimeout(r, 1200));
      }
    },
  },

  // ── 长文线（翻译线 / 精译线：正文 9000+ 字，单封面）─────────────────────
  // ⚠️ 这三个是**独立平台 key**，不是 wechat/zhihu/bilibili 的「另一种线」：
  //    ① 台账按平台名匹配 → 名字对不上就是静默漏记（见本文件头部说明）
  //    ② 槽位 key 天然区分（wechat-article ≠ wechat），台账两条线互不干扰
  //    ③ 平台**形态不同**（专栏文章 / opus 图文 / 公众号长文），表单、限制、坑位全不同
  //       → 脚本必须是**独立文件**，不与想法/贴图/视频投稿共用
  'wechat-article': {
    label: '公众号长文',
    kind: 'longform',
    automation: 'auto',
    api: true, // 走官方 API 推**草稿箱**（article_type=news 长文，不是 newspic 贴图）
    url: 'https://mp.weixin.qq.com',
    alias: ['公众号长文', '公众号文章', 'wechat-article', 'gzh-article'],
    // 公众号长文（news 类型）正文上限远大于 newspic 的 1265 字符：
    //   微信官方对图文长文 content 的实测上限约 20000 字符（超了报 errcode 45166）。
    //   ⚠️ **长文平台不分期**（2026-11-10 用户决定，红线级）：整篇一稿，超限**失败并指路**，
    //   绝不切片（2026-11-08 期切 4 片被判定不合格）。整篇 >20000 字符的稿件
    //   要么人工在 mp.weixin.qq.com 后台粘贴（约 3 万字上限），要么等网页通道。
    limits: { title_max: 64, body_max: 20000 },
    measured: 40, // 推草稿箱（API，不占浏览器）—— 保守估计
    notes: [
      '**只推草稿箱**，绝不调用 freepublish / 群发；「发布」由用户在 mp.weixin.qq.com 后台人工点。',
      '**不分期**：整篇一条草稿，标题不带任何「（N/M）」后缀；超 2 万字符 = 明确失败并指路，不切片不截断。',
      '外链图必须经 media/uploadimg 转存到微信图床，否则正文里图片不显示。',
    ],
  },

  'zhihu-article': {
    label: '知乎专栏文章',
    kind: 'longform',
    automation: 'auto',
    url: 'https://www.zhihu.com/creator',
    alias: ['知乎专栏文章', '知乎专栏', 'zhihu-article', 'zhuanlan'],
    // 知乎专栏文章标题上限 100 字（实测口径）；正文无平台硬上限（编辑器侧 ~2 万字）
    limits: { title_max: 100 },
    measured: 90, // 2026-12-21 实测：2 万字（33319 字符）+ 13 张正文图约 60s（含正文图预传约 40s）；槽位时间预算基础 180s，正文图超 40 张自动加时，正文有图时另加 210s 上传重试余量
    notes: [
      '**与知乎「想法」是两张完全不同的表单** → 独立脚本 + 独立 TaskSpace，不共用。',
      '正文走 HTML 粘贴（上游已渲染好 final-知乎.html；md 线由 operation 侧转语义 HTML）。',
      '**正文图不用正文里的图址**（2026-12-21 定案）：按正文出现顺序登记的本地图片（inline_images）经编辑器原生上传取到知乎图床地址 → Ctrl+Z 撤销清空 → 换地址整篇粘贴；回读见占位图 / 缺图 / 图错位即整单失败。base64 内联与图床外链都会被编辑器换成「图片导入失败」占位图。做法在 platforms/zhihu-article.mjs，坑位见 references/platforms/zhihu-article.md。',
      '**本地图少于正文图不再整单失败**（2026-12-23）：能配上的图位照常换地址，其余图位保留正文原地址；这几张要能在编辑器里加载出来，否则照样整单失败；能加载就在核验清单里记风险（inline_images_kept_src）。',
      '**正文图上传出错会自动点「重试」**（2026-12-22 实测）：编辑器上传一张图只等约 30s，知乎图片服务偶发处理更慢 → 图块进出错态（遮罩平时显示「上传失败」、鼠标悬停时才是「重试」；不是真失败）。驱动点这块遮罩接着等，每张图最多 3 次、整篇最多 6 次；用完才判失败。超时和快速失败（断网那种）界面一样，按耗时分开报。',
      '**封面统一横版 16:9**（2026-12-22 用户裁定；知乎「想法」是竖版图集，不在此列）：三条内容线都取 covers/cover-16x9.png。竖版 / 方图传上去会被平台按横框硬裁 → op validate 按像素把关（schema 的 assets.cover.aspect）。',
    ],
  },

  // ★ 公众号**网页通道**（2026-11-15 新增，lines/translation.md 预留的候选工作）：
  //   API 通道 wechat-article.mjs 的 draft/add 硬上限 2 万字符——双语长稿（5~7 万字符）
  //   推不进去（002/003 两期实测）。本通道用 ego lite 填 mp.weixin.qq.com 的
  //   ProseMirror 编辑器（承载约 3 万字），保存为草稿后停在「发表」前。
  'wechat-article-browser': {
    label: '公众号文章·网页通道',
    kind: 'longform',
    automation: 'auto',
    url: 'https://mp.weixin.qq.com/',
    alias: ['公众号网页通道', '公众号文章网页', 'wechat-article-browser'],
    limits: { title_max: 64, note: '正文**必须**是上游 wenyan 渲染的 HTML；粘贴只走剪贴板原生 paste' },
    measured: 65,
    notes: [
      '**与 wechat-article.mjs（API 通道）互补**：正文字符数超 2 万时**自动**走本通道（2026-11-26 用户决定：「下期撞墙就用浏览器的方法贴进去」）。',
      '正文走 **html-paste + 上游 wenyan HTML**（final-公众号.html）；**不用 md 导入**——① mp 的 md 导入器把草稿标题写成 md 文件名（实测 5/5）；② md 的引用块撞公众号 300 字引用组件上限。',
      '**粘贴只走剪贴板原生 paste**：execCommand(insertHTML) 会让 mp 把正文存两遍（实测草稿 2 倍正文）。剪贴板不通 → 失败并报清楚（ego lite 弹权限提示，需人点一次「允许」）。',
      '正文图先经 media/uploadimg 全量转存 mmbiz 再粘；封面自动入素材库（按内容 sha256 幂等，不重复占配额），**不自动选**（裁剪是人工的活）。',
      '保存为草稿（安全动作，非发布）→ 停在「发表」前，最后一击由人。',
    ],
  },

  'bilibili-opus': {
    label: 'B站专栏文章',
    kind: 'longform',
    automation: 'auto',
    // ✅ **2026-12-08 恢复上线**（用户决定补上这个缺口）。
    //    下线原因（2026-11-11）是「图片节点问题」—— 根因已查清并解决：
    //    编辑器的图片节点只认**本地文件对象**，HTML 里带地址的图一律变死图
    //    （编辑器 tooltip 原话：「图片粘贴失败，请单独复制图片」）。
    //    → 现在的做法：**两段式** —— ① 正文纯文本先粘（图位置留占位符）
    //      ② 正文图逐张把**文件本体**塞进剪贴板、定点替换占位符（实测 16/16 零死图、顺序正确）。
    //    ⚠ 下线期间那套「data URL 内嵌 + 整篇分块单事件粘贴」已弃用，别再回去。
    // ⚠️ **是「专栏投稿」，不是 opus 动态图文**（2026-11-11 用户纠正 + 真机实测）。
    //   创作中心 → 投稿 → 专栏投稿 → member.bilibili.com/platform/upload/text/new-article
    //   编辑器**顶层直接开**：member.bilibili.com/york/read-editor（TipTap，无 iframe 遮挡）；
    //   旧入口 platform/upload/opus/editor 已 302 回创作中心首页（2026-11-10 实测）。
    //   opus 动态（t.bilibili.com）是**另一张表单**（标题 ≤20 字、动态体量）→ 不是长文载体。
    //   ⚠️ key 用 'bilibili-opus'：投递单/台账/指纹历来绑它；'bilibili-column' 只是别名
    //      （曾经想改叫这个名，脚本文件没落地 —— 别再开第三个 key）。
    url: 'https://member.bilibili.com/platform/upload/text/new-article',
    alias: ['B站专栏', 'B站专栏文章', 'bilibili-column', 'B站投稿'],
    // 实测（2026-11-11 真机）：标题 textarea.title-input__inner maxlength=**50**
    //   （placeholder「请输入标题（建议30字以内）」）；正文计数器 **/100000** 字符。
    limits: { title_max: 50, body_max: 100000 },
    measured: 125, // 2026-12-08 实测：29.5 千字 + 16 图 + 封面，填单约 125s
    notes: [
      '**与 B站视频投稿、opus 动态是三张不同的表单** → 独立脚本 + 独立 TaskSpace，不共用。',
      '正文：**两段式** —— ① 纯文本一次粘（正文 <img> 全换成占位段 @@OPIMGnn@@）② 正文图逐张定点替换。',
      '⚠️ **图片节点只认本地文件对象**：HTML 里带地址的图（外链 / data URL 都算）一律变「[图片上传失败]」，' +
        '   编辑器提示原话「图片粘贴失败，请单独复制图片」→ 必须把**文件本体**放进剪贴板（DataTransfer.items.add(File)）。',
      '⚠️ **带文件的粘贴事件会吃掉同事件里的文字**（实测 16 图在、29 万字只剩 3700 字）→ 文字与图片必须分开两个事件。',
      '⚠️ 图注 = 上游 alt，**B站上限 100 字**（超了截断）。图片节点的 src 用图床 https 直链（图床见 lib/picgo-upload.mjs；' +
        '   直链不是让 B站去抓图的，只是给节点配一个真实可取的 URL）。',
      '⚠️ **不勾「AI辅助创作声明」**：勾了会把**图片**标识为「AI 合成」；翻译线的插图是原文官方插图（非 AI 生成）→ 默认不勾。',
    ],
  },

  // ── 小红书卡片贴图（长文线第三渠道）───────────────────────────────────
  'xiaohongshu-card': {
    label: '小红书卡片',
    kind: 'longform',
    // ⚠️ **零自动化**（红线 4）：小红书账号 2026-09-06 曾因「使用自动化技术」被官方限流
    //    警告且持续恶化，2026-09-15 起永久禁用自动化 → 本条目只做**备料**。
    automation: 'manual',
    url: 'https://creator.xiaohongshu.com',
    alias: ['小红书卡片', '小红书长文', '小红书贴图', 'xiaohongshu-card', 'xhs-card'],
    // 小红书图文笔记硬上限（公开口径）：标题 ≤20 字（中文 1 字 = 1 字符）、
    //   正文 ≤1000 字符、话题标签 ≤10 个、**配图 1~18 张且整篇必须统一比例**。
    limits: { title_max: 20, body_max: 1000, images_max: 18, tags_max: 10 },
    notes: [
      '**不做自动化。** 备料 + 人工在 App/网页发布（红线 4：零自动化）。',
      '物料 = **9:16 正文长图卡片**（上游 manuscript/doc-9x16/output/）+ 文案稿（标题 / 正文 / 话题标签）。',
      '**单篇贴图最多 18 张** → 卡片超限时按段拆成多条贴图（内容不压缩、不删图，见 fanyi-doc-kit SKILL.md）。',
      '链接**不核验**：不得对小红书域名发任何 HTTP 请求（含匿名 GET/HEAD 探活）。',
      '正文与配图里**不得出现链接 / 电话 / 微信号 / 二维码**（平台会限流禁言）。',
    ],
  },


  // ── 长文线新三平台（2026-12-08 真机实测后新增）─────────────────────────
  //   微博长文 = 微博「头条文章」；抖音长文 = 抖音「文章」；今日头条长文 = 头条号「图文」。
  //   三家**都没有个人可用的发布 API**（详见各条 notes）→ 全部走 ego lite 浏览器通道。
  //   ⚠ 槽位 key 独立于图文线/视频线（weibo-article ≠ weibo ≠ weibo-video）
  //     → 内容指纹天然区分，不会互相撞闸门。
  'weibo-article': {
    label: '微博长文',
    kind: 'longform',
    automation: 'auto',
    url: 'https://card.weibo.com/article/v5/editor#/draft',
    alias: ['微博长文', '微博头条文章', '微博文章', 'weibo-article', 'ttarticle'],
    limits: { title_max: 32, body_max: 90000 },
    measured: 90, // 富文本长正文 + 封面 + 关联短微博，待实测校准
    notes: [
      '**没有 API 通道**：微博头条文章接口（POST api.weibo.com/proxy/article/publish.json，title ≤32 / content ≤90000 / cover 必填 / text 必填=关联短微博）**只对政务、媒体、机构开放**，个人账号接不了 → 只能走浏览器。',
      '⚠ 入口是 card.weibo.com/article/v5/editor#/draft（**带 #/draft**）；card.weibo.com/article?id=0 是 page not found。',
      '标题 ≤32 字；导语 ≤44 字（选填）；封面必填（20MB 以内 JPG/GIF/PNG，建议 16:9）。',
      '**发布入口是「下一步」不是「发布」** —— 脚本只找不点，最后一击由人点。',
      '「加入专栏」「设置推荐文章」是业务字段 → **绝不猜**，人工选。',
      '正文链接 weibo.com/ttarticle/p/show?id={id}。',
    ],
    async detect(page) {
      const url = await page.url();
      if (/passport\.weibo|signin|login/i.test(url)) return false;
      return page
        .evaluate(() => {
          const t = document.body.innerText || '';
          return t.includes('请输入标题') || t.includes('设置封面') || t.includes('加入专栏');
        })
        .catch(() => false);
    },
  },

  'douyin-article': {
    label: '抖音长文',
    kind: 'longform',
    automation: 'auto',
    url: 'https://creator.douyin.com/creator-micro/content/post/article?enter_from=publish_page&media_type=article&type=new',
    alias: ['抖音长文', '抖音文章', 'douyin-article'],
    limits: { title_max: 30, body_max: 20000 },
    measured: 100, // 富文本长正文 + 头图 + 封面 + 话题 + 配乐，待实测校准
    notes: [
      '**没有 API 通道**：抖音开放平台只有视频类 OpenAPI；「代替用户发布内容到抖音」是**能力实验室**能力（适用范围要求开发者主体为党政机关或事业单位），官方 CLI 也没有文章形态 → 文章只能走浏览器。',
      '⚠ 入口要先点「发布文章」tab（Semi Design 的 div.tab-item-<hashed>，**别硬编码 class 名**），再点「我要发文」。',
      '标题 ≤30 字；摘要 ≤30 字；**正文 ≤20000 字符**（长稿装不下；长文平台不分期 → 明确失败并指路）；话题 ≤5 个。',
      '**封面必填**（标了 *）；头图 / 配乐 / 谁可以看 / 发布时间 → **绝不猜**。',
      '**发布入口是「发布」** —— 脚本只找不点。',
    ],
    async detect(page) {
      const url = await page.url();
      if (/login|passport/i.test(url)) return false;
      return page
        .evaluate(() => {
          const t = document.body.innerText || '';
          return t.includes('发布文章') || t.includes('内容管理') || t.includes('发布作品');
        })
        .catch(() => false);
    },
  },

  'toutiao-article': {
    label: '今日头条长文',
    kind: 'longform',
    automation: 'auto',
    url: 'https://mp.toutiao.com/profile_v4/graphic/publish',
    alias: ['今日头条长文', '头条长文', '头条号图文', 'toutiao-article', 'toutiao'],
    limits: { title_max: 30 },
    measured: 90, // 富文本长正文 + 封面 radio + 作品声明，待实测校准
    notes: [
      '**没有 API 通道**：头条号只有两条官方路径 —— ① 网页端手动发文；②「内容源同步」把别处文章自动同步过来，但②**只对新闻媒体、国家机构类账号开放**，普通创作者申请不到。第三方「今日头条 API」服务**全是只读**（详情/评论/热榜/账号资料），官方也不建议逆向 → 只能走浏览器。',
      '标题 2~30 字（输入框**没有 maxlength 属性**，靠 JS 计数）。',
      'AI 声明的文案是「**引用AI**」（不是「内容由 AI 生成」）—— 别照搬别平台的措辞。',
      '封面是 radio 三选一：单图 / 三图 / 无封面 → **不替你改默认**（不传封面就保持平台默认）。',
      '「发布得更多收益」默认勾选 → 会**同时发一条微头条**，脚本不改它但会显式提醒。',
      '限流：文章 **5 篇/天**（超额仅粉丝可见）· 微头条 10 条 · 全品类 ≤50 条/天 · 新手期每天仅 1 条。',
      '**发布入口是「预览并发布」** —— 脚本只找不点。',
      '正文链接形态 www.toutiao.com/**item**/<id>/（2026-12-08 真机实测；老文章才是 /article/<id>/）。',
    ],
    async detect(page) {
      const url = await page.url();
      if (/login|signin|passport/i.test(url)) return false;
      return page
        .evaluate(() => {
          const t = document.body.innerText || '';
          return t.includes('请输入文章标题') || t.includes('创作中心') || t.includes('作品声明');
        })
        .catch(() => false);
    },
  },
  'toutiao-post': {
    label: '头条微头条',
    kind: 'image-text',
    automation: 'auto',
    url: 'https://mp.toutiao.com/profile_v4/weitoutiao/publish',
    alias: ['头条微头条', '微头条', 'toutiao-post', 'weitoutiao'],
    limits: { images_max: 9 },
    measured: 35,
    async detect(page) {
      const url = await page.url();
      if (/login|signin|passport/i.test(url)) return false;
      return page
        .evaluate(() => {
          const t = document.body.innerText || '';
          return t.includes('有什么新鲜事想告诉大家') || t.includes('作品声明') || t.includes('创作中心');
        })
        .catch(() => false);
    },
  },
  // ── 人工发布（不做自动化）─────────────────────────────────────────────
  xiaohongshu: {
    label: '小红书',
    kind: 'image-text+video',
    automation: 'manual',
    url: 'https://creator.xiaohongshu.com/publish/publish?target=image',
    alias: ['小红书', 'xiaohongshu', 'xhs', 'rednote'],
    // 没有 detect()：不做自动化就不需要登录态判定
    notes: [
      '**不做自动化。** 备料 + 人工发布。',
      '账号 2026-09-06 曾因「使用自动化技术」被官方限流警告且持续恶化，2026-09-15 起永久禁用。',
      '风险对用户不可控 → 本通道彻底不碰这个平台的浏览器。',
      '链接**不核验**：不得对小红书域名发任何 HTTP 请求（含匿名 GET/HEAD 探活）。',
    ],
  },

  // ── 官方 API 国际渠道（Wave 6A，100% API 覆盖，零浏览器）─────────────────
  'youtube-video': {
    label: 'YouTube',
    kind: 'video',
    automation: 'auto',
    api: true,
    url: 'https://studio.youtube.com',
    alias: ['youtube', 'youtube-video', 'yt', '油管'],
    limits: { title_max: 100, body_max: 5000 },
    measured: 12,
    notes: [
      '官方 YouTube Data API v3 Resumable Upload（零浏览器）；`--mode review` 默认强制 `privacyStatus="private"`。',
      '凭据仅从环境变量或仓外配置读取（`YOUTUBE_ACCESS_TOKEN` 或 OAuth 刷新三件套）。',
    ],
  },

  'x-post': {
    label: 'X',
    kind: 'image-text',
    automation: 'auto',
    api: false,
    url: 'https://x.com/compose/post',
    alias: ['x', 'x-post', 'twitter'],
    limits: { body_max: 280, images_max: 4 },
    measured: 25,
    notes: [
      '默认零 API 成本 EgoLite 浏览器填单（`x-post-browser.mjs`，停在发帖按钮前交人点，绝不自动点击发帖）。',
      '可选官方 X API v2（`x-post.mjs`，需自备付费额度）：配置 X 凭据或设置 `X_TRANSPORT=api` / `fields.transport: "api"` 时自动切换；`--mode review` 仍硬拦仅输出 `API_DRY_RUN_READY`。',
      '访问 `x.com` 需用户自备可用代理环境。',
    ],
  },
};

export function keys() {
  return Object.keys(PLATFORMS);
}

/** **在役**平台（enabled !== false）—— 下线的平台保留在注册表里，但不再被选中 */
export function activeKeys() {
  return keys().filter((k) => PLATFORMS[k].enabled !== false);
}

/** 已下线的平台（保留不启用：历史投递单 / 台账里还有它们的记录） */
export function isRetired(k) {
  return PLATFORMS[k]?.enabled === false;
}

/** 可自动化的平台（ego-publish 只对这些平台有填单脚本） */
export function autoKeys() {
  return activeKeys().filter((k) => PLATFORMS[k].automation === 'auto');
}

/** 只走人工的平台 */
export function manualKeys() {
  return activeKeys().filter((k) => PLATFORMS[k].automation === 'manual');
}

export function isAuto(k) {
  return PLATFORMS[k]?.automation === 'auto' && PLATFORMS[k]?.enabled !== false;
}

export function isManual(k) {
  return PLATFORMS[k]?.automation === 'manual' && PLATFORMS[k]?.enabled !== false;
}

/**
 * 自动化闸门：平台脚本开头必须调这个。
 * 防止「不小心」给一个 manual 平台写/跑自动化。
 */
export function assertAutoAllowed(k) {
  const p = PLATFORMS[k];
  if (!p) throw new Error(`未知平台：${k}`);
  // ⚠️ 已下线的平台：**硬拦**。宁可报错也不要「静默走一遍填单」——
  //    下线的原因是渠道本身不可用（例：B站专栏 2026-11-11 因「编辑器图片节点问题」下线，
  //    2026-12-08 根因解决后已恢复），跑一遍只会产出坏表单。
  if (p.enabled === false) {
    throw new Error(
      `平台「${p.label}」已于 ${p.retiredAt || '—'} 下线（${p.retiredReason || '渠道已放弃'}）。\n` +
        `  · 不再发布、不再填单、不再要求链接回填。\n` +
        `  · 要恢复：把 .agents/skills/ego-publish/lib/platforms.mjs 里该平台的 enabled 改回 true。`
    );
  }
  if (p.automation !== 'auto') {
    throw new Error(
      `平台「${p.label}」不做自动化（automation: ${p.automation}）。\n` +
        (p.notes || []).map((n) => `  · ${n}`).join('\n') +
        `\n  正确做法：备料 → 人工发布 → 把链接告诉 agent 回填台账。`
    );
  }
  return true;
}

/**
 * 长文线平台（translation / 精译线）。
 * 单独导一份出来：调用方（delivery-plan / publish-all / link-backfill）要判
 * 「这条是不是长文通道」时用**集合**判断，而不是到处写 `kind === 'longform'`。
 */
// ⚠️ 2026-11-11：长文线渠道一度收成三条 = 公众号文章 / 知乎专栏 / 小红书卡片贴图
//    （当时 B站专栏文章因「编辑器图片节点问题」下线，enabled=false，保留不启用）。
// ⚠️ 2026-12-08：新增三条 = 微博长文（头条文章）/ 抖音长文（文章）/ 今日头条长文（头条号图文）。
//    三家**都没有个人可用的发布 API** → 全部浏览器通道（见 06_tools/longform-channel.mjs）。
// ✅ 2026-12-08：**B站专栏文章（bilibili-opus）恢复上线** —— 图片节点问题的根因已查清并解决
//    （编辑器只认图片**文件本体**，见 platforms/bilibili-opus.mjs 的「两段式」）
//    → 平台注册表恢复 enabled，**这里也必须加回来**：
//      漏了它 → isLongform('bilibili-opus') = false → publish-all 把它当图文线跑，
//      槽位路由直接判成「既没有 API 通道也没有浏览器兜底通道」→ 静默跳过。
export const LONGFORM_KEYS = [
  'wechat-article',
  'zhihu-article',
  'xiaohongshu-card',
  'weibo-article',
  'douyin-article',
  'toutiao-article',
  'bilibili-opus',
];

/** 这个 key 是不是长文通道 */
export function isLongform(k) {
  return LONGFORM_KEYS.includes(String(k || '').trim());
}

/** 全部别名 → key 的反查表 */
export function aliases() {
  const m = {};
  for (const [k, v] of Object.entries(PLATFORMS)) {
    m[k.toLowerCase()] = k;
    for (const a of v.alias || []) m[a.toLowerCase()] = k;
  }
  return m;
}

/** 把用户输入的中文/别名解析成平台 key；认不出返回 '' */
export function resolve(input) {
  if (!input) return '';
  const s = String(input).trim().toLowerCase();
  const m = aliases();
  return m[s] || m[s.replace(/\s+/g, '')] || '';
}

export function get(k) {
  return PLATFORMS[k] || null;
}

/**
 * 槽位 key → **基础平台 key**。
 *
 * ⚠️ 台账里的平台 key 是**槽位 key**：图文线 = `douyin`，视频线 = `douyin-video`。
 *    `douyin-video` 不在平台注册表里 → 查 label / 查域名对照表都会落空，
 *    而落空的后果不是"报错"而是**静默放行**（域名对照表里没有这一项 → 不拦）。
 *    → 凡是要拿「平台身份」做判断的地方，都得先归一到基础 key。
 */
export function baseKey(k) {
  return String(k || '').trim().replace(/-video$/i, '');
}

export function label(k) {
  return PLATFORMS[baseKey(k)]?.label || k;
}

/** 平台 key → 台账里的中文平台名（台账匹配用） */
export function ledgerName(k) {
  return PLATFORMS[baseKey(k)]?.label || k;
}

/** 台账里的中文平台名 → 平台 key（也认槽位 key，如 'douyin-video' → 'douyin'） */
export function keyOf(name) {
  const t = String(name || '').trim();
  for (const [k, v] of Object.entries(PLATFORMS)) {
    if (v.label === t) return k;
  }
  const b = baseKey(t);
  if (b !== t && PLATFORMS[b]) return b;
  return '';
}

/** 全部平台的中文标签清单（给台账/总览用） */
export function labels() {
  return keys().map((k) => ({
    key: k,
    label: label(k),
    kind: PLATFORMS[k].kind,
    automation: PLATFORMS[k].automation,
    // 下线的平台也列出来（带 enabled:false）—— 总览要看得见「这条渠道没了」，
    // 而不是像从来没存在过那样消失。
    enabled: PLATFORMS[k].enabled !== false,
  }));
}
