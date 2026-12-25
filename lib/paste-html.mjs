// lib/paste-html.mjs — 把**已渲染好的 HTML 正文**送进富文本编辑器
//
// ── 为什么需要这个文件 ────────────────────────────────────────────────
// 长文线（翻译线）的正文是**上游渲染好的 HTML**（公众号那份带 inline style，
// 知乎那份是 86 个 <blockquote>），不是纯文本。浏览器填单只能把「富文本」送进去：
//   · 纯文本粘贴 → 排版全丢（86 个引用块变成一坨，读者体验直接崩）
//   · 逐张上传图片 → 图片位置对不上正文（插图是嵌在段落之间的）
//   → 只能**把 HTML 原样粘进去**。
//
// 但「粘 HTML」有三条路，各平台/各编辑器的支持度不同：
//   ① 剪贴板 API 写 text/html + Ctrl+V —— 成功率最高，但要求页面有焦点、
//      且浏览器给了 clipboard-write 权限
//   ② execCommand('insertHTML') —— 老路但 Chrome 仍支持，插到光标处
//   ③ 直接改 innerHTML + 派发 input 事件 —— 兜底；框架受控编辑器可能不认
//
// ⚠️ **mp（公众号）编辑器：只有策略①剪贴板是干净的**（2026-11-26 实测）：
//    走策略② execCommand('insertHTML') 时，mp 会把「归一化文本模型 + 原始 HTML 源」
//    **两份都存进草稿** → 正文在读者眼里出现两遍（实测草稿 286614 字符 / 12 个 img 节点
//    但只有 6 个唯一 src，「体例」出现 2 次）；同期的 md 导入稿与 11-15 的剪贴板稿都是干净的。
//    → **公众号通道必须让剪贴板策略成功**（ego lite 会弹权限提示，需要用户点一次「允许」）。
//
// ⚠️ **每条路都必须回读验证**：填进去之后读回编辑器的文字长度和图片数，
//    跟源文对不上就**清空换下一条路**。绝不「粘完就算数」——
//    知乎/B站的编辑器会静默剥掉一部分内容，粘坏了页面看起来是「有内容」的。
//
// ⚠️ **绝不在这里点「发布」**。本文件只管把正文放进去。

/** 读编辑器当前状态（文字长度 / 图片数 / 已加载图片数） */
export async function readEditorState(page, selector) {
  return page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return { found: false };
      const text = (ed.innerText || ed.textContent || '').replace(/\u200b/g, '');
      // ⚠️ **字数按 textContent 数，不能按 innerText**（2026-11-11 实测踩过）：
      //    innerText 是**渲染后**的文本 —— 编辑器把某些块（如引用块）渲染成
      //    display:none 的占位时，innerText 就**看不到那些字**了 →
      //    正文明明粘进去了（HTML 长度对得上），却被判成「粘不进去」。
      //    textContent 是 DOM 事实：内容在就在，与怎么渲染无关。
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

/** 清空编辑器（换策略前必须清 —— 否则两段内容会叠在一起；绝不对 Draft.js 执行 innerHTML=''，否则会销毁 data-contents 导致永久无法粘贴） */
export async function clearEditor(page, selector) {
  return page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return false;
      const curText = (ed.textContent || '').replace(/\u200b/g, '').trim();
      if (!curText.length) return true;
      const isDraftJs = ed.classList.contains('public-DraftEditor-content') || !!ed.querySelector('[data-contents="true"]');
      ed.focus();
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      } catch (_) {
        /* 落到下面兜底 */
      }
      if (!isDraftJs && (ed.innerText || '').trim().length) {
        ed.innerHTML = '';
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      }
      return true;
    }, selector)
    .catch(() => false);
}

