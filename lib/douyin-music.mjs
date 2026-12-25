// lib/douyin-music.mjs — 抖音图文「配乐」选择（收藏配乐 → 指定曲目）
//
// ⚠️ 2026-10-22 用户需求：这个设置一直人工操作（收藏配乐里的 Opus 37），
//    现在自动化。
//
// ── 地面真相（2026-10-22 ego lite 真机探针实测，脚本见 references/platforms/douyin.md）──
//   ① **入口**：扩展信息区「选择音乐」
//        <div class="content-obt4oA">  ← 扩展信息「选择音乐」行
//          <div class="title-dS7kae"><span class="title-content-oaqcSp">选择音乐</span></div>
//          <div class="content-child-V0CB7w">
//            <div class="container-JngpiB">
//              <span class="action-Q1y01k">选择音乐</span>   ← **可点的那个**
//        ⚠️ 页面上「选择音乐」出现 **两次**：一次是行标题（`title-content-oaqcSp`），
//        一次是右侧动作按钮（`action-Q1y01k`）。点标题不生效 → 必须点 **action**。
//   ② **面板**：右侧抽屉（不是 modal）
//        div.semi-portal > div.semi-sidesheet.music-side-sheet-CVkGta.semi-sidesheet-right
//          └ div.semi-sidesheet-content > div.semi-sidesheet-body
//              └ div.music-collection-container-cTsB7J
//   ③ **顶部 tab**（推荐/热门榜/收藏/飙升榜/原创榜 + 风格分类）：
//        div.music-collection-tabs-TtOIaI.semi-tabs
//          └ div.semi-tabs-bar > div.semi-overflow-list > div.semi-tabs-tab.semi-tabs-tab-small
//        「收藏」= 文案**恰为**「收藏」的 tab。
//        ⚠️ tab 在 `semi-overflow-list` 里（宽度 332px），可能被**横向滚动**藏起来 ——
//        命中前要 scrollIntoView 并复核坐标。
//   ④ **曲目卡**：
//        div.card-container-tmocjc > div.card-wrapper-JTleG1
//          ├ div.card-container-left-Sww1pX > div.song-info-WnfPqy
//          │    ├ div.top-kfBonh > div.song-name-oRge4d   ← **曲名**（精确文本）
//          │    └ … 时长 / 使用人数
//          └ BUTTON「使用」（class 含 `apply-btn-*`）        ← 同一行右侧
//   ⑤ ⚠️⚠️ **「使用」按钮未 hover 时是「零尺寸」（rect = 0×0）** ——
//        探针逐值实测（同一时刻同一页面）：
//          hover 之前：两个「使用」按钮都是 `w=0 h=0 x=0 y=0`
//          hover 曲名之后：第一个变成 `w=52 h=32 cy=213`，第二个仍是 0×0
//        → 「用尺寸过滤掉零尺寸按钮」会把目标**全部滤掉**，判定永远失败。
//        → 必须先 **hover 曲名**（鼠标停在曲名上，**不要移开**），等按钮展开后再查。
//        → 判定用**同行**（|按钮中心 y − 曲名中心 y| < 30px，实测差 9px）
//          且文本含「使用」。
//   ⑥ ⚠️ **乱滚会把曲名推出视口**（实测曲名 y=-127）→ 零尺寸按钮也跟着跑掉，更找不到。
//        → 滚动要把曲名**拉回视口**，不能无脑 `scrollTop += 60`。
//   ⑦ ✅ **点「使用」后抽屉自动关闭、配乐立即生效**：
//        扩展信息区变成「<曲名> + 时长 + 修改音乐」，预览区出现「<曲名> - @<作者>」。
//        ⚠️ 抽屉底部那个「确定」是 `semi-button-disabled`（**禁用态**）——**不需要点，
//        也不该点**（它在视口外，y≈1477）。
//   ⑧ ⚠️ **配乐失败时抽屉没关 → 挡住后面的合集下拉**（实测「合集选项未找到」）。
//        → 必须 try/finally 无论如何都关抽屉。
//
// ── 契约 ────────────────────────────────────────────────────────────────
//   · 找不到「选择音乐」入口 / 找不到「收藏」tab / 找不到曲目 / 点了「使用」但读数没变
//     → **一律告警并继续**（不 FATAL）：配乐是锦上添花，不能因为它把整条发布线打断。
//   · **绝不猜曲名**：只按 config 里配置的字符串精确匹配；匹配不到就告警让人工选。

import { humanDelay, waitFor, sleep, log as rtLog } from './runtime.mjs';
import { clickVerified } from './click.mjs';

/** 配乐区是否已应用了某首曲子（读扩展信息区文本） */
const readApplied = (page) =>
  page
    .evaluate(() => {
      // ⚠️ 2026-10-22 实测坑：按「宽度 ≤500」过滤会**全部扑空** ——
      //    配乐行实际是 646px 宽（`.content-obt4oA`），一行高度 < 200。
      //    → 改成按**文本最短 + 高度 < 200**挑那一行。
      let best = null;
      for (const el of document.querySelectorAll('div,span')) {
        const t = el.innerText || '';
        if (!t) continue;
        if (!t.includes('修改音乐') && !t.includes('选择音乐')) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 200 || r.height > 200) continue;
        if (!best || t.length < best.text.length) best = { text: t, area: r.width * r.height };
      }
      // 「修改音乐」这个文案只在**已应用**时出现（未应用时是「选择音乐」）
      const applied = (document.body.innerText || '').includes('修改音乐');
      return { text: best ? best.text : '', applied };
    })
    .catch(() => ({ text: '', applied: false }));

