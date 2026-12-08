#!/usr/bin/env node
'use strict';

/**
 * Zhihu Pin (image + short text) publish helper (draft/preview only; never clicks Publish).
 * Dual-driver compatible (playwright + ego).
 */

const fs = require('fs');
const path = require('path');

const drv = require('../lib/driver.cjs');
const cfg = require('../lib/config.cjs');
const { sleep, waitFor, humanDelay, fillLongText } = require('../lib/wait.cjs');
const { shot } = require('../lib/shot.cjs');
const { preflight } = require('../lib/preflight.cjs');
const { decideUploadAction, isStalled } = require('../lib/zhihu-upload-gate.cjs');

const BOOL_FLAGS = new Set([
  'force',
  'title-in-body',
  'manual-images',
  'raw-content',
  'handoff',
]);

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
    console.warn(`[zhihu-pin] failed to write result-file: ${err.message}`);
  }
}

async function closePageSafe(pg) {
  if (!pg) return;
  if (typeof pg.close === 'function') await pg.close().catch(() => {});
  else if (pg.__raw && typeof pg.__raw.close === 'function') await pg.__raw.close().catch(() => {});
}

function readImageSize(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), format: 'png' };
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let pos = 2;
      while (pos + 9 < buf.length) {
        if (buf[pos] !== 0xff) {
          pos++;
          continue;
        }
        const marker = buf[pos + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return {
            height: buf.readUInt16BE(pos + 5),
            width: buf.readUInt16BE(pos + 7),
            format: 'jpeg',
          };
        }
        const segLen = buf.readUInt16BE(pos + 2);
        if (segLen < 2) break;
        pos += 2 + segLen;
      }
    }
    if (buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8 ' && buf.length >= 30) {
        return {
          width: buf.readUInt16LE(26) & 0x3fff,
          height: buf.readUInt16LE(28) & 0x3fff,
          format: 'webp',
        };
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const b0 = buf[21], b1 = buf[22], b2 = buf[23], b3 = buf[24];
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h, format: 'webp' };
      }
      if (chunk === 'VP8X' && buf.length >= 30) {
        const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        return { width: w, height: h, format: 'webp' };
      }
    }
  } catch {}
  return null;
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

function listImagesSorted(mediaDir, countArg) {
  if (!mediaDir || !fs.existsSync(mediaDir)) return [];
  const files = fs
    .readdirSync(mediaDir)
    .filter((f) => /^img-\d+\.(png|jpe?g|webp)$/i.test(f))
    .sort((a, b) => {
      const na = Number((a.match(/\d+/) || [0])[0]);
      const nb = Number((b.match(/\d+/) || [0])[0]);
      return na - nb || a.localeCompare(b);
    })
    .map((f) => path.join(mediaDir, f));
  const limit = Number(countArg) > 0 ? Number(countArg) : files.length;
  return files.slice(0, limit);
}

async function dismissPopovers(page) {
  await page.keyboard.press('Escape').catch(() => {});
  const focused = await page.evaluate(() => {
    const t = document.querySelector('textarea[name="title"], input[placeholder*="标题"]');
    if (t) {
      t.focus();
      return true;
    }
    if (document.activeElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
    return false;
  }).catch(() => false);
  await sleep(180);
  if (!focused) {
    await page.keyboard.press('Escape').catch(() => {});
  }
}

async function activateEditor(page) {
  const selectors = [
    '.PinEditor-editor [contenteditable="true"]',
    '.public-DraftEditor-content[contenteditable="true"]',
    '[contenteditable="true"][role="textbox"]',
    '[contenteditable="true"]',
  ];
  for (let round = 0; round < 3; round++) {
    const sel = selectors[round % selectors.length];
    const box = await page.evaluate((s) => {
      const els = [...document.querySelectorAll(s)].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 20;
      });
      if (!els.length) return null;
      const el = els[0];
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(24, r.height / 2) };
    }, sel).catch(() => null);
    if (box) {
      await page.mouse.click(box.x, box.y);
      await sleep(250);
      const activeOk = await page.evaluate(() => {
        const ae = document.activeElement;
        return Boolean(ae && (ae.isContentEditable || ae.getAttribute('contenteditable') === 'true'));
      }).catch(() => false);
      if (activeOk) return true;
    }
  }
  return false;
}

