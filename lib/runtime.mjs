// lib/runtime.mjs — ego lite 运行时底座
//
// 所有平台填单脚本共用的基础设施：参数读取、任务空间管理、随机节奏、
// 条件等待、截图归档、遗留页清理、交割护栏。
//
// ⚠️ 本文件需通过 ego-browser nodejs 或 Chrome worker 运行（依赖全局注入的
//    taskSpace / takeOverTaskSpace / claimTaskSpace 等 helper）。
//    用普通 `node` 跑会报 taskSpace is not defined。
//
// ⚠️ 运行时的 cwd 是 ego lite 的安装目录，不是工作区。
//    本文件里的一切路径都必须是绝对路径（用 import.meta.url 推导）。

import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import * as cfg from './config.mjs';
import { appendResult, RESULT_FILE } from './result-file.mjs';
import { writeSlotResult, loadDriverJob } from './driver-contract.mjs';
import { assess, bumpSideEffect, classifyFailure } from './slot-report.mjs';

export const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKSPACE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── 参数 ────────────────────────────────────────────────────────────────
// ego 运行时不继承环境变量，也不透传 argv（实测 process.env / process.argv
// 都拿不到调用方参数）。唯一的传参通道是 bin/ego-run.ps1 生成的
// wrapper：它先把 globalThis.__OP_ARGS__ 设好，再 import 真正的脚本。

export function readArgs() {
  const a = globalThis.__OP_ARGS__;
  if (!a || typeof a !== 'object') {
    throw new Error(
      '[args] 拿不到参数。必须通过 bin/ego-run.ps1 运行：\n' +
        '  pwsh -File bin/ego-run.ps1 -Script <绝对路径.mjs> -ScriptArgs @{ ... }'
    );
  }
  return a;
}

/** 必填参数校验：缺了就抛错并给出补法（不要用默认值糊过去） */
export function requireArg(args, name, hint = '') {
  const v = args[name];
  if (v === undefined || v === null || v === '') {
    throw new Error(`[args] 缺少必填参数 --${name}${hint ? '（' + hint + '）' : ''}`);
  }
  return v;
}

// ── 日志 ────────────────────────────────────────────────────────────────

const t0 = Date.now();

// ── 结果文件：stdout 不可靠时的唯一可靠通道 ────────────────────────────
//
// ⚠️ **2026-10-27 实测的真坑（假成功的根因）**：
//   撞上「空间归用户（ego 硬停止）」时，ego 会**掐断脚本 stdout 的转发** ——
//   脚本里 console.log 打的每一行都丢了，但**进程退出码仍是 0**。
//   → 编排层只认退出码 → 判「成功」→ 台账记 filled →
//     **用户点发布时才发现表单是空的**（这才是「台账说填好了、表单却缺东西」的真相）。
//
//   截图机制（shot() → 写文件）证明**文件写入通道是好的**，只有 stdout 会被掐断。
//   所以：平台脚本的每一条日志都**额外落盘**到 args.resultFile，
//   编排层以文件为准（stdout 只作兜底）。
//
//   落盘路径由上层传入（publish-all.mjs）：<投递单目录>/.ego-out/<槽位>.log
//   —— 在 .gitignore 的 `deliveries/_*/` 范围内，不会入库。

/**
 * 写结构化结果（编排层直接读字段，不用正则抢日志）。
 *
 * ── 为什么不能靠 stdout ─────────────────────────────────────
 *   2026-10-27 实测：撞「空间归用户」时 ego 会**拷断脚本 stdout 的转发**，
 *   但**退出码仍是 0** → 编排层只看退出码就会判「成功」→ 台账记 filled
 *   → **假成功**（用户点发布时才发现表单是空的）。
 *   截图机制（shot() → 写文件）证明**文件写入通道是好的**，只有 stdout 会被拷断。
 *   另外：**ego 沙箱里 console 是 frozen**（Object.isFrozen(console) === true）
 *   → 拷持 console.log 会直接抛错、进而让**整个脚本崩掉**。
 *   所以只能在 runtime 里显式落盘，不能靠拷持。
 *
 * 文件路径：<resultFile 去掉 .log> → <...>.json
 */
export function result(fields = {}) {
  if (!RESULT_FILE) return;
  try {
    lastResult = { ...lastResult, ...fields };
    const payload = JSON.stringify({ at: new Date().toISOString(), ...fields }, null, 2);
    const jsonPath = RESULT_FILE.replace(/\.log$/, '.json');
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, payload, 'utf8');
    // ⚠️ 2026-10-30：RESULT_FILE 现在是「当次尝试」专属路径
    //   （<slot>.attempt2.log → <slot>.attempt2.json）。
    //   编排层的判定读的是**标准路径** <slot>.json → 这里再写一份到标准路径。
    //   （attempt1 的原件保留成 <slot>.attempt1.json，首轮失败现场留档）
    const stdJson = jsonPath.replace(/\.attempt\d+\.json$/, '.json');
    if (stdJson !== jsonPath) {
      fs.writeFileSync(stdJson, payload, 'utf8');
    }
  } catch {
    /* 落盘失败**不影响**主流程 */
  }
}

