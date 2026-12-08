#!/usr/bin/env node
'use strict';

/**
 * Bilibili Video Submission (member.bilibili.com/platform/upload/video/frame) helper.
 * Stops before 提交投稿/立即投稿; never clicks submit.
 * Subcommands: default (one-shot), cover.
 * Dual-driver compatible (playwright + ego).
 */

const fs = require('fs');
const path = require('path');

const drv = require('../lib/driver.cjs');
const cfg = require('../lib/config.cjs');
const { sleep, waitFor, humanDelay, fillLongText } = require('../lib/wait.cjs');
const { shot } = require('../lib/shot.cjs');
const { preflight } = require('../lib/preflight.cjs');
const { setVideoFile } = require('../lib/bigfile-upload.cjs');

const SUBCOMMANDS = new Set(['cover']);
const BOOL_FLAGS = new Set(['keep-pages', 'force', 'no-declare', 'raw-content', 'handoff']);

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        out[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (BOOL_FLAGS.has(k) || next === undefined || next.startsWith('--')) {
          out[k] = true;
        } else {
          out[k] = next;
          i++;
        }
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function writeResultFile(args, fields) {
  const target = args && (args['result-file'] || args.resultFile);
  if (!target) return;
  try {
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    fs.writeFileSync(path.resolve(target), JSON.stringify(fields, null, 2), 'utf8');
  } catch (err) {
    console.warn(`[bilibili] failed to write result-file: ${err.message}`);
  }
}

async function closePageSafe(pg) {
  if (!pg) return;
  if (typeof pg.close === 'function') await pg.close().catch(() => {});
  else if (pg.__raw && typeof pg.__raw.close === 'function') await pg.__raw.close().catch(() => {});
}

function toPlainContent(raw) {
  if (!raw) return '';
  let s = String(raw).replace(/\r\n/g, '\n');
  s = s.replace(/^---\n[\s\S]*?\n---\n*/, '');
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
  s = s.replace(/^#{1,6}\s+/gm, '');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/__([^_]+)__/g, '$1');
  s = s.replace(/\*([^*\n]+)\*/g, '$1');
  s = s.replace(/_([^_\n]+)_/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/^>\s?/gm, '');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

function dedupeLeadingTitle(text, title) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  if (!lines.length || !title) return String(text || '').trim();
  const norm = (v) => String(v || '').replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  if (norm(lines[0]) === norm(title)) {
    lines.shift();
    while (lines.length && !lines[0].trim()) lines.shift();
  }
  return lines.join('\n').trim();
}

function parseTags(args) {
  const raw = [];
  if (args.tags) {
    for (const t of String(args.tags).split(/[,，\n]+/)) {
      const s = t.replace(/^#/, '').trim();
      if (s && !raw.includes(s)) raw.push(s);
    }
  }
  if (args['tags-file'] && fs.existsSync(path.resolve(String(args['tags-file'])))) {
    const content = fs.readFileSync(path.resolve(String(args['tags-file'])), 'utf8');
    for (const t of content.split(/[,，\n]+/)) {
      const s = t.replace(/^#/, '').trim();
      if (s && !raw.includes(s)) raw.push(s);
    }
  }
  return raw.slice(0, 10);
}

async function grantNotificationsDual(page, ctx) {
  const origin = 'https://member.bilibili.com';
  try {
    const pCtx = typeof page.context === 'function' ? page.context() : ctx;
    if (pCtx && typeof pCtx.grantPermissions === 'function') {
      await pCtx.grantPermissions(['notifications'], { origin }).catch(() => {});
    }
  } catch {}
  try {
    if (typeof page.cdp === 'function') {
      await page.cdp('Browser.grantPermissions', { permissions: ['notifications'], origin }).catch(() => {});
    }
  } catch {}
}

async function openUploadFrame(ctx, keepPages) {
  const pages = await Promise.resolve(ctx.pages());
  let target = null;
  for (const p of pages) {
    const u = await Promise.resolve(p.url()).catch(() => '');
    if (u.includes('member.bilibili.com/platform/upload/video/frame')) {
      target = p;
      break;
    }
  }
  if (!keepPages && pages.length > 1) {
    for (const p of pages) {
      if (p === target) continue;
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (u.includes('member.bilibili.com/platform/upload/video')) {
        await closePageSafe(p);
      }
    }
  }
  if (!target) {
    target = pages[0] || (await ctx.newPage());
    await target.goto('https://member.bilibili.com/platform/upload/video/frame', {
      waitUntil: 'domcontentloaded',
    });
  }
  await grantNotificationsDual(target, ctx);

  // 60s entry wait
  await waitFor(
    async () => {
      const u = await Promise.resolve(target.url()).catch(() => '');
      if (/passport\.bilibili|login/i.test(u)) {
        throw new Error('Bilibili login required. Please log in in the browser window.');
      }
      const ready = await target.evaluate(() => {
        return Boolean(
          document.querySelector('input[type="file"]') ||
            document.querySelector('input[placeholder*="标题"]')
        );
      }).catch(() => false);
      return ready || null;
    },
    { timeout: 60_000, step: 500, label: 'bilibili upload entry ready (60s)' }
  );

  return target;
}

async function uploadVideoAndWaitExpand(page, videoFile, pageLabel, force) {
  if (!videoFile || !fs.existsSync(videoFile)) {
    throw new Error(`Video file not found: ${videoFile}`);
  }

  const alreadyExpanded = await page.evaluate(() => {
    const hasTitle = Boolean(document.querySelector('input[placeholder*="标题"]'));
    const txt = document.body.innerText || '';
    return hasTitle && /上传完成|等待审核|点击更换|分P/.test(txt);
  }).catch(() => false);

  if (alreadyExpanded && !force) {
    console.log('[bilibili] video form already expanded and --force not passed; skipping video re-upload.');
    return;
  }

  const inputSel = await waitFor(
    async () =>
      page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const vid = inputs.find((i) => !/image/i.test(i.accept || '')) || inputs[0];
        if (!vid) return null;
        vid.setAttribute('data-pk-bili-video', '1');
        return 'input[data-pk-bili-video="1"]';
      }).catch(() => null),
    { timeout: 60_000, step: 400, label: 'bilibili video file input' }
  );

  await setVideoFile(page, inputSel, videoFile);
  console.log('[bilibili] video selected; waiting up to 300s for expand condition...');

  // 300s expand condition wait
  await waitFor(
    async () => {
      const u = await Promise.resolve(page.url()).catch(() => '');
      if (/passport\.bilibili|login/i.test(u)) throw new Error('Redirected to login during video upload.');
      const st = await page.evaluate(() => {
        const titleEl = document.querySelector('input[placeholder*="标题"]');
        const r = titleEl ? titleEl.getBoundingClientRect() : null;
        return Boolean(r && r.width > 80 && r.height > 16);
      }).catch(() => false);
      return st || null;
    },
    { timeout: 300_000, step: 1500, label: 'bilibili form expand (300s)' }
  );

  if (pageLabel) {
    const labelSel = await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="分P"], input[placeholder*="P1"]');
      if (!inp) return null;
      inp.setAttribute('data-pk-bili-pagelabel', '1');
      return 'input[data-pk-bili-pagelabel="1"]';
    }).catch(() => null);
    if (labelSel) {
      await page.fill(labelSel, pageLabel).catch(() => {});
    }
  }
}

