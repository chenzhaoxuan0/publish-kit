// lib/publish-commit.mjs — 统一的「点发布」执行器
//
// 2026-11-14 用户决定：新闻线（news / news-flash）的发布也交给 agent 点。
// 此前 operation 的红线是「所有通道的终点都是停在发布按钮前，最后一下由人点」；
// picture 线先开了口子（2026-11-14 当天），本模块把那套做法推广到各平台。
//
// ── 为什么要抽成共用模块 ────────────────────────────────────────────────
//   微博图文那套是「真发两次之后」补出来的：真发实测账号上出现两条相同内容
//   （用户自己手发了一条，脚本又发一条）→ 靠人记不住，必须变成**结构**。
//   现在要接的平台有 7 个，逐个平台各写一遍 = 同样的坑踩 7 遍 → 抽成共用闸门。
//
// ── 七道闸门（顺序不可换）────────────────────────────────────────────────
//   ⓪ **核验清单干净才点**（2026-12-22）：有字段给了没填上 / 填了没核验 / 缺平台必填项 /
//      blocker 级内容风险 → 页面照填、交给人确认，一个按钮都不点
//   ① **错峰等待**：各平台的提交时刻由编排层错开（风控纪律 §三.4：间隔 ≥20 分钟）
//   ② **同内容已存在 → 一个按钮都不点**（防「人机同时发」→ 账号出现两条相同内容）
//   ③ **点之前用 elementFromPoint 校验那个坐标确实是发布键**（误点 = 直接发出去）
//   ④ **点完只做只读轮询**，多路判据任一命中即「已发布」
//   ⑤ **判定已发布 → 立即收工，绝不再点任何按钮**（二次确认也不例外）
//   ⑥ **二次确认最多点一次**，且二次确认键本身也要过 ③ 的校验
//   ⑦ **点过之后无论成败都不记 failed**（failed 会被编排层重试 → 再发一条）
//      → 未确认一律记 `sent_unconfirmed`（防重闸门认它 → 不重跑）
//
// ── 失败方向：宁可漏发，不可多发 ─────────────────────────────────────────
//   任何一步不确定（找不到按钮 / 坐标校验不过 / 异常 / 清单不干净）→ **不点**，把填好的表单
//   交还用户 → 人来点。漏发的代价是「这一条没自动发出去」，多发的代价是
//   「账号上出现两条相同内容」（平台风控 + 账号权重），两者的代价差着量级。
//   点之前的失败返回 status:'ready'（编排层落 filled，不锁槽）；点过之后一律 sent_unconfirmed。

import { humanDelay, sleep } from './runtime.mjs';
import { pickFragment, resolveDupProbes } from './dup-probe.mjs';
import { classifyFailure } from './slot-report.mjs';
import { verifyPoint as verifyPublishPoint, hitAt } from './click.mjs';

/**
 * 各平台的「发布按钮」文案 + 发布判据。
 * publishTexts —— 按钮上**精确**等于这些文字的元素才算发布键（不做包含匹配：
 *                  「发想法」「发布图文」「发表动态」都不是发布键）。
 * successWords —— 页面上出现这些字 → 判定「已发布」。
 * urlPattern  —— 还在这个 URL 特征里 → 说明还停在发布页（没提交出去）。
 */
export const PLATFORM_COMMIT = {
  douyin: {
    publishTexts: ['发布'],
    successWords: ['发布成功', '作品发布成功', '定时发布成功', '提交成功', '发布完成'],
    urlPattern: /content\/upload/,
  },
  'douyin-video': {
    publishTexts: ['发布'],
    successWords: ['发布成功', '作品发布成功', '提交成功', '发布完成'],
    urlPattern: /content\/upload/,
  },
  weibo: {
    publishTexts: ['发送'],
    successWords: ['发布成功', '发送成功', '发表成功', '发布完成'],
  },
  'weibo-video': {
    publishTexts: ['发送', '发布'],
    successWords: ['发布成功', '发送成功', '发表成功', '发布完成'],
  },
  zhihu: {
    publishTexts: ['发布'],
    successWords: ['发布成功', '发表成功', '发布完成'],
  },
  'zhihu-video': {
    publishTexts: ['发布视频', '发布'],
    successWords: ['发布成功', '投稿成功', '提交成功', '发布完成'],
    urlPattern: /upload-video/,
  },
  bilibili: {
    publishTexts: ['提交投稿', '立即投稿'],
    successWords: ['投稿成功', '提交成功', '稿件投递成功', '发布成功', '已投递'],
  },
  shipinhao: {
    publishTexts: ['发表'],
    successWords: ['发表成功', '发布成功', '已发表', '发表完成'],
    // ⚠️ 2026-11-16：视频号是 **wujie 微前端**（表单与发布键都在 wujie-app 的
    //   shadowRoot 里）→ 本平台必须走 shadow 穿透版查询/判据，
    //   否则「找不到发布按钮」→ 表单填好了也点不出去（11-15 实测同款，本日复现）。
    shadow: true,
  },
};