/** 找「选择音乐」动作按钮（**不是**行标题） */
const findMusicEntry = (page) =>
  page.evaluate(() => {
    const hits = [];
    for (const el of document.querySelectorAll('span[class*="action"],div[class*="action"],button,a')) {
      const t = (el.textContent || '').trim();
      if (t !== '选择音乐' && t !== '添加音乐') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) continue;
      hits.push({ el, area: r.width * r.height });
    }
    if (!hits.length) return null;
    hits.sort((a, b) => a.area - b.area);
    const el = hits[0].el;
    // ⚠️ 2026-10-25 实测：扩展信息区常在**视口外**（配乐步排在话题之后，
    //   页面已被滚到下面），按滚动前的坐标点击 → 面板根本不开（本次日志：
    //   「音乐面板没打开」）。
    //   → 先 scrollIntoView，再量**滚动后的**坐标。
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (_) {
      /* 滚不了就用原坐标 */
    }
    const r = el.getBoundingClientRect();
    return {
      x: r.x + r.width / 2,
      y: r.y + r.height / 2,
      w: Math.round(r.width),
      h: Math.round(r.height),
      txt: (el.textContent || '').trim(),
    };
  })
    .catch(() => null);

/** 面板是否已打开 */
const panelOpen = (page) =>
  page
    .evaluate(() => {
      // ① 抽屉本体（半设计 hash 类名每次发版会变 → 只认前缀）
      if (document.querySelector('[class*="music-side-sheet"], .semi-sidesheet')) return true;
      // ② 文本兜底：抽屉里会出现「收藏 / 推荐」tab（半设计 tab 组件）
      const tabs = [...document.querySelectorAll('[class*="semi-tabs-tab"]')].map((t) =>
        (t.textContent || '').trim()
      );
      if (tabs.includes('收藏') || tabs.includes('推荐') || tabs.includes('热门榜')) return true;
      // ③ 兜底：曲目卡上的「使用」按钮
      return [...document.querySelectorAll('button')].some((b) => /使用/.test(b.textContent || ''));
    })
    .catch(() => false);

/** 在抽屉里找 tab（文案精确匹配） */
const findTab = (page, label) =>
  page
    .evaluate((lb) => {
      const tabs = [...document.querySelectorAll('.semi-tabs-tab, [class*="semi-tabs-tab"]')];
      const hit = tabs.find((t) => (t.textContent || '').trim() === lb);
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center', inline: 'center' });
      const r = hit.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.round(r.width), h: Math.round(r.height) };
    }, label)
    .catch(() => null);

/** 在抽屉里找曲名（精确匹配），连同它所在卡片的「使用」按钮坐标 */
const findSong = (page, name) =>
  page
    .evaluate((nm) => {
      const sheet = document.querySelector('[class*="music-side-sheet"]');
      if (!sheet) return null;
      const names = [...sheet.querySelectorAll('[class*="song-name"], [class*="song_name"]')];
      const hit = names.find((n) => (n.textContent || '').trim() === nm);
      if (!hit) return null;
      const hr = hit.getBoundingClientRect();
      // ⚠️ 「使用」按钮与曲名**同一行**，但不一定在同一条 DOM 祖先链上
      //   （探针实测：曲名在 .song-name-oRge4d，按钮在卡片右侧的 .apply-btn-*）
      //   → 按**同一行**（y 差 < 30px）找「使用」按钮，比爬祖先链可靠。
      const rowBtns = [];
      for (const b of sheet.querySelectorAll('button')) {
        const r = b.getBoundingClientRect();
        if (r.width < 5 || r.height < 5) continue;
        if (Math.abs(r.y + r.height / 2 - (hr.y + hr.height / 2)) > 30) continue;
        rowBtns.push({
          txt: (b.textContent || '').trim(),
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
          w: Math.round(r.width),
          h: Math.round(r.height),
          inView: r.y >= 0 && r.y + r.height <= window.innerHeight,
        });
      }
      const use = rowBtns.find((b) => /使用/.test(b.txt));
      return {
        nameX: hr.x + hr.width / 2,
        nameY: hr.y + hr.height / 2,
        useButton: use || null,
        rowButtons: rowBtns,
      };
    }, name)
    .catch(() => null);

/**
 * 落点校验：那个坐标上到底是「使用」按钮吗？
 * ⚠ 2026-11-15 加（配乐连续两天没落的根因排查）：
 *   抖音「使用」按钮**未 hover 时是零尺寸**（不占位），hover 曲名后才展开 ——
 *   而**展开会让卡片重排** → 「量坐标」到「点下去」之间按钮位置已经漂了
 *   （与 douyin-album.mjs 同款教训：**坐标是快照，点击是稍后**）。
 *   → 点之前用 elementFromPoint 看看**那个点上是不是「使用」**；不是就别点，重取坐标。
 *   ⚠️ 判定要严格：卡片里那个零尺寸按钮的**文本**也含「使用」，
 *     所以不能只看祖先链文本 —— 必须命中「按钮本身」或「自己就是『使用』文本」。
 */
const verifyUseLanding = (page, x, y) =>
  page
    .evaluate(
      ({ px, py }) => {
        const el = document.elementFromPoint(px, py);
        if (!el) return { ok: false, at: '（那个点上没有元素）' };
        const own = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (own && own.length <= 8 && /使用/.test(own)) return { ok: true, at: own };
        const btn = el.closest('button');
        if (btn) {
          const bt = (btn.textContent || '').replace(/\s+/g, ' ').trim();
          const r = btn.getBoundingClientRect();
          if (/使用/.test(bt) && r.width > 5 && r.height > 5) {
            return { ok: true, at: bt.slice(0, 24) };
          }
          return {
            ok: false,
            at: '按钮是「' + bt.slice(0, 16) + '」' + (r.width <= 5 ? '（零尺寸）' : ''),
          };
        }
        return { ok: false, at: own.slice(0, 24) || el.tagName };
      },
      { px: x, py: y }
    )
    .catch(() => ({ ok: false, at: '落点校验异常' }));

/**
 * 把抽屉滚到能看见目标曲名的位置。
 * ⚠️ 2026-10-22 实测：**「使用」按钮是懒渲染的** ——
 *    抽屉列表 scrollTop=0 时，Opus 37 那张卡的「使用」按钮**根本不在 DOM 里**
 *    （querySelector 找不到 / 尺寸为 0）。滚动一下它才渲染出来。
 *    → 「滚一下」用 nudgeScroll() 实现，findSong() 只负责定位曲名本身。
 */