// ── 槽位收尾：副作用等级 + 统一结果文件 ──────────────────────────────────
//
// 编排层落账要回答两个问题：这次到底动没动平台（副作用）？页面最终是什么样（核验清单）？
// 以前只能靠日志正则猜（hasEvidence），猜错就把人锁在 ledger release 外面。
// 现在由驱动显式上报：
//   markSideEffect(level)  产生副作用的那一刻就报，并且**立刻落盘** —— 驱动之后崩了、被超时杀了，
//                          编排层也知道已经到了哪一步（none/draft 可以直接重跑）。
//   finishSlot({...})      收尾时一次写全：身份 + 状态 + 核验清单 + 副作用等级 + 失败信息。
//   runDriver(main)        驱动统一入口：崩了也写出 status:'error' 的结果，不让槽位变成无记录的黑洞。

let sideEffectLevel = 'none';
let lastResult = null;
let lastOpenedSpace = { spaceId: '', spaceName: '' };

/** 记录当前进程最近一次打开的任务空间（用于异常/崩溃收尾保留 spaceId，R17B-D6）。 */
export function recordOpenedSpace(spaceId, spaceName = '') {
  const sid = spaceId === undefined || spaceId === null ? '' : String(spaceId).trim();
  const sname = spaceName === undefined || spaceName === null ? '' : String(spaceName).trim();
  if (sid || sname) {
    lastOpenedSpace = {
      spaceId: sid || lastOpenedSpace.spaceId,
      spaceName: sname || lastOpenedSpace.spaceName,
    };
  } else {
    lastOpenedSpace = { spaceId: '', spaceName: '' };
  }
  return { ...lastOpenedSpace };
}

export function getOpenedSpace() {
  return { ...lastOpenedSpace };
}

/**
 * 上报副作用等级，只升不降：
 *   none            还没往平台写任何东西
 *   draft           表单已填 / 平台存了草稿 / 素材已进编辑器（刷新即丢，或留在草稿箱）
 *   material        公众号永久素材已上传（占素材库配额）
 *   publish_clicked 已经点过发布（之后任何异常都是 sent_unconfirmed，不重试）
 */
export function markSideEffect(level) {
  sideEffectLevel = bumpSideEffect(sideEffectLevel, level);
  // 立刻落盘到当次尝试的结果文件（合并写，不建标准路径副本）。
  if (RESULT_FILE) {
    try {
      const jsonPath = RESULT_FILE.replace(/\.log$/, '.json');
      let cur = {};
      try {
        if (fs.existsSync(jsonPath)) cur = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      } catch {
        cur = {};
      }
      fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
      fs.writeFileSync(
        jsonPath,
        JSON.stringify({ ...cur, sideEffect: sideEffectLevel, sideEffectAt: new Date().toISOString() }, null, 2),
        'utf8'
      );
    } catch {
      /* 落盘失败不影响主流程 */
    }
  }
  return sideEffectLevel;
}

export function currentSideEffect() {
  return sideEffectLevel;
}

/**
 * 槽位收尾：一次写全结果（结果文件 + 回执同一份内容）。详见 driver-contract.writeSlotResult。
 * @param {object} fields  status / report / fieldsReport / risks / failure / endpoint / spaceId / spaceName / job / extra
 */
export function finishSlot(fields = {}) {
  // result() 中途写过的内容（spaceId / noteExtra / scheduleAt …）带进最终结果；status 以本次传的为准。
  const base = lastResult || {};
  const extra = { ...base, ...(fields.extra || {}) };
  delete extra.status;
  delete extra.at;
  try {
    const resolvedSpaceId = [fields.spaceId, base.spaceId, lastOpenedSpace.spaceId].find(
      (v) => v !== undefined && v !== null && String(v).trim() !== ''
    );
    const resolvedSpaceName = [fields.spaceName, base.spaceName, lastOpenedSpace.spaceName].find(
      (v) => v !== undefined && v !== null && String(v).trim() !== ''
    );
    return writeSlotResult({
      resultFile: RESULT_FILE,
      receiptFile: fields.job?.receipt_file || fields.receiptFile || '',
      job: fields.job || null,
      status: fields.status,
      ok: fields.ok,
      spaceId: resolvedSpaceId ?? '',
      spaceName: resolvedSpaceName ?? '',
      report: fields.report ?? null,
      fieldsReport: fields.fieldsReport ?? null,
      requiredFields: fields.requiredFields,
      risks: fields.risks ?? [],
      sideEffect: fields.sideEffect ?? sideEffectLevel,
      failure: fields.failure ?? null,
      endpoint: fields.endpoint || '',
      transport: fields.transport,
      isApi: fields.isApi,
      browser: fields.browser,
      extra,
    });
  } catch (e) {
    fail('finish', `结果文件落盘失败：${e.message}`);
    return null;
  }
}

/**
 * 给每个驱动收尾用的小工厂：逐字段回读 → 核验清单 → finishSlot，三步只做一次。
 *
 *   const finish = createSlotFinisher({
 *     job, fieldsReport, risks: args.risks || [],
 *     expectedFields: ['title', 'body_file', 'images'],
 *     record: () => { fieldsReport.applied('title', ...); ... },   // 第一次用到时才调
 *     spaceId, spaceName,
 *   });
 *   ...
 *   await commitPublish(page, { ..., report: finish.report(), finish: finish.fromCommit, markSideEffect });
 *   // 不自动发布的分支：
 *   finish('ready');
 *
 * record / finalize / assess 的结果会缓存：commitPublish 写一次、驱动再写一次，清单是同一份。
 */