async function readEditorAndUploadState(page) {
  return page.evaluate(() => {
    const editor =
      document.querySelector('.PinEditor-editor [contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"]');
    const bodyText = (editor?.innerText || '').trim();
    const titleEl = document.querySelector('textarea[name="title"], input[placeholder*="标题"]');
    const titleVal = (titleEl?.value || '').trim();

    const thumbImgs = [...document.querySelectorAll('img')].filter((img) => {
      const src = img.getAttribute('src') || '';
      const r = img.getBoundingClientRect();
      if (r.width < 36 || r.height < 36) return false;
      return src.startsWith('blob:') || src.includes('zhimg.com');
    });
    const blobs = thumbImgs.filter((i) => (i.getAttribute('src') || '').startsWith('blob:')).length;
    const uploaded = thumbImgs.filter((i) => (i.getAttribute('src') || '').includes('zhimg.com')).length;

    let counter = uploaded;
    const countMatch = (document.body.innerText || '').match(/(?:已上传|已添加)\s*(\d+)\s*张|(\d+)\s*\/\s*\d+\s*张/);
    if (countMatch) {
      counter = Number(countMatch[1] || countMatch[2] || uploaded) || uploaded;
    }

    const progressing = Boolean(
      document.querySelector('[class*="uploading"], [class*="progress"], [role="progressbar"]')
    );
    return {
      bodyLen: bodyText.length,
      titleLen: titleVal.length,
      totalThumbs: thumbImgs.length,
      blobs,
      uploaded,
      counter: Math.max(counter, uploaded),
      uploading: progressing || blobs > 0,
    };
  }).catch(() => ({
    bodyLen: 0,
    titleLen: 0,
    totalThumbs: 0,
    blobs: 0,
    uploaded: 0,
    counter: 0,
    uploading: false,
  }));
}

async function clearUploadedImages(page) {
  for (let i = 0; i < 40; i++) {
    const delBtn = await page.evaluate(() => {
      const candidates = [
        ...document.querySelectorAll('button, [role="button"], span[class*="delete"], div[class*="remove"]'),
      ].filter((el) => {
        const cls = String(el.className || '');
        const aria = el.getAttribute('aria-label') || '';
        const txt = (el.innerText || '').trim();
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.width > 48 || r.height > 48) return false;
        const nearThumb = el.closest('[class*="Image"], [class*="Thumb"], [class*="Preview"], [class*="PinEditor"]');
        if (!nearThumb) return false;
        return /delete|remove|close/i.test(cls) || /删除|移除/.test(aria) || txt === '×';
      });
      if (!candidates.length) return null;
      const r = candidates[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (!delBtn) break;
    await page.mouse.click(delBtn.x, delBtn.y);
    await sleep(200);
  }
}

async function uploadImagesViaInput(page, files) {
  const inputSel = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('input[type="file"]')];
    const imgInput = inputs.find((i) => /image/i.test(i.accept || '')) || inputs[0];
    if (!imgInput) return null;
    imgInput.setAttribute('data-pk-pin-upload', '1');
    return 'input[data-pk-pin-upload="1"]';
  }).catch(() => null);

  if (inputSel) {
    await page.setInputFiles(inputSel, files);
    return true;
  }

  const triggerPt = await page.evaluate(() => {
    const btns = [...document.querySelectorAll('button, [role="button"], label')].filter((el) => {
      const aria = el.getAttribute('aria-label') || '';
      const txt = (el.innerText || '').trim();
      const r = el.getBoundingClientRect();
      return r.width > 12 && r.height > 12 && (/图片|上传图片/.test(aria) || /上传图片|^图片$/.test(txt));
    });
    if (!btns.length) return null;
    const r = btns[0].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!triggerPt) return false;
  const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
  await page.mouse.click(triggerPt.x, triggerPt.y);
  const chooser = await chooserPromise;
  if (!chooser) return false;
  await chooser.setFiles(files);
  return true;
}

