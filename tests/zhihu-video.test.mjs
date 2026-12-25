// tests/zhihu-video.test.mjs — R17C/D/E zhihu.video offline fake-DOM regression

import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.__OP_NO_AUTORUN = true;
const zv = await import('../platforms/zhihu-video.mjs');
delete globalThis.__OP_NO_AUTORUN;

class FakeEl {
  constructor(tag, { cls = '', text = '', attrs = {}, rect = { x: 0, y: 0, width: 0, height: 0 }, onClick = null, offsetParent = null } = {}) {
    this.tagName = String(tag).toUpperCase();
    this.className = cls;
    this.attrs = { ...attrs };
    if (cls) this.attrs.class = cls;
    this._ownText = text;
    this._rect = rect;
    this._onClick = onClick;
    this.children = [];
    this.parentElement = null;
    this.offsetParent = offsetParent;
    this.checked = Boolean(attrs.checked);
    this.innerHTML = '';
    this.style = {};
  }
  get textContent() {
    return this._ownText + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._ownText = String(v);
  }
  getAttribute(k) {
    if (k === 'class') return this.attrs.class ?? (typeof this.className === 'string' ? this.className : null);
    return this.attrs[k] ?? null;
  }
  appendChild(c) {
    c.parentElement = this;
    this.children.push(c);
    return c;
  }
  getBoundingClientRect() {
    return { ...this._rect, top: this._rect.y, left: this._rect.x, right: this._rect.x + this._rect.width, bottom: this._rect.y + this._rect.height };
  }
  scrollIntoView() {}
  closest(sel) {
    const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
    let cur = this;
    while (cur) {
      if (parts.some((p) => matchesSimple(cur, p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  querySelectorAll(sel) {
    const out = [];
    const walk = (n) => {
      for (const ch of n.children) {
        if (matchesSelector(ch, sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  click() {
    if (typeof this._onClick === 'function') this._onClick(this);
  }
}

function matchesSimple(el, raw) {
  let s = raw.trim();
  if (!s) return false;
  const tagM = s.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagM) {
    if (el.tagName !== tagM[0].toUpperCase()) return false;
    s = s.slice(tagM[0].length);
  }
  const attrRe = /\[([^\]=*]+)(\*?=)(?:"([^"]*)"|'([^']*)'|([^\]]*))\]|\[([^\]=]+)\]/g;
  let am;
  while ((am = attrRe.exec(s))) {
    if (am[6]) {
      if (el.getAttribute(am[6].trim()) === null) return false;
    } else {
      const actual = el.getAttribute(am[1].trim());
      if (actual === null) return false;
      const v = am[3] ?? am[4] ?? am[5] ?? '';
      if (am[2] === '*=' ? !String(actual).includes(v) : actual !== v) return false;
    }
  }
  s = s.replace(attrRe, '');
  const clsList = String(el.className || '').split(/\s+/).filter(Boolean);
  let cm;
  const clsRe = /\.([a-zA-Z0-9_-]+)/g;
  while ((cm = clsRe.exec(s))) {
    if (!clsList.includes(cm[1])) return false;
  }
  return true;
}

function matchesSelector(el, sel) {
  return sel.split(',').some((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length || !matchesSimple(el, tokens[tokens.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = tokens.length - 2; i >= 0; i--) {
      while (cur && !matchesSimple(cur, tokens[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

function makePage(doc, { onClickAt = null } = {}) {
  const clicks = [];
  return {
    clicks,
    async evaluate(fn, arg) {
      const prevD = globalThis.document;
      const prevW = globalThis.window;
      globalThis.document = doc;
      globalThis.window = { innerWidth: 1280, innerHeight: 900, scrollBy: () => {} };
      try {
        return fn(arg);
      } finally {
        globalThis.document = prevD;
        globalThis.window = prevW;
      }
    },
    keyboard: { async press() {} },
    mouse: {
      async move() {},
      async click(x, y) {
        clicks.push({ x, y });
        if (onClickAt && onClickAt(x, y)) return;
        const t = doc.elementFromPoint(x, y);
        if (t && typeof t.click === 'function') t.click();
      },
    },
  };
}

function makeDoc() {
  const body = new FakeEl('body', { rect: { x: 0, y: 0, width: 1280, height: 900 } });
  return {
    body,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    elementFromPoint(x, y) {
      const all = [];
      const walk = (n) => {
        for (const ch of n.children) {
          walk(ch);
          const r = ch.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) all.push(ch);
        }
      };
      walk(body);
      all.sort((a, b) => a._rect.width * a._rect.height - b._rect.width * b._rect.height);
      return all[0] || body;
    },
  };
}

test('zhihu-video R17E: scoped trigger, left-edge click, SVGAnimatedString, spaced confirm', async () => {
  const doc = makeDoc();
  doc.body.appendChild(new FakeEl('button', { attrs: { role: 'combobox' }, text: 'Decoy', rect: { x: 50, y: 20, width: 120, height: 30 } }));
  const item = new FakeEl('div', { cls: 'VideoUploadForm-item', text: '视频标记', rect: { x: 100, y: 120, width: 500, height: 60 } });
  const wrap = new FakeEl('div', { cls: 'VideoUploadForm-selectContainer--modalTrigger', rect: { x: 120, y: 130, width: 180, height: 40 } });
  const combo = new FakeEl('button', { cls: 'Select-button', attrs: { role: 'combobox' }, rect: { x: 120, y: 130, width: 180, height: 40 } });
  const emptySpan = new FakeEl('span', { text: '' });
  const textSpan = new FakeEl('span', { text: '内容无需标注', rect: { x: 140, y: 140, width: 120, height: 20 } });
  combo.appendChild(emptySpan);
  combo.appendChild(textSpan);

  const modal = new FakeEl('div', { cls: 'VideoUploadForm-videoTypeModal' });
  const row = new FakeEl('div', { cls: 'VideoUploadForm-videoTypeModalOption', attrs: { role: 'button' } });
  row._onClick = () => assert.fail('must not call DOM row.click()');
  row.appendChild(new FakeEl('span', { text: '含 AI 生成内容' }));
  const icon = new FakeEl('div', { cls: 'VideoUploadForm-videoTypeModalIcon' });
  row.appendChild(icon);

  const confirm = new FakeEl('button', {
    text: '确 认',
    onClick: () => {
      modal._rect = { x: 0, y: 0, width: 0, height: 0 };
      row._rect = { x: 0, y: 0, width: 0, height: 0 };
      confirm._rect = { x: 0, y: 0, width: 0, height: 0 };
      textSpan.textContent = '含 AI 生成内容';
    },
  });
  const overlay = new FakeEl('button', {
    cls: 'VideoUploadForm-videoTypeSelectOverlay',
    attrs: { 'aria-label': '选择视频标记' },
    rect: { x: 120, y: 130, width: 180, height: 40 },
    onClick: () => {
      modal._rect = { x: 300, y: 200, width: 400, height: 420 };
      row._rect = { x: 320, y: 260, width: 360, height: 44 };
      confirm._rect = { x: 580, y: 560, width: 90, height: 34 };
    },
  });
  wrap.appendChild(combo);
  wrap.appendChild(overlay);
  item.appendChild(wrap);
  modal.appendChild(row);
  modal.appendChild(confirm);
  doc.body.appendChild(item);
  doc.body.appendChild(modal);

  const page = makePage(doc, {
    onClickAt: (x, y) => {
      if (y >= 260 && y <= 304 && x >= 320 && x <= 348) {
        const svg = new FakeEl('svg');
        svg.className = { baseVal: 'ZDI ZDI--CheckFill24' };
        delete svg.attrs.class;
        icon.appendChild(svg);
        return true;
      }
      return false;
    },
  });

  const res = await zv.setZhihuVideoDeclaration(page, 'ai');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.scopedVia, 'modalTrigger');
  assert.equal(res.clickMethod, 'mouse_left_edge');
  assert.equal(res.actual, '含 AI 生成内容');
});

test('zhihu-video R17C/E: original read-first skips click when already true', async () => {
  const doc = makeDoc();
  const wrap = new FakeEl('div', { cls: 'VideoUploadForm-typeContainer', rect: { x: 100, y: 200, width: 200, height: 40 } });
  const lbl = new FakeEl('label', { cls: 'css-m3qfri', rect: { x: 110, y: 205, width: 40, height: 24 } });
  const inp = new FakeEl('input', { cls: 'css-1i5t6yb', attrs: { type: 'checkbox', checked: true } });
  lbl.appendChild(inp);
  wrap.appendChild(lbl);
  doc.body.appendChild(wrap);

  const page = makePage(doc);
  const keep = await zv.setZhihuVideoOriginal(page, true);
  assert.equal(keep.ok, true);
  assert.equal(keep.status, 'already_matched');
  assert.equal(page.clicks.length, 0);
});