/** 编辑器容器（用于「编辑器被清空 = 已发布」这一路判据）。 */
const EDITOR_SELECTORS = [
  'textarea',
  '[contenteditable="true"]',
  '.public-DraftEditor-content',
  '.DraftEditor-editorContainer',
  '.bcc-editor',
  // ⚠ 2026-11-16：视频号（wujie 微前端）的描述编辑器类名是 .input-editor
  //   （见 shipinhao.mjs 的挂载判据）—— 不列进来 → 编辑器正文会被当成「页面已有同内容」
  //   → 同内容检测误判「人已发布」→ 跳过自动提交；发布判据也读不到正文长度。
  '.input-editor',
];

/** 这个参数存在 → 本次允许点发布。 */
export function commitEnabled(args) {
  return Boolean(args && (args.autoPublish || args['auto-publish']));
}

/** 解析提交时刻：ISO 字符串 / 毫秒时间戳 / 「+N 分钟」。 */
function parseCommitAt(v) {
  if (!v) return null;
  const s = String(v).trim();
  if (/^\+\d+$/.test(s)) return Date.now() + parseInt(s, 10) * 60000;
  if (/^\d{10,13}$/.test(s)) return s.length === 10 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/**
 * 错峰等待：等到编排层指定的提交时刻再点。
 * 各平台的「发布」不该挤在同一分钟（风控纪律 §三.4）。
 */
export async function waitForCommitSlot(commitAt, { step = 'commit', log: lg = console.log } = {}) {
  const at = parseCommitAt(commitAt);
  if (!at) return 0;
  const waitMs = at - Date.now();
  if (waitMs <= 0) return 0;
  const mins = Math.ceil(waitMs / 60000);
  lg(step, `错峰等待：提交时刻 ${new Date(at).toLocaleString('zh-CN')}（还需约 ${mins} 分钟）`);
  while (Date.now() < at) {
    const remain = at - Date.now();
    // 每分钟醒一次，顺手报个进度；最后 30 秒细一点
    const chunk = remain > 60000 ? 60000 : Math.max(500, remain);
    await sleep(chunk);
    if (remain > 60000) {
      lg(step, `错峰等待中…还剩约 ${Math.ceil((at - Date.now()) / 60000)} 分钟`);
    }
  }
  lg(step, `错峰时刻到（${new Date().toLocaleString('zh-CN')}）→ 开始提交`);
  return 0;
}

/** 取正文里最有辨识度的一段（用于同内容检测）—— 已挪到 lib/dup-probe.mjs，行为一字未改。 */

/**
 * 找「发布」按钮：文案**精确**匹配 + 可见 + 未禁用。
 * 多个候选时优先 button / a，其次按面积从大到小（真正的 CTA 通常最大）。
 *
 * ⚠️ 2026-11-15 实测事故（抖音图文发布页）：按钮在**视口外**。
 *   抖音发布页很长，「发布」按钮在页面底部（实测 y=1166，视口高只有 1028）。
 *   → getBoundingClientRect() 给出的是**视口坐标**，y 超屏；
 *   → elementFromPoint(视口外坐标) 恒返回 null → 闸门③判「坐标上没有任何元素」
 *   → **整轮填单白做**（表单全对，就是点不出去）。
 *   → 修法：量坐标之前**先把按钮滚进视口**（scrollIntoView），滚完**重新量**。
 *     滚动会改变布局 → 必须重读 rect，不能用滚动前那份坐标。
 */
async function findPublishButton(page, texts, shadow = false) {
  return await page.evaluate(({ WANT, SHADOW }) => {
    const cands = [];
    const seen = new WeakSet();
    const push = (el, inShadow) => {
      if (seen.has(el)) return;
      seen.add(el);
      const t = (el.textContent || '').trim();
      if (!WANT.includes(t)) return;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      if (el.disabled) return;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') return;
      cands.push({ el, text: t, tag: el.tagName, w: r.width, h: r.height, shadow: inShadow });
    };
    for (const el of document.querySelectorAll('button,a,div,span')) push(el, false);
    // ⚠️ 2026-11-16：微前端平台的发布键在 **shadowRoot** 里（视频号 = wujie-app）。
    //   light DOM 扫不到 → 「找不到发布按钮」→ 表单填好了却点不出去（11-15 实测同款）。
    //   → opt-in 深遍历（只对 shadow=true 的平台启用；其他平台口径一字未动）。
    if (SHADOW) {
      const walk = (root, depth) => {
        if (!root || depth > 12) return;
        let list = [];
        try { list = root.querySelectorAll('*'); } catch (_) { return; }
        for (const el of list) {
          if (el.shadowRoot) walk(el.shadowRoot, depth + 1);
          push(el, true);
        }
      };
      walk(document, 0);
    }
    if (!cands.length) return null;
    const rank = (c) => (c.tag === 'BUTTON' ? 0 : c.tag === 'A' ? 1 : 2);
    // light DOM 候选优先（保持既有平台的行为不变），shadow 候选排其后
    cands.sort(
      (a, b) =>
        (a.shadow ? 1 : 0) - (b.shadow ? 1 : 0) ||
        rank(a) - rank(b) ||
        b.w * b.h - a.w * a.h
    );

    const vh = window.innerHeight;
    const vw = window.innerWidth;
    // 优先挑**已经在视口内**的候选；全在视口外 → 把第一个滚进来。
    const inView = (c) => {
      const r = c.el.getBoundingClientRect();
      const cx = r.x + r.width / 2;
      const cy = r.y + r.height / 2;
      return cx >= 0 && cx <= vw && cy >= 0 && cy <= vh;
    };
    let picked = cands.find(inView) || cands[0];
    if (!inView(picked)) {
      // ⚠ 滚进视口（滚动会改布局 → 之后必须重读 rect）
      try {
        picked.el.scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch {
        /* 滚不动就算了，下面照样量一次 */
      }
    }
    const r = picked.el.getBoundingClientRect();
    return {
      picked: {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        w: Math.round(r.width),
        h: Math.round(r.height),
        text: picked.text,
        tag: picked.tag,
      },
      // ⚠ 2026-11-16：把**前几个候选**的实时坐标也带出去。
      //   闸门③原来只校验一个点（中心）→ 那个点被浮层盖住就整轮白做
      //   （知乎「话题建议」浮层正好盖住「发布」按钮 → 11-16 连续两次实测）。
      //   → 校验阶段改成「候选 × 多个采样点」逐个试，仍然只点
      //     elementFromPoint 明确确认是发布键的位置（护栏一点没放松）。
      cands: cands.slice(0, 6).map((c) => {
        const rr = c.el.getBoundingClientRect();
        return {
          x: rr.x,
          y: rr.y,
          w: rr.width,
          h: rr.height,
          text: c.text,
          tag: c.tag,
        };
      }),
      candidates: cands.length,
      inViewport:
        r.x + r.width / 2 >= 0 &&
        r.x + r.width / 2 <= vw &&
        r.y + r.height / 2 >= 0 &&
        r.y + r.height / 2 <= vh,
    };
  }, { WANT: texts, SHADOW: shadow });
}

// 坐标校验（verifyPoint / hitAt）在 lib/click.mjs：点发布的闸门③和所有带校验的点击共用同一份判据。

/**
 * 「预览镜像」的标签文案（抖音发布页那块手机预览的标题）。
 * ⚠ 这些**不是**「已发布」的证据 —— 它们渲染的是**我们刚刚填进去的草稿**。
 */
const MIRROR_LABELS = ['预览图文', '预览视频'];

/**
 * 同内容检测：页面上（**排除编辑器本身**）已存在本次正文片段 → 判定「人已经发过了」。
 * ⚠ 必须排除编辑器：知乎/微博的编辑器是 contenteditable 或 textarea，
 *   它的文字**会**出现在 innerText 里（微博 textarea 不算，是另一个例外）→ 不排除会误判。
 *
 * ⚠️ 2026-11-15 实测事故（抖音图文发布页）：**还必须排除「预览镜像」**。
 *   抖音发布页右侧有一块手机预览（标题栏文案「预览图文」），
 *   它把**标题 + 正文原样渲染**进 DOM —— 内容和刚填进去的**完全一样**。
 *   → 只排除编辑器的话，镜像里的正文被当成「页面上已有同内容」
 *   → 闸门②误判 → **跳过自动提交**（内容根本没发出去），
 *     可结果状态**仍写成 published** → 台账说发了、后台其实查无此条。
 *   （2026-11-15 审美线 2026-11-15_lapa-ninja 实测：后台作品列表**没有**这一条，
 *     而台账记 published —— 差一次「以为发了其实没发」。）
 *   修法：按**文案标签**（「预览图文」/「预览视频」）定位预览容器，
 *     上溯到「装着编辑器正文」的那一层 → 整棵子树排除。
 *     ⚠ **不能靠 class**：抖音的 class 带 hash（phone-screen-emLY2d），每次发版都会变。
 */
async function detectSameContent(page, frags, shadow = false, publishTexts = []) {
  const list = (Array.isArray(frags) ? frags : [frags])
    .map((f) => String(f || ''))
    .filter(Boolean);
  if (!list.length) return { hit: false, fragment: '' };
  return await page.evaluate(
    ({ fragments, EDITORS, LABELS, SHADOW, TEXTS }) => {
      // ⚠️ 2026-11-16：微前端（视频号）的正文与「已发表」痕迹都在 shadowRoot 里
      //   → light DOM 扫不到 → 闸门②永远判不出「人已发布」→ 重复发布风险。
      //   → SHADOW 模式把 shadowRoot 也纳入扫描（**编辑器本体仍要排除**，
      //      否则我们自己刚填进去的正文会被当成「页面上已有同内容」→ 误判跳过提交）。
      const roots = [document];
      if (SHADOW) {
        const collect = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) {
              roots.push(el.shadowRoot);
              collect(el.shadowRoot, depth + 1);
            }
          }
        };
        collect(document, 0);
      }
      const editors = [];
      for (const root of roots) {
        for (const sel of EDITORS) {
          let list = [];
          try { list = root.querySelectorAll(sel); } catch (_) { continue; }
          for (const el of list) editors.push(el);
        }
      }
      // ── 表单区（编辑器与发布键的最近公共祖先）─────────────────────────
      //   2026-12-21 视频号实测：描述文字被渲染在**表单区**里 → 闸门②把它当成
      //   「人已发布」→ 跳过自动提交 → 视频**根本没发出去**（载荷却记成 published）。
      //   → 表单区里的本槽位内容 = 我们自己刚填的草稿，**不作数**。
      //   闸门②的证据只能来自表单区**之外**（= 平台上已发布的那条）。
      const publishNodes = [];
      if (TEXTS && TEXTS.length) {
        for (const root of roots) {
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { continue; }
          for (const el of list) {
            const t = (el.textContent || '').trim();
            if (!TEXTS.includes(t)) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            if (el.disabled) continue;
            publishNodes.push(el);
          }
        }
      }
      const up = (el) => el?.parentElement || el?.getRootNode?.()?.host || null;
      const commonAncestor = (a, b) => {
        const seen = new Set();
        let cur = a;
        while (cur) { seen.add(cur); cur = up(cur); }
        cur = b;
        while (cur) { if (seen.has(cur)) return cur; cur = up(cur); }
        return null;
      };
      let formRoot = null;
      for (const ed of editors) {
        for (const pn of publishNodes) {
          const ca = commonAncestor(ed, pn);
          if (ca && ca !== document.body && ca !== document.documentElement) { formRoot = ca; break; }
        }
        if (formRoot) break;
      }      const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

      // ── 第 1 遍：找「预览镜像」的标签节点 ───────────────────────────
      //   判据：某个**文本节点**的内容恰好等于标签文案（「预览图文」）。
      //   ⚠ 只看文本节点、不扫每个元素的 textContent —— 后者在重页面上是 O(n²)，会拖慢。
      const labelNodes = [];
      const scanLabels = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 3) {
            if (LABELS.indexOf(norm(child.nodeValue)) >= 0) labelNodes.push(child);
            continue;
          }
          if (child.nodeType !== 1) continue;
          scanLabels(child);
        }
      };
      scanLabels(document.body);

      // ── 第 2 遍：定位镜像根节点 ───────────────────────────────────
      //   从标签往上找**第一个装着编辑器正文**的祖先 → 那就是预览容器
      //   （正文在它里面 → 它渲染的是我们的草稿，不是「已发布」）。
      const editorText = norm(
        editors.map((e) => e.innerText || e.textContent || '').join(' ')
      );
      const probe = editorText.slice(0, 20);
      const mirrorRoots = [];
      if (probe) {
        for (const node of labelNodes) {
          let cur = node.parentElement || node.parent;
          let guard = 0;
          while (cur && guard++ < 8) {
            const t = norm(cur.innerText || cur.textContent || '');
            if (t.indexOf(probe) >= 0) {
              mirrorRoots.push(cur);
              break;
            }
            cur = cur.parentElement || cur.parent;
          }
        }
      }
      const inMirror = (el) =>
        mirrorRoots.some((r) => r === el || (typeof r.contains === 'function' && r.contains(el)));

      // ── 第 3 遍：收集正文文本（排除编辑器 + 排除预览镜像）──────────
      const parts = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 3) {
            parts.push(child.nodeValue);
            continue;
          }
          if (child.nodeType !== 1) continue;
          const el = child;
          // 编辑器本体及其子树一律跳过
          if (editors.some((ed) => ed === el || ed.contains(el))) continue;
          // 表单区（我们自己刚填的草稿）一律跳过 —— 不是「已发布」证据
          if (formRoot && (formRoot === el || formRoot.contains(el))) continue;
          // 预览镜像（我们的草稿回显）一律跳过
          if (inMirror(el)) continue;
          walk(el);
        }
      };
      for (const root of roots) {
        if (root === document) walk(document.body);
        else walk(root);
      }
      // ⚠ 2026-11-16：比对一律**去空白**
      //   （页面渲染会改断行、话题标签会把一段文字切成好几个节点 → 空白位置不可信）
      const t = parts.join(' ').replace(/\s+/g, '');
      // 一次扫描，报出**命中的是哪一条**指纹
      //   （闸门②现在认「本槽位专属指纹」；多条里命中哪条要写进台账备注，便于事后复核）
      let hit = '';
      for (const f of fragments) {
        const k = String(f || '').replace(/\s+/g, '');
        if (k && t.indexOf(k) >= 0) { hit = f; break; }
      }
      return { hit: Boolean(hit), fragment: hit, mirror: mirrorRoots.length > 0 };
    },
    { fragments: list, EDITORS: EDITOR_SELECTORS, LABELS: MIRROR_LABELS, SHADOW: shadow, TEXTS: publishTexts }
  );
}