/** 策略①：剪贴板写 text/html，然后真鼠标聚焦编辑器 + Ctrl+v（小写 v，避免 Shift+Ctrl+V 纯文本粘贴；先经 CDP 预授权剪贴板） */
async function viaClipboard(page, selector, html) {
  try {
    const curUrl = await page.url().catch(() => '');
    const origin = curUrl ? new URL(curUrl).origin : '';
    if (origin && typeof page.cdp === 'function') {
      await page.cdp('Browser.grantPermissions', {
        permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
        origin,
      }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  // ⚠ 2026-12-19 实测（知乎 Draft.js 编辑器）：仅靠 DOM ed.focus() 不会把浏览器键盘焦点和光标真正落进 Draft.js，
  //   必须真鼠标点进编辑器内部，且发送小写 Control+v（大写 Control+V 会带 Shift 触发纯文本粘贴/被 Draft.js 忽略）！
  const edPos = await page
    .evaluate((sel) => {
      const ed = sel ? document.querySelector(sel) : document.querySelector('[contenteditable="true"]');
      if (!ed) return null;
      ed.scrollIntoView({ block: 'center', inline: 'center' });
      const r = ed.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      return { x: r.x + Math.min(80, r.width / 2), y: r.y + Math.min(36, r.height / 2) };
    }, selector)
    .catch(() => null);
  if (edPos) {
    await page.mouse.click(edPos.x, edPos.y, { label: '聚焦正文编辑器' }).catch(() => {});
    await new Promise((r) => setTimeout(r, 250));
  }
  const wrote = await page.evaluate(async (h) => {
    try {
      if (!navigator.clipboard || !window.ClipboardItem) return { ok: false, why: '浏览器没有 Clipboard API' };
      const tmp = document.createElement('div');
      tmp.innerHTML = h;
      const plain = (tmp.innerText || tmp.textContent || '').trim() || h;
      const htmlBlob = new Blob([h], { type: 'text/html' });
      const textBlob = new Blob([plain], { type: 'text/plain' });
      const item = new ClipboardItem({ 'text/html': htmlBlob, 'text/plain': textBlob });
      await navigator.clipboard.write([item]);
      return { ok: true };
    } catch (e) {
      return { ok: false, why: String(e && e.message ? e.message : e) };
    }
  }, html);
  if (!wrote.ok) return { ok: false, how: '剪贴板', why: wrote.why };
  await page.keyboard.press('Control+v');
  return { ok: true, how: '剪贴板(text/html) + Ctrl+v' };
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

/**
 * 把 HTML 正文粘进编辑器，**逐条策略试 + 回读验证**。
 *
 * @param {object} page
 * @param {string} selector 编辑器选择器（找不到就退到第一个 [contenteditable=true]）
 * @param {string} html
 * @param {object} o
 * @param {number} o.expectChars 源文去空白后的字数（下限校验用）
 * @param {number} o.expectImgs  源文里的图片数
 * @param {Function} o.log
 * @param {Function} o.warn
 * @returns {{ok:boolean, how?:string, state?:object, tried?:Array}}
 */
export async function pasteHtml(page, selector, html, o = {}) {
  const log = o.log || (() => {});
  const warn = o.warn || (() => {});
  const expectChars = Number(o.expectChars || 0);
  const expectImgs = Number(o.expectImgs || 0);
  const tried = [];

  const ALL = [
    ['剪贴板', viaClipboard],
    ['execCommand', viaExecCommand],
    ['innerHTML', viaInnerHtml],
  ];
  // ⚠️ **策略白名单**（2026-11-26 新增）：
  //   mp（公众号）编辑器走 execCommand(insertHTML) 会把「归一化文本模型 + 原始 HTML 源」
  //   **两份都存进草稿** → 正文在读者眼里出现两遍（实测草稿 286614 字符 / 12 个 img 节点
  //   但只有 6 个唯一 src，「体例」出现 2 次）。
  //   → 公众号通道**只许走剪贴板**；剪贴板不通就**失败并报清楚**，
  //     绝不静默降级到 execCommand（那会交出一份正文重复的稿子）。
  const allow = Array.isArray(o.strategies) && o.strategies.length
    ? o.strategies.map((s) => String(s))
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
    // ⚠ 仅当编辑器已有文字或图片时才清场；对刚打开的空白 Draft.js 编辑器绝不无故调用 execCommand/innerHTML 清空
    const preState = await readEditorState(page, selector);
    if (preState.found && (preState.chars > 0 || preState.imgs > 0)) {
      await clearEditor(page, selector);
    }
    const applied = await fn(page, selector, html);
    if (!applied.ok) {
      tried.push(name + '：' + (applied.why || '失败'));
      warn('粘 HTML 策略「' + name + '」失败：' + (applied.why || '未知') + ' → 换下一条');
      continue;
    }
    // 等编辑器渲染（图片加载要时间）
    await new Promise((r) => setTimeout(r, 1800));
    const st = await readEditorState(page, selector);
    if (!st.found) {
      tried.push(name + '：编辑器消失');
      continue;
    }
    const charsOk = !expectChars || st.chars >= expectChars * 0.9;
    const imgsOk = !expectImgs || st.imgs >= expectImgs;
    // ⚠️ **重复上限**（2026-11-26 新增）：正文被存了两遍时，字数是**够的** →
    //   只查下限抓不到（mp 的 execCommand 实测：草稿 2 倍正文，回读照样「通过」）。
    //   → 超过期望字数的 1.15 倍 = 判定重复，换策略。
    const maxChars = Number(o.maxChars || 0);
    const dup = maxChars ? st.chars > maxChars * 1.15 : false;
    if (dup) {
      tried.push(name + '：正文疑似重复（文字 ' + st.chars + ' > 期望 ' + maxChars + ' 的 1.15 倍）');
      warn(
        '粘 HTML 策略「' + name + '」回读**正文重复了**（文字 ' + st.chars + '，期望约 ' +
          maxChars + '）→ 这条策略会把正文存两遍，换下一条'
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
 * 按一组候选 placeholder / aria-label 找一个可见的输入框（标题框）。
 * @returns {{selector:string, value:string}|null}
 */
/**
 * 按一组候选 placeholder / aria-label 找一个可见的输入框（标题框）。
 *
 * ⚠️ **不靠 placeholder 直接拼 CSS 选择器** —— 页面上可能有多个同 placeholder 的元素
 *    （「标题」这种词很容易撞），拼出来的选择器会选到第一个而不是我们看中的那个。
 * → 命中后给元素打一个唯一标记（data-op-field），后续按标记操作。
 *
 * @returns {{selector:string, tag:string, ph:string}|null}
 */
export async function findInput(page, candidates, o = {}) {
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
          const id = '__op_field_' + Math.random().toString(36).slice(2, 12);
          el.setAttribute('data-op-field', id);
          return { selector: '[data-op-field="' + id + '"]', tag: el.tagName.toLowerCase(), ph: ph };
        }
      }
      return null;
    }, candidates)
    .catch(() => null);
}

/** 填标题并回读校验（框架不接值时会静默为空 → 必须回读） */
export async function fillTitle(page, sel, title) {
  await page.fill(sel, title);
  await new Promise((r) => setTimeout(r, 600));
  const v = await page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return '';
    return (el.value ?? el.innerText ?? el.textContent ?? '').trim();
  }, sel);
  return { ok: v === title.trim(), value: v };
}