async function fillTitleCategoryAndDesc(page, title, categoryHint, bodyText, force) {
  if (title) {
    const titleSel = 'input[placeholder*="标题"]';
    const curTitle = await page.evaluate((s) => (document.querySelector(s)?.value || '').trim(), titleSel).catch(() => '');
    if (curTitle && !force && curTitle !== title) {
      console.log(`[bilibili] updating auto-filled filename title -> target title.`);
    }
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (el) el.scrollIntoView({ block: 'center' });
    }, titleSel);
    await page.fill(titleSel, title);
    await humanDelay(200, 350);
  }

  if (categoryHint) {
    const selectPt = await page.evaluate(() => {
      const containers = [...document.querySelectorAll('.select-box-v2-container, [class*="select-controller"]')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 16;
      });
      if (!containers.length) return null;
      containers[0].scrollIntoView({ block: 'center' });
      const r = containers[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);

    if (selectPt) {
      await page.mouse.click(selectPt.x, selectPt.y);
      await sleep(450);
      const optPt = await page.evaluate((want) => {
        const opts = [...document.querySelectorAll('.drop-list-v2-item, [class*="drop-list"] div, [role="option"], li')].filter(
          (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 20 && r.height > 16 && (el.innerText || '').trim().includes(want);
          }
        );
        if (!opts.length) return null;
        opts[0].scrollIntoView({ block: 'center' });
        const r = opts[0].getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, categoryHint).catch(() => null);
      if (optPt) {
        await page.mouse.click(optPt.x, optPt.y);
        await sleep(300);
      }
    }
  }

  if (bodyText) {
    const descPt = await page.evaluate(() => {
      const ed =
        document.querySelector('.ql-editor[contenteditable="true"]') ||
        document.querySelector('textarea[placeholder*="简介"], textarea[placeholder*="描述"]') ||
        document.querySelector('[contenteditable="true"]');
      if (!ed) return null;
      ed.scrollIntoView({ block: 'center' });
      const r = ed.getBoundingClientRect();
      const len = ((ed.value !== undefined ? ed.value : ed.innerText) || '').trim().length;
      return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(20, r.height / 2), len };
    }).catch(() => null);

    if (descPt) {
      if (descPt.len > 10 && !force) {
        console.log(`[bilibili] description non-empty (len=${descPt.len}) and --force not passed; preserving or overwriting? Skipping overwrite.`);
      } else {
        await page.mouse.click(descPt.x, descPt.y);
        if (force && descPt.len > 0) {
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await sleep(150);
        }
        await fillLongText(page, bodyText, {
          readLength: () =>
            page.evaluate(() => {
              const ed =
                document.querySelector('.ql-editor[contenteditable="true"]') ||
                document.querySelector('textarea[placeholder*="简介"], textarea[placeholder*="描述"]') ||
                document.querySelector('[contenteditable="true"]');
              return ((ed?.value !== undefined ? ed?.value : ed?.innerText) || '').trim().length;
            }),
        });
      }
    }
  }
}