export function createSlotFinisher({
  job = null,
  fieldsReport = null,
  expectedFields = [],
  risks = [],
  requiredFields,
  record = null,
  spaceId = '',
  spaceName = '',
  endpoint = '',
} = {}) {
  let cached = null;
  const build = () => {
    if (cached) return cached;
    if (!cached && typeof record === 'function') record();
    const fr = fieldsReport ? fieldsReport.finalize(expectedFields) : null;
    cached = {
      fieldsReport: fr,
      report: assess({
        fieldsReport: fr,
        requiredFields: requiredFields ?? job?.required_fields,
        risks,
        warnings: [...driverWarnings],
      }),
    };
    return cached;
  };
  const finish = (status, extra = {}, ok) => {
    const c = build();
    return finishSlot({
      job,
      status,
      ok,
      endpoint,
      fieldsReport: c.fieldsReport,
      report: c.report,
      spaceId,
      spaceName,
      extra,
    });
  };
  /** 给 commitPublish 的 finish 回调：点没点、为什么没点，由它带回来 */
  finish.fromCommit = (f) => finish(f.status, f.extra || {}, f.ok);
  finish.report = () => build().report;
  return finish;
}

/**
 * 驱动统一入口。main 抛错 → 写 status:'error' 的结果（带失败归类和当时的副作用等级）→ exitCode 1。
 * 用法（驱动文件末尾）：  runDriver(async () => { ... }, { step: STEP });
 */
export async function runDriver(main, { step = 'main' } = {}) {
  try {
    return await main();
  } catch (e) {
    if (globalThis.__OP_CHROME__) e = new Error(globalThis.__OP_CHROME__.redact(e.message));
    fail(step, e.message);
    if (e.stack && process.env.EGO_DEBUG) console.error(e.stack);
    let job = null;
    try {
      job = loadDriverJob();
    } catch {
      job = null;
    }
    finishSlot({ job, status: 'error', ok: false, failure: { message: e.message, class: classifyFailure(e.message) } });
    process.exitCode = 1;
    return { ok: false, status: 'error', error: e.message };
  } finally {
    // Most drivers start runDriver at import time without awaiting its promise.
    globalThis.__OP_CHROME__?.done();
  }
}

export function log(step, msg) {
  if (globalThis.__OP_CHROME__) msg = globalThis.__OP_CHROME__.redact(msg);
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
  const line = `[${s}s] [${step}] ${msg}`;
  appendResult(line);
  console.log(line);
}

// 驱动自己打的 ⚠ 告警：随核验清单一起落盘（report.warnings）。
// 台账备注不再堆这些长文本，但清单里一条不丢。
const driverWarnings = [];

export function warn(step, msg) {
  if (globalThis.__OP_CHROME__) msg = globalThis.__OP_CHROME__.redact(msg);
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
  const line = `[${s}s] [${step}] ⚠ ${msg}`;
  appendResult(line);
  console.log(line);
  try {
    driverWarnings.push(String(msg));
  } catch {
    /* ignore */
  }
}

export function fail(step, msg) {
  if (globalThis.__OP_CHROME__) msg = globalThis.__OP_CHROME__.redact(msg);
  const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(6);
  const line = `[${s}s] [${step}] ✗ ${msg}`;
  appendResult(line);
  console.log(line);
}

// ── 任务空间 ────────────────────────────────────────────────────────────
// 规则（ego-browser skill 硬约定）：
//   一个用户目标 = 一个 TaskSpace，全程复用；不要为了绕开卡住的页面而
//   新建空间（空间名唯一，taskSpace(name) 会恢复自己的同名空间）。

/**
 * **空间名按投递单隔离**：`op-<平台>-<投递单id>`（一期一个空间）。
 *
 * ⚠️ 2026-10-22 实测 + 推理：填单结束会 `handOff()` 把浏览器交还给用户，
 *    而 ego lite 规定 **handOff 之后 agent 不能自行接管**（会抛「hard stop」）。
 *    所以如果空间名固定（`op-weibo`），**第二天的定时任务就会撞墙** ——
 *    昨天的空间还在用户手里，今天再 `taskSpace('op-weibo')` 就拿不回控制权。
 *    → 一期一个空间，每天开新的，天然避开接管冲突。
 *
 * ⚠️ 为什么新空间仍然是登录态：登录 cookie 是 **profile 级**的，
 *    不是 TaskSpace 级的（2026-10-22 实测：新建空间后微博/抖音/知乎仍判为已登录）。
 *    所以「一号一环境」的纪律没被破坏 —— 账号、登录态、网络出口都还是同一个。
 */
export function spaceNameFor(prefix, platform, contentKey) {
  const key = String(contentKey || '').trim();
  return key ? `${prefix}-${platform}-${key}` : `${prefix}-${platform}`;
}