/**
 * 关掉音乐抽屉（**任何退出路径都要调**）。
 * ⚠️ 2026-10-22 实测：抽屉开着会**遮住下面的合集下拉**，导致后续步骤点不到
 *   （实测配乐失败后「合集选项未找到」—— 就是抽屉没关）。
 */
async function closeMusicPanel(page) {
  const isOpen = () =>
    page
      .evaluate(() => {
        const el = document.querySelector('[class*="music-side-sheet"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 50 && r.height > 50;
      })
      .catch(() => false);

  if (!(await isOpen())) return false;
  await page.keyboard.press('Escape');
  await sleep(700);
  if (!(await isOpen())) return true;
  // 还开着 → 点抽屉左边的遮罩
  const mask = await page
    .evaluate(() => {
      const sheet = document.querySelector('[class*="music-side-sheet"]');
      if (!sheet) return null;
      const r = sheet.getBoundingClientRect();
      return { x: Math.max(20, Math.round(r.x / 2)), y: Math.round(window.innerHeight / 2) };
    })
    .catch(() => null);
  if (mask) {
    await page.mouse.click(mask.x, mask.y, { label: '关闭音乐面板' });
    await sleep(900);
  }
  if (await isOpen()) {
    // ⚠️ 2026-10-27 实测：关不掉也不吭声 → 抽屉一直盖着页面 →
    //    后面的**合集下拉点不开** → 报「合集选项未找到」，看起来像另一个问题。
    //    这里必须喊出来（调用方也会再查一次并告警）。
    console.log('[douyin] ⚠ 音乐抽屉关不掉 —— 后续步骤（合集/声明）可能被它挡住，请人工核对');
    return false;
  }
  return true;
}

/**
 * ⚠️ 本文件**不再有独立的 findUseButton** ——
 *   2026-10-22 实测教训：同一份 findSong 已经同时返回「曲名坐标」和「同行「使用」按钮」，
 *   而另写一份 findUseButton（逻辑看着一样）在真机上**恒返回 null** ——
 *   探针同刻对照：findSong → {useButton:{x:1341,y:213,w:52,h:32}}，findUseButton → null。
 *   → **只保留一个实现**（findSong），避免两份逻辑漂移。
 *   判定方法（已被探针逐值验证）：
 *     · 与曲名**同一行**（|按钮中心 y − 曲名中心 y| < 30px，实测差 9px）
 *     · 文本含「使用」
 *     · 按钮**未 hover 时是零尺寸**（rect 0×0）→ 必须先 hover 曲名，它才展开成 52×32
 */

/**
 * 把曲目**滚回视口**（不是乱滚）。
 * ⚠️ 2026-10-22 实测：乱滚（每次 +60px）会把 Opus 37 曲名**推出视口上方**
 *   （诊断里曲名 y=-127）→ 零尺寸的按钮也跟着跑掉，更找不到。
 *   → 正确做法：算出「曲名当前 y」与「目标 y」的差，反向补偿 scrollTop，
 *     让曲名**始终留在视口内**（目标放在视口上方 1/4 处）。
 */
const scrollSongIntoView = (page, name) =>
  page
    .evaluate((nm) => {
      const sheet = document.querySelector('[class*="music-side-sheet"]');
      if (!sheet) return null;
      const hit = [...sheet.querySelectorAll('[class*="song-name"], [class*="song_name"]')].find(
        (n) => (n.textContent || '').trim() === nm
      );
      if (!hit) return null;
      const vh = window.innerHeight;
      const targetY = Math.round(vh * 0.25);
      const cur = hit.getBoundingClientRect().top;
      if (cur >= 0 && cur <= vh - 40) {
        return { already: true, y: Math.round(cur) };
      }
      // 找最近的、真正在滚动的祖先（clientHeight 明显小于 scrollHeight）
      let el = hit;
      let guard = 0;
      while (el && el !== sheet && guard++ < 14) {
        if (el.scrollHeight > el.clientHeight + 10 && el.clientHeight > 100) {
          el.scrollTop += cur - targetY;
          return { scrolled: true, cls: (el.className?.toString?.() || '').slice(0, 60), scrollTop: el.scrollTop };
        }
        el = el.parentElement;
      }
      return { scrolled: false, y: Math.round(cur) };
    }, name)
    .catch(() => null);

/**
 * 扫一遍「收藏」tab 的曲名（含滚动）。
 *
 * ⚠️ 2026-11-13 实测坑：收藏列表是**虚拟滚动** —— 只有滚到视口附近的条目才在 DOM 里。
 *   所以「精确匹配找不到」**不等于**「收藏里没有」，很可能是**还没滚到**。
 *   → 这里把列表滚一遍，把经过的曲名全部收集起来；
 *   → 滚完之后 findSong() 再匹配一次，常常就命中了（条目已渲染进 DOM）。
 *   → 同时把读到的曲名原样打出来：配置里的曲名和收藏里的**实际文本**不一致时，
 *     这是唯一能把事实说清楚的方式（绝不猜曲名，只报告看到的）。
 *
 * @returns {{titles: string[]}}
 */
async function scanFavorites(page, { step = 'douyin', maxScrolls = 8, rounds = 1, deadline = 0 } = {}) {
  const titles = [];
  const seen = new Set();
  const diag = [];

  const collect = async () => {
    const batch = await page
      .evaluate(() => {
        const sheet = document.querySelector('[class*="music-side-sheet"]');
        const root = sheet || document.body;
        return [...root.querySelectorAll('[class*="song-name"], [class*="song_name"]')]
          .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
          .filter((t) => t && t.length <= 60);
      })
      .catch(() => []);
    for (const t of batch) if (!seen.has(t)) { seen.add(t); titles.push(t); }
    return batch.length;
  };

  // ⚠ 2026-11-14 实测坑：11-13 扫到 4 首（含目标曲），11-14 只扫到 3 首 —— **扫描不稳定**。
  //   原因（实测推断）：收藏列表是虚拟滚动，滚动时**旧条目被移除、新条目才渲染**；
  //   一次线性往下滚，如果中间某次滚过头/容器判断错，就会漏掉整段。
  //   → 现在改成 **rounds 轮全量扫**（每轮先回顶再一路滚到底），并把滚动诊断带回来。
  for (let round = 0; round < rounds; round++) {
    if (deadline && Date.now() >= deadline) break;
    if (round > 0) {
      await page
        .evaluate(() => {
          const sheet = document.querySelector('[class*="music-side-sheet"]');
          const cands = [sheet, ...(sheet ? [...sheet.querySelectorAll('*')] : [])].filter(Boolean);
          for (const el of cands) {
            if (el.scrollHeight > el.clientHeight + 10 && el.clientHeight > 100) {
              el.scrollTop = 0;
              break;
            }
          }
        })
        .catch(() => {});
      await sleep(450);
    }
    await collect();
    for (let i = 0; i < maxScrolls; i++) {
      if (deadline && Date.now() >= deadline) break;
      const info = await page
        .evaluate(() => {
          const sheet = document.querySelector('[class*="music-side-sheet"]');
          if (!sheet) return { moved: false };
          // ⚠ 在抽屉**及其所有后代**里找真正在滚动的容器（原来只从 sheet 往上找，够不到内层列表）
          const cands = [sheet, ...[...sheet.querySelectorAll('*')]].filter(Boolean);
          for (const el of cands) {
            if (el.scrollHeight > el.clientHeight + 10 && el.clientHeight > 100) {
              const before = el.scrollTop;
              const max = Math.max(0, el.scrollHeight - el.clientHeight);
              el.scrollTop = Math.min(before + Math.max(180, Math.round(el.clientHeight * 0.6)), max);
              return {
                moved: el.scrollTop !== before,
                st: el.scrollTop,
                sh: el.scrollHeight,
                ch: el.clientHeight,
                cls: (el.className || '').toString().slice(0, 50),
              };
            }
          }
          return { moved: false };
        })
        .catch(() => ({ moved: false }));
      diag.push({ round, i, ...info });
      if (!info.moved) break;
      await sleep(350);
      await collect();
    }
  }
  return { titles, diag };
}

/**
 * 曲名归一化：去空格 / 标点 / 括号 → 只留下可比对的字。
 */
const normSong = (s) =>
  String(s)
    .replace(/[\s,，、。·\-_()（）【】\[\]「」"'"]/g, '')
    // ⚠ 2026-11-14 实测：抖音给 UGC 音乐加**乐器 emoji**，平台真实曲名是
    //   「@九月的音苑 🎹创作的原声」，配置里写「@九月的音苑创作的原声」
    //   → 精确匹配与「互相包含」**双双失手**（emoji 夹在中间，谁也不包含谁）。
    //   → 比对前先剥掉 emoji / 变体选择符，两边就归一了。
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{1F1E6}-\u{1F1FF}]/gu, '')
    .toLowerCase();

