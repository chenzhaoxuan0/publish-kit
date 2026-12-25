// lib/douyin-album.mjs — 抖音「合集」的真值读数与可靠选择
//
// ── 为什么单独一个文件（2026-10-27 新增）────────────────────────────────
//   原来的合集校验是 `document.body.innerText.includes(album)` —— **全页文本包含即算过**。
//   这个判据是**假阳性**的：合集下拉开着的时候，选项列表里就含这个合集名 → 点没点上都判「已选 ✓」。
//
//   2026-10-27 实测事故（新闻线抖音图文）：
//     · 脚本日志打「合集已选: 每日新闻 ✓」
//     · 收尾读数却报「合规项未落：合集」
//     · 用户在表单上看到的是**「审美积累」**（另一条发布线的合集）
//   → 「已选 ✓」是假的，真值从来没被读过；串栏目就这样静默发了出去。
//
// ── 地面真相（2026-10-27 ego lite 真机探针实测）──────────────────────────
//   ① 「合集」标签本身也是一个半选控件：
//        div.semi-select.select-mix-type-*.semi-select-single  → 文本「合集」
//      **它自己也含一个 .semi-select-selection-text（文本就是「合集」）** ——
//      所以按「行内第一个半选控件」取值会取到标签自己，务必排除文本恰为「合集」的那个。
//   ② 值控件在同一行里、标签右侧：
//        .semi-select-selection-text → 文本「不选择合集」（未选）/「每日新闻」（已选）
//      ⚠️ 未选时的「不选择合集」**没有** placeholder class，别拿 class 当判据。
//   ③ 行容器 = 标签向上 1~2 层：`.sel-area-*` → 文本「合集 不选择合集」。
//      位置/热点词是**别的行**，锚在「合集」行上就不会串。
//   ④ 下拉选项行：div.semi-select-option[role=option]
//        └ div.option-left-*（**封面图 + 标题**的容器，textContent 恰为合集名）
//            └ span.option-title-*（真正的标题）
//        └ 右侧还有「共 N 个作品」
//      ⚠️ 脚本原来匹配到的是 `.option-left-*`（封面+标题容器），不是标题 ——
//        坐标点在**图**上，命中哪个选项全看运气。
//   ⑤ 选项行文本 = 「每日新闻共69个作品」（名 + 计数连在一起），不是纯名。
//
// ── 本库的判据 ─────────────────────────────────────────────────────────
//   · 真值只从**控件当前值**读（readAlbumValue），不读全页文本。
//   · 点击前用 `document.elementFromPoint` 校验**命中的是不是同一个选项行**
//     —— 这一条直接堵死「点了每日新闻却选中了审美积累」。
//   · 选完立刻读真值；不符 → 重开下拉重试；仍不符 → **抛错**并报出**实际值**。
//
// ── 2026-12-23 R8 实测补充（第 ④ 条地面真相）─────────────────────────────
//   ④ 抖音创作者中心改版后（R8 四个抖音槽全部复现「找不到合集控件」，而截图里行就在页面上），
//     行形状变成：**「添加合集」小字标签 + 两个连排下拉**（[合集 ▽] 类型选择 + [请选择合集 ▽] 值选择），
//     未选占位文案从「不选择合集」变成「请选择合集」。
//     老判据（文本恰为「合集」的 semi-select 当标签）在这版页面上定位不到 → 不是「值错」，是**找不到行**。
//   → 定位改成三条规则依次兜底：① 老标签规则；② 「添加合集」行规则；③ 值占位文本（请选择合集/不选择合集）规则。
//     正确性不靠定位兜底保证：真正的防线始终是**点完回读控件真值**（见 selectAlbum 第 ⑥ 步）。
//     另外定位失败不再一次定生死：重试 3 次（页面可能在重新渲染），失败话术改诚实（不再断言「页面改版」）。
//
// ── 2026-12-23 R9 实测再补充（D-14a：三规则兜底也全部落空）───────────────
//   R9 case 14 两流「连续 3 次没定位到合集控件」，而现场截图里行清晰可见
//   （视频流 [合集 ▽][请选择合集 ▽]；图文流 [合集 ▽][不选择合集 ▽]）。
//   → R8 三规则的**公共依赖是 Semi Design 类名**（.semi-select / .semi-select-selection-text /
//     .semi-select-option-list / .option-title-*）。行在页面上而三条规则全不命中，
//     说明这些类名在当前页面上已经不在（组件库升级/类名加 hash 后缀）。
//   → 本版把定位**改成不依赖组件库类名**：按「文本 + 几何」找行找控件：
//       R1 老标签规则（semi 类名还在时最便宜，保留）；
//       R2 「添加合集」行规则：行内、标签右侧、同一水平带、文本 ≠ 合集/添加合集 的**叶子文本**；
//       R3 占位文本规则：可见叶子恰为「请选择合集 / 不选择合集」。
//     点谁就先在页内给谁打 `data-op-album-target`（值控件）/ `data-op-album-option`（选项）标记，
//     点击校验按**属性**认元素（clickVerified want.attr）—— 类名漂移不再影响点击校验。
//     选项定位同理不依赖 .semi-select-option-list：直接找「文本恰为目标名（或 名+共N个作品）」
//     的叶子、排除值控件子树。**正确性防线不变：点完回读控件真值，不符就重试/抛错**。
//     定位彻底失败时顺手导出**现场证据**（行 HTML 片段 / 合集相关叶子文本）进错误信息，
//     下一轮实跑的日志自带可判读的 DOM 证据，不再只有一句「没定位到」。
import { log, warn, humanDelay } from './runtime.mjs';
import { clickVerified } from './click.mjs';

