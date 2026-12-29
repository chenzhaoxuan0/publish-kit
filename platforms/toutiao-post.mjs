// platforms/toutiao-post.mjs — 今日头条·微头条（weitoutiao）填单驱动（ego lite 版，handoff-only）
//
// 证据源：results/loop-r12/weitoutiao-probe.md + R17-B 7 项作品声明 input[value]（4/1/5/3/6/7/8）
// 契约：
//   - 仅支持 handoff（review）模式，**绝不点击「发布」「存草稿」**；
//   - 严格 skip-unset：未传入的可选字段（images/location/declarations/topics）零触碰；
//   - 进入页先检测「恢复提示」并关闭位置引导 popover（「我知道了」）；
//   - 图片走两步式：点击工具条「图片」→ 等 upload-image-panel 面板挂载 → setInputFiles；
//   - 导出全部纯函数供离线/fake-DOM 单测直呼（支持 globalThis.__OP_NO_AUTORUN = true）。

import fs from 'node:fs';
import path from 'node:path';
import {
  readArgs,
  requireArg,
  log,
  warn,
  humanDelay,
  waitFor,
  shot,
  openSpaceAuto,
  materialGuard,
  abs,
  slash,
  sleep,
  result,
  runDriver,
  markSideEffect,
  createSlotFinisher,
} from '../lib/runtime.mjs';
import { clickVerified } from '../lib/click.mjs';
import {
  setToutiaoLocation,
  clearToutiaoLocation,
  TOUTIAO_DECLARATION_VALUE_MAP,
  setToutiaoDeclarations,
} from '../lib/form-controls.mjs';
import * as cfg from '../lib/config.mjs';
import { assertAutoAllowed } from '../lib/platforms.mjs';
import { assertNotRepeated, handoffPending, allowRepeatFlag } from '../lib/ledger.mjs';
import { loadDriverJob, writeIntentAtomic, createFieldsReport } from '../lib/driver-contract.mjs';

export const STEP = 'toutiao-post';
export const EDITOR_URL = 'https://mp.toutiao.com/profile_v4/weitoutiao/publish';
export const PLACEHOLDER_TEXT = '有什么新鲜事想告诉大家？';

export { TOUTIAO_DECLARATION_VALUE_MAP, setToutiaoDeclarations };

/**
 * 进入微头条页后，关闭独立的位置引导 popover（「我知道了」）并记录旧草稿恢复提示。
 */
export async function dismissWeitoutiaoPopovers(page, { step = STEP } = {}) {
  const res = { guideDismissed: false, draftRestoredDetected: false };
  const restoreTip = await page
    .evaluate(() => {
      const txt = (document.body?.textContent || '').replace(/\s+/g, ' ');
      return /已恢复上次编辑未保存的内容/.test(txt);
    })
    .catch(() => false);
  if (restoreTip) {
    res.draftRestoredDetected = true;
    warn(step, '检测到「已恢复上次编辑未保存的内容」提示条（历史未发草稿注入，不自动点撤销）');
  }

  const guideBtn = await page
    .evaluate(() => {
      const pop = [...document.querySelectorAll('.byte-popover, .byte-popover-open, [class*="popover"], [role="tooltip"]')]
        .find((el) => /支持为微头条添加位置|我知道了/.test((el.textContent || '').trim()));
      const scope = pop || document;
      const btn = [...scope.querySelectorAll('button, span, div')].find(
        (el) => (el.textContent || '').trim() === '我知道了' && el.offsetParent !== null
      );
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 32), h: Math.max(r.height, 20) };
    })
    .catch(() => null);
  if (guideBtn) {
    await clickVerified(page, {
      locate: async () => guideBtn,
      want: { texts: ['我知道了'], contains: true },
      center: true,
      settleMs: 150,
      label: '关闭微头条位置引导弹窗',
      log: (_t, m) => log(step, m),
    });
    res.guideDismissed = true;
    await sleep(150);
  }
  return res;
}

/**
 * 向微头条 ProseMirror 编辑器写入正文（聚焦修正 + insertText + keyboard.type / ProseMirror DOM 回退 + 回读排除占位文本）。
 */
