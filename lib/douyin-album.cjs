'use strict';

/**
 * Douyin album (合集) selection and assertion helpers.
 * Dual-driver compatible: uses standard CSS DOM evaluate + mouse.click instead of driver-specific selector engines.
 */

const { humanDelay, sleep } = require('./wait.cjs');

function normalizeAlbumValue(s) {
  return String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function readAlbumValue(page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('div, section, label')].filter((el) => {
      const t = (el.innerText || '').trim();
      return t.includes('合集') && t.length < 120;
    });
    for (const row of rows) {
      const sel = row.querySelector('.semi-select-selection-text, .semi-select-content-wrapper');
      if (sel) {
        const val = (sel.innerText || '').replace(/\s+/g, ' ').trim();
        if (val && !/^(请选择合集|选择合集|添加合集)$/.test(val)) {
          return val;
        }
      }
    }
    return '';
  }).catch(() => '');
}

async function openAlbumDropdown(page) {
  const pt = await page.evaluate(() => {
    const containers = [...document.querySelectorAll('div, section')].filter((el) => {
      const txt = (el.innerText || '').trim();
      return /添加到合集|合集/.test(txt) && txt.length < 160;
    });
    for (const c of containers) {
      const sel = c.querySelector('.semi-select');
      if (!sel) continue;
      sel.scrollIntoView({ block: 'center' });
      const r = sel.getBoundingClientRect();
      if (r.width > 30 && r.height > 18) {
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
    }
    return null;
  }).catch(() => null);

  if (!pt) return false;
  await page.mouse.click(pt.x, pt.y);
  await sleep(400);
  return true;
}

async function findAlbumOption(page, want) {
  const normWant = normalizeAlbumValue(want);
  if (!normWant) return null;

  return page.evaluate((target) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const list = document.querySelector('.semi-select-option-list');
    if (!list) return null;
    const opts = [...list.querySelectorAll('.semi-select-option')];
    for (const opt of opts) {
      const title = norm(opt.getAttribute('title') || opt.innerText || '');
      if (title === target || title.includes(target)) {
        opt.scrollIntoView({ block: 'center' });
        const r = opt.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        const inside = Boolean(hit && (hit === opt || opt.contains(hit)));
        return { title, x: cx, y: cy, inside };
      }
    }
    return null;
  }, normWant).catch(() => null);
}

async function clickAlbumOption(page, want) {
  for (let scrollStep = 0; scrollStep < 8; scrollStep++) {
    const opt = await findAlbumOption(page, want);
    if (opt && opt.inside) {
      await page.mouse.click(opt.x, opt.y);
      await humanDelay(250, 450);
      return { ok: true, selected: opt.title };
    }
    const scrolled = await page.evaluate(() => {
      const list = document.querySelector('.semi-select-option-list');
      if (!list) return false;
      const prev = list.scrollTop;
      list.scrollTop += 200;
      return list.scrollTop !== prev;
    }).catch(() => false);
    if (!scrolled) break;
    await sleep(180);
  }
  return { ok: false, reason: `album option not found: ${want}` };
}

async function assertAlbum(page, want) {
  const normWant = normalizeAlbumValue(want);
  const actual = normalizeAlbumValue(await readAlbumValue(page));
  if (!actual || (!actual.includes(normWant) && actual !== normWant)) {
    throw new Error(`Album assertion failed: expected "${normWant}", got "${actual || '(empty)'}"`);
  }
  return actual;
}

async function selectAlbum(page, albumName, opts = {}) {
  const want = normalizeAlbumValue(albumName);
  if (!want) return { ok: false, reason: 'empty_album_name' };

  const current = normalizeAlbumValue(await readAlbumValue(page));
  if (current === want || current.includes(want)) {
    return { ok: true, already: true, value: current };
  }

  const opened = await openAlbumDropdown(page);
  if (!opened) {
    throw new Error('Could not find Douyin album (.semi-select) dropdown.');
  }

  const clicked = await clickAlbumOption(page, want);
  if (!clicked.ok) {
    await page.keyboard.press('Escape').catch(() => {});
    throw new Error(clicked.reason || `Failed to select album: ${want}`);
  }

  if (opts.verify !== false) {
    const confirmed = await assertAlbum(page, want);
    return { ok: true, value: confirmed };
  }
  return { ok: true, value: clicked.selected };
}

module.exports = {
  normalizeAlbumValue,
  readAlbumValue,
  findAlbumOption,
  clickAlbumOption,
  selectAlbum,
  assertAlbum,
};