async function isCoverDialogOpen(page) {
  return page.evaluate(() => {
    const modals = [...document.querySelectorAll('.bcc-dialog__wrapper, .cover-editor, [role="dialog"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return r.width > 120 && r.height > 120 && cs.display !== 'none' && cs.visibility !== 'hidden';
    });
    return modals.length > 0;
  }).catch(() => false);
}

async function setCoverFile(page, ctx, filePath) {
  // Tag target cover file input with data-pk-bigid="cover-file" (privacy sanitized)
  const tagged = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    const imgInput =
      inputs.find((i) => /image|png|jpe?g/i.test(i.accept || '')) ||
      inputs[inputs.length - 1];
    if (!imgInput) return false;
    imgInput.setAttribute('data-pk-bigid', 'cover-file');
    return true;
  }).catch(() => false);

  if (!tagged) throw new Error('Hidden cover file input not found.');

  const sel = '[data-pk-bigid="cover-file"]';
  let setDone = false;
  try {
    await page.setInputFiles(sel, filePath);
    setDone = true;
  } catch {
    setDone = false;
  }

  if (!setDone && typeof page.cdp === 'function') {
    try {
      const doc = await page.cdp('DOM.getDocument', { depth: -1 });
      const q = await page.cdp('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: sel,
      });
      if (q && q.nodeId) {
        await page.cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [filePath] });
        setDone = true;
      }
    } catch {
      setDone = false;
    }
  }

  if (!setDone && ctx && typeof ctx.newCDPSession === 'function') {
    const cdp = await ctx.newCDPSession(page);
    try {
      const doc = await cdp.send('DOM.getDocument', { depth: -1 });
      const q = await cdp.send('DOM.querySelector', {
        nodeId: doc.root.nodeId,
        selector: sel,
      });
      if (q && q.nodeId) {
        await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [filePath] });
        setDone = true;
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  if (!setDone) {
    throw new Error('Could not set cover file on [data-pk-bigid="cover-file"].');
  }

  await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, sel).catch(() => {});
}

