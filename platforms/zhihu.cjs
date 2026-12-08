#!/usr/bin/env node
'use strict';

/**
 * Zhihu Video (知乎视频) publish helper (stops before 发布; never clicks 发布).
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
const { setVideoFile, resolveOpenFileChooser } = require('../lib/bigfile-upload.cjs');

const SUBCOMMANDS = new Set(['cover']);
const BOOL_FLAGS = new Set(['force', 'no-declare', 'raw-content', 'handoff']);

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
    console.warn(`[zhihu] failed to write result-file: ${err.message}`);
  }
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

function splitBodyAndPureTagLines(bodyRaw, rawContent, title) {
  const deduped = dedupeLeadingTitle(bodyRaw, title);
  const bodyNorm = rawContent ? deduped.trim() : toPlainContent(deduped);
  const lines = bodyNorm.split('\n');
  const tagLine = lines.find((l) => /^\s*(#\S+\s*)+$/.test(l) && /#/.test(l)) || '';
  const keptLines = lines.filter((l) => !(/^\s*(#\S+\s*)+$/.test(l) && /#/.test(l)));
  const topicTags = [];
  if (tagLine) {
    for (const tok of tagLine.trim().split(/\s+/)) {
      const cleaned = tok.replace(/^#+/, '').replace(/#+$/, '').trim();
      if (cleaned && !topicTags.includes(cleaned)) topicTags.push(cleaned);
    }
  }
  return {
    bodyText: keptLines.join('\n').trim(),
    topicTags,
  };
}

async function clickOutside(page) {
  const pt = await page.evaluate(() => {
    const candidates = [
      { x: 24, y: 160 },
      { x: 24, y: 300 },
      { x: window.innerWidth - 28, y: 200 },
    ];
    for (const c of candidates) {
      if (c.x < 0 || c.y < 0 || c.x >= window.innerWidth || c.y >= window.innerHeight) continue;
      const hit = document.elementFromPoint(c.x, c.y);
      if (!hit) continue;
      const interactive = hit.closest('button, a, input, textarea, select, [role="button"], [role="option"], [contenteditable="true"]');
      if (!interactive) return c;
    }
    return null;
  }).catch(() => null);
  if (pt) {
    await page.mouse.click(pt.x, pt.y);
    await sleep(200);
  }
}

async function openVideoUploadPage(ctx, existingPages) {
  // Reuse an already-open /zvideo/upload-video tab, while protecting /creator tabs
  for (const p of existingPages) {
    const u = await Promise.resolve(p.url()).catch(() => '');
    if (u.includes('zhihu.com/zvideo/upload-video')) {
      return p;
    }
  }

  let creatorTab = null;
  for (const p of existingPages) {
    const u = await Promise.resolve(p.url()).catch(() => '');
    if (u.includes('zhihu.com/creator')) {
      creatorTab = p;
      break;
    }
  }

  // Open a fresh tab so existing /creator tab stays intact
  let workPage = await ctx.newPage().catch(() => null);
  if (!workPage) {
    workPage = creatorTab || existingPages[0];
  }

  if (creatorTab && workPage !== creatorTab) {
    const prevUrls = new Set(await Promise.all(existingPages.map((p) => Promise.resolve(p.url()).catch(() => ''))));
    const triggerPt = await creatorTab.evaluate(() => {
      const btns = [...document.querySelectorAll('a, button, div, span')].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 16 && r.height < 64 && /^发视频$/.test((el.innerText || '').trim());
      });
      if (!btns.length) return null;
      const r = btns[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);

    if (triggerPt) {
      await creatorTab.mouse.click(triggerPt.x, triggerPt.y).catch(() => {});
      await sleep(1200);
      const afterPages = await Promise.resolve(ctx.pages());
      for (const p of afterPages) {
        const u = await Promise.resolve(p.url()).catch(() => '');
        if (u.includes('upload-video') && !prevUrls.has(u)) {
          return p;
        }
      }
    }
  }

  await workPage.goto('https://www.zhihu.com/zvideo/upload-video', { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  const curUrl = await Promise.resolve(workPage.url()).catch(() => '');
  if (/signin|login/i.test(curUrl)) {
    throw new Error('Zhihu login required. Please log in / scan QR in the browser window.');
  }
  return workPage;
}

async function uploadVideoFile(page, videoFile, force) {
  if (!videoFile || !fs.existsSync(videoFile)) {
    throw new Error(`Video file not found: ${videoFile}`);
  }

  const alreadyLoaded = await page.evaluate(() => {
    const hasTitle = Boolean(document.querySelector('input[placeholder*="标题"], textarea[placeholder*="标题"]'));
    const txt = document.body.innerText || '';
    return hasTitle && /重新上传|更换视频|上传完成|已上传/.test(txt);
  }).catch(() => false);

  if (alreadyLoaded && !force) {
    console.log('[zhihu] video already present and --force not passed; skipping video re-upload.');
    return;
  }

  const inputSel = await waitFor(
    async () =>
      page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const vid = inputs.find((i) => /video|mp4|mov/i.test(i.accept || '')) || inputs[0];
        if (!vid) return null;
        vid.setAttribute('data-pk-zh-video', '1');
        return 'input[data-pk-zh-video="1"]';
      }).catch(() => null),
    { timeout: 25_000, step: 400, label: 'zhihu video file input' }
  );

  if (inputSel) {
    await setVideoFile(page, inputSel, videoFile);
  } else {
    const triggerPt = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button, [role="button"], div, span')].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 20 && /选择视频|上传视频|点击上传/.test((el.innerText || '').trim());
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (!triggerPt) throw new Error('Zhihu video upload input not found.');
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
    await page.mouse.click(triggerPt.x, triggerPt.y);
    const chooser = await chooserPromise;
    await resolveOpenFileChooser(page, chooser, videoFile);
  }

  console.log('[zhihu] waiting for video upload / transcode form...');
  await waitFor(
    async () => {
      const u = await Promise.resolve(page.url()).catch(() => '');
      if (/signin|login/i.test(u)) throw new Error('Redirected to login during video upload.');
      const ready = await page.evaluate(() => {
        const hasTitle = Boolean(document.querySelector('input[placeholder*="标题"], textarea[placeholder*="标题"]'));
        const txt = document.body.innerText || '';
        const uploading = /正在上传|上传中\s*\d+%/i.test(txt);
        return hasTitle && !uploading;
      }).catch(() => false);
      return ready || null;
    },
    { timeout: 300_000, step: 1500, label: 'zhihu video form ready' }
  );
}

async function fillTitleAndDesc(page, title, bodyText, force) {
  if (title) {
    const titleSel = 'input[placeholder*="标题"], textarea[placeholder*="标题"]';
    await waitFor(
      async () => page.evaluate((s) => Boolean(document.querySelector(s)), titleSel).catch(() => false),
      { timeout: 20_000, step: 400, label: 'zhihu video title input' }
    );
    const curTitle = await page.evaluate((s) => (document.querySelector(s)?.value || '').trim(), titleSel).catch(() => '');
    if (curTitle && !force) {
      throw new Error(`Existing Zhihu video title ("${curTitle}"). Pass --force to overwrite.`);
    }
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (el) el.scrollIntoView({ block: 'center' });
    }, titleSel);
    await page.fill(titleSel, title);
    await humanDelay(200, 400);
  }

  if (bodyText) {
    const descPt = await waitFor(
      async () =>
        page.evaluate(() => {
          const el =
            document.querySelector('textarea[placeholder*="简介"], textarea[placeholder*="描述"]') ||
            document.querySelector('[contenteditable="true"]');
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          const len = ((el.value !== undefined ? el.value : el.innerText) || '').trim().length;
          return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(20, r.height / 2), len };
        }).catch(() => null),
      { timeout: 15_000, step: 400, label: 'zhihu video description field' }
    ).catch(() => null);

    if (descPt) {
      if (descPt.len > 10 && !force) {
        throw new Error(`Existing Zhihu video description found (len=${descPt.len}). Pass --force to overwrite.`);
      }
      await page.mouse.click(descPt.x, descPt.y);
      if (force && descPt.len > 0) {
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await sleep(150);
      }
      await fillLongText(page, bodyText, {
        readLength: () =>
          page.evaluate(() => {
            const el =
              document.querySelector('textarea[placeholder*="简介"], textarea[placeholder*="描述"]') ||
              document.querySelector('[contenteditable="true"]');
            return ((el?.value !== undefined ? el.value : el?.innerText) || '').trim().length;
          }),
      });
      await clickOutside(page);
    }
  }
}

async function fillTopics(page, topicTags) {
  if (!topicTags.length) return [];
  const added = [];
  for (const tag of topicTags.slice(0, 5)) {
    const inpPt = await page.evaluate(() => {
      const inp =
        document.querySelector('input[placeholder*="话题"], input[placeholder*="标签"]') ||
        [...document.querySelectorAll('button, span, div')].find((e) =>
          /^(添加话题|绑定话题|\+\s*话题)$/.test((e.innerText || '').trim())
        );
      if (!inp) return null;
      inp.scrollIntoView({ block: 'center' });
      const r = inp.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, tagName: inp.tagName };
    }).catch(() => null);

    if (!inpPt) break;
    await page.mouse.click(inpPt.x, inpPt.y);
    await sleep(250);
    await page.keyboard.type(tag);
    await sleep(600);

    const optPt = await page.evaluate((want) => {
      const opts = [...document.querySelectorAll('[role="option"], [class*="Topic"] li, [class*="suggest"] div, [class*="Menu"] div')].filter(
        (el) => {
          const r = el.getBoundingClientRect();
          if (r.width < 24 || r.height < 18 || r.height > 64) return false;
          const t = (el.innerText || '').trim();
          return t && !t.includes('添加话题');
        }
      );
      if (!opts.length) return null;
      const match =
        opts.find((o) => (o.innerText || '').trim().split('\n')[0] === want) ||
        opts.find((o) => (o.innerText || '').includes(want)) ||
        opts[0];
      const r = match.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, tag).catch(() => null);

    if (optPt) {
      await page.mouse.click(optPt.x, optPt.y);
    } else {
      await page.keyboard.press('Enter').catch(() => {});
    }
    await sleep(300);

    // Verify tag was not overwritten by hot-topic autosuggest; repair if input retains leftover text
    const leftover = await page.evaluate(() => {
      const inp = document.querySelector('input[placeholder*="话题"], input[placeholder*="标签"]');
      return (inp?.value || '').trim();
    }).catch(() => '');
    if (leftover && leftover !== tag) {
      await page.mouse.click(inpPt.x, inpPt.y);
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await page.keyboard.type(tag);
      await page.keyboard.press('Enter').catch(() => {});
      await sleep(250);
    }

    added.push(tag);
    await clickOutside(page);
  }
  return added;
}

async function selectField(page, fieldName) {
  if (!fieldName) return { skipped: true };

  const triggerPt = await page.evaluate(() => {
    const labels = [...document.querySelectorAll('div, label, span')].filter((el) =>
      (el.innerText || '').includes('所属领域')
    );
    for (const lbl of labels) {
      const row = lbl.closest('div[class*="Field"], div[class*="Row"], form > div') || lbl.parentElement;
      const target =
        row?.querySelector('button, [role="combobox"], [class*="Select"], input') || lbl;
      target.scrollIntoView({ block: 'center' });
      const r = target.getBoundingClientRect();
      if (r.width > 20 && r.height > 16) {
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    }
    return null;
  }).catch(() => null);

  if (!triggerPt) {
    console.warn(`[zhihu] "所属领域" control not found for field "${fieldName}".`);
    return { ok: false, reason: 'field_control_not_found' };
  }

  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(450);

  const optPt = await page.evaluate((want) => {
    const opts = [...document.querySelectorAll('[role="option"], li, button, div, span')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 56) return false;
      const t = (el.innerText || '').trim();
      return t === want || t.includes(want);
    });
    if (!opts.length) return null;
    opts.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
    const el = opts[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, fieldName).catch(() => null);

  if (optPt) {
    await page.mouse.click(optPt.x, optPt.y);
    await sleep(300);
    await clickOutside(page);
    return { ok: true, field: fieldName };
  }

  await clickOutside(page);
  return { ok: false, reason: 'field_option_not_found' };
}

async function applyAiDeclaration(page) {
  const pt = await page.evaluate(() => {
    const els = [...document.querySelectorAll('label, span, div, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 64) return false;
      const t = (el.innerText || '').replace(/\s+/g, '').trim();
      return t.includes('含AI生成内容') || t.includes('AI生成') || t.includes('创作声明');
    });
    if (!els.length) return null;
    els.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const el = els[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!pt) return false;
  await page.mouse.click(pt.x, pt.y);
  await sleep(450);

  const subPt = await page.evaluate(() => {
    const els = [...document.querySelectorAll('label, span, div, li')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 56) return false;
      const t = (el.innerText || '').replace(/\s+/g, '').trim();
      return t === '含AI生成内容' || t === '内容由AI生成' || t === '包含AI生成内容';
    });
    if (!els.length) return null;
    els.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
    const r = els[0].getBoundingClientRect();
    return { x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2 };
  }).catch(() => null);

  if (subPt) {
    await page.mouse.click(subPt.x, subPt.y);
    await sleep(300);
  }

  const confirmPt = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 30 && r.height > 20 && /^(确定|确认|完成)$/.test((b.innerText || '').trim());
    });
    if (!btns.length) return null;
    const b = btns[btns.length - 1];
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (confirmPt) {
    await page.mouse.click(confirmPt.x, confirmPt.y);
    await sleep(300);
  }
  return true;
}

async function uploadCover(page, coverPath) {
  if (!coverPath) return { skipped: true };
  if (!fs.existsSync(coverPath)) throw new Error(`Cover file not found: ${coverPath}`);

  const triggerPt = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button, [role="button"], div, span')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.width > 240 || r.height > 72) return false;
      return /^(上传封面|修改封面|设置封面|更换封面)$/.test((el.innerText || '').trim());
    });
    if (!btns.length) return null;
    const el = btns[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!triggerPt) return { ok: false, reason: 'cover_trigger_not_found' };

  const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
  await page.mouse.click(triggerPt.x, triggerPt.y);
  const chooser = await chooserPromise;
  if (chooser) {
    await chooser.setFiles(coverPath);
    await sleep(1200);
  } else {
    const coverInputSel = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      const img = inputs.find((i) => /image/i.test(i.accept || ''));
      if (!img) return null;
      img.setAttribute('data-pk-zh-cover', '1');
      return 'input[data-pk-zh-cover="1"]';
    }).catch(() => null);
    if (coverInputSel) {
      await page.setInputFiles(coverInputSel, coverPath);
      await sleep(1200);
    }
  }

  const donePt = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 30 && r.height > 20 && /^(完成|确定|保存)$/.test((b.innerText || '').trim());
    });
    if (!btns.length) return null;
    const r = btns[btns.length - 1].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);
  if (donePt) {
    await page.mouse.click(donePt.x, donePt.y);
    await sleep(450);
  }
  return { ok: true };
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
  const bodyFile = args['body-file'] ? path.resolve(String(args['body-file'])) : '';
  const title = args.title ? String(args.title).trim() : '';
  const field = args.field ? String(args.field).trim() : cfg.hint('zhihu', 'field') || '';
  const force = Boolean(args.force);
  const noDeclare = Boolean(args['no-declare']);
  const rawContent = Boolean(args['raw-content']);

  const bodyRaw = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
  const { bodyText, topicTags } = splitBodyAndPureTagLines(bodyRaw, rawContent, title);

  if (sub === 'all') {
    preflight({
      platform: 'zhihu',
      videoFile,
      title,
      bodyText,
      limits: { titleMax: 100, bodySoftMax: 2000 },
    });
  }

  const session = await drv.openSession({
    platform: 'zhihu',
    kind: 'video',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    const existingPages = await Promise.resolve(ctx.pages());
    page = await openVideoUploadPage(ctx, existingPages);

    if (sub === 'cover') {
      await uploadCover(page, coverFile);
    } else {
      await uploadVideoFile(page, videoFile, force);
      await fillTitleAndDesc(page, title, bodyText, force);
      if (topicTags.length) await fillTopics(page, topicTags);
      if (field) await selectField(page, field);
      if (!noDeclare && cfg.declareAi()) await applyAiDeclaration(page);
      if (coverFile) await uploadCover(page, coverFile);
    }

    const shotPath = await shot(page, `zhihu-${sub}-ready`);
    console.log(`[zhihu] ${sub} complete, stopped before Publish. shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'zhihu',
      sub,
      url: await Promise.resolve(page.url()).catch(() => ''),
      topics: topicTags,
      field: field || null,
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
    console.error(`[zhihu] error: ${err.message}`);
    if (page) await shot(page, `zhihu-${sub}-error`);
    writeResultFile(args, { ok: false, platform: 'zhihu', sub, error: err.message });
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
