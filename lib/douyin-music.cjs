'use strict';

/**
 * Douyin background music selection helpers for image-text posts.
 * Dual-driver compatible: standard CSS / DOM evaluate + mouse.click(x, y).
 */

const { humanDelay, waitFor, sleep } = require('./wait.cjs');

const DEFAULT_BUDGET_MS = 20_000;

function normSong(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\-_—–·.,!?'"`~()\[\]{}（）【】《》<>:：;；/\\]+/g, '')
    .trim();
}

function pickSongCandidate(items, want) {
  if (!Array.isArray(items) || !items.length) return null;
  const wantRaw = String(want || '').trim();
  const wantNorm = normSong(wantRaw);
  const scored = items
    .map((item, idx) => {
      const title = String(item?.title || item?.name || '').trim();
      const tNorm = normSong(title);
      let score = 0;
      if (title === wantRaw) score = 100;
      else if (tNorm && tNorm === wantNorm) score = 90;
      else if (tNorm && wantNorm && (tNorm.includes(wantNorm) || wantNorm.includes(tNorm))) score = 70;
      else score = 10;
      return { ...item, idx, score };
    })
    .filter((x) => x.score >= 70 || (!wantNorm && x.score > 0));

  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored[0];
}

async function readApplied(page) {
  return page.evaluate(() => {
    const labels = [...document.querySelectorAll('div, span, p, button')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.height > 80) return false;
      const t = (el.innerText || '').trim();
      return /选择音乐|更换音乐|当前配乐|配乐/.test(t) || el.closest('[class*="music"], [class*="Music"]');
    });
    for (const el of labels) {
      const row = el.closest('[class*="music"], [class*="Music"]') || el.parentElement;
      const text = (row?.innerText || '').trim();
      if (!text || /^(选择音乐|添加音乐|配乐)$/.test(text)) continue;
      if (/更换音乐|取消|删除|重选/.test(text)) {
        const cleaned = text
          .replace(/更换音乐|选择音乐|添加音乐|配乐|取消|删除|重选/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleaned) return { applied: true, name: cleaned, raw: text };
      }
    }
    return { applied: false, name: '', raw: '' };
  }).catch(() => ({ applied: false, name: '', raw: '' }));
}

async function listVisibleSongs(page) {
  return page.evaluate(() => {
    const panel =
      document.querySelector('[class*="music-panel"], [class*="musicPanel"], [class*="MusicDrawer"], .semi-sidesheet-body') ||
      document.querySelector('[role="dialog"]');
    const scope = panel || document.body;
    const rows = [...scope.querySelectorAll('[class*="song"], [class*="music-item"], [class*="musicItem"], li, [role="listitem"]')].filter(
      (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height >= 28 && r.height <= 120;
      }
    );

    const out = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const txt = (row.innerText || '').split('\n').map((l) => l.trim()).filter(Boolean);
      if (!txt.length) continue;
      const r = row.getBoundingClientRect();
      const useBtn = [...row.querySelectorAll('button, [role="button"], span, div')].find(
        (b) => /^(使用|选择|应用)$/.test((b.innerText || '').trim())
      );
      const ur = useBtn ? useBtn.getBoundingClientRect() : null;
      out.push({
        idx: i,
        title: txt[0],
        author: txt[1] || '',
        top: r.top,
        useX: ur && ur.width > 0 ? ur.left + ur.width / 2 : r.right - 36,
        useY: ur && ur.height > 0 ? ur.top + ur.height / 2 : r.top + r.height / 2,
      });
    }
    return out;
  }).catch(() => []);
}

async function findSong(page, want) {
  const rows = await listVisibleSongs(page);
  return pickSongCandidate(rows, want);
}

