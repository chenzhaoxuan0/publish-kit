// lib/longform-browser.cjs — 长文线浏览器通道共用骨架（双通道：playwright CDP | ego lite）
//
// 流程：
//   体检 & 防重复检查 → openSession({ platform, kind: 'longform', spaceKey, spaceId })
//   → 防御性清理遗留编辑页 → 打开编辑器 & 登录墙检测 → 填标题 & 回读
//   → 粘正文 & 回读 → onAfterBody（封面/声明/业务字段探测）
//   → 寻找「发布」按钮（只找不点）→ 截图留档 → 可选写 --result-file
//   → ego 模式下且 --handoff 置位时调用 session.handOff()
//
// 红线：
//   · 绝不点击「发布 / 发表 / 下一步 / 预览并发布 / 投稿」。
//   · 绝不自动登录 / 过验证码 / 2FA。
//   · 绝不替用户猜业务字段（专栏 / 分区 / 领域 / 合集）→ 检测到仅告警跳过。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cfg = require('./config.cjs');
const drv = require('./driver.cjs');
const ledger = require('./ledger.cjs');
const registry = require('./platforms.cjs');
const { create: createLogger } = require('./log.cjs');
const { shot } = require('./shot.cjs');
const { waitFor, humanDelay, pickFileWithRetry } = require('./wait.cjs');
const { extractImgSrcs, charLen } = require('./longform.cjs');
const { pasteHtml, findInput, fillTitle } = require('./paste-html.cjs');

const BOOL_FLAGS = new Set([
  'handoff',
  'force',
  'allow-repeat',
  'allowRepeat',
  'allow-md-import',
  'allowMdImport',
  'do-settings',
  'doSettings',
]);

const ALIAS_KEYS = {
  'body-file': 'bodyFile',
  'content-key': 'contentKey',
  'space-key': 'spaceKey',
  'space-id': 'spaceId',
  'media-dir': 'mediaDir',
  'img-dir': 'imgDir',
  'result-file': 'resultFile',
  'source-url': 'sourceUrl',
  'app-id': 'appId',
  'allow-repeat': 'allowRepeat',
  'allow-md-import': 'allowMdImport',
  'do-settings': 'doSettings',
};

function normalizeArgs(raw) {
  const out = { _: Array.isArray(raw._) ? raw._.slice() : [] };
  for (const [k, v] of Object.entries(raw || {})) {
    if (k === '_' || v === undefined || v === null) continue;
    out[k] = v;
    if (ALIAS_KEYS[k] && out[ALIAS_KEYS[k]] === undefined) out[ALIAS_KEYS[k]] = v;
  }
  for (const [kebab, camel] of Object.entries(ALIAS_KEYS)) {
    if (out[camel] !== undefined && out[kebab] === undefined) out[kebab] = out[camel];
  }
  return out;
}

/** 读取参数：ego wrapper 注入（__KIT_ARGS__）优先，其次 CLI argv */
function readArgs() {
  if (globalThis.__KIT_ARGS__ && typeof globalThis.__KIT_ARGS__ === 'object') {
    const a = normalizeArgs(globalThis.__KIT_ARGS__);
    if (a.cmd && !a._.length) a._.push(a.cmd);
    return a;
  }
  const raw = { _: [] };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      raw._.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    if (eq > 2) {
      raw[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (BOOL_FLAGS.has(key) && (next === undefined || next.startsWith('--'))) {
      raw[key] = true;
    } else if (next === undefined || next.startsWith('--')) {
      raw[key] = true;
    } else {
      raw[key] = next;
      i++;
    }
  }
  return normalizeArgs(raw);
}

function requireArg(args, name, desc) {
  const v = args[name];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new Error('[args] 缺少必填参数 --' + name + (desc ? '（' + desc + '）' : ''));
  }
  return String(v).trim();
}

function isTrueFlag(v) {
  return v === true || v === 1 || String(v).trim().toLowerCase() === 'true' || String(v).trim() === '1';
}

