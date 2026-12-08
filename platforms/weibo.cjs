#!/usr/bin/env node
'use strict';

/**
 * Weibo Video Studio publish helper (stops before 发布; never clicks 发布).
 * Subcommands: default (one-shot), cover, fill, channel, statement.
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

const SUBCOMMANDS = new Set(['cover', 'fill', 'channel', 'statement']);
const BOOL_FLAGS = new Set([
  'list-channels',
  'keep-tabs',
  'force',
  'no-declare',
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
    console.warn(`[weibo] failed to write result-file: ${err.message}`);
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

async function clickBlank(page) {
  const pt = await page.evaluate(() => {
    const candidates = [
      { x: 24, y: 180 },
      { x: 24, y: 320 },
      { x: window.innerWidth - 28, y: 180 },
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

async function ensureUploadPage(page, ctx, keepTabs) {
  const pages = await Promise.resolve(ctx.pages());
  if (!keepTabs && pages.length > 1) {
    for (const p of pages) {
      if (p === page) continue;
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (u.includes('weibo.com/tv/upload') || u.includes('studio.weibo.com')) {
        await closePageSafe(p);
      }
    }
  }

  const curUrl = await Promise.resolve(page.url()).catch(() => '');
  if (!curUrl.includes('weibo.com/tv/upload') && !curUrl.includes('studio.weibo.com')) {
    await page.goto('https://weibo.com/tv/upload', { waitUntil: 'domcontentloaded' });
    await sleep(1800);
  }

  const afterUrl = await Promise.resolve(page.url()).catch(() => '');
  if (/passport\.weibo|login/i.test(afterUrl)) {
    throw new Error('Weibo Video Studio login required. Please log in in the browser window.');
  }
}

async function uploadVideo(page, videoFile, force) {
  if (!videoFile || !fs.existsSync(videoFile)) {
    throw new Error(`Video file not found: ${videoFile}`);
  }

  const already = await page.evaluate(() => {
    const txt = document.body.innerText || '';
    const hasTitle = Boolean(document.querySelector('input[placeholder*="标题"], input[placeholder*="作品标题"]'));
    return { hasTitle, hasUploadWord: /重新上传|更换视频|上传成功|转码/.test(txt) };
  }).catch(() => ({ hasTitle: false, hasUploadWord: false }));

  if (already.hasTitle && already.hasUploadWord && !force) {
    console.log('[weibo] video form already present and --force not passed; skipping video re-upload.');
    return;
  }

  const inputSel = await waitFor(
    async () =>
      page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const vid = inputs.find((i) => /video|mp4|mov/i.test(i.accept || '')) || inputs[0];
        if (!vid) return null;
        vid.setAttribute('data-pk-wb-video', '1');
        return 'input[data-pk-wb-video="1"]';
      }).catch(() => null),
    { timeout: 20_000, step: 400, label: 'weibo video file input' }
  );

  if (inputSel) {
    await setVideoFile(page, inputSel, videoFile);
  } else {
    const triggerPt = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button, [role="button"], div, span')].find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 40 && r.height > 20 && /^(上传视频|选择视频|点击上传)$/.test((el.innerText || '').trim());
      });
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (!triggerPt) throw new Error('Weibo video upload input not found.');
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 8000 }).catch(() => null);
    await page.mouse.click(triggerPt.x, triggerPt.y);
    const chooser = await chooserPromise;
    await resolveOpenFileChooser(page, chooser, videoFile);
  }

  console.log('[weibo] waiting for video form & transcode...');
  await waitFor(
    async () => {
      const u = await Promise.resolve(page.url()).catch(() => '');
      if (/passport\.weibo|login/i.test(u)) throw new Error('Redirected to login during video upload.');
      const st = await page.evaluate(() => {
        const hasTitle = Boolean(document.querySelector('input[placeholder*="标题"]'));
        const txt = document.body.innerText || '';
        const uploading = /正在上传|上传中\s*\d+%/i.test(txt);
        return hasTitle && !uploading ? { ok: true } : null;
      }).catch(() => null);
      return st;
    },
    { timeout: 300_000, step: 1500, label: 'weibo video upload ready' }
  );
}

async function fillTitleAndDesc(page, title, bodyText, force) {
  if (title) {
    const titleSel = 'input[placeholder*="标题"]';
    await waitFor(
      async () => page.evaluate((s) => Boolean(document.querySelector(s)), titleSel).catch(() => false),
      { timeout: 20_000, step: 400, label: 'weibo video title input' }
    );
    const cur = await page.evaluate((s) => (document.querySelector(s)?.value || '').trim(), titleSel).catch(() => '');
    if (cur && !force) {
      throw new Error(`Existing Weibo video title ("${cur}"). Pass --force to overwrite.`);
    }
    await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (el) el.scrollIntoView({ block: 'center' });
    }, titleSel);
    await page.fill(titleSel, title);
    await humanDelay(200, 400);
  }

  if (bodyText) {
    // 3-tier off-screen composer fallback using standard CSS selectors
    const comp = await waitFor(
      async () =>
        page.evaluate(() => {
          const selectors = [
            'textarea[placeholder*="微博正文"], textarea[placeholder*="描述"], textarea.wbpro-textarea',
            '[contenteditable="true"][role="textbox"], [contenteditable="true"]',
            'textarea',
          ];
          for (let tier = 0; tier < selectors.length; tier++) {
            const el = document.querySelector(selectors[tier]);
            if (!el) continue;
            el.scrollIntoView({ block: 'center' });
            const r = el.getBoundingClientRect();
            return {
              tier: tier + 1,
              isContentEditable: Boolean(el.isContentEditable),
              valLen: ((el.value !== undefined ? el.value : el.innerText) || '').trim().length,
              x: r.left + Math.min(40, Math.max(8, r.width / 2)),
              y: r.top + Math.min(24, Math.max(8, r.height / 2)),
            };
          }
          return null;
        }).catch(() => null),
      { timeout: 20_000, step: 400, label: 'weibo video description composer' }
    );

    if (comp.valLen > 10 && !force) {
      throw new Error(`Existing Weibo video description found (len=${comp.valLen}). Pass --force to overwrite.`);
    }

    await page.mouse.click(comp.x, comp.y);
    if (force && comp.valLen > 0) {
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(150);
    }

    await fillLongText(page, bodyText, {
      readLength: () =>
        page.evaluate(() => {
          const el =
            document.querySelector('textarea[placeholder*="微博正文"], textarea[placeholder*="描述"], textarea.wbpro-textarea') ||
            document.querySelector('[contenteditable="true"]') ||
            document.querySelector('textarea');
          return ((el?.value !== undefined ? el.value : el?.innerText) || '').trim().length;
        }),
    });
    await clickBlank(page);
  }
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

  if (triggerPt) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null);
    await page.mouse.click(triggerPt.x, triggerPt.y);
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(coverPath);
      await sleep(1200);
    } else {
      await sleep(600);
      const coverInputSel = await page.evaluate(() => {
        const inputs = [...document.querySelectorAll('input[type="file"]')];
        const img = inputs.find((i) => /image/i.test(i.accept || ''));
        if (!img) return null;
        img.setAttribute('data-pk-wb-cover', '1');
        return 'input[data-pk-wb-cover="1"]';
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
      const b = btns[btns.length - 1];
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);
    if (donePt) {
      await page.mouse.click(donePt.x, donePt.y);
      await sleep(500);
    }
  }
  return { ok: true };
}

async function selectChannelAndSub(page, channel, subChannel, listOnly) {
  const triggerPt = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('div, section')].filter((el) => {
      const t = (el.innerText || '').trim();
      return t.includes('视频频道') || t.includes('选择频道') || t.includes('频道分类');
    });
    for (const row of rows) {
      const box = row.querySelector('input, [class*="select"], [role="combobox"], button');
      if (!box) continue;
      box.scrollIntoView({ block: 'center' });
      const r = box.getBoundingClientRect();
      if (r.width > 40 && r.height > 18) {
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    }
    return null;
  }).catch(() => null);

  if (!triggerPt) {
    if (listOnly) console.log('[weibo] channel dropdown not found.');
    return { ok: false, reason: 'channel_trigger_not_found' };
  }

  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(450);

  const items = await page.evaluate(() => {
    const opts = [...document.querySelectorAll('li, [role="option"], [class*="option"], [class*="item"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height >= 20 && r.height <= 60;
    });
    return opts
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          text: (el.innerText || '').trim().split('\n')[0],
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
        };
      })
      .filter((x) => x.text);
  }).catch(() => []);

  if (listOnly) {
    console.log('[weibo] available channels:', items.map((i) => i.text).join(', '));
    await clickBlank(page);
    return { ok: true, list: items.map((i) => i.text) };
  }

  if (channel) {
    const match = items.find((i) => i.text === channel) || items.find((i) => i.text.includes(channel));
    if (match) {
      await page.mouse.click(match.x, match.y);
      await sleep(400);
    }
  }

  if (subChannel) {
    const subItems = await page.evaluate((subWant) => {
      const els = [...document.querySelectorAll('li, [role="option"], [class*="option"], span, div')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.height > 56) return false;
        return (el.innerText || '').trim() === subWant || (el.innerText || '').trim().includes(subWant);
      });
      if (!els.length) return null;
      const r = els[0].getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }, subChannel).catch(() => null);
    if (subItems) {
      await page.mouse.click(subItems.x, subItems.y);
      await sleep(300);
    }
  }

  await clickBlank(page);
  return { ok: true, channel: channel || null, sub: subChannel || null };
}

async function applyStatement(page) {
  // Supports updated Weibo Video Studio UI: "请进行内容声明（必填）" -> panel without _panel_ -> "含AI生成内容" / "内容由AI生成"
  const triggerPt = await page.evaluate(() => {
    const els = [...document.querySelectorAll('div, span, button, label')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 64) return false;
      const t = (el.innerText || '').trim();
      return (
        t.includes('请进行内容声明') ||
        t.startsWith('内容声明') ||
        t.includes('内容由AI生成') ||
        t.includes('含AI生成内容')
      );
    });
    if (!els.length) return null;
    els.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const el = els[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!triggerPt) return { ok: false, reason: 'statement_trigger_not_found' };
  await page.mouse.click(triggerPt.x, triggerPt.y);
  await sleep(500);

  for (const labelPattern of ['含AI生成内容', '内容由AI生成']) {
    const pt = await page.evaluate((pat) => {
      const els = [...document.querySelectorAll('div, span, label, li, button')].filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.height > 64) return false;
        const id = el.id || '';
        if (id.includes('_panel_')) return false;
        const t = (el.innerText || '').trim();
        return t === pat || t.startsWith(pat);
      });
      if (!els.length) return null;
      els.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
      const r = els[0].getBoundingClientRect();
      return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
    }, labelPattern).catch(() => null);
    if (pt) {
      await page.mouse.click(pt.x, pt.y);
      await sleep(350);
    }
  }

  const readback = await page.evaluate(() => {
    const txt = document.body.innerText || '';
    const active = Boolean(
      document.querySelector('[class*="active"], [aria-checked="true"], input:checked')
    );
    return {
      confirmed: /已声明|内容由AI生成|含AI生成内容/.test(txt) && !/请进行内容声明（必填）/.test(txt),
      active,
    };
  }).catch(() => ({ confirmed: false, active: false }));

  await clickBlank(page);
  return { ok: readback.confirmed || readback.active, ...readback };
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
  const channel = args.channel ? String(args.channel).trim() : cfg.hint('weibo', 'channel') || '';
  const subChannel = args.sub ? String(args.sub).trim() : cfg.hint('weibo', 'sub') || '';
  const listChannels = Boolean(args['list-channels']);
  const keepTabs = Boolean(args['keep-tabs']);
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

  if ((sub === 'all' || sub === 'fill') && !listChannels) {
    preflight({
      platform: 'weibo',
      videoFile: sub === 'all' ? videoFile : '',
      title,
      bodyText,
      limits: { titleMax: 30, bodySoftMax: 2000 },
    });
  }

  const session = await drv.openSession({
    platform: 'weibo',
    kind: 'video',
    spaceKey: String(args['space-key'] || args.space_key || args.spaceKey || ''),
    spaceId: args['space-id'] || args.spaceId || null,
  });

  const { ctx } = session;
  let page = null;

  try {
    const pages = await Promise.resolve(ctx.pages());
    for (const p of pages) {
      const u = await Promise.resolve(p.url()).catch(() => '');
      if (u.includes('weibo.com/tv/upload') || u.includes('studio.weibo.com')) {
        page = p;
        break;
      }
    }
    if (!page) {
      page = pages[0] || (await ctx.newPage());
    }

    await ensureUploadPage(page, ctx, keepTabs);

    if (listChannels) {
      const res = await selectChannelAndSub(page, '', '', true);
      writeResultFile(args, { ok: true, platform: 'weibo', listChannels: res.list || [] });
      if (session.driver === 'ego') {
        console.log('spaceId : ' + session.spaceId);
        process.exitCode = 0;
      } else process.exit(0);
      return;
    }

    if (sub === 'all') {
      await uploadVideo(page, videoFile, force);
    }
    if (sub === 'fill' || sub === 'all') {
      await fillTitleAndDesc(page, title, bodyText, force);
    }
    if (sub === 'cover' || (sub === 'all' && coverFile)) {
      await uploadCover(page, coverFile);
    }
    if (sub === 'channel' || (sub === 'all' && (channel || subChannel))) {
      await selectChannelAndSub(page, channel, subChannel, false);
    }
    if (sub === 'statement' || (sub === 'all' && !noDeclare && cfg.declareAi())) {
      await applyStatement(page);
    }

    const shotPath = await shot(page, `weibo-${sub}-ready`);
    console.log(`[weibo] ${sub} complete, stopped before Publish. shot=${shotPath}`);

    writeResultFile(args, {
      ok: true,
      platform: 'weibo',
      sub,
      url: await Promise.resolve(page.url()).catch(() => ''),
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
    console.error(`[weibo] error: ${err.message}`);
    if (page) await shot(page, `weibo-${sub}-error`);
    writeResultFile(args, { ok: false, platform: 'weibo', sub, error: err.message });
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
