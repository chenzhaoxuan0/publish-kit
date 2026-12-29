// lib/douyin-topics.mjs — 抖音话题选择（**单轮 + 精确回删**）
//
// ⚠️ 本文件在 2026-10-22 **整体重写**。上一版是「两轮法」（先探测轮逐词试探、
//    再正式轮点选、最后纯文本接尾），实测**彻底失败**：探测轮 10 个词全部 0 候选，
//    接尾阶段还把正文尾部搅成「#v#LA人I日报人大工智能大大A模型AAILLLM」这种交织碎片。
//    根因不是「联想面板前缀替换」那么简单 —— 见下面的地面真相 ⑥。
//
// ── 地面真相（2026-10-22 ego lite 真机探针实测，探针脚本见 references/platforms/douyin.md）──
//   ① 联想面板 DOM（哈希类名每次改版会变，只认稳定的语义片段）：
//        div.mention-suggest-mount-dom
//          └ div.mention-suggest-F02Ddw
//              └ div.mention-suggest-item-container-TVOZMl
//                  └ div.tag-dVUDkJ.tag-hash-o0tpyE     ← 一行候选
//                      ├ span.tag-hash-view-tag-DojbdU   「#」
//                      ├ span.tag-hash-view-name-DwMEe8  话题名
//                      └ span.tag-hash-view-count-juN_70 浏览量
//   ② **面板永远把当前输入的词回显成一个候选**（浏览量 0）。
//      抖音话题库里没有这个词时，面板照样显示「#ZZZ不存在话题 0」。
//      → 「抖音有没有这个话题」的判据 = **精确名命中 且 浏览量 > 0**。
//        只按精确名判 → 会把 count=0 的假候选当真 → 点下去不落 chip（10-21 期实测：
//        4 个不存在的词落成纯文本，且把后续 chip 一起搅坏）。
//   ③ 点选候选 → chip 落成**不可编辑块**：
//        <span data-rect-container="true">
//          <span data-zero-space="true"></span>
//          <span data-fake-text=" " contenteditable="false">
//            <div data-mention="#" style="display:inline">
//              &nbsp;<span style="background:rgba(1,118,247,.12)">#OpenAI</span>&nbsp;
//            </div></span></span>
//      → **chip 不能逐字符回删**（Backspace 会整块删掉）→ 「回删」只能用于纯文本。
//      → chip 文本前后自带空格，所以**下一个话题不要再多打前导空格**。
//   ④ Escape 能关掉面板；面板关掉后**纯文本可精确回删**（实测 Backspace×N 长度干净还原）。
//   ⑤ 光标定位用 **Control+End**（End 只到当前折行行尾 —— 正文多行时会把话题
//      插进正文中间，这是知乎侧已记录的坑，抖音同源）。
//   ⑥ ⚠️ **禁用 `selectAllChildren` + `collapseToEnd`** 这类「程序化全选再折叠」：
//      抖音这个编辑器（Ace 系：ace-line / data-leaf / data-string）会因此丢掉内部
//      selection 状态 → 联想面板不弹、文本插到错误位置 → 表现为「0 候选 + 字符交织」。
//      上一版两轮法的 pinToEnd() 就是这么写的，是碎片与 0 候选的**共同根因**。
//
// ── 本实现的策略 ─────────────────────────────────────────────────────────
//   ① 逐词处理（**不再分探测轮/正式轮**）：输入 → 看候选 → 有则点选落地 chip、
//      没有则**立刻精确回删**（不留残字、不留开着的面板）。
//   ② 「没有」= 没有 count>0 的候选（精确名 → 大小写不敏感变体，两级判定）。
//      这类词**既不点选也不写进正文** —— 抖音没有的话题写进去也没意义，
//      还会成为后续前缀替换的引子。日志里列出来，由人决定要不要换词。
//   ③ 每个词落地后都**校验**（chip 数 +1、正文长度增量符合预期），
//      任何一步对不上就**中止话题流程并大声告警**，绝不交割乱稿。
//   ④ 平台硬上限：话题 ≤ 5 个（超出的不填，告警说明）。

import fs from 'node:fs';
import { humanDelay, waitFor, sleep, log as rtLog } from './runtime.mjs';

const STEP_DEFAULT = 'topics';

/** 抖音话题平台硬上限（平台规则，不是可调默认值） */
const TOPIC_MAX = 5;