export async function fillWeitoutiaoBody(page, text, { step = STEP, waitMs = 15000 } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return { ok: false, why: 'empty_body' };

  // R17-D2：微头条是 React SPA，domcontentloaded 后 .ProseMirror 可能尚未挂载 → 条件轮询等待
  const edLoc = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
          if (!ed) return null;
          if (typeof ed.getAttribute === 'function' && ed.getAttribute('contenteditable') === 'false') return null;
          ed.scrollIntoView && ed.scrollIntoView({ block: 'center' });
          const r = ed.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return {
            x: r.x,
            y: r.y,
            w: Math.max(r.width, 100),
            h: Math.max(r.height, 40),
          };
        })
        .catch(() => null),
    { timeout: waitMs, interval: 400, step }
  ).catch(() => null);
  if (!edLoc) {
    const diag = await page
      .evaluate(() => ({ url: location.href, title: document.title, bodySample: String(document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 120) }))
      .catch(() => ({}));
    warn(step, `微头条编辑器未就绪：${JSON.stringify(diag)}`);
    return { ok: false, why: 'editor_not_found', diag };
  }

  const domFocus = () =>
    page
      .evaluate(() => {
        const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
        if (!ed) return false;
        if (typeof ed.focus === 'function') ed.focus();
        if (typeof window !== 'undefined' && typeof window.getSelection === 'function' && typeof document.createRange === 'function') {
          const sel = window.getSelection();
          const inside = sel && sel.rangeCount > 0 && typeof ed.contains === 'function' && ed.contains(sel.anchorNode);
          if (sel && !inside) {
            const range = document.createRange();
            range.selectNodeContents(ed);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        return true;
      })
      .catch(() => false);

  const focusEditor = async () => {
    await clickVerified(page, {
      locate: async () => edLoc,
      want: {},
      center: false,
      settleMs: 120,
      label: '聚焦微头条编辑器',
      fallback: { dom: domFocus },
      log: (_t, m) => log(step, m),
    });
    await domFocus();
  };

  const readBody = () =>
    page
      .evaluate((ph) => {
        const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
        if (!ed) return '';
        return String(ed.innerText || ed.textContent || '').replace(ph, '').replace(/[\u200b]/g, '').trim();
      }, PLACEHOLDER_TEXT)
      .catch(() => '');

  const norm = (s) => String(s || '').replace(/\s+/g, '');
  const needle = norm(clean).slice(0, Math.min(20, norm(clean).length));
  const matchesBody = (actual) => Boolean(needle && norm(actual).includes(needle));

  await focusEditor();
  await sleep(120);
  if (typeof page.keyboard?.insertText === 'function') {
    await page.keyboard.insertText(clean);
  }
  await sleep(250);

  let readBack = await readBody();
  let via = 'insertText';

  // Chrome 159 + 空 ProseMirror 场景下 CDP Input.insertText 可能被忽略 → 聚焦后退回 keyboard.type 分块输入
  if (!matchesBody(readBack) && typeof page.keyboard?.type === 'function') {
    warn(step, `微头条正文 insertText 回读 ${readBack.length} 字未匹配 → 退回 keyboard.type 分块输入`);
    await focusEditor();
    await sleep(120);
    if (readBack.length > 0 && typeof page.keyboard?.press === 'function') {
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Delete').catch(() => {});
      await sleep(80);
    }
    const lines = clean.split(/\r?\n/);
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const chunks = line ? (line.match(/[\s\S]{1,40}/g) || [line]) : [];
      for (const chunk of chunks) {
        await page.keyboard.type(chunk);
        await sleep(30);
      }
      if (li + 1 < lines.length && typeof page.keyboard?.press === 'function') {
        await page.keyboard.press('Enter');
        await sleep(30);
      }
    }
    await sleep(250);
    readBack = await readBody();
    if (matchesBody(readBack)) via = 'keyboard.type';
  }

  // 兜底：若 insertText 与 keyboard.type 均未落进 ProseMirror，尝试 execCommand('insertText') / ClipboardEvent('paste')
  if (!matchesBody(readBack)) {
    await focusEditor();
    await sleep(80);
    await page
      .evaluate((payload) => {
        const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
        if (!ed) return false;
        if (typeof ed.focus === 'function') ed.focus();
        if (typeof window !== 'undefined' && typeof window.getSelection === 'function' && typeof document.createRange === 'function') {
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(ed);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        if (typeof document.execCommand === 'function') {
          try {
            if (document.execCommand('insertText', false, payload)) return true;
          } catch {
            // Fall through to synthetic paste.
          }
        }
        if (typeof ClipboardEvent === 'function' && typeof DataTransfer === 'function' && typeof ed.dispatchEvent === 'function') {
          const dt = new DataTransfer();
          dt.setData('text/plain', payload);
          ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
          return true;
        }
        return false;
      }, clean)
      .catch(() => false);
    await sleep(250);
    readBack = await readBody();
    if (matchesBody(readBack)) via = 'dom_insert';
  }

  const ok = matchesBody(readBack);
  log(step, `微头条正文回读：${readBack.length} 字（${ok ? `一致 ✓ via=${via}` : '待核'}）`);
  return ok ? { ok: true, length: readBack.length, text: readBack, via } : { ok: false, why: 'body_readback_mismatch', actual: readBack };
}

/**
 * R12 两步式微头条图片上传：
 *   1. 点击工具条「图片」打开 upload-image-panel 面板；
 *   2. 等待面板内 accept=image/* multiple file input 挂载 → setInputFiles。
 */
export async function uploadWeitoutiaoImages(page, imagePaths, { step = STEP } = {}) {
  const files = (Array.isArray(imagePaths) ? imagePaths : []).filter(Boolean).map((p) => slash(p));
  if (!files.length) return { ok: true, skipped: true, count: 0 };

  const findInput = () =>
    page
      .evaluate(() => {
        const panel = document.querySelector('.upload-image-panel, [class*="upload-image-panel"]');
        if (!panel) return '';
        const inp =
          panel.querySelector('div.btn-upload-handle input[type="file"]') ||
          panel.querySelector('div.upload-handler-drag input[type="file"]') ||
          panel.querySelector('input[type="file"]');
        if (!inp) return '';
        if (!inp.getAttribute('data-op-wtt-img')) inp.setAttribute('data-op-wtt-img', '1');
        return 'input[data-op-wtt-img="1"]';
      })
      .catch(() => '');

  let inputSel = await findInput();
  if (!inputSel) {
    const imgBtn = await page
      .evaluate(() => {
        const cands = [...document.querySelectorAll('button, span, div')].filter((el) => {
          const t = (el.textContent || '').trim();
          return t === '图片' && el.offsetParent !== null;
        });
        if (!cands.length) return null;
        cands.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        });
        const r = cands[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: Math.max(r.width, 20), h: Math.max(r.height, 20) };
      })
      .catch(() => null);
    if (!imgBtn) return { ok: false, why: 'image_toolbar_button_not_found' };

    await clickVerified(page, {
      locate: async () => imgBtn,
      want: { texts: ['图片'], contains: true },
      center: true,
      settleMs: 200,
      label: '打开微头条图片面板',
      log: (_t, m) => log(step, m),
    });

    inputSel = await waitFor(
      async () => {
        const s = await findInput();
        return s || null;
      },
      { timeout: 6000, interval: 250, step }
    ).catch(() => '');
  }

  if (!inputSel) return { ok: false, why: 'upload_image_panel_input_not_mounted' };
  await page.setInputFiles(inputSel, files);
  await sleep(500);
  log(step, `微头条图片已提交 ${files.length} 张（${inputSel}）`);
  return { ok: true, count: files.length, selector: inputSel };
}