/**
 * 曲名的**核心词块**：先把括号里的修饰语去掉（「(微醺版)」「（剪辑版）」），
 * 再按标点/空格切词。
 *   「长亭外 古道边(微醺版)（剪辑版）」→ ['长亭外','古道边']
 *   「长亭外，古道边（剪辑版）」        → ['长亭外','古道边']   ← 核心相同 ✓
 */
const coreTokens = (s) =>
  [...new Set(
    String(s)
      .replace(/[（(][^）)]*[）)]/g, ' ')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '')
      .split(/[\s,，、。·\-_]+/)
      .map((t) => t.trim())
      .filter(Boolean)
  )];

/**
 * 在候选曲名里挑出**最贴近**配置曲名的一个。
 * 规则（按优先级）：
 *   ① 归一化后完全相等
 *   ② **核心词块完全相同**（忽略括号里的修饰语差异）→ 取候选里出现顺序最靠前的
 *   ③ 唯一一个「互相包含」
 *   ④ 挑不出 → null（不猜）
 */
export const pickSongCandidate = (name, cands) => {
  if (!cands || !cands.length) return null;
  const n = normSong(name);
  const exact = cands.find((c) => normSong(c) === n);
  if (exact) return { name: exact, how: '精确匹配' };
  const ct = coreTokens(name);
  const same = cands.filter((c) => {
    const t = coreTokens(c);
    return t.length === ct.length && t.every((x) => ct.includes(x));
  });
  if (same.length) {
    return {
      name: same[0],
      how: `核心词块相同（同类候选 ${same.length} 个，取第一个）`,
      alts: same.slice(1, 4),
    };
  }
  const loose = cands.filter((c) => normSong(c).includes(n) || n.includes(normSong(c)));
  if (loose.length === 1) return { name: loose[0], how: '唯一互相包含' };
  return null;
};

/**
 * 走抽屉顶部的**搜索框**找歌（收藏里没有时的第二条路）。
 * ⚠ 2026-11-14 实测：目标曲《长亭外 古道边(微醺版)（剪辑版）》**已不在「收藏」tab**
 *   （收藏只剩 3 首），但用搜索框搜「长亭外」能搜到 16 个候选，
 *   其中「长亭外，古道边（剪辑版）」就是它 → **搜索才是可靠的兜底**。
 * @returns {{ok:boolean, target?:string, reason?:string, cands?:string[]}}
 */
