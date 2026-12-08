#!/usr/bin/env node
'use strict';

/**
 * Weibo Image + Short Text (图文) publish helper (stops before 发送; never clicks 发送).
 * Dual-driver compatible (playwright + ego).
 */

const fs = require('fs');
const path = require('path');

const drv = require('../lib/driver.cjs');
const cfg = require('../lib/config.cjs');
const { sleep, waitFor, humanDelay, fillLongText } = require('../lib/wait.cjs');
const { shot } = require('../lib/shot.cjs');
const { preflight } = require('../lib/preflight.cjs');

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
    console.warn(`[weibo-image] failed to write result-file: ${err.message}`);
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

function normalizeWeiboTags(text) {
  const warnings = [];
  const lines = String(text || '').split('\n');
  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed.includes('#')) return line;
    // Convert bare #tag tokens on hashtag-only or trailing hashtag segments into #tag#
    return line.replace(/(^|\s)#([^\s#]+)(?!#)/g, (full, lead, tag) => {
      warnings.push(`normalized "#${tag}" -> "#${tag}#"`);
      return `${lead}#${tag}#`;
    });
  });
  return { text: out.join('\n').trim(), warnings };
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
    .map((f) => path.join(mediaDir, f));
  const limit = Number(countArg) > 0 ? Number(countArg) : files.length;
  return files.slice(0, limit);
}

async function readComposerState(page) {
  return page.evaluate(() => {
    const ta =
      document.querySelector('textarea.wbpro-textarea') ||
      document.querySelector('textarea[placeholder*="分享新鲜事"]') ||
      document.querySelector('textarea');
    const thumbs = [...document.querySelectorAll('img')].filter((img) => {
      const src = img.getAttribute('src') || '';
      const r = img.getBoundingClientRect();
      if (r.width < 36 || r.height < 36 || r.top > 900) return false;
      const inComposer = img.closest('[class*="composer"], [class*="editor"], [class*="Publisher"], [class*="Image"]');
      return Boolean(inComposer) && (src.startsWith('blob:') || src.includes('sinaimg.cn'));
    });
    return {
      hasTextarea: Boolean(ta),
      textLen: (ta?.value || '').trim().length,
      thumbCount: thumbs.length,
    };
  }).catch(() => ({ hasTextarea: false, textLen: 0, thumbCount: 0 }));
}

async function topUpImages(page, files) {
  const target = files.length;
  if (!target) return 0;

  let current = (await readComposerState(page)).thumbCount;
  if (current === 0) {
    const inputSel = await page.evaluate(() => {
      const inputs = [...document.querySelectorAll('input[type="file"]')];
      const img = inputs.find((i) => /image/i.test(i.accept || '')) || inputs[0];
      if (!img) return null;
      img.setAttribute('data-pk-wb-img', '1');
      return 'input[data-pk-wb-img="1"]';
    }).catch(() => null);

    if (inputSel) {
      await page.setInputFiles(inputSel, files);
    } else {
      const imgBtn = await page.evaluate(() => {
        const el = [...document.querySelectorAll('button, [role="button"], span, div, a')].find((e) => {
          const r = e.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || r.height > 48) return false;
          const t = (e.getAttribute('title') || e.getAttribute('aria-label') || e.innerText || '').trim();
          return /^图片$/.test(t);
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }).catch(() => null);
      if (!imgBtn) throw new Error('Weibo image upload trigger/input not found.');
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
      await page.mouse.click(imgBtn.x, imgBtn.y);
      const chooser = await chooserPromise;
      if (!chooser) throw new Error('File chooser did not open on Weibo composer.');
      await chooser.setFiles(files);
    }

    await waitFor(
      async () => {
        const st = await readComposerState(page);
        return st.thumbCount >= 1 ? st.thumbCount : null;
      },
      { timeout: 30_000, step: 400, label: 'weibo initial image batch' }
    );
    await sleep(800);
    current = (await readComposerState(page)).thumbCount;
  }

  // Strict +1 top-up via "+" tile if fewer than target thumbnails uploaded
  let guard = 0;
  while (current < target && guard < target + 2) {
    guard++;
    const nextFile = files[current];
    if (!nextFile) break;

    const plusPt = await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('div, button, label, span')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width < 32 || r.width > 160 || r.height < 32 || r.height > 160) return false;
        const t = (el.innerText || '').trim();
        const cls = String(el.className || '');
        return t === '+' || /add.*pic|upload.*add|plus/i.test(cls);
      });
      if (!candidates.length) return null;
      candidates.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
      const el = candidates[0];
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);

    if (!plusPt) break;
    const expected = current + 1;
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
    await page.mouse.click(plusPt.x, plusPt.y);
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(nextFile);
    } else {
      const addInputSel = await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const img = inputs.find((i) => /image/i.test(i.accept || '')) || inputs[inputs.length - 1];
        if (!img) return null;
        img.setAttribute('data-pk-wb-add', '1');
        return 'input[data-pk-wb-add="1"]';
      }).catch(() => null);
      if (addInputSel) await page.setInputFiles(addInputSel, nextFile);
    }

    const updated = await waitFor(
      async () => {
        const st = await readComposerState(page);
        return st.thumbCount === expected ? st.thumbCount : null;
      },
      { timeout: 15_000, step: 350, label: `weibo strict +1 top-up (${expected}/${target})` }
    ).catch(() => null);

    if (updated === null) {
      const after = (await readComposerState(page)).thumbCount;
      throw new Error(`Strict +1 top-up failed: expected ${expected}, got ${after}`);
    }
    current = updated;
    await sleep(300);
  }

  return current;
}

