// tests/zhihu-video-ad-recovery.test.mjs — 坑位⑫ 广告弹层劫持恢复 offline fake-DOM regression
// 2026-12-30 001-birthday-V2 实证：/creator「发视频」popup 被广告跳到 /topic/<id>/hot?bidId=…&planId=…。

import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.__OP_NO_AUTORUN = true;
const zv = await import('../platforms/zhihu-video.mjs');
delete globalThis.__OP_NO_AUTORUN;

class FakeEl {
  constructor(tag, { cls = '', text = '', attrs = {}, rect = { x: 0, y: 0, width: 0, height: 0 }, onClick = null } = {}) {
    this.tagName = String(tag).toUpperCase();
    this.className = cls;
    this.attrs = { ...attrs };
    if (cls) this.attrs.class = cls;
    this._ownText = text;
    this._rect = rect;
    this._onClick = onClick;
    this.children = [];
    this.parentElement = null;
    this.clickCount = 0;
    this.innerHTML = '';
    this.style = {};
  }
  get textContent() {
    return this._ownText + this.children.map((c) => c.textContent).join('');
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
    this.clickCount++;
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

function makeDoc(children) {
  const body = new FakeEl('body', { rect: { x: 0, y: 0, width: 1280, height: 900 } });
  for (const c of children || []) body.appendChild(c);
  return {
    body,
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
  };
}

function makePage(doc, { presses = [] } = {}) {
  return {
    async evaluate(fn, arg) {
      const prevD = globalThis.document;
      const prevW = globalThis.window;
      globalThis.document = doc;
      globalThis.window = { innerWidth: 1280, innerHeight: 900 };
      try {
        return fn(arg);
      } finally {
        globalThis.document = prevD;
        globalThis.window = prevW;
      }
    },
    keyboard: {
      async press(k) {
        presses.push(k);
      },
    },
  };
}

const VIS = { x: 100, y: 100, width: 40, height: 40 };

test('dismissZhihuPopups: closes ad modal close-button and presses Escape only when overlay present', async () => {
  const overlay = new FakeEl('div', { cls: 'PromoModal', rect: { x: 0, y: 0, width: 1280, height: 900 } });
  const closeBtn = new FakeEl('button', {
    cls: 'closeBtn',
    attrs: { 'aria-label': '关闭' },
    rect: VIS,
    // 点击后弹层仍在（React 卸载前）→ evaluate 里 hasOverlay 仍应读到 true
    onClick: () => {},
  });
  overlay.appendChild(closeBtn);
  const presses = [];
  const page = makePage(makeDoc([overlay]), { presses });

  const res = await zv.dismissZhihuPopups(page, { step: 't' });
  assert.equal(res.ok, true);
  assert.equal(closeBtn.clickCount, 1, 'close button must be clicked exactly once');
  assert.equal(res.closedButtons, 1);
  assert.equal(res.sawOverlay, true, 'overlay still present after click → sawOverlay');
  assert.deepEqual(presses, ['Escape'], 'Escape pressed exactly once when overlay present');
});

test('dismissZhihuPopups: no overlay → zero clicks, zero Escape', async () => {
  const plain = new FakeEl('button', { text: '上传视频', rect: VIS });
  const presses = [];
  const page = makePage(makeDoc([plain]), { presses });

  const res = await zv.dismissZhihuPopups(page, { step: 't' });
  assert.equal(res.closedButtons, 0);
  assert.equal(res.sawOverlay, false);
  assert.deepEqual(presses, [], 'Escape must NOT fire without a modal overlay');
  assert.equal(plain.clickCount, 0, 'normal page controls untouched');
});

test('dismissZhihuPopups: never clicks close-control inside Publish container', async () => {
  // 广告弹层的关闭钮被包进发布容器（极端防误点情形）→ 必须跳过 click，仅允许 Escape 兜底
  const publishWrap = new FakeEl('div', { cls: 'PublishPanel', rect: { x: 0, y: 0, width: 800, height: 600 } });
  const dangerClose = new FakeEl('button', { cls: 'close', rect: VIS });
  publishWrap.appendChild(dangerClose);
  const presses = [];
  const page = makePage(makeDoc([publishWrap]), { presses });

  const res = await zv.dismissZhihuPopups(page, { step: 't' });
  assert.equal(dangerClose.clickCount, 0, 'close-ish control inside Publish container must not be clicked');
  assert.equal(res.closedButtons, 0);
  // 容器类名含 Publish 不含 Modal → 无遮罩判定？PublishPanel 不匹配 Modal/dialog → sawOverlay false
  assert.equal(res.sawOverlay, false);
  assert.deepEqual(presses, []);
});

test('dismissZhihuPopups: Escape fallback when modal has no close control', async () => {
  const overlay = new FakeEl('div', { cls: 'ActivityModal', attrs: { role: 'dialog' }, rect: { x: 0, y: 0, width: 1280, height: 900 } });
  overlay.appendChild(new FakeEl('span', { text: '双十一活动', rect: VIS }));
  const presses = [];
  const page = makePage(makeDoc([overlay]), { presses });

  const res = await zv.dismissZhihuPopups(page, { step: 't' });
  assert.equal(res.closedButtons, 0);
  assert.equal(res.sawOverlay, true);
  assert.deepEqual(presses, ['Escape']);
});

test('isZhihuUploadVideoUrl: ad-redirect vs upload-video classification', () => {
  assert.equal(zv.isZhihuUploadVideoUrl('https://www.zhihu.com/upload-video'), true);
  assert.equal(zv.isZhihuUploadVideoUrl('https://www.zhihu.com/upload-video?foo=1'), true);
  assert.equal(
    zv.isZhihuUploadVideoUrl('https://www.zhihu.com/topic/2121202303386513675/hot?ResourceType=6&bidId=11725968&planId=11718798'),
    false,
    'bidId/planId 广告跳转页必须判为非 upload-video'
  );
  assert.equal(zv.isZhihuUploadVideoUrl('https://www.zhihu.com/creator'), false);
  assert.equal(zv.isZhihuUploadVideoUrl(''), false);
  assert.equal(zv.isZhihuUploadVideoUrl(null), false);
});