/** 基线快照：URL + 编辑器长度 + 页面文本（发布判据要相对基线成立）。 */
async function snapshot(page, shadow = false) {
  return await page.evaluate(({ EDITORS, SHADOW }) => {
    // ⚠️ 2026-11-16：微前端（视频号）的编辑器在 shadowRoot 里，light DOM 量不到
    //   → editorLen 恒 0 → 「编辑器被清空」这路判据永远不成立。
    const roots = [document];
    if (SHADOW) {
      const collect = (root, depth) => {
        if (!root || depth > 12) return;
        let list = [];
        try { list = root.querySelectorAll('*'); } catch (_) { return; }
        for (const el of list) {
          if (el.shadowRoot) {
            roots.push(el.shadowRoot);
            collect(el.shadowRoot, depth + 1);
          }
        }
      };
      collect(document, 0);
    }
    let editorLen = 0;
    for (const root of roots) {
      for (const sel of EDITORS) {
        let list = [];
        try { list = root.querySelectorAll(sel); } catch (_) { continue; }
        for (const el of list) {
          const len = el.value != null ? String(el.value || '').length : (el.innerText || '').length;
          if (len > editorLen) editorLen = len;
        }
      }
    }
    let text = document.body.innerText || '';
    if (SHADOW) {
      // 微前端的可见文案也在 shadowRoot 里 → 合成一份「全页文本」供成功词判据用
      const parts = [];
      for (const root of roots) {
        if (root === document) continue;
        try {
          const t = root.textContent || '';
          if (t) parts.push(t);
        } catch (_) { /* ignore */ }
      }
      text = text + '\n' + parts.join('\n');
    }
    return {
      url: location.href,
      editorLen,
      text: text.slice(0, 4000),
    };
  }, { EDITORS: EDITOR_SELECTORS, SHADOW: shadow });
}

