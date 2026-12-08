#!/usr/bin/env node
'use strict';

/**
 * Douyin Creator Platform (image-text + video) subcommand driver.
 * Stops before Publish; never clicks Publish or Schedule Submit.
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
const { selectTopics, repairTail, TOPIC_MAX } = require('../lib/douyin-topics.cjs');
const { selectMusic, closeMusicPanel } = require('../lib/douyin-music.cjs');
const { selectAlbum } = require('../lib/douyin-album.cjs');

const MAX_IMAGES = 35;
const SUBCOMMANDS = new Set(['open', 'upload', 'fill', 'cover', 'music', 'collect', 'shot']);
const BOOL_FLAGS = new Set(['force', 'handoff', 'no-declare', 'raw-content']);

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
    console.warn(`[douyin] failed to write result-file: ${err.message}`);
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

function splitBodyAndTopics(bodyText, topicsArg) {
  const rawTopics = [];
  if (topicsArg) {
    for (const t of String(topicsArg).split(/[,，\s]+/)) {
      const cleaned = t.replace(/^#/, '').trim();
      if (cleaned) rawTopics.push(cleaned);
    }
  }
  const lines = String(bodyText || '').split('\n');
  const keptLines = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(#\S+(\s+#\S+)*)$/.test(trimmed)) {
      for (const tok of trimmed.split(/\s+/)) {
        const name = tok.replace(/^#/, '').trim();
        if (name && !rawTopics.includes(name)) rawTopics.push(name);
      }
    } else {
      keptLines.push(line);
    }
  }
  return {
    bodyOnly: keptLines.join('\n').trim(),
    topics: rawTopics.slice(0, TOPIC_MAX),
  };
}

function listImages(mediaDir, countArg) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  const files = fs
    .readdirSync(mediaDir)
    .filter((f) => /^img-\d+\.(png|jpe?g|webp)$/i.test(f))
    .sort((a, b) => {
      const na = Number((a.match(/\d+/) || [0])[0]);
      const nb = Number((b.match(/\d+/) || [0])[0]);
      return na - nb || a.localeCompare(b);
    })
    .slice(0, MAX_IMAGES)
    .map((f) => path.join(mediaDir, f));
  const limit = Number(countArg) > 0 ? Math.min(MAX_IMAGES, Number(countArg)) : files.length;
  return files.slice(0, limit);
}

async function clearModalMask(page) {
  await waitFor(
    async () => {
      const blocking = await page.evaluate(() => {
        const mask = document.querySelector('.semi-modal-mask.animate-hide, .semi-modal-mask');
        if (!mask) return false;
        const cs = getComputedStyle(mask);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity || '1') > 0.05;
      }).catch(() => false);
      return !blocking;
    },
    { timeout: 6000, step: 200, label: 'modal mask clear' }
  ).catch(() => {});
}

async function openAndSelectTab(page, kind) {
  const targetUrl = 'https://creator.douyin.com/creator-micro/content/upload';
  const curUrl = await Promise.resolve(page.url()).catch(() => '');
  if (!curUrl.includes('creator.douyin.com/creator-micro/content/upload')) {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await sleep(1800);
  }

  const afterNav = await Promise.resolve(page.url()).catch(() => '');
  if (/login|passport|sso/i.test(afterNav)) {
    throw new Error('Douyin login required. Please log in / scan QR in the browser window.');
  }

  const wantLabel = kind === 'image' ? '发布图文' : '发布视频';
  const pt = await waitFor(
    async () => {
      const res = await page.evaluate((lbl) => {
        const els = [...document.querySelectorAll('div, span, a, li')].filter((e) => {
          if (e.tagName === 'BUTTON') return false;
          const r = e.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.height > 64) return false;
          return (e.innerText || '').trim() === lbl;
        });
        if (!els.length) return null;
        els.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
        const el = els[0];
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, wantLabel).catch(() => null);
      return res;
    },
    { timeout: 25_000, step: 400, label: `douyin tab "${wantLabel}"` }
  );

  await page.mouse.click(pt.x, pt.y);
  await sleep(1000);
  return true;
}

async function countUploadedImages(page) {
  return page.evaluate(() => {
    const thumbs = [...document.querySelectorAll('img')].filter((img) => {
      const src = img.getAttribute('src') || '';
      const r = img.getBoundingClientRect();
      if (r.width < 36 || r.height < 36) return false;
      return src.startsWith('blob:') || src.includes('byteimg.com') || src.includes('douyinpic.com');
    });
    return thumbs.length;
  }).catch(() => 0);
}

async function ensureImages(page, files) {
  const beforeCount = await countUploadedImages(page);
  if (beforeCount >= files.length) {
    return { ok: true, count: beforeCount, reuploaded: false };
  }

  console.log(`[douyin] upload images missing (${beforeCount}/${files.length}), uploading batch...`);
  const inputSel = await waitFor(
    async () => {
      const sel = await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const imgInput =
          inputs.find((i) => /image/i.test(i.accept || '')) ||
          inputs.find((i) => i.multiple) ||
          inputs[0];
        if (!imgInput) return null;
        imgInput.setAttribute('data-pk-dy-img', '1');
        return 'input[data-pk-dy-img="1"]';
      }).catch(() => null);
      return sel;
    },
    { timeout: 20_000, step: 400, label: 'douyin image file input' }
  );

  for (let idx = 0; idx < files.length; idx++) {
    const file = files[idx];
    const targetCount = Math.max(beforeCount, idx + 1);
    await page.setInputFiles(inputSel, file);
    await waitFor(
      async () => {
        const cur = await countUploadedImages(page);
        return cur >= targetCount ? cur : null;
      },
      { timeout: 30_000, step: 350, label: `douyin image ${idx + 1}/${files.length}` }
    );
    await sleep(200);
  }

  const finalCount = await countUploadedImages(page);
  if (finalCount < files.length) {
    throw new Error(`Douyin image upload incomplete: ${finalCount}/${files.length}`);
  }
  return { ok: true, count: finalCount, reuploaded: true };
}

async function uploadVideoAndWaitTranscode(page, videoPath) {
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const inputSel = await waitFor(
    async () => {
      return page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const vid = inputs.find((i) => /video|mp4|mov/i.test(i.accept || '')) || inputs[0];
        if (!vid) return null;
        vid.setAttribute('data-pk-dy-video', '1');
        return 'input[data-pk-dy-video="1"]';
      }).catch(() => null);
    },
    { timeout: 20_000, step: 400, label: 'douyin video file input' }
  );

  await setVideoFile(page, inputSel, videoPath);
  console.log('[douyin] video selected; polling upload/transcode up to 300s...');

  let stableReadyTicks = 0;
  await waitFor(
    async () => {
      const u = await Promise.resolve(page.url()).catch(() => '');
      if (/login|passport/i.test(u)) {
        throw new Error('Redirected to login during video upload.');
      }
      const st = await page.evaluate(() => {
        const txt = document.body.innerText || '';
        const hasTitle = Boolean(document.querySelector('input[placeholder*="作品标题"]'));
        const uploading = /上传中|转码中|正在处理|%\s*$/m.test(txt) && !/重新上传/.test(txt);
        const readySignal = /重新上传|更换视频|高清转码完成/.test(txt) || (hasTitle && !/请先上传视频/.test(txt));
        return { readySignal, uploading, hasTitle };
      }).catch(() => ({ readySignal: false, uploading: true, hasTitle: false }));

      if (st.readySignal && !st.uploading) {
        stableReadyTicks++;
      } else {
        stableReadyTicks = 0;
      }
      return stableReadyTicks >= 3 ? st : null;
    },
    { timeout: 300_000, step: 1500, label: 'douyin video transcode complete (3 ticks)' }
  );

  console.log('[douyin] video upload/transcode confirmed.');
}

async function fillTitleAndBody(page, title, bodyText, opts = {}) {
  const force = Boolean(opts.force);

  if (title) {
    const titleSel = 'input[placeholder*="作品标题"]';
    await waitFor(
      async () => page.evaluate((s) => Boolean(document.querySelector(s)), titleSel).catch(() => false),
      { timeout: 25_000, step: 400, label: 'douyin title input' }
    );
    const curTitle = await page
      .evaluate((s) => (document.querySelector(s)?.value || '').trim(), titleSel)
      .catch(() => '');
    if (curTitle && !force) {
      throw new Error(`Existing Douyin title found ("${curTitle}"). Pass --force to overwrite.`);
    }
    await page.fill(titleSel, title);
    await sleep(250);
    const readBack = await page
      .evaluate((s) => (document.querySelector(s)?.value || '').trim(), titleSel)
      .catch(() => '');
    if (!readBack) {
      const pt = await page.evaluate((s) => {
        const el = document.querySelector(s);
        if (!el) return null;
        el.scrollIntoView({ block: 'center' });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }, titleSel);
      if (pt) {
        await page.mouse.click(pt.x, pt.y);
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.insertText(title);
      }
    }
  }

  if (bodyText) {
    const edBox = await waitFor(
      async () =>
        page.evaluate(() => {
          const ed =
            document.querySelector('.zone-container[contenteditable="true"]') ||
            document.querySelector('.ProseMirror[contenteditable="true"]') ||
            document.querySelector('[contenteditable="true"]');
          if (!ed) return null;
          ed.scrollIntoView({ block: 'center' });
          const r = ed.getBoundingClientRect();
          return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(20, r.height / 2), len: (ed.innerText || '').trim().length };
        }).catch(() => null),
      { timeout: 20_000, step: 400, label: 'douyin body editor' }
    );

    if (edBox.len > 10 && !force) {
      throw new Error(`Existing Douyin body found (len=${edBox.len}). Pass --force to overwrite.`);
    }

    await page.mouse.click(edBox.x, edBox.y);
    if (force && edBox.len > 0) {
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(200);
    }

    await fillLongText(page, bodyText, {
      readLength: () =>
        page.evaluate(() => {
          const ed =
            document.querySelector('.zone-container[contenteditable="true"]') ||
            document.querySelector('.ProseMirror[contenteditable="true"]') ||
            document.querySelector('[contenteditable="true"]');
          return (ed?.innerText || '').trim().length;
        }),
    });
    await humanDelay(250, 450);
  }
}

async function closeCoverEditor(page) {
  for (let i = 0; i < 3; i++) {
    const pt = await page.evaluate(() => {
      const modals = [...document.querySelectorAll('.semi-modal, [role="dialog"]')].filter((m) => {
        const r = m.getBoundingClientRect();
        return r.width > 100 && r.height > 100;
      });
      if (!modals.length) return null;
      const m = modals[modals.length - 1];
      const btn =
        m.querySelector('.semi-modal-close, button[aria-label="close"]') ||
        [...m.querySelectorAll('button, [role="button"]')].find((b) =>
          /^(取消|关闭|×|✕)$/.test((b.innerText || '').trim())
        );
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (!pt) break;
    await page.mouse.click(pt.x, pt.y);
    await sleep(300);
  }
  await page.keyboard.press('Escape').catch(() => {});
  await clearModalMask(page);
}

async function setVideoCovers(page, verticalPath, horizontalPath) {
  if (!verticalPath && !horizontalPath) return { skipped: true };

  const triggerPt = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('div, span, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.width > 240 || r.height > 80) return false;
      return /^(选择封面|编辑封面|设置封面|修改封面)$/.test((el.innerText || '').trim());
    });
    if (!btns.length) return null;
    const el = btns[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!triggerPt) {
    console.warn('[douyin] cover trigger button not found; skipping cover setup.');
    return { skipped: true };
  }

  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(800);

  try {
    const modalFound = await waitFor(
      async () =>
        page.evaluate(() => {
          const modals = [...document.querySelectorAll('.semi-modal, [role="dialog"]')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 100;
          });
          return modals.length > 0;
        }).catch(() => false),
      { timeout: 8000, step: 300, label: 'visible cover modal' }
    ).catch(() => false);

    if (!modalFound) {
      console.warn('[douyin] cover modal did not appear; continuing.');
      return { ok: false, reason: 'modal_not_visible' };
    }

    const uploadPairs = [
      { label: 'vertical', file: verticalPath, tabHint: '竖封面' },
      { label: 'horizontal', file: horizontalPath, tabHint: '横封面' },
    ];

    for (const pair of uploadPairs) {
      if (!pair.file || !fs.existsSync(pair.file)) continue;
      try {
        const tabPt = await page.evaluate((hint) => {
          const modals = [...document.querySelectorAll('.semi-modal, [role="dialog"]')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 100;
          });
          const modal = modals[modals.length - 1];
          if (!modal) return null;
          const tab = [...modal.querySelectorAll('div, span, button')].find((e) =>
            (e.innerText || '').includes(hint)
          );
          if (!tab) return null;
          const r = tab.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, pair.tabHint).catch(() => null);
        if (tabPt) {
          await page.mouse.click(tabPt.x, tabPt.y);
          await sleep(400);
        }

        const upSel = await page.evaluate(() => {
          const modals = [...document.querySelectorAll('.semi-modal, [role="dialog"]')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 100;
          });
          const scope = modals[modals.length - 1] || document;
          const inp = [...scope.querySelectorAll('input[type="file"]')].find((i) =>
            /image/i.test(i.accept || '') || !i.accept
          );
          if (!inp) return null;
          inp.setAttribute('data-pk-dy-cover', '1');
          return 'input[data-pk-dy-cover="1"]';
        }).catch(() => null);

        if (upSel) {
          await page.setInputFiles(upSel, pair.file);
          await sleep(1500);
        }

        const stepNextPt = await page.evaluate(() => {
          const modals = [...document.querySelectorAll('.semi-modal, [role="dialog"]')].filter((m) => {
            const r = m.getBoundingClientRect();
            return r.width > 100 && r.height > 100;
          });
          const modal = modals[modals.length - 1];
          if (!modal) return null;
          const btn = [...modal.querySelectorAll('button, [role="button"]')].find((b) =>
            /^(完成|确定|下一步|保存)$/.test((b.innerText || '').trim())
          );
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
        }).catch(() => null);
        if (stepNextPt) {
          await page.mouse.click(stepNextPt.x, stepNextPt.y);
          await sleep(500);
        }
      } catch (err) {
        console.warn(`[douyin] non-fatal ${pair.label} cover upload issue: ${err.message}`);
      }
    }

    return { ok: true };
  } catch (err) {
    console.warn(`[douyin] non-fatal cover step warning: ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    await closeCoverEditor(page);
  }
}

async function applyAiDeclaration(page) {
  for (let round = 0; round < 6; round++) {
    const done = await page.evaluate(() => {
      const text = document.body.innerText || '';
      if (!/内容声明|自主声明|AI生成|人工智能/.test(text)) return { status: 'absent' };
      const checked = [...document.querySelectorAll('input[type="checkbox"], input[type="radio"]')].some((inp) => {
        if (!inp.checked) return false;
        const lbl = (inp.closest('label')?.innerText || '').trim();
        return /AI|人工智能/.test(lbl);
      });
      if (checked) return { status: 'checked' };

      const target = [...document.querySelectorAll('label, span, div')].find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.height > 54) return false;
        const t = (el.innerText || '').trim();
        return /^(内容由AI生成|包含AI生成|人工智能生成|AI生成)$/.test(t) || /包含\s*AI\s*生成/.test(t);
      });
      if (target) {
        target.scrollIntoView({ block: 'center' });
        const r = target.getBoundingClientRect();
        return { status: 'click', x: r.left + Math.min(18, r.width / 2), y: r.top + r.height / 2 };
      }

      const declTrigger = [...document.querySelectorAll('div, span, button')].find((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.height > 60) return false;
        return /^(添加内容声明|内容声明|自主声明)$/.test((el.innerText || '').trim());
      });
      if (declTrigger) {
        declTrigger.scrollIntoView({ block: 'center' });
        const r = declTrigger.getBoundingClientRect();
        return { status: 'open', x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      return { status: 'waiting' };
    }).catch(() => ({ status: 'waiting' }));

    if (done.status === 'checked' || done.status === 'absent') {
      await clearModalMask(page);
      return done.status;
    }
    if (done.status === 'open' || done.status === 'click') {
      await page.mouse.click(done.x, done.y);
      await sleep(500);
      await clearModalMask(page);
    } else {
      await sleep(400);
    }
  }
  await clearModalMask(page);
  return 'timeout';
}

async function main() {
  const args = globalThis.__KIT_ARGS__ || parseArgs(process.argv.slice(2));
  const sub = SUBCOMMANDS.has(args._[0]) ? args._[0] : 'all';
  const kind = args.kind === 'video' ? 'video' : 'image';
  const wantHandOff =
    args.handoff === true ||
    args.handoff === 1 ||
    String(args.handoff) === '1' ||
    String(args.handoff).toLowerCase() === 'true';

  const mediaDir = args.media ? path.resolve(String(args.media)) : '';
  const videoFile = args.file || args.video ? path.resolve(String(args.file || args.video)) : '';
  const bodyFile = args['body-file'] ? path.resolve(String(args['body-file'])) : '';
  const title = args.title ? String(args.title).trim() : '';
  const countArg = args.count ? Number(args.count) : 0;
  const album = args.album ? String(args.album).trim() : cfg.hint('douyin', 'album') || '';
  const music = args.music ? String(args.music).trim() : '';
  const verticalCover = args.vertical ? path.resolve(String(args.vertical)) : '';
  const horizontalCover = args.horizontal ? path.resolve(String(args.horizontal)) : '';
  const rawContent = Boolean(args['raw-content']);
  const force = Boolean(args.force);
  const noDeclare = Boolean(args['no-declare']);

  let bodyRaw = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
  let bodyProcessed = rawContent ? dedupeLeadingTitle(bodyRaw, title) : toPlainContent(dedupeLeadingTitle(bodyRaw, title));
  const { bodyOnly, topics } = splitBodyAndTopics(bodyProcessed, args.topics);
  const images = kind === 'image' && mediaDir ? listImages(mediaDir, countArg) : [];

  if (sub === 'fill' || sub === 'all') {
    preflight({
      platform: 'douyin',
      mediaDir: kind === 'image' ? mediaDir : '',
      declaredCount: kind === 'image' ? (countArg || images.length) : 0,
      videoFile: kind === 'video' ? videoFile : '',
      title,
      bodyText: bodyOnly || bodyProcessed,
      limits: { titleMax: 30, bodySoftMax: 1000 },
    });
  }

  const session = await drv.openSession({
    platform: 'douyin',
    kind,
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    const pages = await Promise.resolve(ctx.pages());
    for (const p of pages) {
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (u.includes('creator.douyin.com')) {
        page = p;
        break;
      }
    }
    if (!page) {
      page = pages[0] || (await ctx.newPage());
    }

    if (sub === 'shot') {
      const shotPath = await shot(page, `douyin-${kind}-shot`);
      writeResultFile(args, { ok: true, platform: 'douyin', sub, kind, screenshot: shotPath });
      if (session.driver === 'ego') {
        console.log('spaceId : ' + session.spaceId);
        if (wantHandOff) await session.handOff();
        process.exitCode = 0;
      } else process.exit(0);
      return;
    }

    if (sub === 'open' || sub === 'upload' || sub === 'all') {
      await openAndSelectTab(page, kind);
    }

    if (sub === 'upload' || sub === 'all') {
      if (kind === 'image') {
        if (!images.length) throw new Error('No images found in --media directory.');
        await ensureImages(page, images);
      } else {
        await uploadVideoAndWaitTranscode(page, videoFile);
      }
    }

    if (sub === 'fill' || sub === 'all') {
      await fillTitleAndBody(page, title, bodyOnly, { force });
      if (topics.length) {
        await selectTopics(page, topics);
        await repairTail(page, topics);
      }
      if (kind === 'image' && images.length) {
        await ensureImages(page, images);
      }
      if (!noDeclare && cfg.declareAi()) {
        await applyAiDeclaration(page);
      }
    }

    if (sub === 'cover' || (sub === 'all' && kind === 'video' && (verticalCover || horizontalCover))) {
      await setVideoCovers(page, verticalCover, horizontalCover);
    }

    if (sub === 'music' || (sub === 'all' && kind === 'image' && music)) {
      const musicRes = await selectMusic(page, music);
      if (!musicRes.ok) {
        console.warn(`[douyin] music selection warning: ${JSON.stringify(musicRes)}`);
      }
      await closeMusicPanel(page);
    }

    if (sub === 'collect' || (sub === 'all' && album)) {
      await selectAlbum(page, album);
    }

    const shotPath = await shot(page, `douyin-${kind}-${sub}-ready`);
    console.log(`[douyin] ${sub} (${kind}) complete, stopped before Publish. shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'douyin',
      sub,
      kind,
      url: await Promise.resolve(page.url()).catch(() => ''),
      images: images.length,
      topics,
      album: album || null,
      music: music || null,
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
    console.error(`[douyin] error: ${err.message}`);
    if (page) await shot(page, `douyin-${kind}-${sub}-error`);
    writeResultFile(args, { ok: false, platform: 'douyin', sub, kind, error: err.message });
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
