// lib/plan.mjs — 业务线 × 平台 的**物料映射**（content 版唯一事实源）
//
// 为什么单独一个文件：
//   content 有两条线（图文线 5 平台 + 视频线 6 槽位），每个平台的正文文件、
//   图集目录、封面都不同。以前这些路径散在 workflow yaml 的 task 文本里
//   （人读的散文），机器读不了、也没法体检。
//   这里把它结构化 → 体检（prefill）和批量编排（publish-all）读同一份，
//   改物料路径只改这一处。
//
// ⚠️ 路径全部相对**项目目录**（01_projects/<期>/），且必须用正斜杠。

import fs from 'node:fs';
import path from 'node:path';

/** 视频线条目的 title_hint 后缀（台账区分两条线的既有约定，link-hub / publish-reconcile 都认它） */
export const VIDEO_SUFFIX = '(视频)';

// 每个平台条目的 `weight` = 该平台填单的**典型耗时（秒）**，实测值（2026-10-22）。
// 用途：批量编排时**最慢的先发**（长任务优先调度）——
//   并发有上限时，先发慢的，剩下的填空档，墙钟时间 ≈ 最慢那个，而不是「总和」。
//   实测 9 平台全并发：串行 539.6s → 墙钟 103.2s（省 81%）。
export const LINES = {
  image: {
    label: '图文线',
    suffix: '',
    platforms: [
      {
        key: 'wechat',
        channel: 'api',
        weight: 5,
        body: 'manuscript/gzh-body.txt',
        // 公众号贴图用**卡片原始目录**（card_34_cover → 编号卡 → card_34_end）：
        // wechat.cjs 自己按 cover/编号/end 三段排序，首张即封面。
        // 其余三家用 upload-kit/media（img-01 起连续命名，平台脚本按序号取图）。
        media: 'cards/34/output',
        releaseFile: 'manuscript/final-公众号.md',
      },
      {
        key: 'douyin',
        channel: 'browser',
        weight: 47,
        body: 'manuscript/dy-body.txt',
        media: 'upload-kit/media',
        releaseFile: 'manuscript/final-抖音.md',
      },
      {
        key: 'zhihu',
        channel: 'browser',
        weight: 27,
        body: 'manuscript/zhihu-pin-body.txt',
        media: 'upload-kit/media',
        releaseFile: 'manuscript/zhihu-pin-body.txt',
      },
      {
        key: 'weibo',
        channel: 'browser',
        weight: 14,
        body: 'manuscript/weibo-image-body.txt',
        media: 'upload-kit/media',
        releaseFile: 'manuscript/weibo-image-body.txt',
      },
      {
        key: 'xiaohongshu',
        channel: 'manual',
        releaseFile: 'manuscript/final-小红书.md',
        note: '零自动化，仅备料',
      },
    ],
  },

  video: {
    label: '视频线',
    suffix: VIDEO_SUFFIX,
    platforms: [
      {
        key: 'douyin',
        channel: 'browser',
        kind: 'video',
        weight: 102,
        body: 'manuscript/dy-body-sph.txt',
        video: 'video',
        covers: ['covers/cover-3x4.png', 'covers/cover-4x3.png'],
        // ⚠️ 抖音简介在**图文线**卡 900（用户 2026-10-06 指令，copies.douyin 较短）；
        //   视频线的 body 是 bodyWithLead 全量版（含 10 个 tag），设计上就 > 900，
        //   平台简介硬上限是 1000（实测 1000 顶格截断）。这里按 1000 拦，>900 只告警。
        bodyMax: 1000,
        bodyWarn: 900,
        releaseFile: 'manuscript/dy-body-sph.txt',
      },
      {
        key: 'zhihu',
        channel: 'browser',
        kind: 'video',
        weight: 76,
        body: 'manuscript/dy-body-zhihu.txt',
        video: 'video',
        covers: ['covers/cover-3x4.png'],
        releaseFile: 'manuscript/dy-body-zhihu.txt',
      },
      {
        key: 'weibo',
        channel: 'browser',
        kind: 'video',
        weight: 33,
        body: 'manuscript/dy-body-weibo.txt',
        video: 'video',
        covers: ['covers/cover-3x4.png'],
        releaseFile: 'manuscript/dy-body-weibo.txt',
      },
      {
        key: 'bilibili',
        channel: 'browser',
        kind: 'video',
        weight: 70,
        body: 'manuscript/dy-body-sph.txt',
        video: 'video',
        covers: ['covers/cover-4x3.png', 'covers/cover-16x9.png'],
        tags: 'manuscript/bili-tags.txt',
        releaseFile: 'manuscript/dy-body-sph.txt',
      },
      {
        key: 'shipinhao',
        channel: 'browser',
        kind: 'video',
        weight: 60,
        body: 'manuscript/dy-body-sph.txt',
        video: 'video',
        covers: ['covers/cover-3x4.png'],
        releaseFile: 'manuscript/dy-body-sph.txt',
        // ⚠️ 视频号标题 ≤16 字，是全链路**唯一会 throw** 的上限（其余平台 ≤20 或不限）。
        //   主标题 20 字到视频号必撞墙 → 这里指定**独立短变体文件**，
        //   由 platformize 步产出（manuscript/sph-title.txt），不截取主标题。
        //   文件缺失时回退到全局标题（体检会照常按 16 字上限报出来，不会静默发错）。
        titleFile: 'manuscript/sph-title.txt',
      },
      {
        key: 'xiaohongshu',
        channel: 'manual',
        releaseFile: 'manuscript/final-小红书视频.md',
        note: '零自动化，仅备料',
      },
    ],
  },

  // ── 长文线（翻译线 / 精译线）────────────────────────────────────────────
  // ⚠️ 这条线与 image / video **形态不同**：
  //    · 没有图集（一张封面 + 一篇长正文）
  //    · 正文是**上游渲染好的 HTML**（公众号那份带 inline style，知乎那份不带）
  //    · 平台 key 是独立的（wechat-article / zhihu-article / xiaohongshu-card）
  //      → 槽位 key 天然区分，台账两条线互不干扰
  //
  // ⚠️ **2026-11-11 用户决定：长文线一度只发三条** = 公众号文章 / 知乎专栏 / 小红书卡片贴图
  //    （当时 B站专栏文章因「编辑器图片节点问题」下线 → 这里没有它的槽位）。
  // ✅ **2026-12-08：B站专栏文章（bilibili-opus）恢复上线** → 槽位加回这里。
  //    加回来的意义：SLOTS/KINDS（04_skills/lib/link-backfill.mjs）从 LINES 派生
  //    → link-hub 表单的「长文」分区多出一格 → **人工回填链接**有地方填。
  //    ⚠️ label 必须写 **「B站」**（= 上游台账里的平台名）→ 台账按平台名匹配，
  //    名字对不上就是静默漏记。
  //
  // ⚠️ **body 路径相对上游项目目录**（01_projects/<期>/）—— 与 image/video 同口径。
  //    上游长文线的发布稿文件：
  //      公众号 = manuscript/final-公众号.html   （wenyan 主题渲染，含 inline style）
  //      知乎   = manuscript/final-知乎.html
  //      小红书 = manuscript/final-小红书.md     （文案稿：标题 ≤20 字 + 正文 ≤1000 字 + 标签 ≤10）
  longform: {
    label: '长文线',
    suffix: '', // 长文线靠**独立平台 key**区分，不靠标题后缀
    platforms: [
      {
        key: 'wechat-article',
        // label = 上游台账里的平台名（对应「公众号」）
        // → link-backfill 靠「分区 + 平台中文名」找台账条目，名字对不上就是静默漏记
        label: '公众号',
        channel: 'api',
        weight: 40,
        body: 'manuscript/final-公众号.html',
        cover: 'covers/output/stitch-335x1.png', // 3.35:1 = 7236×2160（公众号 API 硬性要求）
        releaseFile: 'manuscript/final-公众号.html',
      },
      {
        key: 'zhihu-article',
        label: '知乎',
        channel: 'browser',
        weight: 90,
        body: 'manuscript/final-知乎.html',
        cover: 'covers/output/cover_1691080.png', // 16:9 = 3840×2160
        releaseFile: 'manuscript/final-知乎.html',
      },
      {
        // B站专栏文章（2026-12-08 恢复上线）：**只有浏览器通道**（创作中心网页）。
        //   · 正文 = 知乎那份语义 HTML（manuscript/final-知乎.html）—— 与知乎长文同源
        //   · 正文图走**两段式**（图片只认文件本体）→ 见 platforms/bilibili-opus.mjs
        //   · 链接：**没有可读的公开列表页** → 只能人工回填（/read/cv<id>）
        key: 'bilibili-opus',
        label: 'B站',
        channel: 'browser',
        weight: 125,
        body: 'manuscript/final-知乎.html',
        cover: 'covers/output/cover_1691080.png', // 16:9 = 3840×2160
        releaseFile: 'manuscript/final-知乎.html',
      },
      {
        // 小红书卡片贴图（2026-11-11 长文线第三渠道）：**零自动化**，只备料。
        //   · 物料 = 9:16 正文长图卡片（doc-9x16/output/）+ 文案稿（final-小红书.md）
        //   · 标题走**独立短变体**（titleFile）：主标题 22 字到小红书（≤20）必撞墙
        //   · **单篇贴图 ≤18 张** → 卡片序列按 18 分组，分组清单由上游产出
        //     （manuscript/doc-9x16/xhs-posts.json，见 fanyi-doc-kit/scripts/xhs-posts.cjs）
        key: 'xiaohongshu-card',
        label: '小红书卡片',
        channel: 'manual',
        body: 'manuscript/final-小红书卡片.md',
        cards: 'manuscript/doc-9x16/output',
        cardsManifest: 'manuscript/doc-9x16/output/xhs-posts.json',
        titleFile: 'manuscript/xhs-title.txt',
        cover: 'covers/output/cover_9163411.png', // 9:16 首图（3:4 安全区居中）
        releaseFile: 'manuscript/final-小红书卡片.md',
        note: '零自动化，仅备料（红线 4）：卡片 + 文案备好，人工在 App 发；链接不核验',
      },
    ],
  },
};