async function scrollSongIntoView(page, want) {
  const pt = await page.evaluate((target) => {
    const clean = (s) =>
      String(s || '')
        .toLowerCase()
        .replace(/[\s\-_—–·.,!?'"`~()\[\]{}（）【】《》<>:：;；/\\]+/g, '')
        .trim();
    const wantNorm = clean(target);
    const panel =
      document.querySelector('[class*="music-panel"], [class*="musicPanel"], [class*="MusicDrawer"], .semi-sidesheet-body') ||
      document.querySelector('[role="dialog"]') ||
      document.body;
    const rows = [...panel.querySelectorAll('[class*="song"], [class*="music-item"], [class*="musicItem"], li, [role="listitem"]')];
    for (const row of rows) {
      const firstLine = ((row.innerText || '').split('\n')[0] || '').trim();
      const fNorm = clean(firstLine);
      if (!fNorm) continue;
      if (fNorm === wantNorm || fNorm.includes(wantNorm) || wantNorm.includes(fNorm)) {
        row.scrollIntoView({ block: 'center' });
        const r = row.getBoundingClientRect();
        const useBtn = [...row.querySelectorAll('button, [role="button"], span, div')].find(
          (b) => /^(使用|选择|应用)$/.test((b.innerText || '').trim())
        );
        const ur = useBtn ? useBtn.getBoundingClientRect() : null;
        return {
          title: firstLine,
          x: ur && ur.width > 0 ? ur.left + ur.width / 2 : r.right - 36,
          y: ur && ur.height > 0 ? ur.top + ur.height / 2 : r.top + r.height / 2,
        };
      }
    }
    return null;
  }, want).catch(() => null);
  return pt;
}

async function closeMusicPanel(page) {
  for (let i = 0; i < 3; i++) {
    const closePt = await page.evaluate(() => {
      const panel =
        document.querySelector('.semi-sidesheet, [class*="music-panel"], [class*="MusicDrawer"], [role="dialog"]');
      if (!panel) return null;
      const pr = panel.getBoundingClientRect();
      if (pr.width <= 0 || pr.height <= 0) return null;
      const btn =
        panel.querySelector('.semi-sidesheet-close, button[aria-label="close"], [class*="close"]') ||
        [...panel.querySelectorAll('button, [role="button"]')].find((b) => /^[×✕关闭]$/.test((b.innerText || '').trim()));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }).catch(() => null);

    if (!closePt) break;
    await page.mouse.click(closePt.x, closePt.y);
    await sleep(250);
  }
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(200);
}

async function openMusicTrigger(page) {
  const pt = await page.evaluate(() => {
    const candidates = [...document.querySelectorAll('button, [role="button"], span, div')].filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.width > 260 || r.height > 64) return false;
      const txt = (el.innerText || '').trim();
      return /^(选择音乐|添加音乐|更换音乐|点击添加音乐|去选择)$/.test(txt);
    });
    if (!candidates.length) return null;
    candidates.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
    const el = candidates[0];
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (!pt) return false;
  await page.mouse.click(pt.x, pt.y);
  await sleep(500);
  return true;
}

async function scanFavorites(page, want) {
  const favTab = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('[role="tab"], .semi-tabs-tab, button, div, span')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 16 && r.height > 16 && r.height < 64 && /^(我的收藏|收藏)$/.test((el.innerText || '').trim());
    });
    if (!tabs.length) return null;
    const r = tabs[0].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }).catch(() => null);

  if (favTab) {
    await page.mouse.click(favTab.x, favTab.y);
    await sleep(500);
  }

  for (let pass = 0; pass < 4; pass++) {
    const match = await findSong(page, want);
    if (match) return match;
    await page.evaluate(() => {
      const scroller =
        document.querySelector('.semi-sidesheet-body, [class*="music-list"], [class*="songList"]') ||
        document.querySelector('[role="dialog"]');
      if (scroller) scroller.scrollTop += 320;
    }).catch(() => {});
    await sleep(300);
  }
  return null;
}

async function searchMusicInPanel(page, want) {
  const inputSel = await page.evaluate(() => {
    const panel =
      document.querySelector('.semi-sidesheet, [class*="music-panel"], [class*="MusicDrawer"], [role="dialog"]') ||
      document.body;
    const inp = [...panel.querySelectorAll('input')].find((i) => {
      const ph = i.getAttribute('placeholder') || '';
      const r = i.getBoundingClientRect();
      return r.width > 60 && r.height > 16 && (/搜索|音乐|歌曲/.test(ph) || i.type === 'search' || i.type === 'text');
    });
    if (!inp) return null;
    inp.setAttribute('data-pk-music-search', '1');
    return 'input[data-pk-music-search="1"]';
  }).catch(() => null);

  if (!inputSel) return null;
  await page.fill(inputSel, String(want));
  await page.keyboard.press('Enter').catch(() => {});
  await sleep(900);
  return findSong(page, want);
}

async function verifyUseLanding(page, x, y) {
  const landed = await page.evaluate(
    ({ cx, cy }) => {
      const hit = document.elementFromPoint(cx, cy);
      if (!hit) return { ok: false };
      return { ok: true, tag: hit.tagName, text: (hit.innerText || '').trim().slice(0, 40) };
    },
    { cx: x, cy: y }
  ).catch(() => ({ ok: false }));
  if (!landed.ok) return false;
  await page.mouse.click(x, y);
  await sleep(450);
  return true;
}

async function selectMusic(page, musicName, opts = {}) {
  const want = String(musicName || '').trim();
  if (!want) return { ok: false, reason: 'empty_music_name' };

  const budgetMs = Number(opts.budgetMs) || DEFAULT_BUDGET_MS;
  const deadline = Date.now() + budgetMs;

  const before = await readApplied(page);
  if (before.applied && normSong(before.name) === normSong(want)) {
    return { ok: true, already: true, applied: before.name };
  }

  const opened = await openMusicTrigger(page);
  if (!opened) {
    return { ok: false, reason: 'music_trigger_not_found' };
  }

  try {
    let candidate = await scanFavorites(page, want);
    if (!candidate && Date.now() < deadline) {
      candidate = await searchMusicInPanel(page, want);
    }
    if (!candidate) {
      return { ok: false, reason: 'song_not_found', want };
    }

    const scrolled = await scrollSongIntoView(page, candidate.title || want);
    const clickPt = scrolled || { x: candidate.useX, y: candidate.useY };
    const clicked = await verifyUseLanding(page, clickPt.x, clickPt.y);
    if (!clicked) {
      return { ok: false, reason: 'use_button_blocked', want };
    }

    await humanDelay(300, 500);
    const after = await waitFor(
      async () => {
        const st = await readApplied(page);
        return st.applied ? st : null;
      },
      { timeout: Math.min(5000, Math.max(1500, deadline - Date.now())), step: 300, label: 'music applied' }
    ).catch(() => readApplied(page));

    return {
      ok: Boolean(after?.applied),
      applied: after?.name || candidate.title,
      want,
    };
  } finally {
    await closeMusicPanel(page);
  }
}

module.exports = {
  selectMusic,
  readApplied,
  findSong,
  scrollSongIntoView,
  closeMusicPanel,
  scanFavorites,
  pickSongCandidate,
  normSong,
};