export async function openSpace(name, { takeOver = false, spaceId = null } = {}) {
  // 传了 spaceId 就走接管路径。
  // ⚠️ ego lite 的规则：handOff 之后 agent 不能自行接管（会抛「hard stop」）。
  //    所以「接管哪个空间」必须由上层显式决定（通常是台账里记着的那个），
  //    而不是脚本自己猜。批量跑之前由 publish-all 从台账取 spaceId 传进来。
  if (spaceId) {
    const t = await takeOverTaskSpace(Number(spaceId));
    recordOpenedSpace(t?.spaceId ?? spaceId, t?.name || name);
    log('space', `接管空间 spaceId=${spaceId} (${t.name || name})`);
    return t;
  }
  if (takeOver) {
    const t = await takeOverTaskSpace(name);
    recordOpenedSpace(t?.spaceId ?? '', t?.name || name);
    log('space', `接管空间 ${name} (spaceId=${t.spaceId})`);
    return t;
  }
  const t = await taskSpace(name);
  recordOpenedSpace(t?.spaceId ?? '', t?.name || name);
  log('space', `空间 ${name} (spaceId=${t.spaceId}, ownership=${t.ownership})`);
  return t;
}

// ── 探活与空间自愈 ──────────────────────────────────────────────────────
//
// 2026-10-24 实测事故（知乎那一轮）：台账里记的空间 2 里，**p1 是死页** ——
//   page.close() / reload() / goto() / evaluate() 全部超时；
//   而**同空间的 p2–p5 完全正常**。脚本把死页当正常页用 → 整轮卡死，
//   人工排查（关页/重载/导航/求值逐个试）花了 **30 分钟**。
//
// 两个必须记住的边界：
//   ① `claimTaskSpace()` 按 ego 官方文档**需要用户批准**（同 profile 级清库一个待遇），
//      所以**绝不自动调用**它。空间救不活就**换新空间名**（新空间是 agent 自己的，不抢用户的）。
//   ② `takeOverTaskSpace()` 被拒 = 「这个空间现在归用户」→ 那是**有意义的信号**
//      （用户在那个窗口里等着点发布），必须原样抛出去，不能自作主张绕开。
//
// 所以自愈只有两条路：**同空间换页** → **换新空间名**。