export function lineKeys() {
  return Object.keys(LINES);
}

export function getLine(line) {
  return LINES[line] || null;
}

/** 该业务线要发到哪些平台（按 plan 顺序） */
export function linePlatforms(line) {
  return LINES[line]?.platforms || [];
}

/** 项目里实际存在的 mp4（视频线用；取最新一个） */
export function findVideo(projectDir) {
  const dir = path.join(projectDir, 'video');
  if (!fs.existsSync(dir)) return '';
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.mp4$/i.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return files.length ? path.join(dir, files[0].f) : '';
}

/** 图集目录里的图片（img-01.png 起连续命名） */
export function mediaFiles(mediaDir) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  return fs
    .readdirSync(mediaDir)
    .filter((f) => /^img-\d+\.(png|jpe?g)$/i.test(f))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
}

/**
 * 卡片目录里的图片（公众号贴图用：card_34_cover / card_34_01.. / card_34_end）
 * ⚠️ 公众号的图集**不是** img-NN 命名，公众号脚本自己按 cover → 编号 → end 三段排序。
 */
export function cardFiles(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.(png|jpe?g)$/i.test(f) && !/_blank/i.test(f))
    .sort((a, b) => {
      const group = (s) => (/cover/i.test(s) ? 0 : /end/i.test(s) ? 2 : 1);
      const ga = group(a);
      const gb = group(b);
      if (ga !== gb) return ga - gb;
      const na = a.match(/(\d+)/)?.[1] || '0';
      const nb = b.match(/(\d+)/)?.[1] || '0';
      return parseInt(na, 10) - parseInt(nb, 10);
    });
}

