#!/usr/bin/env node
'use strict';

/**
 * WeChat Channels (视频号助手: channels.weixin.qq.com) publish helper.
 * Stops before 发表; never clicks 发表.
 * Subcommands: default (one-shot), open, cover, fix.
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

const SUBCOMMANDS = new Set(['open', 'cover', 'fix']);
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
    console.warn(`[shipinhao] failed to write result-file: ${err.message}`);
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

async function checkLoginRedirect(page) {
  const u = await Promise.resolve(page.url()).catch(() => '');
  if (/\/login\/?/i.test(u)) {
    throw new Error('WeChat Channels login required (/login/). Please scan QR code in the browser.');
  }
}

/**
 * Note on shadow-DOM file input upload:
 * - Playwright driver: cdpSetFiles in lib/bigfile-upload.cjs traverses shadowRoot via DEEP_WALK + objectId.
 * - Ego driver: page.cdp('DOM.querySelector', { pierce: true }) pierces shadowRoot inside the runtime.
 */
async function deepQueryPoint(page, mode, payload) {
  return page.evaluate(
    ({ op, arg }) => {
      const hits = [];
      const walk = (root) => {
        if (!root) return;
        const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const el of all) {
          const r = el.getBoundingClientRect();
          const t = (el.innerText || '').trim();
          let ok = false;
          if (op === 'navVideo') {
            ok = r.width > 20 && r.height > 16 && /^(发表视频|发布视频)$/.test(t);
          } else if (op === 'albumTrigger') {
            ok = r.width > 0 && r.height > 0 && r.height > 0 && r.height <= 64 && (t === '选择合集' || t.startsWith('添加到合集'));
          } else if (op === 'textMatch') {
            ok = r.width > 20 && r.height > 16 && r.height <= 60 && (t === arg || t.includes(arg));
          } else if (op === 'hideLocation') {
            ok = r.width > 0 && r.height > 0 && r.height <= 60 && /^(不显示位置|不显示)$/.test(t);
          } else if (op === 'aiTrigger') {
            ok = r.width > 0 && r.height > 0 && r.height <= 64 && (t.includes('声明原创') || t.includes('声明内容') || t.includes('AI生成') || t.includes('使用AI'));
          } else if (op === 'aiOpt') {
            const nt = t.replace(/\s+/g, '');
            ok = r.width > 0 && r.height > 0 && r.height <= 60 && (nt === '内容由AI生成' || nt === '使用AI技术生成' || nt.includes('含AI生成'));
          } else if (op === 'editor') {
            ok = el.getAttribute && el.getAttribute('contenteditable') === 'true' && r.width > 80 && r.height > 20;
          } else if (op === 'titleInput') {
            const ph = el.getAttribute ? (el.getAttribute('placeholder') || '') : '';
            ok = el.tagName === 'INPUT' && r.width > 80 && /短标题|标题/.test(ph);
          } else if (op === 'coverTrigger') {
            ok = r.width > 0 && r.height > 0 && r.height <= 64 && /^(编辑封面|更换封面|上传封面)$/.test(t);
          } else if (op === 'confirmBtn') {
            ok = r.width >= 24 && r.height >= 18 && /^(确认|确定|完成)$/.test(t);
          }
          if (ok) hits.push(el);
          if (el.shadowRoot) walk(el.shadowRoot);
        }
      };
      walk(document);
      if (!hits.length) return null;
      hits.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const chosen = hits[0];
      chosen.scrollIntoView({ block: 'center' });
      const r = chosen.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: (chosen.innerText || '').trim().slice(0, 60) };
    },
    { op: mode, arg: payload }
  ).catch(() => null);
}