/**
 * 把控件回读值归一化成**纯合集名**。
 *
 * ⚠️ 为什么要归一化（2026-10-28 实测事故）：
 *   抖音的合集控件在**选中之后**，selection-text 里渲染的是**整行选项文本**：
 *     「每日新闻共69个作品」（名字 + 作品计数连在一起），不是纯名「每日新闻」。
 *   → 之前用 `value === want` 严格比较 → 明明已经选上了，却判成「2 轮都没选上」，
 *     整条抖音视频槽位判失败、表单被丢弃重来（2026-10-28 抖音视频槽位实测）。
 *
 * 归一化只剥掉**尾部计数后缀**，不做任何模糊匹配 ——
 *   「每日新闻共69个作品」 → 「每日新闻」  ✓ 命中期望
 *   「审美积累共12个作品」 → 「审美积累」  ✗ 仍 ≠「每日新闻」→ 照旧抛错
 *   「不选择合集」        → 原样           ✗ 仍 ≠「每日新闻」→ 照旧抛错
 * → **严格性不降**：串栏目（点到别的发布线的合集）照样会被拦。
 *
 * @param {string} raw 控件回读原文
 * @returns {string} 归一化后的合集名（剥不掉后缀时返回 trim 后的原文）
 */
export function normalizeAlbumValue(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return '';
  // 尾部计数：「共69个作品」「共 69 个作品」
  const stripped = t.replace(/\s*共\s*\d+\s*个作品\s*$/, '').trim();
  return stripped || t;
}

/**
 * 合集**值控件**的统一探测（readAlbumValue / measureAlbum 共用同一份页内脚本）。
 * 定位**不依赖组件库类名**（R9 D-14a：semi 类名在当前页面已经不可靠），三条规则依次兜底：
 *   规则① 老地面真相：文本恰为「合集」的 semi-select 是标签 → 沿祖先找行内「非合集」的 selection-text；
 *   规则② 「添加合集」行：行内、标签右侧、同一水平带、文本 ≠ 合集/添加合集 的可见叶子；
 *          （每层祖先都先试 .semi-select-selection-text，再退到纯文本+几何判据）
 *   规则③ 兜底：可见叶子文本恰为「请选择合集 / 不选择合集」（值占位）。
 * 命中后在页内给该元素打 data-op-album-target 标记 —— 后续点击校验按属性认它（类名无关）。
 * doScroll=true 时只滚进视口（返回 scrolled）；false 时量坐标（返回 rect / inViewport / raw）。
 */
