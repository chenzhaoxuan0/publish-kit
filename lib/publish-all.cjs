// lib/publish-all.cjs — 3 通道并行编排器（API / 独占 / 普通浏览器）
//
// 调度模型：
//   1. 长任务优先调度：按实测耗时从大到小先发。
//   2. 3 条并行/串行泳道：
//      - apiLanes       官方 API（公众号），不占浏览器并发额度
//      - browserLanes   普通浏览器平台，受 concurrency 上限控制（同平台多线串行）
//      - exclusiveLanes 独占浏览器平台（如抖音图文并发会掉图），单独串行
//   3. ego 通道直接由 lib/ego-direct.cjs 启动（零 PowerShell 冷启动）+ 步骤超时看门狗；
//      仅在存在浏览器槽位且为 Windows ego 模式时，执行 ego-window-restore.ps1。
//   4. 每次尝试拆分独立结果文件与日志（--result-file / --attempt），
//      严禁重试 sent_unconfirmed / 非幂等步骤 / API 通道；
//      支持 --resume 跳过已触达槽位、可选 quota-guard 配额拦截、
//      公众号长文 API 超限自动降级到 wechat-article-browser.cjs、
//      浏览器槽位失败时自动运行 channel-probe 诊断。

const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const cfg = require('./config.cjs');
const ledger = require('./ledger.cjs');
const manifest = require('./manifest.cjs');
const diagnoser = require('./diagnose.cjs');
const registry = require('./platforms.cjs');
const driver = require('./driver.cjs');
const egoDirect = require('./ego-direct.cjs');
const resultFileLib = require('./result-file.cjs');
const quotaGuard = require('./quota-guard.cjs');
const channelProbe = require('./channel-probe.cjs');

const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_IMAGE_MS = 180000;
const DEFAULT_TIMEOUT_VIDEO_MS = 420000;

/**
 * 各平台的实测耗时（秒）—— 用来做长任务优先调度。
 */
const MEASURED = Object.fromEntries(
  Object.entries(registry.PLATFORMS).flatMap(([k, p]) =>
    Object.entries(p.measured || {}).map(([kind, s]) => [`${k}-${kind}`, s])
  )
);

function scriptFor(platform, kind) {
  return registry.scriptOf(platform, kind);
}

function buildCommand(platform, opts = {}) {
  const commands = buildCommands(platform, opts);
  if (!commands.length) return null;
  const main =
    commands.find((c) => c.label && c.label.startsWith('填')) ||
    commands.find((c) => c.label === '推草稿箱') ||
    commands[commands.length - 1];
  return {
    cmd: process.execPath,
    args: [...(main.script ? [path.join(cfg.ROOT, 'platforms', main.script)] : []), ...main.args],
    commands,
  };
}

function buildCommands(platform, opts = {}) {
  if (!scriptFor(platform, opts.kind || 'image')) return [];
  const slot = {
    platform,
    kind: opts.kind || 'image',
    title: opts.title || '',
    bodyFile: opts.bodyFile || '',
    media: opts.media || '',
    mediaDir: opts.mediaDir || '',
    count: opts.count,
    video: opts.video || '',
    cover: opts.cover || '',
    vertical: opts.vertical || '',
    horizontal: opts.horizontal || '',
    cover16x9: opts.cover16x9 || '',
    author: opts.author || '',
    digest: opts.digest || '',
    sourceUrl: opts.sourceUrl || '',
    tags: opts.tags || '',
    options: opts.options || {},
  };
  return manifest.planCommands(slot);
}

/* ──────────────────────────────────────────────────────────────
   单步执行与结果解析
   ────────────────────────────────────────────────────────────── */

function attemptResultPath(basePath, attempt) {
  if (!basePath) return '';
  return basePath.replace(/(\.attempt\d+)?\.(json|log)$/i, `.attempt${attempt}.$2`);
}

function parseKitResultFromOut(out) {
  const lines = String(out || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^KIT_RESULT:\s*(\{.*\})\s*$/);
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch {
        /* ignore malformed line */
      }
    }
  }
  return null;
}