async function applySafeAiDeclaration(page) {
  const probe = await page.evaluate(() => {
    const sendBtns = [...document.querySelectorAll('button, [role="button"], a, div, span')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.width > 180 || r.height > 64) return false;
      return /^(发送|发布)$/.test((el.innerText || '').trim());
    });
    const sendBoxes = sendBtns.map((b) => {
      const r = b.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, r };
    });

    const candidates = [...document.querySelectorAll('span, div, button, a, label')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 60) return false;
      const t = (el.innerText || '').trim();
      return t.startsWith('内容声明');
    });
    if (!candidates.length) return { status: 'not_found' };

    candidates.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return ra.width * ra.height - rb.width * rb.height;
    });
    const target = candidates[0];
    target.scrollIntoView({ block: 'center' });
    const tr = target.getBoundingClientRect();
    const cx = tr.left + tr.width / 2;
    const cy = tr.top + tr.height / 2;

    const hit = document.elementFromPoint(cx, cy);
    const hitText = (hit?.innerText || '').trim();
    const isSend =
      /^(发送|发布)$/.test(hitText) ||
      sendBtns.some((sb) => hit && (hit === sb || sb.contains(hit)));

    let minDist = Infinity;
    for (const sb of sendBoxes) {
      const dist = Math.hypot(cx - sb.cx, cy - sb.cy);
      if (dist < minDist) minDist = dist;
    }

    if (isSend || minDist <= 40) {
      return { status: 'unsafe_near_send', isSend, minDist: Math.round(minDist) };
    }
    return { status: 'ready', cx, cy, minDist: Math.round(minDist) };
  }).catch(() => ({ status: 'eval_failed' }));

  if (probe.status === 'unsafe_near_send') {
    console.warn(`[weibo-image] aborted AI declaration click due to send proximity guard (isSend=${probe.isSend}, dist=${probe.minDist}px).`);
    return false;
  }
  if (probe.status !== 'ready') {
    return false;
  }

  await page.mouse.click(probe.cx, probe.cy);
  await sleep(450);

  const optionPt = await page.evaluate(() => {
    const opts = [...document.querySelectorAll('div, span, label, li, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 64) return false;
      const t = (el.innerText || '').trim();
      return /^(内容由AI生成|含AI生成内容|人工智能生成)$/.test(t);
    });
    if (!opts.length) return null;
    opts.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const r = opts[0].getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (hit && /^(发送|发布)$/.test((hit.innerText || '').trim())) return null;
    return { cx, cy };
  }).catch(() => null);

  if (optionPt) {
    await page.mouse.click(optionPt.cx, optionPt.cy);
    await sleep(350);
    return true;
  }
  return false;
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
  const noDeclare = Boolean(args['no-declare']);
  const rawContent = Boolean(args['raw-content']);

  if (!bodyFile || !fs.existsSync(bodyFile)) {
    console.error('Usage: node platforms/weibo-image.cjs --body-file <f> [--media <dir>] [--title "..."] [--count N] [--force] [--no-declare] [--raw-content]');
    process.exit(1);
  }

  let bodyText = fs.readFileSync(bodyFile, 'utf8');
  if (!rawContent) {
    bodyText = dedupeLeadingTitle(bodyText, title);
    bodyText = toPlainContent(bodyText);
  } else {
    bodyText = dedupeLeadingTitle(bodyText, title).trim();
  }
  const tagNorm = normalizeWeiboTags(bodyText);
  bodyText = tagNorm.text;
  for (const w of tagNorm.warnings) {
    console.warn(`[weibo-image] tag warning: ${w}`);
  }
  if (title && !bodyText.includes(title)) {
    bodyText = `【${title}】\n\n${bodyText}`.trim();
  }

  const images = mediaDir ? listImages(mediaDir, countArg) : [];
  preflight({
    platform: 'weibo-image',
    mediaDir,
    declaredCount: countArg || images.length,
    title,
    bodyText,
    limits: { bodySoftMax: 2000, bodyMin: 1 },
  });

  const session = await drv.openSession({
    platform: 'weibo-image',
    kind: 'image',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    const pages = await Promise.resolve(ctx.pages());
    for (const p of pages) {
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (u.includes('weibo.com') && !u.includes('weibo.com/tv')) {
        page = p;
        break;
      }
    }
    if (!page) {
      page = pages[0] || (await ctx.newPage());
      await page.goto('https://weibo.com/', { waitUntil: 'domcontentloaded' });
    }
    await sleep(1800);

    const curUrl = await Promise.resolve(page.url()).catch(() => '');
    if (/passport\.weibo|login/i.test(curUrl)) {
      throw new Error('Weibo login required. Please scan QR / log in inside the browser window.');
    }

    await waitFor(
      async () => {
        const st = await readComposerState(page);
        return st.hasTextarea ? st : null;
      },
      { timeout: 25_000, step: 400, label: 'weibo image composer textarea' }
    );

    const beforeSt = await readComposerState(page);
    if (!force && (beforeSt.textLen > 10 || beforeSt.thumbCount > 0)) {
      throw new Error(
        `Existing Weibo composer content found (textLen=${beforeSt.textLen}, thumbs=${beforeSt.thumbCount}). Pass --force to overwrite.`
      );
    }

    const taPt = await page.evaluate(() => {
      const ta =
        document.querySelector('textarea.wbpro-textarea') ||
        document.querySelector('textarea[placeholder*="分享新鲜事"]') ||
        document.querySelector('textarea');
      if (!ta) return null;
      ta.scrollIntoView({ block: 'center' });
      const r = ta.getBoundingClientRect();
      return { x: r.left + Math.min(40, r.width / 2), y: r.top + Math.min(20, r.height / 2) };
    });
    if (!taPt) throw new Error('Weibo composer textarea disappeared.');

    await page.mouse.click(taPt.x, taPt.y);
    if (force && beforeSt.textLen > 0) {
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(180);
    }

    await fillLongText(page, bodyText, {
      readLength: () =>
        page.evaluate(() => {
          const ta =
            document.querySelector('textarea.wbpro-textarea') ||
            document.querySelector('textarea[placeholder*="分享新鲜事"]') ||
            document.querySelector('textarea');
          return (ta?.value || '').trim().length;
        }),
    });
    await humanDelay(250, 450);

    let uploaded = 0;
    if (images.length > 0) {
      uploaded = await topUpImages(page, images);
    }

    let declared = false;
    if (!noDeclare && cfg.declareAi()) {
      declared = await applySafeAiDeclaration(page);
    }

    const finalSt = await readComposerState(page);
    const shotPath = await shot(page, 'weibo-image-ready');
    console.log(`[weibo-image] ready (textLen=${finalSt.textLen}, uploaded=${uploaded}/${images.length}, aiDeclared=${declared}) shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'weibo-image',
      url: await Promise.resolve(page.url()).catch(() => curUrl),
      textLen: finalSt.textLen,
      uploadedImages: uploaded,
      declaredImages: images.length,
      aiDeclared: declared,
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
    console.error(`[weibo-image] error: ${err.message}`);
    if (page) await shot(page, 'weibo-image-error');
    writeResultFile(args, { ok: false, platform: 'weibo-image', error: err.message });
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