const ALBUM_PROBE = (doScroll) => {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const clearMarks = () => {
    document.querySelectorAll('[data-op-album-target], [data-op-album-option]').forEach((el) => {
      el.removeAttribute('data-op-album-target');
      el.removeAttribute('data-op-album-option');
    });
  };
  // 行内找值控件：从 startEl 向上 maxUp 层；先认 semi selection-text，再退到「文本+几何」叶子
  const rowValue = (startEl, maxUp) => {
    let row = startEl;
    for (let i = 0; i < maxUp && row.parentElement; i++) {
      row = row.parentElement;
      const semi = [...row.querySelectorAll('.semi-select-selection-text')].filter(
        (el) => vis(el) && norm(el.textContent) !== '合集'
      );
      if (semi.length) return semi[0];
      const rowR = row.getBoundingClientRect();
      const labelR = startEl.getBoundingClientRect();
      const cands = [...row.querySelectorAll('div,span')].filter((el) => {
        if (!vis(el) || el.children.length !== 0) return false;
        const t = norm(el.textContent);
        if (!t || t === '合集' || t === '添加合集') return false;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return false;
        // 与标签同一水平带（垂直方向有重叠）且在标签右侧
        if (r.left < labelR.right - 8) return false;
        if (Math.min(r.bottom, labelR.bottom) - Math.max(r.top, labelR.top) <= 0) return false;
        // 面积不超过行的六成（排除把整行包起来的容器叶子）
        if (rowR.width > 0 && r.width * r.height > rowR.width * rowR.height * 0.6) return false;
        return true;
      });
      if (cands.length) {
        cands.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
        return cands[0];
      }
    }
    return null;
  };
  clearMarks();
  let valueEl = null;
  // 规则① 老标签（semi 类名还在时走这条，最便宜）
  const label = [...document.querySelectorAll('div.semi-select, span.semi-select')].find(
    (el) => vis(el) && norm(el.textContent) === '合集'
  );
  if (label) valueEl = rowValue(label, 5);
  // 规则② 「添加合集」行（类名无关）
  if (!valueEl) {
    const add = [...document.querySelectorAll('div,span')].find(
      (el) => vis(el) && el.children.length === 0 && norm(el.textContent) === '添加合集'
    );
    if (add) valueEl = rowValue(add, 6);
  }
  // 规则③ 占位文本（类名无关）
  if (!valueEl) {
    valueEl =
      [...document.querySelectorAll('div,span')].find(
        (el) => vis(el) && el.children.length === 0 && ['请选择合集', '不选择合集'].includes(norm(el.textContent))
      ) || null;
  }
  if (!valueEl) {
    return { ok: false, why: '合集值控件没定位到（semi 合集标签 / 添加合集行 / 请选择合集占位都没命中）' };
  }
  valueEl.setAttribute('data-op-album-target', '1');
  if (doScroll) {
    try { valueEl.scrollIntoView({ block: 'center' }); } catch (_) {}
    return { ok: true, scrolled: true };
  }
  const r = valueEl.getBoundingClientRect();
  return {
    ok: true,
    raw: norm(valueEl.textContent),
    x: r.x,
    y: r.y,
    width: r.width,
    height: r.height,
    inViewport: r.y >= 0 && r.y <= window.innerHeight && r.x >= 0 && r.x <= window.innerWidth,
    rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
  };
};