function allowRepeatFlag(args) {
  return isTrueFlag(args.allowRepeat) || isTrueFlag(args['allow-repeat']) || process.argv.includes('--allow-repeat');
}

/** 路径绝对化（ego 下按 cfg.ROOT 解析相对路径；普通 node 下按 cwd 解析） */
function abs(p) {
  if (!p) return '';
  const s = String(p).trim();
  if (!s) return '';
  if (path.isAbsolute(s)) return path.normalize(s);
  return globalThis.__KIT_ARGS__ ? path.resolve(cfg.ROOT, s) : path.resolve(s);
}

function slash(p) {
  return String(p || '').replace(/\\/g, '/');
}

/** 物料守卫：拒绝未替换占位符（undefined / NaN / [object Object]） */
function materialGuard(text, o = {}) {
  const m = String(text || '').match(/undefined|NaN|\[object Object\]/);
  if (m) {
    throw new Error(
      '[' + (o.step || 'material') + '] 物料守卫拦截：文本含「' + m[0] + '」，疑似上游生成异常，先修复后再填单'
    );
  }
}

/** ASCII 安全的空间名 */
function safeSpaceName(prefix, platform, contentKey) {
  const key = String(contentKey || 'default').trim();
  const safe = key.replace(/[^\w-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 28) || 'default';
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 6);
  return prefix + '-' + platform + '-' + safe + '-' + hash;
}

/** 正文纯文本长度（兜底口径） */
function htmlTextLen(html) {
  const t = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return charLen(t);
}

/** 让浏览器自己解析一遍 HTML，取 textContent 去空白长度 */
async function browserTextLen(page, html) {
  try {
    const n = await page.evaluate((h) => {
      const d = document.createElement('div');
      d.innerHTML = h;
      return (d.textContent || '').replace(/\s+/g, '').length;
    }, html);
    return Number(n) || 0;
  } catch (_) {
    return 0;
  }
}

/** 在候选选择器里找可见的正文编辑器 */
async function findEditor(page, sels, o = {}) {
  const step = o.step || 'editor';
  return waitFor(
    async () => {
      for (const sel of sels) {
        const st = await page
          .evaluate((s) => {
            const el = document.querySelector(s);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { w: Math.round(r.width), h: Math.round(r.height) };
          }, sel)
          .catch(() => null);
        if (st && st.w > 50 && st.h > 20) return sel;
      }
      return null;
    },
    {
      timeout: o.timeout || 30000,
      interval: 700,
      step,
      hint: '编辑器选择器全部落空（页面可能改版或尚未加载完成）',
    }
  );
}

/** 找一个文案完全匹配且可见可点的元素 → 返回中心坐标 */
async function findClickable(page, texts) {
  return page
    .evaluate((list) => {
      const els = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('div[role=button]'),
        ...document.querySelectorAll('a'),
        ...document.querySelectorAll('span'),
      ];
      for (const t of list) {
        const hit = els.find((e) => {
          const s = (e.textContent || '').trim();
          if (s !== t) return false;
          const r = e.getBoundingClientRect();
          return r.width > 10 && r.height > 5;
        });
        if (hit) {
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
        }
      }
      return null;
    }, texts)
    .catch(() => null);
}

function writeResultFile(filePath, data) {
  if (!filePath) return;
  try {
    const out = abs(filePath);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', 'utf8');
  } catch (e) {
    console.warn('⚠ 写入 --result-file 失败：' + (e && e.message ? e.message : e));
  }
}

/** 防御性清理匹配 stalePattern 的遗留页（先保住当前新页，绝不把浏览器关空） */
async function closeStalePagesSafe(ctx, keepPage, pattern, warnFn) {
  if (!pattern) return;
  const re = new RegExp(pattern);
  let pages = [];
  try {
    pages = await ctx.pages();
  } catch (_) {
    return;
  }
  const keepRaw = (keepPage && keepPage.__raw) || keepPage;
  for (const p of pages) {
    const raw = (p && p.__raw) || p;
    if (raw === keepRaw) continue;
    let url = '';
    try {
      url = await p.url();
    } catch (_) {
      continue;
    }
    if (!re.test(String(url || ''))) continue;
    try {
      if (typeof p.close === 'function') await p.close();
      else if (raw && typeof raw.close === 'function') await raw.close();
    } catch (e) {
      if (warnFn) warnFn('关闭遗留页失败（已忽略）：' + (e && e.message ? e.message : e));
    }
  }
}

