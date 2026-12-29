// Playwright objects stay in the host. Only values, local file paths and slot-local IDs cross IPC.
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function chromeSelector(selector) {
  return String(selector).replace(/^(?:loc=css:|css=)/, '');
}

function localFiles(files) {
  if (!Array.isArray(files) || !files.length || files.some(f => !path.isAbsolute(f) || /^[/\\]{2}/.test(f))) {
    throw new Error('CHROME_LOCAL_FILES_REQUIRED');
  }
  return files;
}

export function allowRequest(raw, method = 'GET', localOrigin) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const { protocol, hostname, pathname, origin } = parsed;
  if (localOrigin ? origin !== localOrigin : protocol !== 'https:') return false;
  if (/(^|\.)(xiaohongshu\.com|xhslink\.com|xhs\.cn|xhscdn\.com)\.?$/i.test(hostname)) return false;
  return /^(GET|HEAD|OPTIONS)$/i.test(method) ||
    !/\/(publish|publishNow|createTweet|createScheduledTweet|submit|payment|pay|checkout|schedule|send)(\/|$)/i.test(pathname);
}

function isSubmitShortcut(key) {
  const parts = String(key || '').split('+').map(s => s.trim().toLowerCase()).filter(Boolean);
  const hasMod = parts.some(p => p === 'control' || p === 'meta' || p === 'controlormeta' || p === 'ctrl' || p === 'cmd' || p === 'command');
  const hasEnter = parts.some(p => p === 'enter' || p === 'numpadenter');
  return hasMod && hasEnter;
}

function isActivationKey(key) {
  const raw = String(key || '');
  const parts = raw.split('+').map(s => s.trim().toLowerCase()).filter(Boolean);
  const main = parts[parts.length - 1] || '';
  return main === 'enter' || main === 'numpadenter' || main === 'space' || main === 'spacebar' || raw === ' ' || raw.endsWith('+ ');
}

function isNavigationRaceError(err) {
  return /execution context was destroyed|cannot find context|frame was detached|target closed|navigation/i.test(
    String(err?.message || '')
  );
}