/**
 * 标题解析。优先级：
 *   ① manuscript/platform-copies.json 的 title（platformize 步产出的权威标题）
 *   ② 台账里该业务线条目的 title_hint（去掉「(视频)」后缀）
 *   ③ 公众号/微博等条目的 title_hint
 * 空字符串 = 没解析到 → 交给调用方报错（不猜）。
 */
export function resolveTitle(projectDir, ledgerTitle = '') {
  const pc = path.join(projectDir, 'manuscript', 'platform-copies.json');
  if (fs.existsSync(pc)) {
    try {
      const j = JSON.parse(fs.readFileSync(pc, 'utf8'));
      const t = String(j.title || '').trim();
      if (t) return t;
    } catch (e) {
      throw new Error(`platform-copies.json 解析失败（${pc}）：${e.message}`);
    }
  }
  const t = String(ledgerTitle || '').replace(VIDEO_SUFFIX, '').trim();
  if (t) return t;
  return '';
}

/** code point 计数（跟平台说的「字」一致，不按字节） */
export function charLen(s) {
  return [...String(s || '')].length;
}

/**
 * **按平台**取标题（2026-10-23 补：视频号短变体）。
 *
 * 为什么需要：
 *   视频号标题上限 ≤16 字，是全链路最紧的硬约束（唯一会 throw 的上限）；
 *   而主标题按硬约束#4 是 ≤20 字符且多平台同款 → 20 字标题到视频号必撞墙。
 *   工作流早已要求「写标题时一次产出两个版本」（主标题 + 视频号短变体），
 *   但此前 ego 通道只有「业务线一份全局标题」，短变体**没有落点**，
 *   表现为体检直接报「标题 20 字超平台上限 16 字」→ 视频线整条填单被拦。
 *
 * 规则：
 *   ① plan 里该平台配了 titleFile 且文件存在 → 用它（短变体）；
 *   ② 否则 → 用全局标题（与旧行为完全一致，向后兼容）。
 *
 * ⚠ 标题**不截取**：短变体必须是另起一版的独立标题，截主标题会截出半句话。
 */
export function resolveTitleFor(projectDir, platformEntry, globalTitle = '') {
  const rel = platformEntry?.titleFile;
  if (!rel) return globalTitle;
  const p = path.join(projectDir, rel);
  if (!fs.existsSync(p)) return globalTitle;
  const t = String(fs.readFileSync(p, 'utf-8')).trim();
  return t || globalTitle;
}
