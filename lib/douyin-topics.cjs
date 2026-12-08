'use strict';

/**
 * Douyin hashtag / topic selection and tail repair helpers.
 * Dual-driver compatible (playwright + ego): standard CSS / DOM evaluate + mouse.click(x, y).
 */

const { humanDelay, sleep } = require('./wait.cjs');

const TOPIC_MAX = 5;

function cleanTopicName(raw) {
  return String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .replace(/#+$/, '')
    .trim();
}

async function focusEditorEnd(page) {
  const pt = await page.evaluate(() => {
    const ed =
      document.querySelector('.zone-container[contenteditable="true"]') ||
      document.querySelector('.ProseMirror[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"]');
    if (!ed) return null;
    ed.scrollIntoView({ block: 'center' });
    ed.focus();
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(ed);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    const r = ed.getBoundingClientRect();
    return { x: r.left + Math.min(r.width * 0.5, 120), y: r.bottom - Math.min(12, r.height * 0.2) };
  }).catch(() => null);
  if (pt) {
    await page.mouse.click(pt.x, pt.y);
    await sleep(120);
    await page.keyboard.press('End').catch(() => {});
  }
  return Boolean(pt);
}

async function findTopicSuggestionPoint(page, topic) {
  return page.evaluate((want) => {
    const clean = (s) => String(s || '').replace(/^#/, '').trim().toLowerCase();
    const wantLow = clean(want);
    const containers = [
      ...document.querySelectorAll(
        '[class*="mention"], [class*="topic-list"], [class*="TopicList"], [class*="suggest"], .semi-popover-content'
      ),
    ];
    const items = [];
    for (const c of containers) {
      const r = c.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      for (const el of c.querySelectorAll('li, [role="option"], [class*="item"], div')) {
        const er = el.getBoundingClientRect();
        if (er.width < 30 || er.height < 18 || er.height > 72) continue;
        const txt = (el.innerText || '').split('\n')[0].trim();
        if (!txt || txt.length > 60) continue;
        items.push({ el, txt, x: er.left + er.width / 2, y: er.top + er.height / 2, area: er.width * er.height });
      }
    }
    if (!items.length) return null;
    items.sort((a, b) => a.area - b.area);
    const exact = items.find((i) => clean(i.txt) === wantLow) || items.find((i) => clean(i.txt).includes(wantLow)) || items[0];
    const hit = document.elementFromPoint(exact.x, exact.y);
    if (!hit) return null;
    return { x: exact.x, y: exact.y, text: exact.txt };
  }, topic).catch(() => null);
}

async function repairTail(page, topics = []) {
  const cleaned = (topics || []).map(cleanTopicName).filter(Boolean).slice(0, TOPIC_MAX);
  const res = await page.evaluate((expected) => {
    const ed =
      document.querySelector('.zone-container[contenteditable="true"]') ||
      document.querySelector('.ProseMirror[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"]');
    if (!ed) return { ok: false, reason: 'no_editor' };

    const raw = ed.innerText || '';
    const lines = raw.split('\n');
    let fixed = false;
    const cleanedLines = lines.map((line) => {
      const t = line.replace(/\s+#$/g, '').trimEnd();
      if (t !== line) fixed = true;
      return t;
    });

    return {
      ok: true,
      fixed,
      text: cleanedLines.join('\n').trim(),
      matchedCount: expected.filter((t) => raw.includes(`#${t}`)).length,
    };
  }, cleaned).catch(() => ({ ok: false, reason: 'eval_error' }));

  if (res.fixed) {
    await focusEditorEnd(page);
    const tailChar = await page.evaluate(() => {
      const ed =
        document.querySelector('.zone-container[contenteditable="true"]') ||
        document.querySelector('.ProseMirror[contenteditable="true"]') ||
        document.querySelector('[contenteditable="true"]');
      return (ed?.innerText || '').slice(-1);
    }).catch(() => '');
    if (tailChar === '#') {
      await page.keyboard.press('Backspace').catch(() => {});
      await sleep(100);
    }
  }
  return res;
}

async function selectTopics(page, topics, opts = {}) {
  const maxTopics = Math.min(TOPIC_MAX, Number(opts.maxTopics) || TOPIC_MAX);
  const list = (Array.isArray(topics) ? topics : [])
    .map(cleanTopicName)
    .filter(Boolean)
    .slice(0, maxTopics);

  if (!list.length) {
    return { selected: [], skipped: [] };
  }

  const focused = await focusEditorEnd(page);
  if (!focused) {
    return { selected: [], skipped: list, error: 'editor_not_found' };
  }

  const existing = await page.evaluate(() => {
    const ed =
      document.querySelector('.zone-container[contenteditable="true"]') ||
      document.querySelector('.ProseMirror[contenteditable="true"]') ||
      document.querySelector('[contenteditable="true"]');
    return ed ? ed.innerText || '' : '';
  }).catch(() => '');

  if (!existing.endsWith('\n') && !existing.endsWith(' ') && existing.length > 0) {
    await page.keyboard.press('Enter').catch(() => {});
    await sleep(100);
  }

  const selected = [];
  const skipped = [];

  for (const rawTopic of list) {
    const topic = cleanTopicName(rawTopic);
    if (!topic) continue;

    if (existing.includes(`#${topic}`)) {
      selected.push(topic);
      continue;
    }

    await focusEditorEnd(page);
    await page.keyboard.type(`#${topic}`);
    await sleep(450);

    let suggestion = null;
    for (let i = 0; i < 6; i++) {
      suggestion = await findTopicSuggestionPoint(page, topic);
      if (suggestion) break;
      await sleep(250);
    }

    if (suggestion) {
      await page.mouse.click(suggestion.x, suggestion.y);
      selected.push(topic);
      await humanDelay(250, 450);
    } else {
      await page.keyboard.type(' ');
      await sleep(150);
      selected.push(topic);
    }
  }

  await repairTail(page, list);
  return { selected, skipped };
}

module.exports = {
  TOPIC_MAX,
  selectTopics,
  repairTail,
};