async function readCoverCanvasFingerprint(page) {
  return page.evaluate(() => {
    const canvases = [...document.querySelectorAll('canvas')].filter((c) => {
      const r = c.getBoundingClientRect();
      return r.width > 80 && r.height > 50;
    });
    if (!canvases.length) return '';
    try {
      const c = canvases[0];
      const ctx2d = c.getContext('2d');
      if (!ctx2d) return '';
      const w = Math.max(1, c.width);
      const h = Math.max(1, c.height);
      const sample = ctx2d.getImageData(Math.floor(w / 2), Math.floor(h / 2), 1, 1).data;
      return `${w}x${h}:${sample[0]},${sample[1]},${sample[2]},${sample[3]}`;
    } catch {
      return 'tainted';
    }
  }).catch(() => '');
}

async function readOuterCoverState(page) {
  return page.evaluate(() => {
    const el = document.querySelector('.cover-main, [class*="cover-preview"], [class*="coverMain"]');
    if (!el) return { bg: '', src: '' };
    const cs = getComputedStyle(el);
    const img = el.querySelector('img');
    return {
      bg: cs.backgroundImage || '',
      src: img ? img.getAttribute('src') || '' : '',
    };
  }).catch(() => ({ bg: '', src: '' }));
}

async function uploadDualRatioCovers(page, ctx, cover4x3, cover16x9) {
  if (!cover4x3 && !cover16x9) return { skipped: true };

  const beforeOuter = await readOuterCoverState(page);

  // Synthetic el.click() to open cover editor cleanly
  const opened = await page.evaluate(() => {
    const trigger =
      document.querySelector('.cover-main, [class*="cover-upload"], [class*="change-cover"]') ||
      [...document.querySelectorAll('button, span, div')].find((e) =>
        /^(更改封面|上传封面|编辑封面|设置封面)$/.test((e.innerText || '').trim())
      );
    if (!trigger) return false;
    trigger.scrollIntoView({ block: 'center' });
    trigger.click();
    return true;
  }).catch(() => false);

  if (!opened) {
    console.warn('[bilibili] cover trigger not found; skipping cover.');
    return { ok: false, reason: 'trigger_not_found' };
  }
  await sleep(900);

  try {
    // Handle dual-ratio manual edit switch ("不同步，手动编辑") if present
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button, span, div, label')].find((e) =>
        (e.innerText || '').includes('不同步，手动编辑')
      );
      if (btn) btn.click();
    }).catch(() => {});
    await sleep(300);

    const ratioTasks = [
      { label: '16:9', file: cover16x9, tabHint: '16:9' },
      { label: '4:3', file: cover4x3, tabHint: '4:3' },
    ];

    for (const task of ratioTasks) {
      if (!task.file || !fs.existsSync(task.file)) continue;

      await page.evaluate((hint) => {
        const tabs = [...document.querySelectorAll('div, span, button')].filter((e) => {
          const t = (e.innerText || '').trim();
          return t.includes(hint) && t.length < 24;
        });
        if (tabs.length) tabs[0].click();
      }, task.tabHint).catch(() => {});
      await sleep(350);

      const fpBefore = await readCoverCanvasFingerprint(page);
      await setCoverFile(page, ctx, task.file);

      await waitFor(
        async () => {
          const fpAfter = await readCoverCanvasFingerprint(page);
          return fpAfter && fpAfter !== fpBefore ? fpAfter : null;
        },
        { timeout: 12_000, step: 400, label: `bilibili cover ${task.label} canvas delta` }
      ).catch(() => {});
      await sleep(500);
    }

    // Center RGB check on preview canvas before confirming
    const centerRgb = await readCoverCanvasFingerprint(page);
    console.log(`[bilibili] cover canvas fingerprint=${centerRgb}`);

    const confirmDone = await page.evaluate(() => {
      const btns = [...document.querySelectorAll('button, [role="button"], span')].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 30 && r.height > 20 && /^(完成|确定|保存)$/.test((e.innerText || '').trim());
      });
      if (!btns.length) return false;
      btns[btns.length - 1].click();
      return true;
    }).catch(() => false);
    if (confirmDone) await sleep(800);

    const afterOuter = await readOuterCoverState(page);
    const outerChanged =
      afterOuter.bg !== beforeOuter.bg || afterOuter.src !== beforeOuter.src || Boolean(afterOuter.src || (afterOuter.bg && afterOuter.bg !== 'none'));

    return { ok: true, outerChanged };
  } finally {
    // Ensure modal is closed cleanly
    if (await isCoverDialogOpen(page)) {
      await page.evaluate(() => {
        const cls = document.querySelector('.bcc-dialog__headerbtn, [class*="close"]');
        if (cls) cls.click();
      }).catch(() => {});
      await page.keyboard.press('Escape').catch(() => {});
      await sleep(300);
    }
  }
}