/** 只读判据：任一路命中即「已发布」。方向刻意保守（宁可误判已发布，不可漏判）。 */
async function readPublishState(page, base, okWords, urlRe, shadow = false) {
  return await page.evaluate(
    ({ EDITORS, baseUrl, baseLen, WORDS, URL_RE, SHADOW }) => {
      // ⚠️ 2026-11-16：微前端（视频号）的成功提示与编辑器都在 shadowRoot 里
      //   → light DOM 读到的 bodyText 恒空 → 「提示词命中」与「编辑器清空」两路判据全废。
      const roots = [document];
      if (SHADOW) {
        const collect = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) {
              roots.push(el.shadowRoot);
              collect(el.shadowRoot, depth + 1);
            }
          }
        };
        collect(document, 0);
      }
      let editorLen = 0;
      for (const root of roots) {
        for (const sel of EDITORS) {
          let list = [];
          try { list = root.querySelectorAll(sel); } catch (_) { continue; }
          for (const el of list) {
            const len = el.value != null ? String(el.value || '').length : (el.innerText || '').length;
            if (len > editorLen) editorLen = len;
          }
        }
      }
      let bodyText = (document.body.innerText || '').slice(0, 4000);
      if (SHADOW) {
        const parts = [];
        for (const root of roots) {
          if (root === document) continue;
          try {
            const t = root.textContent || '';
            if (t) parts.push(t);
          } catch (_) { /* ignore */ }
        }
        bodyText = (bodyText + '\n' + parts.join('\n')).slice(0, 8000);
      }
      const toast = WORDS.some((w) => bodyText.includes(w));
      let urlLeft = false;
      try {
        urlLeft = URL_RE ? !new RegExp(URL_RE.source, URL_RE.flags).test(location.href)
          : location.href !== baseUrl;
      } catch {
        urlLeft = location.href !== baseUrl;
      }
      return {
        toast,
        urlLeft,
        editorCleared: editorLen === 0 && baseLen > 0,
        editorLen,
      };
    },
    {
      EDITORS: EDITOR_SELECTORS,
      baseUrl: base.url,
      baseLen: base.editorLen,
      WORDS: okWords,
      URL_RE: urlRe ? { source: urlRe.source, flags: urlRe.flags } : null,
      SHADOW: shadow,
    }
  );
}