/** 防御性授予剪贴板权限（仅 playwright context 支持；ego 通道跳过） */
async function grantClipboardPermissions(session, page, urlStr) {
  try {
    const origin = new URL(urlStr).origin;
    const perms = ['clipboard-read', 'clipboard-write'];
    if (session && session.ctx && typeof session.ctx.grantPermissions === 'function') {
      await session.ctx.grantPermissions(perms, { origin });
      return;
    }
    if (page && typeof page.context === 'function') {
      const pCtx = page.context();
      if (pCtx && typeof pCtx.grantPermissions === 'function') {
        await pCtx.grantPermissions(perms, { origin });
      }
    }
  } catch (_) {
    /* ego 或部分 CDP 环境不支持 grantPermissions，静默跳过 */
  }
}

/**
 * 长文线浏览器通道完整执行骨架。
 */
async function runLongformBrowser(o) {
  const STEP = o.platform;
  registry.assertAutoAllowed(o.platform);

  const args = readArgs();
  const logger = createLogger({ platform: o.platform, kind: 'longform' });
  const logFn = (m) => logger.step(m);
  const warnFn = (m) => logger.warn(m);
  const resultFile = args.resultFile ? String(args.resultFile).trim() : '';

  try {
    const contentKey = String(args.contentKey || '').trim();
    const allowRepeat = allowRepeatFlag(args);

    if (contentKey) {
      ledger.assertNotRepeated(cfg, {
        contentKey,
        platform: args.slot || o.platform,
        variant: args.variant || 'longform',
        allowRepeat,
      });
      logFn('防重复检查通过（content_key=' + contentKey + '）');
    }

    const bodyFile = abs(requireArg(args, 'bodyFile', '长文正文 HTML 文件'));
    if (!fs.existsSync(bodyFile)) throw new Error('正文文件不存在：' + bodyFile);
    const html = fs.readFileSync(bodyFile, 'utf8');
    const title = String(args.title || '').trim();
    if (!title) throw new Error('[args] 缺少必填参数 --title（标题）');

    materialGuard(title + html, { step: STEP });
    const expectImgs = extractImgSrcs(html).length;

    const spaceKey = String(args.spaceKey || contentKey || safeSpaceName('pk', o.platform, title).slice(-16));
    const session = await drv.openSession({
      platform: o.platform,
      kind: 'longform',
      spaceKey,
      spaceId: args.spaceId || undefined,
    });
    const ctx = session.ctx;
    const spaceName = session.spaceName || safeSpaceName(drv.spacePrefix ? drv.spacePrefix() : 'pk', o.platform, spaceKey);
    logFn('会话就绪（driver=' + session.driver + (session.spaceId ? ', spaceId=' + session.spaceId : '') + '）');

    // 防御性清理遗留编辑器页
    const page = await ctx.newPage();
    if (typeof session.closeStalePages === 'function' && o.stalePattern) {
      await session.closeStalePages(o.stalePattern).catch((e) => warnFn('清理遗留页失败：' + e.message));
    } else if (o.stalePattern) {
      await closeStalePagesSafe(ctx, page, o.stalePattern, warnFn);
    }

    if (typeof page.bringToFront === 'function') {
      await page.bringToFront().catch(() => {});
    }

    if (o.grantClipboard && o.url) {
      await grantClipboardPermissions(session, page, o.url);
    }

    // 打开编辑器
    if (o.openEditor) {
      await o.openEditor({ page, session, task: session.task, args, STEP, log: logFn, warn: warnFn });
    } else {
      await page.goto(o.url, { timeout: 60000 });
    }
    const urlNow = await page.url();
    logFn('已打开：' + urlNow);

    if (/login|signin|passport|passport\.weibo/i.test(urlNow)) {
      throw new Error(
        '未登录（跳到登录页：' + urlNow + '）\n' +
          '请在浏览器窗口里手动登录后重跑 —— 本脚本不会自动登录，也不会过验证码/2FA。'
      );
    }

    // 计算正文期望字数（让浏览器解析 HTML，与编辑器 textContent 同口径）
    let expectChars = await browserTextLen(page, html);
    if (!expectChars) {
      await humanDelay(1200, 2200, STEP);
      expectChars = await browserTextLen(page, html);
    }
    if (!expectChars) {
      expectChars = htmlTextLen(html);
      warnFn('browserTextLen 失败 → 回落正则口径 ' + expectChars + ' 字');
    }
    logFn('物料就绪：正文 ' + expectChars + ' 字 / ' + charLen(html) + ' 字符，' + expectImgs + ' 张图，标题「' + title + '」');

    // 激活编辑器
    const editorSel = await findEditor(page, o.editorSel, { step: STEP });
    logFn('编辑器选择器：' + editorSel);

    const edPos = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + Math.min(r.width / 2, 200), y: r.y + Math.min(r.height / 2, 60) };
    }, editorSel);
    if (edPos) await page.mouse.click(edPos.x, edPos.y);
    await humanDelay(500, 1200, STEP);

    // 填标题
    const titleHit = await findInput(page, o.titlePh);
    if (!titleHit) {
      throw new Error('找不到标题输入框（候选：' + o.titlePh.join(' / ') + '）—— 页面可能改版');
    }
    const t = await fillTitle(page, titleHit.selector, title);
    if (!t.ok) {
      throw new Error('标题回读不一致（实际 "' + t.value + '"）—— 框架未接住值');
    }
    logFn('标题已填并回读一致 ✓');

    // 粘正文 + 回读校验
    let st;
    if (o.pasteBody) {
      const r = await o.pasteBody({
        page,
        session,
        task: session.task,
        args,
        html,
        expectChars,
        expectImgs,
        editorSel,
        STEP,
        log: logFn,
        warn: warnFn,
      });
      if (!r || !r.ok) {
        throw new Error(
          '正文没粘进去（平台自定义 pasteBody 失败）：\n' +
            ((r && r.tried) || []).map((x) => '  · ' + x).join('\n') +
            '\n  当前状态：' + JSON.stringify(r && r.state)
        );
      }
      st = r.state;
    } else {
      const paste = await pasteHtml(page, editorSel, html, {
        expectChars,
        expectImgs,
        log: logFn,
        warn: warnFn,
      });
      if (!paste.ok) {
        throw new Error(
          '正文没粘进去（策略全试过）：\n' +
            (paste.tried || []).map((x) => '  · ' + x).join('\n') +
            '\n  当前状态：' + JSON.stringify(paste.state)
        );
      }
      st = paste.state;
    }
    logFn('正文回读校验 ✓ 文字 ' + st.chars + ' 字，图 ' + st.imgs + ' 张（已加载 ' + st.imgsLoaded + '）');

    const missingImgs = expectImgs > 0 ? Math.max(0, expectImgs - st.imgsLoaded) : 0;
    if (missingImgs > 0) {
      warnFn('正文里有 ' + missingImgs + ' 张图未加载出来，请在发布前人工核对并补图');
    }

    // 正文之后钩子（封面 / 声明 / 业务字段探测）
    if (o.onAfterBody) {
      await o.onAfterBody({ page, session, task: session.task, args, STEP, editorSel, log: logFn, warn: warnFn });
    }

    // 停在「发布」按钮前（只探测，绝不点击）
    const pub = await page
      .evaluate((texts) => {
        const els = [...document.querySelectorAll('button, a[role=button], div[role=button]')];
        for (const t2 of texts) {
          const hit = els.find((b) => (b.textContent || '').trim() === t2 && b.getBoundingClientRect().width > 0);
          if (hit) return { found: true, text: t2, w: Math.round(hit.getBoundingClientRect().width) };
        }
        return { found: false };
      }, o.publishTexts)
      .catch(() => ({ found: false }));

    const shotFile = path.join(cfg.screenshotDir(), `${o.platform}-${Date.now()}.png`);
    const shotRes = await shot(page, shotFile);

    console.log('');
    console.log('════════════════════════════════════════');
    console.log('STATUS: 已停在「发布」前，等待用户人工点击');
    if (session.driver === 'ego') console.log('  spaceId : ' + session.spaceId);
    console.log('  空间    : ' + spaceName);
    console.log('  截图    : ' + (shotRes.ok ? shotRes.file : '（截图失败，已忽略）'));
    console.log('  「发布」按钮: ' + (pub.found ? '存在（未点击，w=' + pub.w + '）' : '未找到（请人工确认提交入口）'));
    console.log('════════════════════════════════════════');

    const resPayload = {
      ok: true,
      status: 'ready',
      platform: o.platform,
      driver: session.driver,
      spaceId: session.spaceId || null,
      spaceName,
      title,
      paste: st,
      publish: pub,
      shotPath: shotRes.ok ? shotRes.file : '',
    };
    writeResultFile(resultFile, resPayload);

    logger.finish('ok');

    if (session.driver === 'ego') {
      if (isTrueFlag(args.handoff)) {
        await session.handOff();
      }
      process.exitCode = 0;
    } else {
      process.exit(0);
    }
    return resPayload;
  } catch (e) {
    writeResultFile(resultFile, {
      ok: false,
      status: 'failed',
      platform: o.platform,
      error: e && e.message ? e.message : String(e),
    });
    try { logger.finish('failed'); } catch (_) { /* ignore */ }
    throw e;
  }
}