// In-page review guard: self-contained so it can be serialized into addInitScript / CDP / evaluate.
// Also provides the verified danger predicate used by the primary automation pre-flight layer.
function installGuard(key, token) {
  const existing = window[key];
  if (existing && existing.active && existing.token === token) return;
  if (existing && typeof existing.release === 'function') existing.release();

  const DANGEROUS_TEXT = /^(?:立即|确认|确定|定时|提交)?(?:发送|投稿|发布|发表|发帖|发微博|提交发布|提交投稿|群发|确认群发|支付|付款|购买|付费|开通付费|打开付费开关|排期|预约发布|post|publish|send|schedule|pay|buy|submit)$/i;
  const DANGEROUS_BUTTON_ONLY_TEXT = /^(?:立即|确认|确定|定时|提交)?(?:发布视频|发布文章|发表文章)$/i;
  const DANGEROUS_TESTID = /^(?:tweetButton(?:Inline)?|scheduledConfirmationPrimaryAction)$/i;
  const CONTAINER_TAGS = new Set([
    'HTML', 'BODY', 'MAIN', 'FORM', 'SECTION', 'ARTICLE', 'DIALOG',
    'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'UL', 'OL', 'TABLE',
  ]);
  const CONTAINER_ROLES = new Set([
    'dialog', 'alertdialog', 'tabpanel', 'menu', 'listbox', 'radiogroup',
    'toolbar', 'navigation', 'tab', 'tablist', 'form', 'region', 'application', 'document',
  ]);

  const normalize = s => (typeof s === 'string' ? s.replace(/\s+/g, '') : '');
  const isEditable = el => {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable) return true;
    const ce = el.getAttribute && el.getAttribute('contenteditable');
    if (ce === '' || ce === 'true') return true;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      return !['button', 'submit', 'image', 'reset', 'checkbox', 'radio'].includes(t);
    }
    return false;
  };
  const isButtonLike = el => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (role === 'tab') return false;
    if (tag === 'BUTTON' || tag === 'A') return true;
    if (tag === 'INPUT') {
      const t = String(el.type || '').toLowerCase();
      return t === 'button' || t === 'submit' || t === 'image';
    }
    return role === 'button' || role === 'menuitem';
  };
  const isSubmitControl = el => {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const t = String(el.type || '').toLowerCase();
      return t === 'submit' || t === 'image';
    }
    if (tag === 'BUTTON') {
      const attrType = String((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      if (attrType === 'submit') return true;
      if (attrType === 'button' || attrType === 'reset') return false;
      return Boolean(el.form);
    }
    return false;
  };
  const isDangerousNode = (el, depth = 0) => {
    if (!el || el.nodeType !== 1 || depth > 4) return false;
    if (isEditable(el)) return false;
    const testId = el.getAttribute && el.getAttribute('data-testid');
    if (testId && DANGEROUS_TESTID.test(testId)) return true;
    if (isSubmitControl(el)) return true;
    if (el.tagName === 'LABEL' && el.control && el.control !== el) {
      if (isDangerousNode(el.control, depth + 1)) return true;
    }
    const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
    if (role === 'tab' || CONTAINER_ROLES.has(role) || CONTAINER_TAGS.has(el.tagName)) return false;
    const btn = isButtonLike(el);
    if (!btn && el.querySelector && el.querySelector('button, a, [role="button"], input, textarea, [contenteditable]')) {
      return false;
    }
    const labels = [
      el.getAttribute && el.getAttribute('aria-label'),
      el.getAttribute && el.getAttribute('title'),
      el.tagName === 'INPUT' ? el.value : null,
      el.textContent,
    ];
    for (const raw of labels) {
      if (typeof raw !== 'string') continue;
      const norm = normalize(raw);
      if (!norm || norm.length >= 32) continue;
      if (DANGEROUS_TEXT.test(norm)) return true;
      if (btn && DANGEROUS_BUTTON_ONLY_TEXT.test(norm)) return true;
    }
    return false;
  };
  const composedAncestors = el => {
    const out = [];
    let cur = el;
    let steps = 0;
    while (cur && steps++ < 64) {
      if (cur.nodeType === 1) out.push(cur);
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else if (cur.parentNode && cur.parentNode.nodeType === 1) {
        cur = cur.parentNode;
      } else {
        const root = cur.getRootNode ? cur.getRootNode() : null;
        cur = root && root.host ? root.host : null;
      }
    }
    return out;
  };
  const isDangerousTarget = (target, pathList) => {
    const nodes = Array.isArray(pathList) && pathList.length
      ? pathList.filter(n => n && n.nodeType === 1)
      : composedAncestors(target);
    if (!nodes.length) return false;
    if (isEditable(nodes[0])) return false;
    for (const node of nodes) {
      if (isEditable(node)) return false;
      if (isDangerousNode(node)) return true;
    }
    return false;
  };

  const docId = String(Date.now()) + '-' + Math.random().toString(36).slice(2);
  const seen = new WeakSet();
  const state = {
    active: true,
    token,
    docId,
    blocked: false,
    blockedCount: 0,
    lastReason: '',
    isDangerousNode,
    isDangerousTarget,
    isEditable,
    recordBlock(reason) {
      state.blocked = true;
      state.blockedCount += 1;
      state.lastReason = String(reason || 'blocked');
    },
  };

  const stop = e => {
    if (!state.active || !e || seen.has(e)) return;
    if (e.type === 'submit') {
      seen.add(e);
      e.preventDefault();
      e.stopImmediatePropagation();
      state.recordBlock('form_submit_event');
      return;
    }
    if (e.type === 'keydown' || e.type === 'keypress') {
      const k = e.key;
      if ((e.ctrlKey || e.metaKey) && (k === 'Enter' || e.code === 'NumpadEnter')) {
        seen.add(e);
        e.preventDefault();
        e.stopImmediatePropagation();
        state.recordBlock('keyboard_shortcut_submit');
        return;
      }
      if (k !== 'Enter' && k !== ' ' && k !== 'Spacebar' && e.code !== 'NumpadEnter') return;
      const pathList = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (isDangerousTarget(e.target, pathList)) {
        seen.add(e);
        e.preventDefault();
        e.stopImmediatePropagation();
        state.recordBlock('keyboard_dangerous_target');
      }
      return;
    }
    const pathList = typeof e.composedPath === 'function' ? e.composedPath() : [];
    if (isDangerousTarget(e.target, pathList)) {
      seen.add(e);
      e.preventDefault();
      e.stopImmediatePropagation();
      state.recordBlock('pointer_dangerous_target:' + e.type);
    }
  };

  const events = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'keydown', 'keypress', 'submit'];
  for (const name of events) {
    window.addEventListener(name, stop, true);
    if (document && document.addEventListener) document.addEventListener(name, stop, true);
  }

  const hasFormProto = typeof HTMLFormElement !== 'undefined' && HTMLFormElement.prototype;
  const hasElProto = typeof HTMLElement !== 'undefined' && HTMLElement.prototype;
  const origSubmit = hasFormProto ? HTMLFormElement.prototype.submit : null;
  const origRequestSubmit = hasFormProto && typeof HTMLFormElement.prototype.requestSubmit === 'function'
    ? HTMLFormElement.prototype.requestSubmit
    : null;
  const origClick = hasElProto ? HTMLElement.prototype.click : null;

  const guardedSubmit = origSubmit ? function (...args) {
    if (state.active) {
      state.recordBlock('form_programmatic_submit');
      return;
    }
    return origSubmit.apply(this, args);
  } : null;
  const guardedRequestSubmit = origRequestSubmit ? function (...args) {
    if (state.active) {
      state.recordBlock('form_request_submit');
      return;
    }
    return origRequestSubmit.apply(this, args);
  } : null;
  const guardedClick = origClick ? function (...args) {
    if (state.active && isDangerousTarget(this)) {
      state.recordBlock('dom_programmatic_click');
      return;
    }
    return origClick.apply(this, args);
  } : null;

  if (guardedSubmit) HTMLFormElement.prototype.submit = guardedSubmit;
  if (guardedRequestSubmit) HTMLFormElement.prototype.requestSubmit = guardedRequestSubmit;
  if (guardedClick) HTMLElement.prototype.click = guardedClick;

  state.release = () => {
    if (!state.active) return;
    state.active = false;
    for (const name of events) {
      window.removeEventListener(name, stop, true);
      if (document && document.removeEventListener) document.removeEventListener(name, stop, true);
    }
    if (guardedSubmit && HTMLFormElement.prototype.submit === guardedSubmit) {
      HTMLFormElement.prototype.submit = origSubmit;
    }
    if (guardedRequestSubmit && HTMLFormElement.prototype.requestSubmit === guardedRequestSubmit) {
      HTMLFormElement.prototype.requestSubmit = origRequestSubmit;
    }
    if (guardedClick && HTMLElement.prototype.click === guardedClick) {
      HTMLElement.prototype.click = origClick;
    }
    delete window[key];
    if (typeof globalThis !== 'undefined' && globalThis !== window &&
        Object.prototype.hasOwnProperty.call(globalThis, key)) {
      delete globalThis[key];
    }
  };

  Object.defineProperty(window, key, { value: state, configurable: true, writable: false, enumerable: false });
}