function isWechatLengthFailure(out) {
  try {
    const lf = require('./longform-channel.cjs');
    if (lf && typeof lf.isLengthFailure === 'function') {
      const r = lf.isLengthFailure(out);
      if (r && r.degrade) return r;
    }
  } catch {
    /* fallback to inline checks */
  }
  const s = String(out || '');
  if (/errcode["'=:\s]*45166/i.test(s)) {
    return { degrade: true, why: '微信返回 errcode 45166（正文长度超限）' };
  }
  if (/超微信\s*draft\/add\s*硬上限/.test(s) || /转存后正文.*字符超/.test(s)) {
    return { degrade: true, why: 'API 通道报正文超过 draft/add 硬上限' };
  }
  return { degrade: false, why: '' };
}

function spawnOne(script, args, onOut, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_IMAGE_MS;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(cfg.ROOT, 'platforms', script), ...args], {
      cwd: cfg.ROOT,
      env: { ...process.env },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let timedOut = false;
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code: timedOut ? 124 : code ?? 1, out, timedOut });
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          egoDirect.killTree(child);
          setTimeout(() => done(124), 2000).unref();
        }, timeoutMs)
      : null;
    if (timer && timer.unref) timer.unref();

    const grab = (d) => {
      const s = d.toString();
      out += s;
      if (onOut) onOut(s);
    };
    if (child.stdout) child.stdout.on('data', grab);
    if (child.stderr) child.stderr.on('data', grab);
    child.on('close', (code) => done(code));
    child.on('error', (e) => {
      out += String(e.message || e);
      done(-1);
    });
  });
}

/**
 * ego 通道的单步执行：经 lib/ego-direct.cjs 直接启动 ego-browser.exe（零 PowerShell 冷启动）。
 */