/** An explicit list (including []) wins over hashtags inferred from the body. */
export function resolveVideoTopics(args, job, body) {
  const fromJob = args.tags === undefined && Array.isArray(job?.fields?.tags);
  let tags = fromJob ? job.fields.tags : args.tags;
  if (typeof tags === 'string' && tags.trim()) {
    const raw = tags.trim();
    tags = fs.existsSync(raw) && fs.statSync(raw).isFile()
      ? fs.readFileSync(raw, 'utf8').split(/\r?\n/)
      : raw.split(/[,，\n]+/);
  }
  if (Array.isArray(tags)) {
    return {
      topicTags: tags.map((t) => String(t).trim().replace(/^#/, '')).filter(Boolean),
      source: fromJob ? job.field_sources?.tags || 'job' : 'args',
    };
  }
  const topicTags = (body.match(/#[^\s#]+/g) || []).map((x) => x.slice(1));
  return { topicTags, source: topicTags.length ? 'body' : 'unset' };
}

/** landed records the requested keywords. Only chipTexts contains the editor's actual text. */
export function recordTopicReadback(fieldsReport, source, topicTags, result = {}) {
  if (source === 'unset') return fieldsReport.skippedUnset('tags', 'unset');
  const { chips, notInLib = [], notLanded = [], overLimit = [], garbled } = result;
  const chipTexts = Array.isArray(result.chipTexts) ? result.chipTexts : [];
  const rejected = garbled || notInLib.length || notLanded.length || overLimit.length;
  if (!rejected && topicTags.length && (!chipTexts.length || !Number.isInteger(chips))) {
    return fieldsReport.unverified('tags', source, topicTags, 'missing_readback');
  }
  const match = chips === topicTags.length && chipTexts.length === topicTags.length &&
    topicTags.every((tag, i) => tag.toLowerCase() === chipTexts[i]?.toLowerCase());
  if (!rejected && match) {
    return fieldsReport.applied('tags', source, topicTags, chipTexts, 'chips=' + chips);
  }
  const detail = [
    chipTexts.length ? '已落=[' + chipTexts.join(',') + ']' : 'chips=' + chips,
    notInLib.length ? '库无=[' + notInLib.join(',') + ']' : '',
    notLanded.length ? '未落=[' + notLanded.join(',') + ']' : '',
    overLimit.length ? '超限=[' + overLimit.join(',') + ']' : '',
    garbled ? '检测到疑似碎片' : '',
  ].filter(Boolean).join('；');
  const reason = garbled ? 'topics_garbled' : 'topics_not_fully_applied';
  fieldsReport.failed('tags', source, topicTags, chipTexts, reason + '（' + detail + '）');
}

/** 读编辑器状态：正文长度、已落地 chip 数、尾部文本 */
const readState = (page) =>
  page
    .evaluate(() => {
      const ed = document.querySelector('.ql-editor, [contenteditable="true"]');
      const text = ed ? ed.innerText || ed.textContent || '' : '';
      const mentionNodes = [...document.querySelectorAll('[data-mention]')];
      const chipTexts = mentionNodes
        .map((el) => (el.innerText || el.textContent || '').replace(/\u00a0/g, ' ').trim().replace(/^#/, ''))
        .filter(Boolean);
      return {
        len: text.length,
        // chip = contenteditable=false 的 mention 块
        chips: mentionNodes.length,
        chipTexts,
        tail: text.slice(-300),
      };
    })
    .catch(() => ({ len: 0, chips: 0, chipTexts: [], tail: '' }));

/** 把光标钉到文末（用 Control+End，不用 selectAllChildren —— 见地面真相 ⑥） */
const pinToEnd = async (page) => {
  await page.keyboard.press('Control+End');
  await sleep(120);
};

/** 读联想面板候选（名字 + 浏览量 + 坐标） */
const readCandidates = (page) =>
  page
    .evaluate(() => {
      const out = [];
      const seen = new Set();
      for (const nm of document.querySelectorAll('[class*="tag-hash-view-name"]')) {
        const name = (nm.textContent || '').trim();
        if (!name) continue;
        // 向上找「同时含浏览量」的行容器（不依赖改版会变的哈希类名）
        let row = nm.parentElement;
        let guard = 0;
        while (row && !row.querySelector('[class*="tag-hash-view-count"]') && guard++ < 6) {
          row = row.parentElement;
        }
        if (!row || seen.has(row)) continue;
        const r = row.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        seen.add(row);
        const ct = row.querySelector('[class*="tag-hash-view-count"]');
        out.push({
          name,
          countText: ct ? (ct.textContent || '').trim() : '0',
          x: r.x + r.width / 2,
          y: r.y + r.height / 2,
        });
      }
      return out;
    })
    .catch(() => []);

/** 浏览量文本 → 数值（'37.8亿' → 3.78e9，'7901.7万' → 7.9e7，'0' → 0） */
function parseCount(text) {
  if (!text) return 0;
  const m = String(text).match(/([\d.]+)\s*([万亿]?)/);
  if (!m) return 0;
  const n = parseFloat(m[1]) || 0;
  if (m[2] === '万') return n * 1e4;
  if (m[2] === '亿') return n * 1e8;
  return n;
}

/**
 * 选候选：**只看浏览量 > 0 的**（count=0 是面板的回显假候选，见地面真相 ②）
 * ① 精确名 ② 大小写不敏感变体（取浏览量最高的）
 * 命中不了 → 返回 null（= 抖音话题库里没有这个词）
 */
function pickCandidate(items, kw) {
  const viable = items.filter((x) => parseCount(x.countText) > 0);
  if (!viable.length) return null;
  const exact = viable.find((x) => x.name === kw);
  if (exact) return exact;
  const ci = viable.filter((x) => x.name.toLowerCase() === kw.toLowerCase());
  if (ci.length) {
    return ci.sort((a, b) => parseCount(b.countText) - parseCount(a.countText))[0];
  }
  return null;
}

/**
 * 等联想面板的**远程候选列表**回来。
 *
 * ⚠️ 2026-10-22 实测踩坑（探针 + 跑测对照）：
 *   抖音面板是**两段式**渲染的 ——
 *     ① 立刻渲染一个「回显候选」（就是你刚输入的词，浏览量恒为 0）
 *     ② 远程候选列表稍后才回来（真候选浏览量 > 0）
 *   所以「面板出现了」**不等于**「候选列表到了」。
 *   只等面板出现就立刻读候选 → 每次都只读到那个 count=0 的回显 →
 *   把所有词都误判成「抖音话题库里没有」→ 一个 chip 都落不上（首轮跑测实测：
 *   10 个词全判无、0 chip、正文干净但话题全空）。
 *
 *   → 判据改成：**等到出现任意一个浏览量 > 0 的候选**，才认为列表到了。
 *     若超时仍只有 count=0 的回显 → 判定「抖音话题库里确实没有这个词」。
 */
async function waitCandidates(page, { timeout = 8000, stableRounds = 2 } = {}) {
  const deadline = Date.now() + timeout;
  let last = [];
  let lastKey = '';
  let stable = 0;
  while (Date.now() < deadline) {
    const items = await readCandidates(page);
    const key = items.map((x) => `${x.name}:${x.countText}`).join('|');
    if (key && key === lastKey) stable++;
    else stable = 0;
    lastKey = key;
    last = items;
    // 列表稳定（连续两轮读到相同内容）= 远程候选已到齐且是当前查询词的结果
    if (items.length && stable >= stableRounds) return items;
    await sleep(300);
  }
  return last;
}

/** 关掉联想面板（面板开着时做别的编辑会触发前缀替换） */
async function closePanel(page) {
  await page.keyboard.press('Escape');
  await sleep(250);
}

/**
 * 回删把正文啃坏了 → 尽力修复：钉到文末，连续 Backspace 直到长度回到目标。
 * 返回修复后的状态；**修不了返回 null**（调用方必须中止，不能带着乱稿往下填）。
 */
async function repairTail(page, before, { maxPresses = 60 } = {}) {
  await page.keyboard.press('Control+End');
  await sleep(120);
  for (let i = 0; i < maxPresses; i++) {
    const s = await readState(page);
    if (s.len <= before.len) break;
    await page.keyboard.press('Backspace');
  }
  await humanDelay(200, 400, 'topics');
  const s = await readState(page);
  if (s.chips !== before.chips) return null; // chip 被啃掉 → 修不了
  return s;
}

/**
 * 抖音话题选择。
 * @param {object[]} topicTags 话题词（不带 #）
 * @param {object} opts
 * @param {string} opts.step 日志前缀
 * @param {number} opts.max 最多落地几个话题（平台上限 5）
 * @returns {{linked:number, skipped:string[], notInLib:string[], notLanded:string[], overLimit:string[], garbled:boolean, tail:string, chips:number}}
 */
export async function selectTopics(page, topicTags, { step = STEP_DEFAULT, max = TOPIC_MAX } = {}) {
  // ⚠️ 2026-11-02：原来这里用**裸 console.log** —— ego lite 的 .ego-out 日志是从
  //   runtime 的 result 文件生成的，裸 console.log **不进那个文件** →
  //   话题库每个词的判定过程（面板返回几个候选 / 点选有没有落 chip）
  //   **一条都留不下来**，事后只剩汇总，定位不了根因。
  //   → 改用 runtime 的 log()：既进 result 文件（留痕），也带时间戳。
  const log = (m) => rtLog(step, m);
  // skipped = 没落成的话题，**分两类**（口径不同，混在一起会误导排查）：
  //   notInLib  = 抖音话题库里没有这个词（面板只回显 count=0 的假候选）→ 内容侧换词
  //   notLanded = 库里有、点选后没落成 chip → 发布侧 UI/时序问题
  //   overLimit = 填满了上限才没轮到（第三回事）
  const result = {
    linked: 0, landed: [], skipped: [], notInLib: [], notLanded: [],
    overLimit: [], garbled: false, tail: '', chips: 0, chipTexts: [],
  };
  if (!topicTags || !topicTags.length) return result;

  if (topicTags.length > max) {
    log(`⚠ 话题 ${topicTags.length} 个，超过抖音上限 ${max} 个 —— 只填前 ${max} 个`);
  }

  let state = await readState(page);
  const baseLen = state.len;
  const baseChips = state.chips;

  for (const kw of topicTags) {
    if (result.linked >= max) {
      // ⚠️ 超限跳过与「话题库里没有」是两回事，日志必须分开报，
      //    否则用户会以为后面那些词抖音真的没有（实测踩过：AI/大模型 其实有话题）。
      result.overLimit.push(...topicTags.slice(topicTags.indexOf(kw)));
      break;
    }

    // ① 光标钉到文末（地面真相 ⑤：Control+End，不是 selectAllChildren）
    await pinToEnd(page);
    await humanDelay(120, 260, step);

    // ② 打这个词。**文末已是空格就不再多打前导空格**（chip 自带空格，多打会留空隙）
    const needSpace = !/[ \u00a0]$/.test(state.tail);
    const typed = (needSpace ? ' ' : '') + '#' + kw;

    const before = await readState(page);
    await page.keyboard.type(typed);
    await humanDelay(200, 400, step);

    // ③ 等面板的**远程候选列表**稳定（不是等面板出现 —— 见 waitCandidates 注释）
    const items = await waitCandidates(page);
    const hit = pickCandidate(items, kw);
    log(
      `话题「${kw}」面板返回 ${items.length} 个候选: ` +
        (items.length
          ? items
              .slice(0, 6)
              .map((x) => `${x.name}(${x.countText})`)
              .join(' / ')
          : '无') +
        (hit ? ` → 命中「${hit.name}」` : ' → 无精确匹配')
    );

    if (!hit) {
      // 抖音话题库里没有这个词（面板只回显了一个 count=0 的假候选）
      // → **立刻精确回删**：Escape 关面板（面板开着时删会触发前缀替换），
      //    再按实际输入长度逐字回删，最后校验正文长度还原。
      await closePanel(page);
      for (let i = 0; i < typed.length; i++) await page.keyboard.press('Backspace');
      await humanDelay(200, 400, step);
      let after = await readState(page);
      if (after.len !== before.len || after.chips !== before.chips) {
        // 回删没一次还原 → 尽力修复（钉文末连续退格到目标长度）
        const fixed = await repairTail(page, before);
        if (!fixed) {
          // 修复不了（多半啃到了已落地的 chip）→ 真乱了，**必须中止**
          result.garbled = true;
          log(
            `✗ 回删「${kw}」后正文对不上（长度 ${before.len}→${after.len}，chip ${before.chips}→${after.chips}）` +
              `且修复失败 —— 停止填话题，请人工核对截图后重填`
          );
          result.tail = after.tail;
          result.chips = after.chips;
          result.chipTexts = after.chipTexts || [];
          return result;
        }
        if (fixed.len !== before.len) {
          // 长度还差一点 → 近似还原，**不再中止整段**，只标记这个词失败
          result.garbled = true;
          log(
            `⚠ 回删「${kw}」后正文差一点（长度 ${before.len}→${fixed.len}，chip ${before.chips}→${fixed.chips}）` +
              `—— 近似还原后**继续填后面的词**（不中止整段），发布前请人工核对截图`
          );
        }
        after = fixed;
      }
      result.skipped.push(kw);
      result.notInLib.push(kw);
      log(`话题「${kw}」抖音话题库里没有（浏览量 0）→ 已回删跳过`);
      state = after;
      continue;
    }

    // ④ 点选候选 → chip 落地
    const beforeChips = before.chips;
    await page.mouse.click(hit.x, hit.y, { label: '选择话题' });
    await humanDelay(800, 1400, step);
    await closePanel(page);

    const after = await readState(page);
    if (after.chips !== beforeChips + 1) {
      // 没落成 chip —— 可能点空了，把纯文本留着会污染后续
      log(`⚠ 点选「${hit.name}」没落成 chip（chip ${beforeChips}→${after.chips}）→ 回删重试判定`);
      await page.keyboard.press('Control+End');
      for (let i = 0; i < typed.length + 2; i++) await page.keyboard.press('Backspace');
      await humanDelay(200, 400, step);
      let fixed = await readState(page);
      if (fixed.chips !== beforeChips || fixed.len !== before.len) {
        const repaired = await repairTail(page, before);
        if (repaired) fixed = repaired;
      }
      if (fixed.chips !== beforeChips) {
        result.garbled = true;
        log(`✗ 点选失败后回删把已落地 chip 也啃掉了（chip ${beforeChips}→${fixed.chips}）—— 停止填话题`);
        result.tail = fixed.tail;
        result.chips = fixed.chips;
        result.chipTexts = fixed.chipTexts || [];
        return result;
      }
      result.skipped.push(kw);
      result.notLanded.push(kw);
      if (fixed.len !== before.len) {
        result.garbled = true;
        log(`⚠ 回删「${kw}」后正文差一点（长度 ${before.len}→${fixed.len}）—— 继续填后面的词，不中止整段`);
      }
      state = fixed;
      continue;
    }

    result.linked++;
    result.landed.push(kw);
    log(`话题「${kw}」已点选落地（候选「${hit.name}」${hit.countText}）`);
    await pinToEnd(page);
    state = after;
  }

  // ── 收尾：读回 + 碎片检测 ───────────────────────────────────────────
  state = await readState(page);
  result.tail = state.tail;
  result.chips = state.chips;
  result.chipTexts = state.chipTexts || [];

  // 干净形态只可能是「#词」或「#词#」两种 —— 一个 token 里出现第二个 # 就是碎片
  const badTokens = state.tail
    .split(/\s+/)
    .filter((t) => t.includes('#') && (t.match(/#/g) || []).length > 1);
  if (badTokens.length) {
    result.garbled = true;
    log(
      `⚠ 描述尾部检测到疑似碎片（一个词里出现多个 #）：${badTokens.slice(0, 3).join(' / ')} —— ` +
        `请人工核对截图再发布`
    );
  }

  const chipDelta = state.chips - baseChips;
  if (chipDelta !== result.linked) {
    result.garbled = true;
    log(`⚠ 话题 chip 数与记录不一致（记录 ${result.linked}，DOM ${chipDelta}）—— 请人工核对`);
  }
  if (result.notInLib.length) {
    log(`话题跳过 ${result.notInLib.length} 个（抖音话题库无此话题）: ${result.notInLib.join('/')}`);
  }
  if (result.notLanded.length) {
    log(
      `话题另有 ${result.notLanded.length} 个**库里有点但没落成 chip**（UI/时序问题）: ${result.notLanded.join('/')}`
    );
  }
  if (result.overLimit.length) {
    log(
      `话题另有 ${result.overLimit.length} 个未填（已达抖音上限 ${max} 个，非「话题库没有」）: ` +
        result.overLimit.join('/')
    );
  }
  log(`话题已落地 ${result.linked} 个 chip（正文 ${baseLen} → ${state.len} 字）`);
  return result;
}

export { TOPIC_MAX };
