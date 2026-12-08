// lib/paste-html.cjs — 把已渲染好的 HTML 正文送进富文本编辑器
//
// 支持三条策略（并按白名单过滤 + 每条必须回读校验）：
//   1) clipboard  : 写 text/html 到剪贴板 + Ctrl+V
//   2) execCommand: document.execCommand('insertHTML')
//   3) innerHTML  : 直接设置 innerHTML + 派发 input 事件
//
// 绝不在这里点击任何发布按钮。

/** 读编辑器当前状态（文字长度 / 图片数 / 已加载图片数） */
async function readEditorState(page, selector) {
  return page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return { found: false };
      const text = (ed.innerText || ed.textContent || '').replace(/\u200b/g, '');
      // 字数按 textContent 计数：某些编辑器折叠/隐藏块时 innerText 会偏小
      const domText = (ed.textContent || '').replace(/\u200b/g, '');
      const imgs = [...ed.querySelectorAll('img')];
      return {
        found: true,
        chars: domText.replace(/\s+/g, '').length,
        rawChars: domText.length,
        innerChars: text.replace(/\s+/g, '').length,
        imgs: imgs.length,
        imgsLoaded: imgs.filter((i) => i.naturalWidth > 0).length,
        htmlLen: (ed.innerHTML || '').length,
        head: text.slice(0, 80),
        tail: text.slice(-140),
      };
    }, selector)
    .catch(() => ({ found: false }));
}

/** 清空编辑器（换策略前必须清，避免内容叠加） */
async function clearEditor(page, selector) {
  return page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return false;
      ed.focus();
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      } catch (_) {
        /* 落到下面兜底 */
      }
      if ((ed.innerText || '').trim().length) {
        ed.innerHTML = '';
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      }
      return true;
    }, selector)
    .catch(() => false);
}

/** 策略①：剪贴板写 text/html，然后 Ctrl+V */
async function viaClipboard(page, selector, html) {
  const wrote = await page.evaluate(
    async (args) => {
      const { sel, h } = args;
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (ed && ed.focus) ed.focus();
      try {
        if (!navigator.clipboard || !window.ClipboardItem) return { ok: false, why: '浏览器没有 Clipboard API' };
        const htmlBlob = new Blob([h], { type: 'text/html' });
        const textBlob = new Blob([h], { type: 'text/plain' });
        const item = new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob });
        await navigator.clipboard.write([item]);
        return { ok: true };
      } catch (e) {
        return { ok: false, why: String(e && e.message ? e.message : e) };
      }
    },
    { sel: selector, h: html }
  );
  if (!wrote.ok) return { ok: false, how: 'clipboard', why: wrote.why };
  await page.keyboard.press('Control+V');
  return { ok: true, how: '剪贴板(text/html) + Ctrl+V' };
}

/** 策略②：execCommand('insertHTML') */
async function viaExecCommand(page, selector, html) {
  const r = await page.evaluate(
    (args) => {
      const { sel, h } = args;
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return { ok: false, why: '找不到编辑器' };
      ed.focus();
      try {
        const done = document.execCommand('insertHTML', false, h);
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
        return { ok: !!done, why: done ? '' : 'execCommand 返回 false' };
      } catch (e) {
        return { ok: false, why: String(e && e.message ? e.message : e) };
      }
    },
    { sel: selector, h: html }
  );
  if (!r.ok) return { ok: false, how: 'execCommand', why: r.why };
  return { ok: true, how: 'execCommand(insertHTML)' };
}

/** 策略③：直接改 innerHTML + 派发 input */
async function viaInnerHtml(page, selector, html) {
  const r = await page.evaluate(
    (args) => {
      const { sel, h } = args;
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return { ok: false, why: '找不到编辑器' };
      ed.focus();
      ed.innerHTML = h;
      ed.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      return { ok: true };
    },
    { sel: selector, h: html }
  );
  if (!r.ok) return { ok: false, how: 'innerHTML', why: r.why };
  return { ok: true, how: 'innerHTML + input 事件' };
}

const STRATEGY_ALIASES = {
  clipboard: 'clipboard',
  '剪贴板': 'clipboard',
  execCommand: 'execCommand',
  innerHTML: 'innerHTML',
};

/**
 * 把 HTML 正文粘进编辑器，逐条策略试 + 回读验证。
 *
 * @param {object} page
 * @param {string} selector 编辑器选择器（找不到就退到第一个 [contenteditable=true]）
 * @param {string} html
 * @param {object} o
 * @param {number} [o.expectChars] 源文去空白后的字数（下限校验用）
 * @param {number} [o.expectImgs]  源文里的图片数
 * @param {number} [o.maxChars]    重复上限（超过 1.15 倍判定为重复粘贴）
 * @param {string[]} [o.strategies] 策略白名单：'clipboard' | 'execCommand' | 'innerHTML'
 * @param {Function} [o.log]
 * @param {Function} [o.warn]
 * @returns {Promise<{ok:boolean, how?:string, state?:object, tried?:Array}>}
 */