// Scoped context bootstrap: only activates on popups whose opener is actively guarded by this slot.
// Never touches foreign user tabs, handed-off tabs, or other concurrent slots.
function installPopupBootstrap(key, token, installer) {
  let active = false;
  try {
    const op = window.opener;
    active = Boolean(op && op[key] && op[key].active && op[key].token === token);
  } catch {
    active = false;
  }
  if (active) installer(key, token);
}

function probeGuardInWindow({ key, token }) {
  const g = window[key];
  if (!g || !g.active || g.token !== token) return { ok: false };
  return { ok: true, docId: g.docId, blocked: Boolean(g.blocked), blockedCount: Number(g.blockedCount) || 0 };
}

function inspectElementInWindow(el, { key, token, expectedDocId }) {
  const win = el?.ownerDocument?.defaultView || window;
  const g = win[key];
  if (!g || !g.active || g.token !== token) return { guardOk: false };
  if (expectedDocId && win === window && g.docId !== expectedDocId) {
    return { guardOk: true, docChanged: true, docId: g.docId };
  }
  return {
    guardOk: true,
    docChanged: false,
    docId: g.docId,
    blockedCount: Number(g.blockedCount) || 0,
    dangerous: Boolean(g.isDangerousTarget(el)),
  };
}

function inspectPointInFrame({ key, token, x, y }) {
  const g = window[key];
  if (!g || !g.active || g.token !== token) return { guardOk: false };
  let el = document.elementFromPoint(x, y);
  let shadowDepth = 0;
  while (el && el.shadowRoot && shadowDepth++ < 12) {
    const inner = el.shadowRoot.elementFromPoint ? el.shadowRoot.elementFromPoint(x, y) : null;
    if (!inner || inner === el) break;
    el = inner;
  }
  if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const ix = x - r.left - (el.clientLeft || 0) - (parseFloat(cs.paddingLeft) || 0);
    const iy = y - r.top - (el.clientTop || 0) - (parseFloat(cs.paddingTop) || 0);
    const rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    try {
      const doc = el.contentDocument;
      const win = el.contentWindow;
      if (doc && win) {
        const sub = win[key];
        if (!sub || !sub.active || sub.token !== token) return { guardOk: false, frameGuardMissing: true };
        let subEl = doc.elementFromPoint(ix, iy);
        let sd = 0;
        while (subEl && subEl.shadowRoot && sd++ < 12) {
          const inner = subEl.shadowRoot.elementFromPoint ? subEl.shadowRoot.elementFromPoint(ix, iy) : null;
          if (!inner || inner === subEl) break;
          subEl = inner;
        }
        if (subEl && (subEl.tagName === 'IFRAME' || subEl.tagName === 'FRAME')) {
          return { guardOk: true, docId: g.docId, blockedCount: Number(g.blockedCount) || 0, recurseIframe: true, rect, ix, iy };
        }
        return {
          guardOk: true,
          docId: g.docId,
          blockedCount: (Number(g.blockedCount) || 0) + (Number(sub.blockedCount) || 0),
          dangerous: Boolean(subEl && sub.isDangerousTarget(subEl)),
        };
      }
    } catch {
      // Cross-origin OOPIF; resolve via Playwright childFrames on host.
    }
    return { guardOk: true, docId: g.docId, blockedCount: Number(g.blockedCount) || 0, recurseIframe: true, rect, ix, iy };
  }
  return {
    guardOk: true,
    docId: g.docId,
    blockedCount: Number(g.blockedCount) || 0,
    dangerous: Boolean(el && g.isDangerousTarget(el)),
  };
}