/**
 * 读「合集」控件的**当前值**（未选=「不选择合集」/「请选择合集」，已选=合集名）。
 *
 * ⚠️ 选中后控件里渲染的是**整行选项文本**（含「共N个作品」计数）→ 这里做归一化，
 *    `value` 是纯合集名，`raw` 是原文（报错时用原文，信息更全）。
 * @returns {Promise<{ok:boolean, value?:string, raw?:string, why?:string}>}
 */
export async function readAlbumValue(page) {
  const r = await page.evaluate(ALBUM_PROBE, false).catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
  if (!r.ok) return r;
  return { ok: true, raw: r.raw, value: normalizeAlbumValue(r.raw) };
}

/**
 * 现场证据导出（定位彻底失败时用）：把「页面上到底有没有合集相关结构」采样出来，
 * 随错误信息进日志 —— 下一轮实跑不用再靠截图猜 DOM（R9 D-14a 教训）。
 */
const ALBUM_DIAG = () => {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const body = document.body ? norm(document.body.innerText) : '';
  const leaves = [...document.querySelectorAll('div,span')]
    .filter((el) => vis(el) && el.children.length === 0)
    .map((el) => norm(el.textContent))
    .filter((t) => t && t.length <= 24 && /合集/.test(t));
  let rowHtml = '';
  const add = [...document.querySelectorAll('div,span')].find(
    (el) => vis(el) && el.children.length === 0 && norm(el.textContent) === '添加合集'
  );
  if (add) {
    let row = add;
    for (let i = 0; i < 3 && row.parentElement; i++) row = row.parentElement;
    rowHtml = String(row.outerHTML || '').replace(/\s+/g, ' ').slice(0, 700);
  } else {
    rowHtml = '(页面上没有文本恰为「添加合集」的可见叶子)';
  }
  return {
    bodyHas: {
      addAlbum: body.includes('添加合集'),
      placeholder: body.includes('请选择合集') || body.includes('不选择合集'),
    },
    semiSelectCount: document.querySelectorAll('.semi-select').length,
    albumLeafTexts: [...new Set(leaves)].slice(0, 10),
    rowHtml,
  };
};

/**
 * 在**打开的下拉**里定位目标合集的选项（类名无关版）：
 *   · 找「可见叶子文本恰为目标名」或「文本 = 目标名 + 共N个作品」的叶子；
 *   · 排除值控件子树（值控件已选中时显示的就是同名文本）；
 *   · 命中后打 data-op-album-option 标记并量坐标。
 * 旧版（.semi-select-option-list + .option-title-*）类名一漂移就失明 —— R9 D-14a 同根因。
 */
const ALBUM_OPTION_PROBE = (want) => {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const targets = [...document.querySelectorAll('[data-op-album-target]')];
  const inValueSubtree = (el) => targets.some((v) => v.contains(el));
  const rows = [];
  for (const el of document.querySelectorAll('div,span,li')) {
    if (!vis(el) || el.children.length !== 0) continue;
    const t = norm(el.textContent);
    if (!t) continue;
    const isExact = t === want;
    const isNameWithCount = t !== want && t.indexOf(want) === 0 && t.length <= want.length + 16 && /共\s*\d+\s*个作品/.test(t);
    if (!isExact && !isNameWithCount) continue;
    if (inValueSubtree(el)) continue;
    rows.push({ el, exact: isExact, t });
  }
  if (!rows.length) return { ok: false, why: `页面上没有「${want}」的可见选项叶子（下拉没开 / 账号无此合集 / 选项结构不认识）` };
  // 精确标题叶子优先；同文本去重（同名只取第一个）
  rows.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0));
  const seen = new Set();
  let hit = null;
  for (const r of rows) {
    const key = norm(r.t);
    if (seen.has(key)) continue;
    seen.add(key);
    hit = r;
    break;
  }
  if (!hit) return { ok: false, why: `「${want}」选项候选全被去重/排除` };
  const el = hit.el;
  el.setAttribute('data-op-album-option', '1');
  el.scrollIntoView({ block: 'center' });
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  return {
    ok: true,
    text: norm(el.textContent).slice(0, 30),
    rect: [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)],
    inViewport: r.y >= 0 && r.y <= vh && r.x >= 0 && r.x <= vw,
  };
};