/** 页面还活着吗：一次极轻的 evaluate，超时即判死（不抛，判据用） */
export async function isPageAlive(page, timeoutMs = 6000) {
  let timer = null;
  try {
    const probe = Promise.resolve(page.evaluate(() => 1)).catch(() => null);
    const guard = new Promise((res) => {
      timer = setTimeout(() => res(null), timeoutMs);
    });
    const v = await Promise.race([probe, guard]);
    return v === 1;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 这个空间里还有没有活着的页（最多探前 max 个） */
export async function hasAlivePage(task, { max = 3, step = 'space' } = {}) {
  let pages = [];
  try {
    pages = await task.pages();
  } catch (e) {
    warn(step, `读空间页面列表失败：${e.message}`);
    return false;
  }
  for (const p of pages.slice(0, max)) {
    if (await isPageAlive(p)) return true;
  }
  return false;
}

/** 空间名的重试变体：op-xxx → op-xxx-r2 → op-xxx-r3 */
export function spaceNameVariants(name, attempts = 3) {
  const base = String(name).replace(/-r\d+$/, '');
  const out = [];
  for (let n = 2; n <= attempts; n++) out.push(`${base}-r${n}`);
  return out;
}

/**
 * 开空间 + 自愈。
 *
 * · 传了 spaceId → 接管它。**接管被拒就原样抛**（那是「空间归用户了」的信号，
 *   publish-all 会把它归类成「等用户说继续」，不是失败）。
 * · 接管的/按名开的空间里**全是死页** → 自动换新空间名（-r2 … -r{attempts}）重开。
 *   换空间而不是 claim：claim 要用户批准，换空间不用，而且新空间是干净的。
 *
 * attempts 默认 8（2026-12-23 从 3 加深）：R9 case 11 第 4 次重跑时 base/-r2/-r3 已全部
 * 被「人工复核保留」的历史空间占用（agentDelegatedToUser，listTabs 暂停 → 探活恒 false），
 * 池走满 → 整槽 failed。留档空间不关（红线），后续重跑只会更多 → 池必须够深。
 */
export async function openSpaceAuto(name, { spaceId = null, attempts = 8 } = {}) {
  if (globalThis.__OP_CHROME__) return openSpace(name, { spaceId });
  if (spaceId) {
    const t = await takeOverTaskSpace(Number(spaceId));
    recordOpenedSpace(t?.spaceId ?? spaceId, t?.name || name);
    log('space', `接管空间 spaceId=${spaceId} (${t.name || name})`);
    if (await hasAlivePage(t)) return t;
    warn('space', `接管的空间 spaceId=${spaceId} 里没有活着的页（死页）→ 换新空间`);
  }
  const cands = [name, ...spaceNameVariants(name, attempts)];
  for (const cand of cands) {
    let t = null;
    try {
      t = await taskSpace(cand);
    } catch (e) {
      warn('space', `空间 ${cand} 打不开（${e.message}）→ 换下一个`);
      continue;
    }
    if (await hasAlivePage(t)) {
      recordOpenedSpace(t?.spaceId ?? '', t?.name || cand);
      log('space', `空间 ${cand} (spaceId=${t.spaceId}, ownership=${t.ownership})`);
      return t;
    }
    // 全是死页 → **先把死页关掉**再换空间名。
    //   理由（2026-10-24 实测）：死页的渲染器还挂在浏览器里，
    //   实测过同一个空间里 p1 死（evaluate 15s 超时）而 p2–p5 活 ——
    //   死页不关掉，它会一直躺在 ego 里（跨天累积，10-23 的知乎空间攒到 6 个标签页）。
    //   关死页是安全动作：它已经不响应任何命令了，关掉不丢任何在途数据。
    let closed = 0;
    try {
      for (const p of await t.pages()) {
        let closeTimer = null;
        try {
          const closeP = Promise.resolve(p.page.close()).catch(() => {});
          await Promise.race([
            closeP,
            new Promise((_, rej) => {
              closeTimer = setTimeout(() => rej(new Error('page.close timeout')), 2000);
            }),
          ]);
          closed++;
        } catch (_) {
          /* 关不掉或超时就算了 */
        } finally {
          if (closeTimer) clearTimeout(closeTimer);
        }
      }
    } catch (_) {
      /* 读不到页列表就算了 */
    }
    warn('space', `空间 ${cand} 里全是死页 → 换下一个空间名${closed ? `（已关掉 ${closed} 个死页）` : ''}`);
  }
  throw new Error(
    `[space] 空间 ${name} 及其备选（${spaceNameVariants(name, attempts).join('、')}）都不可用。` +
      `到 ego lite 窗口里手工确认这个空间的状态，或换一个投递单再跑。`
  );
}

/**
 * 取（或建）一个**活着**的 Page。
 *
 * ⚠️ 2026-10-24 起加了探活：p1 是死页时**绝不**把它交出去
 *    （旧版直接返回，脚本随后在 goto 上白等 45 秒）。
 *    顺序：目标页 → 同空间里别的活页 → 新建页。
 */
export async function getPage(task, label = 'p1', { probe = true, maxScan = 3 } = {}) {
  const existing = await task.pages();
  const hit = existing.find((p) => p.label === label);
  if (hit) {
    if (!probe || (await isPageAlive(hit))) {
      log('page', `复用已有页 ${label}`);
      return hit;
    }
    warn('page', `页 ${label} 是死页（evaluate 无响应）→ 找同空间里活着的页`);
    for (const p of existing.filter((x) => x !== hit).slice(0, maxScan)) {
      if (await isPageAlive(p)) {
        log('page', `改用同空间里活着的页 ${p.label}（${label} 是死页）`);
        return p;
      }
    }
  }
  const p = await task.newPage();
  if (probe && !(await isPageAlive(p))) {
    throw new Error(
      `[page] 新建的页 ${p.label} 也没有响应 —— 这个空间整体不可用。` +
        `换空间名（-r2）重跑，或到 ego lite 窗口里手工确认。`
    );
  }
  log('page', `新建页 ${p.label}`);
  return p;
}

/**
 * 清理遗留页：平台上「草稿恢复」机制会让旧内容在 reload 后复活混入新填单。
 * 微博视频/图文脚本都踩过这个坑。做法：关掉所有匹配域名的已存在页，开新页。
 */
export async function closeStalePages(task, urlPattern, step = 'stale') {
  const re = new RegExp(urlPattern);
  let n = 0;
  for (const t of await task.tabs()) {
    if (t.url && re.test(t.url)) {
      try {
        await t.page.close();
        n++;
      } catch (_) {
        /* 关不掉就算了，不阻断 */
      }
    }
  }
  if (n) log(step, `清理遗留页 ${n} 个`);
  return n;
}

// ── 交割护栏 ────────────────────────────────────────────────────────────
// 填单脚本的终点是「发布按钮前」。如果页面上已经有文字，说明：
//   (a) 上一轮已经交割过（人还没点发布，那一页不能动），或
//   (b) 上一轮失败 / 空间被回收留下的残留，或平台恢复了遗留草稿。
// 区分 (a) 和 (b) 的唯一权威是**台账**（2026-12-22）：
//   · 台账记着这条已交割（filled 等待人点）→ 硬拦，绝不动那一页；
//   · 台账没记 → 只可能是 (b) → 软模式：告警后放行，驱动随后的导航 / 重填会把它清掉。
// 以前页面上一有字就硬拦：12-22 视频号一个槽位因此被拦住，人得先 ledger release 才能重跑。

/**
 * 交割护栏的裁决（纯判断，不碰页面）。
 * @param {object|null} pending  handoffPending() 的结果：台账里这条已交割的条目
 * @param {string|boolean} dirty  页面上发现的文字（或「有没有」）
 * @returns {{action:'skip'|'clean'|'soft'|'hard', reason:string}}
 */
export function decideHandoffGuard({ pending = null, dirty = '', force = false, label = '页面' } = {}) {
  if (force) return { action: 'skip', reason: '已用 --force 跳过交割护栏' };
  if (!dirty) return { action: 'clean', reason: '' };
  const shown = typeof dirty === 'string' ? dirty.trim().slice(0, 30) : '有内容';
  if (pending) {
    return {
      action: 'hard',
      reason:
        `[交割护栏] ${label}已填写（${JSON.stringify(shown)}），且台账记着这条**已交割**` +
        `（status=${pending.status}${pending.url ? ' ' + pending.url : ''}）—— 拒绝重复填单。` +
        '先在 ego lite 窗口里处理那一页；确认可以弃掉：node 06_tools/op.mjs ledger release。',
    };
  }
  return {
    action: 'soft',
    reason: `${label}有残留文字 ${JSON.stringify(shown)}（台账未记交割 → 判为上次失败的残留，重载即清）`,
  };
}

export async function fillGuard(page, { threshold = 10, force = false, soft = false, pending = null } = {}) {
  if (force) {
    warn('guard', '已用 --force 跳过交割护栏');
    return null;
  }
  const filled = await page
    .evaluate(() =>
      [...document.querySelectorAll('textarea, [contenteditable="true"]')]
        .map((e) => ((e.value || e.textContent || '')).trim())
        .filter((s) => s.length > 0)
        .map((s) => s.slice(0, 30))
    )
    .catch(() => []);
  const dirty = filled.filter((s) => s.length > threshold);
  if (dirty.length) {
    // 台账记着已交割 → 硬拦；没记（或调用方已经自己查过台账）→ 软模式，告警后放行
    const g = decideHandoffGuard({ pending: soft ? null : pending, dirty: dirty.join(' / '), label: '页面' });
    if (g.action === 'hard') throw new Error(g.reason);
    warn('guard', g.reason);
    return dirty;
  }
  return filled;
}

// ── 随机节奏 ────────────────────────────────────────────────────────────
// 平台风控看的是「数据形状」。固定 sleep(1000) 每次都一样 = 机器特征。
// 纪律：所有等待用随机区间；能用条件等待就不用定时等待。

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 随机延迟，单位毫秒 */
export function humanDelay(min = 300, max = 1200, step = 'wait') {
  const ms = Math.floor(min + Math.random() * Math.max(1, max - min));
  log(step, `等待 ${ms}ms（随机区间 ${min}~${max}）`);
  return sleep(ms);
}

/**
 * 条件等待：优先用它，不要用固定延时。
 * fn 返回 truthy 即视为就绪。
 */
export async function waitFor(fn, { timeout = 15000, interval = 400, step = 'wait', hint = '' } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    const remain = Math.max(1000, deadline - Date.now());
    let timer = null;
    try {
      const callP = Promise.resolve().then(() => fn());
      callP.catch(() => {});
      const guardP = new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error(`waitFor 探针单次调用超时 (${remain}ms)`)), remain);
      });
      last = await Promise.race([callP, guardP]);
      if (last) return last;
    } catch (e) {
      last = e.message;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(interval, left));
  }
  throw new Error(
    `[${step}] 条件等待超时（${timeout}ms）。最后一次状态：${JSON.stringify(last)}` +
      (hint ? `\n  排查提示：${hint}` : '')
  );
}