async function spawnEgo(script, flatArgs, onOut, opts = {}) {
  const scriptArgs = flatArgsToScriptArgs(flatArgs);
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_IMAGE_MS;
  const res = await egoDirect.runEgoScript({
    scriptPath: path.join(cfg.ROOT, 'platforms', script),
    args: scriptArgs,
    timeoutMs,
    logFile: opts.logFile,
    onOut,
  });
  return {
    code: res.code,
    out: res.out,
    timedOut: res.timedOut,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

function flatArgsToScriptArgs(flatArgs) {
  const out = { _: [] };
  const a = (flatArgs || []).map(String);
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith('--')) {
      const key = a[i].slice(2);
      const next = a[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a[i]);
  }
  return out;
}

function sanitizeSpaceKey(s) {
  return String(s || '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function nextSpaceKey(key) {
  const s = String(key || '');
  const m = s.match(/^(.*)-r(\d+)$/);
  return m ? `${m[1]}-r${parseInt(m[2], 10) + 1}` : `${s}-r2`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function resolveResultDir(opts) {
  if (opts.resultDir) return path.resolve(opts.resultDir);
  try {
    return path.join(cfg.logDir(), '.results');
  } catch {
    return path.join(cfg.ROOT, 'logs', '.results');
  }
}

/**
 * 跑一个槽位的命令序列。
 */
async function runSlot(slot, opts = {}) {
  const t0 = Date.now();
  const emit = opts.onEvent || (() => {});
  const commands = slot.commands || [];
  let stdout = '';
  let attempts = 0;
  let spaceId = '';
  let lastResJson = null;

  const egoBrowser = driver.configuredChannel() === 'ego' && slot.via !== 'api';
  let spaceKey = sanitizeSpaceKey(slot.spaceKey || opts.contentKey || slot.title || '') || `run-${t0}`;
  const timeoutMs =
    Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : slot.kind === 'video'
        ? DEFAULT_TIMEOUT_VIDEO_MS
        : DEFAULT_TIMEOUT_IMAGE_MS;

  const resultDir = resolveResultDir(opts);
  const safeSlug = sanitizeSpaceKey(`${slot.platform}-${slot.kind || 'image'}-${slot.variant || ''}`) || slot.platform;
  const baseResultFile = path.join(resultDir, `${safeSlug}-${t0}.json`);

  const spawnArgsOf = (c, i, isLast, attemptNo, attemptFile, useEgo, curSpaceKey) => {
    const a = [...c.args];
    if (attemptFile) a.push('--result-file', attemptFile);
    a.push('--attempt', String(attemptNo));
    if (!useEgo) return a;
    a.push('--space-key', curSpaceKey);
    if (isLast) a.push('--handoff', '1');
    return a;
  };

  const runStep = async (c, i, isLast, attemptNo, useEgo, curSpaceKey) => {
    const attemptFile = attemptResultPath(baseResultFile, attemptNo);
    const args = spawnArgsOf(c, i, isLast, attemptNo, attemptFile, useEgo, curSpaceKey);
    const onOut = (s) => {
      stdout += s;
      emit({ type: 'out', platform: slot.platform, text: s });
    };
    const r = useEgo
      ? await spawnEgo(c.script, args, onOut, { timeoutMs })
      : await spawnOne(c.script, args, onOut, { timeoutMs });
    const fileJson = resultFileLib.readResultFile(attemptFile);
    const outJson = parseKitResultFromOut(r.out);
    const resJson = fileJson || outJson || null;
    if (resJson) lastResJson = resJson;
    if (resJson && resJson.spaceId) spaceId = String(resJson.spaceId);
    const m = stdout.match(/spaceId\s*[:=]\s*(\d+)/);
    if (!spaceId && m) spaceId = m[1];
    return { ...r, resJson };
  };

  const isSentUnconfirmed = (r) =>
    Boolean(r && r.resJson && (r.resJson.status === 'sent_unconfirmed' || r.resJson.sentUnconfirmed));

  const isHardStop = (r) =>
    Boolean(
      (r && r.resJson && r.resJson.hardStop) ||
        /with the user|take ?over|hard stop|空间归用户/i.test((r && r.out) || '')
    );

  for (let i = 0; i < commands.length; i++) {
    const c = commands[i];
    const isLast = i === commands.length - 1;
    attempts++;
    emit({ type: 'step', platform: slot.platform, label: c.label });

    const r = await runStep(c, i, isLast, attempts, egoBrowser, spaceKey);

    if (isSentUnconfirmed(r)) {
      return {
        ok: true,
        sentUnconfirmed: true,
        resJson: r.resJson,
        ms: Date.now() - t0,
        stdout,
        code: r.code,
        failedStep: '',
        diagnosis: null,
        attempts,
        spaceId,
      };
    }

    if (r.code === 0 && !r.timedOut) continue;

    // 公众号长文 API 长度失败 → 自动降级到网页通道 wechat-article-browser.cjs
    if (slot.platform === 'wechat' && slot.kind === 'longform' && slot.via === 'api') {
      const lenCheck = isWechatLengthFailure(r.out);
      if (lenCheck.degrade) {
        const fbScript =
          (registry.PLATFORMS.wechat && registry.PLATFORMS.wechat.script && registry.PLATFORMS.wechat.script.longformBrowser) ||
          'wechat-article-browser.cjs';
        const fbArgs = c.args.filter((x, idx, arr) => !(idx === 0 && x === 'push'));
        if (!fbArgs.includes('--mode')) fbArgs.push('--mode', 'html-paste');
        const fbCmd = { script: fbScript, args: fbArgs, label: '公众号长文降级网页通道', idempotent: true };
        emit({ type: 'degrade', platform: slot.platform, reason: lenCheck.why });
        console.warn(`\n⚠ [wechat] API 长度超限（${lenCheck.why}）→ 自动降级到 ${fbScript}\n`);
        const fbUseEgo = driver.configuredChannel() === 'ego';
        attempts++;
        const rFb = await runStep(fbCmd, i, true, attempts, fbUseEgo, spaceKey);
        if (isSentUnconfirmed(rFb)) {
          return {
            ok: true,
            sentUnconfirmed: true,
            degraded: true,
            resJson: rFb.resJson,
            ms: Date.now() - t0,
            stdout,
            code: rFb.code,
            failedStep: '',
            diagnosis: null,
            attempts,
            spaceId,
          };
        }
        if (rFb.code === 0 && !rFb.timedOut) {
          return {
            ok: true,
            degraded: true,
            resJson: rFb.resJson,
            ms: Date.now() - t0,
            stdout,
            code: 0,
            failedStep: '',
            diagnosis: null,
            attempts,
            spaceId,
          };
        }
        const dFb = diagnoser.diagnose({
          code: rFb.code,
          stdout: rFb.out,
          platform: slot.platform,
          step: fbCmd.label,
        });
        return {
          ok: false,
          degraded: true,
          resJson: rFb.resJson,
          ms: Date.now() - t0,
          stdout,
          code: rFb.code,
          failedStep: fbCmd.label,
          diagnosis: dFb,
          attempts,
          spaceId,
        };
      }
    }

    const d = diagnoser.diagnose({
      code: r.code,
      stdout: r.out,
      platform: slot.platform,
      step: c.label,
    });

    const hardStopHit = isHardStop(r);
    const retryable =
      opts.retry !== false &&
      (d.canRetry || hardStopHit) &&
      c.idempotent !== false &&
      slot.via !== 'api' &&
      !isSentUnconfirmed(r);

    if (retryable) {
      if (hardStopHit) {
        spaceKey = nextSpaceKey(spaceKey);
      }
      emit({ type: 'retry', platform: slot.platform, label: c.label });
      console.warn(
        `\n⚠ [${slot.platform}] 「${c.label}」失败（${hardStopHit ? '空间归用户→换空间名' : d.label}）→ 8~12s 后重试一次\n`
      );
      await sleep(8000 + Math.random() * 4000);
      attempts++;
      const r2 = await runStep(c, i, isLast, attempts, egoBrowser, spaceKey);
      if (isSentUnconfirmed(r2)) {
        return {
          ok: true,
          sentUnconfirmed: true,
          resJson: r2.resJson,
          ms: Date.now() - t0,
          stdout,
          code: r2.code,
          failedStep: '',
          diagnosis: null,
          attempts,
          spaceId,
        };
      }
      if (r2.code === 0 && !r2.timedOut) continue;
      const d2 = diagnoser.diagnose({
        code: r2.code,
        stdout: r2.out,
        platform: slot.platform,
        step: c.label,
      });
      return {
        ok: false,
        resJson: r2.resJson,
        ms: Date.now() - t0,
        stdout,
        code: r2.code,
        failedStep: c.label,
        diagnosis: d2,
        attempts,
        spaceId,
      };
    }

    return {
      ok: false,
      resJson: r.resJson,
      ms: Date.now() - t0,
      stdout,
      code: r.code,
      failedStep: c.label,
      diagnosis: d,
      attempts,
      spaceId,
    };
  }

  return {
    ok: true,
    sentUnconfirmed: false,
    resJson: lastResJson,
    ms: Date.now() - t0,
    stdout,
    code: 0,
    failedStep: '',
    diagnosis: null,
    attempts,
    spaceId,
  };
}

/* ──────────────────────────────────────────────────────────────
   3 泳道划分与编排
   ────────────────────────────────────────────────────────────── */

function slotWeight(s) {
  return s.weight || MEASURED[`${s.platform}-${s.kind}`] || MEASURED[`${s.platform}-video`] || 60;
}

/**
 * 将槽位拆分为 3 条互不重叠的泳道：apiLanes / exclusiveLanes / browserLanes。
 * 同平台的多个槽位归入同一条泳道内串行，避免互相抢页。
 */
function partitionLanes(slots, { useExclusive = true } = {}) {
  const sorted = [...slots].sort((a, b) => slotWeight(b) - slotWeight(a));
  const toLanes = (items) => {
    const map = new Map();
    for (const s of items) {
      if (!map.has(s.platform)) map.set(s.platform, []);
      map.get(s.platform).push(s);
    }
    return [...map.values()];
  };

  const apiItems = sorted.filter((s) => s.via === 'api');
  const exclusiveKeys = new Set(
    useExclusive ? sorted.filter((s) => s.via !== 'api' && s.exclusive).map((s) => s.platform) : []
  );
  const exclusiveItems = sorted.filter((s) => s.via !== 'api' && exclusiveKeys.has(s.platform));
  const browserItems = sorted.filter((s) => s.via !== 'api' && !exclusiveKeys.has(s.platform));

  return {
    apiLanes: toLanes(apiItems),
    exclusiveLanes: toLanes(exclusiveItems),
    browserLanes: toLanes(browserItems),
  };
}

function restoreEgoWindowIfNeeded(hasBrowserWork) {
  if (!hasBrowserWork) return;
  if (process.platform !== 'win32') return;
  if (driver.configuredChannel() !== 'ego') return;
  const ps1 = path.join(cfg.ROOT, 'bin', 'ego-window-restore.ps1');
  if (!fs.existsSync(ps1)) return;
  try {
    spawnSync('pwsh', ['-NoProfile', '-File', ps1], {
      cwd: cfg.ROOT,
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
  } catch {
    /* non-fatal */
  }
}

/**
 * 跑一批槽位（清单模式的主入口）。
 */
async function publishSlots(slots, o = {}) {
  const concurrency = Math.max(
    1,
    Number(o.concurrency) || Number(process.env.KIT_BROWSER_CONCURRENCY) || DEFAULT_CONCURRENCY
  );
  const strict = Boolean(o.strict);
  const emit = o.onEvent || (() => {});
  const results = [];

  if (!slots.length) {
    throw new Error('没有可执行的槽位 —— 检查清单里的 slots，或用 --only 指定平台。');
  }

  // ① 空命令槽位显式判失败（防假成功）
  const preFailed = [];
  let runnableSlots = [];
  for (const s of slots) {
    if (s.commands && s.commands.length) {
      runnableSlots.push(s);
      continue;
    }
    const d = diagnoser.diagnose({
      code: 1,
      stdout: `平台 ${s.platform} 没有 ${s.kind} 形态的脚本`,
      platform: s.platform,
    });
    preFailed.push({
      platform: s.platform,
      label: s.label,
      variant: s.variant,
      kind: s.kind,
      via: s.via,
      ok: false,
      ms: 0,
      code: 1,
      stdout: '',
      failedStep: '（无对应脚本）',
      diagnosis: d,
      attempts: 0,
    });
  }
  results.push(...preFailed);
  if (!runnableSlots.length) {
    throw new Error(
      '所有槽位都没有可执行的命令 —— 检查清单里的平台与形态是否匹配。\n' +
        '  （视频号仅支持视频线；头条仅支持长文线。）'
    );
  }

  // ② 断点续跑 & 槽位级防重隔离（默认跳过已触达槽位；仅 --strict 或全部命中才整体中止；sent_unconfirmed 永不重试）
  let resumeSkipped = [];
  if (o.contentKey && (o.resume || !o.allowRepeat)) {
    const filtered = ledger.filterResumableSlots(cfg, {
      slots: runnableSlots,
      contentKey: o.contentKey,
    });
    if (filtered.skipped.length) {
      if (strict && !o.resume) {
        const firstBlocked = filtered.skipped[0];
        ledger.assertNotRepeated(cfg, {
          contentKey: o.contentKey,
          platform: firstBlocked.slot.platform,
          variant: firstBlocked.slot.variant,
          allowRepeat: false,
        });
      }
      resumeSkipped = filtered.skipped;
      for (const item of resumeSkipped) {
        emit({
          type: 'skipped',
          platform: item.slot.platform,
          reason: `${o.resume ? 'resume' : '防重'}跳过（台账已是 ${item.reason}）`,
        });
      }
      runnableSlots = filtered.resumable;
      if (!runnableSlots.length) {
        if (o.resume) {
          return {
            results,
            order: [],
            concurrency,
            resumeSkipped,
            quotaSkipped: [],
            quota: { ok: true, enabled: false },
            probe: null,
          };
        }
        const firstBlocked = resumeSkipped[0];
        ledger.assertNotRepeated(cfg, {
          contentKey: o.contentKey,
          platform: firstBlocked.slot.platform,
          variant: firstBlocked.slot.variant,
          allowRepeat: false,
        });
      }
    }
  }

  // ③ 防重复兜底校验（主要是 allowRepeat 时仍拦截 sent_unconfirmed）
  if (o.contentKey) {
    for (const s of runnableSlots) {
      if (s.via === 'manual') continue;
      try {
        ledger.assertNotRepeated(cfg, {
          contentKey: o.contentKey,
          platform: s.platform,
          variant: s.variant,
          allowRepeat: Boolean(o.allowRepeat),
        });
      } catch (e) {
        console.error(`\n✗ [防重复闸门] ${s.platform}: ${e.message}\n`);
        emit({ type: 'blocked', platform: s.platform, reason: e.message });
        throw e;
      }
    }
  }

  // ④ 可选单账号日配额检查（按 Asia/Shanghai 实际运行日算；默认仅隔离超限家族的槽位）
  const targetDate = quotaGuard.todayShanghai();
  let quota = quotaGuard.checkDailyQuota(cfg, {
    targetDate,
    plannedSlots: runnableSlots,
    overrideQuota: Boolean(o.overrideQuota),
  });
  let quotaSkipped = [];
  if (!quota.ok) {
    if (strict) {
      const msg = quota.violations.map((v) => v.message).join('\n');
      const err = new Error(msg);
      err.quotaExceeded = true;
      err.quota = quota;
      throw err;
    }
    const quotasMap = quotaGuard.loadQuotas(cfg);
    const violatedKeys = new Set();
    for (const v of quota.violations || []) {
      violatedKeys.add(v.family);
      const q = quotasMap[v.family];
      if (q && Array.isArray(q.keys)) {
        for (const k of q.keys) violatedKeys.add(k);
      }
    }
    const kept = [];
    for (const s of runnableSlots) {
      if (violatedKeys.has(s.platform)) {
        const hit = (quota.violations || []).find(
          (v) => v.family === s.platform || ((quotasMap[v.family] && quotasMap[v.family].keys) || []).includes(s.platform)
        );
        const reason = hit ? hit.message : `配额超限 [${s.platform}]`;
        quotaSkipped.push({ slot: s, reason });
        emit({ type: 'skipped', platform: s.platform, reason });
      } else {
        kept.push(s);
      }
    }
    runnableSlots = kept;
    if (!runnableSlots.length) {
      const msg = quota.violations.map((v) => v.message).join('\n');
      const err = new Error(msg);
      err.quotaExceeded = true;
      err.quota = quota;
      throw err;
    }
  }

  // ⑤ 3 泳道调度
  const { apiLanes, exclusiveLanes, browserLanes } = partitionLanes(runnableSlots, {
    useExclusive: o.useExclusive !== false,
  });
  const order = [
    ...apiLanes.flat(),
    ...exclusiveLanes.flat(),
    ...browserLanes.flat(),
  ].map((s) => s.platform);

  emit({
    type: 'plan',
    order,
    concurrency,
    api: apiLanes.flat().map((s) => s.platform),
    exclusive: exclusiveLanes.flat().map((s) => s.platform),
    browser: browserLanes.flat().map((s) => s.platform),
  });

  // 仅当存在浏览器任务时恢复 ego 窗口
  restoreEgoWindowIfNeeded(browserLanes.length > 0 || exclusiveLanes.length > 0);

  const runOne = async (s) => {
    emit({ type: 'start', platform: s.platform, label: s.label });
    const r = await runSlot(s, {
      onEvent: emit,
      retry: o.retry,
      contentKey: o.contentKey,
      timeoutMs: o.timeoutMs,
      resultDir: o.resultDir,
    });
    const rec = {
      platform: s.platform,
      label: s.label,
      variant: s.variant,
      kind: s.kind,
      via: r.degraded ? 'browser' : s.via,
      ok: r.ok,
      sentUnconfirmed: Boolean(r.sentUnconfirmed),
      degraded: Boolean(r.degraded),
      resJson: r.resJson || null,
      ms: r.ms,
      code: r.code,
      stdout: r.stdout,
      failedStep: r.failedStep,
      diagnosis: r.diagnosis,
      attempts: r.attempts,
      spaceId: r.spaceId || '',
    };

    if (o.contentKey && s.via !== 'manual') {
      try {
        const status = r.sentUnconfirmed
          ? ledger.STATUS.SENT_UNCONFIRMED
          : r.ok
            ? ledger.STATUS.MANUAL_HANDOFF
            : ledger.STATUS.FAILED;
        ledger.setEntry(cfg, {
          contentKey: o.contentKey,
          platform: s.platform,
          variant: s.variant,
          status,
          note: r.sentUnconfirmed
            ? '已触达提交但未确认结果（sent_unconfirmed，绝不自动重试）'
            : r.ok
              ? '并行填单完成，已停在发布按钮前' + (r.spaceId ? ` · spaceId ${r.spaceId}` : '')
              : `退出码 ${r.code}${r.failedStep ? ` · 失败步骤：${r.failedStep}` : ''}${
                  r.diagnosis ? ` · ${r.diagnosis.label}` : ''
                }${r.spaceId ? ` · spaceId ${r.spaceId}` : ''}`,
        });
      } catch (e) {
        console.warn(`⚠ 台账写回失败（${s.platform}）：${e.message}`);
      }
    }
    emit({ type: 'done', platform: s.platform, ok: r.ok, ms: r.ms });
    return rec;
  };

  const runLanes = async (lanes, cap) => {
    if (!lanes.length) return;
    let idx = 0;
    async function worker() {
      while (idx < lanes.length) {
        const lane = lanes[idx++];
        for (const s of lane) {
          results.push(await runOne(s));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(cap, lanes.length) }, () => worker()));
  };

  // API 泳道与普通浏览器泳道并发，独占泳道单独串行
  await Promise.all([
    runLanes(apiLanes, Math.max(1, apiLanes.length)),
    runLanes(browserLanes, concurrency),
  ]);
  await runLanes(exclusiveLanes, 1);

  if (quota.enabled) {
    const touched = results.filter((r) => r.ok);
    if (touched.length) quotaGuard.recordQuotaUsage(cfg, { slots: touched, targetDate });
  }

  // 浏览器槽位失败时自动做一次实时通道探针（仅诊断，不影响 API 槽位）
  let probeSummary = null;
  const browserFailed = results.filter((r) => !r.ok && r.via !== 'api' && !r.sentUnconfirmed);
  if (browserFailed.length > 0 && !o.skipProbe) {
    try {
      probeSummary =
        typeof o._probeRunner === 'function'
          ? await o._probeRunner()
          : await channelProbe.probe({ channel: driver.configuredChannel() });
    } catch (e) {
      probeSummary = { ok: false, verdict: 'FAIL', line: `CHANNEL_PROBE: FAIL(${e.message})` };
    }
  }

  results.sort((a, b) => a.platform.localeCompare(b.platform));
  return {
    results,
    order,
    concurrency,
    resumeSkipped,
    quotaSkipped,
    quota,
    probe: probeSummary,
  };
}

/* ──────────────────────────────────────────────────────────────
   旧接口（保持向后兼容）
   ────────────────────────────────────────────────────────────── */

async function publishAll(o = {}) {
  const platforms = (o.platforms || []).filter((p) => cfg.enabled(p));
  if (!platforms.length) {
    throw new Error(
      '没有可执行的平台。请在 config.yaml 里把要用的平台 enabled: true，或用 --platforms 指定。'
    );
  }
  const kind = o.kind === 'video' ? 'video' : o.kind === 'longform' ? 'longform' : 'image';
  const slots = platforms.map((p) => {
    const commands = buildCommands(p, { ...(o.material || {}), kind });
    return {
      platform: p,
      label: manifest.PLATFORM_LABELS[p] || p,
      kind,
      variant: kind,
      via: p === 'wechat' ? 'api' : 'browser',
      commands,
    };
  });
  return publishSlots(slots, o);
}

/** 把结果渲染成一张表 */
function formatResults(result) {
  const rows = result.results.map((r) => ({
    平台: r.label || r.platform,
    结果: r.sentUnconfirmed ? '?' : r.ok ? '✓' : '✗',
    耗时: `${(r.ms / 1000).toFixed(1)}s`,
    退出码: r.code,
  }));
  const total = result.results.reduce((s, r) => s + r.ms, 0);
  const wall = Math.max(...result.results.map((r) => r.ms), 0);
  const diag = result.results
    .filter((r) => !r.ok && r.diagnosis)
    .map(
      (r) =>
        `\n  ✗ ${r.label || r.platform}（失败步骤：${r.failedStep || '—'}）\n` +
        diagnoser
          .formatDiagnosis(r.diagnosis)
          .split('\n')
          .map((l) => '  ' + l)
          .join('\n')
    )
    .join('');
  const probeBlock =
    result.probe && result.probe.line
      ? `\n  通道探针：${result.probe.line}\n`
      : '';
  return (
    `\n===== 并行填单汇总（并发上限 ${result.concurrency}）=====\n` +
    rows.map((r) => `  ${r.平台.padEnd(12)} ${r.结果}  ${r.耗时.padStart(8)}  (exit ${r.退出码})`).join('\n') +
    `\n  串行合计 ${(total / 1000).toFixed(1)}s` +
    `  ·  实际墙钟 ≈ ${(wall / 1000).toFixed(1)}s（并发 ${result.concurrency}）\n` +
    diag +
    probeBlock +
    `\n  ⚠ 各平台都停在「发布」按钮前，**发布由你本人点击**。\n`
  );
}

module.exports = {
  publishAll,
  publishSlots,
  runSlot,
  partitionLanes,
  formatResults,
  MEASURED,
  buildCommand,
  buildCommands,
  spawnEgo,
  flatArgsToScriptArgs,
  sanitizeSpaceKey,
};