async function searchMusicInPanel(page, name, { step = 'douyin' } = {}) {
  const input = await page
    .evaluate(() => {
      const el = [...document.querySelectorAll('input')].find((i) =>
        (i.placeholder || '').includes('搜索音乐')
      );
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width < 5 || r.height < 5) return null;
      el.scrollIntoView({ block: 'center' });
      const rr = el.getBoundingClientRect();
      return { x: rr.x + rr.width / 2, y: rr.y + rr.height / 2 };
    })
    .catch(() => null);
  if (!input) return { ok: false, reason: '抽屉里找不到「搜索音乐」输入框' };

  // 关键词 = 曲名第一个空格前的部分（「长亭外 古道边(微醺版)…」→「长亭外」）
  const kw = String(name).trim().split(/\s+/)[0] || String(name).trim();
  await page.mouse.click(input.x, input.y, { label: '点音乐搜索框' });
  await sleep(400);
  await page.keyboard.type(kw);
  await sleep(1600);

  const cands = await page
    .evaluate(() => {
      const sheet =
        document.querySelector('[class*="music-side-sheet"], .semi-sidesheet') || document.body;
      return [
        ...new Set(
          [...sheet.querySelectorAll('[class*="song-name"], [class*="song_name"]')]
            .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
            .filter((t) => t && t.length <= 60)
        ),
      ];
    })
    .catch(() => []);
  const pick = pickSongCandidate(name, cands);
  if (!pick) {
    return { ok: false, reason: `搜索「${kw}」没挑出匹配曲名`, cands };
  }
  return { ok: true, target: pick.name, how: pick.how, alts: pick.alts, cands };
}

/**
 * 选配乐（收藏 → 指定曲目 → 使用）
 * @returns {{ok:boolean, applied:boolean, reason:string}}
 */