/** 二次确认弹窗：只在弹窗容器里找，且**不认**发布键本身。 */
async function findConfirmButton(page, texts, publishTexts, shadow = false) {
  return await page.evaluate(
    ({ CONFIRM, PUBLISH, SHADOW }) => {
      // ⚠️ 2026-11-16：微前端的二次确认弹窗也在 shadowRoot 里 → 一并纳入扫描
      const roots = [document];
      if (SHADOW) {
        const collect = (root, depth) => {
          if (!root || depth > 12) return;
          let list = [];
          try { list = root.querySelectorAll('*'); } catch (_) { return; }
          for (const el of list) {
            if (el.shadowRoot) {
              roots.push(el.shadowRoot);
              collect(el.shadowRoot, depth + 1);
            }
          }
        };
        collect(document, 0);
      }
      for (const root of roots) {
        const scopes = [
          root.querySelector('[class*="modal"]'),
          root.querySelector('[class*="dialog"]'),
          root.querySelector('[class*="popup"]'),
          root.querySelector('.layer'),
        ].filter(Boolean);
        for (const sc of scopes) {
          for (const b of sc.querySelectorAll('button,a,div[role=button]')) {
            const t = (b.textContent || '').trim();
            if (!CONFIRM.includes(t)) continue;
            if (PUBLISH.includes(t)) continue; // ← 发布键本身不算二次确认
            const r = b.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
          }
        }
      }
      return null;
    },
    { CONFIRM: texts, PUBLISH: publishTexts, SHADOW: shadow }
  );
}