async function openAndWaitMount(ctx) {
  const pages = await Promise.resolve(ctx.pages());
  let page = null;
  for (const p of pages) {
    const u = await Promise.resolve(p.url()).catch(() => '');
    if (u.includes('channels.weixin.qq.com')) {
      page = p;
      break;
    }
  }
  if (!page) {
    page = pages[0] || (await ctx.newPage());
    await page.goto('https://channels.weixin.qq.com/platform/post/create', {
      waitUntil: 'domcontentloaded',
    });
  } else {
    const u = await Promise.resolve(page.url()).catch(() => '');
    if (!u.includes('/post/create')) {
      const navPt = await deepQueryPoint(page, 'navVideo');
      if (navPt) {
        await page.mouse.click(navPt.x, navPt.y);
      } else {
        await page.goto('https://channels.weixin.qq.com/platform/post/create', { waitUntil: 'domcontentloaded' });
      }
    }
  }

  // Continuous /login/ watch during wujie-app shadow-DOM mount
  await waitFor(
    async () => {
      await checkLoginRedirect(page);
      const mounted = await page.evaluate(() => {
        const wujie = document.querySelector('wujie-app');
        const root = wujie?.shadowRoot || document;
        return Boolean(
          root.querySelector('input[type="file"], .input-editor, [contenteditable="true"]')
        );
      }).catch(() => false);
      return mounted || null;
    },
    { timeout: 30_000, step: 450, label: 'shipinhao wujie-app mount' }
  );

  return page;
}

async function uploadVideo(page, videoFile, force) {
  if (!videoFile || !fs.existsSync(videoFile)) {
    throw new Error(`Video file not found: ${videoFile}`);
  }

  const already = await page.evaluate(() => {
    const wujie = document.querySelector('wujie-app');
    const root = wujie?.shadowRoot || document;
    const txt = (root.body ? root.body.innerText : root.textContent) || '';
    return /重新上传|删除视频|上传完成/.test(txt);
  }).catch(() => false);

  if (already && !force) {
    console.log('[shipinhao] video already loaded and --force not passed; skipping re-upload.');
    return;
  }

  const inputSel = await waitFor(
    async () =>
      page.evaluate(() => {
        const wujie = document.querySelector('wujie-app');
        const root = wujie?.shadowRoot || document;
        const inputs = [...root.querySelectorAll('input[type="file"]')];
        const vid = inputs.find((i) => /video|mp4|mov/i.test(i.accept || '')) || inputs[0];
        if (!vid) return null;
        vid.setAttribute('data-pk-sph-video', '1');
        return 'input[data-pk-sph-video="1"]';
      }).catch(() => null),
    { timeout: 25_000, step: 400, label: 'shipinhao video file input' }
  );

  await setVideoFile(page, inputSel, videoFile);

  console.log('[shipinhao] waiting for video processing...');
  await waitFor(
    async () => {
      await checkLoginRedirect(page);
      const ready = await page.evaluate(() => {
        const wujie = document.querySelector('wujie-app');
        const root = wujie?.shadowRoot || document;
        const txt = (root.body ? root.body.innerText : root.textContent) || '';
        const hasEditor = Boolean(root.querySelector('.input-editor, [contenteditable="true"]'));
        const uploading = /正在上传|上传中\s*\d+%/i.test(txt);
        return hasEditor && !uploading;
      }).catch(() => false);
      return ready || null;
    },
    { timeout: 300_000, step: 1500, label: 'shipinhao video ready' }
  );
}

async function selectAlbumCompliance(page, albumName) {
  if (!albumName) return { skipped: true };
  const triggerPt = await deepQueryPoint(page, 'albumTrigger');
  if (!triggerPt) return { ok: false, reason: 'album_trigger_not_found' };

  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(450);

  const optPt = await deepQueryPoint(page, 'textMatch', albumName);
  if (optPt) {
    await page.mouse.click(optPt.x, optPt.y);
    await sleep(350);
    return { ok: true, album: albumName };
  }
  await page.keyboard.press('Escape').catch(() => {});
  return { ok: false, reason: 'album_option_not_found' };
}

async function hideLocationCompliance(page, locationOpt) {
  if (locationOpt && locationOpt !== '不显示') {
    return { skipped: true, reason: 'explicit_location_not_implemented' };
  }
  const locPt = await deepQueryPoint(page, 'hideLocation');
  if (locPt) {
    await page.mouse.click(locPt.x, locPt.y);
    await sleep(250);
    return { ok: true, location: '不显示' };
  }
  return { ok: false, reason: 'location_toggle_not_found' };
}

async function applyAiDeclarationCompliance(page) {
  const triggerPt = await deepQueryPoint(page, 'aiTrigger');
  if (!triggerPt) return { ok: false, reason: 'ai_trigger_not_found' };

  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(400);

  const optPt = await deepQueryPoint(page, 'aiOpt');
  if (optPt) {
    await page.mouse.click(optPt.x, optPt.y);
    await sleep(300);
  }
  return { ok: true };
}