export async function selectMusic(page, name, { step = 'douyin', tab = '收藏', budgetMs = 20000 } = {}) {
  // ⚠️ 2026-11-13 改：日志走 **result 文件**（runtime.log 内部 appendResult）。
  //   原来这里只是 console.log → 只进 stdout；而 ego 撞上「空间归用户」硬停止时
  //   **stdout 会被切断**，诊断信息（「收藏里到底有哪些曲名」）会全丢。
  //   配乐这种「只能靠事实判断」的字段，日志通道必须能扛住硬停止。
  const log = (m) => rtLog(step, m);
  if (!name) {
    log('⚠ 未配置配乐名 —— 不碰配乐，发布前请人工选择');
    return { ok: false, applied: false, reason: '未配置配乐名' };
  }

  const deadline = Date.now() + budgetMs;
  const expired = () => Date.now() >= deadline;
  const rem = (cap) => Math.max(500, Math.min(cap, deadline - Date.now()));

  try {
    // ① 入口
    const entry = await waitFor(async () => (await findMusicEntry(page)) || null, {
      timeout: rem(4000),
      interval: 350,
      step,
    }).catch(() => null);
    if (!entry) {
      log('⚠ 未找到「选择音乐」入口 —— 配乐未设置，请人工在发布页选择');
      return { ok: false, applied: false, reason: '未找到配乐入口' };
    }
    // ⚠️ 2026-10-25 实测：入口常在视口外，点一次没开（入口因滚动/重渲染换了位置，或首次点击落在旧坐标上。
    //    当次日志正是「音乐面板没打开」→ 配乐没落，用户点发布才发现。）
    //    → 2026-12-23 改走 lib/click.mjs 的 clickVerified：点之前校验坐标上确实是「选择音乐」，
    //      点完以「面板开了」为准；没开就重取坐标再点一次（最多 2 次）。
    let opened = false;
    for (let tryNo = 1; tryNo <= 2 && !opened && !expired(); tryNo++) {
      const r = await clickVerified(page, {
        locate: () => findMusicEntry(page),
        center: true,
        want: { texts: ['选择音乐', '添加音乐'], contains: true },
        until: async () => Boolean(await panelOpen(page)),
        untilMs: rem(3500),
        label: tryNo === 1 ? '打开音乐面板' : '重试打开音乐面板',
        log: (_tag, msg) => log(msg),
      });
      if (!r.found) break;
      opened = r.ok;
      if (opened) {
        await humanDelay(600, 1200, step);
      } else if (tryNo < 2) {
        log('音乐面板没打开 → 重取入口坐标再点一次');
      }
    }
    if (!opened) {
      log('⚠ 音乐面板没打开 —— 配乐未设置，请人工在发布页选择');
      return { ok: false, applied: false, reason: '音乐面板未打开' };
    }
    if (expired()) {
      log('⚠ 配乐搜索超出时间预算（20s）—— 配乐未设置，请人工在发布页选择');
      return { ok: false, applied: false, reason: '配乐搜索超时' };
    }

    // ② 切到「收藏」tab
    const tabPos = await waitFor(async () => (await findTab(page, tab)) || null, {
      timeout: rem(3500),
      interval: 300,
      step,
    }).catch(() => null);
    if (!tabPos) {
      log(`⚠ 音乐面板里没找到「${tab}」tab —— 配乐未设置，请人工选择`);
      return { ok: false, applied: false, reason: '未找到收藏 tab' };
    }
    await page.mouse.click(tabPos.x, tabPos.y, { label: `切到${tab}` });
    await humanDelay(800, 1400, step);

    // ③ 找曲名（收藏 tab 加载要时间）
    //    target = 收藏里实际要点的那首曲子。正常 == 配置名；
    //    配置名与平台实际文本不一致时，按**唯一兼容候选**修正（见下）。
    let target = name;
    let song = expired()
      ? await findSong(page, name)
      : await waitFor(async () => (await findSong(page, name)) || null, {
          timeout: rem(4000),
          interval: 400,
          step,
        }).catch(() => null);
    if (!song && !expired()) {
      // ⚠ 2026-11-13 实测：精确匹配失败有两个**完全不同的**原因，必须分清：
      //   ① 配置里的曲名和收藏里的实际文本不一致（配「长亭外 古道边」，收藏里是「长亭外」）
      //   ② 曲名在列表深处，虚拟滚动还没渲染进 DOM（findSong 只看已渲染的节点）
      //   → 先扫一遍收藏（滚动 + 收集所有曲名）：② 被顺手修掉，① 被事实暴露。
      log(`⚠ 收藏里没找到配乐「${name}」 —— 扫一遍收藏列表再试`);
      const scan = await scanFavorites(page, { step, maxScrolls: 8, rounds: 1, deadline });
      if (scan.diag && scan.diag.length) {
        const last = scan.diag[scan.diag.length - 1];
        log(`  滚动诊断：共 ${scan.diag.length} 步，末步 ${JSON.stringify(last)}`);
      }
      if (scan.titles.length) {
        log(`  收藏里实际读到的曲名（共 ${scan.titles.length} 首）：`);
        for (const t of scan.titles) log(`    · ${t}`);
      } else {
        log('  收藏列表没读到任何曲名（tab 可能还没加载出来）');
      }
      song = await findSong(page, name);
      if (song) log(`  扫描后匹配上曲名「${name}」（之前是列表没渲染出来）`);
      // ② 配置名与平台实际曲名不一致 —— 用**唯一兼容候选**修正。
      //   兼容 = 两个文本**互相包含**（如配置「长亭外 古道边」、平台实际「长亭外」）。
      //   只有**恰好一个**候选时才用；两个以上 = 有歧义 → 不猜，告警让人工选。
      if (!song) {
        // ⚠ 2026-11-14：用**归一化**匹配（去 emoji / 标点），
        //   旧的「原样互相包含」对「@九月的音苑 🎹创作的原声」这种带乐器 emoji 的
        //   UGC 音乐**必然失手**（emoji 夹在中间，谁也不包含谁）。
        const pick = pickSongCandidate(name, scan.titles);
        if (pick) {
          log(`  ⚠ 配置曲名「${name}」与平台实际曲名不一致 → ${pick.how}，按「${pick.name}」选`);
          target = pick.name;
          song = await findSong(page, target);
          if (song) log(`  已改用平台实际曲名「${target}」`);
        } else {
          log(`  ⚠ 收藏里没有与「${name}」匹配的曲子`);
        }
      }
      // ── 第二条路：**搜索框**（收藏里没有时）──────────────────────────
      //   ⚠ 2026-11-14 实测：目标曲已不在收藏 tab（收藏只剩 3 首），
      //      但搜索「长亭外」能搜到 16 个候选，
      //      其中「长亭外，古道边（剪辑版）」就是它 → **搜索才是可靠的兜底**。
      if (!song && !expired()) {
        log('  收藏里没有 → 走搜索框（关键词取曲名第一段）');
        const sr = await searchMusicInPanel(page, name, { step });
        if (sr.ok) {
          log(`  搜索命中「${sr.target}」（${sr.how}${sr.alts && sr.alts.length ? '；同类还有：' + sr.alts.join(' / ') : ''}）`);
          target = sr.target;
          song = await findSong(page, target);
          if (!song) log(`  ⚠ 搜索结果里没定位到「${target}」的卡片 —— 配乐未设置`);
        } else {
          log(`  ⚠ 搜索也没找到：${sr.reason}`);
          if (sr.cands && sr.cands.length) {
            log(`    搜到的曲名（共 ${sr.cands.length} 首）：`);
            for (const c of sr.cands.slice(0, 12)) log(`      · ${c}`);
          }
        }
      }
    }
    if (!song) {
      log(`⚠ 收藏里没找到配乐「${name}」 —— 配乐未设置，请人工在面板里选`);
      return { ok: false, applied: false, reason: '收藏里没找到该曲名', appliedName: '' };
    }
    if (expired()) {
      log('⚠ 配乐搜索超出时间预算（20s）—— 配乐未设置，请人工在发布页选择');
      return { ok: false, applied: false, reason: '配乐搜索超时' };
    }

    // ④ 找「使用」按钮。
    //    ⚠️ 实测三个坑：
    //    a) 按钮**不在曲名的 DOM 祖先链上**（同卡片并排的兄弟）
    //       → 从**按钮往上**回溯卡片的曲名。
    //    b) 按钮**零尺寸**（未 hover 时不占位，rect = 0×0）
    //       → 不能用「尺寸 0 就跳过」过滤；零尺寸时用**卡片右缘**反推按钮位置。
    //    c) **乱滚会把曲名推出视口**（诊断：曲名 y=-127）→ 按钮也跟着跑掉
    //       → 滚动要把曲名**拉回视口**（scrollSongIntoView），不是无脑 +60px。
    let useBtn = null;
    let landNote = '';
    for (let attempt = 1; attempt <= 2 && !useBtn && !expired(); attempt++) {
      // ① 先把曲名拉回视口（乱滚会把它推出视口，坑位⑥）
      const sc = await scrollSongIntoView(page, target);
      if (sc && sc.scrolled) {
        await humanDelay(300, 600, step);
      }
      // ② **只 hover 曲名本身**（探针实测：hover 曲名 → 该行的「使用」按钮
      //    从**零尺寸**展开成 52×32）。⛔ 不要把鼠标移开 —— 移开就失去 hover。
      const s = await findSong(page, target);
      if (s && s.nameX) {
        await page.mouse.move(s.nameX, s.nameY);
        await sleep(600);
      }
      // ③ 再查一次：hover 生效后按钮才有真实尺寸（findSong 同时返回曲名与同行按钮）
      const after = await findSong(page, target);
      useBtn = after?.useButton || null;
    }
    if (!useBtn) {
      // 诊断：把抽屉现状打出来（下次改版时能直接看出是哪变了）
      const diag = await page
        .evaluate((nm) => {
          const sheet = document.querySelector('[class*="music-side-sheet"]');
          if (!sheet) return { sheet: false };
          const buttons = [...sheet.querySelectorAll('button')].map((b) => {
            const r = b.getBoundingClientRect();
            return {
              txt: (b.textContent || '').trim().slice(0, 12),
              cls: (b.className?.toString?.() || '').slice(0, 50),
              w: Math.round(r.width),
              h: Math.round(r.height),
              y: Math.round(r.y),
            };
          });
          const songs = [...sheet.querySelectorAll('[class*="song-name"]')].map((n) => {
            const r = n.getBoundingClientRect();
            return { txt: (n.textContent || '').trim().slice(0, 20), y: Math.round(r.y), x: Math.round(r.x) };
          });
          const scrollers = [];
          for (const el of sheet.querySelectorAll('*')) {
            if (el.scrollHeight > el.clientHeight + 10 && el.clientHeight > 100) {
              scrollers.push({
                cls: (el.className?.toString?.() || '').slice(0, 50),
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
              });
            }
          }
          return { sheet: true, buttons, songs: songs.slice(0, 10), scrollers: scrollers.slice(0, 4), target: nm };
        }, name)
        .catch(() => ({}));
      log(`⚠ 找不到配乐「${target}」的「使用」按钮 —— 配乐未设置，请人工在面板里选`);
      log(`  诊断：${JSON.stringify(diag)}（落点：${landNote}）`);
      return { ok: false, applied: false, reason: '找不到「使用」按钮' };
    }
    // 视口检查：零尺寸按钮是**推算**坐标，不能用旧的 inView 判据；
    // 改判「坐标是否落在视口矩形内」。
    const vp = await page
      .evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
      .catch(() => ({ w: 1400, h: 1300 }));
    const offScreen = useBtn.x < 0 || useBtn.y < 0 || useBtn.x > vp.w || useBtn.y > vp.h;
    if (offScreen) {
      log(
        `⚠ 「使用」按钮坐标落在视口外（${Math.round(useBtn.x)},${Math.round(useBtn.y)}）` +
          `—— 配乐未设置，请人工在面板里选`
      );
      return { ok: false, applied: false, reason: '「使用」按钮坐标落在视口外' };
    }

    // ⑤ 点「使用」—— **落点校验 + 最多 2 轮**（2026-11-15 加）
    //    ⚠️ 2026-11-15 实测事故（连续两天配乐没落）：
    //      脚本量到「使用」按钮坐标 → 点下去 → 扩展信息区读数没变、抽屉**还开着**。
    //      根因判定：**「坐标是快照，点击是稍后」**（与 douyin-album.mjs 同款教训）——
    //      「使用」按钮未 hover 时零尺寸，hover 曲名后展开，**展开会重排**，
    //      于是量坐标到点下去之间按钮已经漂了 → 点空 → 什么都没发生。
    //      → 点之前用 elementFromPoint 校验「那个点上确实是『使用』」；
    //        校验不过就**重新 hover + 重新量坐标**再来一轮。
    //    ⚠️ **已真机验证通过**（2026-11-15 探针只填不发：配乐读数确认、发布按钮未点击、后台作品条数不变）。
    //      改动只落在**失败路径**：成功路径的行为一字未变。
    let after = null;
    landNote = '';
    for (let round = 1; round <= 2 && !after && !expired(); round++) {
      // 每轮重新 hover 曲名 → 重新量坐标（坐标会随重排漂移）
      const again = await findSong(page, target);
      if (again && again.nameX) {
        await page.mouse.move(again.nameX, again.y || again.nameY);
        await sleep(500);
      }
      const fresh = await findSong(page, target);
      const btn = (fresh && fresh.useButton) || useBtn;
      const land = await verifyUseLanding(page, btn.x, btn.y);
      landNote = land.at || '';
      if (!land.ok) {
        log('  ⚠️ 第 ' + round + ' 轮：「使用」落点校验不通过（那个点上其实是「' + landNote + '」）→ 重新取坐标再试');
        continue;
      }
      await page.mouse.click(btn.x, btn.y, { label: '使用配乐' + target });
      await humanDelay(1200, 2000, step);

      // ⑥ 校验：扩展信息区应变成「曲名 + 修改音乐」
      //    ⚠️ 实测：点「使用」后**抽屉自动关闭**、配乐立即生效；
      //    抽屉底部的「确定」是 `semi-button-disabled`（禁用态），**不需要点**。
      //    ⚠️ 2026-11-15：判定**不再要求**读数里逐字包含配置曲名 ——
      //      平台显示的曲名可能带 emoji / 修饰语（「@九月的音苑 🎹创作的原声」），
      //      逐字包含会把「已生效」误判成「没生效」。
      //      **「修改音乐」出现 = 配乐已选**（强证据，body 文本级）。
      after = await waitFor(
        async () => {
          const st = await readApplied(page);
          return st.applied ? st : null;
        },
        { timeout: rem(4000), interval: 400, step }
      ).catch(() => null);
    }
    if (!after) {
      const st = await readApplied(page);
      log(
        `⚠ 点了「使用」但扩展信息区读数没变成「${target}」（当前：${JSON.stringify(st.text.slice(0, 60))}）` +
          `—— 配乐可能没生效，请人工核对`
      );
      // ⚠️ 2026-10-27 补诊断：光说「读数未变」不够，得知道**卡在哪一环**。
      //   ① 抽屉还开着吗（开着 → 后面合集下拉也会被挡，连累）
      //   ② 有没有二次确认弹窗（「使用」之后抖音可能要再确认一次）
      //   ③ 扩展信息区那几行长什么样
      const diag = await page
        .evaluate(() => {
          const sheet = document.querySelector('[class*="music-side-sheet"]');
          const sr = sheet ? sheet.getBoundingClientRect() : null;
          const dialogs = [
            ...document.querySelectorAll(
              '[role="dialog"],.semi-modal-content,[class*="dialog"],[class*="modal-content"]'
            ),
          ]
            .map((d) => (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120))
            .filter(Boolean)
            .slice(0, 3);
          const rows = [...document.querySelectorAll('div,span')]
            .filter((el) => /选择音乐|修改音乐/.test(el.innerText || ''))
            .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .filter((t) => t && t.length < 120)
            .slice(0, 3);
          return {
            drawerOpen: Boolean(sheet && sr && sr.width > 50 && sr.height > 50),
            dialogs,
            musicRows: rows,
            bodyHasModify: (document.body.innerText || '').includes('修改音乐'),
          };
        })
        .catch(() => ({}));
      log(`  诊断：${JSON.stringify(diag)}`);
      return { ok: false, applied: false, reason: '点使用后读数未变' };
    }
    log(`配乐已选: ${target} ✓（扩展信息区读数确认）`);
    return { ok: true, applied: true, reason: '', appliedName: target };
  } finally {
    // ⚠️ 无论成功失败都要关抽屉 —— 开着会挡住后面的合集/声明/发布按钮
    await closeMusicPanel(page);
  }
}