/**
 * Wave 5B — 微头条话题（.syl-toolbar-tool.tweet → .byte-tabs「最近使用/热门话题」或 ProseMirror 内联 #<topic>#）。
 * 严格 skip-unset。
 */
export async function setWeitoutiaoTopics(page, topics, { step = STEP } = {}) {
  const list = (Array.isArray(topics) ? topics : [])
    .map((t) => String(t || '').trim().replace(/^#+|#+$/g, ''))
    .filter(Boolean);
  if (!list.length) return { ok: true, skipped: true, applied: [], missing: [] };

  const applied = [];
  const missing = [];
  const readEditor = () =>
    page
      .evaluate(() => {
        const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
        return ed ? String(ed.innerText || ed.textContent || '').replace(/[\u200b]/g, '') : '';
      })
      .catch(() => '');

  for (const topic of list) {
    const cur = await readEditor();
    if (cur.includes(`#${topic}#`)) {
      applied.push(topic);
      continue;
    }
    const toolbarBtn = await page
      .evaluate(() => {
        const btn = document.querySelector('.syl-toolbar-tool.tweet');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
      })
      .catch(() => null);
    let pickedFromTabs = false;
    if (toolbarBtn) {
      await clickVerified(page, {
        locate: async () => toolbarBtn,
        want: {},
        center: true,
        settleMs: 180,
        label: `打开微头条话题面板:${topic}`,
        log: (_t, m) => log(step, m),
      });
      const tabOpt = await waitFor(
        async () =>
          page
            .evaluate((want) => {
              const tabs = document.querySelector('.byte-tabs');
              if (!tabs) return null;
              const items = [...tabs.querySelectorAll('li, [class*="topic"], [class*="item"], span, div')].filter((el) => {
                const t = String(el.textContent || '').trim().replace(/^#+|#+$/g, '');
                const r = el.getBoundingClientRect();
                return t === want && r.width > 10 && r.height > 10;
              });
              if (!items.length) return null;
              items.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
              const r = items[0].getBoundingClientRect();
              return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
            }, topic)
            .catch(() => null),
        { timeout: 1500, interval: 150, step }
      ).catch(() => null);
      if (tabOpt) {
        await clickVerified(page, {
          locate: async () => tabOpt,
          want: {},
          center: true,
          settleMs: 150,
          label: `选择微头条热门话题:${topic}`,
          log: (_t, m) => log(step, m),
        });
        pickedFromTabs = true;
      } else {
        await page.keyboard?.press?.('Escape').catch(() => {});
      }
    }
    if (!pickedFromTabs) {
      const edLoc = await page
        .evaluate(() => {
          const ed = document.querySelector('.syl-editor .ProseMirror, .ProseMirror');
          if (!ed) return null;
          const r = ed.getBoundingClientRect();
          return { x: r.x + Math.min(80, Math.max(20, r.width / 2)), y: r.y + Math.min(40, Math.max(16, r.height / 2)), w: Math.max(r.width, 60), h: Math.max(r.height, 30) };
        })
        .catch(() => null);
      if (edLoc) {
        await clickVerified(page, {
          locate: async () => edLoc,
          want: {},
          center: true,
          settleMs: 80,
          label: `聚焦微头条正文插入话题:${topic}`,
          log: (_t, m) => log(step, m),
        });
        if (typeof page.keyboard?.insertText === 'function') await page.keyboard.insertText(` #${topic}# `);
        else if (typeof page.keyboard?.type === 'function') await page.keyboard.type(` #${topic}# `);
      }
    }
    await sleep(150);
    const after = await readEditor();
    if (after.includes(`#${topic}#`) || after.toLowerCase().includes(topic.toLowerCase())) applied.push(topic);
    else missing.push(topic);
  }
  return { ok: missing.length === 0, applied, missing, why: missing.length ? `topics_readback_mismatch:${missing.join(',')}` : '' };
}

/**
 * Wave 5B — 微头条位置（先关引导 popover「我知道了」→ .position-select.byte-select →
 * .byte-select-popup > ul.byte-select-popup-inner > li.byte-select-option；未命中报 location_not_found）。
 */
export async function setWeitoutiaoLocation(page, location, { step = STEP } = {}) {
  const kw = String(location || '').trim();
  if (!kw) return { ok: true, skipped: true };

  await dismissWeitoutiaoPopovers(page, { step });

  const selLoc = await page
    .evaluate(() => {
      const sel = document.querySelector('.position-select.byte-select, .position-select');
      if (!sel) return null;
      sel.scrollIntoView && sel.scrollIntoView({ block: 'center' });
      const r = sel.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!selLoc) {
    return await setToutiaoLocation(page, kw, { step });
  }
  await clickVerified(page, {
    locate: async () => selLoc,
    want: {},
    center: true,
    settleMs: 150,
    label: '打开微头条位置下拉',
    log: (_t, m) => log(step, m),
  });
  if (typeof page.keyboard?.insertText === 'function') await page.keyboard.insertText(kw);
  else if (typeof page.keyboard?.type === 'function') await page.keyboard.type(kw);
  await sleep(250);

  const opt = await waitFor(
    async () =>
      page
        .evaluate((want) => {
          const items = [...document.querySelectorAll('.byte-select-popup > ul.byte-select-popup-inner > li.byte-select-option, .byte-select-option')].filter((el) => {
            const t = (el.textContent || '').trim();
            const r = el.getBoundingClientRect();
            return t.includes(want) && r.width > 10 && r.height > 10;
          });
          if (!items.length) return null;
          items.sort((a, b) => {
            const ea = (a.textContent || '').trim() === want ? 0 : 1;
            const eb = (b.textContent || '').trim() === want ? 0 : 1;
            return ea - eb;
          });
          const r = items[0].getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, text: (items[0].textContent || '').trim() };
        }, kw)
        .catch(() => null),
    { timeout: 2500, interval: 150, step }
  ).catch(() => null);

  if (!opt) {
    await page.keyboard?.press?.('Escape').catch(() => {});
    return { ok: false, why: 'location_not_found', keyword: kw };
  }
  await clickVerified(page, {
    locate: async () => opt,
    want: {},
    center: true,
    settleMs: 150,
    label: `选择微头条位置:${opt.text}`,
    log: (_t, m) => log(step, m),
  });
  const readBack = await page
    .evaluate(() => String(document.querySelector('.position-select.byte-select, .position-select')?.textContent || '').trim())
    .catch(() => '');
  return { ok: readBack.includes(kw) || opt.text.includes(kw), text: readBack || opt.text };
}

/**
 * Wave 5B — 微头条文档导入（.syl-toolbar-tool.weitoutiao-import-plugin → input[type=file][accept*="pdf,.doc,.docx"]
 * 或 waitForFileChooser 兜底；支持 .txt/.doc/.docx/.pdf）。严格 skip-unset。
 */
export async function importWeitoutiaoDocument(page, docFile, { step = STEP } = {}) {
  const file = docFile ? abs(String(docFile)) : '';
  if (!file) return { ok: true, skipped: true };
  if (!fs.existsSync(file)) return { ok: false, why: 'document_file_missing', file };
  if (!/\.(txt|doc|docx|pdf)$/i.test(file)) return { ok: false, why: 'document_format_unsupported', file };

  const btn = await page
    .evaluate(() => {
      const el = document.querySelector('.syl-toolbar-tool.weitoutiao-import-plugin');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })
    .catch(() => null);
  if (!btn) return { ok: false, why: 'doc_import_button_not_found' };

  const chooserP = page.waitForFileChooser ? page.waitForFileChooser({ timeout: 3000 }).catch(() => null) : Promise.resolve(null);
  await clickVerified(page, {
    locate: async () => btn,
    want: {},
    center: true,
    settleMs: 180,
    label: '打开微头条文档导入',
    log: (_t, m) => log(step, m),
  });
  const chooser = await chooserP;
  if (chooser) {
    await chooser.setFiles([slash(file)]);
    await sleep(300);
    return { ok: true, via: 'filechooser', file: path.basename(file) };
  }
  const inputSel = await waitFor(
    async () =>
      page
        .evaluate(() => {
          const inp =
            document.querySelector('input[type="file"][accept*="pdf,.doc,.docx"]') ||
            document.querySelector('input[type="file"][accept*=".docx"]') ||
            document.querySelector('input[type="file"][accept*=".txt"]');
          if (!inp) return null;
          inp.setAttribute('data-op-wtt-doc', '1');
          return 'input[data-op-wtt-doc="1"]';
        })
        .catch(() => null),
    { timeout: 3000, interval: 150, step }
  ).catch(() => '');
  if (!inputSel) return { ok: false, why: 'doc_import_input_not_mounted' };
  await page.setInputFiles(inputSel, [slash(file)]);
  await sleep(300);
  return { ok: true, via: inputSel, file: path.basename(file) };
}

if (!globalThis.__OP_NO_AUTORUN) runDriver(async () => {
  assertAutoAllowed('toutiao-post');

  const args = readArgs();
  const job = loadDriverJob({ opArgs: args });
  if (job) {
    if (!args.source) args.source = job.source_id;
    if (!args.contentKey && !args['content-key']) args.contentKey = job.content_key;
    if (!args.delivery) args.delivery = job.delivery_id;
    if (!args.slot) args.slot = job.slot;
    if (!args.bodyFile && job.fields?.body_file) {
      const bf = job.fields.body_file;
      args.bodyFile = path.isAbsolute(bf) ? bf : path.join(path.dirname(path.dirname(job.job_file)), bf);
    }
    if (!args.images && Array.isArray(job.assets?.images)) args.images = job.assets.images;
    if (!args.documentFile && job.assets?.document_file) args.documentFile = job.assets.document_file;
    if (args.location === undefined && job.fields?.location !== undefined) args.location = job.fields.location;
    if (args.declarations === undefined && job.fields?.declarations !== undefined) args.declarations = job.fields.declarations;
    if (args.aiGenerated === undefined && job.fields?.ai_generated !== undefined) args.aiGenerated = job.fields.ai_generated;
    if (args.topics === undefined && job.fields?.topics !== undefined) args.topics = job.fields.topics;
  }
  const fieldsReport = createFieldsReport(job?.field_sources, job?.required_fields, job?.provided_fields);

  const source = requireArg(args, 'source', '源 id');
  const contentKey = args.contentKey || args['content-key'];
  if (!contentKey) throw new Error('[args] 缺少必填参数 contentKey');

  assertNotRepeated({
    source,
    contentKey,
    platform: args.slot || 'toutiao-post',
    delivery: args.delivery,
    allowRepeat: allowRepeatFlag(args),
    stage: 'fill',
  });
  const pending = handoffPending(args.delivery, args.slot || 'toutiao-post', source);
  if (pending && !args.allowRepeat) {
    throw new Error(`[交割护栏] 微头条已交割（status=${pending.status}），禁止重填。`);
  }

  // handoff-only 约束：绝不自动发布
  if (args.autoPublish || args['auto-publish']) {
    warn(STEP, 'toutiao.post 仅支持 handoff（review）模式 → 忽略 autoPublish，停在「发布」前');
  }

  const bodyFile = abs(requireArg(args, 'bodyFile', '正文文件绝对路径'));
  if (!fs.existsSync(bodyFile)) throw new Error(`正文文件不存在: ${bodyFile}`);
  const bodyRaw = fs.readFileSync(bodyFile, 'utf8').trim();
  materialGuard(bodyRaw, { step: STEP });

  const images = Array.isArray(args.images)
    ? args.images.map((p) => abs(String(p))).filter((p) => fs.existsSync(p))
    : [];
  const handoff = args.handoff !== false;

  let spaceName = args.space || `${cfg.spacePrefix()}-toutiao-post`;
  const task = await openSpaceAuto(spaceName, { spaceId: args.spaceId });
  spaceName = String(task.name || spaceName);
  const page = await task.newPage();

  await page.goto(EDITOR_URL, { timeout: 45000, waitUntil: 'domcontentloaded' }).catch((e) => {
    warn(STEP, `打开微头条页有告警（${e.message}）`);
  });
  const url = await page.url();
  log(STEP, `已打开：${url}`);
  if (/login|signin|passport/i.test(url)) {
    throw new Error(`头条未登录：${url}\n请在 ego lite 窗口里手动扫码登录后重跑。`);
  }

  // R17-D2：先等编辑器挂载（SPA hydration），再关闭可能随后出现的位置引导弹窗
  await waitFor(
    async () =>
      page
        .evaluate(() => !!document.querySelector('.syl-editor .ProseMirror, .ProseMirror'))
        .catch(() => false),
    { timeout: 15000, interval: 400, step: STEP }
  ).catch(() => false);

  await dismissWeitoutiaoPopovers(page, { step: STEP });

  const bodyRes = await fillWeitoutiaoBody(page, bodyRaw, { step: STEP, waitMs: 15000 });
  if (!bodyRes.ok) throw new Error(`微头条正文填充失败：${bodyRes.why}`);
  markSideEffect('draft');
  fieldsReport.applied('body_file', job?.field_sources?.body_file || 'args', bodyRaw.length, bodyRes.length);

  // 可选图片（严格 skip-unset）
  if (!images.length) {
    fieldsReport.skippedUnset('images', 'unset');
  } else {
    const imgRes = await uploadWeitoutiaoImages(page, images, { step: STEP });
    if (imgRes.ok) fieldsReport.applied('images', 'job', images.length, imgRes.count);
    else {
      warn(STEP, `微头条图片未上传成功（${imgRes.why}）→ 请人工补图`);
      fieldsReport.unverified('images', 'job', images.length, imgRes.why);
    }
  }

  // 可选位置（Wave 5B：先关引导 popover，再用 .position-select.byte-select，严格 skip-unset）
  const wantLocation = args.location ? String(args.location).trim() : '';
  if (!wantLocation) {
    fieldsReport.skippedUnset('location', 'unset');
  } else {
    const lr = await setWeitoutiaoLocation(page, wantLocation, { step: STEP });
    if (lr.ok) fieldsReport.applied('location', job?.field_sources?.location || 'args', wantLocation, lr.text);
    else {
      await clearToutiaoLocation(page, { step: STEP }).catch(() => {});
      fieldsReport.unverified('location', job?.field_sources?.location || 'args', wantLocation, lr.why || 'location_not_found');
    }
  }

  // 可选作品声明 7 枚举（严格 skip-unset；无 declarations 时才看 ai_generated）
  const explicitDecls = Array.isArray(args.declarations) ? args.declarations : [];
  const effectiveDecls = explicitDecls.length
    ? explicitDecls
    : args.aiGenerated === true
      ? ['引用AI']
      : [];
  if (!effectiveDecls.length) {
    fieldsReport.skippedUnset('declarations', 'unset');
    if (args.aiGenerated === false) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', false, false);
    else fieldsReport.skippedUnset('ai_generated', 'unset');
  } else {
    const dr = await setToutiaoDeclarations(page, effectiveDecls, { step: STEP });
    if (dr.ok) {
      if (explicitDecls.length) fieldsReport.applied('declarations', job?.field_sources?.declarations || 'args', explicitDecls, dr.applied);
      if (dr.applied.includes('引用AI')) fieldsReport.applied('ai_generated', job?.field_sources?.ai_generated || 'args', true, true);
    } else {
      fieldsReport.unverified(
        'declarations',
        job?.field_sources?.declarations || 'args',
        effectiveDecls,
        JSON.stringify({ applied: dr.applied, unsupported: dr.unsupported, failed: dr.failed })
      );
    }
  }

  // 可选话题（Wave 5B：工具条 .tweet -> .byte-tabs 或内联 #<topic>#，严格 skip-unset）
  const topics = Array.isArray(args.topics) ? args.topics.filter(Boolean) : [];
  if (!topics.length) {
    fieldsReport.skippedUnset('topics', 'unset');
  } else {
    const tr = await setWeitoutiaoTopics(page, topics, { step: STEP });
    if (tr.ok) fieldsReport.applied('topics', job?.field_sources?.topics || 'args', topics, tr.applied);
    else fieldsReport.unverified('topics', job?.field_sources?.topics || 'args', topics, tr.why || 'topics_unverified');
  }

  // 可选文档导入（Wave 5B：.weitoutiao-import-plugin，严格 skip-unset）
  const docFile = args.documentFile ? abs(String(args.documentFile)) : '';
  if (!docFile) {
    fieldsReport.skippedUnset('document_file', 'unset');
  } else {
    const docRes = await importWeitoutiaoDocument(page, docFile, { step: STEP });
    if (docRes.ok) fieldsReport.applied('document_file', 'job', path.basename(docFile), docRes.file, docRes.via);
    else fieldsReport.unverified('document_file', 'job', path.basename(docFile), docRes.why);
  }

  await humanDelay(300, 600, STEP);
  const shotPath = await shot(page, `toutiao-post-${Date.now()}-ready`);
  if (job?.receipt_file) {
    writeIntentAtomic(job.receipt_file.replace(/\.receipt\.json$/, '.intent.json'), {
      run_id: job.run_id,
      job_id: job.job_id,
      attempt: job.attempt,
      input_digest: job.input_digest,
      slot: args.slot || 'toutiao-post',
      endpoint: 'handoff',
      space_id: task.spaceId,
    });
  }
  result({ spaceId: task.spaceId, spaceName, status: 'ready' });
  log(STEP, `截图: ${shotPath}（停在「发布」按钮前，永不点击发布）`);

  const finish = createSlotFinisher({
    job,
    fieldsReport,
    risks: args.risks || [],
    expectedFields: ['body_file', 'images', 'location', 'declarations', 'topics', 'document_file', 'ai_generated'],
    spaceId: task.spaceId,
    spaceName,
  });
  finish('ready', { handoff: true }, true);
  if (handoff) {
    await task.handOff();
    console.log('已交还浏览器控制权（task.handOff）。请在 ego lite 窗口里点「发布」。');
  }
}, { step: STEP });