async function uploadAndVerifyImages(page, files) {
  const count = files.length;
  if (!count) return { ok: true, count: 0 };

  for (let attempt = 1; attempt <= 2; attempt++) {
    console.log(`[zhihu-pin] uploading ${count} images (attempt ${attempt}/2)...`);
    const triggered = await uploadImagesViaInput(page, files);
    if (!triggered) {
      throw new Error('Could not find Zhihu Pin image upload input or button.');
    }

    const history = [];
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      await sleep(600);
      const st = await readEditorAndUploadState(page);
      const stalled = isStalled(history, 14);
      const decision = decideUploadAction({ ...st, stalled }, count);
      history.push(st);

      if (decision.action === 'ready') {
        console.log(`[zhihu-pin] upload gate ready: ${decision.reason}`);
        return { ok: true, count, ...st };
      }
      if (decision.action === 'abort') {
        throw new Error(`Upload aborted by gate: ${decision.reason}`);
      }
      if (decision.action === 'retry') {
        console.warn(`[zhihu-pin] upload gate retry: ${decision.reason}`);
        await clearUploadedImages(page);
        await sleep(500);
        break;
      }
    }
  }
  const finalSt = await readEditorAndUploadState(page);
  if (finalSt.uploaded >= count) return { ok: true, count, ...finalSt };
  throw new Error(`Image upload did not finish (${finalSt.uploaded}/${count} uploaded).`);
}