/**
 * 主入口：填完单之后，点发布。
 *
 * @param {object} page      ego lite 的 page
 * @param {object} opts
 *   platform   平台 key（PLATFORM_COMMIT 里的）
 *   step       日志前缀
 *   report     本槽位核验清单（lib/slot-report.mjs assess() 的输出）。不干净就**不点**，
 *              页面原样交还用户，返回 status:'ready'（2026-12-22：自动发布只在清单干净时点）。
 *   finish     runtime 的 finishSlot()：连核验清单、副作用等级一起落盘（给了就不看 result）
 *   result     旧通道：只落状态（离线自测用）
 *   markSideEffect  runtime 的 markSideEffect()：点发布前上报 publish_clicked
 *   spaceId / spaceName    台账留痕用
 *   bodyText   本次正文（用于同内容检测）
 *   task       ego 的 task 对象（交还时用来 handOff 把表单还给用户）
 *   probe      true = 只探不点（定位并校验按钮，不点击）→ 用于上线前的离线自证
 *
 * @returns {object} { status: 'published' | 'sent_unconfirmed' | 'ready', published: boolean, ok: boolean }
 *   ready + declined 说明为什么没点（'report' 清单不干净 / 'mode' / 'schedule' / 'authorize' / 'error' 点前出错）。
 */
export async function commitPublish(page, opts = {}) {
  const { task } = opts;
  try {
    return await doCommitPublish(page, opts);
  } catch (e) {
    // ⚠ **点之前就失败**（找不到按钮 / 坐标校验不过 / 异常）→ 表单还完整地填着，
    //   **交还用户**（人能接着点）→ 返回 ready，不再往上抛。
    //   2026-12-22 改：以前这里 rethrow → 编排层记 failed 并锁槽 → 表单明明填好了，
    //   人却得先 ledger release 才能重跑（12-21 知乎「找不到发布按钮」三连就是这个）。
    //   点过之后的异常不走这里（内部已转成 sent_unconfirmed）→ 不会误交还。
    let handedOff = false;
    if (task && typeof task.handOff === 'function') {
      try {
        await task.handOff();
        handedOff = true;
      } catch {
        /* 交还不掉也不影响主流程 */
      }
    }
    const payload = {
      ok: false,
      spaceId: opts.spaceId,
      spaceName: opts.spaceName,
      status: 'ready',
      published: false,
      publishClicked: false,
      declined: 'error',
      blockedReason: e.message,
      handedOff,
      failure: { message: e.message, class: classifyFailure(e.message) },
    };
    emitResult(opts, payload);
    return payload;
  }
}

/** 落最终状态：有 finishSlot 就连核验清单一起写；没有（离线自测）退回 result()。 */
function emitResult(opts, payload) {
  if (typeof opts.finish === 'function') {
    opts.finish({
      status: payload.status,
      ok: Boolean(payload.ok),
      report: opts.report || null,
      spaceId: payload.spaceId,
      spaceName: payload.spaceName,
      failure: payload.failure || null,
      extra: payload,
    });
  } else if (typeof opts.result === 'function') {
    opts.result(payload);
  }
}

async function handOffToUser(task) {
  try {
    if (task && typeof task.handOff === 'function') {
      await task.handOff();
      return true;
    }
  } catch {
    /* 交还不掉也不影响主流程 */
  }
  return false;
}