// ── 一次性灌入长文本（比逐字 type 快一个数量级）────────────────────────
// 移植自 ../content/07_tools/publish-kit/lib/wait.cjs 的 fillLongText。
//
// 原理：逐字 keyboard.type 每敲一个字符都是一次 CDP 往返，N 个字符 = N 次往返。
// 实测（content 工作区 ego 通道）：958 字正文，逐块 type 要 12s，
// insertText 约 0.6s —— **省约 11s**。
//
// ⚠️ insertText 不派发按键 → 两件事要注意：
//   ① 知乎那种「每敲一个 # 就弹联想面板」的编辑器，insertText 反而是**必须的**
//      （面板不触发，正文不会被顶替成热榜话题）；抖音则相反（正文照常，话题另打）。
//   ② insertText 不保证触发编辑器的 input 事件 → **必须回读校验**，
//      对不上就**自动退回**逐块输入，绝不把半截正文交割出去。

export async function fillLongText(page, readLength, text, { step = 'fill', chunk = 30, delay = [30, 110] } = {}) {
  const src = String(text || '');
  const want = [...src].length;
  if (!want) return false;

  // ① 先试一次性插入
  try {
    await page.keyboard.insertText(src);
    await sleep(400);
    const got = await readLength();
    if (got >= want * 0.9) {
      log(step, `正文已填 ${got} 字（一次性插入）`);
      return true;
    }
    warn(step, `一次性插入后回读到 ${got} 字（期望 ${want}）→ 退回逐块输入`);
  } catch (e) {
    warn(step, `一次性插入失败（${e.message}）→ 退回逐块输入`);
  }

  // ② 兜底：清空后逐块输入（分块 + 随机间隔，模拟真人节奏）
  try {
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Delete');
  } catch {
    /* 某些编辑器不支持，忽略 */
  }
  const chunks = src.match(/[\s\S]{1,40}/g) || [src];
  for (const c of chunks) {
    await page.keyboard.type(c);
    await humanDelay(delay[0], delay[1], step);
  }
  await sleep(300);
  const got2 = await readLength();
  if (got2 < want * 0.9) {
    throw new Error(`[${step}] 正文填入失败：期望 ≥${want} 字，实际 ${got2} 字`);
  }
  log(step, `正文已填 ${got2} 字（逐块输入）`);
  return false;
}