async function runComplianceFirst(page, opts) {
  // Compliance order: album -> hide_location -> AI mark
  const albumRes = await selectAlbumCompliance(page, opts.album);
  const locRes = await hideLocationCompliance(page, opts.location);
  const aiRes = !opts.noDeclare && cfg.declareAi() ? await applyAiDeclarationCompliance(page) : { skipped: true };
  return { albumRes, locRes, aiRes };
}

async function fillDescAndTitle(page, title, bodyText, force) {
  if (bodyText) {
    const edPt = await deepQueryPoint(page, 'editor');
    if (edPt) {
      const curLen = await page.evaluate(() => {
        const wujie = document.querySelector('wujie-app');
        const root = wujie?.shadowRoot || document;
        const ed = root.querySelector('[contenteditable="true"]');
        return (ed?.innerText || '').trim().length;
      }).catch(() => 0);

      if (curLen > 10 && !force) {
        console.log(`[shipinhao] description non-empty (len=${curLen}) and --force not passed; preserving.`);
      } else {
        await page.mouse.click(edPt.x, edPt.y);
        if (force && curLen > 0) {
          await page.keyboard.press('Control+A').catch(() => {});
          await page.keyboard.press('Backspace').catch(() => {});
          await sleep(150);
        }
        await fillLongText(page, bodyText, {
          readLength: () =>
            page.evaluate(() => {
              const wujie = document.querySelector('wujie-app');
              const root = wujie?.shadowRoot || document;
              const ed = root.querySelector('[contenteditable="true"]');
              return (ed?.innerText || '').trim().length;
            }),
        });
        await humanDelay(200, 350);
      }
    }
  }

  if (title) {
    const titlePt = await deepQueryPoint(page, 'titleInput');
    if (titlePt) {
      await page.mouse.click(titlePt.x, titlePt.y);
      if (force) {
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
      }
      await page.keyboard.insertText(title);
      await humanDelay(200, 350);
    }
  }
}

async function hasShadowDialogOpen(page) {
  return page.evaluate(() => {
    const walk = (root) => {
      if (!root) return false;
      for (const el of root.querySelectorAll('.weui-desktop-dialog, [role="dialog"], .dialog-wrap')) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        if (r.width > 120 && r.height > 120 && cs.display !== 'none' && cs.visibility !== 'hidden') {
          return true;
        }
      }
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot && walk(el.shadowRoot)) return true;
      }
      return false;
    };
    return walk(document);
  }).catch(() => false);
}

async function uploadCover(page, ctx, coverPath) {
  if (!coverPath) return { skipped: true };
  if (!fs.existsSync(coverPath)) throw new Error(`Cover file not found: ${coverPath}`);

  const editPt = await deepQueryPoint(page, 'coverTrigger');
  if (editPt) {
    await page.mouse.click(editPt.x, editPt.y);
    await sleep(700);
  }

  // Poll wujie-app.shadowRoot for image file input up to 20s
  const coverSel = await waitFor(
    async () =>
      page.evaluate(() => {
        const walk = (root) => {
          if (!root) return null;
          for (const inp of root.querySelectorAll('input[type="file"][accept*="image"]')) {
            return inp;
          }
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const found = walk(el.shadowRoot);
              if (found) return found;
            }
          }
          return null;
        };
        const imgInput = walk(document);
        if (!imgInput) return null;
        imgInput.setAttribute('data-pk-sph-cover', '1');
        return 'input[data-pk-sph-cover="1"]';
      }).catch(() => null),
    { timeout: 20_000, step: 450, label: 'shipinhao shadowRoot cover image input (20s)' }
  ).catch(() => null);

  if (!coverSel) {
    console.warn('[shipinhao] cover image input not found in shadowRoot within 20s.');
    return { ok: false, reason: 'cover_input_not_found' };
  }

  // Try Playwright setInputFiles / CDP / ego pierce fallback
  let applied = false;
  try {
    await page.setInputFiles(coverSel, coverPath);
    applied = true;
  } catch {
    applied = false;
  }
  if (!applied && typeof page.cdp === 'function') {
    try {
      const doc = await page.cdp('DOM.getDocument', { depth: -1, pierce: true });
      const q = await page.cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: coverSel, pierce: true });
      if (q && q.nodeId) {
        await page.cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [coverPath] });
        applied = true;
      }
    } catch {}
  }
  if (!applied && ctx && typeof ctx.newCDPSession === 'function') {
    const cdp = await ctx.newCDPSession(page);
    try {
      const doc = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
      const q = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: coverSel });
      if (q && q.nodeId) {
        await cdp.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [coverPath] });
        applied = true;
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  await sleep(1200);

  const confirmPt = await deepQueryPoint(page, 'confirmBtn');
  if (confirmPt) {
    await page.mouse.click(confirmPt.x, confirmPt.y);
    await sleep(600);
  }

  // Recursive shadowRoot dialog-close check
  await waitFor(
    async () => !(await hasShadowDialogOpen(page)),
    { timeout: 6000, step: 300, label: 'shipinhao cover dialog closed' }
  ).catch(async () => {
    await page.keyboard.press('Escape').catch(() => {});
  });

  return { ok: applied };
}