/** 通用封面上传（点封面入口 → 唤起文件选择器） */
async function uploadCoverImage(page, file, o = {}) {
  const STEP = o.step || 'cover';
  const texts = o.texts || ['上传封面', '设置封面', '添加封面', '封面'];
  const localTexts = o.localTexts || ['本地图片上传', '本地上传', '上传图片'];
  if (!file || !fs.existsSync(file)) return { ok: false, why: '没有封面文件：' + file };

  const trig = await page
    .evaluate((list) => {
      const els = [...document.querySelectorAll('button, div[role=button], a, span, div')];
      for (const t of list) {
        const hit = els.find(
          (e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 10
        );
        if (hit) {
          const r = hit.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: t };
        }
      }
      return null;
    }, texts)
    .catch(() => null);
  if (!trig) return { ok: false, why: '找不到封面入口（候选文案：' + texts.join(' / ') + '）' };
  await page.mouse.click(trig.x, trig.y);
  await humanDelay(1200, 2500, STEP);

  const chooser = await pickFileWithRetry(
    page,
    async () =>
      page
        .evaluate((list) => {
          const els = [...document.querySelectorAll('button, div[role=button], a, span, li, div')];
          for (const t of list) {
            const hit = els.find(
              (e) => (e.textContent || '').trim() === t && e.getBoundingClientRect().width > 10
            );
            if (hit) {
              const r = hit.getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }
          }
          return null;
        }, localTexts)
        .catch(() => null),
    { attempts: 3, timeout: 15000, step: STEP }
  );
  await chooser.setFiles([slash(file)]);
  await humanDelay(1500, 3000, STEP);
  return { ok: true, via: trig.text };
}

module.exports = {
  readArgs,
  requireArg,
  isTrueFlag,
  allowRepeatFlag,
  abs,
  slash,
  materialGuard,
  safeSpaceName,
  htmlTextLen,
  browserTextLen,
  findEditor,
  findClickable,
  grantClipboardPermissions,
  runLongformBrowser,
  uploadCoverImage,
};