/**
 * 上传入口点击 → filechooser 的通用重试封装。
 *
 * ⚠️ 移植自 content/publish-kit/lib/wait.cjs 的 pickFileWithRetry。
 *   那边实测（2026-10-22）：**微博 / 抖音图文 / 抖音视频三个平台都踩过** ——
 *   坐标与成功那轮**完全一致**，但 filechooser 就是不弹（15s 超时）→ 整条线中止。
 *   处置：最多重试 3 次，每次**重新取入口坐标**再点
 *   （页面重排后旧坐标会落空）。
 *
 * @param {Object} page
 * @param {Function} locateEntry 每次重新定位上传入口，返回 {x,y} 或 null
 * @param {Object} opts
 * @returns {Promise<Object>} filechooser 对象
 */
export async function pickFileWithRetry(page, locateEntry, { attempts = 3, timeout = 15000, step = 'upload' } = {}) {
  let lastErr = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const entry = await locateEntry();
    if (!entry) {
      lastErr = '找不到上传入口';
      warn(step, `第 ${attempt} 次找不到上传入口，重试`);
      await humanDelay(600, 1400, step);
      continue;
    }
    try {
      const chooserP = page.waitForFileChooser({ timeout }).catch((e) => {
        lastErr = e.message || 'filechooser 超时';
        return null;
      });
      await page.mouse.click(entry.x, entry.y, { label: '打开上传入口' });
      const chooser = await chooserP;
      if (chooser) return chooser;
      warn(step, `第 ${attempt} 次点上传入口没唤起文件选择器，重新定位后重试`);
    } catch (e) {
      lastErr = e.message;
      warn(step, `第 ${attempt} 次点上传入口异常（${lastErr}），重新定位后重试`);
    }
    await humanDelay(600, 1400, step);
  }
  throw new Error(
    `[${step}] 点上传入口 ${attempts} 次都没唤起文件选择器（最后一次：${lastErr}）` +
      '—— 平台可能改版，或入口被遮挡。请人工核对页面后重试。'
  );
}

// ── 截图 ────────────────────────────────────────────────────────────────
// 每步截图留档，便于回溯填单结果。**你要看截图确认填单结果**，
// 不要只看控制台说「已填」就算完。
//
// ⚠️ **截图失败不能判填单失败**（2026-10-24 实测后改）：
//   2026-10-24 首轮三个浏览器平台全挂，微博/抖音挂的就是这一条：
//   `CDP request timed out: Page.captureScreenshot`（EGO_CDP_REQUEST_TIMEOUT，15s），
//   而同一页的 `goto / evaluate / title` **全都正常** —— 坏的只有截图这一条 CDP 命令。
//   后果是三个平台的图都已经传上去了，却因为「截个图」失败而整条填单作废。
//
//   **2026-10-24 复现实验结论（已证伪三类常见猜测，别再走一遍）**：
//     ✗ 不是窗口最小化 —— ego lite 对最小化有**显式快报错**
//       （`Cannot capture a screenshot while the window is minimized.`，0.9s 就返回），
//       与 15s 挂起不是一回事；
//     ✗ 不是窗口被遮挡 / 被隐藏 —— 实测全屏 TopMost 遮挡、SW_HIDE 隐藏，
//       截图都**照常成功**；
//     ✗ 不是并发 —— 4 路并发探针（各自独立 CLI 进程 + 独立空间）全部成功；
//     ✗ 不是 CLI/GUI 版本错配 —— 同一套错配下 12:09 起一切正常，
//       且 10-22/10-23 首轮全并行时截图从没挂过。
//   → 能确定的是：**这是一个「截图通道会卡住」的时变故障**，
//     卡住期间同一浏览器里的其它空间也会一起卡（12:09 清理空间后立刻恢复）。
//     **唯一稳的做法就是：别让截图进入成败判据。**
//
//   **判据全是 DOM 的**（图集张数逐张对源图宽高、正文回读、AI 声明勾选），
//   截图只是**留档**、是次要真相（AGENTS.md §四「snapshot 是语义真相，
//   screenshot 是视觉真相。默认只要一个」）。
//   → 所以截图失败**降级为告警**，不中断填单；最后照样交割、照样 handOff。
//   告警是显式的（warn，不是静默），人仍然可以在 ego lite 窗口里肉眼核对。
//
//   ⚠️ 反过来：**如果页面真的死了**（evaluate 也超时），DOM 判据会先失败并报错 ——
//   那时填单照样不会交割出去。所以「截图失败但 DOM 判据全过」= 环境抖动，安全。