async function pasteHtml(page, selector, html, o = {}) {
  const log = o.log || (() => {});
  const warn = o.warn || (() => {});
  const expectChars = Number(o.expectChars || 0);
  const expectImgs = Number(o.expectImgs || 0);
  const tried = [];

  const ALL = [
    ['clipboard', viaClipboard],
    ['execCommand', viaExecCommand],
    ['innerHTML', viaInnerHtml],
  ];

  const allow = Array.isArray(o.strategies) && o.strategies.length
    ? o.strategies.map((s) => STRATEGY_ALIASES[String(s)] || String(s))
    : null;
  const strategies = allow ? ALL.filter(([n]) => allow.includes(n)) : ALL;
  if (!strategies.length) {
    return {
      ok: false,
      state: null,
      tried: ['策略白名单里没有可用策略：' + (allow || []).join('、')],
    };
  }

  for (const [name, fn] of strategies) {
    await clearEditor(page, selector);
    const applied = await fn(page, selector, html);
    if (!applied.ok) {
      tried.push(name + '：' + (applied.why || '失败'));
      warn('粘 HTML 策略「' + name + '」失败：' + (applied.why || '未知') + ' → 换下一条');
      continue;
    }
    await new Promise((r) => setTimeout(r, 1800));
    const st = await readEditorState(page, selector);
    if (!st.found) {
      tried.push(name + '：编辑器消失');
      continue;
    }
    const charsOk = !expectChars || st.chars >= expectChars * 0.9;
    const imgsOk = !expectImgs || st.imgs >= expectImgs;
    const maxChars = Number(o.maxChars || 0);
    const dup = maxChars ? st.chars > maxChars * 1.15 : false;
    if (dup) {
      tried.push(name + '：正文疑似重复（文字 ' + st.chars + ' > 期望 ' + maxChars + ' 的 1.15 倍）');
      warn(
        '粘 HTML 策略「' + name + '」回读正文重复了（文字 ' + st.chars + '，期望约 ' +
          maxChars + '）→ 换下一条'
      );
      continue;
    }
    if (!charsOk || !imgsOk) {
      tried.push(
        name + '：文字 ' + st.chars + '/' + expectChars + '，图 ' + st.imgs + '/' + expectImgs
      );
      warn(
        '粘 HTML 策略「' + name + '」回读对不上（文字 ' + st.chars + '/' + expectChars +
          '，图 ' + st.imgs + '/' + expectImgs + '）→ 换下一条'
      );
      continue;
    }
    log('正文已粘入（' + applied.how + '）：' + st.chars + ' 字，' + st.imgs + ' 张图');
    return { ok: true, how: applied.how, state: st, tried };
  }
  const st = await readEditorState(page, selector);
  return { ok: false, state: st, tried };
}

/**
 * 按一组候选 placeholder / aria-label 找一个可见输入框，并打上唯一标记 data-kit-field。
 *
 * @returns {Promise<{selector:string, tag:string, ph:string}|null>}
 */
async function findInput(page, candidates) {
  return page
    .evaluate((cands) => {
      const all = [
        ...document.querySelectorAll('input'),
        ...document.querySelectorAll('textarea'),
        ...document.querySelectorAll('[contenteditable="true"]'),
      ];
      for (const c of cands) {
        for (const el of all) {
          const ph =
            el.getAttribute('placeholder') ||
            el.getAttribute('aria-label') ||
            el.getAttribute('data-placeholder') ||
            '';
          const type = (el.getAttribute('type') || '').toLowerCase();
          if (type === 'file' || type === 'hidden') continue;
          const hay =
            ph +
            ' ' +
            (el.getAttribute('aria-label') || '') +
            ' ' +
            (el.getAttribute('name') || '');
          if (!hay.includes(c)) continue;
          const r = el.getBoundingClientRect();
          if (r.width < 40 || r.height < 12) continue;
          const id = '__kit_field_' + Math.random().toString(36).slice(2, 12);
          el.setAttribute('data-kit-field', id);
          return { selector: '[data-kit-field="' + id + '"]', tag: el.tagName.toLowerCase(), ph };
        }
      }
      return null;
    }, candidates)
    .catch(() => null);
}

/** 填标题并回读校验 */
async function fillTitle(page, sel, title) {
  await page.fill(sel, title);
  await new Promise((r) => setTimeout(r, 600));
  const v = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return '';
    return (el.value ?? el.innerText ?? el.textContent ?? '').trim();
  }, sel);
  return { ok: v === title.trim(), value: v };
}

module.exports = {
  readEditorState,
  clearEditor,
  pasteHtml,
  findInput,
  fillTitle,
};