async function main() {
  const args = globalThis.__KIT_ARGS__ || parseArgs(process.argv.slice(2));
  const wantHandOff =
    args.handoff === true ||
    args.handoff === 1 ||
    String(args.handoff) === '1' ||
    String(args.handoff).toLowerCase() === 'true';

  const mediaDir = args.media ? path.resolve(String(args.media)) : '';
  const bodyFile = args['body-file'] ? path.resolve(String(args['body-file'])) : '';
  const title = args.title ? String(args.title).trim() : '';
  const countArg = args.count ? Number(args.count) : 0;
  const force = Boolean(args.force);
  const titleInBody = Boolean(args['title-in-body']);
  const manualImages = Boolean(args['manual-images']);
  const rawContent = Boolean(args['raw-content']);

  if (!bodyFile || !fs.existsSync(bodyFile)) {
    console.error('Usage: node platforms/zhihu-pin.cjs --body-file <file> [--media <dir>] [--title "..."] [--count N] [--force] [--title-in-body] [--manual-images] [--raw-content]');
    process.exit(1);
  }

  let bodyText = fs.readFileSync(bodyFile, 'utf8');
  if (!rawContent) {
    bodyText = dedupeLeadingTitle(bodyText, title);
    bodyText = toPlainContent(bodyText);
  } else {
    bodyText = dedupeLeadingTitle(bodyText, title).trim();
  }
  if (titleInBody && title && !bodyText.startsWith(title)) {
    bodyText = `${title}\n\n${bodyText}`.trim();
  }

  const images = manualImages ? [] : listImagesSorted(mediaDir, countArg);
  for (const imgPath of images) {
    const dim = readImageSize(imgPath);
    if (dim) {
      console.log(`[zhihu-pin] image ${path.basename(imgPath)}: ${dim.width}x${dim.height} (${dim.format})`);
    }
  }

  preflight({
    platform: 'zhihu-pin',
    mediaDir: manualImages ? '' : mediaDir,
    declaredCount: manualImages ? 0 : (countArg || images.length),
    title,
    bodyText,
    limits: { bodySoftMax: 2000, bodyMin: 1 },
  });

  const session = await drv.openSession({
    platform: 'zhihu-pin',
    kind: 'image',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;
  try {
    const existingPages = await Promise.resolve(ctx.pages());
    for (const p of existingPages) {
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (/zhihu\.com\/creator\/pin|zhihu\.com\/pin/i.test(u)) {
        page = p;
        break;
      }
    }
    if (!page) {
      page = existingPages[0] || (await ctx.newPage());
      await page.goto('https://www.zhihu.com/creator/pin', { waitUntil: 'domcontentloaded' });
    }
    await sleep(1500);

    const curUrl = await Promise.resolve(page.url()).catch(() => '');
    if (/signin|login/i.test(curUrl)) {
      throw new Error('Zhihu login required. Please scan QR / log in inside the browser window.');
    }

    await waitFor(
      async () => {
        const ok = await page.evaluate(() => Boolean(document.querySelector('[contenteditable="true"]'))).catch(() => false);
        return ok || null;
      },
      { timeout: 25_000, step: 400, label: 'zhihu-pin editor ready' }
    );

    const beforeSt = await readEditorAndUploadState(page);
    if (!force && (beforeSt.bodyLen > 10 || beforeSt.totalThumbs > 0 || beforeSt.titleLen > 0)) {
      throw new Error(
        `Existing draft content detected (bodyLen=${beforeSt.bodyLen}, thumbs=${beforeSt.totalThumbs}). Pass --force to overwrite.`
      );
    }

    if (force && beforeSt.bodyLen > 0) {
      await activateEditor(page);
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(200);
    }
    if (force && beforeSt.totalThumbs > 0) {
      await clearUploadedImages(page);
    }

    if (title && !titleInBody) {
      const hasTitleBox = await page.evaluate(() => {
        const el = document.querySelector('textarea[name="title"], input[placeholder*="标题"]');
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        return true;
      }).catch(() => false);
      if (hasTitleBox) {
        const sel = 'textarea[name="title"], input[placeholder*="标题"]';
        await page.fill(sel, title).catch(async () => {
          const pt = await page.evaluate((s) => {
            const e = document.querySelector(s);
            if (!e) return null;
            const r = e.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          }, sel);
          if (pt) {
            await page.mouse.click(pt.x, pt.y);
            await page.keyboard.press('Control+A').catch(() => {});
            await page.keyboard.insertText(title);
          }
        });
        await humanDelay(250, 450);
      }
    }

    const activated = await activateEditor(page);
    if (!activated) {
      throw new Error('Could not focus Zhihu Pin contenteditable editor.');
    }

    await fillLongText(page, bodyText, {
      readLength: () =>
        page.evaluate(() => {
          const e =
            document.querySelector('.PinEditor-editor [contenteditable="true"]') ||
            document.querySelector('[contenteditable="true"]');
          return (e?.innerText || '').trim().length;
        }),
    });
    await humanDelay(300, 500);
    await dismissPopovers(page);

    let uploadRes = { ok: true, count: 0 };
    if (images.length > 0) {
      uploadRes = await uploadAndVerifyImages(page, images);
      await dismissPopovers(page);
    }

    const finalSt = await readEditorAndUploadState(page);
    const shotPath = await shot(page, 'zhihu-pin-ready');
    console.log(`[zhihu-pin] ready (bodyLen=${finalSt.bodyLen}, uploaded=${finalSt.uploaded}/${images.length}) shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'zhihu-pin',
      url: await Promise.resolve(page.url()).catch(() => curUrl),
      bodyLen: finalSt.bodyLen,
      uploadedImages: finalSt.uploaded,
      declaredImages: images.length,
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
    console.error(`[zhihu-pin] error: ${err.message}`);
    if (page) await shot(page, 'zhihu-pin-error');
    writeResultFile(args, { ok: false, platform: 'zhihu-pin', error: err.message });
    process.exitCode = 1;
  } finally {
    if (session.driver === 'playwright' && session.browser) {
      // Keep user CDP browser session open; only close browser handle if owned.
      await session.browser.close().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