export { readApplied, findSong, scrollSongIntoView, closeMusicPanel, scanFavorites };

/**
 * 撤销已应用的配乐（2026-12-21 合成轮 D27 实测发现的能力）：
 *   应用配乐后扩展信息区那行右侧出现**垃圾桶图标**（文案变「修改音乐」）→ 点它即撤销。
 * 撤销后扩展信息区应回到「选择音乐」（body 里不再出现「修改音乐」）。
 *
 * ⚠ 图标可能 hover 才显示 → 先 hover 配乐行再找；找不到图标一律返回 ok:false 告警，
 *   绝不误点别的元素（配乐是锦上添花，撤销失败不阻断主流程）。
 * @returns {{ok:boolean, applied:boolean, reason?:string}}
 */
export async function clearMusic(page, { step = 'douyin', budgetMs = 12000 } = {}) {
  const deadline = Date.now() + budgetMs;
  const before = await readApplied(page);
  if (!before.applied) {
    return { ok: true, applied: false, reason: '本来就没有已应用的配乐' };
  }

  const findTrash = () =>
    page
      .evaluate(() => {
        // ① 定位「修改音乐」所在的最短文本行（与 readApplied 同款判据）
        let row = null;
        for (const el of document.querySelectorAll('div, span')) {
          const t = el.innerText || '';
          if (!t.includes('修改音乐')) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 200 || r.height > 200) continue;
          if (!row || t.length < (row.__t || 1e9)) row = Object.assign(el, { __t: t.length });
        }
        if (!row) return null;
        const rr = row.getBoundingClientRect();
        // ② 行内/行侧找垃圾桶：svg 图标或 class 含 delete/close/trash/clear 的小元素
        const scope = [row, row.parentElement].filter(Boolean);
        const cands = [];
        for (const sc of scope) {
          for (const el of sc.querySelectorAll('svg, [class*="icon"], [class*="delete"], [class*="trash"], [class*="clear"], button')) {
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8 || r.width > 60 || r.height > 60) continue;
            if (r.x < rr.x) continue; // 只认行右侧
            const cls = String(el.getAttribute('class') || el.className || '');
            cands.push({ x: r.x + r.width / 2, y: r.y + r.height / 2, cls: cls.slice(0, 60) });
          }
        }
        if (!cands.length) return null;
        // 取离行右缘最近的那个
        cands.sort((a, b) => Math.abs(b.x - (rr.x + rr.width)) - Math.abs(a.x - (rr.x + rr.width)));
        return cands[0];
      })
      .catch(() => null);

  let clicked = false;
  while (Date.now() < deadline && !clicked) {
    // hover 配乐行让垃圾桶展开（图标 hover 才出现的可能性大）
    const st = await readApplied(page);
    if (!st.applied) break;
    const elPos = await page
      .evaluate(() => {
        let row = null;
        for (const el of document.querySelectorAll('div, span')) {
          const t = el.innerText || '';
          if (!t.includes('修改音乐')) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 200 || r.height > 200) continue;
          if (!row) row = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        return row;
      })
      .catch(() => null);
    if (elPos) {
      await page.mouse.move(elPos.x, elPos.y);
      await sleep(500);
    }
    const trash = await findTrash();
    if (trash) {
      const land = await page
        .evaluate(({ px, py }) => {
          const el = document.elementFromPoint(px, py);
          if (!el) return { ok: false, at: '（空）' };
          const cls = String(el.getAttribute('class') || '');
          const ok = /icon|delete|trash|clear|close|svg/i.test(cls) || el.tagName === 'svg' || el.closest('svg');
          return { ok: Boolean(ok), at: (el.tagName + ' ' + cls).slice(0, 40) };
        }, { px: trash.x, py: trash.y })
        .catch(() => ({ ok: false, at: 'probe-fail' }));
      if (land.ok) {
        await page.mouse.click(trash.x, trash.y, { label: '点垃圾桶撤销配乐' });
        clicked = true;
        await humanDelay(1000, 1600, step);
        // 万一弹确认小框 → 只在小 modal 里点「确定」
        await page
          .evaluate(() => {
            const mods = [...document.querySelectorAll('[role="dialog"], .semi-modal, [class*="modal"]')].filter(
              (m) => {
                const r = m.getBoundingClientRect();
                return r.width > 80 && r.width < 600 && r.height > 60 && r.height < 400 && /确定|确认|移除/.test(m.innerText || '');
              }
            );
            const m = mods[mods.length - 1];
            const b = m && [...m.querySelectorAll('button')].find((x) => /^(确定|确认)$/.test((x.textContent || '').trim()) && !x.disabled);
            if (b) b.click();
          })
          .catch(() => {});
        await humanDelay(800, 1400, step);
      }
    }
    if (!clicked) {
      await sleep(800);
      const again = await readApplied(page);
      if (!again.applied) break; // 已经没了（可能上一轮点中）
    }
  }

  const after = await readApplied(page);
  if (!after.applied) {
    rtLog(step, clicked ? '配乐已撤销（垃圾桶）✓' : '配乐读数已清空 ✓');
    return { ok: true, applied: false, reason: clicked ? 'trash_clicked' : 'already_cleared' };
  }
  rtLog(step, '⚠ 配乐撤销失败（垃圾桶图标没找到/没生效）—— 请人工在页面里点行右侧垃圾桶');
  return { ok: false, applied: true, reason: 'trash_icon_not_found_or_ineffective' };
}