async function doCommitPublish(page, opts = {}) {
  const {
    platform,
    step = 'commit',
    result,
    spaceId,
    spaceName,
    bodyText = '',
    publishTexts,
    successWords,
    urlPattern,
    confirmTexts = ['确定', '确认', '知道了', '仍要发布'],
    pollRounds = 10,
    pollGap = [1200, 1800],
    probe = false,
    mode,
    scheduleAt,
    scheduleFailed = false,
    authorizeCommit,
    task,
    log: lg = console.log,
    warn: wr = console.warn,
  } = opts;

  if (mode && mode !== 'auto') {
    const msg = `模式为 ${mode}（非 auto），拒绝自动点击发布，交还人工确认`;
    wr(step, msg);
    const payload = { ok: false, spaceId, spaceName, status: 'ready', published: false, publishClicked: false, declined: 'mode', blockedReason: msg };
    emitResult(opts, payload);
    await handOffToUser(task);
    return payload;
  }

  if (scheduleFailed) {
    const msg = '定时排期失败，禁止降级为立即发布 —— 交还人工处理';
    wr(step, msg);
    const payload = {
      ok: false,
      spaceId,
      spaceName,
      status: 'ready',
      published: false,
      publishClicked: false,
      declined: 'schedule',
      scheduleAt: null,
      scheduleFailed: scheduleAt || true,
      blockedReason: msg,
    };
    emitResult(opts, payload);
    await handOffToUser(task);
    return payload;
  }

  // ── 闸门⓪：核验清单不干净 → 不点 ────────────────────────────────────
  // 有字段给了没填上 / 填了没核验 / 平台必填项缺 / blocker 级内容风险：页面照填、交给人确认。
  // 七道点击闸门一律不省；这道只是把「人要看一眼」的判断从「出了事再看」提前到点之前。
  const report = opts.report && typeof opts.report === 'object' ? opts.report : null;
  if (report && !report.cleanForAuto) {
    const msg = `核验清单不干净，不自动发布 —— ${report.reasons.join('；')}`;
    wr(step, msg);
    const payload = {
      ok: false,
      spaceId,
      spaceName,
      status: 'ready',
      published: false,
      publishClicked: false,
      declined: 'report',
      blockedReason: msg,
      report,
    };
    emitResult(opts, payload);
    await handOffToUser(task);
    return payload;
  }

  if (typeof authorizeCommit === 'function') {
    const auth = await authorizeCommit();
    if (!auth || auth.ok !== true) {
      const msg = auth?.reason || '未通过实时自动发布授权复核，交还人工点击';
      wr(step, msg);
      const payload = { ok: false, spaceId, spaceName, status: 'ready', published: false, publishClicked: false, declined: 'authorize', blockedReason: msg };
      emitResult(opts, payload);
      await handOffToUser(task);
      return payload;
    }
  }

  const spec = PLATFORM_COMMIT[platform] || {};
  const texts = publishTexts || spec.publishTexts || [];
  const okWords = successWords || spec.successWords || [];
  const urlRe = urlPattern || spec.urlPattern || null;
  // ⚠️ 2026-11-16：微前端平台（视频号）走 shadow 穿透版查询/判据；
  //   其他平台（抖音/微博/知乎/B站）口径**一字未动**（默认 false）。
  const shadow = Boolean(opts.shadow ?? spec.shadow);

  if (!texts.length) throw new Error(`未知平台 ${platform}：没有发布按钮文案规格`);

  // ── 闸门②：同内容已存在 → 一个按钮都不点 ─────────────────────────────
  // ⚠ 2026-11-16：指纹口径改了 —— 事故复盘见 lib/dup-probe.mjs。
  //   · 有同批次上下文（编排层给了其它槽位的正文）→ 只认**本槽位专属**的片段
  //     （共享事实句自动出局 —— 那正是 11-16 知乎图文「以为发了其实没发」的根因）
  //   · 没有同批次上下文 → 沿用旧口径（最长行前 12 字），行为与修复前一字未改
  const probeInfo = Array.isArray(opts.dupProbes)
    ? {
        probes: opts.dupProbes.filter(Boolean),
        dropped: [],
        fallback: pickFragment(bodyText),
        siblings: 0,
        mode: 'slot-unique',
      }
    : resolveDupProbes(bodyText, {
        siblings: opts.dupSiblings,
        siblingsDir: opts.dupSiblingsDir,
        selfBodyFile: opts.dupSelfBody,
      });
  const frags = probeInfo.probes.length
    ? probeInfo.probes
    : [probeInfo.fallback].filter(Boolean);
  if (probeInfo.mode === 'slot-unique') {
    lg(
      step,
      `闸门②指纹：本槽位专属片段 ${probeInfo.probes.length} 条（共享事实句剔除 ${probeInfo.dropped.length} 条 · 同批次 ${probeInfo.siblings} 个槽位）`
    );
  }
  if (frags.length) {
    const dup = await detectSameContent(page, frags, shadow, texts).catch(() => ({ hit: false }));
    if (dup.hit) {
      lg(step, `⚠ 页面上已存在本槽位内容片段「${dup.fragment}」→ 判定人已发布，**跳过自动提交**（防重复）`);
      const payload = {
        ok: true,
        spaceId,
        spaceName,
        status: 'published',
        published: true,
        publishClicked: false,
        noteExtra: `页面上已存在同内容（片段「${dup.fragment}」）→ 判定已发布，跳过自动提交以免重复。`,
      };
      emitResult(opts, payload);
      return payload;
    }
  }

  // ── 闸门③：定位 + 坐标校验 ──────────────────────────────────────────
  const found = await findPublishButton(page, texts, shadow);
  if (!found) {
    throw new Error(
      `找不到发布按钮（文案需精确等于 ${texts.join(' / ')}）—— **未提交**，请人工到页面确认`
    );
  }
  // ⚠ 2026-11-16：坐标校验改成「候选 × 多采样点」（见 verifyPublishPoint）
  //   → 平台浮层盖住按钮中心时不再整轮白做；护栏口径不变（只点确认是发布键的点）。
  const verified = await verifyPublishPoint(page, found.cands, texts, { shadow });
  if (!verified.ok) {
    throw new Error(
      `发布按钮坐标校验不通过（${verified.why}）—— **未提交**，请人工到页面确认`
    );
  }
  const btn = verified;
  lg(step, `发布按钮已定位并校验通过：「${btn.text}」（${btn.tag} ${btn.w}x${btn.h}，候选 ${found.candidates} 个）`);

  if (probe) {
    lg(step, `probe 模式：只定位不点击 —— 表单仍停在「${btn.text}」前`);
    return { ok: false, status: 'ready', published: false, publishClicked: false, probed: true, button: btn.text };
  }

  // ── 基线快照（点任何东西之前采）──────────────────────────────────────
  const base = await snapshot(page, shadow);

  let clicked = false;
  try {
    // ── 闸门④：点一次 ─────────────────────────────────────────────────
    // ⚠ **先置位再点**（2026-11-14 自测抓到的真缺陷）：click 本身抛错时
    //   （页面在点击那一瞬间炸了）——「到底点没点上去」**无法区分**。
    //   若此时 clicked 还是 false → 错误被当成「点之前失败」→ 记 failed
    //   → **编排层会重试 → 再发一条**（账号上两条相同内容）。
    //   → 一律按「点过了」处理：sent_unconfirmed，不重试。
    if (typeof opts.markSideEffect === 'function') opts.markSideEffect('publish_clicked');
    clicked = true;
    await page.mouse.click(btn.x, btn.y, { label: `点${btn.text}` });
    lg(step, `已点「${btn.text}」，开始只读轮询发布判据…`);

    // ── 闸门⑤：只读轮询 ───────────────────────────────────────────────
    let state = null;
    for (let i = 0; i < pollRounds; i++) {
      await humanDelay(pollGap[0], pollGap[1], step);
      state = await readPublishState(page, base, okWords, urlRe, shadow);
      if (state.toast || state.urlLeft || state.editorCleared) break;
    }
    const published = !!(state && (state.toast || state.urlLeft || state.editorCleared));
    lg(
      step,
      `发布判据 → 成功提示=${state?.toast} / 离开发布页=${state?.urlLeft} / 编辑器清空=${state?.editorCleared} ⇒ ${published ? '已发布' : '未确认'}`
    );

    // ── 闸门⑥：没判定成已发布 → 才允许走二次确认（**最多一次**）────────
    if (!published) {
      const confirm = await findConfirmButton(page, confirmTexts, texts, shadow);
      if (confirm) {
        const cHit = await hitAt(page, confirm.x, confirm.y, confirmTexts, { shadow });
        if (!cHit.ok) {
          wr(step, `二次确认坐标校验不通过（${cHit.why}）—— 不点`);
        } else {
          lg(step, `弹出二次确认，点「${confirm.text}」`);
          await page.mouse.click(confirm.x, confirm.y, { label: '确认提交' });
          for (let i = 0; i < 8; i++) {
            await humanDelay(pollGap[0], pollGap[1], step);
            state = await readPublishState(page, base, okWords, urlRe, shadow);
            if (state.toast || state.urlLeft || state.editorCleared) break;
          }
        }
      }
    }

    const finalPublished = !!(state && (state.toast || state.urlLeft || state.editorCleared));
    const payload = finalPublished
      ? {
          ok: true,
          spaceId,
          spaceName,
          status: 'published',
          published: true,
          publishClicked: true,
          noteExtra: `已自动提交（平台「${btn.text}」）。`,
        }
      : {
          ok: false,
          spaceId,
          spaceName,
          status: 'sent_unconfirmed',
          sentUnconfirmed: true,
          published: false,
          publishClicked: true,
          noteExtra:
            `已点「${btn.text}」但未确认发出 —— **本轮不再点任何按钮**，请人工到平台核对（不记 failed：重试会再发一条）。`,
        };
    emitResult(opts, payload);
    lg(step, finalPublished ? `已提交 ✓ ${btn.text}` : `已点「${btn.text}」但未确认 → sent_unconfirmed（请人工核对）`);
    return payload;
  } catch (e) {
    // ── 闸门⑦：点过之后出错 → 绝不记 failed（重试 = 再发一条）──────────
    if (clicked) {
      wr(step, `点过发布按钮后出错：${e.message} —— 记 sent_unconfirmed，**不记 failed**（failed 会被重试 → 再发一条）`);
      const payload = {
        ok: false,
        spaceId,
        spaceName,
        status: 'sent_unconfirmed',
        sentUnconfirmed: true,
        published: false,
        publishClicked: true,
        noteExtra: `点过「${btn.text}」后脚本异常（${e.message}）—— 请人工到平台核对，本轮不再点任何按钮。`,
      };
      emitResult(opts, payload);
      return payload;
    }
    throw e;
  }
}