function inspectActiveInFrame({ key, token }) {
  const g = window[key];
  if (!g || !g.active || g.token !== token) return { guardOk: false };
  let el = document.activeElement;
  let shadowDepth = 0;
  while (el && el.shadowRoot && el.shadowRoot.activeElement && shadowDepth++ < 12) {
    const inner = el.shadowRoot.activeElement;
    if (!inner || inner === el) break;
    el = inner;
  }
  if (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
    const r = el.getBoundingClientRect();
    const rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    try {
      const doc = el.contentDocument;
      const win = el.contentWindow;
      if (doc && win) {
        const sub = win[key];
        if (!sub || !sub.active || sub.token !== token) return { guardOk: false, frameGuardMissing: true };
        let subEl = doc.activeElement;
        let sd = 0;
        while (subEl && subEl.shadowRoot && subEl.shadowRoot.activeElement && sd++ < 12) {
          const inner = subEl.shadowRoot.activeElement;
          if (!inner || inner === subEl) break;
          subEl = inner;
        }
        if (subEl && (subEl.tagName === 'IFRAME' || subEl.tagName === 'FRAME')) {
          return { guardOk: true, docId: g.docId, blockedCount: Number(g.blockedCount) || 0, recurseIframe: true, rect };
        }
        return {
          guardOk: true,
          docId: g.docId,
          blockedCount: (Number(g.blockedCount) || 0) + (Number(sub.blockedCount) || 0),
          dangerous: Boolean(subEl && sub.isDangerousTarget(subEl)),
        };
      }
    } catch {
      // Cross-origin OOPIF; resolve via Playwright childFrames on host.
    }
    return { guardOk: true, docId: g.docId, blockedCount: Number(g.blockedCount) || 0, recurseIframe: true, rect };
  }
  return {
    guardOk: true,
    docId: g.docId,
    blockedCount: Number(g.blockedCount) || 0,
    dangerous: Boolean(el && g.isDangerousTarget(el)),
  };
}

function releaseGuardInWindow({ key, token }) {
  const g = window[key];
  if (!g) return { present: false, blocked: false };
  if (g.token !== token) return { present: false, blocked: false };
  const hit = Boolean(g.blocked || (Number(g.blockedCount) || 0) > 0);
  g.release();
  return { present: true, blocked: hit };
}