export function shotDir() {
  // 截图目录以 config.publish.screenshot_dir 为准（相对工作区根解析）
  // config.mjs 不依赖本文件，所以这里单向 import 不会成环
  const dir = cfg.screenshotDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function shot(page, name, { timeoutMs = 9000 } = {}) {
  const file = path.join(shotDir(), `${name}.png`);
  // Windows 下用正斜杠；反斜杠在 JS 字符串里是转义字符
  try {
    // ⚠️ ego lite 的 `page.screenshot({path})` **不接受 timeout 选项**
    //    （实测报 `page.screenshot received unknown option: timeout`），
    //    它自己的 CDP 超时是 **15s**（EGO_CDP_REQUEST_TIMEOUT）。
    //    2026-10-24 实测：那 15s 全花在等一张**留档图**上，直接把整轮填单判死。
    //    → 这里自己加一道更短的保护：超时就放弃留档（画面人还可以在 ego lite 窗口里看），
    //      **绝不让截图拖垮填单**。
    //    2026-12-23 R8 实测：6s 上限太紧（7 个槽只落了 1 张，且超时后图常常最终仍会落盘）
    //    → 放宽到 9s；话术也改诚实：超时 ≠ 没落盘，只是「这轮不再等它」。
    const p = await Promise.race([
      page.screenshot({ path: file.replace(/\\/g, '/') }),
      sleep(timeoutMs).then(() => {
        throw new Error(`截图超过 ${timeoutMs}ms 未返回（本轮不再等；图可能稍后仍会落盘，不影响填单）`);
      }),
    ]);
    log('shot', `截图 ${p}`);
    return p;
  } catch (e) {
    // 留档失败 ≠ 填单失败（见上方注释）。告警要显眼，但**不抛**。
    warn('shot', `截图失败（不影响填单，留档可能缺失）：${e.message}`);
    return `(截图失败：${e.message})`;
  }
}

// ── 素材守卫 ────────────────────────────────────────────────────────────
// 上游生成脚本的 bug 曾把「undefined.」一路推进真实发布页，返工要删稿重发。
// 正文出现 undefined/NaN/[object Object] 一律 FATAL。

export function materialGuard(text, { step = 'guard' } = {}) {
  if (/undefined|NaN|\[object Object\]/.test(text)) {
    throw new Error('[物料守卫] 正文含 undefined/NaN/[object Object]，先修文件再发');
  }
  return text;
}

// ── 编辑器填充 ──────────────────────────────────────────────────────────
// 坑位（知乎想法编辑器实测）：编辑器是 Draft.js `contenteditable`，
// 直接设 `innerHTML` 不落 React state。同一类编辑器（小红书、抖音、B站）
// 大概率同构，所以统一走「填 → 验证 → 兜底键盘输入」。
//
// 验证方式：读 DOM 里的实际文本长度。长度对不上就是没填进去，
// 不要只看「调用没报错」就当成功——那正是待过的坑。

export async function fillEditor(page, selector, text, { step = 'fill', minLen = 1 } = {}) {
  await page.click(selector, { label: '聚焦正文编辑器' });
  await humanDelay(200, 600, step);

  // 先试 fill（快）
  try {
    await page.fill(selector, text);
    await humanDelay(300, 900, step);
    const len = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return 0;
      return (el.value ?? el.innerText ?? el.textContent ?? '').trim().length;
    }, selector);
    if (len >= minLen) {
      log(step, `正文已填 ${len} 字（fill）`);
      return len;
    }
    warn(step, `fill 后长度只有 ${len}，改用键盘输入`);
  } catch (e) {
    warn(step, `fill 失败（${e.message}），改用键盘输入`);
  }

  // 兜底：键盘输入
  await page.click(selector, { label: '聚焦正文编辑器' });
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
  // 分段输入，段间给一点随机停顿——真人打字是有节奏的
  const chunks = text.match(/[\s\S]{1,40}/g) || [text];
  for (const c of chunks) {
    await page.keyboard.type(c);
    await humanDelay(40, 160, step);
  }
  await humanDelay(300, 900, step);

  const len = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return 0;
    return (el.value ?? el.innerText ?? el.textContent ?? '').trim().length;
  }, selector);
  if (len < minLen) {
    throw new Error(`[${step}] 正文填入失败：期望 ≥${minLen} 字，实际 ${len} 字`);
  }
  log(step, `正文已填 ${len} 字（键盘）`);
  return len;
}

// ── 纯文本转换 ──────────────────────────────────────────────────────────
// 平台的「贴图 / 想法」类编辑器（公众号 newspic、知乎想法）里，content 是
// **纯文本配文**，不是富文本正文。而上游稿件（aesthetic 的 wechat.md / zhihu.md）
// 是**图文长文**格式 —— 带 `#` / `##` 小标题。直接塞进去，页面会原样显示
// 「## 它是什么」这种符号。
//
// 所以默认做一次轻量转换：去掉 markdown 标题井号，保留文字和段落结构。
// 想要原样透传就传 --raw-content（自己保证内容里没有 markdown 标记）。

export function toPlainContent(md) {
  return String(md)
    .split(/\r?\n/)
    .map((line) => {
      const m = line.match(/^\s*#{1,6}\s+(.*)$/);
      return m ? m[1].trim() : line;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n') // 压掉多余空行
    .trim();
}

// ── 绝对路径 ────────────────────────────────────────────────────────────

/** 把可能相对的路径解析成绝对路径（相对工作区根，不是 cwd） */
export function abs(p) {
  if (!p) return p;
  if (path.isAbsolute(p)) return path.normalize(p);
  return path.resolve(WORKSPACE_DIR, p);
}

/** Windows 下转正斜杠，给 ego 的 path 参数用 */
export function slash(p) {
  return String(p).replace(/\\/g, '/');
}