async function readTagCounter(page) {
  return page.evaluate(() => {
    const chips = document.querySelectorAll('.tag-container .label-item-v2-container, [class*="tag-item"], [class*="label-item"]');
    const counterText = (document.body.innerText || '').match(/还可以添加\s*(\d+)\s*个标签/);
    return {
      count: chips.length,
      remaining: counterText ? Number(counterText[1]) : null,
    };
  }).catch(() => ({ count: 0, remaining: null }));
}

async function checkTagViaApi(page, tag) {
  return page.evaluate(async (t) => {
    try {
      const url = `https://member.bilibili.com/x/vupre/web/topic/tag/check?tag_name=${encodeURIComponent(t)}`;
      const res = await fetch(url, { credentials: 'include' });
      const data = await res.json();
      return { ok: data?.code === 0, data };
    } catch {
      return { ok: true };
    }
  }, tag).catch(() => ({ ok: true }));
}

async function fillTagsLast(page, tags) {
  if (!tags.length) return [];
  if (await isCoverDialogOpen(page)) {
    console.warn('[bilibili] coverDialogOpen=true; skipping tag entry to avoid overlap.');
    return [];
  }

  const added = [];
  for (const tag of tags) {
    const apiCheck = await checkTagViaApi(page, tag);
    if (!apiCheck.ok) {
      console.warn(`[bilibili] tag check warning for "${tag}": ${JSON.stringify(apiCheck.data)}`);
    }

    const before = await readTagCounter(page);
    // Re-locate tag input per-tag in case DOM re-renders on chip insertion
    const inpPt = await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="Enter"], input[placeholder*="标签"]');
      if (!inp) return null;
      inp.scrollIntoView({ block: 'center' });
      const r = inp.getBoundingClientRect();
      return { x: r.left + Math.min(36, r.width / 2), y: r.top + r.height / 2 };
    }).catch(() => null);

    if (!inpPt) {
      // Fallback to .hot-tag-item if input unavailable
      const hotPt = await page.evaluate((want) => {
        const items = [...document.querySelectorAll('.hot-tag-item')];
        const m = items.find((i) => (i.innerText || '').trim().includes(want));
        if (!m) return null;
        m.scrollIntoView({ block: 'center' });
        const r = m.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, tag).catch(() => null);
      if (hotPt) {
        await page.mouse.click(hotPt.x, hotPt.y);
        added.push(tag);
        await sleep(250);
      }
      continue;
    }

    await page.mouse.click(inpPt.x, inpPt.y);
    await sleep(150);
    await page.keyboard.type(tag);
    await sleep(200);
    await page.keyboard.press('Enter').catch(() => {});
    await sleep(350);

    const after = await readTagCounter(page);
    if (after.count > before.count) {
      added.push(tag);
    } else {
      const hotPt = await page.evaluate((want) => {
        const items = [...document.querySelectorAll('.hot-tag-item')];
        const m = items.find((i) => (i.innerText || '').trim() === want);
        if (!m) return null;
        const r = m.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, tag).catch(() => null);
      if (hotPt) {
        await page.mouse.click(hotPt.x, hotPt.y);
        added.push(tag);
        await sleep(250);
      }
    }
  }
  return added;
}

async function applyAiDeclaration(page) {
  const res = await page.evaluate(() => {
    const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
    const candidates = [...document.querySelectorAll('label, span, div, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 60) return false;
      const t = norm(el.innerText);
      return t === '人工智能创作' || t === '由AI生成' || t === '含AI生成内容' || t.includes('人工智能生成');
    });
    if (!candidates.length) return { found: false };
    candidates.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const el = candidates[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { found: true, x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2 };
  }).catch(() => ({ found: false }));

  if (!res.found) return false;
  await page.mouse.click(res.x, res.y);
  await sleep(300);

  // DOM e.click() fallback
  await page.evaluate(() => {
    const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
    const candidates = [...document.querySelectorAll('label, span, div')].filter((el) => {
      const t = norm(el.innerText);
      return t === '人工智能创作' || t === '由AI生成' || t === '含AI生成内容';
    });
    if (candidates.length) {
      const el = candidates[0];
      const inp = el.querySelector('input') || el;
      if (!inp.checked) el.click();
    }
  }).catch(() => {});
  return true;
}

async function probeSubmitReady(page) {
  return page.evaluate(() => {
    const btn = [...document.querySelectorAll('button, [role="button"], span, div')].find((e) =>
      /^(提交投稿|立即投稿)$/.test((e.innerText || '').trim())
    );
    if (!btn) return { found: false, disabled: true };
    const disabled = Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(btn.className || '')));
    return { found: true, text: (btn.innerText || '').trim(), disabled };
  }).catch(() => ({ found: false, disabled: true }));
}