export function createChromePages(context, { localOrigin } = {}) {
  const pages = new Map(), choosers = new Map();
  let sequence = 0, released = false, blocked = false, cleanupPromise;
  let contextInitScript = null, contextBootstrapPromise = null;
  const guardKey = '__review_' + randomUUID();
  const guardToken = randomUUID();
  const guardSource = '(' + installGuard.toString() + ')(' + JSON.stringify(guardKey) + ',' + JSON.stringify(guardToken) + ')';
  const popupBootstrapSource = '(' + installPopupBootstrap.toString() + ')(' +
    JSON.stringify(guardKey) + ',' + JSON.stringify(guardToken) + ',' + installGuard.toString() + ')';
  const releaseFallbackSource = '(() => { const g = window[' + JSON.stringify(guardKey) +
    ']; if (g && g.token === ' + JSON.stringify(guardToken) + ' && typeof g.release === "function") g.release(); })()';

  function mainFrameOf(page) {
    return typeof page.mainFrame === 'function' ? page.mainFrame() : page;
  }

  function liveFramesOf(page) {
    const frames = typeof page.frames === 'function'
      ? page.frames().filter(f => !(typeof f.isDetached === 'function' && f.isDetached()))
      : [];
    return frames.length ? frames : [mainFrameOf(page)];
  }

  async function ensureContextBootstrap() {
    if (typeof context.addInitScript !== 'function') return;
    if (!contextBootstrapPromise) {
      contextBootstrapPromise = (async () => {
        try {
          contextInitScript = await context.addInitScript(popupBootstrapSource);
        } catch {
          throw new Error('CHROME_GUARD_INIT_FAILED');
        }
      })();
      contextBootstrapPromise.catch(() => {});
    }
    return contextBootstrapPromise;
  }

  async function probeTarget(target, { injectIfMissing = false } = {}) {
    let res = await target.evaluate(probeGuardInWindow, { key: guardKey, token: guardToken });
    if (res && res.ok === true) {
      if (res.blocked || res.blockedCount > 0) blocked = true;
      return res;
    }
    if (!injectIfMissing) return { ok: false };
    await target.evaluate(guardSource);
    res = await target.evaluate(probeGuardInWindow, { key: guardKey, token: guardToken });
    if (res && res.ok === true) {
      if (res.blocked || res.blockedCount > 0) blocked = true;
      return res;
    }
    return { ok: false };
  }

  async function verifyGuardOnPage(rec, { injectIfMissing = false, retryNavRace = false } = {}) {
    const { page } = rec;
    const failCode = injectIfMissing ? 'CHROME_GUARD_INIT_FAILED' : 'CHROME_GUARD_UNAVAILABLE';
    const maxAttempts = retryNavRace ? 4 : 1;
    let mainInfo = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (page.isClosed()) throw new Error('CHROME_DISCONNECTED');
      try {
        mainInfo = await probeTarget(mainFrameOf(page), { injectIfMissing });
        if (mainInfo.ok) break;
        if (!retryNavRace) throw new Error(failCode);
      } catch (err) {
        if (err.message === failCode || err.message === 'CHROME_DISCONNECTED') throw err;
        if (retryNavRace && attempt + 1 < maxAttempts && isNavigationRaceError(err)) {
          if (typeof page.waitForLoadState === 'function') {
            await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
          }
          continue;
        }
        throw new Error(isNavigationRaceError(err) && !injectIfMissing ? 'CHROME_GUARD_DOCUMENT_CHANGED' : failCode);
      }
    }
    if (!mainInfo || !mainInfo.ok) throw new Error(failCode);

    const main = mainFrameOf(page);
    const childFrames = typeof page.frames === 'function'
      ? page.frames().filter(f => f !== main && !(typeof f.isDetached === 'function' && f.isDetached()))
      : [];
    for (const frame of childFrames) {
      try {
        const sub = await probeTarget(frame, { injectIfMissing });
        if (!sub.ok) throw new Error(failCode);
      } catch (err) {
        if (err.message === failCode) throw err;
        if (typeof frame.isDetached === 'function' && frame.isDetached()) continue;
        if (isNavigationRaceError(err)) continue;
        throw new Error(failCode);
      }
    }
    return mainInfo;
  }

  async function readBlockedSnapshot(rec) {
    const { page } = rec;
    if (page.isClosed()) return { closed: true, mainGuardOk: true, mainDocId: '', total: 0, anyBlocked: false };
    const main = mainFrameOf(page);
    let mainInfo;
    try {
      mainInfo = await probeTarget(main, { injectIfMissing: false });
    } catch (err) {
      if (page.isClosed()) return { closed: true, mainGuardOk: true, mainDocId: '', total: 0, anyBlocked: false };
      if (isNavigationRaceError(err)) {
        if (typeof page.waitForLoadState === 'function') {
          await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
        }
        if (page.isClosed()) return { closed: true, mainGuardOk: true, mainDocId: '', total: 0, anyBlocked: false };
        mainInfo = await probeTarget(main, { injectIfMissing: false }).catch(() => ({ ok: false }));
      } else {
        return { closed: false, mainGuardOk: false, mainDocId: '', total: 0, anyBlocked: false };
      }
    }
    if (!mainInfo || !mainInfo.ok) {
      return { closed: false, mainGuardOk: false, mainDocId: '', total: 0, anyBlocked: false };
    }
    let total = mainInfo.blockedCount;
    let anyBlocked = Boolean(mainInfo.blocked || mainInfo.blockedCount > 0);
    const childFrames = typeof page.frames === 'function'
      ? page.frames().filter(f => f !== main && !(typeof f.isDetached === 'function' && f.isDetached()))
      : [];
    for (const frame of childFrames) {
      const sub = await probeTarget(frame, { injectIfMissing: false }).catch(() => null);
      if (sub && sub.ok) {
        total += sub.blockedCount;
        if (sub.blocked || sub.blockedCount > 0) anyBlocked = true;
      }
    }
    return { closed: false, mainGuardOk: true, mainDocId: mainInfo.docId, total, anyBlocked };
  }

  async function assertPostActionClean(rec, beforeDocId, beforeTotal) {
    const after = await readBlockedSnapshot(rec);
    if (after.closed) return;
    if (!after.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
    const triggered = after.mainDocId === beforeDocId ? after.total > beforeTotal : after.anyBlocked;
    if (triggered) {
      blocked = true;
      throw new Error('CHROME_PUBLISH_BLOCKED');
    }
  }

  async function findMatchingChildFrame(frame, rect) {
    if (typeof frame.childFrames !== 'function') return null;
    for (const child of frame.childFrames()) {
      if (typeof child.isDetached === 'function' && child.isDetached()) continue;
      if (typeof child.frameElement !== 'function') continue;
      let handle = null;
      try {
        handle = await child.frameElement();
        if (!handle) continue;
        const box = await handle.evaluate(el => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, width: r.width, height: r.height };
        });
        if (
          Math.abs(box.left - rect.left) <= 2 &&
          Math.abs(box.top - rect.top) <= 2 &&
          Math.abs(box.width - rect.width) <= 2 &&
          Math.abs(box.height - rect.height) <= 2
        ) {
          return child;
        }
      } catch {
        // Detached or inaccessible child frame.
      } finally {
        if (handle && typeof handle.dispose === 'function') await handle.dispose().catch(() => {});
      }
    }
    return null;
  }

  async function inspectPointRecursive(frame, x, y, depth = 0) {
    if (depth > 8) throw new Error('CHROME_GUARD_UNAVAILABLE');
    let res;
    try {
      res = await frame.evaluate(inspectPointInFrame, { key: guardKey, token: guardToken, x, y });
    } catch (err) {
      throw new Error(isNavigationRaceError(err) ? 'CHROME_GUARD_DOCUMENT_CHANGED' : 'CHROME_GUARD_UNAVAILABLE');
    }
    if (!res || !res.guardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
    if (res.recurseIframe) {
      const child = await findMatchingChildFrame(frame, res.rect);
      if (!child) throw new Error('CHROME_GUARD_UNAVAILABLE');
      return inspectPointRecursive(child, res.ix, res.iy, depth + 1);
    }
    return res;
  }

  async function inspectActiveRecursive(frame, depth = 0) {
    if (depth > 8) throw new Error('CHROME_GUARD_UNAVAILABLE');
    let res;
    try {
      res = await frame.evaluate(inspectActiveInFrame, { key: guardKey, token: guardToken });
    } catch (err) {
      throw new Error(isNavigationRaceError(err) ? 'CHROME_GUARD_DOCUMENT_CHANGED' : 'CHROME_GUARD_UNAVAILABLE');
    }
    if (!res || !res.guardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
    if (res.recurseIframe) {
      const child = await findMatchingChildFrame(frame, res.rect);
      if (!child) throw new Error('CHROME_GUARD_UNAVAILABLE');
      return inspectActiveRecursive(child, depth + 1);
    }
    return res;
  }

  function register(page) {
    if (pages.has(page)) return pages.get(page);
    const id = 'p' + (++sequence);
    const rec = {
      page,
      id,
      navSeq: 0,
      frameNavSeq: 0,
      lastMouse: null,
      initScript: null,
      usedPageAddInitScript: false,
      identifier: null,
      session: null,
    };
    pages.set(page, rec);
    rec.onPopup = popup => { if (!released) register(popup); };
    page.on('popup', rec.onPopup);
    rec.onFrameNavigated = frame => {
      if (frame === mainFrameOf(page)) rec.navSeq += 1;
      else rec.frameNavSeq += 1;
    };
    if (typeof page.on === 'function') page.on('framenavigated', rec.onFrameNavigated);
    rec.route = route => {
      const req = route.request();
      if (allowRequest(req.url(), req.method(), localOrigin)) return route.continue();
      if (req.isNavigationRequest() || req.method() === 'POST') blocked = true;
      return route.abort('blockedbyclient');
    };
    rec.ready = (async () => {
      await ensureContextBootstrap();
      await page.route('**/*', rec.route);
      let registered = false;
      if (typeof page.addInitScript === 'function') {
        try {
          rec.initScript = await page.addInitScript(guardSource);
          rec.usedPageAddInitScript = true;
          registered = true;
        } catch {
          throw new Error('CHROME_GUARD_INIT_FAILED');
        }
      }
      try {
        rec.session = await context.newCDPSession(page);
        if (typeof rec.session?.send === 'function') {
          await rec.session.send('Page.enable');
          const script = await rec.session.send('Page.addScriptToEvaluateOnNewDocument', { source: guardSource });
          if (!script || !script.identifier) throw new Error('CHROME_GUARD_INIT_FAILED');
          rec.identifier = script.identifier;
          registered = true;
        }
      } catch {
        throw new Error('CHROME_GUARD_INIT_FAILED');
      }
      if (!registered) throw new Error('CHROME_GUARD_INIT_FAILED');
      await verifyGuardOnPage(rec, { injectIfMissing: true, retryNavRace: true });
      return id;
    })();
    // A popup can close before its opener retrieves the handle.
    rec.ready.catch(() => {});
    return rec;
  }

  async function disposeInitScript(rec) {
    const script = rec.initScript;
    rec.initScript = null;
    if (script && typeof script.dispose === 'function') await script.dispose();
  }

  async function cleanup(rec, close) {
    const { page } = rec;
    page.off('popup', rec.onPopup);
    if (typeof page.off === 'function') page.off('framenavigated', rec.onFrameNavigated);
    if (close) {
      if (!page.isClosed()) {
        const snap = await readBlockedSnapshot(rec).catch(() => null);
        if (snap && snap.anyBlocked) blocked = true;
      }
      await disposeInitScript(rec).catch(() => {});
      await page.close().catch(() => {});
      await rec.session?.detach().catch(() => {});
      return;
    }
    if (page.isClosed()) return;
    try {
      await rec.ready;
      if (rec.initScript && typeof rec.initScript.dispose === 'function') {
        await disposeInitScript(rec);
      } else if (rec.usedPageAddInitScript && typeof page.addInitScript === 'function') {
        // Fallback for Playwright <1.59 where addInitScript does not return a Disposable.
        await page.addInitScript(releaseFallbackSource);
      }
      if (rec.identifier && rec.session) {
        await rec.session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: rec.identifier });
      }
      const frames = liveFramesOf(page);
      await Promise.all(frames.map(frame =>
        frame.evaluate(releaseGuardInWindow, { key: guardKey, token: guardToken }).then(res => {
          if (res && res.blocked) blocked = true;
        })
      ));
    } finally {
      await disposeInitScript(rec).catch(() => {});
      await page.unroute('**/*', rec.route).catch(() => {});
      await rec.session?.detach().catch(() => {});
    }
  }

  async function release({ close = false } = {}) {
    if (released) return cleanupPromise;
    released = true;
    choosers.clear();
    cleanupPromise = (async () => {
      let contextDisposeError = null;
      if (contextBootstrapPromise) {
        await contextBootstrapPromise.catch(() => {});
      }
      if (contextInitScript && typeof contextInitScript.dispose === 'function') {
        try {
          await contextInitScript.dispose();
        } catch (err) {
          contextDisposeError = err;
        }
      }
      const results = await Promise.allSettled([...pages.values()].map(rec => cleanup(rec, close)));
      if (!close && (contextDisposeError || results.some(r => r.status === 'rejected'))) {
        throw new Error('CHROME_HANDOFF_INCOMPLETE');
      }
      if (blocked) throw new Error('CHROME_REVIEW_BLOCKED');
    })();
    return cleanupPromise;
  }

  async function call({ id, op, args = [] }) {
    if (released) throw new Error('CHROME_HANDED_OFF');
    if (op === 'handoff') return release();
    if (op === 'newPage') {
      const page = await context.newPage();
      if (released) { await page.close(); throw new Error('CHROME_HANDED_OFF'); }
      return register(page).ready;
    }
    if (op === 'tabs') {
      return Promise.all([...pages.values()].filter(r => !r.page.isClosed()).map(async r =>
        ({ id: await r.ready, url: r.page.url() })));
    }
    const rec = [...pages.values()].find(r => r.id === id);
    if (!rec) throw new Error('CHROME_PAGE_UNKNOWN');
    const { page } = rec;
    if (op === 'close') return page.close();
    await rec.ready;
    const [a, b, c] = args;
    const locator = () => page.locator(chromeSelector(a)).first();
    switch (op) {
      case 'url': return page.url();
      case 'title': return page.title();
      case 'goto':
        if (!allowRequest(a, 'GET', localOrigin)) throw new Error('CHROME_NAVIGATION_DENIED');
        await page.goto(a, b);
        await verifyGuardOnPage(rec, { injectIfMissing: false });
        return;
      case 'reload':
        await page.reload(a);
        await verifyGuardOnPage(rec, { injectIfMissing: false });
        return;
      case 'evaluate': {
        // Serialize only the trusted driver callback, evaluated exclusively in the renderer.
        const expr = '(' + a + ')(...JSON.parse(' + JSON.stringify(JSON.stringify(b)) + '))';
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        if (!c) {
          const val = await page.evaluate(expr);
          await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
          return val;
        }
        const element = await page.locator(chromeSelector(c)).elementHandle();
        if (!element) throw new Error('CHROME_FRAME_MISSING');
        try {
          const frame = await element.contentFrame();
          if (!frame) throw new Error('CHROME_FRAME_MISSING');
          const frameProbe = await probeTarget(frame, { injectIfMissing: false }).catch(() => ({ ok: false }));
          if (!frameProbe.ok) throw new Error('CHROME_GUARD_UNAVAILABLE');
          const val = await frame.evaluate(expr);
          await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
          return val;
        } finally {
          await element.dispose();
        }
      }
      case 'click': {
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const loc = locator();
        const evalOpts = b && Number.isFinite(b.timeout) ? { timeout: b.timeout } : undefined;
        let info;
        try {
          info = await loc.evaluate(
            inspectElementInWindow,
            { key: guardKey, token: guardToken, expectedDocId: beforeSnap.mainDocId },
            evalOpts
          );
        } catch (err) {
          if (err?.name === 'TimeoutError') throw err;
          throw new Error(isNavigationRaceError(err) ? 'CHROME_GUARD_DOCUMENT_CHANGED' : 'CHROME_GUARD_UNAVAILABLE');
        }
        if (!info || !info.guardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        if (info.docChanged || rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
          throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
        }
        if (info.dangerous) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const res = await loc.click(b);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'fill': {
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const loc = locator();
        const evalOpts = c && Number.isFinite(c.timeout) ? { timeout: c.timeout } : undefined;
        let info;
        try {
          info = await loc.evaluate(
            inspectElementInWindow,
            { key: guardKey, token: guardToken, expectedDocId: beforeSnap.mainDocId },
            evalOpts
          );
        } catch (err) {
          if (err?.name === 'TimeoutError') throw err;
          throw new Error(isNavigationRaceError(err) ? 'CHROME_GUARD_DOCUMENT_CHANGED' : 'CHROME_GUARD_UNAVAILABLE');
        }
        if (!info || !info.guardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        if (info.docChanged || rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
          throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
        }
        if (info.dangerous) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const res = await loc.fill(b, c);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'waitForSelector': await locator().waitFor(b); return true;
      case 'setInputFiles': return locator().setInputFiles(localFiles(b), c);
      case 'chooser': {
        const chooser = await page.waitForEvent('filechooser', a);
        if (released) throw new Error('CHROME_HANDED_OFF');
        const token = randomUUID();
        choosers.set(token, chooser);
        return token;
      }
      case 'setFiles': {
        const chooser = choosers.get(a);
        if (!chooser) throw new Error('CHROME_CHOOSER_EXPIRED');
        choosers.delete(a);
        return chooser.setFiles(localFiles(b));
      }
      case 'popup': {
        const popup = await page.waitForEvent('popup', a);
        if (released) throw new Error('CHROME_HANDED_OFF');
        return register(popup).ready;
      }
      case 'response': {
        const response = await page.waitForResponse(a, b);
        return { url: response.url(), status: response.status(), ok: response.ok() };
      }
      case 'screenshot': await page.screenshot(a); return a.path;
      case 'keyboard.press': {
        const normalizedKey = String(a || '').replace(/^Control\+A$/, 'Control+a');
        if (isSubmitShortcut(normalizedKey)) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const activeInfo = await inspectActiveRecursive(mainFrameOf(page));
        if (rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
          throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
        }
        if (isActivationKey(normalizedKey) && activeInfo.dangerous) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const res = await page.keyboard.press(normalizedKey, b);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'keyboard.type': {
        const text = String(a ?? '');
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const activeInfo = await inspectActiveRecursive(mainFrameOf(page));
        if (rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
          throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
        }
        if (/[\r\n ]/.test(text) && activeInfo.dangerous) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const res = await page.keyboard.type(a, b);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'keyboard.insertText': {
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const res = await page.keyboard.insertText(a);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'mouse.move':
        rec.lastMouse = { x: a, y: b };
        return page.mouse.move(a, b, c);
      case 'mouse.click': {
        rec.lastMouse = { x: a, y: b };
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        const hit = await inspectPointRecursive(mainFrameOf(page), a, b);
        if (rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
          throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
        }
        if (hit.dangerous) {
          blocked = true;
          throw new Error('CHROME_PUBLISH_BLOCKED');
        }
        const res = await page.mouse.click(a, b, c);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'mouse.down':
      case 'mouse.up': {
        const navBefore = rec.navSeq;
        const frameNavBefore = rec.frameNavSeq;
        const beforeSnap = await readBlockedSnapshot(rec);
        if (beforeSnap.closed) throw new Error('CHROME_DISCONNECTED');
        if (!beforeSnap.mainGuardOk) throw new Error('CHROME_GUARD_UNAVAILABLE');
        if (rec.lastMouse) {
          const hit = await inspectPointRecursive(mainFrameOf(page), rec.lastMouse.x, rec.lastMouse.y);
          if (rec.navSeq !== navBefore || rec.frameNavSeq !== frameNavBefore) {
            throw new Error('CHROME_GUARD_DOCUMENT_CHANGED');
          }
          if (hit.dangerous) {
            blocked = true;
            throw new Error('CHROME_PUBLISH_BLOCKED');
          }
        }
        const res = op === 'mouse.down' ? await page.mouse.down(a) : await page.mouse.up(a);
        await assertPostActionClean(rec, beforeSnap.mainDocId, beforeSnap.total);
        return res;
      }
      case 'cdp':
        if (!['DOM.getDocument', 'DOM.querySelector', 'DOM.setFileInputFiles'].includes(a)) {
          throw new Error('CHROME_CDP_DENIED');
        }
        if (a === 'DOM.setFileInputFiles') localFiles(b.files);
        return rec.session.send(a, b);
      default: throw new Error('CHROME_OPERATION_UNSUPPORTED');
    }
  }
  return { call, release };
}