/**
 * 读下拉里目标选项的坐标（供 clickVerified 的 locate 每次点击前重跑 —— 坐标是快照，
 * 点击是稍后；ego 在点击前自己重新解析。老版 findAlbumOption 保留导出兼容外部调用）。
 * 先读一遍值控件真值：一是给 selectAlbum 的「已经选上就别点开」判断用，
 * 二是**把值控件标上 data-op-album-target** —— 选项探测靠这个标记排除「值控件里显示的同名文本」。
 */
export async function findAlbumOption(page, name) {
  const want = String(name || '').trim();
  if (!want) return { ok: false, why: '合集名为空' };
  await readAlbumValue(page).catch(() => null);
  return page
    .evaluate(ALBUM_OPTION_PROBE, want)
    .catch((e) => ({ ok: false, why: String((e && e.message) || e) }));
}

/**
 * **点击**目标合集 —— 在**点击发生的这一刻**重新解析目标元素（clickVerified 内部先量后点）。
 *
 * ⚠️ 为什么不用裸坐标（2026-10-29 实测）：
 *   量坐标与真正点下去之间隔着一次 CDP 往返；抖音合集下拉打开时有滚动动画，
 *   坐标到货时已经过期 → 点中**隔壁那行**（想点「审美积累」→ 实际点中「不选择合集」）。
 *   → 这里用 clickVerified：量（ALBUM_OPTION_PROBE 重跑）→ 属性校验（data-op-album-option）→ 点；
 *     校验不过退到 `text="名字"` 精确选择器点击。回读真值仍然是最终判据。
 *
 * @param {Object} page
 * @param {string} name 目标合集名（纯名，不含「共N个作品」后缀）
 * @returns {Promise<{ok:boolean, why?:string, via?:string}>}
 */
export async function clickAlbumOption(page, name) {
  const want = String(name || '').trim();
  if (!want) return { ok: false, why: '合集名为空' };
  // ⚠️ 兜底选择器也**必须带合集名**（精确 text=）——
  //   像 `.option-title-Aslunm` 这种「按类名」的兜底会匹配到**别的合集**的标题；
  //   `:has-text` 是子串匹配、同名前缀合集（「审美积累」/「审美积累2」）会静默挑第一个，
  //   都可能把内容送进**另一条发布线**的栏目 → 宁可不选也不选错。
  const measureOption = async (doScroll) => {
    const r = await page.evaluate(ALBUM_OPTION_PROBE, want);
    if (!r || !r.ok) return null;
    if (doScroll) return { scrolled: true };
    return { x: r.rect[0], y: r.rect[1], width: r.rect[2], height: r.rect[3], inViewport: r.inViewport };
  };
  const res = await clickVerified(page, {
    scroll: () => measureOption(true),
    locate: () => measureOption(false),
    want: { attr: { 'data-op-album-option': '1' } },
    label: `选择合集「${want}」`,
    fallback: { selector: `text="${want}"` },
    log: () => {},
  });
  if (res.ok) return { ok: true, via: res.how || 'mouse' };
  return { ok: false, why: `选项点击失败：${res.why || 'unknown'}` };
}

/**
 * 选合集 + **读真值确认**。不符 → 重试 → 仍不符 → 抛错（并报出实际值 + 现场证据）。
 *
 * @param {Object} page
 * @param {string} name       期望的合集名
 * @param {Object} opts
 * @param {string} opts.step  日志前缀
 * @param {string[]} opts.foreignAlbums  **其它发布线**的合集名（用于跨线点名）
 * @param {number} opts.rounds  重试轮数
 */