async function readPostFillReadiness(page) {
  return page.evaluate(() => {
    let publishBtn = null;
    const walk = (root) => {
      if (!root) return '';
      let text = '';
      for (const el of root.querySelectorAll('button, [role="button"]')) {
        if ((el.innerText || '').trim() === '发表') publishBtn = el;
      }
      text += root.textContent || '';
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) text += '\n' + walk(el.shadowRoot);
      }
      return text;
    };
    const fullText = walk(document);
    const disabled = publishBtn
      ? Boolean(publishBtn.disabled || publishBtn.getAttribute('aria-disabled') === 'true' || /disabled/i.test(String(publishBtn.className || '')))
      : true;
    return {
      hasPublishButton: Boolean(publishBtn),
      publishDisabled: disabled,
      hasAiMark: /AI生成|人工智能/.test(fullText),
    };
  }).catch(() => ({ hasPublishButton: false, publishDisabled: true, hasAiMark: false }));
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
  const album = args.album ? String(args.album).trim() : cfg.hint('shipinhao', 'album') || '';
  const location = args.location ? String(args.location).trim() : '不显示';
  const force = Boolean(args.force);
  const noDeclare = Boolean(args['no-declare']);
  const rawContent = Boolean(args['raw-content']);

  let bodyText = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
  if (!rawContent) {
    bodyText = dedupeLeadingTitle(bodyText, title);
    bodyText = toPlainContent(bodyText);
  } else {
    bodyText = dedupeLeadingTitle(bodyText, title).trim();
  }

  if (sub === 'all') {
    preflight({
      platform: 'shipinhao',
      videoFile,
      title,
      bodyText,
      limits: { titleMax: 16, bodySoftMax: 1000 },
    });
  }

  const session = await drv.openSession({
    platform: 'shipinhao',
    kind: 'video',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    page = await openAndWaitMount(ctx);

    let compliance = null;
    if (sub === 'open') {
      // Just open & verify mount
    } else if (sub === 'cover') {
      await uploadCover(page, ctx, coverFile);
    } else if (sub === 'fix') {
      compliance = await runComplianceFirst(page, { album, location, noDeclare });
    } else {
      await uploadVideo(page, videoFile, force);
      // Compliance-first reorder: album -> hide_location -> AI mark BEFORE desc -> title -> cover
      compliance = await runComplianceFirst(page, { album, location, noDeclare });
      await fillDescAndTitle(page, title, bodyText, force);
      if (coverFile) {
        await uploadCover(page, ctx, coverFile);
      }
    }

    const readiness = await readPostFillReadiness(page);
    const shotPath = await shot(page, `shipinhao-${sub}-ready`);
    console.log(`[shipinhao] ${sub} complete, stopped before 发表 (${JSON.stringify(readiness)}). shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'shipinhao',
      sub,
      url: await Promise.resolve(page.url()).catch(() => ''),
      compliance,
      readiness,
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
    console.error(`[shipinhao] error: ${err.message}`);
    if (page) await shot(page, `shipinhao-${sub}-error`);
    writeResultFile(args, { ok: false, platform: 'shipinhao', sub, error: err.message });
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