async function main() {
  const args = globalThis.__KIT_ARGS__ || parseArgs(process.argv.slice(2));
  const sub = SUBCOMMANDS.has(args._[0]) ? args._[0] : 'all';
  const wantHandOff =
    args.handoff === true ||
    args.handoff === 1 ||
    String(args.handoff) === '1' ||
    String(args.handoff).toLowerCase() === 'true';

  const videoFile = args.video ? path.resolve(String(args.video)) : '';
  const coverFile = args.cover ? path.resolve(String(args.cover)) : '';
  const cover16x9 = args['cover-16x9'] ? path.resolve(String(args['cover-16x9'])) : '';
  const bodyFile = args['body-file'] ? path.resolve(String(args['body-file'])) : '';
  const title = args.title ? String(args.title).trim() : '';
  const categoryHint = String(args.category_hint || args.category || cfg.hint('bilibili', 'category') || '').trim();
  const pageLabel = args['page-label'] ? String(args['page-label']).trim() : '';
  const keepPages = Boolean(args['keep-pages']);
  const force = Boolean(args.force);
  const noDeclare = Boolean(args['no-declare']);
  const rawContent = Boolean(args['raw-content']);
  const tags = parseTags(args);

  let bodyText = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
  if (!rawContent) {
    bodyText = dedupeLeadingTitle(bodyText, title);
    bodyText = toPlainContent(bodyText);
  } else {
    bodyText = dedupeLeadingTitle(bodyText, title).trim();
  }

  if (sub === 'all') {
    preflight({
      platform: 'bilibili',
      videoFile,
      title,
      bodyText,
      limits: { titleMax: 80, bodySoftMax: 2000 },
    });
  }

  const session = await drv.openSession({
    platform: 'bilibili',
    kind: 'video',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    page = await openUploadFrame(ctx, keepPages);

    if (sub === 'cover') {
      await uploadDualRatioCovers(page, ctx, coverFile, cover16x9 || coverFile);
    } else {
      await uploadVideoAndWaitExpand(page, videoFile, pageLabel, force);
      await fillTitleCategoryAndDesc(page, title, categoryHint, bodyText, force);
      if (!noDeclare && cfg.declareAi()) {
        await applyAiDeclaration(page);
      }
      if (coverFile || cover16x9) {
        await uploadDualRatioCovers(page, ctx, coverFile, cover16x9 || coverFile);
      }
      if (tags.length) {
        await fillTagsLast(page, tags);
      }
    }

    const submitProbe = await probeSubmitReady(page);
    const shotPath = await shot(page, `bilibili-${sub}-ready`);
    console.log(`[bilibili] ${sub} complete, stopped before Submit (${JSON.stringify(submitProbe)}). shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'bilibili',
      sub,
      url: await Promise.resolve(page.url()).catch(() => ''),
      tags,
      submitProbe,
      screenshot: shotPath,
      stoppedBeforePublish: true,
    });

    if (session.driver === 'ego') {
      console.log('spaceId : ' + session.spaceId);
      if (wantHandOff) await session.handOff();
      process.exitCode = 0;
    } else {
      process.exit(0);
    }
  } catch (err) {
    console.error(`[bilibili] error: ${err.message}`);
    if (page) await shot(page, `bilibili-${sub}-error`);
    writeResultFile(args, { ok: false, platform: 'bilibili', sub, error: err.message });
    process.exitCode = 1;
  } finally {
    if (session.driver === 'playwright' && session.browser) {
      await session.browser.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