export async function selectAlbum(page, name, { step = 'douyin', foreignAlbums = [], rounds = 2 } = {}) {
  const want = String(name || '').trim();
  if (!want) {
    warn(step, '未配置合集名 —— 本次不选择合集（留空 ≠ 猜值）');
    return { ok: false, skipped: true, value: '' };
  }
  const foreign = new Set((foreignAlbums || []).map((x) => String(x || '').trim()).filter(Boolean));

  const measureAlbum = (doScroll) =>
    page.evaluate(ALBUM_PROBE, doScroll).then((r) => {
      if (!r || !r.ok) return null;
      if (doScroll) return { scrolled: true };
      return {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        inViewport: r.inViewport,
        rect: r.rect,
      };
    });

  const scrollAlbum = async () => {
    // ⚠⚠ D-14a 真根因（R9 复盘 46ad3aa 发现）：这里必须 **return** measureAlbum 的结果。
    //   46ad3aa 版本漏了 return → scrollAlbum 恒 resolve undefined → 定位循环 3 次全部判「失败」
    //   → 无论探针有没有找到控件，都会抛「连续 3 次没定位到合集控件」。
    //   这正是 R8/R9 现场截图里行明明可见、驱动却始终报「定位不到」的原因（定位三规则根本没被读到结果）。
    return await measureAlbum(true);
  };
  const dumpDiag = async () => {
    const d = await page.evaluate(ALBUM_DIAG).catch(() => null);
    if (!d) return '(现场证据导出失败)';
    return (
      `现场证据：添加合集文本=${d.bodyHas.addAlbum} 占位文本=${d.bodyHas.placeholder} ` +
      `semi-select 数=${d.semiSelectCount} 合集相关叶子=[${(d.albumLeafTexts || []).join(' / ') || '无'}] ` +
      `行HTML≈${(d.rowHtml || '').slice(0, 240)}`
    );
  };

  for (let round = 1; round <= rounds; round++) {
    // ① 已经是目标值 → 不用点
    const before = await readAlbumValue(page);
    if (before.ok && before.value === want) {
      log(step, `合集已是「${want}」（控件真值读数一致）✓`);
      return { ok: true, value: want, already: true };
    }
    // ② 表单上带着**别的发布线**的合集 → 大声报出来，然后**改过来**
    //    （残留是常态：同一个抖音号，平台把上次发布用的合集留在控件里）
    if (before.ok && foreign.has(before.value)) {
      warn(
        step,
        `表单上带着**另一条发布线**的合集「${before.value}」→ 本次改成「${want}」` +
          `（同账号的发布线串味就是从这儿进来的）`
      );
    }

    // ③ 定位值控件（滚进视口 → 等布局稳定 → 重新量）
    //    定位失败不再一次定生死（R8/R9 实测：一次查询失败时行可能在重新渲染）
    let locateWhy = '';
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (await scrollAlbum().catch(() => null)) { locateWhy = ''; break; }
      locateWhy = `第 ${attempt}/3 次没定位到合集控件`;
      if (attempt < 3) {
        warn(step, `${locateWhy}，等页面稳定后重试`);
        await humanDelay(800, 1600, step);
      }
    }
    if (locateWhy) {
      const diag = await dumpDiag();
      throw new Error(
        `[合集] 连续 3 次没定位到合集控件（可能页面改版，也可能页面没渲染完）—— ` +
          `请人工在页面里把合集选成「${want}」。${diag}`
      );
    }

    // ④ 下拉开没开：类名无关的判据 = 目标选项叶子可不可见（可见 = 开着，别再点控件把它点收起）
    let opt = await findAlbumOption(page, want);
    if (!opt.ok) {
      const opened = await clickVerified(page, {
        scroll: scrollAlbum,
        locate: () => measureAlbum(false),
        want: { attr: { 'data-op-album-target': '1' } },
        label: '打开合集下拉',
        log: (_tag, msg) => log(step, msg),
      });
      if (!opened.ok) {
        // 没点成 = 没有点出去（控件不在了 / 滚进视口后仍够不着 / 坐标上是别的东西），原因原样带出
        warn(step, `合集控件没点开（${opened.why}）→ 跳过本轮`);
        await page.keyboard.press('Escape');
        continue;
      }
      await humanDelay(1200, 2000, step);
      opt = await findAlbumOption(page, want);
    }
    if (!opt.ok) {
      warn(
        step,
        `合集「${want}」选项未找到：${opt.why}` +
          `｜现场证据：${await dumpDiag()}`
      );
      await page.keyboard.press('Escape');
      continue;
    }
    if (!opt.inViewport) {
      warn(step, `合集「${want}」的标题不在视口内（y=${opt.rect[1]}）→ 滚动后重试`);
      await page.keyboard.press('Escape');
      continue;
    }

    // ⑤ **选择器点击**：clickVerified 在点击前重新跑 ALBUM_OPTION_PROBE（坐标永远最新），
    //    并按 data-op-album-option 属性确认命中；真选不中报错，宁可不选也不选错。
    const clickRes = await clickAlbumOption(page, want);
    if (!clickRes.ok) {
      warn(step, `合集「${want}」点击失败：${clickRes.why} → 重开下拉重试`);
      await page.keyboard.press('Escape');
      await humanDelay(600, 1200, step);
      continue;
    }
    await humanDelay(1500, 2200, step);

    // ⑥ 读真值确认（不是 body.innerText.includes）
    const after = await readAlbumValue(page);
    if (after.ok && after.value === want) {
      log(step, `合集已选: ${want} ✓（控件真值回读一致）`);
      return { ok: true, value: want };
    }
    // 比较用归一化后的纯名，报错用原文（原文带「共N个作品」，信息更全）
    const got = after.ok ? after.value : '(读不到)';
    const gotRaw = after.ok ? (after.raw || after.value) : '(读不到)';
    warn(
      step,
      `合集没生效：期望「${want}」，控件真值是「${gotRaw}」` +
        (foreign.has(got) ? ` —— ⚠ 这是**另一条发布线**的合集，别在这里发` : '') +
        `（第 ${round}/${rounds} 轮）`
    );
    await page.keyboard.press('Escape');
  }

  const final = await readAlbumValue(page);
  const got = final.ok ? final.value : '(读不到)';
  const gotRaw = final.ok ? (final.raw || final.value) : '(读不到)';
  throw new Error(
    `[合集] ${rounds} 轮都没选上：期望「${want}」，控件真值是「${gotRaw}」` +
      (foreign.has(got) ? ` —— ⚠ 这是**另一条发布线**的合集（发布前必须改掉）` : '')
  );
}

/**
 * 收尾护栏：读合集真值并与期望比对。
 * · 读得到且**不等于**期望 → **抛错**（内容会进错栏目，不能只提醒）
 * · 读不到控件（多半是页面改版，不是「值错了」）→ 告警 + 返回 unreadable
 * 漏合集 = 内容进了别的栏目，性质比漏配乐严重 —— 不能只提醒。
 */
export async function assertAlbum(page, want, { step = 'douyin', foreignAlbums = [] } = {}) {
  const name = String(want || '').trim();
  if (!name) return { ok: true, skipped: true };
  const r = await readAlbumValue(page);
  if (!r.ok) {
    warn(step, `合集收尾**读不到控件**（${r.why}）—— 无法确认是否落在「${name}」，请人工核对`);
    return { ok: false, unreadable: true, why: r.why };
  }
  const foreign = new Set((foreignAlbums || []).map((x) => String(x || '').trim()).filter(Boolean));
  if (r.value === name) return { ok: true, value: name };
  const why = foreign.has(r.value)
    ? `⚠ 表单上是**另一条发布线**的合集「${r.value}」`
    : `表单上是「${r.value || '（空）'}」`;
  throw new Error(
    `[合集] 收尾复核不通过：期望「${name}」，${why} —— ` +
      `发布前必须改对（这条内容会进错栏目）。`
  );
}
